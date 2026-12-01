/**
 * MapLibre WebGL2 custom layer for real-time raster preview.
 *
 * Uploads the cached raw Float32 mosaic arrays (r, g, b, mask) to a GPU
 * texture once per fetch/stream update. Adjusting vmin, vmax, gamma, colour
 * map, or reverse only updates a handful of uniforms and triggers a MapLibre
 * repaint (< 1 ms, no CPU pixel loop, no PNG encode/decode, no Blob URLs).
 */

import { MercatorCoordinate } from 'maplibre-gl';
import { colormapLUT } from './colormap.js';

const VERT_SRC = `#version 300 es
in vec2 a_pos;
in float a_u;
uniform mat4 u_matrix;
out float v_u;
out float v_mercY;

void main() {
  v_u = a_u;
  v_mercY = a_pos.y;
  gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

const float PI = 3.14159265358979323846;

in float v_u;
in float v_mercY;

uniform sampler2D u_data;
uniform sampler2D u_lut;
uniform vec2 u_latRange; // (south, north) in degrees
uniform float u_vmin;
uniform float u_invRng;
uniform float u_gamma;
uniform int u_useColormap;
uniform int u_hasLut;
uniform int u_reversed;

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

  // MapLibre custom layers blend with ONE, ONE_MINUS_SRC_ALPHA (premultiplied).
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

export function createPreviewLayer(id = 'preview-overlay') {
  let map = null;
  let gl = null;
  let program = null;
  let vao = null;
  let vbo = null;
  let dataTex = null;
  let lutTex = null;
  let u = null;
  let maxTexSize = 4096;
  let dataFilter = 0;

  let currentArrays = null;
  let currentBbox = null;
  let currentViz = { vmin: 0, vmax: 3000, gamma: 1, colormap: 'gray', colormapReversed: false };
  let currentMode = 'rgb';
  let visible = true;

  let dataDirty = false;
  let quadDirty = false;
  let lutDirty = true;
  let uploadedColormap = null;
  let packScratch = null;
  let texW = 0;
  let texH = 0;

  const customLayer = {
    id,
    type: 'custom',
    renderingMode: '2d',

    onAdd(mapInstance, glCtx) {
      map = mapInstance;
      gl = glCtx;
      const rawMax = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
      const isMobile = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
      maxTexSize = isMobile ? Math.min(rawMax, 2048) : rawMax;
      dataFilter = gl.getExtension('OES_texture_float_linear') ? gl.LINEAR : gl.NEAREST;

      program = createProgram(gl);
      u = {
        matrix: gl.getUniformLocation(program, 'u_matrix'),
        data: gl.getUniformLocation(program, 'u_data'),
        lut: gl.getUniformLocation(program, 'u_lut'),
        latRange: gl.getUniformLocation(program, 'u_latRange'),
        vmin: gl.getUniformLocation(program, 'u_vmin'),
        invRng: gl.getUniformLocation(program, 'u_invRng'),
        gamma: gl.getUniformLocation(program, 'u_gamma'),
        useColormap: gl.getUniformLocation(program, 'u_useColormap'),
        hasLut: gl.getUniformLocation(program, 'u_hasLut'),
        reversed: gl.getUniformLocation(program, 'u_reversed'),
      };

      vao = gl.createVertexArray();
      vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, 4 * 3 * 4, gl.DYNAMIC_DRAW);
      const aPos = gl.getAttribLocation(program, 'a_pos');
      const aU = gl.getAttribLocation(program, 'a_u');
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 12, 0);
      gl.enableVertexAttribArray(aU);
      gl.vertexAttribPointer(aU, 1, gl.FLOAT, false, 12, 8);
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
      gl.bindTexture(gl.TEXTURE_2D, null);

      texW = 0;
      texH = 0;
      uploadedColormap = null;
      dataDirty = !!currentArrays;
      quadDirty = !!currentBbox;
      lutDirty = true;
    },

    onRemove(_mapInstance, glCtx) {
      if (dataTex) glCtx.deleteTexture(dataTex);
      if (lutTex) glCtx.deleteTexture(lutTex);
      if (vbo) glCtx.deleteBuffer(vbo);
      if (vao) glCtx.deleteVertexArray(vao);
      if (program) glCtx.deleteProgram(program);
      gl = null;
      program = vao = vbo = dataTex = lutTex = u = null;
      texW = texH = 0;
    },

    render(glCtx, options) {
      if (!visible || !currentArrays || !currentBbox || !program) return;

      if (quadDirty) {
        const [w, s, e, n] = currentBbox;
        const nw = MercatorCoordinate.fromLngLat([w, n]);
        const se = MercatorCoordinate.fromLngLat([e, s]);
        const verts = new Float32Array([
          nw.x, nw.y, 0,
          se.x, nw.y, 1,
          nw.x, se.y, 0,
          se.x, se.y, 1,
        ]);
        glCtx.bindBuffer(glCtx.ARRAY_BUFFER, vbo);
        glCtx.bufferSubData(glCtx.ARRAY_BUFFER, 0, verts);
        quadDirty = false;
      }

      if (dataDirty) {
        const packed = packFloatRGBA(currentArrays, maxTexSize, packScratch);
        packScratch = packed.data;
        glCtx.activeTexture(glCtx.TEXTURE0);
        glCtx.bindTexture(glCtx.TEXTURE_2D, dataTex);
        glCtx.pixelStorei(glCtx.UNPACK_FLIP_Y_WEBGL, 0);
        glCtx.pixelStorei(glCtx.UNPACK_ALIGNMENT, 4);
        if (packed.width === texW && packed.height === texH) {
          glCtx.texSubImage2D(glCtx.TEXTURE_2D, 0, 0, 0, packed.width, packed.height, glCtx.RGBA, glCtx.FLOAT, packed.data);
        } else {
          glCtx.texImage2D(glCtx.TEXTURE_2D, 0, glCtx.RGBA32F, packed.width, packed.height, 0, glCtx.RGBA, glCtx.FLOAT, packed.data);
          texW = packed.width;
          texH = packed.height;
        }
        dataDirty = false;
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
        glCtx.activeTexture(glCtx.TEXTURE1);
        glCtx.bindTexture(glCtx.TEXTURE_2D, lutTex);
        glCtx.pixelStorei(glCtx.UNPACK_FLIP_Y_WEBGL, 0);
        glCtx.pixelStorei(glCtx.UNPACK_ALIGNMENT, 4);
        glCtx.texImage2D(glCtx.TEXTURE_2D, 0, glCtx.RGBA, 256, 1, 0, glCtx.RGBA, glCtx.UNSIGNED_BYTE, rgba);
        uploadedColormap = currentViz.colormap;
        lutDirty = false;
      }

      glCtx.useProgram(program);
      glCtx.bindVertexArray(vao);

      glCtx.activeTexture(glCtx.TEXTURE0);
      glCtx.bindTexture(glCtx.TEXTURE_2D, dataTex);
      glCtx.uniform1i(u.data, 0);

      glCtx.activeTexture(glCtx.TEXTURE1);
      glCtx.bindTexture(glCtx.TEXTURE_2D, lutTex);
      glCtx.uniform1i(u.lut, 1);

      const matrix = options.defaultProjectionData?.mainMatrix ?? options.modelViewProjectionMatrix;
      glCtx.uniformMatrix4fv(u.matrix, false, matrix);
      glCtx.uniform2f(u.latRange, currentBbox[1], currentBbox[3]);
      glCtx.uniform1f(u.vmin, currentViz.vmin);
      glCtx.uniform1f(u.invRng, 1 / ((currentViz.vmax - currentViz.vmin) || 1));
      glCtx.uniform1f(u.gamma, currentViz.gamma);
      glCtx.uniform1i(u.useColormap, useColormap ? 1 : 0);
      glCtx.uniform1i(u.hasLut, lut ? 1 : 0);
      glCtx.uniform1i(u.reversed, currentViz.colormapReversed ? 1 : 0);

      glCtx.enable(glCtx.BLEND);
      glCtx.blendFunc(glCtx.ONE, glCtx.ONE_MINUS_SRC_ALPHA);
      glCtx.drawArrays(glCtx.TRIANGLE_STRIP, 0, 4);

      glCtx.bindVertexArray(null);
      glCtx.activeTexture(glCtx.TEXTURE0);
    },
  };

  function ensureAttached(mapInstance) {
    map = mapInstance;
    if (!map.getLayer(id)) {
      const before = map.getLayer('draw-box-fill') ? 'draw-box-fill' : undefined;
      map.addLayer(customLayer, before);
    }
  }

  return {
    attach(mapInstance) {
      ensureAttached(mapInstance);
      mapInstance.triggerRepaint();
    },

    setData(arrays, bbox, viz, mode) {
      currentArrays = arrays;
      currentBbox = bbox;
      if (viz) currentViz = viz;
      if (mode) currentMode = mode;
      dataDirty = true;
      quadDirty = true;
      if (map) {
        ensureAttached(map);
        map.triggerRepaint();
      }
    },

    setViz(viz, mode) {
      if (viz.colormap !== currentViz.colormap) lutDirty = true;
      currentViz = viz;
      currentMode = mode;
      map?.triggerRepaint();
    },

    setVisible(v) {
      visible = v;
      map?.triggerRepaint();
    },

    clear() {
      currentArrays = null;
      currentBbox = null;
      packScratch = null;
      dataDirty = false;
      quadDirty = false;
      if (gl && dataTex && (texW || texH)) {
        gl.bindTexture(gl.TEXTURE_2D, dataTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
        gl.bindTexture(gl.TEXTURE_2D, null);
        texW = texH = 0;
      }
      map?.triggerRepaint();
    },
  };
}
