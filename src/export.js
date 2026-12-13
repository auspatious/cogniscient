import { fromUrl, Pool } from 'geotiff';
import { bboxPolygon } from '@turf/bbox-polygon';
import { booleanIntersects } from '@turf/boolean-intersects';
import { colormapLUT } from './colormap.js';
import { writeCOG } from './cog-writer.js';
import { parseUtmEpsg, utmProj, utmRowConstants, projectPoint, unprojectPoint } from './utm.js';

// Priority when merging overlapping Sentinel-2 scenes into one SCL grid
// (kept inline so `cloud-fields.js` stays lazy-loaded when 3D clouds are off).
function sclPriority(code) {
  if (code === 9) return 4;  // high-prob cloud
  if (code === 8) return 3;  // medium-prob cloud
  if (code === 10) return 2; // thin cirrus
  return code > 0 ? 1 : 0;
}

export { utmProj, projectPoint, unprojectPoint };

const DEG2RAD = Math.PI / 180;

// Lazy-init the decoder worker pool so importing this module (e.g. page load,
// tests, CLI --list-days) doesn't eagerly spawn background workers.
let pool = null;
function getPool() {
  return (pool ??= new Pool());
}

// Handle cache. Same COG re-opened many times → open it once. `blockSize`
// activates geotiff.js's BlockedSource, which caches the COG header + overview
// IFDs in a single 64 KB range read, coalesces adjacent tile reads into
// contiguous range requests, and caches blocks across resizes/band switches.
const MAX_CACHED_ASSETS = 32;
const imageCache = new Map();
function openAsset(href) {
  if (imageCache.has(href)) {
    const entry = imageCache.get(href);
    imageCache.delete(href); // re-insert to mark as most recently used
    imageCache.set(href, entry);
    return entry;
  }
  const entry = fromUrl(href, { blockSize: 65536, cacheSize: 128 }).catch((err) => {
    if (imageCache.get(href) === entry) imageCache.delete(href);
    throw err;
  });
  imageCache.set(href, entry);
  if (imageCache.size > MAX_CACHED_ASSETS) {
    imageCache.delete(imageCache.keys().next().value);
  }
  return entry;
}

// Cached overview pyramid metadata per open GeoTIFF handle.
const overviewCache = new WeakMap();
function getOverviews(tiff) {
  let cached = overviewCache.get(tiff);
  if (cached) return cached;
  const promise = (async () => {
    const first = await tiff.getImage(0);
    const [rx0, ry0] = first.getResolution();
    const spanX = first.getWidth() * Math.abs(rx0);
    const spanY = first.getHeight() * Math.abs(ry0);
    const count = await tiff.getImageCount();
    const overviews = [{
      image: first,
      width: first.getWidth(),
      height: first.getHeight(),
      resX: Math.abs(rx0),
      resY: Math.abs(ry0),
    }];
    for (let i = 1; i < count; i++) {
      const img = await tiff.getImage(i);
      const sub = img.fileDirectory.getValue('SubfileType');
      const newSub = img.fileDirectory.getValue('NewSubfileType') ?? 0;
      if (sub === 2 || (newSub & 1)) {
        const width = img.getWidth();
        const height = img.getHeight();
        overviews.push({ image: img, width, height, resX: spanX / width, resY: spanY / height });
      }
    }
    overviews.sort((a, b) => a.width - b.width); // coarsest → finest
    return { first, overviews };
  })().catch((err) => {
    overviewCache.delete(tiff);
    throw err;
  });
  overviewCache.set(tiff, promise);
  return promise;
}

/**
 * Picks the coarsest overview whose ground resolution is still at least as
 * fine as `(desiredResX, desiredResY)`, falling back to the finest image.
 * `overviews` must be sorted coarsest → finest.
 */
export function selectOverview(overviews, desiredResX, desiredResY) {
  const tolX = desiredResX * 1.001;
  const tolY = desiredResY * 1.001;
  for (const ov of overviews) {
    if (ov.resX <= tolX && ov.resY <= tolY) return ov;
  }
  return overviews[overviews.length - 1];
}

/* ── Coordinate transforms ────────────────────────────────────────────── */

export function reprojectBbox(bbox4326, epsg) {
  const [w, s, e, n] = bbox4326;
  const c = [
    projectPoint(w, s, epsg),
    projectPoint(e, s, epsg),
    projectPoint(e, n, epsg),
    projectPoint(w, n, epsg),
  ];
  return [
    Math.min(c[0][0], c[1][0], c[2][0], c[3][0]),
    Math.min(c[0][1], c[1][1], c[2][1], c[3][1]),
    Math.max(c[0][0], c[1][0], c[2][0], c[3][0]),
    Math.max(c[0][1], c[1][1], c[2][1], c[3][1]),
  ];
}

/* ── Windowed COG read (with real overview selection) ─────────────────── */

/**
 * Reads the part of a COG that overlaps the drawn box from the coarsest
 * internal overview that still meets the target output resolution. Returns a
 * dense pixel grid plus its exact origin/resolution for per-pixel warping in
 * `warpItemInto()`, or `null` when the item doesn't intersect the drawn box.
 */
async function readSourceGrid(href, bbox4326, outWidth, outHeight, itemEpsg, signal, usePool = true, resampleMethod = 'bilinear') {
  const tiff = await openAsset(href);
  const { first, overviews } = await getOverviews(tiff);
  const epsg = first.getGeoKeys()?.ProjectedCSTypeGeoKey ?? itemEpsg;
  const dbn = reprojectBbox(bbox4326, epsg);
  const [ox, oy] = first.getOrigin();
  const [rx0, ry0] = first.getResolution(); // ry0 negative on north-up rasters
  const W0 = first.getWidth();
  const H0 = first.getHeight();

  // Intersection of drawn box and image bbox in native CRS.
  const iX0 = Math.max(dbn[0], ox);
  const iX1 = Math.min(dbn[2], ox + W0 * rx0);
  const iY0 = Math.max(dbn[1], oy + H0 * ry0);
  const iY1 = Math.min(dbn[3], oy);
  if (iX1 <= iX0 || iY1 <= iY0) return null;

  const boxW = dbn[2] - dbn[0];
  const boxH = dbn[3] - dbn[1];
  const ov = selectOverview(overviews, boxW / outWidth, boxH / outHeight);
  const ovRx = (W0 * rx0) / ov.width;
  const ovRy = (H0 * ry0) / ov.height;

  // Pad by 1 pixel on each side so bilinear sampling right at the box edge
  // stays inside the read window even on coarser overview levels.
  const px0 = Math.max(0, Math.floor((iX0 - ox) / ovRx) - 1);
  const px1 = Math.min(ov.width, Math.ceil((iX1 - ox) / ovRx) + 1);
  const py0 = Math.max(0, Math.floor((oy - iY1) / -ovRy) - 1);
  const py1 = Math.min(ov.height, Math.ceil((oy - iY0) / -ovRy) + 1);
  const winW = px1 - px0;
  const winH = py1 - py0;
  if (winW <= 0 || winH <= 0) return null;

  // Avoid double-resampling: read native overview pixels directly whenever the
  // overview window is within 2x of the target density, and let warpItemInto()
  // do the single bilinear sample. Only ask geotiff.js to downsample when even
  // the coarsest overview is much denser than the requested output.
  const targetW = Math.max(1, Math.round(((iX1 - iX0) / boxW) * outWidth));
  const targetH = Math.max(1, Math.round(((iY1 - iY0) / boxH) * outHeight));
  const downsample = winW > targetW * 2 || winH > targetH * 2;
  const readW = downsample ? Math.min(winW, targetW) : winW;
  const readH = downsample ? Math.min(winH, targetH) : winH;

  const data = await ov.image.readRasters({
    window: [px0, py0, px1, py1],
    samples: [0],
    pool: usePool ? getPool() : null,
    fillValue: 0,
    signal,
    ...(downsample ? { width: readW, height: readH, resampleMethod } : {}),
  });

  return {
    pixels: data[0],
    width: readW,
    height: readH,
    originX: ox + px0 * ovRx,
    originY: oy + py0 * ovRy,
    resX: (winW * ovRx) / readW,
    resY: (winH * ovRy) / readH,
    epsg,
  };
}

/* ── Per-pixel warp: reprojected sampling into the output mosaic ──────── */

/** Bilinearly samples a source grid at fractional pixel coords; `null` outside its bounds. */
export function bilinearSample(grid, fx, fy) {
  const { pixels, width, height } = grid;
  if (fx < 0 || fy < 0 || fx > width - 1 || fy > height - 1) return null;
  const x0 = Math.min(Math.max(width - 2, 0), fx | 0);
  const y0 = Math.min(Math.max(height - 2, 0), fy | 0);
  const x1 = x0 + 1 < width ? x0 + 1 : x0;
  const y1 = y0 + 1 < height ? y0 + 1 : y0;
  const tx = fx - x0;
  const ty = fy - y0;
  const itx = 1 - tx;
  const ity = 1 - ty;
  const row0 = y0 * width;
  const row1 = y1 * width;
  return (
    pixels[row0 + x0] * itx * ity +
    pixels[row0 + x1] * tx * ity +
    pixels[row1 + x0] * itx * ty +
    pixels[row1 + x1] * tx * ty
  );
}

/**
 * The destination pixel range (in the output canvas) a source grid could
 * possibly cover, by un-projecting its own corners back to WGS-84.
 */
function destRangeFor(grid, bbox4326, outWidth, outHeight) {
  const { originX, originY, resX, resY, width, height, epsg } = grid;
  const corners = [
    unprojectPoint(originX, originY, epsg),
    unprojectPoint(originX + width * resX, originY, epsg),
    unprojectPoint(originX, originY + height * resY, epsg),
    unprojectPoint(originX + width * resX, originY + height * resY, epsg),
  ];
  const minLon = Math.min(corners[0][0], corners[1][0], corners[2][0], corners[3][0]);
  const maxLon = Math.max(corners[0][0], corners[1][0], corners[2][0], corners[3][0]);
  const minLat = Math.min(corners[0][1], corners[1][1], corners[2][1], corners[3][1]);
  const maxLat = Math.max(corners[0][1], corners[1][1], corners[2][1], corners[3][1]);
  const [w4326, s4326, e4326, n4326] = bbox4326;
  const boxWdeg = e4326 - w4326;
  const boxHdeg = n4326 - s4326;
  return {
    i0: Math.max(0, Math.floor(((minLon - w4326) / boxWdeg) * outWidth) - 1),
    i1: Math.min(outWidth, Math.ceil(((maxLon - w4326) / boxWdeg) * outWidth) + 1),
    j0: Math.max(0, Math.floor(((n4326 - maxLat) / boxHdeg) * outHeight) - 1),
    j1: Math.min(outHeight, Math.ceil(((n4326 - minLat) / boxHdeg) * outHeight) + 1),
  };
}

function sameGeometry(a, b) {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.originX === b.originX &&
    a.originY === b.originY &&
    a.resX === b.resX &&
    a.resY === b.resY
  );
}

/**
 * Warps one item's already-read grid(s) into the shared output mosaic using
 * true per-pixel UTM reprojection (row-hoisted so latitude trig runs once per
 * scanline). Where items overlap, the brighter pixel wins to heal bilinear
 * nodata darkening along scene edges.
 *
 * Accepts either a mode string (`'rgb'`, `'single'`, `'index'`) for the
 * allocation-free fast path or a custom `toPixel(rawSamples)` callback.
 */
export function warpItemInto(arrays, grids, bbox4326, modeOrToPixel) {
  const { width: outWidth, height: outHeight, r, g, b, mask } = arrays;
  const g0 = grids[0];
  const { i0, i1, j0, j1 } = destRangeFor(g0, bbox4326, outWidth, outHeight);
  if (i0 >= i1 || j0 >= j1) return;

  const [w4326, s4326, e4326, n4326] = bbox4326;
  const stepLon = (e4326 - w4326) / outWidth;
  const stepLat = (n4326 - s4326) / outHeight;
  const lonStart = w4326 + (i0 + 0.5) * stepLon;
  const { lon0, n0 } = parseUtmEpsg(g0.epsg);

  // Fast specialized paths for the three built-in modes (zero per-pixel
  // allocations, shared bilinear weights when band grids share geometry).
  if (typeof modeOrToPixel === 'string') {
    const mode = modeOrToPixel;
    const w0 = g0.width;
    const h0 = g0.height;
    const maxFx0 = w0 - 1;
    const maxFy0 = h0 - 1;
    const clampX0 = w0 > 1 ? w0 - 2 : 0;
    const clampY0 = h0 > 1 ? h0 - 2 : 0;
    const ox0 = g0.originX;
    const oy0 = g0.originY;
    const invRx0 = 1 / g0.resX;
    const invRy0 = 1 / g0.resY;
    const p0 = g0.pixels;

    const allSame = grids.every((gr) => sameGeometry(gr, g0));
    const sharedMono = r === g && r === b;
    const p1 = grids[1]?.pixels;
    const p2 = grids[2]?.pixels;
    const g1 = grids[1];
    const g2 = grids[2];
    const ox1 = g1?.originX ?? 0;
    const oy1 = g1?.originY ?? 0;
    const invRx1 = g1 ? 1 / g1.resX : 0;
    const invRy1 = g1 ? 1 / g1.resY : 0;
    const ox2 = g2?.originX ?? 0;
    const oy2 = g2?.originY ?? 0;
    const invRx2 = g2 ? 1 / g2.resX : 0;
    const invRy2 = g2 ? 1 / g2.resY : 0;

    if (mode === 'single') {
      for (let j = j0; j < j1; j++) {
        const lat = n4326 - (j + 0.5) * stepLat;
        const { cosLat, k0N, k0Nt, yBase, cx3, cx5, cy4, cy6 } = utmRowConstants(lat, n0);
        const aStep = stepLon * DEG2RAD * cosLat;
        let a = (lonStart - lon0) * DEG2RAD * cosLat;
        const outRowBase = j * outWidth;

        for (let i = i0; i < i1; i++, a += aStep) {
          const a2 = a * a;
          const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
          const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));

          const fx = (x - ox0) * invRx0;
          const fy = (y - oy0) * invRy0;
          if (fx < 0 || fy < 0 || fx > maxFx0 || fy > maxFy0) continue;

          const ix0 = fx < clampX0 ? (fx | 0) : clampX0;
          const iy0 = fy < clampY0 ? (fy | 0) : clampY0;
          const ix1 = ix0 + 1 < w0 ? ix0 + 1 : ix0;
          const iy1 = iy0 + 1 < h0 ? iy0 + 1 : iy0;
          const tx = fx - ix0;
          const ty = fy - iy0;
          const itx = 1 - tx;
          const ity = 1 - ty;
          const row0 = iy0 * w0;
          const row1 = iy1 * w0;
          const v0 =
            p0[row0 + ix0] * itx * ity +
            p0[row0 + ix1] * tx * ity +
            p0[row1 + ix0] * itx * ty +
            p0[row1 + ix1] * tx * ty;
          if (v0 === 0) continue;
          const outIdx = outRowBase + i;
          if (mask[outIdx] && r[outIdx] >= v0) continue;
          r[outIdx] = v0;
          if (!sharedMono) { g[outIdx] = v0; b[outIdx] = v0; }
          mask[outIdx] = 1;
        }
      }
      return;
    }

    if (mode === 'index') {
      for (let j = j0; j < j1; j++) {
        const lat = n4326 - (j + 0.5) * stepLat;
        const { cosLat, k0N, k0Nt, yBase, cx3, cx5, cy4, cy6 } = utmRowConstants(lat, n0);
        const aStep = stepLon * DEG2RAD * cosLat;
        let a = (lonStart - lon0) * DEG2RAD * cosLat;
        const outRowBase = j * outWidth;

        for (let i = i0; i < i1; i++, a += aStep) {
          const a2 = a * a;
          const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
          const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));

          const fx = (x - ox0) * invRx0;
          const fy = (y - oy0) * invRy0;
          if (fx < 0 || fy < 0 || fx > maxFx0 || fy > maxFy0) continue;

          const ix0 = fx < clampX0 ? (fx | 0) : clampX0;
          const iy0 = fy < clampY0 ? (fy | 0) : clampY0;
          const ix1 = ix0 + 1 < w0 ? ix0 + 1 : ix0;
          const iy1 = iy0 + 1 < h0 ? iy0 + 1 : iy0;
          const tx = fx - ix0;
          const ty = fy - iy0;
          const w00 = (1 - tx) * (1 - ty);
          const w10 = tx * (1 - ty);
          const w01 = (1 - tx) * ty;
          const w11 = tx * ty;
          const i00 = iy0 * w0 + ix0;
          const i10 = iy0 * w0 + ix1;
          const i01 = iy1 * w0 + ix0;
          const i11 = iy1 * w0 + ix1;

          const v0 = p0[i00] * w00 + p0[i10] * w10 + p0[i01] * w01 + p0[i11] * w11;
          if (v0 === 0) continue;
          const v1 = allSame
            ? p1[i00] * w00 + p1[i10] * w10 + p1[i01] * w01 + p1[i11] * w11
            : bilinearSample(g1, (x - ox1) * invRx1, (y - oy1) * invRy1);
          if (v1 === null || v1 === 0) continue;
          const denom = v0 + v1;
          const v = denom === 0 ? 0 : (v0 - v1) / denom;
          const outIdx = outRowBase + i;
          if (mask[outIdx] && r[outIdx] >= v) continue;
          r[outIdx] = v;
          if (!sharedMono) { g[outIdx] = v; b[outIdx] = v; }
          mask[outIdx] = 1;
        }
      }
      return;
    }

    // 'rgb'
    for (let j = j0; j < j1; j++) {
      const lat = n4326 - (j + 0.5) * stepLat;
      const { cosLat, k0N, k0Nt, yBase, cx3, cx5, cy4, cy6 } = utmRowConstants(lat, n0);
      const aStep = stepLon * DEG2RAD * cosLat;
      let a = (lonStart - lon0) * DEG2RAD * cosLat;
      const outRowBase = j * outWidth;

      if (allSame) {
        for (let i = i0; i < i1; i++, a += aStep) {
          const a2 = a * a;
          const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
          const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));

          const fx = (x - ox0) * invRx0;
          const fy = (y - oy0) * invRy0;
          if (fx < 0 || fy < 0 || fx > maxFx0 || fy > maxFy0) continue;

          const ix0 = fx < clampX0 ? (fx | 0) : clampX0;
          const iy0 = fy < clampY0 ? (fy | 0) : clampY0;
          const ix1 = ix0 + 1 < w0 ? ix0 + 1 : ix0;
          const iy1 = iy0 + 1 < h0 ? iy0 + 1 : iy0;
          const tx = fx - ix0;
          const ty = fy - iy0;
          const w00 = (1 - tx) * (1 - ty);
          const w10 = tx * (1 - ty);
          const w01 = (1 - tx) * ty;
          const w11 = tx * ty;
          const i00 = iy0 * w0 + ix0;
          const i10 = iy0 * w0 + ix1;
          const i01 = iy1 * w0 + ix0;
          const i11 = iy1 * w0 + ix1;

          const v0 = p0[i00] * w00 + p0[i10] * w10 + p0[i01] * w01 + p0[i11] * w11;
          const v1 = p1[i00] * w00 + p1[i10] * w10 + p1[i01] * w01 + p1[i11] * w11;
          const v2 = p2[i00] * w00 + p2[i10] * w10 + p2[i01] * w01 + p2[i11] * w11;
          if (v0 === 0 && v1 === 0 && v2 === 0) continue;
          const outIdx = outRowBase + i;
          if (mask[outIdx] && r[outIdx] + g[outIdx] + b[outIdx] >= v0 + v1 + v2) continue;
          r[outIdx] = v0; g[outIdx] = v1; b[outIdx] = v2; mask[outIdx] = 1;
        }
      } else {
        for (let i = i0; i < i1; i++, a += aStep) {
          const a2 = a * a;
          const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
          const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));

          const fx = (x - ox0) * invRx0;
          const fy = (y - oy0) * invRy0;
          if (fx < 0 || fy < 0 || fx > maxFx0 || fy > maxFy0) continue;

          const ix0 = fx < clampX0 ? (fx | 0) : clampX0;
          const iy0 = fy < clampY0 ? (fy | 0) : clampY0;
          const ix1 = ix0 + 1 < w0 ? ix0 + 1 : ix0;
          const iy1 = iy0 + 1 < h0 ? iy0 + 1 : iy0;
          const tx = fx - ix0;
          const ty = fy - iy0;
          const w00 = (1 - tx) * (1 - ty);
          const w10 = tx * (1 - ty);
          const w01 = (1 - tx) * ty;
          const w11 = tx * ty;
          const i00 = iy0 * w0 + ix0;
          const i10 = iy0 * w0 + ix1;
          const i01 = iy1 * w0 + ix0;
          const i11 = iy1 * w0 + ix1;

          const v0 = p0[i00] * w00 + p0[i10] * w10 + p0[i01] * w01 + p0[i11] * w11;
          const v1 = bilinearSample(g1, (x - ox1) * invRx1, (y - oy1) * invRy1);
          if (v1 === null) continue;
          const v2 = bilinearSample(g2, (x - ox2) * invRx2, (y - oy2) * invRy2);
          if (v2 === null) continue;
          if (v0 === 0 && v1 === 0 && v2 === 0) continue;
          const outIdx = outRowBase + i;
          if (mask[outIdx] && r[outIdx] + g[outIdx] + b[outIdx] >= v0 + v1 + v2) continue;
          r[outIdx] = v0; g[outIdx] = v1; b[outIdx] = v2; mask[outIdx] = 1;
        }
      }
    }
    return;
  }

  // Generic callback path (used by tests / custom callers).
  const toPixel = modeOrToPixel;
  const numGrids = grids.length;
  const raw = new Array(numGrids);
  for (let j = j0; j < j1; j++) {
    const lat = n4326 - (j + 0.5) * stepLat;
    const { cosLat, k0N, k0Nt, yBase, cx3, cx5, cy4, cy6 } = utmRowConstants(lat, n0);
    const aStep = stepLon * DEG2RAD * cosLat;
    let a = (lonStart - lon0) * DEG2RAD * cosLat;
    const outRowBase = j * outWidth;

    for (let i = i0; i < i1; i++, a += aStep) {
      const a2 = a * a;
      const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
      const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));
      let miss = false;
      for (let k = 0; k < numGrids; k++) {
        const gr = grids[k];
        const v = bilinearSample(gr, (x - gr.originX) / gr.resX, (y - gr.originY) / gr.resY);
        if (v === null) { miss = true; break; }
        raw[k] = v;
      }
      if (miss) continue;
      const px = toPixel(raw);
      if (!px || !px.valid) continue;
      const outIdx = outRowBase + i;
      if (mask[outIdx] && r[outIdx] + g[outIdx] + b[outIdx] >= px.r + px.g + px.b) continue;
      r[outIdx] = px.r; g[outIdx] = px.g; b[outIdx] = px.b; mask[outIdx] = 1;
    }
  }
}

/**
 * Nearest-neighbour per-pixel UTM warp for categorical Sentinel-2 SCL grids.
 * Never interpolates class IDs; on scene overlaps keeps the higher-priority
 * cloud class (`9` > `8` > `10` > other valid > `0`).
 */
export function warpSclInto(sclOut, outWidth, outHeight, grid, bbox4326) {
  const { i0, i1, j0, j1 } = destRangeFor(grid, bbox4326, outWidth, outHeight);
  if (i0 >= i1 || j0 >= j1) return;

  const [w4326, s4326, e4326, n4326] = bbox4326;
  const stepLon = (e4326 - w4326) / outWidth;
  const stepLat = (n4326 - s4326) / outHeight;
  const lonStart = w4326 + (i0 + 0.5) * stepLon;
  const { lon0, n0 } = parseUtmEpsg(grid.epsg);

  const gw = grid.width;
  const gh = grid.height;
  const ox = grid.originX;
  const oy = grid.originY;
  const invRx = 1 / grid.resX;
  const invRy = 1 / grid.resY;
  const pixels = grid.pixels;

  for (let j = j0; j < j1; j++) {
    const lat = n4326 - (j + 0.5) * stepLat;
    const { cosLat, k0N, k0Nt, yBase, cx3, cx5, cy4, cy6 } = utmRowConstants(lat, n0);
    const aStep = stepLon * DEG2RAD * cosLat;
    let a = (lonStart - lon0) * DEG2RAD * cosLat;
    const outRowBase = j * outWidth;

    for (let i = i0; i < i1; i++, a += aStep) {
      const a2 = a * a;
      const x = 500000 + k0N * a * (1 + a2 * (cx3 + a2 * cx5));
      const y = yBase + k0Nt * a2 * (0.5 + a2 * (cy4 + a2 * cy6));

      const gx = Math.round((x - ox) * invRx);
      const gy = Math.round((y - oy) * invRy);
      if (gx < 0 || gy < 0 || gx >= gw || gy >= gh) continue;

      const code = pixels[gy * gw + gx];
      if (!code) continue;
      const outIdx = outRowBase + i;
      if (sclPriority(code) >= sclPriority(sclOut[outIdx])) {
        sclOut[outIdx] = code;
      }
    }
  }
}

/* ── Per-item read + warp, by visualisation mode ──────────────────────── */

/**
 * Array-wise `(a - b) / (a + b)` where both raw inputs must be non-zero
 * (since a computed index can legitimately be exactly 0).
 */
export function normalizedDifference(pixelsA, pixelsB) {
  const n = pixelsA.length;
  const value = new Float32Array(n);
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const va = pixelsA[i];
    const vb = pixelsB[i];
    if (va === 0 || vb === 0) continue;
    const denom = va + vb;
    value[i] = denom === 0 ? 0 : (va - vb) / denom;
    valid[i] = 1;
  }
  return { value, valid };
}

function bandKeysFor(mode, bands) {
  if (mode === 'single') return [bands.band];
  if (mode === 'index') return [bands.a, bands.b];
  return [bands.r, bands.g, bands.b];
}

async function warpItem(arrays, item, mode, bands, drawnBbox, epsg, signal, usePool) {
  const keys = bandKeysFor(mode, bands);
  const bandPromise = Promise.all(
    keys.map((k) => readSourceGrid(item.assets[k].href, drawnBbox, arrays.width, arrays.height, epsg, signal, usePool)),
  );
  const sclHref = arrays.scl ? item.assets?.scl?.href : null;
  const sclPromise = sclHref
    ? readSourceGrid(sclHref, drawnBbox, arrays.width, arrays.height, epsg, signal, usePool, 'nearest').catch(() => null)
    : Promise.resolve(null);

  const [grids, sclGrid] = await Promise.all([bandPromise, sclPromise]);
  if (grids.some((gr) => !gr)) return;
  warpItemInto(arrays, grids, drawnBbox, mode);
  if (arrays.scl && sclGrid) {
    warpSclInto(arrays.scl, arrays.width, arrays.height, sclGrid, drawnBbox);
  }
}

/* ── Streaming composite ──────────────────────────────────────────────── */

/**
 * Warp all contributing items in parallel; call onPartial after each item's
 * bands all arrive and are merged into the mosaic. Returns the same arrays
 * that were streamed — callers can use them for both preview and download.
 */
export async function streamComposite({ items, drawnBbox, mode = 'rgb', bands = { r: 'red', g: 'green', b: 'blue' }, width, height, onPartial, onLog, signal, usePool = true, includeScl = false }) {
  const n = width * height;
  const r = new Float32Array(n);
  // Single-band and index modes only produce one value per pixel, so aliasing
  // g and b to r cuts mosaic buffer RAM by ~60% while keeping the same shape.
  const isMono = mode !== 'rgb';
  const arrays = {
    r,
    g: isMono ? r : new Float32Array(n),
    b: isMono ? r : new Float32Array(n),
    mask: new Uint8Array(n),
    ...(includeScl ? { scl: new Uint8Array(n) } : {}),
    width,
    height,
  };

  const drawnPoly = bboxPolygon(drawnBbox);
  const contributing = items.filter((it) => booleanIntersects(drawnPoly, it));
  let completed = 0;

  await Promise.all(
    contributing.map(async (item) => {
      const epsg = item.properties?.['proj:epsg'] ?? item.properties?.['proj:code'];
      try {
        await warpItem(arrays, item, mode, bands, drawnBbox, epsg, signal, usePool);
        onPartial?.(arrays, ++completed, contributing.length);
      } catch (err) {
        if (err.name !== 'AbortError') {
          onLog?.(`Skipped ${item.id}: ${err.message}${err.cause ? ` (${err.cause.code ?? err.cause.message})` : ''}`);
        }
      }
    }),
  );

  return arrays;
}

/**
 * Lazily fetches and nearest-neighbour-warps only the 20 m `scl` asset for
 * `items` into a fresh `Uint8Array(width * height)`. Used when the user turns
 * on 3D sky clouds after a preview is already loaded so normal previews pay
 * zero SCL bandwidth cost.
 */
export async function fetchSclGrid({ items, drawnBbox, width, height, signal, usePool = true }) {
  const scl = new Uint8Array(width * height);
  const drawnPoly = bboxPolygon(drawnBbox);
  const contributing = items.filter((it) => booleanIntersects(drawnPoly, it));

  await Promise.all(
    contributing.map(async (item) => {
      const href = item.assets?.scl?.href;
      if (!href) return;
      const epsg = item.properties?.['proj:epsg'] ?? item.properties?.['proj:code'];
      try {
        const grid = await readSourceGrid(href, drawnBbox, width, height, epsg, signal, usePool, 'nearest');
        if (grid) warpSclInto(scl, width, height, grid, drawnBbox);
      } catch {
        // Ignore missing/aborted SCL assets so partial scenes still work.
      }
    }),
  );

  return scl;
}

/* ── Stretch, gamma → ImageData ───────────────────────────────────────── */

function makeImageData(data, width, height) {
  return typeof ImageData !== 'undefined' ? new ImageData(data, width, height) : { data, width, height };
}

const GAMMA_LUT_MAX = 4095;
function buildGammaLut(gamma, reverse = false) {
  const lut = new Uint8Array(GAMMA_LUT_MAX + 1);
  for (let i = 0; i <= GAMMA_LUT_MAX; i++) {
    let g = Math.pow(i / GAMMA_LUT_MAX, gamma);
    if (reverse) g = 1 - g;
    lut[i] = Math.round(g * 255);
  }
  return lut;
}

/**
 * Stretches cached raw mosaic arrays to RGBA ImageData for PNG/JPG export and
 * CLI output. (The live map preview renders the same math directly on the GPU
 * in `preview-layer.js`.)
 */
export function renderRGBA({ r, g, b, mask, width, height }, viz, mode = 'rgb') {
  const { vmin, vmax, gamma, colormap, colormapReversed } = viz;
  const invRng = 1 / ((vmax - vmin) || 1);
  const n = mask.length;
  const rgba = new Uint8ClampedArray(n * 4);
  const hasGamma = gamma !== 1;

  if (mode !== 'rgb') {
    const lut = colormapLUT(colormap);
    const gammaLut = hasGamma ? buildGammaLut(gamma, Boolean(colormapReversed)) : null;
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      let t = (r[i] - vmin) * invRng;
      let v;
      if (gammaLut) {
        v = t <= 0 ? gammaLut[0] : t >= 1 ? gammaLut[GAMMA_LUT_MAX] : gammaLut[(t * GAMMA_LUT_MAX + 0.5) | 0];
      } else {
        t = t <= 0 ? 0 : t >= 1 ? 1 : t;
        if (colormapReversed) t = 1 - t;
        v = Math.round(t * 255);
      }
      const o = i * 4;
      if (lut) {
        const li = v * 3;
        rgba[o] = lut[li];
        rgba[o + 1] = lut[li + 1];
        rgba[o + 2] = lut[li + 2];
      } else {
        rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v;
      }
      rgba[o + 3] = 255;
    }
    return makeImageData(rgba, width, height);
  }

  const gammaLut = hasGamma ? buildGammaLut(gamma) : null;
  if (gammaLut) {
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const o = i * 4;
      const tr = (r[i] - vmin) * invRng;
      const tg = (g[i] - vmin) * invRng;
      const tb = (b[i] - vmin) * invRng;
      rgba[o] = tr <= 0 ? 0 : tr >= 1 ? 255 : gammaLut[(tr * GAMMA_LUT_MAX + 0.5) | 0];
      rgba[o + 1] = tg <= 0 ? 0 : tg >= 1 ? 255 : gammaLut[(tg * GAMMA_LUT_MAX + 0.5) | 0];
      rgba[o + 2] = tb <= 0 ? 0 : tb >= 1 ? 255 : gammaLut[(tb * GAMMA_LUT_MAX + 0.5) | 0];
      rgba[o + 3] = 255;
    }
  } else {
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const o = i * 4;
      let tr = (r[i] - vmin) * invRng;
      let tg = (g[i] - vmin) * invRng;
      let tb = (b[i] - vmin) * invRng;
      rgba[o] = tr <= 0 ? 0 : tr >= 1 ? 255 : Math.round(tr * 255);
      rgba[o + 1] = tg <= 0 ? 0 : tg >= 1 ? 255 : Math.round(tg * 255);
      rgba[o + 2] = tb <= 0 ? 0 : tb >= 1 ? 255 : Math.round(tb * 255);
      rgba[o + 3] = 255;
    }
  }
  return makeImageData(rgba, width, height);
}

/* ── Crop to valid data ───────────────────────────────────────────────── */

/**
 * Bounding box (in pixel coordinates) of the masked-in pixels. Returns `null`
 * when nothing is valid.
 */
export function cropBounds(mask, width, height) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    const base = y * width;
    for (let x = 0; x < width; x++) {
      if (!mask[base + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/**
 * Crop an ImageData to the bounding box of valid (masked-in) pixels, so
 * downloads don't carry empty borders where no scene covered the box.
 */
export function cropToValid(img, mask) {
  const { width, height } = img;
  const bounds = cropBounds(mask, width, height);
  if (!bounds) return img;
  const { x0, y0, x1, y1 } = bounds;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  if (w === width && h === height) return img;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const src = ((y0 + y) * width + x0) * 4;
    out.set(img.data.subarray(src, src + w * 4), y * w * 4);
  }
  return makeImageData(out, w, h);
}

/**
 * The WGS-84 bbox that a pixel-space crop rectangle corresponds to, given the
 * full output canvas's bbox.
 */
export function bboxForCrop(bbox, width, height, bounds) {
  const [w, s, e, n] = bbox;
  const px = (e - w) / width;
  const py = (n - s) / height;
  return [
    w + bounds.x0 * px,
    n - (bounds.y1 + 1) * py,
    w + (bounds.x1 + 1) * px,
    n - bounds.y0 * py,
  ];
}

/* ── Encode ───────────────────────────────────────────────────────────── */

export async function toBlob(img, format = 'png', quality = 0.92) {
  const { encodeImage, MIME } = await import('./encode.js');
  return new Blob([encodeImage(img, format, Math.round(quality * 100))], { type: MIME[format] ?? MIME.png });
}

function prepareGeoTIFFInput(arrays, drawnBbox, mode = 'rgb') {
  const { r, g, b, mask, width, height } = arrays;
  const bounds = cropBounds(mask, width, height);
  const x0 = bounds ? bounds.x0 : 0;
  const y0 = bounds ? bounds.y0 : 0;
  const cropW = bounds ? bounds.x1 - bounds.x0 + 1 : width;
  const cropH = bounds ? bounds.y1 - bounds.y0 + 1 : height;
  const bbox = bounds ? bboxForCrop(drawnBbox, width, height, bounds) : drawnBbox;

  const bands = mode === 'rgb' ? [r, g, b] : [r];
  const numBands = bands.length;
  const isIndex = mode === 'index';
  const interleaved = isIndex
    ? new Float32Array(cropW * cropH * numBands)
    : new Uint16Array(cropW * cropH * numBands);

  for (let y = 0; y < cropH; y++) {
    for (let x = 0; x < cropW; x++) {
      const srcIdx = (y0 + y) * width + (x0 + x);
      const dstBase = (y * cropW + x) * numBands;
      const valid = mask[srcIdx];
      for (let bi = 0; bi < numBands; bi++) {
        if (!valid) {
          interleaved[dstBase + bi] = isIndex ? NaN : 0;
          continue;
        }
        interleaved[dstBase + bi] = isIndex
          ? bands[bi][srcIdx]
          : Math.max(0, Math.min(65535, Math.round(bands[bi][srcIdx])));
      }
    }
  }

  return {
    interleaved,
    isFloat: isIndex,
    width: cropW,
    height: cropH,
    samplesPerPixel: numBands,
    bbox,
    nodata: isIndex ? NaN : 0,
  };
}

/**
 * Encode the *raw, unstretched* mosaic arrays as a georeferenced GeoTIFF.
 * 3-band uint16 for 'rgb', 1-band uint16 for 'single' (nodata 0), 1-band
 * float32 for 'index' (nodata NaN).
 */
export function toGeoTIFFBlob(arrays, drawnBbox, mode = 'rgb') {
  const input = prepareGeoTIFFInput(arrays, drawnBbox, mode);
  const arrayBuffer = writeCOG(input.interleaved, {
    width: input.width,
    height: input.height,
    samplesPerPixel: input.samplesPerPixel,
    bbox: input.bbox,
    nodata: input.nodata,
  });
  return { blob: new Blob([arrayBuffer], { type: 'image/tiff' }), width: input.width, height: input.height };
}

function encodeCOGInWorker(input, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./cog-worker.js', import.meta.url), { type: 'module' });
    const cleanup = () => worker.terminate();
    worker.addEventListener('message', (e) => {
      const msg = e.data;
      if (msg.type === 'progress') {
        onProgress?.({
          phase: msg.phase,
          done: msg.done,
          total: msg.total,
          fraction: 0.08 + 0.91 * msg.fraction,
        });
      } else if (msg.type === 'done') {
        cleanup();
        resolve(msg.buffer);
      } else if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message || 'COG encoding failed'));
      }
    });
    worker.addEventListener('error', (err) => {
      cleanup();
      reject(new Error(err?.message || 'COG worker error'));
    });

    const { interleaved, isFloat, width, height, samplesPerPixel, bbox, nodata } = input;
    worker.postMessage(
      {
        buffer: interleaved.buffer,
        isFloat,
        width,
        height,
        samplesPerPixel,
        bbox,
        nodata,
      },
      [interleaved.buffer],
    );
  });
}

/**
 * Async GeoTIFF encoder with live progress updates. Runs COG overview building
 * and Deflate tile compression off the main thread in a Web Worker when
 * available (zero-copy buffer transfer), falling back to `writeCOG()` directly
 * in environments without `Worker` (e.g. Node tests / CLI).
 */
export async function toGeoTIFFBlobAsync(arrays, drawnBbox, mode = 'rgb', { onProgress } = {}) {
  onProgress?.({ phase: 'preparing', done: 0, total: 1, fraction: 0.02 });
  const input = prepareGeoTIFFInput(arrays, drawnBbox, mode);
  onProgress?.({ phase: 'overviews', done: 0, total: 1, fraction: 0.08 });

  let arrayBuffer;
  if (typeof Worker !== 'undefined') {
    try {
      arrayBuffer = await encodeCOGInWorker(input, onProgress);
    } catch (err) {
      // If Worker instantiation failed before transfer detached the buffer,
      // fall back cleanly to synchronous encoding; otherwise surface the error.
      if (input.interleaved.buffer.byteLength === 0) throw err;
      arrayBuffer = writeCOG(input.interleaved, {
        width: input.width,
        height: input.height,
        samplesPerPixel: input.samplesPerPixel,
        bbox: input.bbox,
        nodata: input.nodata,
        onProgress: (p) => onProgress?.({ ...p, fraction: 0.08 + 0.91 * p.fraction }),
      });
    }
  } else {
    arrayBuffer = writeCOG(input.interleaved, {
      width: input.width,
      height: input.height,
      samplesPerPixel: input.samplesPerPixel,
      bbox: input.bbox,
      nodata: input.nodata,
      onProgress: (p) => onProgress?.({ ...p, fraction: 0.08 + 0.91 * p.fraction }),
    });
  }

  onProgress?.({ phase: 'finalizing', done: 1, total: 1, fraction: 1 });
  return { blob: new Blob([arrayBuffer], { type: 'image/tiff' }), width: input.width, height: input.height };
}
