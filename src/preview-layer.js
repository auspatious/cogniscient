/**
 * GPU-accelerated real-time raster preview layer for MapLibre GL.
 *
 * Uploads the cached raw Float32 mosaic arrays (r, g, b, mask) once per
 * fetch/stream update into an offscreen WebGL2 canvas, runs the Mercator-warp
 * + stretch/gamma/colormap shader on the GPU (< 1 ms per slider drag), and
 * feeds the resulting canvas into a native MapLibre `image` source + `raster`
 * layer via `updateImage({ image: canvas })` (no CPU pixel loop, no PNG
 * encode/decode, no Blob URLs).
 *
 * Using a native `raster` layer rather than a `custom` layer allows MapLibre's
 * render-to-texture pipeline to drape the preview accurately onto 3D terrain
 * instead of rendering flat at elevation 0.
 */

import { MercatorCoordinate } from 'maplibre-gl';
import { colormapLUT } from './colormap.js';

const VERT_SRC = `#version 300 es
in vec2 a_pos;
in float a_u;
in float a_mercY;
out float v_u;
out float v_mercY;

void main() {
  v_u = a_u;
  v_mercY = a_mercY;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

const float PI = 3.14159265358979323846;

in float v_u;
in float v_mercY;

uniform sampler2D u_data;
uniform sampler2D u_lut;
uniform sampler2D u_cloudField;
uniform vec2 u_latRange; // (south, north) in degrees
uniform float u_vmin;
uniform float u_invRng;
uniform float u_gamma;
uniform int u_useColormap;
uniform int u_hasLut;
uniform int u_reversed;
uniform float u_cloudCutout;
uniform vec3 u_cloudFill;

out vec4 fragColor;

float stretch(float v) {
  float x = clamp((v - u_vmin) * u_invRng, 0.0, 1.0);
  if (u_gamma == 1.0 || x <= 0.0 || x >= 1.0) return x;
  return pow(x, u_gamma);
}

void main() {
  // Exact inverse Web Mercator Y → WGS-84 latitude so equirectangular rasters
  // align sub-pixel accurately with the drawn box even across large extents.
  float lat = degrees(atan(sinh(PI * (1.0 - 2.0 * v_mercY))));
  float v = (u_latRange.y - lat) / (u_latRange.y - u_latRange.x);
  if (v < 0.0 || v > 1.0) discard;

  vec4 raw = texture(u_data, vec2(v_u, v));
  if (raw.a <= 0.001) discard;

  // Un-premultiply valid data so hardware LINEAR filtering never bleeds dark
  // nodata (0) into valid edge pixels — works for negative/zero indices too.
  vec3 val = raw.rgb / raw.a;
  vec3 color;

  if (u_useColormap != 0) {
    float t = stretch(val.r);
    if (u_reversed != 0) t = 1.0 - t;
    if (u_hasLut != 0) {
      color = texture(u_lut, vec2((t * 255.0 + 0.5) / 256.0, 0.5)).rgb;
    } else {
      color = vec3(t);
    }
  } else {
    color = vec3(stretch(val.r), stretch(val.g), stretch(val.b));
  }

  // Fill ground footprints left by lifted 3D clouds with the scene's dark
  // shadow/ground tone so the image stays solid instead of punching holes.
  if (u_cloudCutout > 0.001) {
    float cut = texture(u_cloudField, vec2(v_u, v)).a;
    color = mix(color, u_cloudFill, clamp(u_cloudCutout * cut, 0.0, 1.0));
  }

  // Offscreen canvas uses premultipliedAlpha: true so MapLibre's Texture
  // upload (UNPACK_PREMULTIPLY_ALPHA_WEBGL = true) is a direct 1:1 GPU copy.
  fragColor = vec4(color * raw.a, raw.a);
}
`;

function compileShader(gl, type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Preview shader compile failed: ${err}`);
  }
  return shader;
}

function createProgram(gl) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const err = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Preview shader link failed: ${err}`);
  }
  return program;
}

function packFloatRGBA(arrays, maxTexSize, scratch) {
  const { r, g, b, mask, width, height } = arrays;
  const step = Math.max(1, Math.ceil(Math.max(width, height) / maxTexSize));
  const outW = Math.ceil(width / step);
  const outH = Math.ceil(height / step);
  const len = outW * outH * 4;
  const buf = scratch && scratch.length === len ? scratch : new Float32Array(len);

  if (step === 1) {
    for (let i = 0, n = width * height; i < n; i++) {
      const o = i * 4;
      if (mask[i]) {
        buf[o] = r[i];
        buf[o + 1] = g[i];
        buf[o + 2] = b[i];
        buf[o + 3] = 1;
      } else {
        buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0;
      }
    }
  } else {
    for (let y = 0; y < outH; y++) {
      const sy = Math.min(height - 1, y * step);
      for (let x = 0; x < outW; x++) {
        const si = sy * width + Math.min(width - 1, x * step);
        const o = (y * outW + x) * 4;
        if (mask[si]) {
          buf[o] = r[si];
          buf[o + 1] = g[si];
          buf[o + 2] = b[si];
          buf[o + 3] = 1;
        } else {
          buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0;
        }
      }
    }
  }
  return { data: buf, width: outW, height: outH };
}

function bboxToCoordinates([w, s, e, n]) {
  return [
    [w, n],
    [e, n],
    [e, s],
    [w, s],
  ];
}

/**
 * Computes a dark scene-matched fill colour [0..1] for the ground footprints
 * left behind by lifted 3D clouds: prefers the average of real Sentinel-2
 * cloud-shadow pixels (SCL 3), falling back to the darkest 20% of clear ground
 * pixels, or dark charcoal for non-RGB modes.
 */
function computeCloudFill(arrays, viz, mode) {
  if (!arrays || mode !== 'rgb') return [0.06, 0.07, 0.08];
  const { r, g, b, mask, scl, width, height } = arrays;
  const n = width * height;
  const step = Math.max(1, Math.floor(n / 4000));

  let sr = 0, sg = 0, sb = 0, sc = 0;
  const clear = [];
  for (let i = 0; i < n; i += step) {
    if (!mask[i]) continue;
    const code = scl ? scl[i] : 0;
    if (code === 8 || code === 9 || code === 10) continue;
    if (code === 3) {
      sr += r[i]; sg += g[i]; sb += b[i]; sc++;
    } else {
      clear.push([r[i] + g[i] + b[i], r[i], g[i], b[i]]);
    }
  }

  let rawR = 0, rawG = 0, rawB = 0, darken = 0.85;
  if (sc >= 12) {
    rawR = sr / sc; rawG = sg / sc; rawB = sb / sc;
  } else if (clear.length) {
    clear.sort((a, b) => a[0] - b[0]);
    const take = Math.max(1, Math.ceil(clear.length * 0.2));
    for (let i = 0; i < take; i++) {
      rawR += clear[i][1]; rawG += clear[i][2]; rawB += clear[i][3];
    }
    rawR /= take; rawG /= take; rawB /= take;
    darken = 0.6;
  } else {
    return [0.06, 0.07, 0.08];
  }

  const invRng = 1 / ((viz.vmax - viz.vmin) || 1);
  const st = (v) => {
    const x = Math.max(0, Math.min(1, (v - viz.vmin) * invRng));
    const y = viz.gamma === 1 || x <= 0 || x >= 1 ? x : Math.pow(x, viz.gamma);
    return Math.min(0.28, y * darken);
  };
  return [st(rawR), st(rawG), st(rawB)];
}

export function createPreviewLayer(id = 'preview-overlay') {
  let map = null;
  let canvas = null;
  let gl = null;
  let program = null;
  let vao = null;
  let vbo = null;
  let dataTex = null;
  let lutTex = null;
  let cloudFieldTex = null;
  let u = null;
  let maxTexSize = 4096;
  let dataFilter = 0;

  let currentArrays = null;
  let currentCloudFields = null;
  let currentBbox = null;
  let currentViz = { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray', colormapReversed: false };
  let currentMode = 'rgb';
  let visible = true;
  let cloudCutout = 0;

  let dataDirty = false;
  let cloudFieldDirty = false;
  let quadDirty = false;
  let lutDirty = true;
  let uploadedColormap = null;
  let packScratch = null;
  let texW = 0;
  let texH = 0;
  let cloudW = 0;
  let cloudH = 0;

  function resetGlState() {
    gl = null;
    program = vao = vbo = dataTex = lutTex = cloudFieldTex = u = null;
    texW = texH = cloudW = cloudH = 0;
    uploadedColormap = null;
    dataDirty = !!currentArrays;
    cloudFieldDirty = !!currentCloudFields?.rgba;
    quadDirty = !!currentBbox;
    lutDirty = true;
  }

  function ensureGl() {
    if (gl && !gl.isContextLost()) return true;
    canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      resetGlState();
    });
    const ctx = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!ctx) return false;
    gl = ctx;

    const rawMax = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    const isMobile = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    maxTexSize = isMobile ? Math.min(rawMax, 2048) : rawMax;
    dataFilter = gl.getExtension('OES_texture_float_linear') ? gl.LINEAR : gl.NEAREST;

    program = createProgram(gl);
    u = {
      data: gl.getUniformLocation(program, 'u_data'),
      lut: gl.getUniformLocation(program, 'u_lut'),
      cloudField: gl.getUniformLocation(program, 'u_cloudField'),
      latRange: gl.getUniformLocation(program, 'u_latRange'),
      vmin: gl.getUniformLocation(program, 'u_vmin'),
      invRng: gl.getUniformLocation(program, 'u_invRng'),
      gamma: gl.getUniformLocation(program, 'u_gamma'),
      useColormap: gl.getUniformLocation(program, 'u_useColormap'),
      hasLut: gl.getUniformLocation(program, 'u_hasLut'),
      reversed: gl.getUniformLocation(program, 'u_reversed'),
      cloudCutout: gl.getUniformLocation(program, 'u_cloudCutout'),
      cloudFill: gl.getUniformLocation(program, 'u_cloudFill'),
    };

    vao = gl.createVertexArray();
    vbo = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, 4 * 4 * 4, gl.DYNAMIC_DRAW);
    const aPos = gl.getAttribLocation(program, 'a_pos');
    const aU = gl.getAttribLocation(program, 'a_u');
    const aMercY = gl.getAttribLocation(program, 'a_mercY');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(aU);
    gl.vertexAttribPointer(aU, 1, gl.FLOAT, false, 16, 8);
    gl.enableVertexAttribArray(aMercY);
    gl.vertexAttribPointer(aMercY, 1, gl.FLOAT, false, 16, 12);
    gl.bindVertexArray(null);

    dataTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dataTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, dataFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, dataFilter);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));

    lutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, lutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    cloudFieldTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, cloudFieldTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.bindTexture(gl.TEXTURE_2D, null);

    texW = 0;
    texH = 0;
    cloudW = 0;
    cloudH = 0;
    uploadedColormap = null;
    dataDirty = !!currentArrays;
    cloudFieldDirty = !!currentCloudFields?.rgba;
    quadDirty = !!currentBbox;
    lutDirty = true;
    return true;
  }

  function renderToCanvas() {
    if (!currentArrays || !currentBbox) return false;
    if (!ensureGl()) return false;

    if (quadDirty) {
      const [w, s, e, n] = currentBbox;
      const nw = MercatorCoordinate.fromLngLat([w, n]);
      const se = MercatorCoordinate.fromLngLat([e, s]);
      // Clip y=+1 maps to top of DOM canvas (north / nw.y); y=-1 maps to bottom (south / se.y).
      const verts = new Float32Array([
        -1,  1, 0, nw.y,
         1,  1, 1, nw.y,
        -1, -1, 0, se.y,
         1, -1, 1, se.y,
      ]);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, verts);
      quadDirty = false;
    }

    if (dataDirty) {
      const packed = packFloatRGBA(currentArrays, maxTexSize, packScratch);
      packScratch = packed.data;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dataTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      if (packed.width === texW && packed.height === texH) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, packed.width, packed.height, gl.RGBA, gl.FLOAT, packed.data);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, packed.width, packed.height, 0, gl.RGBA, gl.FLOAT, packed.data);
        texW = packed.width;
        texH = packed.height;
      }
      dataDirty = false;
    }

    if (!texW || !texH) return false;
    if (canvas.width !== texW || canvas.height !== texH) {
      canvas.width = texW;
      canvas.height = texH;
    }

    const useColormap = currentMode !== 'rgb';
    const lut = useColormap ? colormapLUT(currentViz.colormap) : null;
    if (lut && (lutDirty || uploadedColormap !== currentViz.colormap)) {
      const rgba = new Uint8Array(256 * 4);
      for (let i = 0; i < 256; i++) {
        rgba[i * 4] = lut[i * 3];
        rgba[i * 4 + 1] = lut[i * 3 + 1];
        rgba[i * 4 + 2] = lut[i * 3 + 2];
        rgba[i * 4 + 3] = 255;
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, lutTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      uploadedColormap = currentViz.colormap;
      lutDirty = false;
    }

    if (cloudFieldDirty && cloudFieldTex) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, cloudFieldTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      if (currentCloudFields?.rgba) {
        const cw = currentCloudFields.width;
        const ch = currentCloudFields.height;
        const step = Math.max(1, Math.ceil(Math.max(cw, ch) / maxTexSize));
        let uploadData = currentCloudFields.rgba;
        let uw = cw;
        let uh = ch;
        if (step > 1) {
          uw = Math.ceil(cw / step);
          uh = Math.ceil(ch / step);
          uploadData = new Uint8Array(uw * uh * 4);
          for (let y = 0; y < uh; y++) {
            const sy = Math.min(ch - 1, y * step);
            for (let x = 0; x < uw; x++) {
              const si = (sy * cw + Math.min(cw - 1, x * step)) * 4;
              const di = (y * uw + x) * 4;
              uploadData[di] = currentCloudFields.rgba[si];
              uploadData[di + 1] = currentCloudFields.rgba[si + 1];
              uploadData[di + 2] = currentCloudFields.rgba[si + 2];
              uploadData[di + 3] = currentCloudFields.rgba[si + 3];
            }
          }
        }
        if (uw === cloudW && uh === cloudH) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, uw, uh, gl.RGBA, gl.UNSIGNED_BYTE, uploadData);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, uw, uh, 0, gl.RGBA, gl.UNSIGNED_BYTE, uploadData);
          cloudW = uw;
          cloudH = uh;
        }
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        cloudW = 0;
        cloudH = 0;
      }
      cloudFieldDirty = false;
    }

    gl.viewport(0, 0, texW, texH);
    gl.disable(gl.BLEND);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(program);
    gl.bindVertexArray(vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, dataTex);
    gl.uniform1i(u.data, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, lutTex);
    gl.uniform1i(u.lut, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, cloudFieldTex);
    gl.uniform1i(u.cloudField, 2);

    gl.uniform2f(u.latRange, currentBbox[1], currentBbox[3]);
    gl.uniform1f(u.vmin, currentViz.vmin);
    gl.uniform1f(u.invRng, 1 / ((currentViz.vmax - currentViz.vmin) || 1));
    gl.uniform1f(u.gamma, currentViz.gamma);
    gl.uniform1i(u.useColormap, useColormap ? 1 : 0);
    gl.uniform1i(u.hasLut, lut ? 1 : 0);
    gl.uniform1i(u.reversed, currentViz.colormapReversed ? 1 : 0);
    const activeCutout = currentCloudFields?.rgba ? cloudCutout : 0;
    gl.uniform1f(u.cloudCutout, activeCutout);
    if (activeCutout > 0.001) {
      const [fr, fg, fb] = computeCloudFill(currentArrays, currentViz, currentMode);
      gl.uniform3f(u.cloudFill, fr, fg, fb);
    } else {
      gl.uniform3f(u.cloudFill, 0.06, 0.07, 0.08);
    }

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  function removeFromMap() {
    if (!map || !map.getStyle?.()) return;
    if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(id)) map.removeSource(id);
  }

  function syncMapLayer() {
    if (!map || !map.getStyle?.()) return;
    if (!currentArrays || !currentBbox) {
      removeFromMap();
      return;
    }
    if (!renderToCanvas()) return;

    const coordinates = bboxToCoordinates(currentBbox);
    const existing = map.getSource(id);
    if (!existing) {
      map.addSource(id, { type: 'image', coordinates });
    }
    if (!map.getLayer(id)) {
      const before = map.getLayer('draw-box-fill') ? 'draw-box-fill' : undefined;
      map.addLayer(
        {
          id,
          type: 'raster',
          source: id,
          layout: { visibility: visible ? 'visible' : 'none' },
          paint: {
            'raster-fade-duration': 0,
            'raster-resampling': 'linear',
          },
        },
        before,
      );
    } else {
      map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
    }
    map.getSource(id)?.updateImage({ image: canvas, coordinates });
    map.triggerRepaint();
  }

  return {
    attach(mapInstance) {
      map = mapInstance;
      syncMapLayer();
    },

    setData(arrays, bbox, viz, mode) {
      currentArrays = arrays;
      currentBbox = bbox;
      if (viz) currentViz = viz;
      if (mode) currentMode = mode;
      dataDirty = true;
      quadDirty = true;
      syncMapLayer();
    },

    setViz(viz, mode) {
      if (viz.colormap !== currentViz.colormap) lutDirty = true;
      currentViz = viz;
      currentMode = mode;
      if (currentArrays && currentBbox) syncMapLayer();
    },

    setVisible(v) {
      visible = v;
      if (map?.getStyle?.() && map.getLayer(id)) {
        map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
        map.triggerRepaint();
      }
    },

    setCloudCutout(fields, amount) {
      if (fields !== undefined) {
        currentCloudFields = fields;
        cloudFieldDirty = true;
      }
      cloudCutout = Math.max(0, Math.min(1, amount ?? 0));
      if (currentArrays && currentBbox) syncMapLayer();
    },

    clear() {
      currentArrays = null;
      currentCloudFields = null;
      currentBbox = null;
      packScratch = null;
      dataDirty = false;
      cloudFieldDirty = false;
      quadDirty = false;
      if (gl && !gl.isContextLost() && dataTex && (texW || texH)) {
        gl.bindTexture(gl.TEXTURE_2D, dataTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
        if (cloudFieldTex) {
          gl.bindTexture(gl.TEXTURE_2D, cloudFieldTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        }
        gl.bindTexture(gl.TEXTURE_2D, null);
        texW = texH = cloudW = cloudH = 0;
        if (canvas) {
          canvas.width = 1;
          canvas.height = 1;
        }
      }
      removeFromMap();
      map?.triggerRepaint();
    },
  };
}
