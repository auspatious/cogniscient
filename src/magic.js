/**
 * Pure helpers for Clairic-powered Magic Search, shared between the Cloudflare
 * Worker (`/api/magic-search`) and the browser app (`src/main.js`).
 */

export const MAX_MAGIC_QUERY_LEN = 240;
export const SENTINEL2_MIN_DATE = '2015-06-23';
export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';

const ALLOWED_PROD_ORIGINS = new Set(['https://cogniscient.auspatious.com']);
const ALLOWED_WORKERS_DEV_HOST_RE = /^(?:[a-z0-9-]+-)?image-exporter\.alex-e5b\.workers\.dev$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Locks `/api/magic-search` to `https://cogniscient.auspatious.com` in
 * production, plus same-origin Cloudflare Workers preview/dev URLs under
 * `image-exporter.alex-e5b.workers.dev` (including `<hash>-image-exporter...`),
 * and `http://localhost` / `http://127.0.0.1` only when the Worker itself is
 * serving on localhost. Also rejects cross-site browser requests via
 * `Sec-Fetch-Site`.
 */
export function isAllowedMagicOrigin(request, requestUrl) {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin') {
    return false;
  }

  const origin = request.headers.get('origin');
  if (!origin) return false;
  if (ALLOWED_PROD_ORIGINS.has(origin) && origin === requestUrl.origin) return true;

  if (
    requestUrl.protocol === 'https:'
    && ALLOWED_WORKERS_DEV_HOST_RE.test(requestUrl.hostname)
    && origin === requestUrl.origin
  ) {
    return true;
  }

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
  const y = Number(todayIso.slice(0, 4));
  const m = Number(todayIso.slice(5, 7));
  const lastY = y - 1;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevM2 = String(prevM).padStart(2, '0');
  const prevLastDay = String(daysInMonth(prevY, prevM)).padStart(2, '0');

  return {
    model: 'clairic',
    reference_date: todayIso,
    state: `Today is ${todayIso}. Satellite imagery request: ${query}`,
    fields: {
      place: {
        type: 'text',
        instructions: 'Geocoder-friendly geographic location name only (e.g. "Hobart", "Snowbird, Utah", "Ba River, Fiji", "Eye of the Sahara") — exclude prepositions like "in", "for", or "over" and exclude any dates, months, years, or timeframes',
      },
      date_from: {
        type: 'date',
        instructions: `First day (YYYY-MM-DD) of any requested date, month, year, or relative period (e.g. "Jan 2019" -> 2019-01-01, "October this year" -> ${y}-10-01, "last year" -> ${lastY}-01-01, "this year" -> ${y}-01-01, "last month" -> ${prevY}-${prevM2}-01, "2020" -> 2020-01-01). Return null only when no time or date is mentioned or for "most recent"/"latest" — never return ${todayIso} unless the user explicitly asked for today`,
      },
      date_to: {
        type: 'date',
        instructions: `Last day (YYYY-MM-DD) of any requested date, month, year, or relative period (e.g. "Jan 2019" -> 2019-01-31, "October this year" -> ${y}-10-31, "last year" -> ${lastY}-12-31, "this year" -> ${todayIso}, "last month" -> ${prevY}-${prevM2}-${prevLastDay}, "2020" -> 2020-12-31). Return null only when no time or date is mentioned or for "most recent"/"latest" — never return ${todayIso} unless the user explicitly asked for today or a period ending now`,
      },
      max_cloud_cover: {
        type: 'number',
        integer: true,
        instructions: 'Explicit maximum cloud cover percentage 0 to 100 only if a specific percentage is mentioned (e.g. "under 20% clouds" -> 20). Return null for general words like "clear" or "cloud-free"',
      },
      visualisation_hint: {
        type: 'text',
        instructions: 'Any spectral index, band, or theme requested such as NDVI, NBR, MNDWI, NDWI, NDBI, NDMI, NDRE, false colour, burn scar, wildfire, flood, water, vegetation, crops, drought, urban, or null if not mentioned',
      },
      stretch_min: {
        type: 'number',
        instructions: 'Minimum display stretch value (vmin / min) if requested (0 to 15000 for RGB or single band, -1 to 1 for indices), or null if not mentioned',
      },
      stretch_max: {
        type: 'number',
        instructions: 'Maximum display stretch value (vmax / max / stretch) if requested (e.g. 4500 for "max 4500" or "stretch 4500", 0 to 15000 for RGB or single band, -1 to 1 for indices), or null if not mentioned',
      },
      gamma: {
        type: 'number',
        instructions: 'Display gamma value (0.05 to 2.0) if requested (e.g. 1.75 for "gamma 1.75"), or null if not mentioned',
      },
    },
  };
}

// Explicit spectral index / band-composite terms always win over loose
// landscape keywords (e.g. "NDVI over the Ba River" -> ndvi, not mndwi).
const EXPLICIT_PRESET_RULES = [
  [/\bnbr\b|burn[\s-]?scar|burn[\s-]?severity|bushfire|wildfire/i, 'nbr'],
  [/\bmndwi\b|flood(?:ing|ed)?|inundat/i, 'mndwi'],
  [/\bndwi\b/i, 'ndwi'],
  [/water[\s-]?index/i, 'mndwi'],
  [/\bndre\b|chlorophyll|red[\s-]?edge/i, 'ndre'],
  [/\bndmi\b|moisture[\s-]?stress|water[\s-]?stress|drought/i, 'ndmi'],
  [/\bndvi\b|vegetation[\s-]?health/i, 'ndvi'],
  [/\bndbi\b|built[\s-]?up/i, 'ndbi'],
  [/false[\s-]?colou?r|infrared|\bnir\b/i, 'false-color'],
  [/true[\s-]?colou?r|natural[\s-]?colou?r|\brgb\b/i, 'true-color'],
  [/single[\s-]?band|grayscale|greyscale|monochrome/i, 'single'],
];

// Loose natural-language themes — ONLY applied to Clairic's extracted
// `visualisation_hint` (never the raw query, where words like "river",
// "harbour", "city", "forest", or "green" often belong to the place name).
const THEME_PRESET_RULES = [
  [/burn|fire|char/i, 'nbr'],
  [/wetland|coast|estuar|harbour|harbor|river|lake|water/i, 'mndwi'],
  [/moisture/i, 'ndmi'],
  [/vegetat|forest|green|crop|farm|agricult|bushland|canopy|pasture/i, 'ndvi'],
  [/urban|city|suburb|development|concrete/i, 'ndbi'],
  [/photo/i, 'true-color'],
];

/** Maps a Clairic `visualisation_hint` to a Cogniscient preset ID (explicit first, then themes). */
export function mapPresetHint(hint) {
  if (!hint || typeof hint !== 'string') return null;
  for (const [re, id] of EXPLICIT_PRESET_RULES) {
    if (re.test(hint)) return id;
  }
  for (const [re, id] of THEME_PRESET_RULES) {
    if (re.test(hint)) return id;
  }
  return null;
}

/** Extracts only unambiguous spectral/visualisation requests from a raw user query. */
export function mapExplicitPreset(query) {
  if (!query || typeof query !== 'string') return null;
  for (const [re, id] of EXPLICIT_PRESET_RULES) {
    if (re.test(query)) return id;
  }
  return null;
}

/**
 * Generates clean Nominatim search variants for an extracted place string
 * (e.g. `"the Ba river in Fiji"` -> `["Ba river, Fiji", "the Ba river in Fiji"]`),
 * since Nominatim handles `"Place, Country"` far more reliably than `"Place in Country"`.
 */
export function placeQueryVariants(place) {
  if (!place || typeof place !== 'string') return [];
  const trimmed = place.trim();
  if (!trimmed) return [];
  const out = [];
  const add = (s) => {
    const clean = s.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').replace(/^,\s*|,\s*$/g, '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };

  // Prefer normalized comma form first when prepositions like "in"/"near"
  // join a feature and region (e.g. "Ba river in Fiji" -> "Ba river, Fiji"),
  // while leaving "of" untouched ("Eye of the Sahara", "Bay of Fires").
  const withoutLeadingThe = trimmed.replace(/^the\s+/i, '');
  const commaForm = withoutLeadingThe.replace(/\s+(?:in|near)\s+/i, ', ');
  if (commaForm !== withoutLeadingThe) add(commaForm);
  add(trimmed);
  if (withoutLeadingThe !== trimmed) add(withoutLeadingThe);
  return out;
}

const RECENCY_ONLY_RE = /\b(?:most\s+recent|latest|newest|current)\b/i;

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isValidIsoDate(iso) {
  if (!iso || typeof iso !== 'string' || !ISO_DATE_RE.test(iso)) return false;
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Normalizes and clamps a Clairic `[dateFrom, dateTo]` range against
 * `[SENTINEL2_MIN_DATE, todayIso]`. Ranges that overlap Sentinel-2's archive
 * are clamped to it; ranges wholly before Sentinel-2 launch or wholly in the
 * future are preserved verbatim so callers can report an accurate message
 * instead of silently substituting imagery from another period.
 */
function finalizeDateRange(rawFrom, rawTo, todayIso) {
  let dateFrom = isValidIsoDate(rawFrom) ? rawFrom : null;
  let dateTo = isValidIsoDate(rawTo) ? rawTo : null;

  if (dateFrom && !dateTo) {
    dateTo = addDaysIso(dateFrom, 14);
    dateFrom = addDaysIso(dateFrom, -14);
  } else if (!dateFrom && dateTo) {
    dateFrom = addDaysIso(dateTo, -30);
  } else if (dateFrom && dateTo) {
    if (dateFrom > dateTo) [dateFrom, dateTo] = [dateTo, dateFrom];
    // Expand an exact single-day extraction into a ±7-day window so Sentinel-2's
    // 5-day revisit finds a clean 100%-cover pass around that date.
    if (dateFrom === dateTo) {
      dateFrom = addDaysIso(dateFrom, -7);
      dateTo = addDaysIso(dateTo, 7);
    }
  } else {
    return { dateFrom: null, dateTo: null };
  }

  if (dateTo >= SENTINEL2_MIN_DATE && dateFrom <= todayIso) {
    if (dateFrom < SENTINEL2_MIN_DATE) dateFrom = SENTINEL2_MIN_DATE;
    if (dateTo > todayIso) dateTo = todayIso;
  }

  return { dateFrom, dateTo };
}

function acceptedValue(answer) {
  if (!answer || answer.value == null) return null;
  if (typeof answer.p_null === 'number' && answer.p_null >= 0.5) return null;
  return answer.value;
}

const INDEX_PRESETS = new Set(['ndvi', 'ndbi', 'mndwi', 'ndwi', 'ndmi', 'ndre', 'nbr']);

function clampStep(val, min, max, step) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const clamped = Math.max(min, Math.min(max, val));
  const snapped = Math.round(clamped / step) * step;
  return Number(snapped.toFixed(4));
}

/**
 * Normalizes a raw `@cf/cloudflare/clairic` response into a safe Cogniscient
 * search intent `{ place, dateFrom, dateTo, cloudCoverMax, preset, vmin, vmax, gamma }`.
 */
export function parseClairicResponse(res, todayIso, fallbackQuery = '') {
  const answers = res?.answers ?? res ?? {};

  const rawPlace = acceptedValue(answers.place);
  const place = typeof rawPlace === 'string' && rawPlace.trim() ? rawPlace.trim() : null;

  let rawFrom = acceptedValue(answers.date_from);
  let rawTo = acceptedValue(answers.date_to);
  // Guard against Clairic echoing the "Today is YYYY-MM-DD" context line when
  // the user only asked for "most recent" / "latest" with no explicit date.
  if (
    RECENCY_ONLY_RE.test(fallbackQuery)
    && rawFrom === todayIso
    && (!rawTo || rawTo === todayIso)
  ) {
    rawFrom = null;
    rawTo = null;
  }
  const { dateFrom, dateTo } = finalizeDateRange(rawFrom, rawTo, todayIso);

  const rawCloud = acceptedValue(answers.max_cloud_cover);
  let cloudCoverMax = null;
  if (typeof rawCloud === 'number' && Number.isFinite(rawCloud)) {
    cloudCoverMax = Math.max(0, Math.min(100, Math.round(rawCloud)));
  }

  const rawHint = acceptedValue(answers.visualisation_hint);
  const preset = mapExplicitPreset(fallbackQuery) ?? mapPresetHint(rawHint) ?? 'true-color';

  const isIndex = INDEX_PRESETS.has(preset);
  const [lo, hi, step] = isIndex ? [-1, 1, 0.01] : [0, 15000, 50];
  let vmin = clampStep(acceptedValue(answers.stretch_min), lo, hi, step);
  let vmax = clampStep(acceptedValue(answers.stretch_max), lo, hi, step);
  if (vmin != null && vmax != null && vmin > vmax) [vmin, vmax] = [vmax, vmin];
  if (vmin != null && vmax != null && vmin === vmax) {
    vmin = null;
    vmax = null;
  }
  const gamma = clampStep(acceptedValue(answers.gamma), 0.05, 2, 0.05);

  return { place, dateFrom, dateTo, cloudCoverMax, preset, vmin, vmax, gamma };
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
