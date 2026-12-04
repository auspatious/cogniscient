import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MAGIC_AI_MODEL,
  MAGIC_PRESETS,
  MAX_MAGIC_QUERY_LEN,
  SENTINEL2_MIN_DATE,
  isAllowedMagicOrigin,
  buildMagicAiPayload,
  mapPresetHint,
  mapExplicitPreset,
  placeQueryVariants,
  narrowDateWindow,
  parseMagicAiResponse,
  pickBestDay,
  fitBoxUnderLimit,
} from '../src/magic.js';
import {
  MAGIC_DISMISSED_COOKIE,
  MAGIC_EXAMPLES,
  MAGIC_FEEDBACK_EMAIL,
  MAGIC_PLACEHOLDER,
  hasMagicDismissedCookie,
  buildMagicFeedbackHref,
} from '../src/ui/magic-search.js';
import worker from '../worker/index.js';

function makeReq(url, { method = 'POST', origin, secFetchSite, ip = '203.0.113.5', body } = {}) {
  const headers = new Headers();
  if (origin !== undefined) headers.set('origin', origin);
  if (secFetchSite !== undefined) headers.set('sec-fetch-site', secFetchSite);
  if (ip !== undefined) headers.set('cf-connecting-ip', ip);
  if (body !== undefined) headers.set('content-type', 'application/json');
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

describe('isAllowedMagicOrigin', () => {
  const prodUrl = new URL('https://cogniscient.auspatious.com/api/magic-search');
  const localUrl = new URL('http://127.0.0.1:8787/api/magic-search');

  it('allows the production domain with same-origin Sec-Fetch-Site', () => {
    const req = makeReq(prodUrl, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
    });
    expect(isAllowedMagicOrigin(req, prodUrl)).toBe(true);
  });

  it('allows the production domain when Sec-Fetch-Site is absent', () => {
    const req = makeReq(prodUrl, { origin: 'https://cogniscient.auspatious.com' });
    expect(isAllowedMagicOrigin(req, prodUrl)).toBe(true);
  });

  it('rejects third-party origins and missing Origin headers', () => {
    expect(isAllowedMagicOrigin(makeReq(prodUrl, { origin: 'https://evil.example' }), prodUrl)).toBe(false);
    expect(isAllowedMagicOrigin(makeReq(prodUrl, { origin: 'https://cogniscient.auspatious.com.evil.com' }), prodUrl)).toBe(false);
    expect(isAllowedMagicOrigin(makeReq(prodUrl, {}), prodUrl)).toBe(false);
  });

  it('rejects cross-site Sec-Fetch-Site even if Origin matches', () => {
    const req = makeReq(prodUrl, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'cross-site',
    });
    expect(isAllowedMagicOrigin(req, prodUrl)).toBe(false);
  });

  it('allows localhost only when the worker itself runs on localhost', () => {
    const fromLocal = makeReq(localUrl, { origin: 'http://localhost:5173', secFetchSite: 'same-origin' });
    expect(isAllowedMagicOrigin(fromLocal, localUrl)).toBe(true);

    const localToProd = makeReq(prodUrl, { origin: 'http://localhost:5173', secFetchSite: 'same-origin' });
    expect(isAllowedMagicOrigin(localToProd, prodUrl)).toBe(false);
  });

  it('allows same-origin Cloudflare preview/dev URLs on image-exporter.alex-e5b.workers.dev only', () => {
    const devUrl = new URL('https://image-exporter.alex-e5b.workers.dev/api/magic-search');
    const previewUrl = new URL('https://a1b2c3d4-image-exporter.alex-e5b.workers.dev/api/magic-search');
    const otherAcctUrl = new URL('https://image-exporter.other-999.workers.dev/api/magic-search');
    const otherWorkerUrl = new URL('https://other-app.alex-e5b.workers.dev/api/magic-search');
    const httpDevUrl = new URL('http://image-exporter.alex-e5b.workers.dev/api/magic-search');

    expect(isAllowedMagicOrigin(
      makeReq(devUrl, { origin: 'https://image-exporter.alex-e5b.workers.dev', secFetchSite: 'same-origin' }),
      devUrl,
    )).toBe(true);
    expect(isAllowedMagicOrigin(
      makeReq(previewUrl, { origin: 'https://a1b2c3d4-image-exporter.alex-e5b.workers.dev', secFetchSite: 'same-origin' }),
      previewUrl,
    )).toBe(true);

    // Cross-origin from workers.dev to prod, wrong account, wrong worker, or plain HTTP must fail.
    expect(isAllowedMagicOrigin(
      makeReq(prodUrl, { origin: 'https://image-exporter.alex-e5b.workers.dev', secFetchSite: 'same-origin' }),
      prodUrl,
    )).toBe(false);
    expect(isAllowedMagicOrigin(
      makeReq(otherAcctUrl, { origin: 'https://image-exporter.other-999.workers.dev', secFetchSite: 'same-origin' }),
      otherAcctUrl,
    )).toBe(false);
    expect(isAllowedMagicOrigin(
      makeReq(otherWorkerUrl, { origin: 'https://other-app.alex-e5b.workers.dev', secFetchSite: 'same-origin' }),
      otherWorkerUrl,
    )).toBe(false);
    expect(isAllowedMagicOrigin(
      makeReq(httpDevUrl, { origin: 'http://image-exporter.alex-e5b.workers.dev', secFetchSite: 'same-origin' }),
      httpDevUrl,
    )).toBe(false);
  });
});

describe('buildMagicAiPayload', () => {
  it('builds a Workers AI JSON Mode chat payload anchored to today with preset enum and concrete relative date examples', () => {
    const payload = buildMagicAiPayload('Show me the water over San Francisco Bay last year', '2026-12-04');
    expect(payload.temperature).toBe(0);
    expect(payload.max_tokens).toBe(256);
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[0].role).toBe('system');
    expect(payload.messages[0].content).toContain('Today is 2026-12-04');
    expect(payload.messages[0].content).toContain('"last year" -> 2025-01-01 to 2025-12-31');
    expect(payload.messages[0].content).toContain('"last month" -> 2026-11-01 to 2026-11-30');
    expect(payload.messages[1]).toEqual({
      role: 'user',
      content: 'Show me the water over San Francisco Bay last year',
    });
    expect(payload.response_format.type).toBe('json_schema');
    expect(payload.response_format.json_schema.properties.preset.enum).toEqual(MAGIC_PRESETS);
    expect(payload.response_format.json_schema.required).toEqual(['preset']);
  });
});

describe('mapPresetHint', () => {
  it('maps natural-language themes and index names to Cogniscient presets', () => {
    expect(mapPresetHint('mndwi')).toBe('mndwi');
    expect(mapPresetHint('true-color')).toBe('true-color');
    expect(mapPresetHint('burn scar after bushfire')).toBe('nbr');
    expect(mapPresetHint('NBR')).toBe('nbr');
    expect(mapPresetHint('flooding along the river')).toBe('mndwi');
    expect(mapPresetHint('Sydney Harbour water')).toBe('mndwi');
    expect(mapPresetHint('NDWI')).toBe('ndwi');
    expect(mapPresetHint('healthy crops and vegetation')).toBe('ndvi');
    expect(mapPresetHint('chlorophyll red edge')).toBe('ndre');
    expect(mapPresetHint('drought moisture stress')).toBe('ndmi');
    expect(mapPresetHint('urban built-up sprawl')).toBe('ndbi');
    expect(mapPresetHint('false colour infrared')).toBe('false-color');
    expect(mapPresetHint('true colour photo')).toBe('true-color');
    expect(mapPresetHint('single band monochrome')).toBe('single');
    expect(mapPresetHint('Hobart Tasmania')).toBeNull();
    expect(mapPresetHint(null)).toBeNull();
  });

  it('gives explicit spectral indices precedence over place words like river or harbour', () => {
    expect(mapPresetHint('NDVI over the Ba river in Fiji last month')).toBe('ndvi');
    expect(mapPresetHint('False colour over Sydney Harbour')).toBe('false-color');
    expect(mapExplicitPreset('NDVI over the Ba River, Fiji last month')).toBe('ndvi');
    expect(mapExplicitPreset('Water index over Noumea in September 2019')).toBe('mndwi');
    expect(mapExplicitPreset('NDWI water index over Noumea')).toBe('ndwi');
    expect(mapExplicitPreset('False colour over the Eye of the Sahara')).toBe('false-color');
    // Plain geographic names without an analysis word must not trigger a non-RGB preset.
    expect(mapExplicitPreset('Most recent clear view over Hobart')).toBeNull();
    expect(mapExplicitPreset('Clear view of Ba River, Fiji')).toBeNull();
    expect(mapExplicitPreset('New York City last week')).toBeNull();
    expect(mapExplicitPreset('Sydney Harbour yesterday')).toBeNull();
  });
});

describe('placeQueryVariants', () => {
  it('normalizes "X in Y" and "X near Y" to comma form without mangling "of"', () => {
    expect(placeQueryVariants('the Ba river in Fiji')).toEqual([
      'Ba river, Fiji',
      'the Ba river in Fiji',
      'Ba river in Fiji',
    ]);
    expect(placeQueryVariants('Eye of the Sahara')).toEqual(['Eye of the Sahara']);
    expect(placeQueryVariants('Hobart')).toEqual(['Hobart']);
  });
});

describe('narrowDateWindow', () => {
  it('centers a ±15-day window around the chosen day and clamps inside the requested range', () => {
    expect(narrowDateWindow('2025-07-15', '2025-01-01', '2025-12-31')).toEqual({
      dateFrom: '2025-06-30',
      dateTo: '2025-07-30',
    });
    expect(narrowDateWindow('2025-01-04', '2025-01-01', '2025-12-31')).toEqual({
      dateFrom: '2025-01-01',
      dateTo: '2025-01-19',
    });
    expect(narrowDateWindow('2025-12-28', '2025-01-01', '2025-12-31')).toEqual({
      dateFrom: '2025-12-13',
      dateTo: '2025-12-31',
    });
  });
});

describe('parseMagicAiResponse', () => {
  it('parses Workers AI JSON Mode object responses including full-year water queries', () => {
    const res = {
      response: {
        place: '  San Francisco Bay  ',
        date_from: '2025-01-01',
        date_to: '2025-12-31',
        preset: 'mndwi',
      },
    };
    expect(parseMagicAiResponse(res, '2026-12-04', 'Show me the water over San Francisco Bay last year')).toEqual({
      place: 'San Francisco Bay',
      dateFrom: '2025-01-01',
      dateTo: '2025-12-31',
      cloudCoverMax: null,
      preset: 'mndwi',
      vmin: null,
      vmax: null,
      gamma: null,
    });
  });

  it('parses stringified JSON responses (including fenced JSON) and rejects invalid JSON', () => {
    const fenced = {
      response: '```json\n{"place":"Barossa Valley","date_from":"2026-11-01","date_to":"2026-11-30","max_cloud_cover":15,"preset":"true-color"}\n```',
    };
    expect(parseMagicAiResponse(fenced, '2026-12-04', 'Barossa Valley in November')).toEqual({
      place: 'Barossa Valley',
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
      cloudCoverMax: 15,
      preset: 'true-color',
      vmin: null,
      vmax: null,
      gamma: null,
    });

    expect(() => parseMagicAiResponse({ response: '{truncated' }, '2026-12-04')).toThrow();
  });

  it('treats literal "null"/"none" place strings as null', () => {
    const parsed = parseMagicAiResponse({ response: { place: 'null', preset: 'true-color' } }, '2026-12-04');
    expect(parsed.place).toBeNull();
  });

  it('preserves wholly pre-Sentinel-2 or future ranges and drops invalid calendar dates', () => {
    const preS2 = parseMagicAiResponse({
      response: {
        place: 'Hobart',
        date_from: '2010-01-01',
        date_to: '2010-01-31',
        preset: 'true-color',
      },
    }, '2026-12-04', 'Hobart in Jan 2010');
    expect(preS2.dateFrom).toBe('2010-01-01');
    expect(preS2.dateTo).toBe('2010-01-31');

    const future = parseMagicAiResponse({
      response: {
        place: 'Snowbird, Utah',
        date_from: '2026-10-01',
        date_to: '2026-10-31',
        preset: 'true-color',
      },
    }, '2026-04-10', 'Snowbird, Utah in October this year');
    expect(future.dateFrom).toBe('2026-10-01');
    expect(future.dateTo).toBe('2026-10-31');

    const invalidCal = parseMagicAiResponse({
      response: {
        place: 'Hobart',
        date_from: '2026-02-30',
        date_to: '2026-02-31',
        preset: 'true-color',
      },
    }, '2026-12-04', 'Hobart');
    expect(invalidCal.dateFrom).toBeNull();
    expect(invalidCal.dateTo).toBeNull();
  });

  it('ignores echoed today date on recency-only queries', () => {
    const res = {
      response: {
        place: 'Hobart',
        date_from: '2026-12-04',
        date_to: '2026-12-04',
        preset: 'true-color',
      },
    };
    const parsed = parseMagicAiResponse(res, '2026-12-04', 'Most recent clear view over Hobart');
    expect(parsed.dateFrom).toBeNull();
    expect(parsed.dateTo).toBeNull();
  });

  it('extracts and snaps stretch_min, stretch_max, and gamma to slider ranges', () => {
    const sahara = parseMagicAiResponse({
      response: {
        place: 'Eye of the Sahara',
        preset: 'false-color',
        stretch_max: 4500,
        gamma: 1.75,
      },
    }, '2026-12-04', 'False colour Eye of the Sahara, max 4500, gamma 1.75');
    expect(sahara.preset).toBe('false-color');
    expect(sahara.vmin).toBeNull();
    expect(sahara.vmax).toBe(4500);
    expect(sahara.gamma).toBe(1.75);

    const clamped = parseMagicAiResponse({
      response: {
        place: 'Barossa Valley',
        preset: 'ndvi',
        stretch_min: 0.8,
        stretch_max: -0.2,
        gamma: 5,
      },
    }, '2026-12-04', 'NDVI over Barossa Valley');
    expect(clamped.vmin).toBe(-0.2);
    expect(clamped.vmax).toBe(0.8);
    expect(clamped.gamma).toBe(2);
  });

  it('keeps explicit index over model preset and defaults plain views to true-color', () => {
    const res = { response: { place: 'Hobart', preset: 'true-color' } };
    const parsed = parseMagicAiResponse(res, '2026-12-04', 'Most recent clear view over Hobart');
    expect(parsed.preset).toBe('true-color');
    expect(parsed.cloudCoverMax).toBeNull();

    const baRes = { response: { place: 'Ba River, Fiji', preset: 'mndwi' } };
    expect(parseMagicAiResponse(baRes, '2026-12-04', 'NDVI over the Ba River, Fiji last month').preset).toBe('ndvi');
  });

  it('expands a single-day extraction into a ±7 day Sentinel-2 revisit window and clamps to today', () => {
    const res = {
      response: {
        place: 'Hobart',
        date_from: '2026-12-02',
        date_to: '2026-12-02',
        preset: 'true-color',
      },
    };
    const parsed = parseMagicAiResponse(res, '2026-12-04', 'Hobart on Dec 2');
    expect(parsed.dateFrom).toBe('2026-11-25');
    expect(parsed.dateTo).toBe('2026-12-04');
  });

  it('swaps inverted dates, clamps pre-Sentinel-2 dates, clamps cloud %, and falls back to query text for preset', () => {
    const res = {
      response: {
        place: 'Blue Mountains',
        date_from: '2020-02-01',
        date_to: '2010-01-01',
        max_cloud_cover: 140,
        preset: 'true-color',
      },
    };
    const parsed = parseMagicAiResponse(res, '2026-12-04', 'wildfire scar in Blue Mountains');
    expect(parsed).toEqual({
      place: 'Blue Mountains',
      dateFrom: SENTINEL2_MIN_DATE,
      dateTo: '2020-02-01',
      cloudCoverMax: 100,
      preset: 'nbr',
      vmin: null,
      vmax: null,
      gamma: null,
    });
  });

  it('expands one-sided date_from (±14d) or date_to (-30d)', () => {
    const fromOnly = parseMagicAiResponse({
      response: { date_from: '2026-10-15', preset: 'true-color' },
    }, '2026-12-04');
    expect(fromOnly.dateFrom).toBe('2026-10-01');
    expect(fromOnly.dateTo).toBe('2026-10-29');

    const toOnly = parseMagicAiResponse({
      response: { date_to: '2026-10-31', preset: 'true-color' },
    }, '2026-12-04');
    expect(toOnly.dateFrom).toBe('2026-10-01');
    expect(toOnly.dateTo).toBe('2026-10-31');
  });
});

describe('pickBestDay', () => {
  const mk = (day, coverage, meanCloud, count = 1) => ({
    day,
    coverage,
    meanCloud,
    renderItems: Array.from({ length: count }, (_, i) => ({ id: `${day}-${i}` })),
  });

  it('strictly prefers 100%-cover days with lowest cloud cover and breaks ties by most recent day', () => {
    const res = pickBestDay([
      mk('2026-11-28', 65, 0.1),    // clearer, but incomplete cover
      mk('2026-11-20', 100, 4.0),   // 100% cover, 4% cloud
      mk('2026-11-25', 99.8, 4.0),  // 100% cover tie, more recent -> winner
      mk('2026-11-22', 100, 12.0),  // 100% cover, cloudier
    ]);
    expect(res.isFullCover).toBe(true);
    expect(res.group.day).toBe('2026-11-25');
  });

  it('falls back deterministically to the clearest day within 5% of maximum coverage regardless of input order', () => {
    const candidates = [
      mk('2026-11-10', 82, 1.0),  // 8% below max (90%) -> excluded from top cover band
      mk('2026-11-15', 90, 18.0), // max cover
      mk('2026-11-18', 86, 3.0),  // within 5% of 90%, clearest -> winner
    ];
    expect(pickBestDay(candidates)).toMatchObject({ isFullCover: false, group: { day: '2026-11-18' } });
    expect(pickBestDay([...candidates].reverse())).toMatchObject({ isFullCover: false, group: { day: '2026-11-18' } });
  });

  it('returns null for empty or unusable groups', () => {
    expect(pickBestDay([])).toBeNull();
    expect(pickBestDay([mk('2026-11-01', 100, 0, 0)])).toBeNull();
  });
});

describe('fitBoxUnderLimit', () => {
  it('keeps a normal city bbox unchanged', () => {
    const hobart = [147.2, -42.95, 147.42, -42.8];
    const fitted = fitBoxUnderLimit(hobart);
    fitted.forEach((v, i) => expect(v).toBeCloseTo(hobart[i], 6));
  });

  it('shrinks huge country/state bboxes symmetrically around the centre under maxKm2', () => {
    const australia = [113, -44, 154, -10];
    const [w, s, e, n] = fitBoxUnderLimit(australia, { maxKm2: 2500 });
    const midLng = (w + e) / 2;
    const midLat = (s + n) / 2;
    expect(midLng).toBeCloseTo((113 + 154) / 2, 4);
    expect(midLat).toBeCloseTo((-44 + -10) / 2, 4);
    const cosLat = Math.cos((midLat * Math.PI) / 180);
    const areaKm2 = ((n - s) * 111.32) * ((e - w) * 111.32 * cosLat);
    expect(areaKm2).toBeLessThanOrEqual(2505);
  });

  it('pads tiny point landmarks to at least minSpanDeg', () => {
    const [w, s, e, n] = fitBoxUnderLimit([147.32, -42.88, 147.32, -42.88], { minSpanDeg: 0.06 });
    expect(e - w).toBeCloseTo(0.06, 5);
    expect(n - s).toBeCloseTo(0.06, 5);
  });
});

describe('hasMagicDismissedCookie', () => {
  it('detects the dismissed cookie cleanly across cookie strings', () => {
    expect(hasMagicDismissedCookie('')).toBe(false);
    expect(hasMagicDismissedCookie(`${MAGIC_DISMISSED_COOKIE}=0`)).toBe(false);
    expect(hasMagicDismissedCookie(`other=1; ${MAGIC_DISMISSED_COOKIE}=1; theme=dark`)).toBe(true);
    expect(hasMagicDismissedCookie(`${MAGIC_DISMISSED_COOKIE}=1`)).toBe(true);
  });
});

describe('buildMagicFeedbackHref', () => {
  it('builds a mailto link to cogniscient@auspatious.com with optional query and status', () => {
    const bare = buildMagicFeedbackHref();
    expect(bare).toContain(`mailto:${MAGIC_FEEDBACK_EMAIL}?`);
    expect(bare).toContain('subject=Cogniscient%20Magic%20Search%20feedback');
    expect(bare).not.toContain('Search%3A');

    const withContext = buildMagicFeedbackHref({
      query: 'Clear Hobart last month',
      status: 'Magic search failed',
    });
    expect(withContext).toContain('Search%3A%20Clear%20Hobart%20last%20month');
    expect(withContext).toContain('Status%3A%20Magic%20search%20failed');
  });
});

describe('MAGIC_PLACEHOLDER & MAGIC_EXAMPLES', () => {
  it('uses the Noumea September 2019 water index example as placeholder and includes San Francisco Bay water last year in chips', () => {
    expect(MAGIC_PLACEHOLDER).toBe('e.g. Water index over Noumea in September 2019');
    expect(MAGIC_EXAMPLES).not.toContain('Water index over Noumea in September 2019');
    expect(MAGIC_EXAMPLES).toContain('Show me the water over San Francisco Bay last year');
  });
});

describe('worker POST /api/magic-search', () => {
  const prodEndpoint = 'https://cogniscient.auspatious.com/api/magic-search';
  let cacheStore;
  let originalCaches;

  beforeEach(() => {
    cacheStore = new Map();
    originalCaches = globalThis.caches;
    globalThis.caches = {
      default: {
        match: vi.fn(async (req) => cacheStore.get(req.url)?.clone() ?? undefined),
        put: vi.fn(async (req, res) => { cacheStore.set(req.url, res.clone()); }),
      },
    };
  });

  afterEach(() => {
    globalThis.caches = originalCaches;
  });

  function makeEnv(overrides = {}) {
    return {
      AI: {
        run: vi.fn(async () => ({
          response: {
            place: 'Hobart',
            date_from: '2026-11-01',
            date_to: '2026-11-30',
            max_cloud_cover: 10,
            preset: 'ndvi',
          },
        })),
      },
      MAGIC_IP_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
      MAGIC_GLOBAL_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
      ASSETS: { fetch: vi.fn() },
      ...overrides,
    };
  }

  function makeCtx() {
    const pending = [];
    return {
      waitUntil: (p) => pending.push(p),
      flush: () => Promise.all(pending),
    };
  }

  it('rejects non-POST methods with 405 and disallowed origins with 403', async () => {
    const env = makeEnv();
    const ctx = makeCtx();

    const getRes = await worker.fetch(makeReq(prodEndpoint, { method: 'GET', origin: 'https://cogniscient.auspatious.com' }), env, ctx);
    expect(getRes.status).toBe(405);

    const badOriginRes = await worker.fetch(makeReq(prodEndpoint, { origin: 'https://evil.example', body: { query: 'Hobart' } }), env, ctx);
    expect(badOriginRes.status).toBe(403);
    expect(badOriginRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(env.AI.run).not.toHaveBeenCalled();
  });

  it('enforces per-IP and global rate limits with 429 before calling AI', async () => {
    const ctx = makeCtx();

    const ipLimitedEnv = makeEnv({ MAGIC_IP_LIMITER: { limit: vi.fn(async () => ({ success: false })) } });
    const res1 = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
      body: { query: 'Hobart' },
    }), ipLimitedEnv, ctx);
    expect(res1.status).toBe(429);
    expect(ipLimitedEnv.AI.run).not.toHaveBeenCalled();

    const globalLimitedEnv = makeEnv({ MAGIC_GLOBAL_LIMITER: { limit: vi.fn(async () => ({ success: false })) } });
    const res2 = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
      body: { query: 'Hobart' },
    }), globalLimitedEnv, ctx);
    expect(res2.status).toBe(429);
    expect(globalLimitedEnv.AI.run).not.toHaveBeenCalled();
  });

  it('validates empty and overly long queries with 400', async () => {
    const env = makeEnv();
    const ctx = makeCtx();

    const emptyRes = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      body: { query: '   ' },
    }), env, ctx);
    expect(emptyRes.status).toBe(400);

    const longRes = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      body: { query: 'a'.repeat(MAX_MAGIC_QUERY_LEN + 1) },
    }), env, ctx);
    expect(longRes.status).toBe(400);
  });

  it('runs Llama 3.3 70B JSON Mode, returns parsed intent, and serves repeat queries from edge cache', async () => {
    const env = makeEnv();
    const ctx = makeCtx();

    const res1 = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
      body: { query: 'Clear NDVI of Hobart last month', today: '2026-12-04' },
    }), env, ctx);
    await ctx.flush();

    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-magic-cache')).toBe('MISS');
    expect(res1.headers.get('access-control-allow-origin')).toBeNull();
    expect(await res1.json()).toEqual({
      place: 'Hobart',
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
      cloudCoverMax: 10,
      preset: 'ndvi',
      vmin: null,
      vmax: null,
      gamma: null,
    });
    expect(env.AI.run).toHaveBeenCalledTimes(1);
    expect(env.AI.run.mock.calls[0][0]).toBe(MAGIC_AI_MODEL);

    // Repeat with different casing/spacing -> edge cache HIT, no second AI call.
    const res2 = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
      body: { query: '  clear   ndvi of hobart last month ', today: '2026-12-04' },
    }), env, ctx);
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-magic-cache')).toBe('HIT');
    expect(env.AI.run).toHaveBeenCalledTimes(1);
  });

  it('retries once with json_object mode when json_schema mode fails', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("JSON Mode couldn't be met"))
      .mockResolvedValueOnce({
        response: JSON.stringify({
          place: 'San Francisco Bay',
          date_from: '2025-01-01',
          date_to: '2025-12-31',
          preset: 'mndwi',
        }),
      });
    const env = makeEnv({ AI: { run } });
    const ctx = makeCtx();

    const res = await worker.fetch(makeReq(prodEndpoint, {
      origin: 'https://cogniscient.auspatious.com',
      secFetchSite: 'same-origin',
      body: { query: 'Show me the water over San Francisco Bay last year', today: '2026-12-04' },
    }), env, ctx);
    await ctx.flush();

    expect(res.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1].response_format).toEqual({ type: 'json_object' });
    expect(await res.json()).toEqual({
      place: 'San Francisco Bay',
      dateFrom: '2025-01-01',
      dateTo: '2025-12-31',
      cloudCoverMax: null,
      preset: 'mndwi',
      vmin: null,
      vmax: null,
      gamma: null,
    });
  });
});
