/**
 * Estimate how many bytes the export/preview will pull over the wire from
 * Earth Search Sentinel-2 L2A COGs.
 *
 * Earth Search COGs are Deflate-compressed uint16 (~1.1 bytes/pixel/band on
 * the wire) with power-of-2 internal overviews (1×, 2×, 4×, 8×, 16× of each
 * band's native GSD: 10 m, 20 m, or 60 m). Adjacent MGRS tiles partition the
 * drawn box rather than duplicating it, adding modest seam overlap plus a
 * small per-asset header/minimum-tile overhead.
 */

const BAND_GSD_M = {
  blue: 10,
  green: 10,
  red: 10,
  nir: 10,
  rededge1: 20,
  rededge2: 20,
  rededge3: 20,
  nir08: 20,
  swir16: 20,
  swir22: 20,
  coastal: 60,
  nir09: 60,
};

const OVERVIEW_FACTORS = [16, 8, 4, 2, 1]; // coarsest → finest, matching selectOverview()
const COMPRESSED_BYTES_PER_PX = 1.1;
const OVERLAP_PER_EXTRA_TILE = 0.15;
const HEADER_AND_EDGE_BYTES_PER_ASSET = 160 * 1024; // ~64 KB header + partial edge tile

/** Native ground sample distance (m/px) for a Sentinel-2 L2A asset key. */
export function bandNativeGsd(bandKey) {
  return BAND_GSD_M[bandKey] ?? 10;
}

/**
 * Coarsest power-of-2 COG overview resolution (m/px) that still satisfies
 * `desiredRes`, mirroring `selectOverview()` in `export.js`.
 */
function overviewResFor(nativeGsd, desiredRes) {
  const tol = desiredRes * 1.001;
  for (const factor of OVERVIEW_FACTORS) {
    const res = nativeGsd * factor;
    if (res <= tol) return res;
  }
  return nativeGsd;
}

export function estimateBytes({
  width,
  height,
  widthMeters,
  heightMeters,
  itemCount = 1,
  bands = 3,
  bandKeys,
  bytesPerSample = 2,
}) {
  const pixels = width * height;
  const tiles = Math.max(1, itemCount);
  const keys = Array.isArray(bandKeys) && bandKeys.length ? [...new Set(bandKeys)] : null;
  const bandCount = keys ? keys.length : bands;
  const overlapFactor = 1 + OVERLAP_PER_EXTRA_TILE * (tiles - 1);

  let fetchedPixels = 0;
  if (keys && widthMeters > 0 && heightMeters > 0 && width > 0 && height > 0) {
    const desiredRes = widthMeters / width;
    for (const key of keys) {
      const ovRes = overviewResFor(bandNativeGsd(key), desiredRes);
      fetchedPixels += (widthMeters / ovRes) * (heightMeters / ovRes);
    }
  } else {
    fetchedPixels = pixels * bandCount;
  }

  // Scale compressed wire density if a caller explicitly passes a non-uint16 sample size.
  const bytesPerPx = COMPRESSED_BYTES_PER_PX * (bytesPerSample / 2);
  const headerBytes = bandCount > 0 ? tiles * bandCount * HEADER_AND_EDGE_BYTES_PER_ASSET : 0;
  const bytes = fetchedPixels * bytesPerPx * overlapFactor + headerBytes;
  const megabytes = bytes / (1024 * 1024);

  return { pixels, bytes, megabytes, tier: tierFor(megabytes, pixels) };
}

function tierFor(mb, pixels) {
  if (pixels > 8000 * 8000) return 'too-large';
  if (mb > 150) return 'large';
  if (mb > 25) return 'medium';
  return 'small';
}
