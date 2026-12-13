/* Reverse geocoding for download file names.
   Combines OSM Nominatim (/reverse with natural + manmade layers and extratags)
   with a bounded Wikidata geo-box fallback so zoomed-in boxes name the actual
   landmark (e.g. Sydney Harbour Bridge, Sydney Opera House, Uluru) even when
   the box centre lands on a nearby road, cloakroom, carpark, or open water.
   Failures are non-fatal: the caller just omits the place name. */

const cache = new Map();
const inFlight = new Map();

// Nominatim and Wikidata block anonymous non-browser clients, so the CLI has
// to identify itself; browsers can't set User-Agent and don't need to.
const uaHeaders = globalThis.window
  ? {}
  : { 'User-Agent': 'cogniscient-cli (https://github.com/auspatious/cogniscient)' };

export function slugify(name) {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip diacritics
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

// Nominatim only matches POIs, bridges, and landmarks at zoom=18, so keep
// zoom=18 up to ~10 km boxes (0.1 deg) before stepping down to suburb/city/state.
export function zoomForExtent(extentDeg) {
  if (extentDeg >= 2) return 6;    // state / region
  if (extentDeg >= 0.5) return 8;  // county / large region
  if (extentDeg >= 0.2) return 10; // city / metro
  if (extentDeg >= 0.1) return 14; // suburb / district
  return 18;                       // landmark / local feature
}

const NOISE_CATEGORIES = new Set([
  'highway', 'railway', 'shop', 'office', 'craft', 'club',
  'healthcare', 'emergency', 'military', 'landuse',
]);

const NOISE_ADDRESSTYPES = new Set([
  'road', 'highway', 'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'service', 'unclassified', 'footway', 'cycleway', 'path', 'track',
  'building', 'house', 'house_number', 'postcode', 'timezone', 'watershed',
  'military', 'shop', 'office', 'industrial', 'commercial', 'residential',
  'retail', 'parking', 'subdivision', 'quarter', 'city_block', 'plot',
  'allotments', 'farmyard', 'railway',
]);

const NOISE_AMENITIES = new Set([
  'parking', 'bench', 'toilets', 'cloakroom', 'fast_food', 'cafe', 'restaurant',
  'bar', 'pub', 'fuel', 'bank', 'atm', 'pharmacy', 'waste_basket', 'recycling',
  'drinking_water', 'bicycle_parking', 'shelter', 'vending_machine', 'post_box',
  'telephone',
]);

const LANDMARK_BUILDINGS = new Set([
  'opera_house', 'cathedral', 'castle', 'palace', 'stadium', 'train_station',
  'basilica', 'temple', 'mosque', 'synagogue', 'lighthouse',
]);

const LANDMARK_CATEGORIES = new Set([
  'man_made', 'natural', 'tourism', 'historic', 'waterway', 'aeroway', 'leisure',
]);

const LANDMARK_TYPES = new Set([
  'bridge', 'tower', 'lighthouse', 'dam', 'pier', 'observatory',
  'attraction', 'viewpoint', 'museum', 'zoo', 'aquarium', 'theme_park',
  'peak', 'volcano', 'bay', 'beach', 'cape', 'peninsula', 'glacier',
  'bare_rock', 'reef', 'cliff', 'crater', 'water', 'strait', 'island',
  'archipelago', 'waterfall', 'monument', 'castle', 'fort', 'ruins',
  'national_park', 'nature_reserve', 'park', 'stadium', 'aerodrome',
]);

const PLACE_ADDRESSTYPES = new Set([
  'suburb', 'hamlet', 'village', 'town', 'city', 'municipality', 'county',
  'state_district', 'neighbourhood', 'borough', 'city_district', 'locality',
]);

/**
 * Interprets a Nominatim `/reverse` response into `{ landmark, local, broad, address }`.
 * `landmark` is only populated when the matched feature is a genuine landmark or
 * notable natural feature whose scale fits the drawn box.
 */
export function classifyNominatim(j, extentDeg) {
  const a = j?.address || {};
  const local =
    a.hamlet || a.suburb || a.village || a.town || a.city ||
    a.municipality || a.county || a.state_district || null;
  const broad = a.state || a.territory || a.island || a.country || null;

  const name = j?.name?.trim();
  if (!name) return { landmark: null, local, broad, address: a };

  const cat = j.category || '';
  const type = j.type || '';
  const addrType = j.addresstype || '';
  const isNotable = (j.importance ?? 0) >= 0.2 || Boolean(j.extratags?.wikipedia || j.extratags?.wikidata);

  // Drop obvious noise (roads, shops, benches, timezones, watersheds, plain buildings).
  if (NOISE_CATEGORIES.has(cat) || NOISE_ADDRESSTYPES.has(addrType)) {
    return { landmark: null, local, broad, address: a };
  }
  if (cat === 'boundary' && (type === 'timezone' || type === 'watershed')) {
    return { landmark: null, local, broad, address: a };
  }
  if (cat === 'building' && !LANDMARK_BUILDINGS.has(type)) {
    return { landmark: null, local, broad, address: a };
  }
  if (cat === 'amenity' && (NOISE_AMENITIES.has(type) || !isNotable)) {
    return { landmark: null, local, broad, address: a };
  }

  // Reject tiny point features (e.g. a 5 m lighthouse) when the box is city-scale.
  if (extentDeg >= 0.1 && Array.isArray(j.boundingbox) && j.boundingbox.length === 4) {
    const [s, n, w, e] = j.boundingbox.map(Number);
    const featSpan = Math.max(n - s, e - w);
    if (Number.isFinite(featSpan) && featSpan < extentDeg * 0.02) {
      return { landmark: null, local, broad, address: a };
    }
  }

  const isLandmarkKind =
    LANDMARK_CATEGORIES.has(cat) ||
    LANDMARK_TYPES.has(type) ||
    LANDMARK_TYPES.has(addrType) ||
    (cat === 'building' && LANDMARK_BUILDINGS.has(type)) ||
    (cat === 'boundary' && (type === 'national_park' || type === 'protected_area'));

  if (isLandmarkKind && (isNotable || LANDMARK_TYPES.has(type) || LANDMARK_TYPES.has(addrType))) {
    return { landmark: name, local, broad, address: a };
  }

  if (PLACE_ADDRESSTYPES.has(addrType)) {
    return { landmark: null, local: name, broad, address: a };
  }

  return { landmark: null, local, broad, address: a };
}

function parseWktPoint(wkt) {
  const m = wkt?.match(/Point\(([-\d.]+)\s+([-\d.]+)\)/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Ranks Wikidata SPARQL bindings inside `bbox` by Wikipedia sitelink count
 * weighted by proximity to the box centre.
 */
export function pickWikidataLandmark(bindings, [w, s, e, n], { skipNames = new Set(), wide = false } = {}) {
  const cx = (w + e) / 2;
  const cy = (s + n) / 2;
  const halfW = (e - w) / 2 || 1e-6;
  const halfH = (n - s) / 2 || 1e-6;
  const exp = wide ? 0.5 : 1.5;
  const floor = wide ? 0.1 : 0.05;

  let best = null;
  for (const b of bindings ?? []) {
    const label = b.itemLabel?.value?.trim();
    if (!label || /^Q\d+$/.test(label)) continue;
    if (skipNames.has(label.toLowerCase())) continue;
    const sitelinks = Number(b.sitelinks?.value ?? 0);
    if (!Number.isFinite(sitelinks) || sitelinks < 2) continue;
    const pt = parseWktPoint(b.coord?.value);
    const d = pt ? Math.hypot((pt[0] - cx) / halfW, (pt[1] - cy) / halfH) / Math.SQRT2 : 1;
    const score = sitelinks * Math.pow(Math.max(floor, 1 - d), exp);
    if (!best || score > best.score) best = { name: label, sitelinks, score };
  }
  return best;
}

// Bounded Wikidata geo-box lookup: finds the most notable named landmark or
// geographic feature *inside* the drawn box (filtering out dated events via
// P585), solving single-point reverse-geocode misses (off-centre landmarks,
// inner rooms/carparks, and open-water / island boxes).
async function landmarkIn([w, s, e, n], opts, timeoutMs = 4000) {
  const sparql = `SELECT ?itemLabel ?sitelinks ?coord WHERE {
    SERVICE wikibase:box {
      ?item wdt:P625 ?coord .
      bd:serviceParam wikibase:cornerSouthWest "Point(${w} ${s})"^^geo:wktLiteral .
      bd:serviceParam wikibase:cornerNorthEast "Point(${e} ${n})"^^geo:wktLiteral .
    }
    ?item wikibase:sitelinks ?sitelinks .
    FILTER(?sitelinks >= 2)
    FILTER NOT EXISTS { ?item wdt:P585 ?date }
    SERVICE wikibase:label { bd:serviceParam wikibase:language "en" . }
  } ORDER BY DESC(?sitelinks) LIMIT 12`;

  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;
  const res = await fetch(url, {
    headers: { ...uaHeaders, Accept: 'application/sparql-results+json' },
    signal: AbortSignal.timeout(Math.max(200, timeoutMs)),
  });
  if (!res.ok) return null;
  const j = await res.json();
  return pickWikidataLandmark(j.results?.bindings, [w, s, e, n], opts);
}

/**
 * Returns a human-readable place label (e.g. "Sydney Harbour Bridge", "Weipa")
 * for the drawn export bbox [w, s, e, n], or null. `timeoutMs` caps total
 * lookup time so edge link-preview handlers never stall.
 */
export async function placeLabel([w, s, e, n], { timeoutMs = 4000 } = {}) {
  const lon = (w + e) / 2;
  const lat = (s + n) / 2;
  const extent = Math.max(e - w, n - s);
  const zoom = zoomForExtent(extent);
  const key = `${w.toFixed(3)},${s.toFixed(3)},${e.toFixed(3)},${n.toFixed(3)}`;
  if (cache.has(key)) return cache.get(key);
  if (inFlight.has(key)) return inFlight.get(key);

  const pending = (async () => {
    const deadline = Date.now() + timeoutMs;
    let label = null;
    try {
      const url =
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
        `&lat=${lat}&lon=${lon}&zoom=${zoom}&layer=address,poi,natural,manmade&extratags=1&accept-language=en`;
      const res = await fetch(url, { headers: uaHeaders, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const nom = classifyNominatim(await res.json(), extent);
        let name = nom.landmark;

        // When Nominatim didn't already land on a notable landmark, query
        // Wikidata inside the drawn box:
        //  - Small boxes (< 0.1 deg, ~10 km): catch landmarks slightly off-centre
        //    or shadowed by an inner room/carpark/road (Opera House, Mt Wellington,
        //    Harbour Bridge). Only override a known suburb/town if genuinely notable.
        //  - Medium boxes (0.1–2 deg) with only a state/country: name the most
        //    prominent island/park/feature inside open-water or wilderness boxes.
        const remaining = deadline - Date.now();
        if (!name && remaining > 250 && (extent < 0.1 || (!nom.local && extent < 2))) {
          const wide = extent >= 0.1;
          const a = nom.address;
          const skipNames = wide
            ? new Set()
            : new Set(
              [a.city, a.state, a.territory, a.country, a.county, a.municipality]
                .filter(Boolean)
                .map((v) => v.toLowerCase()),
            );
          try {
            const hit = await landmarkIn([w, s, e, n], { skipNames, wide }, remaining);
            if (hit) {
              const beatsLocal = nom.local ? (hit.score >= 8 && hit.sitelinks >= 10) : hit.score >= 1;
              if (beatsLocal) name = hit.name;
            }
          } catch {
            /* Wikidata timeout / rate-limit: fall through silently to Nominatim */
          }
        }

        name ||= nom.local || nom.broad;
        if (name) label = name.trim() || null;
      }
    } catch {
      /* offline, timeout, or blocked: fine, no place name */
    }
    if (label !== null || timeoutMs >= 4000) cache.set(key, label);
    return label;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, pending);
  return pending;
}

/** Returns a slugified place name for the drawn export bbox [w, s, e, n], or null. */
export async function placeName(bbox) {
  const label = await placeLabel(bbox);
  return label ? slugify(label) || null : null;
}

/**
 * Forward-geocodes free text to candidate places (for the Search panel's
 * "jump to a place" box). Each result's `bbox` is [west, south, east,
 * north], ready for `map.fitBounds`. Returns [] on any failure — same
 * "silent, caller just gets nothing" contract as placeName.
 */
export async function searchPlaces(query, signal) {
  if (!query.trim()) return [];
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(query)}&limit=5`;
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const results = await res.json();
    return results.map((r) => {
      const parts = String(r.display_name || '').split(',').map((s) => s.trim()).filter(Boolean);
      const title = r.name?.trim() || parts[0] || r.display_name || '';
      const rest = parts[0] === title ? parts.slice(1) : parts;
      const rawKind = r.addresstype || r.type || '';
      const kind = rawKind && rawKind !== 'yes' && rawKind !== 'administrative'
        ? rawKind.replace(/_/g, ' ')
        : '';
      return {
        label: r.display_name,
        title,
        subtitle: rest.join(', '),
        kind,
        lon: Number(r.lon),
        lat: Number(r.lat),
        bbox: [Number(r.boundingbox[2]), Number(r.boundingbox[0]), Number(r.boundingbox[3]), Number(r.boundingbox[1])],
      };
    });
  } catch {
    return [];
  }
}
