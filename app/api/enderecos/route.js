import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Evita que o CDN da Netlify (que por padrão varia só por __nextDataReq/_rsc)
// entregue o cache de uma busca (?q=A) para outra busca (?q=B).
// O cache já é feito por chave exata no cliente e em memória nesta função.
const NO_CDN_CACHE_HEADERS = {
    'Cache-Control': 'private, no-store, max-age=0',
    'CDN-Cache-Control': 'no-store',
    'Netlify-CDN-Cache-Control': 'no-store'
};

// Centro e área de abrangência da região do ABC Paulista.
const CENTRO_ABC = { lat: -23.6552, lng: -46.5276 };
const EXTENT_ABC = '-46.75,-23.95,-46.30,-23.50'; // xmin,ymin,xmax,ymax
const VIEWBOX_NOMINATIM = '-46.75,-23.50,-46.30,-23.95'; // left,top,right,bottom

const ARCGIS_SUGGEST_URL =
    'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/suggest';
const ARCGIS_FIND_URL =
    'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';

const USER_AGENT =
    'PlataformaPreditivaRotas/1.0 (https://plataforma-preditiva-rotas.netlify.app)';

const TIMEOUT_ARCGIS_MS = 3500;
const TIMEOUT_NOMINATIM_MS = 4000;

// Cache em memória (útil em dev e execuções quentes na serverless) + headers de cache CDN.
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 400;
const cache = new Map();

function lerCache(chave) {
    const entry = cache.get(chave);
    if (!entry) return null;
    if (Date.now() > entry.expira) {
        cache.delete(chave);
        return null;
    }
    return entry.valor;
}

function gravarCache(chave, valor) {
    if (cache.size >= CACHE_MAX) {
        const primeira = cache.keys().next().value;
        if (primeira !== undefined) cache.delete(primeira);
    }
    cache.set(chave, { valor, expira: Date.now() + CACHE_TTL_MS });
}

function formatarSugestaoArcGIS(sug, idx) {
    const bruto = String(sug.text || '').trim();
    const semPais = bruto.replace(/,\s*(BRA|Brasil)$/i, '').trim();
    const partes = semPais
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);

    const titulo = partes[0] || semPais || 'Local sem nome';
    // Remove CEP solto no meio/fim dos detalhes para manter a linha limpa.
    const detalhesPartes = partes
        .slice(1)
        .filter((p) => !/^\d{5}(-\d{3})?$/.test(p));

    const detalhes = detalhesPartes.join(' · ');

    return {
        id: `arcgis-${idx}-${semPais.toLowerCase()}`,
        titulo,
        detalhes,
        texto: semPais,
        magicKey: sug.magicKey || null,
        lat: null,
        lng: null
    };
}

function formatarCandidatoArcGIS(cand, fallbackTexto) {
    const loc = cand?.location;
    if (!loc || !Number.isFinite(loc.y) || !Number.isFinite(loc.x)) {
        return null;
    }

    const attrs = cand.attributes || {};
    const titulo =
        attrs.PlaceName ||
        attrs.StAddr ||
        String(cand.address || fallbackTexto || '').split(',')[0].trim() ||
        'Local';

    const detalhes = [
        attrs.PlaceName && attrs.StAddr ? attrs.StAddr : null,
        attrs.Nbrhd,
        attrs.City
    ]
        .filter(Boolean)
        .join(' · ');

    const texto = String(attrs.Place_addr || cand.address || fallbackTexto || titulo)
        .replace(/,\s*(BRA|Brasil)$/i, '')
        .trim();

    return {
        id: `arcgis-cand-${loc.y.toFixed(5)},${loc.x.toFixed(5)}`,
        titulo,
        detalhes,
        texto,
        magicKey: null,
        lat: loc.y,
        lng: loc.x
    };
}

function formatarNominatim(item) {
    const lat = Number(item.lat);
    const lng = Number(item.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

    const a = item.address || {};
    const rua = [a.road, a.house_number].filter(Boolean).join(', ');
    const bairro = a.suburb || a.neighbourhood || a.quarter || '';
    const cidade = a.city || a.town || a.municipality || '';

    const titulo =
        item.name ||
        rua ||
        bairro ||
        cidade ||
        String(item.display_name || '').split(',')[0].trim() ||
        'Local sem nome';

    const detalhes = [
        item.name && rua && item.name !== rua ? rua : null,
        bairro && bairro !== titulo ? bairro : null,
        cidade && cidade !== titulo ? cidade : null
    ]
        .filter(Boolean)
        .join(' · ');

    return {
        id: `nom-${item.osm_type || 'x'}-${item.osm_id || `${lat},${lng}`}`,
        titulo,
        detalhes,
        texto: [titulo, bairro, cidade].filter(Boolean).join(', '),
        magicKey: null,
        lat,
        lng
    };
}

async function buscarSugestoesArcGIS(termo, limit, usarExtent) {
    const params = new URLSearchParams({
        text: termo,
        location: `${CENTRO_ABC.lng},${CENTRO_ABC.lat}`,
        countryCode: 'BRA',
        maxSuggestions: String(Math.min(limit + 2, 8)),
        f: 'json'
    });

    if (usarExtent) {
        params.set('searchExtent', EXTENT_ABC);
    }

    const res = await fetch(`${ARCGIS_SUGGEST_URL}?${params}`, {
        signal: AbortSignal.timeout(TIMEOUT_ARCGIS_MS)
    });

    if (!res.ok) throw new Error(`ArcGIS suggest ${res.status}`);

    const json = await res.json();
    if (json.error) throw new Error(json.error.message || 'ArcGIS error');

    const vistos = new Set();
    const lista = [];

    for (let i = 0; i < (json.suggestions || []).length; i++) {
        const raw = json.suggestions[i];
        if (raw.isCollection) continue;

        const item = formatarSugestaoArcGIS(raw, i);
        const chave = item.texto.toLowerCase();
        if (!chave || vistos.has(chave)) continue;

        vistos.add(chave);
        lista.push(item);

        if (lista.length >= limit) break;
    }

    return lista;
}

async function resolverArcGIS({ termo, magicKey, usarExtent }) {
    const params = new URLSearchParams({
        SingleLine: termo,
        maxLocations: '1',
        outFields: 'PlaceName,Place_addr,StAddr,Nbrhd,City',
        f: 'json'
    });

    if (magicKey) {
        params.set('magicKey', magicKey);
    } else {
        params.set('location', `${CENTRO_ABC.lng},${CENTRO_ABC.lat}`);
        params.set('sourceCountry', 'BRA');
        if (usarExtent) {
            params.set('searchExtent', EXTENT_ABC);
        }
    }

    const res = await fetch(`${ARCGIS_FIND_URL}?${params}`, {
        signal: AbortSignal.timeout(TIMEOUT_ARCGIS_MS)
    });

    if (!res.ok) throw new Error(`ArcGIS find ${res.status}`);

    const json = await res.json();
    if (json.error) throw new Error(json.error.message || 'ArcGIS error');

    const cand = json.candidates?.[0];
    if (!cand) return null;

    return formatarCandidatoArcGIS(cand, termo);
}

async function buscarNominatim(termo, limit, bounded) {
    const params = new URLSearchParams({
        q: termo,
        format: 'jsonv2',
        limit: String(limit),
        countrycodes: 'br',
        addressdetails: '1',
        viewbox: VIEWBOX_NOMINATIM
    });

    if (bounded) {
        params.set('bounded', '1');
    }

    const res = await fetch(`${NOMINATIM_URL}?${params}`, {
        headers: {
            'User-Agent': USER_AGENT,
            'Accept-Language': 'pt-BR,pt;q=0.9'
        },
        signal: AbortSignal.timeout(TIMEOUT_NOMINATIM_MS)
    });

    if (!res.ok) throw new Error(`Nominatim ${res.status}`);

    const json = await res.json();
    const vistos = new Set();
    const lista = [];

    for (const raw of Array.isArray(json) ? json : []) {
        const item = formatarNominatim(raw);
        if (!item || vistos.has(item.id)) continue;
        vistos.add(item.id);
        lista.push(item);
    }

    return lista;
}

export async function GET(request) {
    const { searchParams } = new URL(request.url);
    const termo = (searchParams.get('q') || '').trim();
    const magicKey = (searchParams.get('magicKey') || '').trim();
    const resolve = searchParams.get('resolve') === '1' || Boolean(magicKey);
    const limit = Math.min(Math.max(Number(searchParams.get('limit')) || 5, 1), 8);

    if (!magicKey && termo.length < 2) {
        return NextResponse.json(
            resolve ? { item: null } : { sugestoes: [] },
            { status: 200, headers: NO_CDN_CACHE_HEADERS }
        );
    }

    const chaveCache = resolve
        ? `res:${magicKey || termo.toLowerCase()}`
        : `sug:${limit}:${termo.toLowerCase()}`;

    const emCache = lerCache(chaveCache);
    if (emCache) {
        return NextResponse.json(emCache, {
            headers: {
                ...NO_CDN_CACHE_HEADERS,
                'X-Geocode-Cache': 'HIT'
            }
        });
    }

    // ───── Modo 1: Resolução de coordenada (magicKey ou texto direto) ─────
    if (resolve) {
        let item = null;

        try {
            item = await resolverArcGIS({
                termo,
                magicKey,
                usarExtent: true
            });

            // Se não achou dentro do ABC e não havia magicKey, amplia para Brasil priorizando ABC.
            if (!item && !magicKey) {
                item = await resolverArcGIS({
                    termo,
                    magicKey: '',
                    usarExtent: false
                });
            }
        } catch (err) {
            console.warn('ArcGIS resolve falhou, tentando Nominatim:', err?.message);
        }

        if (!item && termo.length >= 2) {
            try {
                const nom = await buscarNominatim(termo, 1, false);
                item = nom[0] || null;
            } catch (err) {
                console.warn('Nominatim resolve falhou:', err?.message);
            }
        }

        const payload = { item };
        if (item) gravarCache(chaveCache, payload);

        return NextResponse.json(payload, {
            headers: NO_CDN_CACHE_HEADERS
        });
    }

    // ───── Modo 2: Autocomplete de sugestões ─────
    let sugestoes = [];
    let fonte = 'arcgis';

    try {
        sugestoes = await buscarSugestoesArcGIS(termo, limit, true);

        // Se o usuário digitou um destino fora do ABC (ex: SP Capital, Guarulhos), amplia a busca.
        if (sugestoes.length === 0) {
            sugestoes = await buscarSugestoesArcGIS(termo, limit, false);
        }
    } catch (err) {
        console.warn('ArcGIS suggest falhou, tentando Nominatim:', err?.message);
        fonte = 'nominatim';
        try {
            sugestoes = await buscarNominatim(termo, limit, true);
            if (sugestoes.length === 0) {
                sugestoes = await buscarNominatim(termo, limit, false);
            }
        } catch (errNom) {
            console.warn('Nominatim suggest falhou:', errNom?.message);
        }
    }

    const payload = { sugestoes, fonte };
    if (sugestoes.length > 0) {
        gravarCache(chaveCache, payload);
    }

    return NextResponse.json(payload, {
        headers: NO_CDN_CACHE_HEADERS
    });
}
