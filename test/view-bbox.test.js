import { describe, it, expect } from 'vitest';
import { computeInsetBbox } from '../src/view-bbox.js';

// Linear mock projection: x in [0, 1000] → lng [140, 150], y in [0, 800] → lat [-30, -38]
function linearUnproject(w = 1000, h = 800) {
  return ([x, y]) => ({
    lng: 140 + (x / w) * 10,
    lat: -30 - (y / h) * 8,
  });
}

describe('computeInsetBbox', () => {
  it('insets evenly to 70% of the viewport by default', () => {
    const bbox = computeInsetBbox({
      width: 1000,
      height: 800,
      unproject: linearUnproject(1000, 800),
    });
    // 15% margin on each side → x in [150, 850] → lng [141.5, 148.5]
    // 15% margin on top/bottom → y in [120, 680] → lat [-31.2, -36.8]
    expect(bbox[0]).toBeCloseTo(141.5, 6);
    expect(bbox[1]).toBeCloseTo(-36.8, 6);
    expect(bbox[2]).toBeCloseTo(148.5, 6);
    expect(bbox[3]).toBeCloseTo(-31.2, 6);
  });

  it('accounts for a mobile bottom sheet overlay', () => {
    // 400px tall viewport, 200px bottom sheet → visible y is [0, 200]
    const bbox = computeInsetBbox({
      width: 400,
      height: 400,
      bottomInset: 200,
      fraction: 0.7,
      unproject: ([x, y]) => ({ lng: x, lat: 400 - y }),
    });
    // x: 15%..85% of 400 → [60, 340]
    // y: 15%..85% of 200 → [30, 170] → lat [230, 370] clamped to [-85, 85]
    expect(bbox[0]).toBeCloseTo(60, 6);
    expect(bbox[2]).toBeCloseTo(180, 6); // 340 clamped to 180
    expect(bbox[1]).toBe(85);
    expect(bbox[3]).toBe(85);
  });

  it('centers vertically inside the visible strip above a bottom sheet', () => {
    const unproject = ([x, y]) => ({
      lng: 145 + (x / 400) * 1.0,
      lat: -42 - (y / 800) * 1.0,
    });
    const full = computeInsetBbox({ width: 400, height: 800, bottomInset: 0, unproject });
    const half = computeInsetBbox({ width: 400, height: 800, bottomInset: 400, unproject });

    // Same longitude span
    expect(half[0]).toBeCloseTo(full[0], 6);
    expect(half[2]).toBeCloseTo(full[2], 6);
    // Half-height visible strip has half the latitude span and sits in the upper half
    const fullSpan = full[3] - full[1];
    const halfSpan = half[3] - half[1];
    expect(halfSpan).toBeCloseTo(fullSpan / 2, 6);
    expect(half[1]).toBeGreaterThan(-42.5);
  });

  it('clamps extreme coordinates to valid WGS-84 bounds', () => {
    const bbox = computeInsetBbox({
      width: 500,
      height: 500,
      unproject: ([x, y]) => ({
        lng: x < 250 ? -210 : 210,
        lat: y < 250 ? 92 : -92,
      }),
    });
    expect(bbox).toEqual([-180, -85, 180, 85]);
  });

  it('handles topInset and bottomInset safely even if bottomInset exceeds height', () => {
    const bbox = computeInsetBbox({
      width: 390,
      height: 844,
      topInset: 20,
      bottomInset: 900,
      unproject: ([x, y]) => ({ lng: 10 + x * 0.001, lat: 10 - y * 0.001 }),
    });
    expect(bbox[2]).toBeGreaterThan(bbox[0]);
    expect(bbox[3]).toBeGreaterThan(bbox[1]);
  });
});
