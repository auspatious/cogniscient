import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CLAIRIC_MODEL,
  MAGIC_PRESETS,
  MAX_MAGIC_QUERY_LEN,
  SENTINEL2_MIN_DATE,
  isAllowedMagicOrigin,
  buildClairicPayload,
  normalizePresetId,
  mapExplicitPreset,
  placeQueryVariants,
  narrowDateWindow,
  parseClairicResponse,
  pickBestDay,
  fitBoxUnderLimit,
  formatMagicPlanLabel,
  formatNearestDayNotice,
  resolveMagicSearch,
} from '../src/magic.js';
import { SELECTABLE_PRESET_IDS, vizRangesForPreset } from '../src/presets.js';
import {
  MAGIC_DISMISSED_COOKIE,
  MAGIC_EXAMPLES,
  MAGIC_FEEDBACK_EMAIL,
  MAGIC_PLACEHOLDER,
  hasMagicDismissedCookie,
  setMagicDismissedCookie,
  shouldAutoOpenMagicSearch,
  createMagicSearch,
  buildMagicFeedbackHref,
} from '../src/ui/magic-search.js';
import { parseParams } from '../src/url-state.js';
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

describe('buildClairicPayload', () => {
  it('keeps state to the raw query, sets reference_date, anchors relative examples, and uses a single text field + enum preset', () => {
    const payload = buildClairicPayload('Show me the water over San Francisco Bay in June 2023', '2026-12-04');
    expect(payload.model).toBe('clairic');
    expect(payload.reference_date).toBe('2026-12-04');
    // Never plant todayIso inside `state`, or Clairic echoes today's date on relative phrases.
    expect(payload.state).toBe('Show me the water over San Francisco Bay in June 2023');
    expect(payload.state).not.toContain('2026-12-04');
    expect(Object.keys(payload.fields)).toEqual([
      'place',
      'date_from',
      'date_to',
      'max_cloud_cover',
      'preset',
      'stretch_min',
      'stretch_max',
      'gamma',
    ]);
    // Only one `text` field (`place`) so Clairic resolves everything in 2 passes.
    const textFields = Object.entries(payload.fields).filter(([, spec]) => spec.type === 'text');
    expect(textFields.map(([k]) => k)).toEqual(['place']);
    expect(payload.fields.preset.type).toBe('enum');
    expect(payload.fields.preset.enum).toEqual(SELECTABLE_PRESET_IDS);
    expect(MAGIC_PRESETS).toEqual(SELECTABLE_PRESET_IDS);
    expect(vizRangesForPreset('ndvi').vmin).toEqual([-1, 1, 0.01]);
    expect(vizRangesForPreset('false-color').vmin).toEqual([0, 15000, 50]);
    expect(payload.fields.date_from.type).toBe('date');
    expect(payload.fields.date_from.instructions).toContain('"today" -> 2026-12-04');
    expect(payload.fields.date_to.instructions).toContain('"today" -> 2026-12-04');
    expect(payload.fields.date_from.instructions).toContain('"yesterday" -> 2026-12-03');
    expect(payload.fields.date_to.instructions).toContain('"yesterday" -> 2026-12-03');
    expect(payload.fields.date_from.instructions).toContain('"last week" -> 2026-11-27');
    expect(payload.fields.date_to.instructions).toContain('"last week" -> 2026-12-04');
    expect(payload.fields.date_from.instructions).toContain('"June 2023" -> 2023-06-01');
    expect(payload.fields.date_to.instructions).toContain('"June 2023" -> 2023-06-30');
    expect(payload.fields.date_from.instructions).toContain('"last July" -> 2026-07-01');
    expect(payload.fields.date_to.instructions).toContain('"last July" -> 2026-07-31');
    expect(payload.fields.max_cloud_cover.type).toBe('number');

    // Before July, "last July" anchors to the previous calendar year.
    const aprilPayload = buildClairicPayload('Mauritius last july', '2026-04-10');
    expect(aprilPayload.fields.date_from.instructions).toContain('"last July" -> 2025-07-01');
    expect(aprilPayload.fields.date_to.instructions).toContain('"last July" -> 2025-07-31');
  });
});

describe('normalizePresetId & mapExplicitPreset', () => {
  it('validates Clairic enum preset IDs and explicit spectral index names without matching bare place words', () => {
    expect(normalizePresetId('mndwi')).toBe('mndwi');
    expect(normalizePresetId('true-color')).toBe('true-color');
    expect(normalizePresetId('NBR')).toBe('nbr');
    expect(normalizePresetId('false colour infrared')).toBe('false-color');
    expect(normalizePresetId('Hobart Tasmania')).toBeNull();
    expect(normalizePresetId(null)).toBeNull();

    expect(mapExplicitPreset('NDVI over the Ba River, Fiji last month')).toBe('ndvi');
    expect(mapExplicitPreset('Water index over Noumea in September 2019')).toBe('mndwi');
    expect(mapExplicitPreset('NDWI water index over Noumea')).toBe('ndwi');
    expect(mapExplicitPreset('False colour over the Eye of the Sahara')).toBe('false-color');
    expect(mapExplicitPreset('burn scar after bushfire')).toBe('nbr');
    // Plain geographic names without an analysis word must not trigger a non-RGB preset.
    expect(mapExplicitPreset('Most recent clear view over Hobart')).toBeNull();
    expect(mapExplicitPreset('Clear view of Ba River, Fiji')).toBeNull();
    expect(mapExplicitPreset('New York City last week')).toBeNull();
    expect(mapExplicitPreset('Sydney Harbour yesterday')).toBeNull();
  });
});

describe('placeQueryVariants', () => {
  it('normalizes leading and internal prepositions without mangling "of"', () => {
    expect(placeQueryVariants('the Ba river in Fiji')).toEqual([
      'Ba river, Fiji',
      'the Ba river in Fiji',
      'Ba river in Fiji',
    ]);
    expect(placeQueryVariants('near Los Angeles')).toEqual([
      'Los Angeles',
      'near Los Angeles',
    ]);
    expect(placeQueryVariants('around Tokyo Bay')).toEqual([
      'Tokyo Bay',
      'around Tokyo Bay',
    ]);
    expect(placeQueryVariants('Eye of the Sahara')).toEqual(['Eye of the Sahara']);
    expect(placeQueryVariants('Hobart')).toEqual(['Hobart']);
  });
});

describe('formatMagicPlanLabel & resolveMagicSearch', () => {
  it('formats concise human-readable plan labels for single days, months, years, default 30-day windows, and presets', () => {
    expect(formatMagicPlanLabel({
      label: 'Brisbane',
      dateFrom: '2026-12-04',
      dateTo: '2026-12-04',
      preset: 'true-color',
    })).toBe('Brisbane · 2026-12-04');

    expect(formatMagicPlanLabel({
      label: 'San Francisco Bay',
      dateFrom: '2023-06-01',
      dateTo: '2023-06-30',
      preset: 'mndwi',
    })).toBe('San Francisco Bay · Jun 2023 · MNDWI');

    expect(formatMagicPlanLabel({
      label: 'Hobart',
      dateFrom: '2026-11-04',
      dateTo: '2026-12-04',
      isDefaultDates: true,
      preset: 'true-color',
    })).toBe('Hobart · last 30 days');

    expect(formatMagicPlanLabel({
      label: 'Eye of the Sahara',
      dateFrom: '2026-11-04',
      dateTo: '2026-12-04',
      isDefaultDates: true,
      preset: 'false-color',
      cloudCoverMax: 15,
    })).toBe('Eye of the Sahara · last 30 days · ≤15% cloud · False colour');
  });

  it('runs a single STAC search for normal ranges and reports the parsed plan in onStatus', async () => {
    const statuses = [];
    const searchItems = vi.fn(async () => [
      { id: 's1', properties: { datetime: '2023-06-14T18:00:00Z', 'eo:cloud_cover': 2 } },
      { id: 's2', properties: { datetime: '2023-06-19T18:00:00Z', 'eo:cloud_cover': 40 } },
    ]);
    const result = await resolveMagicSearch({
      query: 'Show me the water over San Francisco Bay in June 2023',
      today: '2026-12-04',
      defaultDates: { dateFrom: '2026-11-04', dateTo: '2026-12-04' },
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({
        place: 'San Francisco Bay',
        dateFrom: '2023-06-01',
        dateTo: '2023-06-30',
        cloudCoverMax: null,
        preset: 'mndwi',
        vmin: null,
        vmax: null,
        gamma: null,
      }),
      searchPlaces: async () => [{ title: 'San Francisco Bay', bbox: [-122.5, 37.5, -122.0, 38.0] }],
      searchItems,
      filterItemsByCloud: (items) => items,
      groupByDay: (items) => items.map((it) => ({
        day: it.properties.datetime.slice(0, 10),
        items: [it],
        renderItems: [it],
        meanCloud: it.properties['eo:cloud_cover'],
        coverage: 100,
      })),
      onStatus: (msg) => statuses.push(msg),
    });

    expect(searchItems).toHaveBeenCalledTimes(1);
    expect(result.isWideRange).toBe(false);
    expect(result.dateFrom).toBe('2023-06-01');
    expect(result.dateTo).toBe('2023-06-30');
    expect(result.preset).toBe('mndwi');
    expect(result.best.day).toBe('2023-06-14');
    expect(statuses).toContain('Searching San Francisco Bay · Jun 2023 · MNDWI…');
  });

  it('uses a clear-sky pass + unfiltered fallback and narrows the committed window for wide (>60d) ranges', async () => {
    const searchItems = vi.fn()
      .mockResolvedValueOnce([
        // Clear-sky pass has only partial 50% cover -> triggers fallback.
        { id: 'p1', properties: { datetime: '2025-08-10T18:00:00Z', 'eo:cloud_cover': 5 }, _cov: 50 },
      ])
      .mockResolvedValueOnce([
        { id: 'f1', properties: { datetime: '2025-07-15T18:00:00Z', 'eo:cloud_cover': 25 }, _cov: 100 },
        { id: 'f2', properties: { datetime: '2025-02-01T18:00:00Z', 'eo:cloud_cover': 40 }, _cov: 100 },
      ]);

    const result = await resolveMagicSearch({
      query: 'Hobart in 2025',
      today: '2026-12-04',
      defaultDates: { dateFrom: '2026-11-04', dateTo: '2026-12-04' },
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({
        place: 'Hobart',
        dateFrom: '2025-01-01',
        dateTo: '2025-12-31',
        cloudCoverMax: null,
        preset: 'true-color',
        vmin: null,
        vmax: null,
        gamma: null,
      }),
      searchPlaces: async () => [{ title: 'Hobart', bbox: [147.2, -42.95, 147.42, -42.8] }],
      searchItems,
      filterItemsByCloud: (items) => items,
      groupByDay: (items) => items.map((it) => ({
        day: it.properties.datetime.slice(0, 10),
        items: [it],
        renderItems: [it],
        meanCloud: it.properties['eo:cloud_cover'],
        coverage: it._cov,
      })),
    });

    expect(searchItems).toHaveBeenCalledTimes(2);
    expect(searchItems.mock.calls[0][0].cloudCoverMax).toBe(20);
    expect(searchItems.mock.calls[1][0].cloudCoverMax).toBeUndefined();
    expect(result.isWideRange).toBe(true);
    expect(result.best.day).toBe('2025-07-15');
    expect(result.dateFrom).toBe('2025-06-30');
    expect(result.dateTo).toBe('2025-07-30');
    expect(result.allItems.map((i) => i.id)).toEqual(['f1']);
  });

  it('rejects pre-Sentinel-2 and future ranges with clear errors and returns null when aborted', async () => {
    await expect(resolveMagicSearch({
      query: 'Hobart 2010',
      today: '2026-12-04',
      defaultDates: { dateFrom: '2026-11-04', dateTo: '2026-12-04' },
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({ place: 'Hobart', dateFrom: '2010-01-01', dateTo: '2010-01-31', preset: 'true-color' }),
      searchPlaces: vi.fn(),
      searchItems: vi.fn(),
      filterItemsByCloud: (x) => x,
      groupByDay: () => [],
    })).rejects.toThrow(/2015-06-23/);

    const ac = new AbortController();
    const aborted = await resolveMagicSearch({
      query: 'Hobart',
      today: '2026-12-04',
      defaultDates: { dateFrom: '2026-11-04', dateTo: '2026-12-04' },
      collection: 'sentinel-2-l2a',
      signal: ac.signal,
      fetchIntent: async () => {
        ac.abort();
        return { place: 'Hobart', preset: 'true-color' };
      },
      searchPlaces: vi.fn(),
      searchItems: vi.fn(),
      filterItemsByCloud: (x) => x,
      groupByDay: () => [],
    });
    expect(aborted).toBeNull();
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

describe('parseClairicResponse', () => {
  it('extracts confident fields, ignores null-probable fields, and defaults preset to true-color RGB', () => {
    const res = {
      answers: {
        place: { value: '  Barossa Valley  ', p_null: 0.02 },
        date_from: { value: '2026-11-01', p_null: 0.1 },
        date_to: { value: '2026-11-30', p_null: 0.1 },
        max_cloud_cover: { value: 15, p_null: 0.2 },
        preset: { value: 'ndvi', p_null: 0.75 },
      },
    };
    const parsed = parseClairicResponse(res, '2026-12-04', 'Barossa Valley in November');
    expect(parsed).toEqual({
      place: 'Barossa Valley',
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
      cloudCoverMax: 15,
      preset: 'true-color',
      vmin: null,
      vmax: null,
      gamma: null,
    });
  });

  it('extracts enum preset for natural-language water queries like San Francisco Bay in June 2023', () => {
    const res = {
      answers: {
        place: { value: 'San Francisco Bay', p_null: 0.01 },
        date_from: { value: '2023-06-01', p_null: 0.02 },
        date_to: { value: '2023-06-30', p_null: 0.02 },
        preset: { value: 'mndwi', p_null: 0.03 },
      },
    };
    expect(parseClairicResponse(res, '2026-12-04', 'Show me the water over San Francisco Bay in June 2023')).toEqual({
      place: 'San Francisco Bay',
      dateFrom: '2023-06-01',
      dateTo: '2023-06-30',
      cloudCoverMax: null,
      preset: 'mndwi',
      vmin: null,
      vmax: null,
      gamma: null,
    });
  });

  it('preserves wholly pre-Sentinel-2 or future ranges and drops invalid calendar dates', () => {
    const preS2 = parseClairicResponse({
      answers: {
        place: { value: 'Hobart', p_null: 0.01 },
        date_from: { value: '2010-01-01', p_null: 0.05 },
        date_to: { value: '2010-01-31', p_null: 0.05 },
      },
    }, '2026-12-04', 'Hobart in Jan 2010');
    expect(preS2.dateFrom).toBe('2010-01-01');
    expect(preS2.dateTo).toBe('2010-01-31');

    const future = parseClairicResponse({
      answers: {
        place: { value: 'Snowbird, Utah', p_null: 0.01 },
        date_from: { value: '2026-10-01', p_null: 0.05 },
        date_to: { value: '2026-10-31', p_null: 0.05 },
      },
    }, '2026-04-10', 'Snowbird, Utah in October this year');
    expect(future.dateFrom).toBe('2026-10-01');
    expect(future.dateTo).toBe('2026-10-31');

    const invalidCal = parseClairicResponse({
      answers: {
        place: { value: 'Hobart', p_null: 0.01 },
        date_from: { value: '2026-02-30', p_null: 0.05 },
        date_to: { value: '2026-02-31', p_null: 0.05 },
      },
    }, '2026-12-04', 'Hobart');
    expect(invalidCal.dateFrom).toBeNull();
    expect(invalidCal.dateTo).toBeNull();
  });

  it('ignores echoed today date from Clairic unless the user explicitly asked for today or that exact date', () => {
    const res = {
      answers: {
        place: { value: 'Mauritius', p_null: 0.01 },
        date_from: { value: '2026-12-04', p_null: 0.2 },
        date_to: { value: '2026-12-04', p_null: 0.2 },
      },
    };
    expect(parseClairicResponse(res, '2026-12-04', 'Most recent clear view over Hobart')).toMatchObject({
      dateFrom: null,
      dateTo: null,
    });
    expect(parseClairicResponse(res, '2026-12-04', 'Mauritius last july')).toMatchObject({
      dateFrom: null,
      dateTo: null,
    });

    // Explicit "today", "this morning", or the exact ISO date preserves the single target day.
    expect(parseClairicResponse(res, '2026-12-04', 'Brisbane today')).toMatchObject({
      dateFrom: '2026-12-04',
      dateTo: '2026-12-04',
    });
    expect(parseClairicResponse(res, '2026-12-04', 'Brisbane this morning')).toMatchObject({
      dateFrom: '2026-12-04',
      dateTo: '2026-12-04',
    });
    expect(parseClairicResponse(res, '2026-12-04', 'Mauritius 2026-12-04')).toMatchObject({
      dateFrom: '2026-12-04',
      dateTo: '2026-12-04',
    });
  });

  it('extracts and snaps stretch_min, stretch_max, and gamma to slider ranges', () => {
    const sahara = parseClairicResponse({
      answers: {
        place: { value: 'Eye of the Sahara', p_null: 0.01 },
        preset: { value: 'false-color', p_null: 0.02 },
        stretch_max: { value: 4500, p_null: 0.03 },
        gamma: { value: 1.75, p_null: 0.04 },
      },
    }, '2026-12-04', 'False colour Eye of the Sahara, max 4500, gamma 1.75');
    expect(sahara.preset).toBe('false-color');
    expect(sahara.vmin).toBeNull();
    expect(sahara.vmax).toBe(4500);
    expect(sahara.gamma).toBe(1.75);

    const clamped = parseClairicResponse({
      answers: {
        place: { value: 'Barossa Valley', p_null: 0.01 },
        preset: { value: 'ndvi', p_null: 0.02 },
        stretch_min: { value: 0.8, p_null: 0.05 },
        stretch_max: { value: -0.2, p_null: 0.05 },
        gamma: { value: 5, p_null: 0.05 },
      },
    }, '2026-12-04', 'NDVI over Barossa Valley');
    expect(clamped.vmin).toBe(-0.2);
    expect(clamped.vmax).toBe(0.8);
    expect(clamped.gamma).toBe(2);
  });

  it('keeps explicit index over model preset and defaults plain views to true-color', () => {
    const res = { answers: { place: { value: 'Hobart', p_null: 0.01 } } };
    const parsed = parseClairicResponse(res, '2026-12-04', 'Most recent clear view over Hobart');
    expect(parsed.preset).toBe('true-color');
    expect(parsed.cloudCoverMax).toBeNull();

    const baRes = {
      answers: {
        place: { value: 'Ba River, Fiji', p_null: 0.01 },
        preset: { value: 'mndwi', p_null: 0.05 },
      },
    };
    expect(parseClairicResponse(baRes, '2026-12-04', 'NDVI over the Ba River, Fiji last month').preset).toBe('ndvi');
  });

  it('preserves single-day extractions verbatim so resolveMagicSearch can prioritise that exact day', () => {
    const res = {
      answers: {
        place: { value: 'New York', p_null: 0.01 },
        date_from: { value: '2026-12-03', p_null: 0.05 },
        date_to: { value: '2026-12-03', p_null: 0.05 },
      },
    };
    const parsed = parseClairicResponse(res, '2026-12-04', 'New York yesterday');
    expect(parsed.dateFrom).toBe('2026-12-03');
    expect(parsed.dateTo).toBe('2026-12-03');
  });

  it('swaps inverted dates, clamps pre-Sentinel-2 dates, clamps cloud %, and falls back to query text for preset', () => {
    const res = {
      answers: {
        place: { value: 'Blue Mountains', p_null: 0.01 },
        date_from: { value: '2020-02-01', p_null: 0.1 },
        date_to: { value: '2010-01-01', p_null: 0.1 },
        max_cloud_cover: { value: 140, p_null: 0.1 },
      },
    };
    const parsed = parseClairicResponse(res, '2026-12-04', 'wildfire scar in Blue Mountains');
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

  it('keeps lone date_from as a single day unless open-ended ("since"/"after"), and expands date_to (-30d)', () => {
    const singleFromOnly = parseClairicResponse({
      answers: { date_from: { value: '2026-10-15', p_null: 0.05 } },
    }, '2026-12-04', 'Hobart on Oct 15');
    expect(singleFromOnly.dateFrom).toBe('2026-10-15');
    expect(singleFromOnly.dateTo).toBe('2026-10-15');

    const sinceFromOnly = parseClairicResponse({
      answers: { date_from: { value: '2026-10-15', p_null: 0.05 } },
    }, '2026-12-04', 'Hobart since Oct 15');
    expect(sinceFromOnly.dateFrom).toBe('2026-10-15');
    expect(sinceFromOnly.dateTo).toBe('2026-12-04');

    const toOnly = parseClairicResponse({
      answers: { date_to: { value: '2026-10-31', p_null: 0.05 } },
    }, '2026-12-04');
    expect(toOnly.dateFrom).toBe('2026-10-01');
    expect(toOnly.dateTo).toBe('2026-10-31');
  });
});

describe('pickBestDay & formatNearestDayNotice', () => {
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

  it('for single-day targetDay queries, prefers exact day even when cloudier, else nearest full-cover pass', () => {
    const withExact = [
      mk('2026-11-28', 100, 1.0),  // 5 days earlier, super clear
      mk('2026-12-03', 100, 42.0), // exact targetDay, cloudier -> still wins!
    ];
    expect(pickBestDay(withExact, { targetDay: '2026-12-03' })).toMatchObject({
      isFullCover: true,
      isExactDay: true,
      group: { day: '2026-12-03' },
    });

    const withoutExact = [
      mk('2026-11-26', 100, 1.0),  // 7 days earlier, very clear
      mk('2026-12-01', 100, 18.0), // 2 days earlier -> nearest full-cover pass!
      mk('2026-12-02', 45, 5.0),   // 1 day earlier, partial cover -> skipped for full-cover pass
    ];
    expect(pickBestDay(withoutExact, { targetDay: '2026-12-03' })).toMatchObject({
      isFullCover: true,
      isExactDay: false,
      group: { day: '2026-12-01' },
    });

    // Equal-distance tie breaks by lower cloud cover, then more recent day.
    const equidistant = [
      mk('2023-06-12', 100, 5.0),  // 2 days earlier, clearer -> winner
      mk('2023-06-16', 100, 22.0), // 2 days later, cloudier
    ];
    expect(pickBestDay(equidistant, { targetDay: '2023-06-14' })).toMatchObject({
      isFullCover: true,
      isExactDay: false,
      group: { day: '2023-06-12' },
    });
  });

  it('formats nearest-day notices accurately and returns null on exact matches', () => {
    expect(formatNearestDayNotice('2026-12-03', '2026-12-03')).toBeNull();
    expect(formatNearestDayNotice('2026-12-04', '2026-12-03')).toBe(
      'No Sentinel-2 pass on 2026-12-04 — showing nearest pass from 2026-12-03 (1 day earlier).',
    );
    expect(formatNearestDayNotice('2026-12-04', '2026-12-01')).toBe(
      'No Sentinel-2 pass on 2026-12-04 — showing nearest pass from 2026-12-01 (3 days earlier).',
    );
    expect(formatNearestDayNotice('2026-12-03', '2026-12-04')).toBe(
      'No Sentinel-2 pass on 2026-12-03 — showing nearest pass from 2026-12-04 (1 day later).',
    );
  });

  it('returns null for empty or unusable groups', () => {
    expect(pickBestDay([])).toBeNull();
    expect(pickBestDay([mk('2026-11-01', 100, 0, 0)])).toBeNull();
  });
});

describe('single-day Magic Search resolution', () => {
  const defaultDates = { dateFrom: '2026-11-04', dateTo: '2026-12-04' };
  const mkItem = (id, day, cloud, cov = 100) => ({
    id,
    properties: { datetime: `${day}T00:05:00Z`, 'eo:cloud_cover': cloud },
    _cov: cov,
  });
  const groupMock = (items) => items.map((it) => ({
    day: it.properties.datetime.slice(0, 10),
    items: [it],
    renderItems: [it],
    meanCloud: it.properties['eo:cloud_cover'],
    coverage: it._cov,
  }));

  it('loads the exact day for "New York yesterday" even when an earlier day is clearer', async () => {
    const searchItems = vi.fn(async () => [
      mkItem('ny-old', '2026-11-28', 2),
      mkItem('ny-yest', '2026-12-03', 38),
    ]);
    const res = await resolveMagicSearch({
      query: 'New York yesterday',
      today: '2026-12-04',
      defaultDates,
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({ place: 'New York', dateFrom: '2026-12-03', dateTo: '2026-12-03', preset: 'true-color' }),
      searchPlaces: async () => [{ title: 'New York', bbox: [-74.1, 40.6, -73.8, 40.9] }],
      searchItems,
      filterItemsByCloud: (x) => x,
      groupByDay: groupMock,
    });

    expect(searchItems).toHaveBeenCalledTimes(1);
    expect(searchItems.mock.calls[0][0].dateFrom).toBe('2026-11-23'); // 10-day lookback near present
    expect(searchItems.mock.calls[0][0].dateTo).toBe('2026-12-04');
    expect(res.targetDay).toBe('2026-12-03');
    expect(res.best.day).toBe('2026-12-03');
    expect(res.isExactDayMatch).toBe(true);
    expect(res.nearestDayNotice).toBeNull();
    expect(res.planLabel).toBe('New York · 2026-12-03');
  });

  it('falls back to the nearest pass with a clear notice for "Brisbane today" when today has no overpass', async () => {
    const searchItems = vi.fn(async () => [
      mkItem('bne-old', '2026-11-26', 1),
      mkItem('bne-near', '2026-12-02', 20),
    ]);
    const res = await resolveMagicSearch({
      query: 'Brisbane today',
      today: '2026-12-04',
      defaultDates,
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({ place: 'Brisbane', dateFrom: '2026-12-04', dateTo: '2026-12-04', preset: 'true-color' }),
      searchPlaces: async () => [{ title: 'Brisbane', bbox: [152.9, -27.6, 153.2, -27.3] }],
      searchItems,
      filterItemsByCloud: (x) => x,
      groupByDay: groupMock,
    });

    expect(searchItems.mock.calls[0][0].dateFrom).toBe('2026-11-24');
    expect(searchItems.mock.calls[0][0].dateTo).toBe('2026-12-05'); // allows UTC+1 pass
    expect(res.best.day).toBe('2026-12-02');
    expect(res.isExactDayMatch).toBe(false);
    expect(res.nearestDayNotice).toBe(
      'No Sentinel-2 pass on 2026-12-04 — showing nearest pass from 2026-12-02 (2 days earlier).',
    );
    // Committed dateTo doesn't needlessly include tomorrow when chosen day is <= today.
    expect(res.dateTo).toBe('2026-12-04');
  });

  it('captures UTC+1 passes for "Brisbane today" when queried from a western-hemisphere timezone', async () => {
    // User in UTC-8 sees localToday = 2026-12-03, while Brisbane's Dec 4 10:30 AM pass is already live at 2026-12-04T00:05Z.
    const searchItems = vi.fn(async () => [
      mkItem('bne-prev', '2026-11-29', 3),
      mkItem('bne-live', '2026-12-04', 15),
    ]);
    const res = await resolveMagicSearch({
      query: 'Brisbane today',
      today: '2026-12-03',
      defaultDates: { dateFrom: '2026-11-03', dateTo: '2026-12-03' },
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => ({ place: 'Brisbane', dateFrom: '2026-12-03', dateTo: '2026-12-03', preset: 'true-color' }),
      searchPlaces: async () => [{ title: 'Brisbane', bbox: [152.9, -27.6, 153.2, -27.3] }],
      searchItems,
      filterItemsByCloud: (x) => x,
      groupByDay: groupMock,
    });

    expect(searchItems.mock.calls[0][0].dateTo).toBe('2026-12-04');
    expect(res.best.day).toBe('2026-12-04');
    expect(res.dateTo).toBe('2026-12-04');
    expect(res.nearestDayNotice).toBe(
      'No Sentinel-2 pass on 2026-12-03 — showing nearest pass from 2026-12-04 (1 day later).',
    );
  });
});

describe('4-persona Magic Search regression suite (Child, Scientist, Mapper, Manager)', () => {
  const TODAY = '2026-12-04';
  const DEFAULT_DATES = { dateFrom: '2026-11-04', dateTo: '2026-12-04' };
  const BBOX = [147.2, -42.95, 147.42, -42.8];

  const CASES = [
    // ── Child / curious explorer ──
    {
      persona: 'child',
      query: 'Brisbane today',
      clairic: { place: 'Brisbane', date_from: '2026-12-04', date_to: '2026-12-04' },
      scenes: [{ day: '2026-12-02', cloud: 10 }, { day: '2026-11-27', cloud: 2 }],
      expect: { preset: 'true-color', bestDay: '2026-12-02', hasNotice: true, planLabel: 'Brisbane · 2026-12-04' },
    },
    {
      persona: 'child',
      query: 'New York yesterday',
      clairic: { place: 'New York', date_from: '2026-12-03', date_to: '2026-12-03' },
      scenes: [{ day: '2026-12-03', cloud: 45 }, { day: '2026-11-28', cloud: 1 }],
      expect: { preset: 'true-color', bestDay: '2026-12-03', hasNotice: false, planLabel: 'New York · 2026-12-03' },
    },
    {
      persona: 'child',
      query: 'Show me the Pyramids',
      clairic: { place: 'Pyramids of Giza' },
      scenes: [{ day: '2026-11-29', cloud: 0 }, { day: '2026-11-24', cloud: 8 }],
      expect: { preset: 'true-color', bestDay: '2026-11-29', hasNotice: false, planLabel: 'Pyramids of Giza · last 30 days' },
    },
    {
      persona: 'child',
      query: 'Show me the water over San Francisco Bay in June 2023',
      clairic: { place: 'San Francisco Bay', date_from: '2023-06-01', date_to: '2023-06-30', preset: 'mndwi' },
      scenes: [{ day: '2023-06-14', cloud: 2 }, { day: '2023-06-19', cloud: 30 }],
      expect: { preset: 'mndwi', bestDay: '2023-06-14', hasNotice: false, planLabel: 'San Francisco Bay · Jun 2023 · MNDWI' },
    },
    {
      persona: 'child',
      query: 'Plants in Costa Rica',
      clairic: { place: 'Costa Rica', preset: 'ndvi' },
      scenes: [{ day: '2026-11-20', cloud: 12 }, { day: '2026-11-25', cloud: 40 }],
      expect: { preset: 'ndvi', bestDay: '2026-11-20', hasNotice: false },
    },
    {
      persona: 'child',
      query: 'Where did the bushfire burn in Blue Mountains in January 2020',
      clairic: { place: 'Blue Mountains', date_from: '2020-01-01', date_to: '2020-01-31' },
      scenes: [{ day: '2020-01-18', cloud: 5 }, { day: '2020-01-08', cloud: 25 }],
      expect: { preset: 'nbr', bestDay: '2020-01-18', hasNotice: false, planLabel: 'Blue Mountains · Jan 2020 · NBR' },
    },

    // ── Scientist / remote-sensing researcher ──
    {
      persona: 'scientist',
      query: 'NDVI over the Ba River, Fiji last month',
      clairic: { place: 'the Ba River in Fiji', date_from: '2026-11-01', date_to: '2026-11-30', preset: 'mndwi' },
      scenes: [{ day: '2026-11-12', cloud: 6 }, { day: '2026-11-22', cloud: 28 }],
      expect: { preset: 'ndvi', bestDay: '2026-11-12', hasNotice: false, planLabel: 'Ba River, Fiji · Nov 2026 · NDVI' },
    },
    {
      persona: 'scientist',
      query: 'NDWI over Lake Eyre in March 2024',
      clairic: { place: 'Lake Eyre', date_from: '2024-03-01', date_to: '2024-03-31', preset: 'mndwi' },
      scenes: [{ day: '2024-03-10', cloud: 0 }, { day: '2024-03-20', cloud: 14 }],
      expect: { preset: 'ndwi', bestDay: '2024-03-10', hasNotice: false },
    },
    {
      persona: 'scientist',
      query: 'NBR burn scar Kangaroo Island February 2020 under 10% clouds',
      clairic: { place: 'Kangaroo Island', date_from: '2020-02-01', date_to: '2020-02-29', max_cloud_cover: 10, preset: 'nbr' },
      scenes: [{ day: '2020-02-11', cloud: 4 }, { day: '2020-02-16', cloud: 22 }],
      expect: { preset: 'nbr', bestDay: '2020-02-11', cloudCoverMax: 10, hasNotice: false },
    },
    {
      persona: 'scientist',
      query: 'NDRE chlorophyll Barossa Valley October 2024',
      clairic: { place: 'Barossa Valley', date_from: '2024-10-01', date_to: '2024-10-31', preset: 'ndre' },
      scenes: [{ day: '2024-10-19', cloud: 3 }],
      expect: { preset: 'ndre', bestDay: '2024-10-19', hasNotice: false },
    },
    {
      persona: 'scientist',
      query: 'NDMI drought moisture Murray-Darling Basin in 2023',
      clairic: { place: 'Murray-Darling Basin', date_from: '2023-01-01', date_to: '2023-12-31', preset: 'ndmi' },
      scenes: [{ day: '2023-08-15', cloud: 2 }, { day: '2023-03-05', cloud: 14 }],
      expect: { preset: 'ndmi', bestDay: '2023-08-15', isWideRange: true, hasNotice: false },
    },
    {
      persona: 'scientist',
      query: 'False colour Eye of the Sahara, max 4500, gamma 1.75',
      clairic: { place: 'Eye of the Sahara', preset: 'false-color', stretch_max: 4500, gamma: 1.75 },
      scenes: [{ day: '2026-11-30', cloud: 0 }],
      expect: { preset: 'false-color', bestDay: '2026-11-30', vmax: 4500, gamma: 1.75, hasNotice: false },
    },
    {
      persona: 'scientist',
      query: 'Single band over Mount Etna on 14 June 2023',
      clairic: { place: 'Mount Etna', date_from: '2023-06-14', date_to: '2023-06-14', preset: 'single' },
      scenes: [{ day: '2023-06-12', cloud: 1 }, { day: '2023-06-14', cloud: 25 }],
      expect: { preset: 'single', bestDay: '2023-06-14', hasNotice: false },
    },

    // ── Mapper / GIS cartographer ──
    {
      persona: 'mapper',
      query: 'Most recent clear view over Hobart',
      clairic: { place: 'Hobart', date_from: '2026-12-04', date_to: '2026-12-04' }, // echoed today must be dropped!
      scenes: [{ day: '2026-11-28', cloud: 3 }, { day: '2026-11-18', cloud: 25 }],
      expect: { preset: 'true-color', bestDay: '2026-11-28', hasNotice: false, planLabel: 'Hobart · last 30 days' },
    },
    {
      persona: 'mapper',
      query: 'Cloud-free Sydney Harbour under 5% clouds',
      clairic: { place: 'Sydney Harbour', max_cloud_cover: 5 },
      scenes: [{ day: '2026-11-21', cloud: 2 }, { day: '2026-11-26', cloud: 12 }],
      expect: { preset: 'true-color', bestDay: '2026-11-21', cloudCoverMax: 5, hasNotice: false },
    },
    {
      persona: 'mapper',
      query: 'Built-up area around Tokyo Bay last month',
      clairic: { place: 'around Tokyo Bay', date_from: '2026-11-01', date_to: '2026-11-30', preset: 'ndbi' },
      scenes: [{ day: '2026-11-15', cloud: 4 }],
      expect: { preset: 'ndbi', bestDay: '2026-11-15', hasNotice: false },
    },
    {
      persona: 'mapper',
      query: 'Mauritius last July',
      clairic: { place: 'Mauritius', date_from: '2026-07-01', date_to: '2026-07-31' },
      scenes: [{ day: '2026-07-17', cloud: 8 }, { day: '2026-07-22', cloud: 35 }],
      expect: { preset: 'true-color', bestDay: '2026-07-17', hasNotice: false, planLabel: 'Mauritius · Jul 2026' },
    },
    {
      persona: 'mapper',
      query: 'Clear view of Paris last week',
      clairic: { place: 'Paris', date_from: '2026-11-27', date_to: '2026-12-04' },
      scenes: [{ day: '2026-11-29', cloud: 9 }, { day: '2026-12-02', cloud: 44 }],
      expect: { preset: 'true-color', bestDay: '2026-11-29', hasNotice: false },
    },

    // ── Manager / operations / decision-maker ──
    {
      persona: 'manager',
      query: 'Flooding in Brisbane yesterday',
      clairic: { place: 'Brisbane', date_from: '2026-12-03', date_to: '2026-12-03', preset: 'mndwi' },
      scenes: [{ day: '2026-12-03', cloud: 60 }, { day: '2026-11-28', cloud: 2 }],
      expect: { preset: 'mndwi', bestDay: '2026-12-03', hasNotice: false, planLabel: 'Brisbane · 2026-12-03 · MNDWI' },
    },
    {
      persona: 'manager',
      query: 'Wildfire damage near Los Angeles in January 2025',
      clairic: { place: 'near Los Angeles', date_from: '2025-01-01', date_to: '2025-01-31', preset: 'nbr' },
      scenes: [{ day: '2025-01-14', cloud: 1 }],
      expect: { preset: 'nbr', bestDay: '2025-01-14', hasNotice: false },
    },
    {
      persona: 'manager',
      query: 'Crop health over Iowa in July 2024',
      clairic: { place: 'Iowa', date_from: '2024-07-01', date_to: '2024-07-31', preset: 'ndvi' },
      scenes: [{ day: '2024-07-11', cloud: 5 }],
      expect: { preset: 'ndvi', bestDay: '2024-07-11', hasNotice: false },
    },
    {
      persona: 'manager',
      query: 'Water levels in Lake Mead in 2022',
      clairic: { place: 'Lake Mead', date_from: '2022-01-01', date_to: '2022-12-31', preset: 'mndwi' },
      scenes: [{ day: '2022-09-04', cloud: 0 }, { day: '2022-04-12', cloud: 15 }],
      expect: { preset: 'mndwi', bestDay: '2022-09-04', isWideRange: true, hasNotice: false },
    },
    {
      persona: 'manager',
      query: 'Drought stress in Cape Town last year',
      clairic: { place: 'Cape Town', date_from: '2025-01-01', date_to: '2025-12-31', preset: 'ndmi' },
      scenes: [{ day: '2025-02-18', cloud: 1 }],
      expect: { preset: 'ndmi', bestDay: '2025-02-18', isWideRange: true, hasNotice: false },
    },
    {
      persona: 'manager',
      query: 'Singapore right now',
      clairic: { place: 'Singapore', date_from: '2026-12-04', date_to: '2026-12-04' },
      scenes: [{ day: '2026-12-01', cloud: 30 }, { day: '2026-11-26', cloud: 5 }],
      expect: { preset: 'true-color', bestDay: '2026-12-01', hasNotice: true, planLabel: 'Singapore · 2026-12-04' },
    },
  ];

  it.each(CASES)('[$persona] resolves "$query"', async ({ query, clairic, scenes, expect: expected }) => {
    // 1. Payload never plants todayIso inside `state`.
    const payload = buildClairicPayload(query, TODAY);
    expect(payload.state).toBe(query);
    expect(payload.reference_date).toBe(TODAY);

    // 2. Parse simulated Clairic answer through real parseClairicResponse.
    const answers = Object.fromEntries(
      Object.entries(clairic).map(([k, v]) => [k, { value: v, p_null: 0.02 }]),
    );
    const parsed = parseClairicResponse({ answers }, TODAY, query);

    // 3. Run full resolveMagicSearch end-to-end.
    const items = scenes.map((s, idx) => ({
      id: `s-${idx}`,
      properties: { datetime: `${s.day}T10:30:00Z`, 'eo:cloud_cover': s.cloud },
    }));
    const result = await resolveMagicSearch({
      query,
      today: TODAY,
      defaultDates: DEFAULT_DATES,
      collection: 'sentinel-2-l2a',
      fetchIntent: async () => parsed,
      searchPlaces: async (variant) => [{ title: variant, bbox: BBOX }],
      searchItems: async () => items,
      filterItemsByCloud: (list, maxCloud) => list.filter((it) => it.properties['eo:cloud_cover'] <= maxCloud),
      groupByDay: (list) => list.map((it) => ({
        day: it.properties.datetime.slice(0, 10),
        items: [it],
        renderItems: [it],
        meanCloud: it.properties['eo:cloud_cover'],
        coverage: 100,
      })),
    });

    expect(result.preset).toBe(expected.preset);
    expect(result.best.day).toBe(expected.bestDay);
    expect(Boolean(result.nearestDayNotice)).toBe(expected.hasNotice);
    if (expected.planLabel) expect(result.planLabel).toBe(expected.planLabel);
    if (expected.cloudCoverMax != null) expect(result.cloudCoverMax).toBe(expected.cloudCoverMax);
    if (expected.isWideRange != null) expect(result.isWideRange).toBe(expected.isWideRange);
    if (expected.vmax != null) expect(result.vizOverrides?.vmax).toBe(expected.vmax);
    if (expected.gamma != null) expect(result.vizOverrides?.gamma).toBe(expected.gamma);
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

  it('unsets the dismissed cookie when "Don\'t show this again" is unchecked', () => {
    const originalDocument = globalThis.document;
    const originalWindow = globalThis.window;
    const originalRaf = globalThis.requestAnimationFrame;

    // Minimal cookie-jar + DOM stub so we can exercise createMagicSearch in Node.
    const cookies = new Map();
    const makeEl = () => {
      const listeners = new Map();
      return {
        hidden: false,
        disabled: false,
        checked: false,
        value: '',
        href: '',
        textContent: '',
        dataset: {},
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          for (const fn of listeners.get(type) || []) fn(event);
        },
        focus() {},
        select() {},
        getAttribute() { return ''; },
      };
    };

    const els = {
      '#magic-form': makeEl(),
      '#magic-input': makeEl(),
      '#magic-clear': makeEl(),
      '#magic-submit': makeEl(),
      '#magic-status': makeEl(),
      '#magic-dont-show': makeEl(),
      '#magic-skip': makeEl(),
      '#magic-close': makeEl(),
      '#magic-feedback': makeEl(),
    };
    const backdrop = {
      ...makeEl(),
      innerHTML: '',
      querySelector: (sel) => els[sel],
      querySelectorAll: () => [],
    };

    globalThis.document = {
      get cookie() {
        return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      },
      set cookie(raw) {
        const parts = String(raw).split(';').map((p) => p.trim());
        const [name, ...rest] = parts[0].split('=');
        const value = rest.join('=');
        const maxAgePart = parts.find((p) => p.toLowerCase().startsWith('max-age='));
        const maxAge = maxAgePart ? Number(maxAgePart.split('=')[1]) : undefined;
        if (maxAge !== undefined && maxAge <= 0) cookies.delete(name);
        else cookies.set(name, value);
      },
      createElement: () => backdrop,
      body: { appendChild() {} },
    };
    globalThis.window = {
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    };
    globalThis.requestAnimationFrame = () => {};

    try {
      const magic = createMagicSearch({ onSearch: () => true });

      // Initially not dismissed.
      expect(magic.shouldAutoOpen()).toBe(true);

      // Checking "Don't show this again" sets the cookie immediately.
      magic.open({ focus: false });
      expect(els['#magic-dont-show'].checked).toBe(false);
      els['#magic-dont-show'].checked = true;
      els['#magic-dont-show'].dispatch('change');
      expect(hasMagicDismissedCookie()).toBe(true);
      expect(magic.shouldAutoOpen()).toBe(false);
      magic.close();
      expect(hasMagicDismissedCookie()).toBe(true);

      // Re-opening reflects the cookie; unchecking clears it immediately and keeps it cleared on close.
      magic.open({ focus: false });
      expect(els['#magic-dont-show'].checked).toBe(true);
      els['#magic-dont-show'].checked = false;
      els['#magic-dont-show'].dispatch('change');
      expect(hasMagicDismissedCookie()).toBe(false);
      expect(magic.shouldAutoOpen()).toBe(true);
      magic.close();
      expect(hasMagicDismissedCookie()).toBe(false);
      expect(magic.shouldAutoOpen()).toBe(true);

      // Direct helper sanity check.
      setMagicDismissedCookie(true);
      expect(hasMagicDismissedCookie()).toBe(true);
      setMagicDismissedCookie(false);
      expect(hasMagicDismissedCookie()).toBe(false);
    } finally {
      globalThis.document = originalDocument;
      globalThis.window = originalWindow;
      globalThis.requestAnimationFrame = originalRaf;
    }
  });
});

describe('shouldAutoOpenMagicSearch', () => {
  it('opens on a bare URL or one with only unrecognized tracking params when not dismissed', () => {
    expect(shouldAutoOpenMagicSearch(parseParams(''), '')).toBe(true);
    expect(shouldAutoOpenMagicSearch(parseParams('?utm_source=linkedin&ref=share'), '')).toBe(true);
  });

  it('does not open when the dismissed cookie is set', () => {
    expect(shouldAutoOpenMagicSearch(parseParams(''), `${MAGIC_DISMISSED_COOKIE}=1`)).toBe(false);
  });

  it('does not open when URL carries image/view parameters', () => {
    expect(
      shouldAutoOpenMagicSearch(
        parseParams('?bbox=141.73482_-12.7959_142.19796_-12.5367&datetime=2026-11-04&width=2577'),
        '',
      ),
    ).toBe(false);
    expect(shouldAutoOpenMagicSearch(parseParams('?bbox=141.7_-12.8_142.2_-12.5'), '')).toBe(false);
    expect(shouldAutoOpenMagicSearch(parseParams('?datetime=2026-11-04'), '')).toBe(false);
    expect(shouldAutoOpenMagicSearch(parseParams('?datetime=2026-10-01/2026-11-04'), '')).toBe(false);
    expect(shouldAutoOpenMagicSearch(parseParams('?preset=ndvi&viz_mode=index'), '')).toBe(false);
    expect(shouldAutoOpenMagicSearch(parseParams('?basemap=satellite'), '')).toBe(false);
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
  it('uses the Noumea September 2019 water index example as placeholder and includes San Francisco Bay June 2023 in chips', () => {
    expect(MAGIC_PLACEHOLDER).toBe('e.g. Water index over Noumea in September 2019');
    expect(MAGIC_EXAMPLES).not.toContain('Water index over Noumea in September 2019');
    expect(MAGIC_EXAMPLES).toContain('Show me the water over San Francisco Bay in June 2023');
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
          answers: {
            place: { value: 'Hobart', p_null: 0.01 },
            date_from: { value: '2026-11-01', p_null: 0.05 },
            date_to: { value: '2026-11-30', p_null: 0.05 },
            max_cloud_cover: { value: 10, p_null: 0.08 },
            preset: { value: 'ndvi', p_null: 0.04 },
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

  it('runs Clairic, returns parsed intent, and serves repeat queries from edge cache', async () => {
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
    expect(env.AI.run.mock.calls[0][0]).toBe(CLAIRIC_MODEL);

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
});
