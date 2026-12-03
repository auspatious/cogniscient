/**
 * Pure helpers for Clairic-powered Magic Search, shared between the Cloudflare
 * Worker (`/api/magic-search`) and the browser app (`src/main.js`).
 */

export const MAX_MAGIC_QUERY_LEN = 240;
export const SENTINEL2_MIN_DATE = '2015-06-23';
export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';

const ALLOWED_PROD_ORIGINS = new Set(['https://cogniscient.auspatious.com']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Locks `/api/magic-search` to `https://cogniscient.auspatious.com` in
 * production, allowing `http://localhost` / `http://127.0.0.1` only when the
 * Worker itself is serving on localhost (local dev). Also rejects cross-site
 * browser requests via `Sec-Fetch-Site`.
 */
export function isAllowedMagicOrigin(request, requestUrl) {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return false;
  }

  const origin = request.headers.get('origin');
  if (!origin) return false;
  if (ALLOWED_PROD_ORIGINS.has(origin)) return true;

  const isLocalHost = requestUrl.hostname === 'localhost' || requestUrl.hostname === '127.0.0.1';
  if (isLocalHost) {
    try {
      const parsed = new URL(origin);
      return (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
        && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
    } catch {
      return false;
    }
  }
  return false;
}

/** Builds the typed schema payload for Cloudflare Workers AI `@cf/cloudflare/clairic`. */
export function buildClairicPayload(query, todayIso) {
  return {
    model: 'clairic',
    state: `Today is ${todayIso}. Satellite imagery request: ${query}`,
    fields: {
      place: {
        type: 'text',
        instructions: 'Geographic location, city, landmark, river, park, island, or region to view',
      },
      date_from: {
        type: 'date',
        instructions: 'Start date of the requested timeframe in YYYY-MM-DD resolved relative to today, or null if no timeframe is mentioned',
      },
      date_to: {
        type: 'date',
        instructions: 'End date of the requested timeframe in YYYY-MM-DD resolved relative to today, or null if no timeframe is mentioned',
      },
      max_cloud_cover: {
        type: 'number',
        integer: true,
        instructions: 'Maximum acceptable cloud cover percentage 0 to 100 if mentioned (e.g. cloud-free or clear sky is 10; partly cloudy is 40), or null if clouds are not mentioned',
      },
      visualisation_hint: {
        type: 'text',
        instructions: 'Any spectral index, band, or theme requested such as NDVI, NBR, MNDWI, NDWI, NDBI, NDMI, NDRE, false colour, burn scar, wildfire, flood, water, vegetation, crops, drought, urban, or null if not mentioned',
      },
    },
  };
}

const PRESET_RULES = [
  [/\bnbr\b|burn|fire|bushfire|wildfire|char/i, 'nbr'],
  [/\bmndwi\b|flood|inundat|wetland|coast|estuar|harbour|harbor|river|lake|water/i, 'mndwi'],
  [/\bndwi\b/i, 'ndwi'],
  [/\bndre\b|chlorophyll|red[\s-]?edge/i, 'ndre'],
  [/\bndmi\b|moisture|drought|water[\s-]?stress/i, 'ndmi'],
  [/\bndvi\b|vegetat|forest|green|crop|farm|agricult|bushland|canopy|pasture/i, 'ndvi'],
  [/\bndbi\b|urban|built[\s-]?up|city|suburb|development|concrete/i, 'ndbi'],
  [/false[\s-]?colo|infrared|\bnir\b/i, 'false-color'],
  [/true[\s-]?colo|natural|\brgb\b|photo/i, 'true-color'],
  [/single[\s-]?band|grayscale|greyscale|monochrome/i, 'single'],
];

/** Maps a free-text visualisation hint (or raw query fallback) to a Cogniscient preset ID. */
export function mapPresetHint(hint) {
  if (!hint || typeof hint !== 'string') return null;
  for (const [re, id] of PRESET_RULES) {
    if (re.test(hint)) return id;
  }
  return null;
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function clampDate(iso, todayIso) {
  if (!iso || typeof iso !== 'string' || !ISO_DATE_RE.test(iso)) return null;
  if (iso < SENTINEL2_MIN_DATE) return SENTINEL2_MIN_DATE;
  if (iso > todayIso) return todayIso;
  return iso;
}

function acceptedValue(answer) {
  if (!answer || answer.value == null) return null;
  if (typeof answer.p_null === 'number' && answer.p_null >= 0.5) return null;
  return answer.value;
}

/**
 * Normalizes a raw `@cf/cloudflare/clairic` response into a safe Cogniscient
 * search intent `{ place, dateFrom, dateTo, cloudCoverMax, preset }`.
 */
export function parseClairicResponse(res, todayIso, fallbackQuery = '') {
  const answers = res?.answers ?? res ?? {};

  const rawPlace = acceptedValue(answers.place);
  const place = typeof rawPlace === 'string' && rawPlace.trim() ? rawPlace.trim() : null;

  let dateFrom = clampDate(acceptedValue(answers.date_from), todayIso);
  let dateTo = clampDate(acceptedValue(answers.date_to), todayIso);

  if (dateFrom && !dateTo) {
    dateTo = clampDate(addDaysIso(dateFrom, 14), todayIso);
    dateFrom = clampDate(addDaysIso(dateFrom, -14), todayIso);
  } else if (!dateFrom && dateTo) {
    dateFrom = clampDate(addDaysIso(dateTo, -30), todayIso);
  } else if (dateFrom && dateTo) {
    if (dateFrom > dateTo) [dateFrom, dateTo] = [dateTo, dateFrom];
    // Expand an exact single-day extraction into a ±7-day window so Sentinel-2's
    // 5-day revisit finds a clean 100%-cover pass around that date.
    if (dateFrom === dateTo) {
      dateFrom = clampDate(addDaysIso(dateFrom, -7), todayIso);
      dateTo = clampDate(addDaysIso(dateTo, 7), todayIso);
    }
  }

  const rawCloud = acceptedValue(answers.max_cloud_cover);
  let cloudCoverMax = null;
  if (typeof rawCloud === 'number' && Number.isFinite(rawCloud)) {
    cloudCoverMax = Math.max(0, Math.min(100, Math.round(rawCloud)));
  }

  const rawHint = acceptedValue(answers.visualisation_hint);
  const preset = mapPresetHint(rawHint) ?? mapPresetHint(fallbackQuery) ?? 'true-color';

  return { place, dateFrom, dateTo, cloudCoverMax, preset };
}

/**
 * Picks the clearest 100%-coverage day (`coverage >= 99.5`) from `itemsByDay`,
 * breaking ties by most recent date. If no day achieves 100% coverage, falls
 * back to the highest-coverage (then lowest-cloud) day.
 */
export function pickBestDay(itemsByDay) {
  if (!Array.isArray(itemsByDay) || !itemsByDay.length) return null;
  const usable = itemsByDay.filter((g) => (g.renderItems?.length ?? g.items?.length ?? 0) > 0);
  if (!usable.length) return null;

  const cloudOf = (g) => (typeof g.meanCloud === 'number' ? g.meanCloud : 100);
  const coverOf = (g) => (typeof g.coverage === 'number' ? g.coverage : 0);

  const fullCover = usable.filter((g) => coverOf(g) >= 99.5);
  if (fullCover.length) {
    fullCover.sort((a, b) => (cloudOf(a) - cloudOf(b)) || b.day.localeCompare(a.day));
    return { group: fullCover[0], isFullCover: true };
  }

  const sorted = [...usable].sort((a, b) => {
    const covDiff = coverOf(b) - coverOf(a);
    if (Math.abs(covDiff) > 5) return covDiff;
    const cloudDiff = cloudOf(a) - cloudOf(b);
    if (cloudDiff !== 0) return cloudDiff;
    return b.day.localeCompare(a.day);
  });
  return { group: sorted[0], isFullCover: false };
}

/**
 * Adapts a geocoded place bbox `[w, s, e, n]` into a sensible auto-drawn
 * export box: shrinks huge regions (e.g. states/countries) symmetrically around
 * their centre so the box stays well under `HARD_LIMIT_KM2`, and pads tiny
 * point landmarks so Sentinel-2 imagery has meaningful surrounding context.
 */
export function fitBoxUnderLimit(bbox, { maxKm2 = 2500, minSpanDeg = 0.05 } = {}) {
  let [w, s, e, n] = bbox;
  const midLng = (w + e) / 2;
  const midLat = Math.max(-84, Math.min(84, (s + n) / 2));

  let spanLng = Math.abs(e - w);
  let spanLat = Math.abs(n - s);
  if (spanLng < minSpanDeg) spanLng = minSpanDeg;
  if (spanLat < minSpanDeg) spanLat = minSpanDeg;

  const cosLat = Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
  const areaKm2 = (spanLat * 111.32) * (spanLng * 111.32 * cosLat);
  if (areaKm2 > maxKm2) {
    const scale = Math.sqrt(maxKm2 / areaKm2);
    spanLng *= scale;
    spanLat *= scale;
  }

  w = Math.max(-180, midLng - spanLng / 2);
  e = Math.min(180, midLng + spanLng / 2);
  s = Math.max(-85, midLat - spanLat / 2);
  n = Math.min(85, midLat + spanLat / 2);
  return [w, s, e, n];
}
