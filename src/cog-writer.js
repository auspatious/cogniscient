/**
 * Standalone, pure-JS Cloud-Optimized GeoTIFF (OGC COG 1.0) writer.
 *
 * Writes Classic Little-Endian GeoTIFFs (WGS-84 EPSG:4326) with:
 *   - Internal tiling (default 256×256, nodata-padded edges)
 *   - 2× nodata-aware average overview pyramid (NewSubfileType = 1)
 *   - Deflate compression (tag 8) + Predictor 2 (Uint16) or Predictor 3 (Float32)
 *   - OGC COG 1.0 byte ordering: TIFF header → GDAL structural metadata ghost
 *     header → all IFDs + non-offset tag values → TileOffsets/TileByteCounts →
 *     tile payloads (coarsest overview first → full-res last, row-major)
 *
 * Designed with zero app-specific coupling so it works identically in browsers
 * and Node and can be upstreamed or extracted cleanly.
 */

import { deflate } from 'pako';

// TIFF field type codes and byte widths
const TYPE_ASCII = 2;
const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TYPE_DOUBLE = 12;

const TYPE_SIZE = {
  [TYPE_ASCII]: 1,
  [TYPE_SHORT]: 2,
  [TYPE_LONG]: 4,
  [TYPE_DOUBLE]: 8,
};

// TIFF / GeoTIFF tag IDs (used in ascending order inside each IFD)
const TAG = {
  NewSubfileType: 254,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  PhotometricInterpretation: 262,
  SamplesPerPixel: 277,
  PlanarConfiguration: 284,
  Predictor: 317,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  SampleFormat: 339,
  ModelPixelScaleTag: 33550,
  ModelTiepointTag: 33922,
  GeoKeyDirectoryTag: 34735,
  GeoAsciiParamsTag: 34737,
  GDAL_NODATA: 42113,
};

const COMPRESSION_DEFLATE = 8;
const PHOTO_MIN_IS_BLACK = 1;
const PHOTO_RGB = 2;
const SAMPLE_FORMAT_UINT = 1;
const SAMPLE_FORMAT_FLOAT = 3;

const textEncoder = new TextEncoder();

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Generates a 2× nodata-aware box-average overview of an interleaved raster.
 * Only valid pixels contribute to each 2×2 average; nodata is written only
 * when every source pixel in the 2×2 block is nodata.
 */
export function downsample2x(src, width, height, spp, isFloat, nodata) {
  const outW = Math.ceil(width / 2);
  const outH = Math.ceil(height / 2);
  const out = isFloat
    ? new Float32Array(outW * outH * spp)
    : new Uint16Array(outW * outH * spp);

  const sums = new Float64Array(spp);

  for (let oy = 0; oy < outH; oy++) {
    const sy0 = oy * 2;
    const sy1 = Math.min(sy0 + 2, height);
    for (let ox = 0; ox < outW; ox++) {
      const sx0 = ox * 2;
      const sx1 = Math.min(sx0 + 2, width);

      sums.fill(0);
      let validCount = 0;

      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const base = (sy * width + sx) * spp;
          let valid;
          if (isFloat) {
            // NaN nodata: valid iff first channel is not NaN (and matches finite nodata if provided)
            const v0 = src[base];
            valid = Number.isNaN(nodata) ? !Number.isNaN(v0) : v0 !== nodata;
          } else if (spp === 3) {
            valid = !(src[base] === nodata && src[base + 1] === nodata && src[base + 2] === nodata);
          } else {
            valid = src[base] !== nodata;
          }
          if (!valid) continue;
          validCount++;
          for (let c = 0; c < spp; c++) sums[c] += src[base + c];
        }
      }

      const dst = (oy * outW + ox) * spp;
      if (validCount === 0) {
        for (let c = 0; c < spp; c++) out[dst + c] = nodata;
      } else if (isFloat) {
        for (let c = 0; c < spp; c++) out[dst + c] = sums[c] / validCount;
      } else {
        for (let c = 0; c < spp; c++) {
          out[dst + c] = Math.max(0, Math.min(65535, Math.round(sums[c] / validCount)));
        }
      }
    }
  }

  return { data: out, width: outW, height: outH };
}

/**
 * Extracts one `tileSize × tileSize` tile (nodata-padded on partial edges),
 * applies the TIFF horizontal predictor (2 for Uint16, 3 for Float32), and
 * Deflate-compresses it.
 */
function encodeTile(src, width, height, spp, tileSize, tx, ty, isFloat, nodata, compressionLevel) {
  const rowSamples = tileSize * spp;
  const totalSamples = tileSize * rowSamples;
  const x0 = tx * tileSize;
  const y0 = ty * tileSize;
  const copyW = Math.min(tileSize, width - x0);
  const copyH = Math.min(tileSize, height - y0);
  const fullTile = copyW === tileSize && copyH === tileSize;

  if (!isFloat) {
    // Uint16 + Predictor 2 (horizontal differencing in Uint16 units, stride = spp)
    const tile = new Uint16Array(totalSamples);
    if (!fullTile && nodata !== 0) tile.fill(nodata);
    const copyLen = copyW * spp;
    for (let r = 0; r < copyH; r++) {
      const srcOff = ((y0 + r) * width + x0) * spp;
      tile.set(src.subarray(srcOff, srcOff + copyLen), r * rowSamples);
    }
    for (let r = 0; r < tileSize; r++) {
      const base = r * rowSamples;
      for (let i = rowSamples - 1; i >= spp; i--) {
        tile[base + i] = (tile[base + i] - tile[base + i - spp]) & 0xffff;
      }
    }
    // Serialize as Little-Endian bytes explicitly (endian-safe on any host).
    const bytes = new Uint8Array(totalSamples * 2);
    const dv = new DataView(bytes.buffer);
    for (let i = 0; i < totalSamples; i++) dv.setUint16(i * 2, tile[i], true);
    return deflate(bytes, { level: compressionLevel });
  }

  // Float32 + Predictor 3 (TIFF Technical Note 3: per-row MSB-first byte-plane
  // shuffle followed by horizontal byte differencing with stride = spp).
  const rowBytes = rowSamples * 4;
  const out = new Uint8Array(tileSize * rowBytes);
  const rowBuf = new ArrayBuffer(rowBytes);
  const rowDv = new DataView(rowBuf);
  const rowU8 = new Uint8Array(rowBuf);

  for (let r = 0; r < tileSize; r++) {
    if (r < copyH) {
      const srcOff = ((y0 + r) * width + x0) * spp;
      const copyLen = copyW * spp;
      for (let i = 0; i < copyLen; i++) rowDv.setFloat32(i * 4, src[srcOff + i], true);
      for (let i = copyLen; i < rowSamples; i++) rowDv.setFloat32(i * 4, nodata, true);
    } else {
      for (let i = 0; i < rowSamples; i++) rowDv.setFloat32(i * 4, nodata, true);
    }

    const dstBase = r * rowBytes;
    // Shuffle LE Float32 [b0, b1, b2, b3] → MSB-first byte planes [b3..., b2..., b1..., b0...]
    for (let i = 0; i < rowSamples; i++) {
      const s = i * 4;
      out[dstBase + i] = rowU8[s + 3];
      out[dstBase + rowSamples + i] = rowU8[s + 2];
      out[dstBase + 2 * rowSamples + i] = rowU8[s + 1];
      out[dstBase + 3 * rowSamples + i] = rowU8[s];
    }
    // Horizontal byte differencing across the shuffled row (stride = spp)
    for (let i = rowBytes - 1; i >= spp; i--) {
      out[dstBase + i] = (out[dstBase + i] - out[dstBase + i - spp]) & 0xff;
    }
  }

  return deflate(out, { level: compressionLevel });
}

function encodeTagValues(type, values) {
  if (type === TYPE_ASCII) {
    // Null-terminated ASCII bytes
    const raw = textEncoder.encode(`${values}\0`);
    return { count: raw.length, bytes: raw };
  }
  const arr = Array.isArray(values) ? values : [values];
  const size = TYPE_SIZE[type];
  const bytes = new Uint8Array(arr.length * size);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i++) {
    const off = i * size;
    if (type === TYPE_SHORT) dv.setUint16(off, arr[i], true);
    else if (type === TYPE_LONG) dv.setUint32(off, arr[i], true);
    else if (type === TYPE_DOUBLE) dv.setFloat64(off, arr[i], true);
  }
  return { count: arr.length, bytes };
}

/**
 * Builds the GDAL structural metadata ghost area placed immediately after the
 * 8-byte TIFF header so GDAL (`LAYOUT=COG`) and COG-aware readers recognise
 * the file layout immediately.
 */
function buildGhostHeader() {
  const body =
    'LAYOUT=IFDS_BEFORE_DATA\n' +
    'BLOCK_ORDER=ROW_MAJOR\n' +
    'BLOCK_LEADER=SIZE_AS_UINT4\n' +
    'BLOCK_TRAILER=LAST_4_BYTES_REPEATED\n' +
    'KNOWN_INCOMPATIBLE_EDITION=NO\n ';
  const sizeStr = String(body.length).padStart(6, '0');
  const full = `GDAL_STRUCTURAL_METADATA_SIZE=${sizeStr} bytes\n${body}\0`;
  return textEncoder.encode(full);
}

/**
 * Writes an OGC Cloud-Optimized GeoTIFF (COG 1.0) into an ArrayBuffer.
 *
 * @param {Uint16Array|Float32Array} data Interleaved pixels (length = width * height * samplesPerPixel)
 * @param {object} options
 * @param {number} options.width
 * @param {number} options.height
 * @param {number} [options.samplesPerPixel=1] 1 (single/index) or 3 (RGB)
 * @param {[number, number, number, number]} options.bbox WGS-84 [west, south, east, north]
 * @param {number} [options.nodata] Defaults to 0 for Uint16, NaN for Float32
 * @param {number} [options.tileSize=256] Tile width/height in pixels (multiple of 16)
 * @param {boolean} [options.overviews=true] Include 2× overview pyramid down to <= tileSize
 * @param {number} [options.compressionLevel=6] Deflate compression level (1–9)
 * @param {(progress: { phase: string, done: number, total: number, fraction: number }) => void} [options.onProgress]
 * @returns {ArrayBuffer}
 */
export function writeCOG(data, {
  width,
  height,
  samplesPerPixel = 1,
  bbox,
  nodata,
  tileSize = 256,
  overviews = true,
  compressionLevel = 6,
  onProgress,
}) {
  if (!(data instanceof Uint16Array) && !(data instanceof Float32Array)) {
    throw new TypeError('writeCOG expects a Uint16Array or Float32Array');
  }
  if (samplesPerPixel !== 1 && samplesPerPixel !== 3) {
    throw new RangeError(`samplesPerPixel must be 1 or 3, got ${samplesPerPixel}`);
  }
  if (tileSize < 16 || tileSize % 16 !== 0) {
    throw new RangeError(`tileSize must be a positive multiple of 16, got ${tileSize}`);
  }
  if (data.length !== width * height * samplesPerPixel) {
    throw new RangeError(`data length (${data.length}) does not match ${width}×${height}×${samplesPerPixel}`);
  }

  const isFloat = data instanceof Float32Array;
  const nodataVal = nodata !== undefined ? nodata : (isFloat ? NaN : 0);
  const nodataStr = Number.isNaN(nodataVal) ? 'nan' : String(nodataVal);
  const bitsPerSample = isFloat ? 32 : 16;
  const sampleFormat = isFloat ? SAMPLE_FORMAT_FLOAT : SAMPLE_FORMAT_UINT;
  const predictor = isFloat ? 3 : 2;
  const photometric = samplesPerPixel === 3 ? PHOTO_RGB : PHOTO_MIN_IS_BLACK;

  // 1. Build pyramid (level 0 = full-res, levels 1..N = 2× overviews)
  let overviewCount = 0;
  if (overviews) {
    let ow = width;
    let oh = height;
    while (Math.max(ow, oh) > tileSize) {
      ow = Math.ceil(ow / 2);
      oh = Math.ceil(oh / 2);
      overviewCount++;
    }
  }
  const levels = [{ data, width, height }];
  for (let i = 0; i < overviewCount; i++) {
    const prev = levels[levels.length - 1];
    levels.push(downsample2x(prev.data, prev.width, prev.height, samplesPerPixel, isFloat, nodataVal));
    onProgress?.({
      phase: 'overviews',
      done: i + 1,
      total: overviewCount,
      fraction: 0.1 * ((i + 1) / overviewCount),
    });
  }

  // 2. Encode all tiles for every level
  const totalTiles = levels.reduce(
    (sum, lvl) => sum + Math.ceil(lvl.width / tileSize) * Math.ceil(lvl.height / tileSize),
    0,
  );
  const notifyEvery = Math.max(1, Math.floor(totalTiles / 100));
  let encodedTiles = 0;

  const encodedLevels = levels.map((lvl) => {
    const tilesX = Math.ceil(lvl.width / tileSize);
    const tilesY = Math.ceil(lvl.height / tileSize);
    const tiles = [];
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        tiles.push(
          encodeTile(lvl.data, lvl.width, lvl.height, samplesPerPixel, tileSize, tx, ty, isFloat, nodataVal, compressionLevel),
        );
        encodedTiles++;
        if (onProgress && (encodedTiles % notifyEvery === 0 || encodedTiles === totalTiles)) {
          onProgress({
            phase: 'tiles',
            done: encodedTiles,
            total: totalTiles,
            fraction: 0.1 + 0.85 * (encodedTiles / totalTiles),
          });
        }
      }
    }
    return { ...lvl, tiles };
  });

  // 3. Build tag lists for every IFD (with placeholder TileOffsets filled in step 4)
  const [w, s, e, n] = bbox;
  const bpsValues = Array(samplesPerPixel).fill(bitsPerSample);
  const sfValues = Array(samplesPerPixel).fill(sampleFormat);
  const geoKeys = [
    1, 1, 0, 4,              // KeyDirectoryVersion=1, Rev=1.0, NumberOfKeys=4
    1024, 0, 1, 2,           // GTModelTypeGeoKey = ModelTypeGeographic
    1025, 0, 1, 1,           // GTRasterTypeGeoKey = RasterPixelIsArea
    2048, 0, 1, 4326,        // GeographicTypeGeoKey = GCS_WGS_84
    2049, TAG.GeoAsciiParamsTag, 7, 0, // GeogCitationGeoKey = "WGS 84|"
  ];

  const ifdEntries = encodedLevels.map((lvl, idx) => {
    const byteCounts = lvl.tiles.map((t) => t.byteLength);
    const entries = [];
    const add = (tag, type, values) => {
      const encoded = encodeTagValues(type, values);
      entries.push({ tag, type, count: encoded.count, bytes: encoded.bytes });
    };

    if (idx > 0) add(TAG.NewSubfileType, TYPE_LONG, 1);
    add(TAG.ImageWidth, TYPE_LONG, lvl.width);
    add(TAG.ImageLength, TYPE_LONG, lvl.height);
    add(TAG.BitsPerSample, TYPE_SHORT, bpsValues);
    add(TAG.Compression, TYPE_SHORT, COMPRESSION_DEFLATE);
    add(TAG.PhotometricInterpretation, TYPE_SHORT, photometric);
    add(TAG.SamplesPerPixel, TYPE_SHORT, samplesPerPixel);
    add(TAG.PlanarConfiguration, TYPE_SHORT, 1);
    add(TAG.Predictor, TYPE_SHORT, predictor);
    add(TAG.TileWidth, TYPE_SHORT, tileSize);
    add(TAG.TileLength, TYPE_SHORT, tileSize);
    // Placeholder zeros — patched once final tile byte offsets are computed
    add(TAG.TileOffsets, TYPE_LONG, new Array(lvl.tiles.length).fill(0));
    add(TAG.TileByteCounts, TYPE_LONG, byteCounts);
    add(TAG.SampleFormat, TYPE_SHORT, sfValues);

    if (idx === 0) {
      add(TAG.ModelPixelScaleTag, TYPE_DOUBLE, [(e - w) / width, (n - s) / height, 0]);
      add(TAG.ModelTiepointTag, TYPE_DOUBLE, [0, 0, 0, w, n, 0]);
      add(TAG.GeoKeyDirectoryTag, TYPE_SHORT, geoKeys);
      add(TAG.GeoAsciiParamsTag, TYPE_ASCII, 'WGS 84|');
    }
    add(TAG.GDAL_NODATA, TYPE_ASCII, nodataStr);

    entries.sort((a, b) => a.tag - b.tag);
    return entries;
  });

  // 4. Plan exact OGC COG 1.0 byte layout:
  //    [8-byte Header] → [Ghost Metadata] → [IFDs + non-offset values] →
  //    [TileOffsets & TileByteCounts arrays] → [Tile data: coarsest → full-res]
  const ghost = buildGhostHeader();
  let cursor = align4(8 + ghost.byteLength);

  const ifdLayouts = ifdEntries.map((entries) => {
    const ifdOffset = cursor;
    cursor += 2 + entries.length * 12 + 4; // count + entries + nextIfdOffset
    cursor = align4(cursor);

    const outOfLine = [];
    for (const entry of entries) {
      if (entry.bytes.byteLength <= 4) continue;
      if (entry.tag === TAG.TileOffsets || entry.tag === TAG.TileByteCounts) continue;
      outOfLine.push({ entry, offset: cursor });
      cursor = align4(cursor + entry.bytes.byteLength);
    }
    return { ifdOffset, entries, outOfLine, tileOffsetsPos: 0, tileByteCountsPos: 0 };
  });

  // Front-load all out-of-line TileOffsets & TileByteCounts right after the IFDs
  for (const layout of ifdLayouts) {
    for (const entry of layout.entries) {
      if (entry.bytes.byteLength <= 4) continue;
      if (entry.tag === TAG.TileOffsets) {
        layout.tileOffsetsPos = cursor;
        cursor = align4(cursor + entry.bytes.byteLength);
      } else if (entry.tag === TAG.TileByteCounts) {
        layout.tileByteCountsPos = cursor;
        cursor = align4(cursor + entry.bytes.byteLength);
      }
    }
  }

  // Assign tile payload offsets: coarsest overview first → full-res last (row-major).
  // Each tile is framed by a 4-byte uint32 size leader and a 4-byte trailer
  // (last 4 bytes repeated), matching GDAL's COG ghost header layout.
  const tilePlacements = [];
  for (let lvlIdx = encodedLevels.length - 1; lvlIdx >= 0; lvlIdx--) {
    const tiles = encodedLevels[lvlIdx].tiles;
    const offsets = new Array(tiles.length);
    for (let t = 0; t < tiles.length; t++) {
      const payloadOffset = cursor + 4; // skip 4-byte leader
      offsets[t] = payloadOffset;
      tilePlacements.push({ leaderOffset: cursor, payloadOffset, bytes: tiles[t] });
      cursor = payloadOffset + tiles[t].byteLength + 4; // + 4-byte trailer
    }
    // Patch the TileOffsets entry bytes for this IFD
    const entry = ifdLayouts[lvlIdx].entries.find((en) => en.tag === TAG.TileOffsets);
    entry.bytes = encodeTagValues(TYPE_LONG, offsets).bytes;
  }

  // 5. Serialize into a single ArrayBuffer
  const out = new Uint8Array(cursor);
  const dv = new DataView(out.buffer);

  // TIFF Header (Little-Endian, Classic TIFF 42)
  out[0] = 0x49; // 'I'
  out[1] = 0x49; // 'I'
  dv.setUint16(2, 42, true);
  dv.setUint32(4, ifdLayouts[0].ifdOffset, true);

  // GDAL ghost metadata
  out.set(ghost, 8);

  // IFDs + non-offset tag values + front-loaded TileOffsets/TileByteCounts
  for (let i = 0; i < ifdLayouts.length; i++) {
    const layout = ifdLayouts[i];
    const nextOffset = i + 1 < ifdLayouts.length ? ifdLayouts[i + 1].ifdOffset : 0;
    let p = layout.ifdOffset;

    dv.setUint16(p, layout.entries.length, true);
    p += 2;

    const outOfLineMap = new Map(layout.outOfLine.map((o) => [o.entry, o.offset]));
    for (const entry of layout.entries) {
      dv.setUint16(p, entry.tag, true);
      dv.setUint16(p + 2, entry.type, true);
      dv.setUint32(p + 4, entry.count, true);
      if (entry.bytes.byteLength <= 4) {
        out.set(entry.bytes, p + 8);
      } else if (entry.tag === TAG.TileOffsets) {
        dv.setUint32(p + 8, layout.tileOffsetsPos, true);
        out.set(entry.bytes, layout.tileOffsetsPos);
      } else if (entry.tag === TAG.TileByteCounts) {
        dv.setUint32(p + 8, layout.tileByteCountsPos, true);
        out.set(entry.bytes, layout.tileByteCountsPos);
      } else {
        const valOff = outOfLineMap.get(entry);
        dv.setUint32(p + 8, valOff, true);
        out.set(entry.bytes, valOff);
      }
      p += 12;
    }

    dv.setUint32(p, nextOffset, true);
  }

  // Tile payloads (coarsest overview → full-res), each with 4-byte leader & trailer
  for (const { leaderOffset, payloadOffset, bytes } of tilePlacements) {
    dv.setUint32(leaderOffset, bytes.byteLength, true);
    out.set(bytes, payloadOffset);
    const trailerOffset = payloadOffset + bytes.byteLength;
    if (bytes.byteLength >= 4) {
      out.set(bytes.subarray(bytes.byteLength - 4), trailerOffset);
    }
  }

  onProgress?.({ phase: 'finalizing', done: 1, total: 1, fraction: 1 });
  return out.buffer;
}
