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
        instructions: `First day (YYYY-MM-DD) of any requested date, month, year, or relative period anchored to reference_date ${todayIso} (e.g. "June 2023" -> 2023-06-01, "last July" -> ${lastJulyY}-07-01, "October this year" -> ${y}-10-01, "last year" -> ${lastY}-01-01, "this year" -> ${y}-01-01, "last month" -> ${prevY}-${prevM2}-01). Return null when no time or date is mentioned or for "most recent"/"latest"`,
      },
      date_to: {
        type: 'date',
        instructions: `Last day (YYYY-MM-DD) of any requested date, month, year, or relative period anchored to reference_date ${todayIso} (e.g. "June 2023" -> 2023-06-30, "last July" -> ${lastJulyY}-07-31, "October this year" -> ${y}-10-31, "last year" -> ${lastY}-12-31, "this year" -> ${todayIso}, "last month" -> ${prevY}-${prevM2}-${prevLastDay}). Return null when no time or date is mentioned or for "most recent"/"latest"`,
      },
      max_cloud_cover: {
        type: 'number',
        integer: true,
        instructions: 'Explicit maximum cloud cover percentage 0 to 100 only if a specific percentage is mentioned (e.g. "under 20% clouds" -> 20). Return null for general words like "clear" or "cloud-free"',
      },
      preset: {
        type: 'enum',
        enum: MAGIC_PRESETS,
        instructions: 'Spectral preset if requested: "mndwi" for MNDWI, water index, flooding, or asking to show/highlight water (e.g. "Show me the water over San Francisco Bay"); "ndwi" only for explicit NDWI; "ndvi" for NDVI, vegetation, crops; "nbr" for NBR, burn scar, wildfire, bushfire; "false-color" for false colour / NIR / infrared; "ndbi" for NDBI / urban / built-up; "ndmi" for NDMI / moisture / drought; "ndre" for NDRE / chlorophyll / red edge; "single" for single band / grayscale; "true-color" for natural RGB or plain views. Return null or "true-color" when no spectral analysis is requested — do not pick a spectral index just because a place name contains "Bay", "River", "Harbour", "City", or "Forest"',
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

const EXPLICIT_TODAY_RE = /\b(?:today|right\s+now)\b/i;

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
  const { dateFrom, dateTo } = finalizeDateRange(rawFrom, rawTo, todayIso);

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

/**
 * Picks the clearest 100%-coverage day (`coverage >= 99.5`) from `itemsByDay`,
 * breaking ties by most recent date. If no day achieves 100% coverage, picks
 * the clearest day within 5 percentage points of the highest available
 * coverage (breaking ties by higher coverage, then most recent date).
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
 * (e.g. `"San Francisco Bay · Jun 2023 · MNDWI"` or `"Hobart · last 30 days"`),
 * shown in the modal status while searching and logged in the Activity log.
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
 *   5. Pick the clearest 100%-cover day (`pickBestDay`) and narrow wide spans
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

  const spanDays = Math.round(
    (Date.parse(`${nextDateTo}T00:00:00Z`) - Date.parse(`${nextDateFrom}T00:00:00Z`)) / 86400_000,
  );
  const isWideRange = spanDays > 60;

  const evaluate = (rawItems) => {
    const filtered = filterItemsByCloud(rawItems, nextCloudCoverMax);
    const grouped = groupByDay(filtered, targetBox);
    return { filtered, grouped, picked: pickBestDay(grouped) };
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
      dateFrom: nextDateFrom,
      dateTo: nextDateTo,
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
        dateFrom: nextDateFrom,
        dateTo: nextDateTo,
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
      dateFrom: nextDateFrom,
      dateTo: nextDateTo,
      collection,
      limit: 100,
      signal,
    });
    if (signal?.aborted) return null;

    ({ filtered: items, grouped: itemsByDay, picked } = evaluate(allItems));
  }

  if (!picked) {
    throw new Error(`No Sentinel-2 scenes found for ${chosenLabel || 'that area'} (${nextDateFrom} to ${nextDateTo}).`);
  }

  const best = picked.group;
  const { dateFrom, dateTo } = isWideRange
    ? narrowDateWindow(best.day, nextDateFrom, nextDateTo)
    : { dateFrom: nextDateFrom, dateTo: nextDateTo };
  if (isWideRange) {
    allItems = allItems.filter((it) => {
      const d = it.properties?.datetime?.slice(0, 10);
      return !d || (d >= dateFrom && d <= dateTo);
    });
    items = filterItemsByCloud(allItems, nextCloudCoverMax);
    itemsByDay = groupByDay(items, targetBox);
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
