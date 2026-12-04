/**
 * STAC client for Earth Search v1 (element84).
 * https://earth-search.aws.element84.com/v1/
 *
 * We POST /search with the current map bbox, requested date range, cloud cover
 * filter, and target collection. The response items are plain GeoJSON with
 * an `assets` dict that includes the RGB COGs.
 */

const SEARCH_URL = 'https://earth-search.aws.element84.com/v1/search';

/**
 * Filters STAC items client-side by `eo:cloud_cover <= maxCloud`.
 * Items without a numeric `eo:cloud_cover` property are kept.
 */
export function filterItemsByCloud(items, maxCloud = 100) {
  if (!Array.isArray(items) || maxCloud >= 100) return items ?? [];
  return items.filter((item) => {
    const cc = item.properties?.['eo:cloud_cover'];
    return typeof cc !== 'number' || cc <= maxCloud;
  });
}

const MAX_PAGE_LIMIT = 100;

export async function searchItems({
  bbox,
  dateFrom,
  dateTo,
  cloudCoverMax,
  collection,
  limit = 100,
  maxPages = 1,
  stopWhen,
  signal,
}) {
  const pageLimit = Math.max(1, Math.min(limit, MAX_PAGE_LIMIT));
  let url = SEARCH_URL;
  let method = 'POST';
  let body = {
    collections: [collection],
    bbox,
    datetime: `${dateFrom}T00:00:00Z/${dateTo}T23:59:59Z`,
    limit: pageLimit,
    sortby: [{ field: 'properties.datetime', direction: 'desc' }],
  };
  if (typeof cloudCoverMax === 'number' && cloudCoverMax < 100) {
    body.query = { 'eo:cloud_cover': { lte: cloudCoverMax } };
  }

  const pages = Math.max(1, maxPages);
  const all = [];
  const seen = new Set();

  for (let page = 0; page < pages; page++) {
    const res = await fetch(url, method === 'POST'
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        }
      : { method: 'GET', signal });

    if (!res.ok) {
      throw new Error(`STAC search failed: ${res.status} ${res.statusText}`);
    }

    const fc = await res.json();
    const features = fc.features ?? [];
    for (const f of features) {
      if (f?.id && seen.has(f.id)) continue;
      if (f?.id) seen.add(f.id);
      all.push(f);
    }

    if (page + 1 >= pages || features.length === 0) break;
    if (stopWhen?.(all)) break;

    const nextLink = fc.links?.find((l) => l.rel === 'next');
    if (!nextLink?.href) break;

    const nextMethod = (nextLink.method || 'GET').toUpperCase();
    url = nextLink.href;
    method = nextMethod;
    if (nextMethod === 'POST') {
      body = nextLink.merge
        ? { ...body, ...(nextLink.body || {}) }
        : (nextLink.body || body);
    }
  }

  return all;
}
