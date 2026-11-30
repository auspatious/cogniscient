/**
 * Exact WGS-84 UTM forward and inverse Transverse Mercator math (Snyder 1987,
 * USGS Prof. Paper 1395). Replaces proj4 (the app only supports WGS-84 UTM
 * north/south zones: EPSG:32601–32660 and EPSG:32701–32760) and exposes a
 * row-hoisted forward helper so per-pixel warping computes all latitude-only
 * trig once per row instead of once per pixel (~100x faster).
 */

const A = 6378137.0;
const F = 1 / 298.257223563;
const E2 = 2 * F - F * F;
const E4 = E2 * E2;
const E6 = E4 * E2;
const EP2 = E2 / (1 - E2);
const K0 = 0.9996;

const M0 = 1 - E2 / 4 - (3 * E4) / 64 - (5 * E6) / 256;
const M2 = (3 * E2) / 8 + (3 * E4) / 32 + (45 * E6) / 1024;
const M4 = (15 * E4) / 256 + (45 * E6) / 1024;
const M6 = (35 * E6) / 3072;

const E1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2));
const E1_2 = E1 * E1;
const E1_3 = E1_2 * E1;
const E1_4 = E1_2 * E1_2;
const J1 = (3 * E1) / 2 - (27 * E1_3) / 32;
const J2 = (21 * E1_2) / 16 - (55 * E1_4) / 32;
const J3 = (151 * E1_3) / 96;
const J4 = (1097 * E1_4) / 512;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function parseUtmEpsg(epsg) {
  const code = String(epsg).replace(/^EPSG:/i, '');
  if ((code.length !== 5) || (!code.startsWith('326') && !code.startsWith('327'))) {
    throw new Error(`Unsupported CRS EPSG:${epsg} (only WGS84 UTM north/south)`);
  }
  const zone = parseInt(code.slice(3), 10);
  if (!(zone >= 1 && zone <= 60)) {
    throw new Error(`Unsupported CRS EPSG:${epsg} (only WGS84 UTM north/south)`);
  }
  const south = code.startsWith('327');
  return {
    zone,
    south,
    lon0: (zone - 1) * 6 - 180 + 3,
    n0: south ? 10000000 : 0,
  };
}

export function utmProj(epsg) {
  const { zone, south } = parseUtmEpsg(epsg);
  return `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`;
}

/**
 * Latitude-dependent Transverse Mercator constants for a single horizontal
 * scanline. Call once per row; each pixel along the row then needs only a
 * short polynomial in A = (lon - lon0) * DEG2RAD * cosLat.
 */
export function utmRowConstants(lat, n0) {
  const phi = lat * DEG2RAD;
  const s = Math.sin(phi);
  const c = Math.cos(phi);
  const t = s / c;
  const T = t * t;
  const C = EP2 * c * c;
  const N = A / Math.sqrt(1 - E2 * s * s);
  const M = A * (M0 * phi - M2 * Math.sin(2 * phi) + M4 * Math.sin(4 * phi) - M6 * Math.sin(6 * phi));
  const k0N = K0 * N;
  return {
    cosLat: c,
    k0N,
    k0Nt: k0N * t,
    yBase: K0 * M + n0,
    cx3: (1 - T + C) / 6,
    cx5: (5 - 18 * T + T * T + 72 * C - 58 * EP2) / 120,
    cy4: (5 - T + 9 * C + 4 * C * C) / 24,
    cy6: (61 - 58 * T + T * T + 600 * C - 330 * EP2) / 720,
  };
}

/** WGS-84 [lon, lat] → UTM [x, y] (metres). */
export function projectPoint(lon, lat, epsg) {
  const { lon0, n0 } = parseUtmEpsg(epsg);
  const r = utmRowConstants(lat, n0);
  const a = (lon - lon0) * DEG2RAD * r.cosLat;
  const a2 = a * a;
  return [
    500000 + r.k0N * a * (1 + a2 * (r.cx3 + a2 * r.cx5)),
    r.yBase + r.k0Nt * a2 * (0.5 + a2 * (r.cy4 + a2 * r.cy6)),
  ];
}

/** UTM [x, y] (metres) → WGS-84 [lon, lat]. */
export function unprojectPoint(x, y, epsg) {
  const { lon0, n0 } = parseUtmEpsg(epsg);
  const x0 = x - 500000;
  const y0 = y - n0;
  const mu = (y0 / K0) / (A * M0);
  const phi1 = mu + J1 * Math.sin(2 * mu) + J2 * Math.sin(4 * mu) + J3 * Math.sin(6 * mu) + J4 * Math.sin(8 * mu);
  const s1 = Math.sin(phi1);
  const c1 = Math.cos(phi1);
  const t1 = s1 / c1;
  const T1 = t1 * t1;
  const C1 = EP2 * c1 * c1;
  const denom = 1 - E2 * s1 * s1;
  const sqrtDenom = Math.sqrt(denom);
  const N1 = A / sqrtDenom;
  const R1 = (A * (1 - E2)) / (denom * sqrtDenom);
  const D = x0 / (N1 * K0);
  const D2 = D * D;
  const lat = phi1 - ((N1 * t1) / R1) * D2 * (
    0.5 - D2 * (
      (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * EP2) / 24
      - D2 * (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * EP2 - 3 * C1 * C1) / 720
    )
  );
  const lon = (D * (
    1 - D2 * (
      (1 + 2 * T1 + C1) / 6
      - D2 * (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * EP2 + 24 * T1 * T1) / 120
    )
  )) / c1;
  return [lon0 + lon * RAD2DEG, lat * RAD2DEG];
}
