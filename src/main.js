import { area } from '@turf/area';
import { bboxPolygon } from '@turf/bbox-polygon';
import { state, set, subscribe, HARD_LIMIT_KM2, DEFAULT_STATE, defaultDateRange } from './state.js';
import { createMap, BASEMAPS, applyTerrain, createLocateControl, jumpToWithVfx } from './map.js';
import { searchItems, filterItemsByCloud } from './stac.js';
import { addFootprintLayers, setFootprints, setSelected, setFootprintsVisible } from './footprint-layer.js';
import { createRectangleDraw } from './rectangle-draw.js';
import { createPreviewLayer } from './preview-layer.js';
import { groupByDay, mergeSelectedItems } from './mosaic.js';
import { streamComposite, fetchSclGrid, renderRGBA, toBlob, cropBounds, cropToValid, toGeoTIFFBlobAsync } from './export.js';
import { outputSize } from './overviews.js';
import { placeLabel, slugify, searchPlaces } from './geocode.js';
import { renderPlaceSearch } from './ui/place-search.js';
import { renderAreaPanel } from './ui/area-panel.js';
import { renderItemsPanel } from './ui/items-panel.js';
import { renderVisualisePanel, applyPreset } from './ui/visualise-panel.js';
import { renderSharePanel } from './ui/share-panel.js';
import { renderStatusPanel } from './ui/status-panel.js';
import { createMobileSheet } from './ui/mobile-sheet.js';
import { createTopTray } from './ui/top-tray.js';
import { createMapControls } from './ui/map-controls.js';
import { createMagicSearch, SPARKLE_ICON } from './ui/magic-search.js';
import { computeInsetBbox } from './view-bbox.js';
import { resolveMagicSearch } from './magic.js';
import { PRESET_BY_ID } from './presets.js';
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
// Lazily instantiated only when the user enables secret 3D sky clouds (or
// loads with `?clouds3d=1`), keeping the WebGL2 cloud shader bundle out of the
// initial page load.
let cloudLayer = null;
let cloudLayerPromise = null;
let cache = null;         // { key, recipeKey, arrays, cloudFields }
let inFlightKey = null;   // string
let fetchAbort = null;    // AbortController for in-flight COG reads
let sclAbort = null;      // AbortController for lazy SCL fetch
if (import.meta.env.DEV) {
  window.__map__ = map;
  window.__state__ = state;
  window.__set__ = set;
}

async function ensureCloudLayer() {
  if (cloudLayer) return cloudLayer;
  if (!cloudLayerPromise) {
    cloudLayerPromise = import('./cloud-layer.js').then(({ createCloudLayer }) => {
      cloudLayer = createCloudLayer();
      cloudLayer.setVisible(mapControls.isPreviewVisible());
      cloudLayer.setEnabled(mapControls.isCloudsActive());
      if (map.isStyleLoaded()) cloudLayer.attach(map);
      return cloudLayer;
    });
  }
  return cloudLayerPromise;
}

function syncCloudsState() {
  const active = mapControls.isCloudsActive();
  if (active && !cloudLayer) {
    void ensureCloudLayer().then((layer) => {
      layer.setEnabled(mapControls.isCloudsActive());
      if (cache?.cloudFields?.rgba && state.drawnBbox) {
        layer.setData(cache.arrays, cache.cloudFields, state.drawnBbox, state.viz, state.vizMode);
      }
    });
  } else {
    cloudLayer?.setEnabled(active);
  }
  previewLayer.setCloudCutout(cache?.cloudFields ?? null, active && cache?.cloudFields?.rgba ? 1 : 0);
}

const mapControls = createMapControls({
  map,
  initialCloudsEnabled: initialClouds3D(),
  hasPreviewCache: () => !!cache,
  onCloudsChange: ({ toggled }) => {
    syncCloudsState();
    if (toggled && mapControls.isCloudsActive() && cache && cache.cloudFields === undefined) {
      ensureSclForCurrentCache();
    }
  },
  onPreviewVisibilityChange: (visible) => {
    previewLayer.setVisible(visible);
    cloudLayer?.setVisible(visible);
  },
});

if (mapControls.isCloudsActive()) {
  void ensureCloudLayer();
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
  mapControls.setCloudsLoading(true);
  try {
    const [scl, { buildCloudFields }] = await Promise.all([
      fetchSclGrid({
        items: group.renderItems,
        drawnBbox: bbox,
        width: cache.arrays.width,
        height: cache.arrays.height,
        signal: controller.signal,
      }),
      import('./cloud-fields.js'),
      ensureCloudLayer(),
    ]);
    if (controller.signal.aborted || !cache || cache.key !== targetKey) return;
    cache.arrays.scl = scl;
    cache.cloudFields = buildCloudFields(scl, cache.arrays.width, cache.arrays.height);
    if (mapControls.isCloudsActive()) {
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
      mapControls.setCloudsLoading(false);
    }
  }
}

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

const magicSearch = createMagicSearch({
  onSearch: runMagicSearch,
  onCancel: () => {
    magicSearchAbort?.abort();
  },
});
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
  onDateChange: () => runSearch(false, { force: true }),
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
  mapReady = true;
  applyTerrain(map, mapControls.isTerrainEnabled());
  addFootprintLayers(map);
  setFootprintsVisible(map, mapControls.isFootprintsVisible());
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
  } else if (magicSearch.shouldAutoOpen(urlState)) {
    magicSearch.open({ focus: !mobileSheet.isMobile() });
  }
  runSearch();
});
map.on('moveend', (e) => {
  if (!e?.originalEvent && skipMoveSearchUntil > Date.now()) {
    skipMoveSearchUntil = 0;
    return;
  }
  skipMoveSearchUntil = 0;
  runSearch(true);
});

/* ── STAC search ──────────────────────────────────────────────────────── */

let mapReady = false;
let searchAbort = null;
let searchTimer = null;
let magicSearchActive = false;
let magicSearchAbort = null;
let skipMoveSearchUntil = 0;

// Keep a snapshot of the currently selected day's STAC items so zooming out,
// panning away, changing date ranges, or lowering Max clouds never drops them.
let pinnedSelectedDay = null;
let pinnedSelectedItems = [];
function getPinnedSelectedItems() {
  if (!state.selectedDay) {
    pinnedSelectedDay = null;
    pinnedSelectedItems = [];
    return [];
  }
  const current = state.itemsByDay.find((g) => g.day === state.selectedDay);
  if (current?.items?.length) {
    pinnedSelectedDay = state.selectedDay;
    pinnedSelectedItems = current.items;
    return current.items;
  }
  return pinnedSelectedDay === state.selectedDay ? pinnedSelectedItems : [];
}

async function runSearch(debounce = false, { force = false } = {}) {
  if (magicSearchActive) return;
  if (debounce) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(false), 250);
    return;
  }
  clearTimeout(searchTimer);
  searchTimer = null;
  if ((!mapReady && !force) || magicSearchActive) return;
  if (map.getZoom() < state.minSearchZoom) {
    const preserved = getPinnedSelectedItems();
    const itemsByDay = preserved.length ? groupByDay(preserved, state.drawnBbox) : [];
    set({ allItems: preserved, items: preserved, itemsByDay });
    syncFootprints();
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
    const fetchedAllItems = await searchItems({
      bbox,
      dateFrom: state.dateFrom,
      dateTo: state.dateTo,
      collection: state.collection,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    const preserved = getPinnedSelectedItems();
    const allItems = mergeSelectedItems(fetchedAllItems, preserved);
    const items = mergeSelectedItems(filterItemsByCloud(fetchedAllItems, state.cloudCoverMax), preserved);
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
  const preserved = getPinnedSelectedItems();
  const items = mergeSelectedItems(filterItemsByCloud(state.allItems, maxCloud), preserved);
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

async function fetchMagicIntent(query, today, signal) {
  const res = await fetch('/api/magic-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, today }),
    signal,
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
  return data;
}

async function runMagicSearch(query, { onStatus } = {}) {
  magicSearchActive = true;
  clearTimeout(searchTimer);
  searchAbort?.abort();
  magicSearchAbort?.abort();
  const controller = new AbortController();
  magicSearchAbort = controller;
  try {
    const result = await resolveMagicSearch({
      query,
      today: localTodayIso(),
      defaultDates: defaultDateRange(),
      defaultCloudCoverMax: DEFAULT_STATE.cloudCoverMax,
      collection: state.collection,
      fallbackBox: () => {
        if (state.drawnBbox) return state.drawnBbox;
        if (map.getZoom() < state.minSearchZoom) return null;
        const rect = map.getContainer().getBoundingClientRect();
        return computeInsetBbox({
          width: rect.width,
          height: rect.height,
          topInset: mobileSheet.getTopInsetForView(),
          bottomInset: mobileSheet.getBottomInsetForView(),
          fraction: 0.7,
          unproject: (pt) => map.unproject(pt),
        });
      },
      fetchIntent: fetchMagicIntent,
      searchPlaces,
      searchItems,
      filterItemsByCloud,
      groupByDay,
      onStatus,
      signal: controller.signal,
    });
    if (!result || controller.signal.aborted) return false;

    // Everything succeeded — commit filters, preset, map camera, box, and day atomically.
    set({
      dateFrom: result.dateFrom,
      dateTo: result.dateTo,
      cloudCoverMax: result.cloudCoverMax,
    });
    applyPreset(result.preset, result.vizOverrides);

    // Normal ranges already fetched unfiltered scenes for this area & dates, so
    // skip the single synthetic moveend search triggered by our own jump.
    skipMoveSearchUntil = result.isWideRange ? 0 : Date.now() + 2000;
    const padding = mobileSheet.getFitBoundsPadding();
    const bounds = [[result.targetBox[0], result.targetBox[1]], [result.targetBox[2], result.targetBox[3]]];
    const camera = map.cameraForBounds(bounds, { padding, maxZoom: 14 });
    if (!camera || !jumpToWithVfx(map, camera)) {
      map.fitBounds(bounds, { padding, maxZoom: 14 });
    }

    draw.setBbox(result.targetBox);
    onDrawnBbox({ bbox: result.targetBox, fromRestore: true });
    if (mobileSheet.isMobile()) mobileSheet.setState('peek');

    set({ allItems: result.allItems, items: result.items, itemsByDay: result.itemsByDay });
    syncFootprints();
    selectDay(result.best.day);

    const cloudStr = result.best.meanCloud == null ? '' : `${result.best.meanCloud.toFixed(0)}% cloud`;
    const coverStr = result.best.coverage == null ? '' : `${result.best.coverage.toFixed(0)}% cover`;
    const presetPart = result.preset !== 'true-color'
      ? (PRESET_BY_ID.get(result.preset)?.shortLabel ?? result.preset.toUpperCase())
      : '';
    const summary = [
      result.chosenLabel || 'Area',
      result.best.day,
      [cloudStr, coverStr].filter(Boolean).join(', '),
      presetPart,
    ].filter(Boolean).join(' · ');
    log.info(`Magic plan: ${result.planLabel}`);
    log.ok(`Magic: ${summary}`);
    if (result.nearestDayNotice) {
      log.warn(result.nearestDayNotice);
    }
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
    const slug = slugify(label);
    if (slug) log.info(`Region: ${slug}`);
  });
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
  mapControls.setCloudsLoading(false);
  previewLayer.clear();
  cloudLayer?.clear();
  mapControls.refreshPreviewBtn();
}

function pushPreviewLayers(arrays, bbox, cloudFields) {
  previewLayer.setData(arrays, bbox, state.viz, state.vizMode);
  previewLayer.setCloudCutout(cloudFields ?? null, mapControls.isCloudsActive() && cloudFields?.rgba ? 1 : 0);
  if (cloudFields?.rgba) {
    cloudLayer?.setData(arrays, cloudFields, bbox, state.viz, state.vizMode);
  } else {
    cloudLayer?.clear();
  }
}

async function startFetch() {
  const key = sceneKey();
  const recipeKey = sceneRecipeKey();
  if (!key || state.drawnAreaKm2 > HARD_LIMIT_KM2) return;
  if (cache?.key === key) {
    pushPreviewLayers(cache.arrays, state.drawnBbox, cache.cloudFields);
    if (mapControls.isCloudsActive() && cache.cloudFields === undefined) ensureSclForCurrentCache();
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
  const wantScl = mapControls.isCloudsEnabled();
  const cloudFieldsModPromise = wantScl ? import('./cloud-fields.js') : null;
  set({ loading: { active: true, done: 0, total: group.renderItems.length, message: 'Preparing' } });
  showSpinner(true);

  try {
    let buildCloudFieldsFn = null;
    if (cloudFieldsModPromise) {
      ({ buildCloudFields: buildCloudFieldsFn } = await cloudFieldsModPromise);
      await ensureCloudLayer();
    }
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
        const cloudFields = wantScl && partialArrays.scl && buildCloudFieldsFn
          ? buildCloudFieldsFn(partialArrays.scl, partialArrays.width, partialArrays.height)
          : undefined;
        cache = { key, recipeKey, arrays: partialArrays, cloudFields };
        mapControls.refreshPreviewBtn();
        set({ loading: { active: true, done, total, message: `Streaming ${done}/${total}` } });
        pushPreviewLayers(partialArrays, bbox, cloudFields);
      },
    });
    if (!controller.signal.aborted && inFlightKey === key) {
      const cloudFields = wantScl && arrays.scl && buildCloudFieldsFn
        ? buildCloudFieldsFn(arrays.scl, arrays.width, arrays.height)
        : undefined;
      cache = { key, recipeKey, arrays, cloudFields };
      mapControls.refreshPreviewBtn();
      pushPreviewLayers(arrays, bbox, cloudFields);
      if (mapControls.isCloudsActive() && cloudFields === undefined) {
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
// the address bar, and skipped when the serialized URL hasn't changed.
let urlSyncTimer = null;
let lastSyncedUrl = `${location.pathname}${location.search}${location.hash}`;
subscribe(() => {
  clearTimeout(urlSyncTimer);
  urlSyncTimer = setTimeout(() => {
    const qs = buildParams(state, location.search).toString();
    const nextUrl = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`;
    if (nextUrl === lastSyncedUrl) return;
    lastSyncedUrl = nextUrl;
    history.replaceState(null, '', nextUrl);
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
    const { buildStacProvenance } = await import('./stac-provenance.js');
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
let spinnerOn = false;
function positionSpinner() {
  if (!spinnerEl || !state.drawnBbox) return;
  const [w, s, e, n] = state.drawnBbox;
  const p = map.project([(w + e) / 2, (s + n) / 2]);
  spinnerEl.style.translate = `${p.x}px ${p.y}px`;
}
function showSpinner(on) {
  if (!spinnerEl || on === spinnerOn) return;
  spinnerOn = on;
  spinnerEl.classList.toggle('on', on);
  if (on) {
    positionSpinner();
    map.on('move', positionSpinner);
  } else {
    map.off('move', positionSpinner);
  }
}
