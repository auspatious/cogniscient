/**
 * Dedicated Web Worker for off-main-thread Cloud-Optimized GeoTIFF encoding.
 * Receives the cropped interleaved pixel buffer zero-copy via transfer, runs
 * writeCOG() with live progress updates, and transfers the finished GeoTIFF
 * ArrayBuffer back to the main thread.
 */

import { writeCOG } from './cog-writer.js';

self.addEventListener('message', (e) => {
  const {
    buffer,
    isFloat,
    width,
    height,
    samplesPerPixel,
    bbox,
    nodata,
    tileSize,
    overviews,
    compressionLevel,
  } = e.data;

  try {
    const data = isFloat ? new Float32Array(buffer) : new Uint16Array(buffer);
    const outBuffer = writeCOG(data, {
      width,
      height,
      samplesPerPixel,
      bbox,
      nodata,
      tileSize,
      overviews,
      compressionLevel,
      onProgress(progress) {
        self.postMessage({ type: 'progress', ...progress });
      },
    });
    self.postMessage({ type: 'done', buffer: outBuffer }, [outBuffer]);
  } catch (err) {
    self.postMessage({ type: 'error', message: err?.message ?? String(err) });
  }
});
