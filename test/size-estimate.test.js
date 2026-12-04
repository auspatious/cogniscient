import { describe, it, expect } from 'vitest';
import { estimateBytes, bandNativeGsd } from '../src/size-estimate.js';

describe('bandNativeGsd', () => {
  it('returns Sentinel-2 native GSDs for 10m, 20m, and 60m bands and defaults to 10m', () => {
    expect(bandNativeGsd('red')).toBe(10);
    expect(bandNativeGsd('nir')).toBe(10);
    expect(bandNativeGsd('swir16')).toBe(20);
    expect(bandNativeGsd('rededge1')).toBe(20);
    expect(bandNativeGsd('coastal')).toBe(60);
    expect(bandNativeGsd('nir09')).toBe(60);
    expect(bandNativeGsd('unknown-band')).toBe(10);
  });
});

describe('estimateBytes', () => {
  it('scales sub-linearly with multi-tile overlap instead of multiplying the whole box by itemCount', () => {
    const base = { width: 1000, height: 1000, widthMeters: 50000, heightMeters: 50000, bandKeys: ['red', 'green', 'blue'] };
    const one = estimateBytes({ ...base, itemCount: 1 });
    const four = estimateBytes({ ...base, itemCount: 4 });
    expect(four.bytes).toBeGreaterThan(one.bytes);
    expect(four.bytes).toBeLessThan(one.bytes * 2);
  });

  it('treats itemCount < 1 the same as a single item', () => {
    const zero = estimateBytes({ width: 100, height: 100, itemCount: 0 });
    const one = estimateBytes({ width: 100, height: 100, itemCount: 1 });
    expect(zero.bytes).toBe(one.bytes);
  });

  it('accounts for 10m/20m/60m native band GSDs, deduplicates repeated bands, and snaps to power-of-2 overviews', () => {
    const box = { width: 5000, height: 5000, widthMeters: 50000, heightMeters: 50000, itemCount: 1 };
    const ndvi = estimateBytes({ ...box, bandKeys: ['nir', 'red'] });       // two 10m bands
    const mndwi = estimateBytes({ ...box, bandKeys: ['green', 'swir16'] }); // 10m + 20m
    const coastal = estimateBytes({ ...box, bandKeys: ['coastal'] });       // single 60m band

    expect(mndwi.bytes).toBeLessThan(ndvi.bytes * 0.7);
    expect(coastal.bytes).toBeLessThan(mndwi.bytes * 0.15);

    const dup = estimateBytes({ ...box, bandKeys: ['red', 'red', 'red'] });
    const single = estimateBytes({ ...box, bandKeys: ['red'] });
    expect(dup.bytes).toBe(single.bytes);

    // 50 km / 1000 px = 50 m/px -> snaps 10m band to 40m overview (factor 4).
    // 50 km / 1300 px ≈ 38.5 m/px -> crosses into 20m overview (factor 2, ~4x pixels).
    const ov4 = estimateBytes({ width: 1000, height: 1000, widthMeters: 50000, heightMeters: 50000, itemCount: 1, bandKeys: ['red'] });
    const ov2 = estimateBytes({ width: 1300, height: 1300, widthMeters: 50000, heightMeters: 50000, itemCount: 1, bandKeys: ['red'] });
    expect(ov2.bytes).toBeGreaterThan(ov4.bytes * 3);
  });

  it('produces realistic compressed COG wire-traffic ballparks for a 50x50 km 4-tile area', () => {
    const previewRgb = estimateBytes({
      width: 1000,
      height: 1000,
      widthMeters: 50000,
      heightMeters: 50000,
      itemCount: 4,
      bandKeys: ['red', 'green', 'blue'],
    });
    expect(previewRgb.tier).toBe('small');
    expect(previewRgb.megabytes).toBeGreaterThan(5);
    expect(previewRgb.megabytes).toBeLessThan(15);

    const nativeRgb = estimateBytes({
      width: 5000,
      height: 5000,
      widthMeters: 50000,
      heightMeters: 50000,
      itemCount: 4,
      bandKeys: ['red', 'green', 'blue'],
    });
    expect(nativeRgb.tier).toBe('medium');
    expect(nativeRgb.megabytes).toBeGreaterThan(80);
    expect(nativeRgb.megabytes).toBeLessThan(150);

    const nativeMndwi = estimateBytes({
      width: 5000,
      height: 5000,
      widthMeters: 50000,
      heightMeters: 50000,
      itemCount: 4,
      bandKeys: ['green', 'swir16'],
    });
    expect(nativeMndwi.megabytes).toBeLessThan(nativeRgb.megabytes * 0.5);
  });

  it('tiers small/medium/large by megabytes', () => {
    expect(estimateBytes({ width: 100, height: 100, itemCount: 1 }).tier).toBe('small');
    const small = estimateBytes({ width: 500, height: 500, itemCount: 1 });
    const big = estimateBytes({ width: 7000, height: 7000, itemCount: 5 });
    expect(big.megabytes).toBeGreaterThan(small.megabytes);
    expect(big.tier).toBe('large');
  });

  it('flags too-large purely from pixel count regardless of byte size', () => {
    const huge = estimateBytes({ width: 8001, height: 8001, itemCount: 1, bands: 0, bytesPerSample: 0 });
    expect(huge.tier).toBe('too-large');
  });
});

