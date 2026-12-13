import { describe, it, expect } from 'vitest';
import { fromArrayBuffer } from 'geotiff';
import {
  utmProj, reprojectBbox, projectPoint, unprojectPoint, renderRGBA, cropToValid,
  cropBounds, bboxForCrop, normalizedDifference, bilinearSample, warpItemInto, toGeoTIFFBlob, toGeoTIFFBlobAsync,
  selectOverview,
} from '../src/export.js';

describe('utmProj', () => {
  it('builds a north-zone proj4 string for EPSG:326xx', () => {
    expect(utmProj(32633)).toBe('+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');
  });

  it('builds a south-zone proj4 string for EPSG:327xx', () => {
    expect(utmProj(32756)).toBe('+proj=utm +zone=56 +south +datum=WGS84 +units=m +no_defs');
  });

  it('rejects non-UTM CRSs', () => {
    expect(() => utmProj(4326)).toThrow(/Unsupported CRS/);
  });
});

describe('reprojectBbox', () => {
  it('round-trips a small equatorial box through its UTM zone without distortion', () => {
    const bbox4326 = [10, 0.01, 10.01, 0.02]; // inside UTM zone 32N
    const [w, s, e, n] = reprojectBbox(bbox4326, 32632);
    expect(e).toBeGreaterThan(w);
    expect(n).toBeGreaterThan(s);
    // ~0.01 deg longitude at the equator is roughly 1.1 km.
    expect(e - w).toBeGreaterThan(900);
    expect(e - w).toBeLessThan(1300);
  });
});

describe('unprojectPoint', () => {
  it('round-trips reprojectBbox: forward then inverse recovers the original corner', () => {
    const epsg = 32632;
    const [lon, lat] = [10, 45];
    const [x, y] = reprojectBbox([lon, lat, lon + 0.001, lat + 0.001], epsg).slice(0, 2);
    const [lonBack, latBack] = unprojectPoint(x, y, epsg);
    // proj4's Transverse Mercator inverse is a series approximation, not
    // exact — precision 4 (~5m) comfortably covers that while still
    // catching a real bug (which would be off by zone-widths, not metres).
    expect(lonBack).toBeCloseTo(lon, 4);
    expect(latBack).toBeCloseTo(lat, 4);
  });

  it('mosaic placement bug: two UTM zones for the same WGS-84 point unproject back to it', () => {
    // The bug this guards: placing mosaic tiles by fraction-of-reprojected-
    // bbox (rather than un-projecting back to the shared WGS-84 frame)
    // silently mixes reference frames when items straddle a UTM zone
    // boundary, showing up as a seam/shear. Whatever zone an item is in,
    // un-projecting its own coordinates must land on the same WGS-84 point.
    const lon = 11.9999; // near the zone 32/33 boundary
    const lat = 45;
    for (const epsg of [32632, 32633]) {
      const [x, y] = reprojectBbox([lon, lat, lon + 0.0001, lat + 0.0001], epsg).slice(0, 2);
      const [lonBack, latBack] = unprojectPoint(x, y, epsg);
      expect(lonBack).toBeCloseTo(lon, 4);
      expect(latBack).toBeCloseTo(lat, 4);
    }
  });
});

describe('projectPoint', () => {
  it('round-trips with unprojectPoint', () => {
    const epsg = 32632;
    const [lon, lat] = [10, 45];
    const [x, y] = projectPoint(lon, lat, epsg);
    const [lonBack, latBack] = unprojectPoint(x, y, epsg);
    expect(lonBack).toBeCloseTo(lon, 4);
    expect(latBack).toBeCloseTo(lat, 4);
  });
});

describe('renderRGBA', () => {
  it('makes masked-out pixels fully transparent and masked-in pixels opaque', () => {
    const width = 2, height = 1;
    const arrays = {
      width, height,
      r: new Float32Array([3000, 0]),
      g: new Float32Array([3000, 0]),
      b: new Float32Array([3000, 0]),
      mask: new Uint8Array([1, 0]),
    };
    const img = renderRGBA(arrays, { vmin: 0, vmax: 3000, gamma: 1 });
    expect(img.data[3]).toBe(255); // pixel 0 alpha
    expect(img.data[0]).toBe(255); // pixel 0 red, stretched to max
    expect(img.data[7]).toBe(0);  // pixel 1 alpha (masked out)
  });

  it('clamps values below vmin to 0 and above vmax to 255', () => {
    const arrays = {
      width: 2, height: 1,
      r: new Float32Array([-100, 100000]),
      g: new Float32Array([0, 0]),
      b: new Float32Array([0, 0]),
      mask: new Uint8Array([1, 1]),
    };
    const img = renderRGBA(arrays, { vmin: 0, vmax: 3000, gamma: 1 });
    expect(img.data[0]).toBe(0);
    expect(img.data[4]).toBe(255);
  });

  it('applies a colormap for single/index mode instead of the plain per-channel stretch', () => {
    const arrays = {
      width: 1, height: 1,
      r: new Float32Array([1]), g: new Float32Array([1]), b: new Float32Array([1]),
      mask: new Uint8Array([1]),
    };
    const viz = { vmin: 0, vmax: 1, gamma: 1, colormap: 'reds' };
    const img = renderRGBA(arrays, viz, 'index');
    // ColorBrewer "Reds" top stop is #67000d — nothing like plain white/gray.
    expect(img.data[0]).toBe(0x67);
    expect(img.data[1]).toBe(0x00);
    expect(img.data[2]).toBe(0x0d);
  });

  it('colormapReversed flips which end of the ramp a colormap uses', () => {
    const arrays = {
      width: 1, height: 1,
      r: new Float32Array([1]), g: new Float32Array([1]), b: new Float32Array([1]),
      mask: new Uint8Array([1]),
    };
    const viz = { vmin: 0, vmax: 1, gamma: 1, colormap: 'reds', colormapReversed: true };
    const img = renderRGBA(arrays, viz, 'index');
    // Reversed, so the max-stretched value gets "Reds"' *first* stop (#fff5f0), not its last.
    expect(img.data[0]).toBe(0xff);
    expect(img.data[1]).toBe(0xf5);
    expect(img.data[2]).toBe(0xf0);
  });

  it('colormapReversed also inverts plain grayscale (no LUT)', () => {
    const arrays = {
      width: 2, height: 1,
      r: new Float32Array([0, 3000]), g: new Float32Array([0, 3000]), b: new Float32Array([0, 3000]),
      mask: new Uint8Array([1, 1]),
    };
    const viz = { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray', colormapReversed: true };
    const img = renderRGBA(arrays, viz, 'single');
    expect(img.data[0]).toBe(255); // stretched-low value, reversed to bright
    expect(img.data[4]).toBe(0);   // stretched-high value, reversed to dark
  });

  it('ignores viz.colormap in rgb mode, even if one happens to be set', () => {
    const arrays = {
      width: 1, height: 1,
      r: new Float32Array([3000]), g: new Float32Array([0]), b: new Float32Array([1500]),
      mask: new Uint8Array([1]),
    };
    const viz = { vmin: 0, vmax: 3000, gamma: 1, colormap: 'reds' };
    const img = renderRGBA(arrays, viz, 'rgb');
    expect(img.data[0]).toBe(255); // r stretched on its own
    expect(img.data[1]).toBe(0);   // g stretched on its own
    expect(img.data[2]).toBe(128); // b stretched on its own (1500/3000 -> ~128)
  });
});

describe('cropToValid', () => {
  it('crops to the bounding box of masked-in pixels', () => {
    // 3x3 image, only the centre pixel (1,1) is valid.
    const width = 3, height = 3;
    const data = new Uint8ClampedArray(width * height * 4);
    const centre = (1 * width + 1) * 4;
    data[centre] = 200; data[centre + 3] = 255;
    const mask = new Uint8Array(width * height);
    mask[1 * width + 1] = 1;
    const img = { data, width, height };
    const cropped = cropToValid(img, mask);
    expect(cropped.width).toBe(1);
    expect(cropped.height).toBe(1);
    expect(cropped.data[0]).toBe(200);
  });

  it('returns the original image unchanged when nothing is masked in', () => {
    const width = 2, height = 2;
    const img = { data: new Uint8ClampedArray(width * height * 4), width, height };
    const mask = new Uint8Array(width * height);
    expect(cropToValid(img, mask)).toBe(img);
  });

  it('returns the original image unchanged when everything is valid', () => {
    const width = 2, height = 2;
    const img = { data: new Uint8ClampedArray(width * height * 4), width, height };
    const mask = new Uint8Array(width * height).fill(1);
    expect(cropToValid(img, mask)).toBe(img);
  });
});

describe('cropBounds', () => {
  it('finds the pixel bounding box of masked-in pixels', () => {
    const width = 4, height = 3;
    const mask = new Uint8Array(width * height);
    mask[1 * width + 1] = 1; // (x=1, y=1)
    mask[2 * width + 3] = 1; // (x=3, y=2)
    expect(cropBounds(mask, width, height)).toEqual({ x0: 1, y0: 1, x1: 3, y1: 2 });
  });

  it('returns null when nothing is valid', () => {
    expect(cropBounds(new Uint8Array(9), 3, 3)).toBeNull();
  });
});

describe('bboxForCrop', () => {
  it('maps a full-image crop back to the original bbox', () => {
    const bbox = [10, -10, 20, 0]; // [w, s, e, n]
    const bounds = { x0: 0, y0: 0, x1: 99, y1: 99 };
    const result = bboxForCrop(bbox, 100, 100, bounds);
    expect(result[0]).toBeCloseTo(10);
    expect(result[1]).toBeCloseTo(-10);
    expect(result[2]).toBeCloseTo(20);
    expect(result[3]).toBeCloseTo(0);
  });

  it('shrinks the bbox toward a sub-region of the image', () => {
    const bbox = [0, 0, 10, 10];
    // Crop to the top-left quadrant (rows 0-49 = north half, cols 0-49 = west half).
    const bounds = { x0: 0, y0: 0, x1: 49, y1: 49 };
    const [w, s, e, n] = bboxForCrop(bbox, 100, 100, bounds);
    expect(w).toBeCloseTo(0);
    expect(e).toBeCloseTo(5);
    expect(s).toBeCloseTo(5); // bottom of the north half is the vertical midpoint
    expect(n).toBeCloseTo(10);
  });
});

describe('normalizedDifference', () => {
  it('computes (a - b) / (a + b)', () => {
    const { value, valid } = normalizedDifference(
      new Float32Array([800, 100]),
      new Float32Array([200, 100]),
    );
    expect(value[0]).toBeCloseTo(0.6, 5); // (800-200)/(800+200)
    expect(value[1]).toBeCloseTo(0, 5);   // (100-100)/(100+100)
    expect(valid[0]).toBe(1);
    expect(valid[1]).toBe(1);
  });

  it('marks a pixel invalid (not silently 0) when either source band is nodata', () => {
    const { value, valid } = normalizedDifference(
      new Float32Array([0, 500]),
      new Float32Array([300, 0]),
    );
    expect(valid[0]).toBe(0);
    expect(valid[1]).toBe(0);
    expect(value[0]).toBe(0);
    expect(value[1]).toBe(0);
  });
});

describe('bilinearSample', () => {
  const grid = { pixels: new Float32Array([0, 100, 200, 300]), width: 2, height: 2 };

  it('returns the exact corner value at integer coords', () => {
    expect(bilinearSample(grid, 0, 0)).toBe(0);
    expect(bilinearSample(grid, 1, 0)).toBe(100);
    expect(bilinearSample(grid, 0, 1)).toBe(200);
    expect(bilinearSample(grid, 1, 1)).toBe(300);
  });

  it('interpolates at the midpoint', () => {
    expect(bilinearSample(grid, 0.5, 0.5)).toBeCloseTo(150, 5); // average of all 4 corners
  });

  it('returns null outside the grid bounds', () => {
    expect(bilinearSample(grid, -0.01, 0)).toBeNull();
    expect(bilinearSample(grid, 0, 1.01)).toBeNull();
  });

  it('does not crash on a 1-pixel-wide grid', () => {
    const thin = { pixels: new Float32Array([42]), width: 1, height: 1 };
    expect(bilinearSample(thin, 0, 0)).toBe(42);
  });
});

describe('warpItemInto (cross-zone mosaic placement)', () => {
  // A synthetic "source grid" covering exactly the reprojection of
  // bbox4326 into epsg, filled with a constant value — stands in for a
  // COG read without needing real network/tiff data.
  function syntheticGrid(bbox4326, epsg, value, size = 8) {
    const dbn = reprojectBbox(bbox4326, epsg);
    const resX = (dbn[2] - dbn[0]) / size;
    const resY = -(dbn[3] - dbn[1]) / size;
    return {
      pixels: new Float32Array(size * size).fill(value),
      width: size, height: size,
      originX: dbn[0], originY: dbn[3], resX, resY, epsg,
    };
  }

  function emptyArrays(width, height) {
    return {
      r: new Float32Array(width * height), g: new Float32Array(width * height),
      b: new Float32Array(width * height), mask: new Uint8Array(width * height),
      width, height,
    };
  }

  const toPixel = ([v]) => (v === 0 ? null : { r: v, g: v, b: v, valid: true });

  it('places an item at the geographically correct output pixel', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const arrays = emptyArrays(8, 8);
    warpItemInto(arrays, [syntheticGrid(bbox, 32631, 500)], bbox, toPixel);
    const centerIdx = 4 * 8 + 4;
    expect(arrays.mask[centerIdx]).toBe(1);
    expect(arrays.r[centerIdx]).toBeCloseTo(500, 0);
  });

  it('the same drawn box mosaics to the same output pixel whichever UTM zone the item is in', () => {
    // This is the bug: placement used to be a fraction of the drawn box
    // reprojected into *the item's own* CRS, so which zone an item
    // happened to be in changed where it landed — invisible for a single
    // item filling the whole canvas, but a seam/shear once two items in
    // different zones contribute to the same mosaic (see next test).
    const bbox = [11.999, 44.999, 12.001, 45.001]; // straddles the 32N/33N boundary at lon 12
    const centerIdx = 4 * 8 + 4;
    for (const epsg of [32632, 32633]) {
      const arrays = emptyArrays(8, 8);
      warpItemInto(arrays, [syntheticGrid(bbox, epsg, 500)], bbox, toPixel);
      expect(arrays.mask[centerIdx]).toBe(1);
      expect(arrays.r[centerIdx]).toBeCloseTo(500, 0);
    }
  });

  it('mosaics two items in different UTM zones without swapping sides at the boundary', () => {
    // West half of the box from a zone 32 item, east half from zone 33 —
    // like two adjacent Sentinel-2 tiles straddling the zone boundary.
    const bbox = [11.999, 44.999, 12.001, 45.001];
    const westHalf = [bbox[0], bbox[1], 12, bbox[3]];
    const eastHalf = [12, bbox[1], bbox[2], bbox[3]];
    const arrays = emptyArrays(20, 4);
    warpItemInto(arrays, [syntheticGrid(westHalf, 32632, 100)], bbox, toPixel);
    warpItemInto(arrays, [syntheticGrid(eastHalf, 32633, 200)], bbox, toPixel);

    const row = 2;
    const westCols = [];
    const eastCols = [];
    for (let i = 0; i < 20; i++) {
      const idx = row * 20 + i;
      if (!arrays.mask[idx]) continue;
      if (arrays.r[idx] === 100) westCols.push(i);
      if (arrays.r[idx] === 200) eastCols.push(i);
    }
    expect(westCols.length).toBeGreaterThan(0);
    expect(eastCols.length).toBeGreaterThan(0);
    // Every west-sourced pixel must sit strictly left of every
    // east-sourced pixel — a shifted/rotated placement would mix them.
    expect(Math.max(...westCols)).toBeLessThan(Math.min(...eastCols));
  });

  it('prefers the brighter pixel on overlap', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const arrays = emptyArrays(8, 8);
    const centerIdx = 4 * 8 + 4;
    warpItemInto(arrays, [syntheticGrid(bbox, 32631, 100)], bbox, toPixel);
    warpItemInto(arrays, [syntheticGrid(bbox, 32631, 50)], bbox, toPixel);
    expect(arrays.r[centerIdx]).toBe(100); // dimmer second write loses
    warpItemInto(arrays, [syntheticGrid(bbox, 32631, 200)], bbox, toPixel);
    expect(arrays.r[centerIdx]).toBe(200); // brighter write wins
  });

  it('skips pixels the toPixel callback marks invalid (e.g. nodata)', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const arrays = emptyArrays(8, 8);
    warpItemInto(arrays, [syntheticGrid(bbox, 32631, 0)], bbox, toPixel); // all-zero grid
    expect(Array.from(arrays.mask).every((m) => m === 0)).toBe(true);
  });

  it('fast-path rgb mode matches same-geometry and mixed-resolution grids', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const centerIdx = 4 * 8 + 4;

    const same = emptyArrays(8, 8);
    warpItemInto(same, [
      syntheticGrid(bbox, 32632, 1000, 8),
      syntheticGrid(bbox, 32632, 2000, 8),
      syntheticGrid(bbox, 32632, 3000, 8),
    ], bbox, 'rgb');
    expect(same.mask[centerIdx]).toBe(1);
    expect([same.r[centerIdx], same.g[centerIdx], same.b[centerIdx]]).toEqual([1000, 2000, 3000]);

    const mixed = emptyArrays(8, 8);
    warpItemInto(mixed, [
      syntheticGrid(bbox, 32632, 1000, 8),
      syntheticGrid(bbox, 32632, 2000, 4),
      syntheticGrid(bbox, 32632, 3000, 8),
    ], bbox, 'rgb');
    expect(mixed.mask[centerIdx]).toBe(1);
    expect([mixed.r[centerIdx], mixed.g[centerIdx], mixed.b[centerIdx]]).toEqual([1000, 2000, 3000]);
  });

  it('fast-path index mode computes (a - b) / (a + b) and preserves zero index values', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const centerIdx = 4 * 8 + 4;

    const ndvi = emptyArrays(8, 8);
    warpItemInto(ndvi, [
      syntheticGrid(bbox, 32632, 800, 8),
      syntheticGrid(bbox, 32632, 200, 8),
    ], bbox, 'index');
    expect(ndvi.mask[centerIdx]).toBe(1);
    expect(ndvi.r[centerIdx]).toBeCloseTo(0.6, 5);

    const zeroIdx = emptyArrays(8, 8);
    warpItemInto(zeroIdx, [
      syntheticGrid(bbox, 32632, 500, 8),
      syntheticGrid(bbox, 32632, 500, 4), // mixed resolution too
    ], bbox, 'index');
    expect(zeroIdx.mask[centerIdx]).toBe(1);
    expect(zeroIdx.r[centerIdx]).toBeCloseTo(0, 6);
  });

  it('fast-path single mode skips nodata (0) and keeps brighter overlaps', () => {
    const bbox = [10, -0.001, 10.002, 0.001];
    const centerIdx = 4 * 8 + 4;
    const arrays = emptyArrays(8, 8);
    warpItemInto(arrays, [syntheticGrid(bbox, 32632, 0, 8)], bbox, 'single');
    expect(arrays.mask[centerIdx]).toBe(0);
    warpItemInto(arrays, [syntheticGrid(bbox, 32632, 400, 8)], bbox, 'single');
    warpItemInto(arrays, [syntheticGrid(bbox, 32632, 200, 8)], bbox, 'single');
    expect(arrays.r[centerIdx]).toBe(400);
    warpItemInto(arrays, [syntheticGrid(bbox, 32632, 700, 8)], bbox, 'single');
    expect(arrays.r[centerIdx]).toBe(700);
  });
});

describe('selectOverview', () => {
  const pyramid = [
    { width: 686, resX: 160, resY: 160 },
    { width: 1372, resX: 80, resY: 80 },
    { width: 2745, resX: 40, resY: 40 },
    { width: 5490, resX: 20, resY: 20 },
    { width: 10980, resX: 10, resY: 10 },
  ];

  it('picks the coarsest overview still at least as fine as desired resolution', () => {
    expect(selectOverview(pyramid, 50, 50).resX).toBe(40);
    expect(selectOverview(pyramid, 100, 100).resX).toBe(80);
    expect(selectOverview(pyramid, 200, 200).resX).toBe(160);
  });

  it('picks native resolution when requested resolution matches or exceeds native', () => {
    expect(selectOverview(pyramid, 10, 10).resX).toBe(10);
    expect(selectOverview(pyramid, 5, 5).resX).toBe(10);
  });
});

describe('toGeoTIFFBlob', () => {
  it('writes raw (unstretched) uint16 values, cropped and georeferenced, for rgb mode', async () => {
    // 3x2 mosaic; only the right two columns are valid.
    const width = 3, height = 2;
    const mask = new Uint8Array([0, 1, 1, 0, 1, 1]);
    const arrays = {
      width, height, mask,
      r: new Float32Array([0, 1000, 2000, 0, 1000, 2000]),
      g: new Float32Array([0, 500, 600, 0, 500, 600]),
      b: new Float32Array([0, 50, 60, 0, 50, 60]),
    };
    const drawnBbox = [10, -10, 10.03, -9.98]; // [w, s, e, n]

    const { blob, width: cropW, height: cropH } = toGeoTIFFBlob(arrays, drawnBbox, 'rgb');
    expect(blob.type).toBe('image/tiff');
    expect(cropW).toBe(2); // cols 1-2 only
    expect(cropH).toBe(2);

    const tiff = await fromArrayBuffer(await blob.arrayBuffer());
    const image = await tiff.getImage(0);
    expect(image.getWidth()).toBe(2);
    expect(image.getHeight()).toBe(2);
    expect(image.getGDALNoData()).toBe(0); // rgb/single reuse raw DN's own 0-is-nodata convention
    expect(image.getSampleFormat()).toBe(1); // unsigned int, matching source Sentinel-2 COGs
    expect(image.getBitsPerSample()).toBe(16);

    const [w, , e] = image.getBoundingBox();
    expect(e - w).toBeCloseTo((10.03 - 10) * (2 / 3), 6); // 2/3 of the original width

    const raster = await image.readRasters();
    expect(raster.length).toBe(3); // R, G, B — raw values, not 0-255 stretched
    expect(raster[0][0]).toBe(1000);
    expect(raster[1][0]).toBe(500);
    expect(raster[2][0]).toBe(50);
  });

  it('matches exact Math.pow gamma curve within 1 LSB in renderRGBA (RGB and reversed colormap)', () => {
    const n = 5;
    const vals = new Float32Array([0, 250, 500, 750, 1000]);
    const mask = new Uint8Array([1, 1, 1, 1, 1]);
    const rgb = renderRGBA(
      { r: vals, g: vals, b: vals, mask, width: n, height: 1 },
      { vmin: 0, vmax: 1000, gamma: 0.65 },
      'rgb',
    );
    for (let i = 0; i < n; i++) {
      const expected = Math.round(Math.pow(vals[i] / 1000, 0.65) * 255);
      expect(Math.abs(rgb.data[i * 4] - expected)).toBeLessThanOrEqual(1);
    }

    const rev = renderRGBA(
      { r: vals, g: vals, b: vals, mask, width: n, height: 1 },
      { vmin: 0, vmax: 1000, gamma: 1.8, colormap: 'grayscale', colormapReversed: true },
      'single',
    );
    expect(rev.data[0]).toBe(255);
    expect(rev.data[(n - 1) * 4]).toBe(0);
  });

  it('rounds and clamps rgb/single values into uint16 range rather than truncating/wrapping', async () => {
    const arrays = {
      width: 2, height: 1,
      r: new Float32Array([1234.6, 70000]), // fractional, and over uint16 max
      g: new Float32Array([0, 0]), b: new Float32Array([0, 0]),
      mask: new Uint8Array([1, 1]),
    };
    const { blob } = toGeoTIFFBlob(arrays, [0, 0, 1, 1], 'single');
    const tiff = await fromArrayBuffer(await blob.arrayBuffer());
    const raster = await (await tiff.getImage(0)).readRasters();
    expect(raster[0][0]).toBe(1235); // rounded, not truncated
    expect(raster[0][1]).toBe(65535); // clamped, not wrapped
  });

  it('writes a single float32 band with real values for index mode', async () => {
    const width = 2, height = 1;
    const arrays = {
      width, height,
      r: new Float32Array([0.42, 0.42]), g: new Float32Array([0.42, 0.42]), b: new Float32Array([0.42, 0.42]),
      mask: new Uint8Array([1, 1]),
    };
    const { blob } = toGeoTIFFBlob(arrays, [0, 0, 1, 1], 'index');
    const tiff = await fromArrayBuffer(await blob.arrayBuffer());
    const image = await tiff.getImage(0);
    expect(image.getGDALNoData()).toBeNaN();
    const raster = await image.readRasters();
    expect(raster.length).toBe(1);
    expect(raster[0][0]).toBeCloseTo(0.42, 5);
  });

  it('writes NaN (not 0) for masked-out index pixels, since 0 is real index data', async () => {
    // L-shaped valid region so the bounding-box crop still contains one
    // masked-out pixel (top-right) inside it.
    const width = 2, height = 2;
    const arrays = {
      width, height,
      r: new Float32Array([10, 0, 30, 40]),
      g: new Float32Array(4), b: new Float32Array(4),
      mask: new Uint8Array([1, 0, 1, 1]),
    };
    const { blob } = toGeoTIFFBlob(arrays, [0, 0, 1, 1], 'index');
    const tiff = await fromArrayBuffer(await blob.arrayBuffer());
    const image = await tiff.getImage(0);
    const raster = await image.readRasters();
    expect(raster[0][0]).toBe(10);
    expect(raster[0][1]).toBeNaN(); // masked-out pixel, not silently 0
  });

  it('writes 0 (not NaN) for masked-out single-band pixels, matching raw DN nodata', async () => {
    const width = 2, height = 2;
    const arrays = {
      width, height,
      r: new Float32Array([10, 0, 30, 40]),
      g: new Float32Array(4), b: new Float32Array(4),
      mask: new Uint8Array([1, 0, 1, 1]),
    };
    const { blob } = toGeoTIFFBlob(arrays, [0, 0, 1, 1], 'single');
    const tiff = await fromArrayBuffer(await blob.arrayBuffer());
    const raster = await (await tiff.getImage(0)).readRasters();
    expect(raster[0][0]).toBe(10);
    expect(raster[0][1]).toBe(0);
  });

  it('toGeoTIFFBlobAsync emits monotonic progress and matches synchronous output', async () => {
    const width = 300;
    const height = 280;
    const n = width * height;
    const r = new Float32Array(n).fill(1500);
    const g = new Float32Array(n).fill(1200);
    const b = new Float32Array(n).fill(900);
    const mask = new Uint8Array(n).fill(1);
    const arrays = { width, height, r, g, b, mask };
    const bbox = [147.1, -43.0, 147.4, -42.7];

    const fractions = [];
    const asyncRes = await toGeoTIFFBlobAsync(arrays, bbox, 'rgb', {
      onProgress: ({ fraction }) => fractions.push(fraction),
    });
    const syncRes = toGeoTIFFBlob(arrays, bbox, 'rgb');

    expect(asyncRes.width).toBe(syncRes.width);
    expect(asyncRes.height).toBe(syncRes.height);
    expect(new Uint8Array(await asyncRes.blob.arrayBuffer())).toEqual(
      new Uint8Array(await syncRes.blob.arrayBuffer()),
    );
    expect(fractions.length).toBeGreaterThanOrEqual(3);
    expect(fractions[0]).toBeGreaterThan(0);
    expect(fractions[fractions.length - 1]).toBe(1);
    for (let i = 1; i < fractions.length; i++) {
      expect(fractions[i]).toBeGreaterThanOrEqual(fractions[i - 1]);
    }
  });
});
