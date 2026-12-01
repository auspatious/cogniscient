import { describe, it, expect } from 'vitest';
import { ogDimensions, parseOgRequest, buildOgMeta } from '../worker/og.js';

describe('ogDimensions', () => {
  it('preserves landscape aspect ratio at 600 px wide', () => {
    // Weipa mine box (~50.3 km × 28.8 km)
    const { width, height } = ogDimensions([141.73482, -12.7959, 142.19796, -12.5367]);
    expect(width).toBe(600);
    expect(height).toBeGreaterThan(300);
    expect(height).toBeLessThan(400);
  });

  it('preserves portrait aspect ratio at 600 px tall', () => {
    const { width, height } = ogDimensions([151.0, -34.0, 151.2, -33.5]);
    expect(height).toBe(600);
    expect(width).toBeGreaterThanOrEqual(200);
    expect(width).toBeLessThan(400);
  });
});

describe('parseOgRequest', () => {
  it('parses a shared Cogniscient URL and strips non-visual params from canonicalQuery', () => {
    const parsed = parseOgRequest(
      '?bbox=141.73482_-12.7959_142.19796_-12.5367&datetime=2026-11-04&width=2577&basemap=satellite&format=tif',
    );
    expect(parsed).not.toBeNull();
    expect(parsed.day).toBe('2026-11-04');
    expect(parsed.bbox).toEqual([141.73482, -12.7959, 142.19796, -12.5367]);
    expect(parsed.canonicalQuery).toContain('bbox=');
    expect(parsed.canonicalQuery).toContain('datetime=2026-11-04');
    expect(parsed.canonicalQuery).not.toContain('width=');
    expect(parsed.canonicalQuery).not.toContain('basemap=');
    expect(parsed.canonicalQuery).not.toContain('format=');
  });

  it('preserves visual settings (NDVI, colormap, stretch) in canonicalQuery', () => {
    const parsed = parseOgRequest(
      '?bbox=151.15_-33.92_151.30_-33.80&datetime=2026-11-04&preset=ndvi&viz_mode=index&index_bands=nir-red&vmin=-0.2&vmax=0.8&colormap=rdylgn&colormap_reversed=1',
    );
    expect(parsed.state.vizMode).toBe('index');
    expect(parsed.state.viz.colormap).toBe('rdylgn');
    expect(parsed.state.viz.colormapReversed).toBe(true);
    expect(parsed.canonicalQuery).toContain('viz_mode=index');
    expect(parsed.canonicalQuery).toContain('colormap=rdylgn');
    expect(parsed.canonicalQuery).toContain('colormap_reversed=1');
  });

  it('returns null when bbox or datetime is missing, malformed, or over the 10,000 km² limit', () => {
    expect(parseOgRequest('')).toBeNull();
    expect(parseOgRequest('?bbox=151.15_-33.92_151.30_-33.80')).toBeNull();
    expect(parseOgRequest('?datetime=2026-11-04')).toBeNull();
    expect(parseOgRequest('?bbox=151.15_-33.92_151.30_-33.80&datetime=not-a-date')).toBeNull();
    // Whole-continent box (> 10,000 km² hard limit)
    expect(parseOgRequest('?bbox=110_-40_155_-10&datetime=2026-11-04')).toBeNull();
  });
});

describe('buildOgMeta', () => {
  it('builds Open Graph metadata pointing directly at /og.jpg with dimensions', () => {
    const meta = buildOgMeta(
      'https://cogniscient.auspatious.com',
      '?bbox=141.73482_-12.7959_142.19796_-12.5367&datetime=2026-11-04&width=2577',
    );
    expect(meta.title).toBe('Cogniscient — 2026-11-04 · True colour');
    expect(meta.imageUrl).toBe(
      'https://cogniscient.auspatious.com/og.jpg?bbox=141.73482_-12.7959_142.19796_-12.5367&datetime=2026-11-04',
    );
    expect(meta.width).toBe(600);
    expect(meta.height).toBeGreaterThan(300);
  });

  it('returns null for bare links without bbox+datetime', () => {
    expect(buildOgMeta('https://cogniscient.auspatious.com', '')).toBeNull();
  });
});
