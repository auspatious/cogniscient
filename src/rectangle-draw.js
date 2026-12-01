/**
 * Minimal click-drag and touch-drag rectangle drawer for MapLibre.
 * Emits an EPSG:4326 bbox [west, south, east, north] via onBbox callback.
 *
 * Usage:
 *   const draw = createRectangleDraw(map, ({ bbox }) => { ... }, { onStateChange });
 *   draw.start();   // enable drawing (mouse or single-finger touch)
 *   draw.cancel();  // abort active draw without clearing an existing box
 *   draw.clear();   // remove existing box
 */

const EMPTY = { type: 'FeatureCollection', features: [] };

export function createRectangleDraw(map, onBbox, { onStateChange } = {}) {
  const canvas = map.getCanvasContainer();
  let startLngLat = null;
  let lastLngLat = null;
  let activeTouchId = null;
  let active = false;
  let committedBbox = null;

  function ensureSources() {
    if (map.getSource('draw-box')) return;
    map.addSource('draw-box', { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'draw-box-fill',
      type: 'fill',
      source: 'draw-box',
      paint: { 'fill-color': '#f2f2f2', 'fill-opacity': 0.15 },
    });
    map.addLayer({
      id: 'draw-box-outline',
      type: 'line',
      source: 'draw-box',
      paint: {
        'line-color': '#f2f2f2',
        'line-width': 3,
        'line-dasharray': [2, 1],
      },
    });
  }

  function renderRectangle(a, b) {
    const west = Math.min(a.lng, b.lng);
    const east = Math.max(a.lng, b.lng);
    const south = Math.min(a.lat, b.lat);
    const north = Math.max(a.lat, b.lat);
    const poly = {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [west, south],
            [east, south],
            [east, north],
            [west, north],
            [west, south],
          ],
        ],
      },
    };
    ensureSources();
    map.getSource('draw-box').setData({ type: 'FeatureCollection', features: [poly] });
    return { west, south, east, north };
  }

  function exitDrawMode() {
    startLngLat = null;
    lastLngLat = null;
    activeTouchId = null;
    if (!active) return;
    active = false;
    map.dragPan.enable();
    map.boxZoom.enable();
    map.touchZoomRotate?.enable();
    canvas.style.cursor = '';
    canvas.style.touchAction = '';
    onStateChange?.(false);
  }

  function finishDraw(endLngLat) {
    const r = renderRectangle(startLngLat, endLngLat);
    exitDrawMode();
    // A stray click/tap without a drag makes a zero-size box — treat as cancel.
    if (r.west === r.east || r.south === r.north) {
      committedBbox = null;
      map.getSource('draw-box').setData(EMPTY);
      onBbox?.({ bbox: null });
      return;
    }
    const bbox = [r.west, r.south, r.east, r.north];
    committedBbox = bbox;
    onBbox?.({ bbox });
  }

  function cancelDraw() {
    if (!active) return;
    exitDrawMode();
    ensureSources();
    if (committedBbox) {
      const [west, south, east, north] = committedBbox;
      renderRectangle({ lng: west, lat: south }, { lng: east, lat: north });
    } else {
      map.getSource('draw-box').setData(EMPTY);
    }
  }

  function touchToLngLat(touch) {
    const rect = map.getContainer().getBoundingClientRect();
    return map.unproject([touch.clientX - rect.left, touch.clientY - rect.top]);
  }

  function findTouch(list, id) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].identifier === id) return list[i];
    }
    return null;
  }

  function onMouseDown(e) {
    if (!active) return;
    startLngLat = e.lngLat;
    lastLngLat = e.lngLat;
    // Draw a zero-size box immediately so the user sees a marker at the click.
    renderRectangle(e.lngLat, e.lngLat);
  }
  function onMouseMove(e) {
    if (!startLngLat || !active) return;
    lastLngLat = e.lngLat;
    renderRectangle(startLngLat, e.lngLat);
  }
  function onMouseUp(e) {
    if (!startLngLat || !active) return;
    finishDraw(e.lngLat);
  }

  // Native non-passive touch listeners on the canvas container so single-finger
  // drag can call preventDefault() cleanly without scrolling or fighting MapLibre.
  function onTouchStart(e) {
    if (!active) return;
    if (e.touches.length !== 1) {
      // Multi-touch (pinch/two-finger gesture) aborts an accidental touch drag.
      startLngLat = null;
      lastLngLat = null;
      activeTouchId = null;
      return;
    }
    e.preventDefault();
    const t = e.changedTouches[0];
    activeTouchId = t.identifier;
    startLngLat = touchToLngLat(t);
    lastLngLat = startLngLat;
    renderRectangle(startLngLat, startLngLat);
  }

  function onTouchMove(e) {
    if (!active || !startLngLat || activeTouchId === null) return;
    if (e.touches.length !== 1) return;
    const t = findTouch(e.touches, activeTouchId);
    if (!t) return;
    e.preventDefault();
    lastLngLat = touchToLngLat(t);
    renderRectangle(startLngLat, lastLngLat);
  }

  function onTouchEnd(e) {
    if (!active || !startLngLat || activeTouchId === null) return;
    const t = findTouch(e.changedTouches, activeTouchId);
    if (!t) return;
    e.preventDefault();
    finishDraw(touchToLngLat(t));
  }

  function onTouchCancel() {
    if (!active) return;
    cancelDraw();
  }

  function onKeyDown(e) {
    if (active && e.key === 'Escape') cancelDraw();
  }

  // Wire persistent handlers; they gate on `active` internally.
  map.on('mousedown', onMouseDown);
  map.on('mousemove', onMouseMove);
  map.on('mouseup', onMouseUp);
  canvas.addEventListener('touchstart', onTouchStart, { passive: false });
  canvas.addEventListener('touchmove', onTouchMove, { passive: false });
  canvas.addEventListener('touchend', onTouchEnd, { passive: false });
  canvas.addEventListener('touchcancel', onTouchCancel);
  window.addEventListener('keydown', onKeyDown);

  return {
    start() {
      ensureSources();
      active = true;
      canvas.style.cursor = 'crosshair';
      canvas.style.touchAction = 'none';
      // Disable panning, box-zoom, and touch-zoom/rotate BEFORE input starts,
      // so they don't compete with our drag.
      map.dragPan.disable();
      map.boxZoom.disable();
      map.touchZoomRotate?.disable();
      onStateChange?.(true);
    },
    cancel() {
      cancelDraw();
    },
    isActive() {
      return active;
    },
    clear() {
      if (active) exitDrawMode();
      committedBbox = null;
      ensureSources();
      map.getSource('draw-box').setData(EMPTY);
      onBbox?.({ bbox: null });
    },
    /** Draws a box from a [west, south, east, north] bbox (e.g. restored
     * from a shared URL or "Use view") without going through a drag. Doesn't
     * fire onBbox — the caller already knows the bbox and drives state itself. */
    setBbox(bbox) {
      committedBbox = bbox;
      const [west, south, east, north] = bbox;
      renderRectangle({ lng: west, lat: south }, { lng: east, lat: north });
    },
  };
}
