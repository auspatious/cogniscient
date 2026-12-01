/**
 * Pure Open Graph preview helpers shared by the Cloudflare Worker and unit
 * tests. Reuses the exact same STAC search, mosaic, COG overview reader,
 * stretch, and JPEG encoder as the web app and CLI.
 */

import { area } from '@turf/area';
import { bboxPolygon } from '@turf/bbox-polygon';
import { DEFAULT_STATE, DEFAULT_COLLECTION, HARD_LIMIT_KM2 } from '../src/state.js';
import { parseParams, buildParams, urlStateToPatch } from '../src/url-state.js';
import { boxMeters } from '../src/overviews.js';
import { searchItems } from '../src/stac.js';
import { groupByDay } from '../src/mosaic.js';
import { streamComposite, renderRGBA, cropToValid } from '../src/export.js';
import { encodeImage } from '../src/encode.js';
import { activeBands } from '../src/filename.js';

const MAX_OG_DIM = 600;
const MIN_OG_DIM = 200;
const MAX_OG_SCENES = 6;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const PRESET_LABELS = {
  'true-color': 'True colour',
  'false-color': 'False colour',
  ndvi: 'NDVI',
  ndbi: 'NDBI',
  mndwi: 'MNDWI',
  ndwi: 'NDWI',
  ndmi: 'NDMI',
  ndre: 'NDRE',
  nbr: 'NBR',
  single: 'Single band',
};

/**
 * Preview dimensions preserving the drawn box's ground aspect ratio, sized for
 * LinkedIn / Slack / X large-card previews (> 400 px wide for landscape boxes,
 * bounded to 600×600 px so rendering stays fast on the edge).
 */
export function ogDimensions(bbox, maxDim = MAX_OG_DIM) {
  const { widthMeters, heightMeters } = boxMeters(bbox);
  if (!(widthMeters > 0 && heightMeters > 0)) return { width: maxDim, height: maxDim };
  const aspect = heightMeters / widthMeters;
  if (aspect <= 1) {
    return {
      width: maxDim,
      height: Math.max(MIN_OG_DIM, Math.min(maxDim, Math.round(maxDim * aspect))),
    };
  }
  return {
    width: Math.max(MIN_OG_DIM, Math.min(maxDim, Math.round(maxDim / aspect))),
    height: maxDim,
  };
}

/**
 * Parses and validates a shareable query string for OG preview generation.
 * Returns `null` when bbox or datetime is missing, malformed, or over the
 * 10,000 km² limit.
 */
export function parseOgRequest(search) {
  const urlState = parseParams(search);
  const bbox = urlState.bbox;
  const day = urlState.selectedDatetime;
  if (!bbox || !day || !DATE_RE.test(day)) return null;

  const [w, s, e, n] = bbox;
  if (!(w < e && s < n && s >= -90 && n <= 90 && w >= -180 && e <= 180)) return null;

  const areaKm2 = area(bboxPolygon(bbox)) / 1_000_000;
  if (!(areaKm2 > 0 && areaKm2 <= HARD_LIMIT_KM2)) return null;

  const patch = urlStateToPatch(urlState, DEFAULT_STATE.viz);
  const state = {
    ...DEFAULT_STATE,
    bands: { ...DEFAULT_STATE.bands },
    indexBands: { ...DEFAULT_STATE.indexBands },
    viz: { ...DEFAULT_STATE.viz },
    ...patch,
    drawnBbox: bbox,
    selectedDay: day,
  };

  // Canonical cache key: drop params that don't change the preview pixels.
  const canonical = buildParams(state, '');
  canonical.delete('width');
  canonical.delete('basemap');
  canonical.delete('format');
  canonical.delete('preset');

  const { width, height } = ogDimensions(bbox);
  return { state, bbox, day, width, height, canonicalQuery: canonical.toString() };
}

const BRAND = "Auspatious' Cogniscient";

// Link-preview crawlers that actually read <meta property="og:*"> — normal
// browser visits skip reverse-geocoding so page loads stay instant (0 ms).
const CRAWLER_UA_RE = /\b(linkedinbot|slackbot|discordbot|twitterbot|facebookexternalhit|facebot|whatsapp|telegrambot|applebot|bluesky|mastodon|embedly|skypeuripreview|iframely|meta-externalagent|bot|crawler|spider|preview)\b/i;

export function isCrawlerUserAgent(ua) {
  return Boolean(ua && CRAWLER_UA_RE.test(ua));
}

function lookLabel(state) {
  if (PRESET_LABELS[state.preset]) return PRESET_LABELS[state.preset];
  if (state.vizMode === 'single') return `Single band (${state.singleBand})`;
  if (state.vizMode === 'index') return `Index (${state.indexBands.a} / ${state.indexBands.b})`;
  return `${state.bands.r}/${state.bands.g}/${state.bands.b}`;
}

/** Builds Open Graph metadata for a shared Cogniscient link, or `null` if none. */
export function buildOgMeta(origin, search, { place = null } = {}) {
  const parsed = parseOgRequest(search);
  if (!parsed) return null;
  const { state, day, width, height, canonicalQuery } = parsed;
  const look = lookLabel(state);
  const title = place
    ? `${place} — ${day} · ${look} | ${BRAND}`
    : `${BRAND} — ${day} · ${look}`;
  const ofPlace = place ? ` of ${place}` : '';
  return {
    title,
    description: `Sentinel-2 ${look.toLowerCase()} satellite image${ofPlace} captured ${day}. Open in ${BRAND} to explore and export.`,
    imageUrl: `${origin}/og.jpg?${canonicalQuery}`,
    canonicalUrl: `${origin}/?${canonicalQuery}`,
    width,
    height,
  };
}

/**
 * Renders the JPEG preview bytes for a shared Cogniscient query string.
 * Returns `null` if invalid or if no scenes cover the box on that day.
 */
export async function renderOgJpeg(search, { signal } = {}) {
  const parsed = parseOgRequest(search);
  if (!parsed) return null;

  const { state, bbox, day, width, height } = parsed;
  const items = await searchItems({
    bbox,
    dateFrom: day,
    dateTo: day,
    cloudCoverMax: state.cloudCoverMax,
    collection: DEFAULT_COLLECTION,
    signal,
  });

  const group = groupByDay(items, bbox).find((g) => g.day === day);
  if (!group?.renderItems.length) return null;

  const scenes = [...group.renderItems]
    .sort((a, b) => (a.properties?.['eo:cloud_cover'] ?? 100) - (b.properties?.['eo:cloud_cover'] ?? 100))
    .slice(0, MAX_OG_SCENES);

  const arrays = await streamComposite({
    items: scenes,
    drawnBbox: bbox,
    mode: state.vizMode,
    bands: activeBands(state),
    width,
    height,
    signal,
    usePool: false,
  });

  if (!arrays.mask.some(Boolean)) return null;
  const img = cropToValid(renderRGBA(arrays, state.viz, state.vizMode), arrays.mask);
  const bytes = encodeImage(img, 'jpg', 85);
  return { bytes, width: img.width, height: img.height };
}
