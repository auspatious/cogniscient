import { describe, it, expect, vi, afterEach } from 'vitest';
import { filterItemsByCloud, searchItems } from '../src/stac.js';

describe('filterItemsByCloud', () => {
  const items = [
    { id: 'clear', properties: { 'eo:cloud_cover': 5 } },
    { id: 'partly', properties: { 'eo:cloud_cover': 42 } },
    { id: 'overcast', properties: { 'eo:cloud_cover': 95 } },
    { id: 'unknown', properties: {} },
  ];

  it('returns all items when maxCloud is 100', () => {
    expect(filterItemsByCloud(items, 100)).toBe(items);
  });

  it('filters items inclusively by eo:cloud_cover and keeps items without metadata', () => {
    expect(filterItemsByCloud(items, 42).map((i) => i.id)).toEqual(['clear', 'partly', 'unknown']);
    expect(filterItemsByCloud(items, 10).map((i) => i.id)).toEqual(['clear', 'unknown']);
    expect(filterItemsByCloud(items, 0).map((i) => i.id)).toEqual(['unknown']);
  });
});

describe('searchItems pagination', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps per-page limit at 100, follows POST next links with merge, and deduplicates IDs', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          features: [{ id: 'a' }, { id: 'b' }],
          links: [{
            rel: 'next',
            href: 'https://earth-search.aws.element84.com/v1/search',
            method: 'POST',
            body: { next: 'tok-2' },
            merge: true,
          }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          features: [{ id: 'b' }, { id: 'c' }],
          links: [],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const items = await searchItems({
      bbox: [-122.5, 37.5, -122.0, 38.0],
      dateFrom: '2025-01-01',
      dateTo: '2025-12-31',
      cloudCoverMax: 20,
      collection: 'sentinel-2-l2a',
      limit: 500,
      maxPages: 3,
    });

    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body1 = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body1.limit).toBe(100);
    expect(body1.query).toEqual({ 'eo:cloud_cover': { lte: 20 } });
    const body2 = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body2.next).toBe('tok-2');
    expect(body2.limit).toBe(100);
  });

  it('stops paginating early once stopWhen returns true', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        features: [{ id: 'clear-full' }],
        links: [{ rel: 'next', href: 'https://earth-search.aws.element84.com/v1/search', method: 'POST', body: { next: 'tok-2' }, merge: true }],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const items = await searchItems({
      bbox: [-122.5, 37.5, -122.0, 38.0],
      dateFrom: '2025-01-01',
      dateTo: '2025-12-31',
      collection: 'sentinel-2-l2a',
      maxPages: 4,
      stopWhen: (all) => all.some((i) => i.id === 'clear-full'),
    });

    expect(items.map((i) => i.id)).toEqual(['clear-full']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
