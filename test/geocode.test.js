import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  slugify, placeLabel, placeName, searchPlaces,
  zoomForExtent, classifyNominatim, pickWikidataLandmark,
} from '../src/geocode.js';

function wikiResponse(rows) {
  return {
    ok: true,
    json: async () => ({
      results: {
        bindings: rows.map(([label, sitelinks, lon, lat]) => ({
          itemLabel: { value: label },
          sitelinks: { value: String(sitelinks) },
          coord: { value: `Point(${lon} ${lat})` },
        })),
      },
    }),
  };
}

describe('slugify', () => {
  it('lowercases and hyphenates spaces', () => {
    expect(slugify('New South Wales')).toBe('new-south-wales');
  });

  it('strips diacritics', () => {
    expect(slugify('Bogotá')).toBe('bogota');
    expect(slugify('Uluṟu')).toBe('uluru');
  });

  it('collapses non-alphanumeric runs and trims leading/trailing hyphens', () => {
    expect(slugify(' St. Ives / Cornwall! ')).toBe('st-ives-cornwall');
  });
});

describe('zoomForExtent', () => {
  it('keeps zoom=18 up to ~10 km boxes so landmarks are reachable, stepping down for wider boxes', () => {
    expect(zoomForExtent(0.015)).toBe(18);
    expect(zoomForExtent(0.09)).toBe(18);
    expect(zoomForExtent(0.15)).toBe(14);
    expect(zoomForExtent(0.4)).toBe(10);
    expect(zoomForExtent(0.8)).toBe(8);
    expect(zoomForExtent(3.0)).toBe(6);
  });
});

describe('classifyNominatim', () => {
  it('recognises notable man_made and natural landmarks directly', () => {
    const bridge = classifyNominatim({
      name: 'Sydney Harbour Bridge',
      category: 'man_made',
      type: 'bridge',
      addresstype: 'man_made',
      importance: 0.494,
      extratags: { wikipedia: 'en:Sydney Harbour Bridge' },
      address: { suburb: 'Milsons Point', city: 'Sydney', state: 'New South Wales' },
    }, 0.015);
    expect(bridge.landmark).toBe('Sydney Harbour Bridge');

    const uluru = classifyNominatim({
      name: 'Uluṟu',
      category: 'natural',
      type: 'bare_rock',
      addresstype: 'natural',
      importance: 0.474,
      extratags: { wikipedia: 'en:Uluru' },
      address: { territory: 'Northern Territory', country: 'Australia' },
    }, 0.09);
    expect(uluru.landmark).toBe('Uluṟu');
    expect(uluru.broad).toBe('Northern Territory');
  });

  it('rejects roads, plain buildings, fast food, cloakrooms, timezones, and watersheds', () => {
    const cases = [
      { name: 'Campbell Parade', category: 'highway', type: 'secondary', addresstype: 'road', address: { suburb: 'Bondi Beach' } },
      { name: 'Noodle King', category: 'amenity', type: 'fast_food', addresstype: 'amenity', importance: 0, address: { suburb: 'Bondi Beach' } },
      { name: 'Joan Sutherland Theatre', category: 'amenity', type: 'theatre', addresstype: 'amenity', importance: 0, address: { suburb: 'Sydney' } },
      { name: 'Australia/Sydney Time Zone', category: 'boundary', type: 'timezone', addresstype: 'timezone', importance: 0.067, address: { state: 'New South Wales' } },
      { name: 'Sydney Coast-Georges River', category: 'boundary', type: 'watershed', addresstype: 'watershed', address: { state: 'New South Wales' } },
      { name: '', category: 'building', type: 'yes', addresstype: 'building', address: { suburb: 'Bondi Beach' } },
    ];
    for (const c of cases) {
      const res = classifyNominatim(c, 0.01);
      expect(res.landmark).toBeNull();
    }
  });

  it('rejects tiny point features on wide city-scale boxes', () => {
    const res = classifyNominatim({
      name: 'Robertsons Point',
      category: 'man_made',
      type: 'lighthouse',
      addresstype: 'man_made',
      importance: 0.251,
      boundingbox: ['-33.85105', '-33.85100', '151.23500', '151.23505'],
      address: { suburb: 'Cremorne Point', city: 'Sydney' },
    }, 0.15);
    expect(res.landmark).toBeNull();
    expect(res.local).toBe('Cremorne Point');
  });
});

describe('pickWikidataLandmark', () => {
  it('prefers the centred landmark over a more famous one near the edge', () => {
    const bbox = [151.203, -33.858, 151.218, -33.846];
    const bindings = [
      { itemLabel: { value: 'Sydney Opera House' }, sitelinks: { value: '99' }, coord: { value: 'Point(151.2153 -33.8568)' } },
      { itemLabel: { value: 'Sydney Harbour Bridge' }, sitelinks: { value: '69' }, coord: { value: 'Point(151.2108 -33.8523)' } },
    ];
    expect(pickWikidataLandmark(bindings, bbox).name).toBe('Sydney Harbour Bridge');
  });

  it('skips broad admin names and unresolved Q-IDs', () => {
    const bbox = [151.204, -33.874, 151.214, -33.866];
    const bindings = [
      { itemLabel: { value: 'Sydney' }, sitelinks: { value: '266' }, coord: { value: 'Point(151.209 -33.870)' } },
      { itemLabel: { value: 'Q123456' }, sitelinks: { value: '50' }, coord: { value: 'Point(151.209 -33.870)' } },
      { itemLabel: { value: 'Sydney Tower' }, sitelinks: { value: '32' }, coord: { value: 'Point(151.209 -33.870)' } },
    ];
    const hit = pickWikidataLandmark(bindings, bbox, { skipNames: new Set(['sydney']) });
    expect(hit.name).toBe('Sydney Tower');
  });

  it('favours prominence over dead-centre proximity on wide open-water boxes', () => {
    const bbox = [147.931, -40.405, 148.467, -40.170];
    const bindings = [
      { itemLabel: { value: 'Vansittart Island' }, sitelinks: { value: '8' }, coord: { value: 'Point(148.29 -40.27)' } },
      { itemLabel: { value: 'Cape Barren Island' }, sitelinks: { value: '17' }, coord: { value: 'Point(148.20 -40.40)' } },
    ];
    expect(pickWikidataLandmark(bindings, bbox, { wide: true }).name).toBe('Cape Barren Island');
  });
});

describe('placeName', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns a notable Nominatim landmark directly in a single request (no Wikidata call)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        name: 'Sydney Harbour Bridge',
        category: 'man_made',
        type: 'bridge',
        addresstype: 'man_made',
        importance: 0.494,
        extratags: { wikipedia: 'en:Sydney Harbour Bridge' },
        address: { suburb: 'Milsons Point', city: 'Sydney' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeName([151.203, -33.858, 151.218, -33.846])).toBe('sydney-harbour-bridge');
    expect(await placeLabel([151.203, -33.858, 151.218, -33.846])).toBe('Sydney Harbour Bridge');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('layer=address,poi,natural,manmade');
    expect(fetchMock.mock.calls[0][0]).toContain('extratags=1');
    expect(fetchMock.mock.calls[0][0]).toContain('zoom=18');
  });

  it('uses Wikidata fallback when Nominatim hits a non-notable feature inside a landmark box', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          name: '',
          category: 'amenity',
          type: 'cloakroom',
          addresstype: 'amenity',
          importance: 0,
          address: { suburb: 'Sydney', city: 'Sydney', state: 'New South Wales' },
        }),
      })
      .mockResolvedValueOnce(wikiResponse([
        ['Sydney Opera House', 99, 151.2153, -33.8568],
        ['Bennelong Point', 11, 151.215, -33.857],
      ]));
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeName([151.211, -33.861, 151.220, -33.853])).toBe('sydney-opera-house');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain('query.wikidata.org/sparql');
  });

  it('keeps Nominatim suburb when Wikidata only has low-notability hits', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          name: 'Campbell Parade',
          category: 'highway',
          type: 'secondary',
          addresstype: 'road',
          address: { suburb: 'Marrickville', city: 'Sydney' },
        }),
      })
      .mockResolvedValueOnce(wikiResponse([
        ['Marrickville Post Office', 2, 151.155, -33.910],
      ]));
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeName([151.148, -33.916, 151.162, -33.904])).toBe('marrickville');
  });

  it('falls back silently to Nominatim when Wikidata fails or times out', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ address: { city: 'Canberra' } }),
      })
      .mockRejectedValueOnce(new Error('429'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeName([149.12, -35.29, 149.14, -35.27])).toBe('canberra');
  });

  it('uses Wikidata for open-water boxes where Nominatim only returns a state, and skips it for state-sized boxes', async () => {
    const stateOnly = { ok: true, json: async () => ({ addresstype: 'state', name: 'Tasmania', address: { state: 'Tasmania', country: 'Australia' } }) };
    const waterMock = vi.fn()
      .mockResolvedValueOnce(stateOnly)
      .mockResolvedValueOnce(wikiResponse([
        ['Cape Barren Island', 17, 148.20, -40.38],
        ['Vansittart Island', 8, 148.29, -40.27],
      ]));
    vi.stubGlobal('fetch', waterMock);
    expect(await placeName([147.931, -40.405, 148.467, -40.170])).toBe('cape-barren-island');

    const wideMock = vi.fn().mockResolvedValueOnce(stateOnly);
    vi.stubGlobal('fetch', wideMock);
    expect(await placeName([144, -43, 148.5, -40])).toBe('tasmania');
    expect(wideMock).toHaveBeenCalledTimes(1); // zoom=6: a state IS the right answer
  });

  it('returns null (not throw) when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await placeName([1.2, 2.3, 1.27, 2.37])).toBeNull();
  });

  it('returns null when the response has no usable fields', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce(wikiResponse([])));
    expect(await placeName([3.4, 4.5, 3.47, 4.57])).toBeNull();
  });

  it('requests a low (city-level) zoom for a wide export box without calling Wikidata', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ address: { city: 'Hobart' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await placeName([147.1, -42.95, 147.5, -42.75])).toBe('hobart');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('zoom=10');
  });

  it('deduplicates concurrent in-flight placeLabel + placeName requests for the same bbox', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        name: 'Adelaide',
        category: 'place',
        type: 'city',
        addresstype: 'city',
        address: { city: 'Adelaide', state: 'South Australia' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const bbox = [138.45, -35.05, 138.75, -34.75];
    const [label, slug] = await Promise.all([placeLabel(bbox), placeName(bbox)]);
    expect(label).toBe('Adelaide');
    expect(slug).toBe('adelaide');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('searchPlaces', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps results and reorders boundingbox [s,n,w,e] into bbox [w,s,e,n]', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ([
        { name: 'Canberra', display_name: 'Canberra, Australia', addresstype: 'city', lon: '149.13', lat: '-35.28', boundingbox: ['-35.4', '-35.1', '149.0', '149.2'] },
      ]),
    }));
    const results = await searchPlaces('Canberra');
    expect(results).toEqual([
      {
        label: 'Canberra, Australia',
        title: 'Canberra',
        subtitle: 'Australia',
        kind: 'city',
        lon: 149.13,
        lat: -35.28,
        bbox: [149.0, -35.4, 149.2, -35.1],
      },
    ]);
  });

  it('returns [] for blank queries without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await searchPlaces('   ')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] (not throw) when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await searchPlaces('Canberra')).toEqual([]);
  });
});
