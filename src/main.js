import { area } from '@turf/area';
import { bboxPolygon } from '@turf/bbox-polygon';
import { state, set, subscribe, HARD_LIMIT_KM2 } from './state.js';
import { createMap, BASEMAPS, setBasemap, createToggleControl } from './map.js';
import { searchItems, filterItemsByCloud } from './stac.js';
import { addFootprintLayers, setFootprints, setSelected } from './footprint-layer.js';
import { createRectangleDraw } from './rectangle-draw.js';
import { createPreviewLayer } from './preview-layer.js';
import { groupByDay } from './mosaic.js';
import { streamComposite, renderRGBA, toBlob, cropBounds, cropToValid, toGeoTIFFBlob } from './export.js';
import { outputSize } from './overviews.js';
import { placeName } from './geocode.js';
import { renderPlaceSearch } from './ui/place-search.js';
import { renderAreaPanel } from './ui/area-panel.js';
import { renderItemsPanel } from './ui/items-panel.js';
import { renderVisualisePanel } from './ui/visualise-panel.js';
import { renderSharePanel } from './ui/share-panel.js';
import { renderStatusPanel } from './ui/status-panel.js';
import { createMobileSheet } from './ui/mobile-sheet.js';
import { computeInsetBbox } from './view-bbox.js';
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

const map = createMap('map', state.basemap);
const previewLayer = createPreviewLayer();
let cache = null;         // { key, recipeKey, arrays }
let inFlightKey = null;   // string
let fetchAbort = null;    // AbortController for in-flight COG reads
if (import.meta.env.DEV) {
  window.__map__ = map;
  window.__state__ = state;
  window.__set__ = set;
}

// Toggle button next to the zoom controls, cycling to the *other* basemap.
// Shows the TARGET basemap (SAT when viewing Map, MAP when viewing Satellite)
// — click only updates state; setBasemap() itself happens in the subscribe
// below, so a URL-restored basemap and a click go through the same path.
function currentBasemap() {
  return BASEMAPS.find((b) => b.id === state.basemap) ?? BASEMAPS[0];
}
function nextBasemap() {
  const idx = BASEMAPS.findIndex((b) => b.id === state.basemap);
  return BASEMAPS[(idx + 1) % BASEMAPS.length];
}
const basemapControl = createToggleControl({
  label: () => nextBasemap().short,
  title: () => `${currentBasemap().label} — click to switch to ${nextBasemap().label}`,
  onClick: () => set({ basemap: nextBasemap().id }),
});
map.addControl(basemapControl, 'top-right');

let lastBasemap = state.basemap;
subscribe(() => {
  if (state.basemap === lastBasemap) return;
  lastBasemap = state.basemap;
  setBasemap(map, state.basemap);
  basemapControl.refresh();
});

// Toggle button for hiding/showing the preview overlay without discarding the
// cached fetch. Local UI state only, not shareable via URL.
let previewVisible = true;
const previewControl = createToggleControl({
  label: () => (previewVisible ? 'HIDE' : 'SHOW'),
  title: () => (previewVisible ? 'Preview visible — click to hide' : 'Preview hidden — click to show'),
  onClick: () => {
    previewVisible = !previewVisible;
    previewLayer.setVisible(previewVisible);
    previewControl.refresh();
  },
});
map.addControl(previewControl, 'top-right');

renderStatusPanel(document.getElementById('panel-status'));

// Responsive mobile bottom sheet (no-op on desktop > 768px). When opening a
// shared link with a box on mobile, start collapsed so the preview is visible.
const mobileSheet = createMobileSheet({
  initialState: urlState.bbox ? 'peek' : 'half',
  initialTab: urlState.bbox ? 'when' : 'where',
});
onLog((cls, msg) => mobileSheet.setStatus(cls, msg));
subscribe((s) => mobileSheet.setWhenCount(s.itemsByDay.length));

window.addEventListener('error', (e) => log.err(`Unexpected error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => {
  log.err(`Unexpected error: ${e.reason?.message ?? e.reason}`);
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

renderPlaceSearch(document.getElementById('map-search'), {
  map,
  getFitBoundsPadding: () => mobileSheet.getFitBoundsPadding(),
  onPlaceChosen: () => {
    if (mobileSheet.isMobile()) mobileSheet.setState('peek');
  },
});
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
renderVisualisePanel(document.getElementById('panel-look'));
renderSharePanel(document.getElementById('panel-share'), { onDownload: download, onDownloadStac: downloadStac });

document.getElementById('draw-cancel')?.addEventListener('click', () => {
  draw.cancel();
  log.info('Cancelled drawing.');
});

// 'style.load' fires on every style load (including basemap switches), where
// MapLibre wipes custom sources/layers — re-add footprints, box, and preview.
map.on('style.load', () => {
  addFootprintLayers(map);
  if (state.drawnBbox) draw.setBbox(state.drawnBbox);
  previewLayer.attach(map);
  syncFootprints();
});

map.on('load', () => {
  mapReady = true;
  log.ok('Ready. Frame an area, pick a day, tweak the look, share.');
  if (urlState.bbox) {
    draw.setBbox(urlState.bbox);
    onDrawnBbox({ bbox: urlState.bbox, fromRestore: true });
    if (urlState.selectedDatetime) set({ selectedDay: urlState.selectedDatetime });
  }
  runSearch();
});
map.on('moveend', () => runSearch(true));

/* ── STAC search ──────────────────────────────────────────────────────── */

let mapReady = false;
let searchAbort = null;
let searchTimer = null;
async function runSearch(debounce = false) {
  if (debounce) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(false), 250);
    return;
  }
  if (!mapReady) return;
  if (map.getZoom() < state.minSearchZoom) {
    setFootprints(map, []);
    set({ allItems: [], items: [], itemsByDay: [] });
    return;
  }
  const b = map.getBounds();
  const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  searchAbort?.abort();
  searchAbort = new AbortController();
  try {
    // Always fetch all scenes for the viewport + date range; Max clouds
    // filters client-side instantaneously without re-querying STAC.
    const allItems = await searchItems({
      bbox,
      dateFrom: state.dateFrom,
      dateTo: state.dateTo,
      collection: state.collection,
      signal: searchAbort.signal,
    });
    const items = filterItemsByCloud(allItems, state.cloudCoverMax);
    const itemsByDay = groupByDay(items, state.drawnBbox);
    set({ allItems, items, itemsByDay });
    syncFootprints();
    log.ok(`Search: ${items.length} item(s), ${itemsByDay.length} day(s).`);
  } catch (err) {
    if (err.name !== 'AbortError') log.err(`Search: ${err.message}`);
  }
}

function applyCloudFilter(maxCloud) {
  const items = filterItemsByCloud(state.allItems, maxCloud);
  const itemsByDay = groupByDay(items, state.drawnBbox);
  set({ cloudCoverMax: maxCloud, items, itemsByDay });
  syncFootprints();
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
  if (!bbox) {
    set({ drawnBbox: null, drawnAreaKm2: 0, itemsByDay: groupByDay(state.items, null), selectedDay: null });
    syncFootprints();
    invalidatePreview();
    return;
  }
  const areaKm2 = area(bboxPolygon(bbox)) / 1_000_000;
  const itemsByDay = groupByDay(state.items, bbox);
  const stillValid = state.selectedDay && itemsByDay.some((g) => g.day === state.selectedDay);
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
  placeName(bbox).then((place) => { if (place) log.info(`Region: ${place}`); });
  if (!fromRestore && mobileSheet.isMobile()) {
    mobileSheet.setTab('where');
    mobileSheet.setState('half');
  }
  if (stillValid) startFetch();
}

const draw = createRectangleDraw(map, onDrawnBbox, {
  onStateChange: (drawing) => mobileSheet.setDrawing(drawing),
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
  previewLayer.clear();
}

async function startFetch() {
  const key = sceneKey();
  const recipeKey = sceneRecipeKey();
  if (!key || state.drawnAreaKm2 > HARD_LIMIT_KM2) return;
  if (cache?.key === key) {
    previewLayer.setData(cache.arrays, state.drawnBbox, state.viz, state.vizMode);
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
  const controller = new AbortController();
  fetchAbort = controller;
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
      signal: controller.signal,
      onLog: log.info,
      onPartial: (partialArrays, done, total) => {
        if (controller.signal.aborted || inFlightKey !== key) return;
        cache = { key, recipeKey, arrays: partialArrays };
        set({ loading: { active: true, done, total, message: `Streaming ${done}/${total}` } });
        previewLayer.setData(partialArrays, bbox, state.viz, state.vizMode);
      },
    });
    if (!controller.signal.aborted && inFlightKey === key) {
      cache = { key, recipeKey, arrays };
      previewLayer.setData(arrays, bbox, state.viz, state.vizMode);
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

async function download() {
  if (!cache) return log.warn('No preview to save.');
  try {
    const fmt = state.viz.format;
    let blob, outWidth, outHeight;
    if (fmt === 'tif') {
      ({ blob, width: outWidth, height: outHeight } = toGeoTIFFBlob(cache.arrays, state.drawnBbox, state.vizMode));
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
