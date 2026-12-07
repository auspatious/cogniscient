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
import {
  CLAIRIC_MODEL,
  MAX_MAGIC_QUERY_LEN,
  isAllowedMagicOrigin,
  buildClairicPayload,
  parseClairicResponse,
} from '../src/magic.js';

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

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function handleMagicSearch(request, url, env, ctx) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
  }
  if (!isAllowedMagicOrigin(request, url)) {
    return jsonResponse({ error: 'Origin not allowed' }, 403);
  }

  // Per-IP and global rate limits protect Workers AI spend from abuse.
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.MAGIC_IP_LIMITER) {
    const { success } = await env.MAGIC_IP_LIMITER.limit({ key: `ip:${ip}` });
    if (!success) {
      return jsonResponse({ error: 'Too many searches — please wait a moment and try again.' }, 429);
    }
  }
  if (env.MAGIC_GLOBAL_LIMITER) {
    const { success } = await env.MAGIC_GLOBAL_LIMITER.limit({ key: 'magic-global' });
    if (!success) {
      return jsonResponse({ error: 'Magic search is busy right now — please try again shortly.' }, 429);
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  if (!query) {
    return jsonResponse({ error: 'Please describe what you want to see.' }, 400);
  }
  if (query.length > MAX_MAGIC_QUERY_LEN) {
    return jsonResponse({ error: `Search is too long (max ${MAX_MAGIC_QUERY_LEN} characters).` }, 400);
  }

  const serverToday = new Date().toISOString().slice(0, 10);
  const today = typeof body?.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today)
    ? body.today
    : serverToday;

  // Edge-cache normalized (today, query) responses for 1 hour so example chips
  // and repeated queries incur zero Workers AI calls.
  const norm = query.toLowerCase().replace(/\s+/g, ' ');
  const cache = caches.default;
  const cacheKey = new Request(
    `${url.origin}/__magic_cache?v=7&today=${encodeURIComponent(today)}&q=${encodeURIComponent(norm)}`,
    { method: 'GET' },
  );
  const cached = await cache.match(cacheKey);
  if (cached) {
    return new Response(cached.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Magic-Cache': 'HIT',
      },
    });
  }

  if (!env.AI) {
    return jsonResponse({ error: 'Magic search AI binding is not configured on this server.' }, 503);
  }

  try {
    const payload = buildClairicPayload(query, today);
    const aiRes = await env.AI.run(CLAIRIC_MODEL, payload);
    const intent = parseClairicResponse(aiRes, today, query);
    const json = JSON.stringify(intent);

    const cacheEntry = new Response(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      },
    });
    ctx.waitUntil(cache.put(cacheKey, cacheEntry));

    return new Response(json, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Magic-Cache': 'MISS',
      },
    });
  } catch (err) {
    console.error('Magic search Clairic error:', err);
    return jsonResponse({ error: 'Magic search had trouble understanding that — try rephrasing or search manually.' }, 502);
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

/**
 * Redirects plain HTTP requests to HTTPS on all non-local hosts.
 * Uses 301 for GET/HEAD and 308 for other methods so POST bodies/methods are preserved.
 */
export function httpsRedirect(request, url = new URL(request.url)) {
  if (url.protocol !== 'http:' || LOCAL_HOSTS.has(url.hostname)) {
    return null;
  }
  const target = new URL(url.href);
  target.protocol = 'https:';
  const status = request.method === 'GET' || request.method === 'HEAD' ? 301 : 308;
  return new Response(null, {
    status,
    headers: { Location: target.href },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const redirect = httpsRedirect(request, url);
    if (redirect) return redirect;

    if (url.pathname === '/api/magic-search') {
      return handleMagicSearch(request, url, env, ctx);
    }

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
