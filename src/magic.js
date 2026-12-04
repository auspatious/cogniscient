/**
 * Pure helpers for Clairic-powered Magic Search, shared between the Cloudflare
 * Worker (`/api/magic-search`) and the browser app (`src/main.js`).
 */

import { SELECTABLE_PRESET_IDS, PRESET_BY_ID, vizRangesForPreset } from './presets.js';

export const MAX_MAGIC_QUERY_LEN = 240;
export const SENTINEL2_MIN_DATE = '2015-06-23';
export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';

export const MAGIC_PRESETS = SELECTABLE_PRESET_IDS;
const MAGIC_PRESETS_SET = new Set(MAGIC_PRESETS);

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

/**
 * Builds the typed schema payload for Cloudflare Workers AI
 * `@cf/cloudflare/clairic`. Uses a single `text` field (`place`) and an `enum`
 * field (`preset`) so Clairic resolves everything in 2 fast passes.
 */
export function buildClairicPayload(query, todayIso) {
  const y = Number(todayIso.slice(0, 4));
  const m = Number(todayIso.slice(5, 7));
  const lastY = y - 1;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevM2 = String(prevM).padStart(2, '0');
  const prevLastDay = String(daysInMonth(prevY, prevM)).padStart(2, '0');
  const lastJulyY = m > 7 ? y : lastY;
  const yesterdayIso = addDaysIso(todayIso, -1);
  const weekAgoIso = addDaysIso(todayIso, -7);

  return {
    model: 'clairic',
    reference_date: todayIso,
    // Keep `state` to the user's query only (never plant `todayIso` in `state`,
    // or Clairic's date extractor echoes today's date on relative phrases).
    state: query,
    fields: {
      place: {
        type: 'text',
        instructions: 'Geocoder-friendly geographic location name only (e.g. "Hobart", "San Francisco Bay", "Snowbird, Utah", "Ba River, Fiji", "Eye of the Sahara") — exclude prepositions like "in", "for", or "over" and exclude any dates, months, years, or timeframes',
      },
      date_from: {
        type: 'date',
        instructions: `First day (YYYY-MM-DD) of any requested date, month, year, or relative period anchored to reference_date ${todayIso} (e.g. "today" -> ${todayIso}, "yesterday" -> ${yesterdayIso}, "14 June 2023" -> 2023-06-14, "last week" -> ${weekAgoIso}, "June 2023" -> 2023-06-01, "last July" -> ${lastJulyY}-07-01, "October this year" -> ${y}-10-01, "last month" -> ${prevY}-${prevM2}-01, "last year" -> ${lastY}-01-01, "this year" -> ${y}-01-01). Return null when no time or date is mentioned or for "most recent"/"latest"`,
      },
      date_to: {
        type: 'date',
        instructions: `Last day (YYYY-MM-DD) of any requested date, month, year, or relative period anchored to reference_date ${todayIso} (e.g. "today" -> ${todayIso}, "yesterday" -> ${yesterdayIso}, "14 June 2023" -> 2023-06-14, "last week" -> ${todayIso}, "June 2023" -> 2023-06-30, "last July" -> ${lastJulyY}-07-31, "October this year" -> ${y}-10-31, "last month" -> ${prevY}-${prevM2}-${prevLastDay}, "last year" -> ${lastY}-12-31, "this year" -> ${todayIso}). Return null when no time or date is mentioned or for "most recent"/"latest"`,
      },
      max_cloud_cover: {
        type: 'number',
        integer: true,
        instructions: 'Explicit maximum cloud cover percentage 0 to 100 only if a specific percentage is mentioned (e.g. "under 20% clouds" -> 20). Return null for general words like "clear" or "cloud-free"',
      },
      preset: {
        type: 'enum',
        enum: MAGIC_PRESETS,
        instructions: 'Spectral preset if requested: "mndwi" for MNDWI, water index, water levels, flooding, or asking to show/highlight water (e.g. "Show me the water over San Francisco Bay"); "ndwi" only for explicit NDWI; "ndvi" for NDVI, vegetation, plants, crops, crop health; "nbr" for NBR, burn scar, wildfire, bushfire; "false-color" for false colour / NIR / infrared; "ndbi" for NDBI / urban / built-up; "ndmi" for NDMI / moisture / drought; "ndre" for NDRE / chlorophyll / red edge; "single" for single band / grayscale; "true-color" for natural RGB or plain views. Return null or "true-color" when no spectral analysis is requested — do not pick a spectral index just because a place name contains "Bay", "River", "Harbour", "City", or "Forest"',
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

/** Extracts only unambiguous spectral/visualisation requests from a raw user query. */
export function mapExplicitPreset(query) {
  if (!query || typeof query !== 'string') return null;
  for (const [re, id] of EXPLICIT_PRESET_RULES) {
    if (re.test(query)) return id;
  }
  return null;
}

/** Validates an enum preset value returned by Clairic (exact ID or explicit index name). */
export function normalizePresetId(val) {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim().toLowerCase();
  if (MAGIC_PRESETS_SET.has(trimmed)) return trimmed;
  return mapExplicitPreset(val);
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

  // Strip stray leading prepositions ("near Los Angeles", "around Tokyo Bay",
  // "over the Ba river in Fiji") before normalizing internal "in"/"near".
  const strippedPrep = trimmed.replace(/^(?:over|in|near|around|of|at|for|on)\s+/i, '');
  const withoutLeadingThe = strippedPrep.replace(/^the\s+/i, '');
  const commaForm = withoutLeadingThe.replace(/\s+(?:in|near)\s+/i, ', ');
  if (commaForm !== withoutLeadingThe) add(commaForm);
  if (strippedPrep !== trimmed) add(withoutLeadingThe);
  add(trimmed);
  if (withoutLeadingThe !== trimmed) add(withoutLeadingThe);
  return out;
}

const EXPLICIT_TODAY_RE = /\b(?:today|this\s+morning|right\s+now)\b/i;
const OPEN_ENDED_FROM_RE = /\b(?:since|after|from)\b/i;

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
 * Computes a focused `[dateFrom, dateTo]` window (±`halfWindowDays`, default 15)
 * around a selected `day`, clamped to `[minDate, maxDate]`. Used when Magic
 * Search picks a single clear day from a wide range (such as a full year) so
 * the When panel stays centered on that date and subsequent viewport searches
 * never truncate it away.
 */
export function narrowDateWindow(day, minDate, maxDate, halfWindowDays = 15) {
  let dateFrom = addDaysIso(day, -halfWindowDays);
  let dateTo = addDaysIso(day, halfWindowDays);
  if (minDate && dateFrom < minDate) dateFrom = minDate;
  if (dateFrom < SENTINEL2_MIN_DATE) dateFrom = SENTINEL2_MIN_DATE;
  if (maxDate && dateTo > maxDate) dateTo = maxDate;
  if (dateFrom > day) dateFrom = day;
  if (dateTo < day) dateTo = day;
  return { dateFrom, dateTo };
}

/**
 * Normalizes and clamps a Clairic `[dateFrom, dateTo]` range against
 * `[SENTINEL2_MIN_DATE, todayIso]`. Ranges that overlap Sentinel-2's archive
 * are clamped to it; ranges wholly before Sentinel-2 launch or wholly in the
 * future are preserved verbatim so callers can report an accurate message
 * instead of silently substituting imagery from another period.
 */
function finalizeDateRange(rawFrom, rawTo, todayIso, fallbackQuery = '') {
  let dateFrom = isValidIsoDate(rawFrom) ? rawFrom : null;
  let dateTo = isValidIsoDate(rawTo) ? rawTo : null;

  if (dateFrom && !dateTo) {
    // Open-ended phrases like "since June 2024" run through today; otherwise a
    // lone date_from (e.g. "Hobart on Dec 2" or "New York yesterday") stays a
    // single target day so resolveMagicSearch can prioritise that exact date.
    dateTo = OPEN_ENDED_FROM_RE.test(fallbackQuery) ? todayIso : dateFrom;
  } else if (!dateFrom && dateTo) {
    dateFrom = addDaysIso(dateTo, -30);
  } else if (dateFrom && dateTo) {
    if (dateFrom > dateTo) [dateFrom, dateTo] = [dateTo, dateFrom];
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
  // Guard against Clairic echoing `reference_date` (`todayIso`) as a single-day
  // result unless the user explicitly asked for "today" or that exact date.
  const askedForToday = EXPLICIT_TODAY_RE.test(fallbackQuery) || fallbackQuery.includes(todayIso);
  if (
    !askedForToday
    && rawFrom === todayIso
    && (!rawTo || rawTo === todayIso)
  ) {
    rawFrom = null;
    rawTo = null;
  }
  const { dateFrom, dateTo } = finalizeDateRange(rawFrom, rawTo, todayIso, fallbackQuery);

  const rawCloud = acceptedValue(answers.max_cloud_cover);
  let cloudCoverMax = null;
  if (typeof rawCloud === 'number' && Number.isFinite(rawCloud)) {
    cloudCoverMax = Math.max(0, Math.min(100, Math.round(rawCloud)));
  }

  const preset = mapExplicitPreset(fallbackQuery)
    ?? normalizePresetId(acceptedValue(answers.preset))
    ?? 'true-color';

  const ranges = vizRangesForPreset(preset);
  const [lo, hi, step] = ranges.vmin;
  const [gLo, gHi, gStep] = ranges.gamma;
  let vmin = clampStep(acceptedValue(answers.stretch_min), lo, hi, step);
  let vmax = clampStep(acceptedValue(answers.stretch_max), lo, hi, step);
  if (vmin != null && vmax != null && vmin > vmax) [vmin, vmax] = [vmax, vmin];
  if (vmin != null && vmax != null && vmin === vmax) {
    vmin = null;
    vmax = null;
  }
  const gamma = clampStep(acceptedValue(answers.gamma), gLo, gHi, gStep);

  return { place, dateFrom, dateTo, cloudCoverMax, preset, vmin, vmax, gamma };
}

function dayDelta(fromIso, toIso) {
  return Math.round(
    (Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400_000,
  );
}

/**
 * Formats a clear user-facing notice when a single-day query (e.g. "Brisbane
 * today" or "New York yesterday") had no Sentinel-2 overpass on `targetDay`
 * and Magic Search fell back to the nearest available pass `chosenDay`.
 */
export function formatNearestDayNotice(targetDay, chosenDay) {
  if (!targetDay || !chosenDay || targetDay === chosenDay) return null;
  const diff = dayDelta(targetDay, chosenDay);
  const abs = Math.abs(diff);
  const unit = abs === 1 ? 'day' : 'days';
  const dir = diff < 0 ? 'earlier' : 'later';
  return `No Sentinel-2 pass on ${targetDay} — showing nearest pass from ${chosenDay} (${abs} ${unit} ${dir}).`;
}

/**
 * Picks the best acquisition day from `itemsByDay`:
 *  - Normal date ranges (`targetDay = null`): strictly prefers 100%-coverage
 *    days (`coverage >= 99.5`) with the lowest cloud cover, breaking ties by
 *    most recent date; falls back to the clearest day within 5% of max cover.
 *  - Single-day queries (`targetDay = 'YYYY-MM-DD'`): prefers an exact pass on
 *    `targetDay` first (even if cloudier than an earlier day); otherwise picks
 *    the nearest 100%-coverage day in time (tie-break: lower cloud, more
 *    recent), falling back to the nearest day within 5% of max cover.
 */
export function pickBestDay(itemsByDay, { targetDay = null } = {}) {
  if (!Array.isArray(itemsByDay) || !itemsByDay.length) return null;
  const usable = itemsByDay.filter((g) => (g.renderItems?.length ?? g.items?.length ?? 0) > 0);
  if (!usable.length) return null;

  const cloudOf = (g) => (typeof g.meanCloud === 'number' ? g.meanCloud : 100);
  const coverOf = (g) => (typeof g.coverage === 'number' ? g.coverage : 0);

  if (targetDay) {
    const exact = usable.find((g) => g.day === targetDay);
    if (exact) {
      return { group: exact, isFullCover: coverOf(exact) >= 99.5, isExactDay: true };
    }
    const distOf = (g) => Math.abs(dayDelta(targetDay, g.day));
    const fullCover = usable.filter((g) => coverOf(g) >= 99.5);
    if (fullCover.length) {
      fullCover.sort((a, b) => (distOf(a) - distOf(b)) || (cloudOf(a) - cloudOf(b)) || b.day.localeCompare(a.day));
      return { group: fullCover[0], isFullCover: true, isExactDay: false };
    }
    const maxCover = Math.max(...usable.map(coverOf));
    const topCoverBand = usable.filter((g) => coverOf(g) >= maxCover - 5);
    topCoverBand.sort(
      (a, b) => (distOf(a) - distOf(b)) || (cloudOf(a) - cloudOf(b)) || (coverOf(b) - coverOf(a)) || b.day.localeCompare(a.day),
    );
    return { group: topCoverBand[0], isFullCover: false, isExactDay: false };
  }

  const fullCover = usable.filter((g) => coverOf(g) >= 99.5);
  if (fullCover.length) {
    fullCover.sort((a, b) => (cloudOf(a) - cloudOf(b)) || b.day.localeCompare(a.day));
    return { group: fullCover[0], isFullCover: true };
  }

  const maxCover = Math.max(...usable.map(coverOf));
  const topCoverBand = usable.filter((g) => coverOf(g) >= maxCover - 5);
  topCoverBand.sort(
    (a, b) => (cloudOf(a) - cloudOf(b)) || (coverOf(b) - coverOf(a)) || b.day.localeCompare(a.day),
  );
  return { group: topCoverBand[0], isFullCover: false };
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

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDateSpan(dateFrom, dateTo, isDefaultDates) {
  if (isDefaultDates) return 'last 30 days';
  if (dateFrom === dateTo) return dateFrom;
  const y1 = Number(dateFrom.slice(0, 4));
  const m1 = Number(dateFrom.slice(5, 7));
  const d1 = Number(dateFrom.slice(8, 10));
  const y2 = Number(dateTo.slice(0, 4));
  const m2 = Number(dateTo.slice(5, 7));
  const d2 = Number(dateTo.slice(8, 10));
  if (y1 === y2 && m1 === 1 && d1 === 1 && m2 === 12 && d2 === 31) {
    return String(y1);
  }
  if (y1 === y2 && m1 === m2 && d1 === 1 && d2 === daysInMonth(y1, m1)) {
    return `${MONTH_NAMES[m1 - 1]} ${y1}`;
  }
  return `${dateFrom} to ${dateTo}`;
}

/**
 * Formats a concise human-readable summary of what Magic Search understood
 * (e.g. `"San Francisco Bay · Jun 2023 · MNDWI"`, `"Brisbane · 2026-12-04"`,
 * or `"Hobart · last 30 days"`), shown in the modal status while searching and
 * logged in the Activity log.
 */
export function formatMagicPlanLabel({
  label,
  dateFrom,
  dateTo,
  isDefaultDates = false,
  preset = 'true-color',
  cloudCoverMax = null,
}) {
  const presetLabel = preset && preset !== 'true-color'
    ? (PRESET_BY_ID.get(preset)?.shortLabel ?? preset.toUpperCase())
    : '';
  const cloudPart = typeof cloudCoverMax === 'number' && cloudCoverMax < 100
    ? `≤${cloudCoverMax}% cloud`
    : '';
  return [
    label || 'Current area',
    formatDateSpan(dateFrom, dateTo, isDefaultDates),
    cloudPart,
    presetLabel,
  ].filter(Boolean).join(' · ');
}

/**
 * Pure, dependency-injected Magic Search pipeline:
 *   1. Parse natural-language query via `fetchIntent`
 *   2. Validate dates against Sentinel-2 archive bounds
 *   3. Geocode `place` (or reuse `fallbackBox()`)
 *   4. Query STAC (single fast 100-item call, or clear-sky + fallback for >60d)
 *   5. Pick the clearest 100%-cover day (or exact/nearest pass for single-day
 *      queries) via `pickBestDay`, and narrow wide spans
 *
 * Performs zero UI/map mutations so failed or aborted searches leave app state
 * completely untouched.
 */
export async function resolveMagicSearch({
  query,
  today,
  defaultDates,
  defaultCloudCoverMax = 100,
  collection,
  fallbackBox,
  fetchIntent,
  searchPlaces,
  searchItems,
  filterItemsByCloud,
  groupByDay,
  onStatus,
  signal,
}) {
  const data = await fetchIntent(query, today, signal);
  if (signal?.aborted) return null;

  const isDefaultDates = !data.dateFrom && !data.dateTo;
  const nextDateFrom = data.dateFrom || defaultDates.dateFrom;
  const nextDateTo = data.dateTo || defaultDates.dateTo;
  if (nextDateTo < SENTINEL2_MIN_DATE) {
    throw new Error(`Sentinel-2 imagery starts on ${SENTINEL2_MIN_DATE} — no scenes exist for ${nextDateFrom} to ${nextDateTo}.`);
  }
  if (nextDateFrom > today) {
    throw new Error(`No Sentinel-2 scenes exist yet for future dates (${nextDateFrom} to ${nextDateTo}).`);
  }

  const targetDay = !isDefaultDates && nextDateFrom === nextDateTo ? nextDateFrom : null;
  const nextPreset = data.preset || 'true-color';
  const nextCloudCoverMax = typeof data.cloudCoverMax === 'number'
    ? data.cloudCoverMax
    : defaultCloudCoverMax;

  let targetBox = null;
  let chosenLabel = data.place || '';
  if (data.place) {
    onStatus?.(`Finding ${data.place}…`);
    let found = [];
    for (const variant of placeQueryVariants(data.place)) {
      found = await searchPlaces(variant, signal);
      if (signal?.aborted) return null;
      if (found.length) break;
    }
    if (!found.length) {
      throw new Error(`Couldn't find "${data.place}". Try a nearby city or landmark.`);
    }
    chosenLabel = found[0].title || found[0].label || data.place;
    targetBox = fitBoxUnderLimit(found[0].bbox);
  } else {
    targetBox = fallbackBox?.() ?? null;
    if (!targetBox) {
      throw new Error('Mention a place (like "Hobart" or "Barossa Valley") or zoom in first.');
    }
  }

  const planLabel = formatMagicPlanLabel({
    label: chosenLabel,
    dateFrom: nextDateFrom,
    dateTo: nextDateTo,
    isDefaultDates,
    preset: nextPreset,
    cloudCoverMax: data.cloudCoverMax,
  });
  onStatus?.(`Searching ${planLabel}…`);

  // For single-day queries ("Brisbane today", "New York yesterday", "14 June 2023"),
  // query a surrounding window so Sentinel-2's ~5-day revisit always finds the
  // nearest pass when no overpass occurred on that exact day. Look back 10 days
  // near the present (since future days don't exist yet) and allow +1 day for
  // "today" so UTC-ahead cities (e.g. Brisbane from US West Coast) aren't clipped.
  let searchFrom = nextDateFrom;
  let searchTo = nextDateTo;
  if (targetDay) {
    const daysFromToday = dayDelta(targetDay, today);
    const lookback = daysFromToday <= 7 ? 10 : 7;
    const utcMax = targetDay === today ? addDaysIso(today, 1) : today;
    const rawFrom = addDaysIso(targetDay, -lookback);
    const rawTo = addDaysIso(targetDay, 7);
    searchFrom = rawFrom < SENTINEL2_MIN_DATE ? SENTINEL2_MIN_DATE : rawFrom;
    searchTo = rawTo > utcMax ? utcMax : rawTo;
  }

  const spanDays = dayDelta(searchFrom, searchTo);
  const isWideRange = spanDays > 60;

  const evaluate = (rawItems) => {
    const filtered = filterItemsByCloud(rawItems, nextCloudCoverMax);
    const grouped = groupByDay(filtered, targetBox);
    return { filtered, grouped, picked: pickBestDay(grouped, { targetDay }) };
  };

  let allItems = [];
  let items = [];
  let itemsByDay = [];
  let picked = null;

  if (isWideRange) {
    // Wide timeframe (e.g. a full year): run one fast clear-sky call (<= 20%
    // cloud, limit 100) and fall back to one unfiltered call only if no
    // 100%-cover day is found.
    const clearCap = Math.min(nextCloudCoverMax, 20);
    allItems = await searchItems({
      bbox: targetBox,
      dateFrom: searchFrom,
      dateTo: searchTo,
      cloudCoverMax: clearCap,
      collection,
      limit: 100,
      signal,
    });
    if (signal?.aborted) return null;

    ({ filtered: items, grouped: itemsByDay, picked } = evaluate(allItems));

    if ((!picked || !picked.isFullCover) && clearCap < nextCloudCoverMax) {
      const fallbackItems = await searchItems({
        bbox: targetBox,
        dateFrom: searchFrom,
        dateTo: searchTo,
        cloudCoverMax: nextCloudCoverMax < 100 ? nextCloudCoverMax : undefined,
        collection,
        limit: 100,
        signal,
      });
      if (signal?.aborted) return null;

      const fb = evaluate(fallbackItems);
      if (
        fb.picked
        && (!picked || fb.picked.isFullCover || (fb.picked.group.coverage ?? 0) > (picked.group.coverage ?? 0))
      ) {
        allItems = fallbackItems;
        items = fb.filtered;
        itemsByDay = fb.grouped;
        picked = fb.picked;
      }
    }
  } else {
    allItems = await searchItems({
      bbox: targetBox,
      dateFrom: searchFrom,
      dateTo: searchTo,
      collection,
      limit: 100,
      signal,
    });
    if (signal?.aborted) return null;

    ({ filtered: items, grouped: itemsByDay, picked } = evaluate(allItems));
  }

  if (!picked) {
    if (targetDay) {
      throw new Error(`No Sentinel-2 scenes found for ${chosenLabel || 'that area'} around ${targetDay} (${searchFrom} to ${searchTo}).`);
    }
    throw new Error(`No Sentinel-2 scenes found for ${chosenLabel || 'that area'} (${nextDateFrom} to ${nextDateTo}).`);
  }

  const best = picked.group;
  let dateFrom;
  let dateTo;
  if (isWideRange) {
    ({ dateFrom, dateTo } = narrowDateWindow(best.day, searchFrom, searchTo));
    allItems = allItems.filter((it) => {
      const d = it.properties?.datetime?.slice(0, 10);
      return !d || (d >= dateFrom && d <= dateTo);
    });
    items = filterItemsByCloud(allItems, nextCloudCoverMax);
    itemsByDay = groupByDay(items, targetBox);
  } else if (targetDay) {
    dateFrom = searchFrom;
    // Keep UTC+1 upper bound only if we actually selected a UTC+1 pass.
    dateTo = targetDay === today && best.day <= today ? today : searchTo;
  } else {
    dateFrom = nextDateFrom;
    dateTo = nextDateTo;
  }

  const vizOverrides = {
    ...(typeof data.vmin === 'number' ? { vmin: data.vmin } : {}),
    ...(typeof data.vmax === 'number' ? { vmax: data.vmax } : {}),
    ...(typeof data.gamma === 'number' ? { gamma: data.gamma } : {}),
  };

  return {
    intent: data,
    chosenLabel,
    planLabel,
    targetBox,
    targetDay,
    isExactDayMatch: !targetDay || best.day === targetDay,
    nearestDayNotice: targetDay ? formatNearestDayNotice(targetDay, best.day) : null,
    dateFrom,
    dateTo,
    cloudCoverMax: nextCloudCoverMax,
    preset: nextPreset,
    vizOverrides: Object.keys(vizOverrides).length ? vizOverrides : null,
    allItems,
    items,
    itemsByDay,
    best,
    isFullCover: picked.isFullCover,
    isWideRange,
  };
}
