import { area } from '@turf/area';
import { bboxPolygon } from '@turf/bbox-polygon';
import { state, set, subscribe, HARD_LIMIT_KM2, DEFAULT_STATE, defaultDateRange } from './state.js';
import { createMap, BASEMAPS, setBasemap, applyTerrain, createLocateControl, addScaleControl, jumpToWithVfx } from './map.js';
import { searchItems, filterItemsByCloud } from './stac.js';
import { addFootprintLayers, setFootprints, setSelected } from './footprint-layer.js';
import { createRectangleDraw } from './rectangle-draw.js';
import { createPreviewLayer } from './preview-layer.js';
import { createCloudLayer } from './cloud-layer.js';
import { buildCloudFields } from './cloud-fields.js';
import { groupByDay } from './mosaic.js';
import { streamComposite, fetchSclGrid, renderRGBA, toBlob, cropBounds, cropToValid, toGeoTIFFBlobAsync } from './export.js';
import { outputSize } from './overviews.js';
import { placeLabel, placeName, searchPlaces } from './geocode.js';
import { renderPlaceSearch } from './ui/place-search.js';
import { renderAreaPanel } from './ui/area-panel.js';
import { renderItemsPanel } from './ui/items-panel.js';
import { renderVisualisePanel, applyPreset } from './ui/visualise-panel.js';
import { renderSharePanel } from './ui/share-panel.js';
import { renderStatusPanel } from './ui/status-panel.js';
import { createMobileSheet } from './ui/mobile-sheet.js';
import { createTopTray } from './ui/top-tray.js';
import { createMagicSearch, SPARKLE_ICON } from './ui/magic-search.js';
import { computeInsetBbox } from './view-bbox.js';
import { SENTINEL2_MIN_DATE, pickBestDay, fitBoxUnderLimit, placeQueryVariants, narrowDateWindow } from './magic.js';
import { buildStacProvenance } from './stac-provenance.js';
import { log, onLog } from './log.js';
import { parseParams, buildParams, urlStateToPatch } from './url-state.js';
import { activeBands, exportBaseFilename } from './filename.js';

/* ── Map + panels ─────────────────────────────────────────────────────── */

// Restore shareable state from the URL. bbox/selected_datetime need the
// map's style to be loaded first (applied in map.on('load', ...)).
const urlState = parseParams(location.search);
{
  const patch = urlStateToPatch(urlState, state.viz);
  if (urlState.basemap && BASEMAPS.some((b) => b.id === urlState.basemap)) patch.basemap = urlState.basemap;
  if (Object.keys(patch).length) set(patch);
}

function initialClouds3D() {
  if (typeof location !== 'undefined') {
    const param = new URLSearchParams(location.search).get('clouds3d');
    if (param === '1' || param === 'true') return true;
  }
  return false;
}

const map = createMap('map', state.basemap);
const previewLayer = createPreviewLayer();
const cloudLayer = createCloudLayer();
let cache = null;         // { key, recipeKey, arrays, cloudFields }
let inFlightKey = null;   // string
let fetchAbort = null;    // AbortController for in-flight COG reads
let sclAbort = null;      // AbortController for lazy SCL fetch
if (import.meta.env.DEV) {
  window.__map__ = map;
  window.__state__ = state;
  window.__set__ = set;
}

// Circular top-left map icon toggles (underneath the floating Place search).
// Basemap button shows the TARGET basemap (globe/Earth → switch to Satellite,
// folded map → switch to Map); preview button shows open/slashed eye.
const GLYPH_EARTH = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 0 0 18M12 3a13.5 13.5 0 0 1 0 18"/></svg>`;
const GLYPH_MAP = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21 3 6"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>`;
const GLYPH_TERRAIN_ON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19 9.5 7 14 15l2.5-3.5L21 19H3Z"/></svg>`;
const GLYPH_TERRAIN_OFF = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19 9.5 7 14 15l2.5-3.5L21 19H3Z"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;
const GLYPH_SECRET_CLOUD = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 18h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.7 8.4 3.8 3.8 0 0 0 6.5 18Z"/></svg>`;
const GLYPH_EYE_OPEN = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const GLYPH_EYE_CLOSED = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.9 5.2A10.4 10.4 0 0 1 12 5.5c6.2 0 10 6.5 10 6.5a18.2 18.2 0 0 1-3.1 3.9"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="M6.6 6.6A17.8 17.8 0 0 0 2 12s3.8 6.5 10 6.5c1.5 0 2.9-.3 4.2-.9"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;

function currentBasemap() {
  return BASEMAPS.find((b) => b.id === state.basemap) ?? BASEMAPS[0];
}
function nextBasemap() {
  const idx = BASEMAPS.findIndex((b) => b.id === state.basemap);
  return BASEMAPS[(idx + 1) % BASEMAPS.length];
}
const basemapBtn = document.getElementById('basemap-btn');
function refreshBasemapBtn() {
  if (!basemapBtn) return;
  const target = nextBasemap();
  const tip = `${currentBasemap().label} — switch to ${target.label}`;
  basemapBtn.innerHTML = target.id === 'satellite' ? GLYPH_EARTH : GLYPH_MAP;
  basemapBtn.title = tip;
  basemapBtn.setAttribute('aria-label', tip);
}
basemapBtn?.addEventListener('click', () => set({ basemap: nextBasemap().id }));
refreshBasemapBtn();

let lastBasemap = state.basemap;
subscribe(() => {
  if (state.basemap === lastBasemap) return;
  lastBasemap = state.basemap;
  setBasemap(map, state.basemap);
  refreshBasemapBtn();
});

// 3D terrain toggle (enabled by default; local UI state only).
let terrainEnabled = true;
// Secret 3D sky clouds toggle — OFF by default so normal previews never fetch
// SCL. Lives as a tiny button tucked right above the bottom-right (i) dot.
let cloudsEnabled = initialClouds3D();
let cloudsLoading = false;
function cloudsActive() {
  return cloudsEnabled && terrainEnabled;
}

const terrainBtn = document.getElementById('terrain-btn');
let cloudsBtn = null;

function syncCloudsState() {
  const active = cloudsActive();
  cloudLayer.setEnabled(active);
  previewLayer.setCloudCutout(cache?.cloudFields ?? null, active && cache?.cloudFields?.rgba ? 1 : 0);
  refreshCloudsBtn();
}

function refreshTerrainBtn() {
  if (!terrainBtn) return;
  const tip = terrainEnabled ? '3D terrain on — click to turn off' : '3D terrain off — click to turn on';
  terrainBtn.innerHTML = terrainEnabled ? GLYPH_TERRAIN_ON : GLYPH_TERRAIN_OFF;
  terrainBtn.title = tip;
  terrainBtn.setAttribute('aria-label', tip);
  terrainBtn.setAttribute('aria-pressed', terrainEnabled ? 'true' : 'false');
}
terrainBtn?.addEventListener('click', () => {
  terrainEnabled = !terrainEnabled;
  applyTerrain(map, terrainEnabled);
  if (!terrainEnabled && map.getPitch() > 0) {
    map.easeTo({ pitch: 0, duration: 300 });
  } else if (terrainEnabled && map.getPitch() < 15 && map.getZoom() >= 8) {
    map.easeTo({ pitch: 45, duration: 400 });
  }
  refreshTerrainBtn();
  syncCloudsState();
});
refreshTerrainBtn();

function refreshCloudsBtn() {
  if (!cloudsBtn) return;
  const active = cloudsActive();
  const tip = cloudsLoading
    ? 'Lifting 3D clouds…'
    : active
      ? '3D sky clouds on — click to turn off'
      : '3D sky clouds';
  cloudsBtn.title = tip;
  cloudsBtn.setAttribute('aria-label', tip);
  cloudsBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  cloudsBtn.setAttribute('aria-busy', cloudsLoading ? 'true' : 'false');
}

async function ensureSclForCurrentCache() {
  if (!cache || cache.cloudFields !== undefined || !state.drawnBbox || !state.selectedDay) return;
  const group = state.itemsByDay.find((g) => g.day === state.selectedDay);
  if (!group) return;
  const targetKey = cache.key;
  const bbox = state.drawnBbox;
  sclAbort?.abort();
  const controller = new AbortController();
  sclAbort = controller;
  cloudsLoading = true;
  refreshCloudsBtn();
  try {
    const scl = await fetchSclGrid({
      items: group.renderItems,
      drawnBbox: bbox,
      width: cache.arrays.width,
      height: cache.arrays.height,
      signal: controller.signal,
    });
    if (controller.signal.aborted || !cache || cache.key !== targetKey) return;
    cache.arrays.scl = scl;
    cache.cloudFields = buildCloudFields(scl, cache.arrays.width, cache.arrays.height);
    if (cloudsActive()) {
      pushPreviewLayers(cache.arrays, bbox, cache.cloudFields);
      if (cache.cloudFields.hasCumulus || cache.cloudFields.hasCirrus) {
        const parts = [];
        if (cache.cloudFields.hasCumulus) parts.push(`cumulus ${(cache.cloudFields.cumulusCoverage * 100).toFixed(0)}%`);
        if (cache.cloudFields.hasCirrus) parts.push(`cirrus ${(cache.cloudFields.cirrusCoverage * 100).toFixed(0)}%`);
        log.info(`3D sky clouds lifted (${parts.join(', ')}).`);
      }
    }
  } finally {
    if (sclAbort === controller) {
      sclAbort = null;
      cloudsLoading = false;
      refreshCloudsBtn();
    }
  }
}

// Add bottom-left scalebar and tuck the tiny secret cloud button into
// bottom-right — MapLibre inserts bottom controls bottom-up, so adding it
// after AttributionControl places it directly above the (i) attribution dot.
addScaleControl(map);
map.addControl({
  onAdd() {
    const wrap = document.createElement('div');
    wrap.className = 'maplibregl-ctrl secret-clouds-ctrl';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'clouds-btn';
    btn.className = 'secret-clouds-btn';
    btn.innerHTML = GLYPH_SECRET_CLOUD;
    btn.addEventListener('click', () => {
      cloudsEnabled = !cloudsEnabled;
      if (cloudsEnabled && !terrainEnabled) {
        terrainEnabled = true;
        applyTerrain(map, true);
        refreshTerrainBtn();
      }
      if (cloudsActive() && map.getPitch() < 20 && map.getZoom() >= 8) {
        map.easeTo({ pitch: 52, duration: 450 });
      }
      syncCloudsState();
      if (cloudsActive() && cache && cache.cloudFields === undefined) {
        ensureSclForCurrentCache();
      }
    });
    cloudsBtn = btn;
    wrap.appendChild(btn);
    refreshCloudsBtn();
    return wrap;
  },
  onRemove() {
    cloudsBtn?.parentElement?.remove();
    cloudsBtn = null;
  },
}, 'bottom-right');
cloudLayer.setEnabled(cloudsActive());

// Toggle button for hiding/showing the preview overlay without discarding the
// cached fetch. Hidden until a preview is loaded; local UI state only.
let previewVisible = true;
const previewBtn = document.getElementById('preview-btn');
function refreshPreviewBtn() {
  if (!previewBtn) return;
  previewBtn.hidden = !cache;
  const tip = previewVisible ? 'Preview visible — click to hide' : 'Preview hidden — click to show';
  previewBtn.innerHTML = previewVisible ? GLYPH_EYE_OPEN : GLYPH_EYE_CLOSED;
  previewBtn.title = tip;
  previewBtn.setAttribute('aria-label', tip);
  previewBtn.setAttribute('aria-pressed', previewVisible ? 'true' : 'false');
}
previewBtn?.addEventListener('click', () => {
  previewVisible = !previewVisible;
  previewLayer.setVisible(previewVisible);
  cloudLayer.setVisible(previewVisible);
  refreshPreviewBtn();
});
refreshPreviewBtn();

renderStatusPanel(document.getElementById('panel-status'));

// Responsive mobile bottom sheet (no-op on desktop > 768px). When opening a
// shared link with a box on mobile, start collapsed so the preview is visible.
const mobileSheet = createMobileSheet({
  initialState: urlState.bbox ? 'peek' : 'half',
  initialTab: urlState.bbox ? 'when' : 'where',
});
const topTray = createTopTray();

let currentRegionLabel = '';
let regionReqId = 0;
function syncSheetContext() {
  const parts = [currentRegionLabel, state.selectedDay].filter(Boolean);
  mobileSheet.setContext(parts.join(' · '));
}

let searchFocused = false;
const TRAY_NOTIFY_RE = /^(Preview ready\.|Magic:|Saved |Share link |Shared link\.|Box:|Cleared box\.|Cancelled drawing\.)/;
onLog((cls, msg) => {
  if (searchFocused && cls !== 'err') return;
  if (cls === 'err' || cls === 'warn' || TRAY_NOTIFY_RE.test(msg)) {
    topTray.show(msg, { tone: cls });
  }
});
subscribe((s) => {
  mobileSheet.setWhenCount(s.itemsByDay.length);
  syncSheetContext();
});

map.addControl(createLocateControl({
  getPadding: () => mobileSheet.getFitBoundsPadding(),
  onLocate: () => {
    if (mobileSheet.isMobile()) mobileSheet.setState('peek');
  },
  onError: (msg) => log.warn(msg),
}), 'top-right');

window.addEventListener('error', (e) => {
  const msg = e?.message || '';
  // Ignore benign mobile ResizeObserver loop notifications (triggered when the
  // virtual keyboard resizes the viewport) and opaque cross-origin "Script error."
  // with no error object or filename.
  if (msg.startsWith('ResizeObserver loop')) return;
  if (msg === 'Script error.' && !e.error && !e.filename) {
    console.warn('Ignored opaque cross-origin Script error.');
    return;
  }
  log.err(`Unexpected error: ${msg || 'Unknown error'}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e?.reason;
  if (reason?.name === 'AbortError') return;
  log.err(`Unexpected error: ${reason?.message ?? reason}`);
});

function useCurrentView() {
  const rect = map.getContainer().getBoundingClientRect();
  const bottomInset = mobileSheet.getBottomInsetForView();
  const topInset = mobileSheet.getTopInsetForView();
  const bbox = computeInsetBbox({
    width: rect.width,
    height: rect.height,
    topInset,
    bottomInset,
    fraction: 0.7,
    unproject: (pt) => map.unproject(pt),
  });
  draw.setBbox(bbox);
  onDrawnBbox({ bbox });
}

const placeSearch = renderPlaceSearch(document.getElementById('map-search'), {
  map,
  getFitBoundsPadding: () => mobileSheet.getFitBoundsPadding(),
  onFocusChange: (focused) => {
    searchFocused = focused;
    mobileSheet.setSearchOpen(focused);
    if (focused) topTray.dismiss();
  },
  onPlaceChosen: () => {
    if (mobileSheet.isMobile()) mobileSheet.setState('peek');
  },
});
subscribe((s) => placeSearch.setCompact(!!s.drawnBbox));

const magicSearch = createMagicSearch({ onSearch: runMagicSearch });
const magicBtn = document.getElementById('magic-btn');
if (magicBtn) {
  magicBtn.innerHTML = SPARKLE_ICON;
  magicBtn.addEventListener('click', () => magicSearch.open());
}
renderAreaPanel(document.getElementById('panel-where'), {
  onDraw: () => {
    const coarse = window.matchMedia?.('(pointer: coarse)').matches;
    log.info(coarse ? 'Drag with one finger on the map to draw.' : 'Click-drag on the map to draw.');
    draw.start();
  },
  onUseView: useCurrentView,
  onClear: () => { draw.clear(); log.info('Cleared box.'); },
});
renderItemsPanel(document.getElementById('panel-when'), {
  onDateChange: () => runSearch(false),
  onCloudChange: applyCloudFilter,
  onSelect: selectDay,
  onRedraw: startFetch,
  isRedrawAvailable,
  map,
});
renderVisualisePanel(document.getElementById('panel-what'));
renderSharePanel(document.getElementById('panel-share'), { onDownload: download, onDownloadStac: downloadStac });

// 'style.load' fires on every style load (including basemap switches), where
// MapLibre wipes custom sources/layers — re-add terrain, footprints, box, and preview.
map.on('style.load', () => {
  applyTerrain(map, terrainEnabled);
  addFootprintLayers(map);
  if (state.drawnBbox) draw.setBbox(state.drawnBbox);
  previewLayer.attach(map);
  cloudLayer?.attach(map);
  syncFootprints();
});

map.on('load', () => {
  mapReady = true;
  log.ok('Ready. Frame an area, pick a day, tweak the look, share.');
  if (urlState.bbox) {
    draw.setBbox(urlState.bbox);
    onDrawnBbox({ bbox: urlState.bbox, fromRestore: true });
    if (urlState.selectedDatetime) set({ selectedDay: urlState.selectedDatetime });
  } else if (!urlState.selectedDatetime && magicSearch.shouldAutoOpen()) {
    magicSearch.open({ focus: !mobileSheet.isMobile() });
  }
  runSearch();
});
map.on('moveend', () => runSearch(true));

/* ── STAC search ──────────────────────────────────────────────────────── */

let mapReady = false;
let searchAbort = null;
let searchTimer = null;
let magicSearchActive = false;
let magicSearchAbort = null;
async function runSearch(debounce = false) {
  if (magicSearchActive) return;
  if (debounce) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(false), 250);
    return;
  }
  if (!mapReady || magicSearchActive) return;
  if (map.getZoom() < state.minSearchZoom) {
    setFootprints(map, []);
    set({ allItems: [], items: [], itemsByDay: [] });
    return;
  }
  const b = map.getBounds();
  const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  searchAbort?.abort();
  const controller = new AbortController();
  searchAbort = controller;
  try {
    // Always fetch all scenes for the viewport + date range; Max clouds
    // filters client-side instantaneously without re-querying STAC.
    const allItems = await searchItems({
      bbox,
      dateFrom: state.dateFrom,
      dateTo: state.dateTo,
      collection: state.collection,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const items = filterItemsByCloud(allItems, state.cloudCoverMax);
    const itemsByDay = groupByDay(items, state.drawnBbox);
    set({ allItems, items, itemsByDay });
    syncFootprints();
    log.ok(`Search: ${items.length} item(s), ${itemsByDay.length} day(s).`);
  } catch (err) {
    // iOS Safari may reject aborted fetches with TypeError ("cancelled" /
    // "Load failed") rather than AbortError — check signal.aborted first.
    if (controller.signal.aborted || err?.name === 'AbortError') return;
    log.err(`Search: ${err.message}`);
  }
}

function applyCloudFilter(maxCloud) {
  const items = filterItemsByCloud(state.allItems, maxCloud);
  const itemsByDay = groupByDay(items, state.drawnBbox);
  set({ cloudCoverMax: maxCloud, items, itemsByDay });
  syncFootprints();
}

function localTodayIso(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function runMagicSearch(query, { onStatus } = {}) {
  magicSearchActive = true;
  clearTimeout(searchTimer);
  searchAbort?.abort();
  magicSearchAbort?.abort();
  const controller = new AbortController();
  magicSearchAbort = controller;
  try {
    const today = localTodayIso();
    const res = await fetch('/api/magic-search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, today }),
      signal: controller.signal,
    });

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error(data?.error || 'Magic search is unavailable right now.');
    }

    // Compute target filters locally — do not mutate app state, map, box, or
    // preview until geocoding, STAC search, and day selection all succeed.
    const defaults = defaultDateRange();
    const nextDateFrom = data.dateFrom || defaults.dateFrom;
    const nextDateTo = data.dateTo || defaults.dateTo;
    if (nextDateTo < SENTINEL2_MIN_DATE) {
      throw new Error(`Sentinel-2 imagery starts on ${SENTINEL2_MIN_DATE} — no scenes exist for ${nextDateFrom} to ${nextDateTo}.`);
    }
    if (nextDateFrom > today) {
      throw new Error(`No Sentinel-2 scenes exist yet for future dates (${nextDateFrom} to ${nextDateTo}).`);
    }
    const nextPreset = data.preset || 'true-color';
    const nextCloudCoverMax = typeof data.cloudCoverMax === 'number'
      ? data.cloudCoverMax
      : DEFAULT_STATE.cloudCoverMax;

    let targetBox = null;
    let chosenLabel = data.place || '';
    if (data.place) {
      onStatus?.(`Finding ${data.place}…`);
      let found = [];
      for (const variant of placeQueryVariants(data.place)) {
        found = await searchPlaces(variant, controller.signal);
        if (found.length) break;
      }
      if (!found.length) {
        throw new Error(`Couldn't find "${data.place}". Try a nearby city or landmark.`);
      }
      chosenLabel = found[0].title || found[0].label || data.place;
      targetBox = fitBoxUnderLimit(found[0].bbox);
    } else if (state.drawnBbox) {
      targetBox = state.drawnBbox;
    } else if (map.getZoom() >= state.minSearchZoom) {
      const rect = map.getContainer().getBoundingClientRect();
      targetBox = computeInsetBbox({
        width: rect.width,
        height: rect.height,
        topInset: mobileSheet.getTopInsetForView(),
        bottomInset: mobileSheet.getBottomInsetForView(),
        fraction: 0.7,
        unproject: (pt) => map.unproject(pt),
      });
    } else {
      throw new Error('Mention a place (like "Hobart" or "Barossa Valley") or zoom in first.');
    }

    onStatus?.(`Finding clearest view of ${chosenLabel || 'area'}…`);
    const spanDays = Math.round(
      (Date.parse(`${nextDateTo}T00:00:00Z`) - Date.parse(`${nextDateFrom}T00:00:00Z`)) / 86400_000,
    );

    const evaluateItems = (rawItems) => {
      const filtered = filterItemsByCloud(rawItems, nextCloudCoverMax);
      const grouped = groupByDay(filtered, targetBox);
      return { filtered, grouped, picked: pickBestDay(grouped) };
    };

    let allItems = [];
    let items = [];
    let itemsByDay = [];
    let picked = null;

    if (spanDays > 60) {
      // Wide timeframe (e.g. "last year"): scan low-cloud scenes first (<= 20%
      // cloud, paginated at 100 items/page to stay safely under Earth Search's
      // Lambda payload cap) so clear 100%-cover days across the entire period
      // surface quickly; fall back to the full cloud cap if no full-cover day
      // appears in the clear-sky pass.
      const clearCap = Math.min(nextCloudCoverMax, 20);
      allItems = await searchItems({
        bbox: targetBox,
        dateFrom: nextDateFrom,
        dateTo: nextDateTo,
        cloudCoverMax: clearCap,
        collection: state.collection,
        limit: 100,
        maxPages: 4,
        stopWhen: (cand) => {
          const p = evaluateItems(cand).picked;
          return Boolean(p?.isFullCover && (p.group.meanCloud ?? 100) <= 1);
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return false;

      ({ filtered: items, grouped: itemsByDay, picked } = evaluateItems(allItems));

      if ((!picked || !picked.isFullCover) && clearCap < nextCloudCoverMax) {
        const fallbackItems = await searchItems({
          bbox: targetBox,
          dateFrom: nextDateFrom,
          dateTo: nextDateTo,
          cloudCoverMax: nextCloudCoverMax < 100 ? nextCloudCoverMax : undefined,
          collection: state.collection,
          limit: 100,
          maxPages: 3,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return false;

        const fb = evaluateItems(fallbackItems);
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
        collection: state.collection,
        limit: 100,
        maxPages: 2,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return false;

      ({ filtered: items, grouped: itemsByDay, picked } = evaluateItems(allItems));
    }

    if (!picked) {
      throw new Error(`No Sentinel-2 scenes found for ${chosenLabel || 'that area'} (${nextDateFrom} to ${nextDateTo}).`);
    }

    const best = picked.group;
    // For wide ranges (e.g. a full year), center the When panel on a ~30-day
    // window around the chosen day (clamped inside the requested range) so the
    // picked date stays selected and subsequent viewport searches don't drop it.
    const { dateFrom: committedFrom, dateTo: committedTo } = spanDays > 60
      ? narrowDateWindow(best.day, nextDateFrom, nextDateTo)
      : { dateFrom: nextDateFrom, dateTo: nextDateTo };
    if (spanDays > 60) {
      allItems = allItems.filter((it) => {
        const d = it.properties?.datetime?.slice(0, 10);
        return !d || (d >= committedFrom && d <= committedTo);
      });
      items = filterItemsByCloud(allItems, nextCloudCoverMax);
      itemsByDay = groupByDay(items, targetBox);
    }

    // Everything succeeded — commit filters, preset, map camera, box, and day atomically.
    set({
      dateFrom: committedFrom,
      dateTo: committedTo,
      cloudCoverMax: nextCloudCoverMax,
    });
    const vizOverrides = {
      ...(typeof data.vmin === 'number' ? { vmin: data.vmin } : {}),
      ...(typeof data.vmax === 'number' ? { vmax: data.vmax } : {}),
      ...(typeof data.gamma === 'number' ? { gamma: data.gamma } : {}),
    };
    applyPreset(nextPreset, Object.keys(vizOverrides).length ? vizOverrides : null);

    const padding = mobileSheet.getFitBoundsPadding();
    const bounds = [[targetBox[0], targetBox[1]], [targetBox[2], targetBox[3]]];
    const camera = map.cameraForBounds(bounds, { padding, maxZoom: 14 });
    if (!camera || !jumpToWithVfx(map, camera)) {
      map.fitBounds(bounds, { padding, maxZoom: 14 });
    }

    draw.setBbox(targetBox);
    onDrawnBbox({ bbox: targetBox, fromRestore: true });
    if (mobileSheet.isMobile()) mobileSheet.setState('peek');

    set({ allItems, items, itemsByDay });
    syncFootprints();

    selectDay(best.day);

    const cloudStr = best.meanCloud == null ? '' : `${best.meanCloud.toFixed(0)}% cloud`;
    const coverStr = best.coverage == null ? '' : `${best.coverage.toFixed(0)}% cover`;
    const presetPart = nextPreset !== 'true-color' ? nextPreset.toUpperCase() : '';
    const summary = [
      chosenLabel || 'Area',
      best.day,
      [cloudStr, coverStr].filter(Boolean).join(', '),
      presetPart,
    ].filter(Boolean).join(' · ');
    log.ok(`Magic: ${summary}`);
    return true;
  } finally {
    if (magicSearchAbort === controller) {
      magicSearchActive = false;
      magicSearchAbort = null;
    }
  }
}

function syncFootprints() {
  const g = state.selectedDay ? state.itemsByDay.find((x) => x.day === state.selectedDay) : null;
  const selected = g
    ? g.items.map((item) => ({
      ...item,
      properties: { ...item.properties, _intersects: !g.intersectingIds || g.intersectingIds.has(item.id) },
    }))
    : [];
  setSelected(map, selected);
  setFootprints(map, g && state.drawnBbox ? [] : state.items);
}

/* ── Rectangle draw ───────────────────────────────────────────────────── */

function onDrawnBbox({ bbox, fromRestore = false }) {
  const reqId = ++regionReqId;
  if (!bbox) {
    currentRegionLabel = '';
    set({ drawnBbox: null, drawnAreaKm2: 0, itemsByDay: groupByDay(state.items, null), selectedDay: null });
    syncFootprints();
    invalidatePreview();
    return;
  }
  const areaKm2 = area(bboxPolygon(bbox)) / 1_000_000;
  const itemsByDay = groupByDay(state.items, bbox);
  const stillValid = state.selectedDay && itemsByDay.some((g) => g.day === state.selectedDay);
  currentRegionLabel = '';
  set({
    drawnBbox: bbox,
    drawnAreaKm2: areaKm2,
    itemsByDay,
    selectedDay: stillValid ? state.selectedDay : null,
  });
  syncFootprints();
  invalidatePreview();
  if (areaKm2 > HARD_LIMIT_KM2) log.err(`Box ${areaKm2.toFixed(0)} km² — over ${HARD_LIMIT_KM2} km² limit.`);
  else log.info(`Box: ${areaKm2.toFixed(1)} km²`);
  placeLabel(bbox).then((label) => {
    if (reqId !== regionReqId || !label) return;
    currentRegionLabel = label;
    syncSheetContext();
  });
  placeName(bbox).then((place) => { if (reqId === regionReqId && place) log.info(`Region: ${place}`); });
  if (!fromRestore && mobileSheet.isMobile()) {
    mobileSheet.setTab('where');
    mobileSheet.setState('half');
  }
  if (stillValid) startFetch();
}

const draw = createRectangleDraw(map, onDrawnBbox, {
  onStateChange: (drawing) => {
    mobileSheet.setDrawing(drawing);
    if (drawing) {
      const coarse = window.matchMedia?.('(pointer: coarse)').matches;
      topTray.show(
        coarse ? 'Drag with one finger to draw a box' : 'Click-drag on the map to draw a box',
        {
          tone: 'info',
          actionLabel: 'Cancel',
          onAction: () => {
            draw.cancel();
            log.info('Cancelled drawing.');
          },
          persist: true,
        },
      );
    } else {
      topTray.dismiss();
    }
  },
});

/* ── Day selection ────────────────────────────────────────────────────── */

function selectDay(day) {
  set({ selectedDay: day });
  syncFootprints();
  invalidatePreview();
  if (!state.drawnBbox) {
    log.info(`Selected ${day}. Draw a box to load a preview.`);
    return;
  }
  if (mobileSheet.isMobile() && mobileSheet.getState() === 'full') {
    mobileSheet.setState('half');
  }
  log.info(`Selected ${day}.`);
  startFetch();
}

/* ── Preview: fetch → cache → GPU layer ───────────────────────────────── */

function sceneRecipeKey() {
  if (!state.drawnBbox || !state.selectedDay) return null;
  const bandsKey = Object.values(activeBands(state)).join(',');
  return `${state.selectedDay}|${state.drawnBbox.join(',')}|${state.targetWidth}|${state.vizMode}|${bandsKey}`;
}

function sceneKey() {
  const recipe = sceneRecipeKey();
  if (!recipe) return null;
  const g = state.itemsByDay.find((x) => x.day === state.selectedDay);
  if (!g) return null;
  return `${recipe}|${g.renderItems.map((i) => i.id).join(';')}`;
}

function invalidatePreview() {
  cache = null;
  inFlightKey = null;
  fetchAbort?.abort();
  fetchAbort = null;
  sclAbort?.abort();
  sclAbort = null;
  cloudsLoading = false;
  refreshCloudsBtn();
  previewLayer.clear();
  cloudLayer.clear();
  refreshPreviewBtn();
}

function pushPreviewLayers(arrays, bbox, cloudFields) {
  previewLayer.setData(arrays, bbox, state.viz, state.vizMode);
  previewLayer.setCloudCutout(cloudFields ?? null, cloudsActive() && cloudFields?.rgba ? 1 : 0);
  if (cloudFields?.rgba) {
    cloudLayer.setData(arrays, cloudFields, bbox, state.viz, state.vizMode);
  } else {
    cloudLayer.clear();
  }
}

async function startFetch() {
  const key = sceneKey();
  const recipeKey = sceneRecipeKey();
  if (!key || state.drawnAreaKm2 > HARD_LIMIT_KM2) return;
  if (cache?.key === key) {
    pushPreviewLayers(cache.arrays, state.drawnBbox, cache.cloudFields);
    if (cloudsActive() && cache.cloudFields === undefined) ensureSclForCurrentCache();
    return;
  }
  if (inFlightKey === key) return;

  const bbox = state.drawnBbox;
  const group = state.itemsByDay.find((g) => g.day === state.selectedDay);
  if (!group) return;

  const size = outputSize(bbox, state.targetWidth, state.nativeGSD);
  log.info(`Fetching ${group.renderItems.length} item(s) → ${size.width}×${size.height} px`);

  inFlightKey = key;
  fetchAbort?.abort();
  sclAbort?.abort();
  sclAbort = null;
  const controller = new AbortController();
  fetchAbort = controller;
  const wantScl = cloudsEnabled;
  set({ loading: { active: true, done: 0, total: group.renderItems.length, message: 'Preparing' } });
  showSpinner(true);

  try {
    const arrays = await streamComposite({
      items: group.renderItems,
      drawnBbox: bbox,
      mode: state.vizMode,
      bands: activeBands(state),
      width: size.width,
      height: size.height,
      includeScl: wantScl,
      signal: controller.signal,
      onLog: log.info,
      onPartial: (partialArrays, done, total) => {
        if (controller.signal.aborted || inFlightKey !== key) return;
        const cloudFields = wantScl && partialArrays.scl
          ? buildCloudFields(partialArrays.scl, partialArrays.width, partialArrays.height)
          : undefined;
        cache = { key, recipeKey, arrays: partialArrays, cloudFields };
        refreshPreviewBtn();
        set({ loading: { active: true, done, total, message: `Streaming ${done}/${total}` } });
        pushPreviewLayers(partialArrays, bbox, cloudFields);
      },
    });
    if (!controller.signal.aborted && inFlightKey === key) {
      const cloudFields = wantScl && arrays.scl
        ? buildCloudFields(arrays.scl, arrays.width, arrays.height)
        : undefined;
      cache = { key, recipeKey, arrays, cloudFields };
      refreshPreviewBtn();
      pushPreviewLayers(arrays, bbox, cloudFields);
      if (cloudsActive() && cloudFields === undefined) {
        ensureSclForCurrentCache();
      } else if (cloudFields?.hasCumulus || cloudFields?.hasCirrus) {
        const parts = [];
        if (cloudFields.hasCumulus) parts.push(`cumulus ${(cloudFields.cumulusCoverage * 100).toFixed(0)}%`);
        if (cloudFields.hasCirrus) parts.push(`cirrus ${(cloudFields.cirrusCoverage * 100).toFixed(0)}%`);
        log.info(`3D sky clouds lifted (${parts.join(', ')}).`);
      }
      log.ok('Preview ready.');
    }
  } catch (err) {
    if (!controller.signal.aborted) log.err(`Preview failed: ${err.message}`);
  } finally {
    if (inFlightKey === key) {
      inFlightKey = null;
      set({ loading: { active: false, done: 0, total: 0, message: '' } });
      showSpinner(false);
    }
  }
}

/* ── Reactive glue: viz changes → GPU uniform update; recipe → refetch ── */

let lastViz = state.viz;
let lastRecipeKey = sceneRecipeKey();
let refetchTimer = null;
subscribe((s) => {
  if (s.viz !== lastViz) {
    const prev = lastViz;
    lastViz = s.viz;
    const visualChanged =
      s.viz.vmin !== prev.vmin ||
      s.viz.vmax !== prev.vmax ||
      s.viz.gamma !== prev.gamma ||
      s.viz.colormap !== prev.colormap ||
      s.viz.colormapReversed !== prev.colormapReversed;
    if (visualChanged && cache?.recipeKey === sceneRecipeKey()) {
      previewLayer.setViz(s.viz, s.vizMode);
      cloudLayer?.setViz(s.viz, s.vizMode);
    }
  }

  const recipeKey = sceneRecipeKey();
  const recipeChanged = recipeKey !== lastRecipeKey;
  lastRecipeKey = recipeKey;
  const key = sceneKey();
  if (key && cache?.key !== key && inFlightKey !== key && (recipeChanged || !cache)) {
    clearTimeout(refetchTimer);
    refetchTimer = setTimeout(startFetch, 300);
  }
});

function isRedrawAvailable() {
  const key = sceneKey();
  return !!(cache && key && cache.key !== key);
}

// Keep the URL shareable — debounced so continuous interactions don't spam
// the address bar.
let urlSyncTimer = null;
subscribe(() => {
  clearTimeout(urlSyncTimer);
  urlSyncTimer = setTimeout(() => {
    const params = buildParams(state, location.search);
    history.replaceState(null, '', `${location.pathname}?${params.toString()}${location.hash}`);
  }, 400);
});

/* ── Download = save current preview data. No re-fetch. ───────────────── */

function extFor(fmt) {
  return fmt === 'jpg' ? 'jpg' : fmt === 'tif' ? 'tif' : 'png';
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Defer revocation so iOS Safari finishes initiating the download before the
  // object URL disappears.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

async function download() {
  if (state.exporting.active) return;
  if (!cache) return log.warn('No preview to save.');
  const fmt = state.viz.format;
  set({
    exporting: {
      active: true,
      progress: fmt === 'tif' ? 0 : null,
      message: 'Preparing download…',
    },
  });
  try {
    // Allow the browser to paint the "Preparing download…" bar before any
    // pixel interleaving or synchronous PNG/JPG encoding runs.
    await nextPaint();
    let blob, outWidth, outHeight;
    if (fmt === 'tif') {
      ({ blob, width: outWidth, height: outHeight } = await toGeoTIFFBlobAsync(
        cache.arrays,
        state.drawnBbox,
        state.vizMode,
        {
          onProgress: ({ fraction }) => {
            set({
              exporting: {
                active: true,
                progress: fraction,
                message: 'Preparing download…',
              },
            });
          },
        },
      ));
    } else {
      const img = cropToValid(renderRGBA(cache.arrays, state.viz, state.vizMode), cache.arrays.mask);
      blob = await toBlob(img, fmt);
      outWidth = img.width;
      outHeight = img.height;
    }
    const base = await exportBaseFilename(state, outWidth);
    triggerDownload(blob, `${base}.${extFor(fmt)}`);
    log.ok(`Saved ${outWidth}×${outHeight} px ${fmt.toUpperCase()}`);
  } catch (err) {
    log.err(`Save failed: ${err.message}`);
  } finally {
    set({ exporting: { active: false, progress: null, message: '' } });
  }
}

async function downloadStac() {
  if (!state.drawnBbox || !state.selectedDay) return log.warn('Select a box and day first.');
  if (!cache) return log.warn('No preview to save — fetch one first.');
  const group = state.itemsByDay.find((g) => g.day === state.selectedDay);
  if (!group) return log.warn('No source scenes found for this day.');

  try {
    const fmt = state.viz.format;
    const { mask, width, height } = cache.arrays;
    const bounds = cropBounds(mask, width, height);
    const outWidth = bounds ? bounds.x1 - bounds.x0 + 1 : width;
    const base = await exportBaseFilename(state, outWidth);

    const reproduceUrl = `${location.origin}${location.pathname}?${buildParams(state, location.search).toString()}${location.hash}`;
    const doc = buildStacProvenance({
      appState: state,
      sourceItems: group.renderItems,
      reproduceUrl,
      exportFilename: `${base}.${extFor(fmt)}`,
    });
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/geo+json' });
    triggerDownload(blob, `${base}.stac-item.json`);
    log.ok(`Saved metadata (${group.renderItems.length} source scene(s)).`);
  } catch (err) {
    log.err(`Metadata save failed: ${err.message}`);
  }
}

/* ── Spinner over drawn box ───────────────────────────────────────────── */

const spinnerEl = document.getElementById('map-spinner');
function showSpinner(on) {
  if (!spinnerEl) return;
  spinnerEl.classList.toggle('on', on);
  if (on) positionSpinner();
}
function positionSpinner() {
  if (!spinnerEl || !state.drawnBbox) return;
  const [w, s, e, n] = state.drawnBbox;
  const p = map.project([(w + e) / 2, (s + n) / 2]);
  spinnerEl.style.left = `${p.x}px`;
  spinnerEl.style.top = `${p.y}px`;
}
map.on('render', () => { if (spinnerEl?.classList.contains('on')) positionSpinner(); });
