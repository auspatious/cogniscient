/**
 * Pure-JS cloud heightfield & soft-mask generator from Sentinel-2 L2A SCL
 * (Scene Classification Layer, 20 m uint8).
 *
 * SCL class codes used:
 *   8  — Cloud medium probability
 *   9  — Cloud high probability
 *   10 — Thin cirrus
 *
 * Produces a 4-channel RGBA8 cloud-field texture:
 *   R — Soft-feathered cumulus density (SCL 8/9)
 *   G — Multi-scale cumulus dome thickness / heightfield (broad cores billow taller)
 *   B — Soft wispy cirrus density (SCL 10)
 *   A — Tight ground punch-out mask (fades lifted thick clouds off the terrain)
 */

export const SCL_CLOUD_MEDIUM = 8;
export const SCL_CLOUD_HIGH = 9;
export const SCL_CIRRUS = 10;

/** Priority when merging overlapping Sentinel-2 scenes into one SCL grid. */
export function sclPriority(code) {
  if (code === SCL_CLOUD_HIGH) return 4;
  if (code === SCL_CLOUD_MEDIUM) return 3;
  if (code === SCL_CIRRUS) return 2;
  return code > 0 ? 1 : 0;
}

/**
 * O(W × H) separable 2D box blur using a sliding sum window (radius-invariant
 * speed). Clamps at image borders so clouds touching the box edge stay solid.
 */
function boxBlur2D(src, width, height, radius, tmp, dst) {
  if (radius <= 0) {
    dst.set(src);
    return dst;
  }
  const win = 2 * radius + 1;
  const invWin = 1 / win;

  // Horizontal pass: src -> tmp
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = src[row] * (radius + 1);
    for (let k = 1; k <= radius; k++) {
      sum += src[row + Math.min(width - 1, k)];
    }
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum * invWin;
      const addIdx = Math.min(width - 1, x + radius + 1);
      const subIdx = Math.max(0, x - radius);
      sum += src[row + addIdx] - src[row + subIdx];
    }
  }

  // Vertical pass: tmp -> dst
  for (let x = 0; x < width; x++) {
    let sum = tmp[x] * (radius + 1);
    for (let k = 1; k <= radius; k++) {
      sum += tmp[Math.min(height - 1, k) * width + x];
    }
    for (let y = 0; y < height; y++) {
      dst[y * width + x] = sum * invWin;
      const addY = Math.min(height - 1, y + radius + 1);
      const subY = Math.max(0, y - radius);
      sum += tmp[addY * width + x] - tmp[subY * width + x];
    }
  }

  return dst;
}

function twoPassBlur(src, width, height, radius, tmp, mid, out) {
  boxBlur2D(src, width, height, radius, tmp, mid);
  return boxBlur2D(mid, width, height, radius, tmp, out);
}

/**
 * Builds the 4-channel RGBA8 cloud-field texture from a warped SCL grid.
 * Returns `{ rgba: null, ... }` immediately when no clouds or cirrus are found.
 */
export function buildCloudFields(scl, width, height) {
  const n = width * height;
  if (!scl || scl.length !== n) {
    return {
      rgba: null,
      width,
      height,
      hasCumulus: false,
      hasCirrus: false,
      cumulusCoverage: 0,
      cirrusCoverage: 0,
    };
  }

  let cumulusCount = 0;
  let cirrusCount = 0;
  for (let i = 0; i < n; i++) {
    const c = scl[i];
    if (c === SCL_CLOUD_HIGH || c === SCL_CLOUD_MEDIUM) cumulusCount++;
    else if (c === SCL_CIRRUS) cirrusCount++;
  }

  const hasCumulus = cumulusCount > 0;
  const hasCirrus = cirrusCount > 0;
  if (!hasCumulus && !hasCirrus) {
    return {
      rgba: null,
      width,
      height,
      hasCumulus: false,
      hasCirrus: false,
      cumulusCoverage: 0,
      cirrusCoverage: 0,
    };
  }

  const scale = Math.max(0.5, Math.min(width, height) / 600);
  const edgeR = Math.max(1, Math.round(3 * scale));
  const domeR = Math.max(4, Math.round(13 * scale));
  const cirrusR = Math.max(1, Math.round(4 * scale));
  const cutoutR = Math.max(1, Math.round(2 * scale));

  const tmp = new Float32Array(n);
  const mid = new Float32Array(n);
  const rgba = new Uint8Array(n * 4);

  if (hasCumulus) {
    const raw = new Float32Array(n);
    const soft = new Float32Array(n);
    const dome = new Float32Array(n);
    const cutout = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const c = scl[i];
      if (c === SCL_CLOUD_HIGH) raw[i] = 1.0;
      else if (c === SCL_CLOUD_MEDIUM) raw[i] = 0.72;
    }

    twoPassBlur(raw, width, height, edgeR, tmp, mid, soft);
    twoPassBlur(raw, width, height, domeR, tmp, mid, dome);
    boxBlur2D(raw, width, height, cutoutR, tmp, cutout);

    for (let i = 0; i < n; i++) {
      const s = soft[i];
      // Boost soft core slightly so dense cloud interiors stay opaque while fringes feather cleanly.
      const density = Math.min(1, s * 1.22);
      // Broad cores reach full dome height (~1.0); small isolated puffs stay lower and rounder.
      const heightVal = s > 0.01 ? Math.min(1, Math.pow(dome[i], 0.68) * Math.min(1, s * 1.5)) : 0;
      const cut = Math.min(1, cutout[i] * 1.25);

      const o = i * 4;
      rgba[o] = Math.round(density * 255);
      rgba[o + 1] = Math.round(heightVal * 255);
      rgba[o + 3] = Math.round(cut * 255);
    }
  }

  if (hasCirrus) {
    const raw = new Float32Array(n);
    const soft = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      if (scl[i] === SCL_CIRRUS) raw[i] = 1.0;
    }
    twoPassBlur(raw, width, height, cirrusR, tmp, mid, soft);
    for (let i = 0; i < n; i++) {
      rgba[i * 4 + 2] = Math.round(Math.min(1, soft[i] * 1.15) * 255);
    }
  }

  return {
    rgba,
    width,
    height,
    hasCumulus,
    hasCirrus,
    cumulusCoverage: cumulusCount / n,
    cirrusCoverage: cirrusCount / n,
  };
}
