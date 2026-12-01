import { Map, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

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

export function setBasemap(map, id) {
  const basemap = BASEMAPS.find((b) => b.id === id) ?? BASEMAPS[0];
  map.setStyle(basemap.style);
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
 * Lightweight, Safari-safe locate control using navigator.geolocation directly
 * (avoids MapLibre GeolocateControl's native-object Event copying / accuracy
 * circle quirks that can trigger "Script error." on mobile Safari).
 */
export function createLocateControl({ getPadding, onLocate, onError } = {}) {
  let container, button;
  let locating = false;

  function setBusy(busy) {
    locating = busy;
    if (!button) return;
    button.classList.toggle('locating', busy);
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  return {
    onAdd(map) {
      container = document.createElement('div');
      container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'locate-ctrl-btn';
      button.title = 'Find my location';
      button.setAttribute('aria-label', 'Find my location');
      button.innerHTML = LOCATE_ICON;

      button.addEventListener('click', () => {
        if (locating) return;
        if (!navigator?.geolocation?.getCurrentPosition) {
          onError?.('Location is not available in this browser.');
          return;
        }
        setBusy(true);
        try {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              setBusy(false);
              const lng = pos?.coords?.longitude;
              const lat = pos?.coords?.latitude;
              if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
                onError?.("Couldn't read your location.");
                return;
              }
              const padding = getPadding?.() ?? 0;
              map.flyTo({
                center: [lng, lat],
                zoom: Math.max(map.getZoom(), 12),
                padding,
              });
              onLocate?.({ lng, lat });
            },
            (err) => {
              setBusy(false);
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
          setBusy(false);
          onError?.("Couldn't get your location.");
        }
      });

      container.appendChild(button);
      return container;
    },
    onRemove() {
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
    hash: true,
  });

  // If the style fails to load (key restricted on this origin), fall back to OSM.
  map.once('error', (e) => {
    if (map.isStyleLoaded()) return;
    console.warn('Basemap style failed, falling back to OSM:', e.error?.message);
    map.setStyle(OSM_STYLE);
  });

  map.addControl(new NavigationControl({ visualizePitch: false }), 'top-right');
  map.addControl(new ScaleControl({ maxWidth: 120, unit: 'metric' }));

  return map;
}
