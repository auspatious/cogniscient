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

describe('searchItems', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps limit at 100 and forwards optional cloudCoverMax query filter', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ features: [{ id: 'a' }, { id: 'b' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const items = await searchItems({
      bbox: [-122.5, 37.5, -122.0, 38.0],
      dateFrom: '2023-06-01',
      dateTo: '2023-06-30',
      cloudCoverMax: 20,
      collection: 'sentinel-2-l2a',
      limit: 500,
    });

    expect(items.map((i) => i.id)).toEqual(['a', 'b']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.limit).toBe(100);
    expect(body.query).toEqual({ 'eo:cloud_cover': { lte: 20 } });
  });
});
