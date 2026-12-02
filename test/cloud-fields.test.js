import { describe, it, expect } from 'vitest';
import {
  buildCloudFields,
  sclPriority,
  SCL_SATURATED,
  SCL_UNCLASSIFIED,
  SCL_CLOUD_MEDIUM,
  SCL_CLOUD_HIGH,
  SCL_CIRRUS,
  SCL_SNOW_ICE,
} from '../src/cloud-fields.js';
import { warpSclInto, projectPoint } from '../src/export.js';

describe('sclPriority', () => {
  it('orders high cloud > medium cloud > cirrus > other valid > nodata', () => {
    expect(sclPriority(SCL_CLOUD_HIGH)).toBeGreaterThan(sclPriority(SCL_CLOUD_MEDIUM));
    expect(sclPriority(SCL_CLOUD_MEDIUM)).toBeGreaterThan(sclPriority(SCL_CIRRUS));
    expect(sclPriority(SCL_CIRRUS)).toBeGreaterThan(sclPriority(4)); // vegetation
    expect(sclPriority(4)).toBeGreaterThan(sclPriority(0)); // nodata
  });
});

describe('buildCloudFields', () => {
  it('returns rgba: null when scene has no cloud or cirrus pixels', () => {
    const scl = new Uint8Array(64 * 64).fill(4); // vegetation
    const res = buildCloudFields(scl, 64, 64);
    expect(res.rgba).toBeNull();
    expect(res.hasCumulus).toBe(false);
    expect(res.hasCirrus).toBe(false);
    expect(res.cumulusCoverage).toBe(0);
    expect(res.cirrusCoverage).toBe(0);
  });

  it('builds dome heightfield (higher at core than edge) and ground cutout for cumulus (SCL 8/9)', () => {
    const w = 64, h = 64;
    const scl = new Uint8Array(w * h).fill(4);
    // 20×20 cumulus block in the middle
    for (let y = 22; y < 42; y++) {
      for (let x = 22; x < 42; x++) {
        scl[y * w + x] = SCL_CLOUD_HIGH;
      }
    }
    const res = buildCloudFields(scl, w, h);
    expect(res.rgba).toBeInstanceOf(Uint8Array);
    expect(res.hasCumulus).toBe(true);
    expect(res.hasCirrus).toBe(false);
    expect(res.cumulusCoverage).toBeCloseTo(400 / (64 * 64), 4);

    const at = (x, y) => {
      const o = (y * w + x) * 4;
      return { r: res.rgba[o], g: res.rgba[o + 1], b: res.rgba[o + 2], a: res.rgba[o + 3] };
    };
    const core = at(32, 32);
    const edge = at(22, 32);
    const clear = at(4, 4);

    expect(core.r).toBeGreaterThan(200);
    expect(core.g).toBeGreaterThan(edge.g); // dome peaks at cloud core
    expect(core.a).toBeGreaterThan(200);    // ground punch-out active under thick cloud
    expect(core.b).toBe(0);                 // no cirrus
    expect(clear.r).toBe(0);
    expect(clear.g).toBe(0);
    expect(clear.a).toBe(0);
  });

  it('separates cirrus (SCL 10) into B channel without punching out ground', () => {
    const w = 48, h = 48;
    const scl = new Uint8Array(w * h).fill(6); // water
    for (let y = 16; y < 32; y++) {
      for (let x = 16; x < 32; x++) {
        scl[y * w + x] = SCL_CIRRUS;
      }
    }
    const res = buildCloudFields(scl, w, h);
    expect(res.hasCumulus).toBe(false);
    expect(res.hasCirrus).toBe(true);
    const o = (24 * w + 24) * 4;
    expect(res.rgba[o]).toBe(0);
    expect(res.rgba[o + 1]).toBe(0);
    expect(res.rgba[o + 2]).toBeGreaterThan(200);
    expect(res.rgba[o + 3]).toBe(0); // cirrus does not punch out ground
  });

  it('promotes cloud-embedded saturated/snow/unclassified cores while keeping isolated snow untouched', () => {
    const w = 80, h = 80;
    const scl = new Uint8Array(w * h).fill(4);
    // Ring of SCL 9 cloud around a saturated (1) + snow-misclassified (11) core
    for (let y = 10; y < 34; y++) {
      for (let x = 10; x < 34; x++) {
        scl[y * w + x] = SCL_CLOUD_HIGH;
      }
    }
    for (let y = 17; y < 27; y++) {
      for (let x = 17; x < 27; x++) {
        scl[y * w + x] = x < 22 ? SCL_SATURATED : SCL_SNOW_ICE;
      }
    }
    // Unclassified (7) pixel right on the cloud rim
    scl[10 * w + 9] = SCL_UNCLASSIFIED;
    // Isolated cloudless mountain snow patch far away (bottom-right)
    for (let y = 62; y < 74; y++) {
      for (let x = 62; x < 74; x++) {
        scl[y * w + x] = SCL_SNOW_ICE;
      }
    }

    const res = buildCloudFields(scl, w, h);
    const at = (x, y) => {
      const o = (y * w + x) * 4;
      return { r: res.rgba[o], a: res.rgba[o + 3] };
    };
    expect(at(19, 22).r).toBeGreaterThan(200); // saturated core promoted
    expect(at(19, 22).a).toBeGreaterThan(200);
    expect(at(24, 22).r).toBeGreaterThan(200); // cloud-embedded snow core promoted
    expect(at(24, 22).a).toBeGreaterThan(200);
    expect(at(68, 68).r).toBe(0);              // isolated mountain snow stays on ground
    expect(at(68, 68).a).toBe(0);
  });
});

describe('warpSclInto', () => {
  it('uses nearest-neighbour sampling and keeps higher-priority cloud class on overlap', () => {
    const bbox = [147.2, -42.95, 147.3, -42.85];
    const epsg = 32755;
    const [x0, y0] = projectPoint(bbox[0], bbox[3], epsg);
    const [x1, y1] = projectPoint(bbox[2], bbox[1], epsg);
    const gw = 16, gh = 16;
    const resX = (x1 - x0) / gw;
    const resY = (y1 - y0) / gh; // negative

    // Left half = class 4 (vegetation), right half = class 9 (high cloud)
    const p1 = new Uint8Array(gw * gh);
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        p1[y * gw + x] = x < gw / 2 ? 4 : SCL_CLOUD_HIGH;
      }
    }
    const out = new Uint8Array(16 * 16);
    warpSclInto(out, 16, 16, { pixels: p1, width: gw, height: gh, originX: x0, originY: y0, resX, resY, epsg }, bbox);

    // Every non-zero pixel must be strictly 4 or 9 (never interpolated into 6/7/8)
    for (const v of out) {
      expect([0, 4, SCL_CLOUD_HIGH]).toContain(v);
    }
    expect(out.some((v) => v === SCL_CLOUD_HIGH)).toBe(true);

    // Overlapping second scene with vegetation (4) everywhere must NOT overwrite cloud (9)
    const p2 = new Uint8Array(gw * gh).fill(4);
    warpSclInto(out, 16, 16, { pixels: p2, width: gw, height: gh, originX: x0, originY: y0, resX, resY, epsg }, bbox);
    expect(out.some((v) => v === SCL_CLOUD_HIGH)).toBe(true);
  });
});
