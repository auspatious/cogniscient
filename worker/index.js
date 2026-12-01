/**
 * Cloudflare Worker entrypoint for Cogniscient:
 *  - Serves static SPA assets via `env.ASSETS`
 *  - Injects dynamic Open Graph tags into `index.html` when a shared link
 *    includes `bbox` and `datetime`, so LinkedIn / Slack / Bluesky / X render
 *    an actual satellite preview card
 *  - Renders & edge-caches `/og.jpg?...` on demand using the exact same pure-JS
 *    STAC + COG overview pipeline as the web app and CLI
 */

import { parseOgRequest, buildOgMeta, renderOgJpeg, isCrawlerUserAgent } from './og.js';
import { placeLabel } from '../src/geocode.js';

function escapeAttr(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function ogTagsHtml(meta) {
  return [
    `<meta property="og:title" content="${escapeAttr(meta.title)}" />`,
    `<meta property="og:description" content="${escapeAttr(meta.description)}" />`,
    `<meta property="og:url" content="${escapeAttr(meta.canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeAttr(meta.imageUrl)}" />`,
    `<meta property="og:image:type" content="image/jpeg" />`,
    `<meta property="og:image:width" content="${meta.width}" />`,
    `<meta property="og:image:height" content="${meta.height}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeAttr(meta.title)}" />`,
    `<meta name="twitter:description" content="${escapeAttr(meta.description)}" />`,
    `<meta name="twitter:image" content="${escapeAttr(meta.imageUrl)}" />`,
  ].join('\n    ');
}

async function handleOgImage(request, url, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const parsed = parseOgRequest(url.search);
  if (!parsed) {
    return new Response('Missing or invalid bbox/datetime', { status: 400 });
  }

  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/og.jpg?${parsed.canonicalQuery}`, { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) {
    return request.method === 'HEAD'
      ? new Response(null, { status: cached.status, headers: cached.headers })
      : cached;
  }

  try {
    const result = await renderOgJpeg(url.search);
    if (!result) {
      return new Response('No scenes available for preview', {
        status: 404,
        headers: { 'Cache-Control': 'public, max-age=300' },
      });
    }

    const headers = new Headers({
      'Content-Type': 'image/jpeg',
      'Content-Length': String(result.bytes.byteLength),
      'Cache-Control': 'public, max-age=86400, s-maxage=604800',
      'X-OG-Dimensions': `${result.width}x${result.height}`,
    });
    const full = new Response(result.bytes, { status: 200, headers });
    ctx.waitUntil(cache.put(cacheKey, full.clone()));

    return request.method === 'HEAD' ? new Response(null, { status: 200, headers }) : full;
  } catch (err) {
    console.error('og.jpg render failed:', err);
    return new Response('Preview render failed', {
      status: 502,
      headers: { 'Cache-Control': 'public, max-age=60' },
    });
  }
}

const PLACE_TIMEOUT_MS = 2500;

async function cachedPlaceLabel(origin, bbox, ctx) {
  const key = bbox.map((n) => n.toFixed(3)).join('_');
  const cache = caches.default;
  const cacheKey = new Request(`${origin}/__og_place?bbox=${key}`, { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const text = (await cached.text()).trim();
    return text || null;
  }

  const label = await placeLabel(bbox, { timeoutMs: PLACE_TIMEOUT_MS });
  if (label) {
    const res = new Response(label, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=86400, s-maxage=604800',
      },
    });
    ctx.waitUntil(cache.put(cacheKey, res));
  }
  return label;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/og.jpg') {
      return handleOgImage(request, url, ctx);
    }

    const asset = await env.ASSETS.fetch(request);
    const contentType = asset.headers.get('content-type') || '';
    if (!asset.ok || !contentType.includes('text/html')) {
      return asset;
    }

    const parsed = parseOgRequest(url.search);
    if (!parsed) return asset;

    // Only look up the human-readable place name for link-preview crawlers so
    // normal browser page loads stay instant (0 ms added).
    const place = isCrawlerUserAgent(request.headers.get('user-agent'))
      ? await cachedPlaceLabel(url.origin, parsed.bbox, ctx)
      : null;

    const meta = buildOgMeta(url.origin, url.search, { place });
    if (!meta) return asset;

    return new HTMLRewriter()
      .on('meta[data-og]', {
        element(el) {
          el.remove();
        },
      })
      .on('head', {
        element(el) {
          el.append(`\n    ${ogTagsHtml(meta)}\n  `, { html: true });
        },
      })
      .transform(asset);
  },
};
