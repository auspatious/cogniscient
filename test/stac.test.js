import { describe, it, expect } from 'vitest';
import { filterItemsByCloud } from '../src/stac.js';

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
