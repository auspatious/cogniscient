import { AttributionControl, Map, Marker, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { VfxJumpControl } from 'maplibre-vfx-jump';
import { LensDistortion, SlitScan } from '@vfx-js/transitions';

// maplibre v6 resolves its worker relative to import.meta.url, which breaks
// once Vite bundles it. ?worker&url makes Vite bundle the worker (with its
// maplibre-gl-shared.mjs dependency) and hand us the real production path.
setWorkerUrl(maplibreWorkerUrl);

// Public client-side key, locked to allowed origins in the MapTiler dashboard.
const MAPTILER_KEY = 'ZUYgDOuttJIaWHdE632Y';
const MAPTILER_STYLE = `https://api.maptiler.com/maps/dataviz-dark/style.json?key=${MAPTILER_KEY}`;
const MAPTILER_SATELLITE_STYLE = `https://api.maptiler.com/maps/satellite/style.json?key=${MAPTILER_KEY}`;

export const BASEMAPS = [
  { id: 'map', label: 'Map', short: 'MAP', style: MAPTILER_STYLE },
  { id: 'satellite', label: 'Satellite', short: 'SAT', style: MAPTILER_SATELLITE_STYLE },
];

const VFX_JUMP_MIN_ZOOM = 6;

/**
 * Jumps `map` using `maplibre-vfx-jump` (LensDistortion by default, with a
 * 1-in-100 surprise SlitScan) when already zoomed in past `VFX_JUMP_MIN_ZOOM`
 * (> 6). Returns `false` at wider/world views so callers perform a normal
 * `fitBounds`/`flyTo` zoom, or when `vfxJumpTo` isn't attached.
 */
export function jumpToWithVfx(map, camera) {
  if (typeof map?.vfxJumpTo !== 'function') return false;
  if (typeof map.getZoom === 'function' && map.getZoom() <= VFX_JUMP_MIN_ZOOM) return false;
  const rare = Math.random() < 0.01;
  void map.vfxJumpTo(camera, rare ? { transition: SlitScan, duration: 1.0 } : {});
  return true;
}

export function setBasemap(map, id) {
  const basemap = BASEMAPS.find((b) => b.id === id) ?? BASEMAPS[0];
  map.setStyle(basemap.style);
}

const TERRAIN_SOURCE_ID = 'terrain-dem';
const TERRAIN_SOURCE = {
  type: 'raster-dem',
  tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
  tileSize: 256,
  maxzoom: 15,
  encoding: 'terrarium',
  attribution: 'Terrain © Mapzen / AWS Open Data',
};

export function applyTerrain(map, enabled, exaggeration = 1.5) {
  if (!map || !map.getStyle?.()) return;
  if (enabled) {
    if (!map.getSource(TERRAIN_SOURCE_ID)) {
      map.addSource(TERRAIN_SOURCE_ID, TERRAIN_SOURCE);
    }
    map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration });
  } else {
    map.setTerrain(null);
  }
}

// Fallback for origins the MapTiler key doesn't allow (e.g. local dev).
const OSM_STYLE = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: [
        'https://a.tile.openstreetmap.org/{z}/{x}/{y}.png',
        'https://b.tile.openstreetmap.org/{z}/{x}/{y}.png',
        'https://c.tile.openstreetmap.org/{z}/{x}/{y}.png',
      ],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
      maxzoom: 19,
    },
  },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

const LOCATE_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>`;

/**
 * Lightweight, Safari-safe locate toggle using navigator.geolocation directly
 * (avoids MapLibre GeolocateControl's native-object Event copying / accuracy
 * circle quirks that can trigger "Script error." on mobile Safari).
 * First click locates and shows a user-location dot; a second click (whether
 * still locating or already active) cancels/turns it off and removes the dot.
 */
export function createLocateControl({ getPadding, onLocate, onError } = {}) {
  let container, button;
  let marker = null;
  let mode = 'off'; // 'off' | 'locating' | 'active'
  let reqId = 0;

  function setMode(next) {
    mode = next;
    if (!button) return;
    const isLocating = next === 'locating';
    const isActive = next === 'active';
    button.classList.toggle('locating', isLocating);
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-busy', isLocating ? 'true' : 'false');
    button.setAttribute('aria-pressed', isLocating || isActive ? 'true' : 'false');
    const title = isLocating
      ? 'Locating… click to cancel'
      : isActive
        ? 'Location shown — click to turn off'
        : 'Find my location';
    button.title = title;
    button.setAttribute('aria-label', title);
  }

  function turnOff() {
    reqId++;
    marker?.remove();
    marker = null;
    setMode('off');
  }

  return {
    onAdd(map) {
      container = document.createElement('div');
      container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'locate-ctrl-btn';
      button.innerHTML = LOCATE_ICON;
      setMode('off');

      button.addEventListener('click', () => {
        // Second click turns location off (or cancels an in-flight lookup).
        if (mode !== 'off') {
          turnOff();
          return;
        }
        if (!navigator?.geolocation?.getCurrentPosition) {
          onError?.('Location is not available in this browser.');
          return;
        }
        const thisReq = ++reqId;
        setMode('locating');
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              if (thisReq !== reqId) return;
              const lng = pos?.coords?.longitude;
              const lat = pos?.coords?.latitude;
              if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
                setMode('off');
                onError?.("Couldn't read your location.");
                return;
              }
              if (!marker) {
                const dot = document.createElement('div');
                dot.className = 'user-location-dot';
                marker = new Marker({ element: dot });
              }
              marker.setLngLat([lng, lat]).addTo(map);
              setMode('active');
              const padding = getPadding?.() ?? 0;
              const target = {
                center: [lng, lat],
                zoom: Math.max(map.getZoom(), 12),
                padding,
              };
              if (!jumpToWithVfx(map, target)) {
                map.flyTo(target);
              }
              onLocate?.({ lng, lat });
            },
            (err) => {
              if (thisReq !== reqId) return;
              setMode('off');
              const code = err?.code;
              const msg = code === 1
                ? 'Location permission denied.'
                : code === 2
                  ? 'Location unavailable.'
                  : code === 3
                    ? 'Location request timed out.'
                    : "Couldn't get your location.";
              onError?.(msg);
            },
            { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 },
          );
        } catch {
          if (thisReq !== reqId) return;
          setMode('off');
          onError?.("Couldn't get your location.");
        }
      });

      container.appendChild(button);
      return container;
    },
    onRemove() {
      turnOff();
      container?.remove();
    },
  };
}

export function createMap(container, initialBasemapId = 'map') {
  const initial = BASEMAPS.find((b) => b.id === initialBasemapId) ?? BASEMAPS[0];
  const map = new Map({
    container,
    style: initial.style,
    center: [0, 20],
    zoom: 1,
    maxPitch: 85,
    hash: true,
    attributionControl: false,
  });

  // Always use the compact (i) dot on both desktop and mobile, starting
  // collapsed until the user taps it (instead of MapLibre's default
  // expanded-on-desktop / open-until-drag-on-mobile behaviour).
  const attrib = new AttributionControl({ compact: true });
  map.addControl(attrib, 'bottom-right');
  const collapseInitialAttrib = () => {
    const el = attrib._container;
    if (!el || !el.classList.contains('maplibregl-compact')) return;
    el.classList.remove('maplibregl-compact-show');
    el.removeAttribute('open');
    map.off('styledata', collapseInitialAttrib);
    map.off('sourcedata', collapseInitialAttrib);
  };
  map.on('styledata', collapseInitialAttrib);
  map.on('sourcedata', collapseInitialAttrib);
  collapseInitialAttrib();

  // If the style fails to load (key restricted on this origin), fall back to OSM.
  map.once('error', (e) => {
    if (map.isStyleLoaded() || e.sourceId === TERRAIN_SOURCE_ID) return;
    console.warn('Basemap style failed, falling back to OSM:', e.error?.message);
    map.setStyle(OSM_STYLE);
  });

  map.addControl(new NavigationControl({ visualizePitch: true }), 'top-right');

  // WebGL shader transition for place/location jumps (`map.vfxJumpTo()`).
  // Respects `prefers-reduced-motion: reduce` automatically.
  try {
    map.addControl(new VfxJumpControl({
      transition: LensDistortion,
      duration: 0.9,
    }));
    // Keep the VFX overlay strictly above the map canvas (0) and below all
    // floating UI controls, search pill, top tray, and mobile bottom sheet.
    const overlay = document.body.lastElementChild;
    if (overlay?.tagName === 'CANVAS') overlay.style.zIndex = '1';
  } catch (err) {
    console.warn('VfxJumpControl disabled:', err?.message ?? err);
  }

  return map;
}

export function addScaleControl(map) {
  map.addControl(new ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-left');
}
