import { area } from '@turf/area';
import { bboxPolygon } from '@turf/bbox-polygon';
import { booleanIntersects } from '@turf/boolean-intersects';
import { featureCollection } from '@turf/helpers';
import { intersect } from '@turf/intersect';
import { union } from '@turf/union';

// Cache clipped item intersections per STAC item object + drawn bbox key so
// dragging the cloud-cover slider doesn't re-run `@turf/intersect` on every tick.
// WeakMap ensures old STAC items are garbage-collected when replaced.
const clipCache = new WeakMap();
const MAX_BBOX_ENTRIES_PER_ITEM = 8;

function clippedIntersection(item, drawnPoly, bboxKey) {
  let perBbox = clipCache.get(item);
  if (perBbox && perBbox.has(bboxKey)) return perBbox.get(bboxKey);
  let clip = null;
  try {
    clip = intersect(featureCollection([drawnPoly, item])) ?? null;
  } catch {
    // Skip items with geometry that turf can't process.
  }
  if (!perBbox) {
    perBbox = new Map();
    clipCache.set(item, perBbox);
  } else if (perBbox.size >= MAX_BBOX_ENTRIES_PER_ITEM) {
    perBbox.delete(perBbox.keys().next().value);
  }
  perBbox.set(bboxKey, clip);
  return clip;
}

/**
 * Group STAC items by solar day and sort each day's items by cloud cover
 * ascending. A day is only included if it has at least one item
 * intersecting the drawn box (if any) — but once included, `items` lists
 * *every* item found for that day (e.g. a scene the search's viewport
 * caught that doesn't actually overlap the drawn box), not just the
 * intersecting ones. `renderItems` is the intersecting subset actually
 * used for the mosaic/coverage/cloud-cover stats; `intersectingIds` (a
 * `Set`, or null with no drawn box) tells callers which of `items` that is,
 * e.g. to colour footprints differently.
 *
 * Returns a list of
 * `{ day, items, renderItems, intersectingIds, meanCloud, coverage }`
 * groups, where `coverage` is the % of the drawn box covered by
 * `renderItems`'s footprints (null when no box is drawn).
 */
export function groupByDay(items, drawnBbox) {
  const drawnPoly = drawnBbox ? bboxPolygon(drawnBbox) : null;
  const drawnArea = drawnPoly ? area(drawnPoly) : 0;
  const bboxKey = drawnBbox ? drawnBbox.join(',') : '';
  const groups = new Map();

  for (const item of items) {
    const dt = item.properties?.datetime;
    if (!dt) continue;
    const day = dt.slice(0, 10);
    let g = groups.get(day);
    if (!g) {
      g = { day, items: [] };
      groups.set(day, g);
    }
    g.items.push(item);
  }

  const out = [...groups.values()]
    .map((g) => {
      let intersectingIds = null;
      let renderItems = g.items;
      if (drawnPoly) {
        const [dw, ds, de, dn] = drawnBbox;
        intersectingIds = new Set();
        renderItems = g.items.filter((item) => {
          // Fast bbox reject when the STAC item carries a bbox (most do).
          const ib = item.bbox;
          if (ib && (ib[2] < dw || ib[0] > de || ib[3] < ds || ib[1] > dn)) return false;
          let hit;
          try {
            hit = booleanIntersects(drawnPoly, item);
          } catch {
            hit = false;
          }
          if (hit) intersectingIds.add(item.id);
          return hit;
        });
      }
      const clouds = renderItems
        .map((i) => i.properties?.['eo:cloud_cover'])
        .filter((c) => typeof c === 'number');
      const meanCloud = clouds.length ? clouds.reduce((a, b) => a + b, 0) / clouds.length : null;
      const sortedItems = [...g.items].sort(
        (a, b) => (a.properties?.['eo:cloud_cover'] ?? 100) - (b.properties?.['eo:cloud_cover'] ?? 100),
      );
      const coverage = coveragePct(renderItems, drawnPoly, drawnArea, bboxKey);
      return { day: g.day, items: sortedItems, renderItems, intersectingIds, meanCloud, coverage };
    })
    .filter((g) => !drawnPoly || g.renderItems.length > 0);

  out.sort((a, b) => (a.day < b.day ? 1 : -1));
  return out;
}

/**
 * Merges `selectedItems` (the currently selected day's STAC docs) into `items`,
 * deduplicating by `item.id`, so zooming out, panning away, changing date
 * ranges, or lowering Max clouds never drops the selected scene/day's STAC docs.
 */
export function mergeSelectedItems(items, selectedItems) {
  if (!selectedItems?.length) return items ?? [];
  const base = items ?? [];
  const seen = new Set(base.map((it) => it.id));
  const merged = [...base];
  for (const it of selectedItems) {
    if (!seen.has(it.id)) {
      seen.add(it.id);
      merged.push(it);
    }
  }
  return merged;
}

/**
 * % of the drawn box covered by the union of the items' footprints.
 */
function coveragePct(items, drawnPoly, drawnArea, bboxKey) {
  if (!drawnPoly || !drawnArea) return null;
  let covered = null;
  for (const item of items) {
    const clip = clippedIntersection(item, drawnPoly, bboxKey);
    if (!clip) continue;
    try {
      covered = covered ? union(featureCollection([covered, clip])) : clip;
    } catch {
      // Skip items with geometry that turf can't process.
    }
  }
  if (!covered) return 0;
  return Math.min(100, (area(covered) / drawnArea) * 100);
}
