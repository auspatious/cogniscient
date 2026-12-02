import { describe, it, expect } from 'vitest';
import { fromArrayBuffer } from 'geotiff';
import { writeCOG, downsample2x } from '../src/cog-writer.js';

describe('downsample2x', () => {
  it('averages only valid Uint16 pixels and skips nodata (0)', () => {
    // 2×2 single-band block: three valid values (100, 200, 300) and one nodata (0)
    const src = new Uint16Array([100, 200, 300, 0]);
    const ov = downsample2x(src, 2, 2, 1, false, 0);
    expect([ov.width, ov.height]).toEqual([1, 1]);
    expect(ov.data[0]).toBe(200); // (100+200+300)/3, not /4
  });

  it('writes nodata when an entire 2×2 block is nodata', () => {
    const srcU16 = new Uint16Array([0, 0, 0, 0]);
    expect(downsample2x(srcU16, 2, 2, 1, false, 0).data[0]).toBe(0);

    const srcF32 = new Float32Array([NaN, NaN, NaN, NaN]);
    expect(downsample2x(srcF32, 2, 2, 1, true, NaN).data[0]).toBeNaN();
  });

  it('averages valid Float32 pixels including exact 0 and negative values', () => {
    const src = new Float32Array([-0.5, 0, 0.5, NaN]);
    const ov = downsample2x(src, 2, 2, 1, true, NaN);
    expect(ov.data[0]).toBeCloseTo(0, 6);
  });

  it('handles odd dimensions without double-counting edge pixels', () => {
    const src = new Uint16Array([
      10, 20, 90,
      30, 40, 90,
      50, 70, 100,
    ]);
    const ov = downsample2x(src, 3, 3, 1, false, 0);
    expect([ov.width, ov.height]).toEqual([2, 2]);
    expect(Array.from(ov.data)).toEqual([25, 90, 60, 100]);
  });
});

describe('writeCOG', () => {
  it('writes a valid OGC COG 1.0 Uint16 RGB with tiles, overviews, Deflate + Predictor 2', async () => {
    const width = 600;
    const height = 400;
    const data = new Uint16Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 3;
        data[i] = (x * 7 + y * 3) % 10000 + 1;
        data[i + 1] = (x * 5 + y * 11) % 10000 + 1;
        data[i + 2] = (x * 13 + y * 2) % 10000 + 1;
      }
    }
    const bbox = [151.15, -33.92, 151.30, -33.80];
    const buf = writeCOG(data, { width, height, samplesPerPixel: 3, bbox, nodata: 0, tileSize: 256 });

    // Compression ratio check: Deflate + Predictor 2 should be far smaller than raw
    expect(buf.byteLength).toBeLessThan(data.byteLength * 0.5);

    // Check Little-Endian Classic TIFF header + GDAL COG ghost header
    const dv = new DataView(buf);
    expect(dv.getUint16(0, false)).toBe(0x4949); // 'II'
    expect(dv.getUint16(2, true)).toBe(42);
    const firstIfdOffset = dv.getUint32(4, true);
    const ghostText = new TextDecoder().decode(new Uint8Array(buf, 8, firstIfdOffset - 8));
    expect(ghostText).toContain('GDAL_STRUCTURAL_METADATA_SIZE=');
    expect(ghostText).toContain('LAYOUT=IFDS_BEFORE_DATA');
    expect(ghostText).toContain('BLOCK_ORDER=ROW_MAJOR');

    // Read back with geotiff.js
    const tiff = await fromArrayBuffer(buf);
    expect(await tiff.getImageCount()).toBe(3); // 600×400, 300×200, 150×100

    const full = await tiff.getImage(0);
    const ov1 = await tiff.getImage(1);
    const ov2 = await tiff.getImage(2);

    expect([full.getWidth(), full.getHeight()]).toEqual([600, 400]);
    expect([ov1.getWidth(), ov1.getHeight()]).toEqual([300, 200]);
    expect([ov2.getWidth(), ov2.getHeight()]).toEqual([150, 100]);

    expect(full.isTiled).toBe(true);
    expect([full.getTileWidth(), full.getTileHeight()]).toEqual([256, 256]);
    expect(full.fileDirectory.getValue('Compression')).toBe(8);
    expect(full.fileDirectory.getValue('Predictor')).toBe(2);
    expect(full.getGDALNoData()).toBe(0);
    expect(full.getGeoKeys().GeographicTypeGeoKey).toBe(4326);
    expect(full.getGeoKeys().GTRasterTypeGeoKey).toBe(1);
    expect(ov1.fileDirectory.getValue('NewSubfileType')).toBe(1);
    expect(ov2.fileDirectory.getValue('NewSubfileType')).toBe(1);

    // Verify OGC COG 1.0 tile byte ordering:
    //   all IFDs precede all tile data, and coarsest overview tiles come first → full-res last
    const ov2Offsets = Array.from(ov2.fileDirectory.getValue('TileOffsets'));
    const ov1Offsets = Array.from(ov1.fileDirectory.getValue('TileOffsets'));
    const fullOffsets = Array.from(full.fileDirectory.getValue('TileOffsets'));
    const allOffsets = [...ov2Offsets, ...ov1Offsets, ...fullOffsets];
    for (let i = 1; i < allOffsets.length; i++) {
      expect(allOffsets[i]).toBeGreaterThan(allOffsets[i - 1]);
    }
    expect(ov2Offsets[0]).toBeGreaterThan(firstIfdOffset);

    // Verify exact pixel round-trip across tile boundaries and partial edge tiles
    const bands = await full.readRasters();
    expect(bands.length).toBe(3);
    for (const [x, y] of [[0, 0], [255, 255], [256, 256], [599, 399], [311, 173]]) {
      const pi = y * width + x;
      expect(bands[0][pi]).toBe(data[pi * 3]);
      expect(bands[1][pi]).toBe(data[pi * 3 + 1]);
      expect(bands[2][pi]).toBe(data[pi * 3 + 2]);
    }

    // Verify overview pixels decode cleanly
    const ov2Bands = await ov2.readRasters();
    expect(ov2Bands[0].length).toBe(150 * 100);
    expect(ov2Bands[0][0]).toBeGreaterThan(0);
  });

  it('writes a valid Float32 index COG with Predictor 3, NaN nodata, and exact 0 / negative values', async () => {
    const width = 300;
    const height = 280;
    const data = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (x < 10) data[i] = NaN;
        else if (x === 10) data[i] = 0;
        else data[i] = ((x / width) * 2 - 1);
      }
    }

    const buf = writeCOG(data, {
      width,
      height,
      samplesPerPixel: 1,
      bbox: [10, -10, 11, -9],
      nodata: NaN,
      tileSize: 256,
    });

    const tiff = await fromArrayBuffer(buf);
    expect(await tiff.getImageCount()).toBe(2); // 300×280 and 150×140
    const full = await tiff.getImage(0);
    expect(full.fileDirectory.getValue('Compression')).toBe(8);
    expect(full.fileDirectory.getValue('Predictor')).toBe(3);
    expect(full.getSampleFormat()).toBe(3);
    expect(full.getBitsPerSample()).toBe(32);
    expect(full.getGDALNoData()).toBeNaN();

    const [band] = await full.readRasters();
    expect(band[0]).toBeNaN();             // nodata preserved
    expect(band[10]).toBe(0);              // exact 0 preserved
    expect(band[20]).toBeCloseTo((20 / width) * 2 - 1, 6);
    expect(band[260 * width + 270]).toBeCloseTo((270 / width) * 2 - 1, 6); // across tile boundary

    // Overview preserves NaN on all-NaN corner and averages valid neighbours elsewhere
    const ov = await tiff.getImage(1);
    const [ovBand] = await ov.readRasters();
    expect(ovBand[0]).toBeNaN();
    expect(ovBand[50 * 150 + 75]).toBeCloseTo(0, 1);
  });

  it('writes single-tile images with no overviews cleanly (inline TileOffsets/TileByteCounts)', async () => {
    const data = new Uint16Array([100, 200, 300, 400]);
    const buf = writeCOG(data, { width: 2, height: 2, samplesPerPixel: 1, bbox: [0, 0, 1, 1], tileSize: 256 });
    const tiff = await fromArrayBuffer(buf);
    expect(await tiff.getImageCount()).toBe(1);
    const img = await tiff.getImage(0);
    const [band] = await img.readRasters();
    expect(Array.from(band)).toEqual([100, 200, 300, 400]);
  });

  it('reports monotonic progress from overviews through tiles to finalizing', () => {
    const width = 600;
    const height = 400;
    const data = new Uint16Array(width * height);
    data.fill(1234);

    const events = [];
    const buf = writeCOG(data, {
      width,
      height,
      samplesPerPixel: 1,
      bbox: [0, 0, 1, 1],
      tileSize: 256,
      onProgress: (p) => events.push(p),
    });

    const plain = writeCOG(data, {
      width,
      height,
      samplesPerPixel: 1,
      bbox: [0, 0, 1, 1],
      tileSize: 256,
    });
    expect(new Uint8Array(buf)).toEqual(new Uint8Array(plain));

    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.some((e) => e.phase === 'overviews')).toBe(true);
    expect(events.some((e) => e.phase === 'tiles')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ phase: 'finalizing', fraction: 1 });
    for (let i = 1; i < events.length; i++) {
      expect(events[i].fraction).toBeGreaterThanOrEqual(events[i - 1].fraction);
    }
    expect(events[0].fraction).toBeGreaterThan(0);
    expect(events[events.length - 1].fraction).toBe(1);
  });

  it('validates inputs', () => {
    expect(() => writeCOG(new Uint8Array(4), { width: 2, height: 2, bbox: [0, 0, 1, 1] })).toThrow(TypeError);
    expect(() => writeCOG(new Uint16Array(4), { width: 2, height: 2, samplesPerPixel: 2, bbox: [0, 0, 1, 1] })).toThrow(RangeError);
    expect(() => writeCOG(new Uint16Array(4), { width: 2, height: 2, tileSize: 100, bbox: [0, 0, 1, 1] })).toThrow(RangeError);
    expect(() => writeCOG(new Uint16Array(3), { width: 2, height: 2, bbox: [0, 0, 1, 1] })).toThrow(RangeError);
  });
});
