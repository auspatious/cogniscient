/**
 * Computes a WGS-84 bbox [west, south, east, north] inset within the visible
 * portion of the map viewport (accounting for any bottom overlay such as a
 * mobile bottom sheet).
 *
 * Pure geometry helper: takes viewport dimensions and an `unproject` callback
 * `([x, y]) => { lng, lat }` so it can be unit-tested without MapLibre.
 */

const MAX_LAT = 85;

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function computeInsetBbox({
  width,
  height,
  topInset = 0,
  bottomInset = 0,
  fraction = 0.7,
  unproject,
}) {
  const visW = Math.max(1, width);
  const visTop = clamp(topInset, 0, Math.max(0, height - 1));
  const visBottom = Math.max(visTop + 1, height - Math.max(0, bottomInset));
  const visH = visBottom - visTop;

  const f = clamp(fraction, 0.1, 0.98);
  const padX = (visW * (1 - f)) / 2;
  const padY = (visH * (1 - f)) / 2;

  const x0 = padX;
  const x1 = visW - padX;
  const y0 = visTop + padY;
  const y1 = visBottom - padY;

  const nw = unproject([x0, y0]);
  const se = unproject([x1, y1]);

  const west = clamp(Math.min(nw.lng, se.lng), -180, 180);
  const east = clamp(Math.max(nw.lng, se.lng), -180, 180);
  const south = clamp(Math.min(nw.lat, se.lat), -MAX_LAT, MAX_LAT);
  const north = clamp(Math.max(nw.lat, se.lat), -MAX_LAT, MAX_LAT);

  return [west, south, east, north];
}
