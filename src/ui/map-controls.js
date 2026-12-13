/**
 * Top-left circular map toggles (basemap, 3D terrain, STAC footprints, preview)
 * and the bottom-right secret 3D sky clouds toggle control.
 */

import { state, set, subscribe } from '../state.js';
import { BASEMAPS, setBasemap, applyTerrain, addScaleControl } from '../map.js';
import { setFootprintsVisible } from '../footprint-layer.js';

const GLYPH_EARTH = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 0 0 18M12 3a13.5 13.5 0 0 1 0 18"/></svg>`;
const GLYPH_MAP = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21 3 6"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>`;
const GLYPH_TERRAIN_ON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19 9.5 7 14 15l2.5-3.5L21 19H3Z"/></svg>`;
const GLYPH_TERRAIN_OFF = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 19 9.5 7 14 15l2.5-3.5L21 19H3Z"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;
const GLYPH_FOOTPRINTS_ON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>`;
const GLYPH_FOOTPRINTS_OFF = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;
const GLYPH_SECRET_CLOUD = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 18h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.7 8.4 3.8 3.8 0 0 0 6.5 18Z"/></svg>`;
const GLYPH_EYE_OPEN = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const GLYPH_EYE_CLOSED = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.9 5.2A10.4 10.4 0 0 1 12 5.5c6.2 0 10 6.5 10 6.5a18.2 18.2 0 0 1-3.1 3.9"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="M6.6 6.6A17.8 17.8 0 0 0 2 12s3.8 6.5 10 6.5c1.5 0 2.9-.3 4.2-.9"/><line x1="3" y1="3" x2="21" y2="21"/></svg>`;

export function createMapControls({
  map,
  initialCloudsEnabled = false,
  hasPreviewCache,
  onCloudsChange,
  onPreviewVisibilityChange,
}) {
  // Basemap button shows the TARGET basemap (globe → Satellite, folded map → Map).
  const currentBasemap = () => BASEMAPS.find((b) => b.id === state.basemap) ?? BASEMAPS[0];
  const nextBasemap = () => {
    const idx = BASEMAPS.findIndex((b) => b.id === state.basemap);
    return BASEMAPS[(idx + 1) % BASEMAPS.length];
  };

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

  // 3D terrain & secret 3D sky clouds toggles (local UI state only).
  let terrainEnabled = true;
  let cloudsEnabled = initialCloudsEnabled;
  let cloudsLoading = false;
  let cloudsBtn = null;
  const cloudsActive = () => cloudsEnabled && terrainEnabled;

  const terrainBtn = document.getElementById('terrain-btn');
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
    refreshCloudsBtn();
    onCloudsChange?.({ toggled: false });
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

  // Bottom-left scalebar + tiny secret cloud button tucked above bottom-right (i).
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
        refreshCloudsBtn();
        onCloudsChange?.({ toggled: true });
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

  // STAC scene footprints toggle (local UI state only).
  let footprintsVisible = true;
  const footprintsBtn = document.getElementById('footprints-btn');
  function refreshFootprintsBtn() {
    if (!footprintsBtn) return;
    const tip = footprintsVisible
      ? 'STAC footprints visible — click to hide'
      : 'STAC footprints hidden — click to show';
    footprintsBtn.innerHTML = footprintsVisible ? GLYPH_FOOTPRINTS_ON : GLYPH_FOOTPRINTS_OFF;
    footprintsBtn.title = tip;
    footprintsBtn.setAttribute('aria-label', tip);
    footprintsBtn.setAttribute('aria-pressed', footprintsVisible ? 'true' : 'false');
  }
  footprintsBtn?.addEventListener('click', () => {
    footprintsVisible = !footprintsVisible;
    setFootprintsVisible(map, footprintsVisible);
    refreshFootprintsBtn();
  });
  refreshFootprintsBtn();

  // Preview overlay visibility toggle (hidden until a preview is loaded).
  let previewVisible = true;
  const previewBtn = document.getElementById('preview-btn');
  function refreshPreviewBtn() {
    if (!previewBtn) return;
    previewBtn.hidden = !hasPreviewCache();
    const tip = previewVisible ? 'Preview visible — click to hide' : 'Preview hidden — click to show';
    previewBtn.innerHTML = previewVisible ? GLYPH_EYE_OPEN : GLYPH_EYE_CLOSED;
    previewBtn.title = tip;
    previewBtn.setAttribute('aria-label', tip);
    previewBtn.setAttribute('aria-pressed', previewVisible ? 'true' : 'false');
  }
  previewBtn?.addEventListener('click', () => {
    previewVisible = !previewVisible;
    onPreviewVisibilityChange?.(previewVisible);
    refreshPreviewBtn();
  });
  refreshPreviewBtn();

  return {
    isTerrainEnabled: () => terrainEnabled,
    isCloudsEnabled: () => cloudsEnabled,
    isCloudsActive: cloudsActive,
    isFootprintsVisible: () => footprintsVisible,
    isPreviewVisible: () => previewVisible,
    setCloudsLoading(loading) {
      cloudsLoading = loading;
      refreshCloudsBtn();
    },
    refreshPreviewBtn,
  };
}
