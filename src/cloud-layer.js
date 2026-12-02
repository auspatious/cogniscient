/**
 * Experimental 3D volumetric sky-cloud custom layer for MapLibre GL v6.
 *
 * Lifts Sentinel-2 SCL cloud (classes 8 & 9) and thin cirrus (class 10) pixels
 * off the terrain into the 3D sky using multi-slice volumetric WebGL2
 * rendering:
 *   - 20 stacked cumulus slices with multi-scale dome sculpting, 3D FBM
 *     cauliflower detail, Beer-Lambert vertical sky/sun lighting, directional
 *     dome-gradient shading, silver-lining rim glow, and live Sentinel-2 RGB
 *     cloud radiance.
 *   - 4 high-altitude translucent anisotropic cirrus slices floating ~5.5 km
 *     above the cumulus deck with an ice-crystal tint.
 *   - Adaptive altitude baseline sampled from MapLibre's 3D terrain so clouds
 *     sit naturally above valleys & plateaus while tall peaks poke through via
 *     MapLibre's hardware 3D depth buffer (`renderingMode: '3d'`).
 *   - Smooth lift-off / land animation when toggled or newly loaded.
 */

import { MercatorCoordinate } from 'maplibre-gl';

const CUMULUS_SLICES = 36;
const CIRRUS_SLICES = 6;

const VERT_SRC = `#version 300 es
in vec2 a_pos;
in float a_u;

uniform mat4 u_matrix;
uniform float u_altZ;

out float v_u;
out float v_mercY;

void main() {
  v_u = a_u;
  v_mercY = a_pos.y;
  gl_Position = u_matrix * vec4(a_pos, u_altZ, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

const float PI = 3.14159265358979323846;

in float v_u;
in float v_mercY;

uniform sampler2D u_data;
uniform sampler2D u_cloudField; // R=cumulus density, G=dome height, B=cirrus density
uniform vec2 u_latRange;        // (south, north) in degrees
uniform vec2 u_boxKm;           // (widthKm, heightKm) for physical-scale puff detail
uniform vec2 u_sunStep;         // UV step toward sun for dome slope shading
uniform float u_vmin;
uniform float u_invRng;
uniform float u_gamma;
uniform int u_isRgb;
uniform int u_pass;             // 0 = cumulus volumetric slice, 1 = high cirrus slice
uniform float u_sliceH;         // normalized [0..1] slice height within deck
uniform float u_opacity;        // overall opacity (fades smoothly during lift animation)
uniform float u_time;           // subtle slow atmospheric drift

out vec4 fragColor;

float hash3(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);

  float n000 = hash3(i + vec3(0.0, 0.0, 0.0));
  float n100 = hash3(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash3(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash3(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash3(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash3(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash3(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash3(i + vec3(1.0, 1.0, 1.0));

  float nx00 = mix(n000, n100, f.x);
  float nx10 = mix(n010, n110, f.x);
  float nx01 = mix(n001, n101, f.x);
  float nx11 = mix(n011, n111, f.x);

  float nxy0 = mix(nx00, nx10, f.y);
  float nxy1 = mix(nx01, nx11, f.y);
  return mix(nxy0, nxy1, f.z);
}

float fbm3(vec3 p) {
  float v = 0.0;
  float amp = 0.55;
  for (int i = 0; i < 3; i++) {
    v += amp * noise3(p);
    p = p * 2.07 + vec3(13.7, 7.3, 5.1);
    amp *= 0.48;
  }
  return v;
}

float stretch(float v) {
  float x = clamp((v - u_vmin) * u_invRng, 0.0, 1.0);
  if (u_gamma == 1.0 || x <= 0.0 || x >= 1.0) return x;
  return pow(x, u_gamma);
}

vec3 sampleSentinelAlbedo(vec2 uv) {
  if (u_isRgb == 0) return vec3(0.95, 0.96, 0.98);
  vec4 raw = texture(u_data, uv);
  if (raw.a <= 0.01) return vec3(0.94, 0.95, 0.97);
  vec3 val = raw.rgb / raw.a;
  vec3 rgb = vec3(stretch(val.r), stretch(val.g), stretch(val.b));
  // Keep clouds luminous even under darker user stretch settings while
  // preserving natural warm/cool Sentinel-2 cloud highlights.
  return mix(vec3(0.94, 0.95, 0.97), clamp(rgb, 0.55, 1.0), 0.52);
}

void main() {
  float lat = degrees(atan(sinh(PI * (1.0 - 2.0 * v_mercY))));
  float v = (u_latRange.y - lat) / (u_latRange.y - u_latRange.x);
  if (v < 0.0 || v > 1.0) discard;

  vec2 uv = vec2(v_u, v);
  vec4 field = texture(u_cloudField, uv);
  vec2 kmCoord = uv * u_boxKm;

  if (u_pass == 1) {
    // High-altitude wispy ice-crystal cirrus
    float cirrus = field.b;
    if (cirrus < 0.025) discard;

    vec3 streakCoord = vec3(kmCoord.x * 0.42 + u_time * 0.06, kmCoord.y * 1.15, u_sliceH * 1.6);
    float wisp = fbm3(streakCoord);
    float vertEnv = sin(clamp(u_sliceH, 0.0, 1.0) * PI);
    float alpha = cirrus * smoothstep(0.18, 0.78, wisp) * (0.4 + 0.6 * vertEnv) * 0.17 * u_opacity;
    if (alpha < 0.003) discard;

    vec3 iceTint = mix(vec3(0.84, 0.90, 0.98), vec3(0.98, 0.99, 1.0), u_sliceH * 0.6 + wisp * 0.4);
    fragColor = vec4(iceTint * alpha, alpha);
    return;
  }

  // Volumetric cumulus deck (SCL 8 & 9)
  float density = field.r;
  if (density < 0.025) discard;
  float dome = field.g;

  // Multi-scale cauliflower billow noise in physical km coordinates
  vec3 nPos = vec3(kmCoord * 0.72 + vec2(u_time * 0.03, u_time * 0.012), u_sliceH * 2.4);
  float billow = fbm3(nPos);

  // Rounded cumulus silhouette: flat-ish condensation base (h ≈ 0.08..0.20)
  // that widens at the belly and tapers inward into billowing turrets toward h → 1.
  float baseH = 0.04 + (1.0 - density) * 0.16 + (billow - 0.5) * 0.06;
  float topH = 0.18 + dome * 0.78 + (billow - 0.45) * 0.28;

  float baseFade = smoothstep(baseH - 0.08, baseH + 0.16, u_sliceH);
  float topFade = 1.0 - smoothstep(topH - 0.28, topH + 0.05, u_sliceH);
  float vertMask = baseFade * topFade;
  if (vertMask < 0.008) discard;

  // Taper horizontal cloud cross-section upward so turrets round off smoothly
  // instead of extruding straight vertical walls.
  float heightTaper = pow(clamp(u_sliceH, 0.0, 1.0), 1.35);
  float radialField = density * (1.0 - 0.45 * heightTaper) + dome * (0.55 * heightTaper) + (billow - 0.5) * 0.28;
  float threshold = mix(0.10, 0.56, heightTaper);
  float puff = smoothstep(threshold, threshold + 0.34, radialField);

  float sliceAlpha = puff * vertMask * 0.24 * u_opacity;
  if (sliceAlpha < 0.003) discard;

  // Directional sun-slope shading from the cloud dome heightfield
  float domeSun = texture(u_cloudField, clamp(uv + u_sunStep, 0.0, 1.0)).g;
  float sunSlope = clamp(0.54 + (dome - domeSun) * 3.6 + (billow - 0.5) * 0.40, 0.0, 1.0);

  // Beer-Lambert-inspired vertical lighting: cool slate belly → warm sunlit crown
  vec3 shadowTint = vec3(0.68, 0.75, 0.86);
  vec3 midTint = vec3(0.92, 0.94, 0.97);
  vec3 crownTint = vec3(1.04, 1.01, 0.96);

  float heightLight = smoothstep(0.0, 0.90, u_sliceH);
  vec3 vertLight = mix(shadowTint, midTint, smoothstep(0.0, 0.45, heightLight));
  vertLight = mix(vertLight, crownTint, smoothstep(0.35, 1.0, heightLight));

  // Combine vertical + directional sun shading + forward-scattered silver lining at thin rims
  float rim = (1.0 - dome) * puff * smoothstep(0.20, 0.85, u_sliceH);
  vec3 lighting = vertLight * mix(0.84, 1.08, sunSlope) + vec3(0.11, 0.10, 0.08) * rim;

  vec3 albedo = sampleSentinelAlbedo(uv);
  vec3 color = clamp(albedo * lighting, 0.0, 1.0);

  fragColor = vec4(color * sliceAlpha, sliceAlpha);
}
`;

function compileShader(gl, type, src) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Cloud shader compile failed: ${err}`);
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
    throw new Error(`Cloud shader link failed: ${err}`);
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

function downsampleRGBA8(rgba, width, height, maxTexSize) {
  const step = Math.max(1, Math.ceil(Math.max(width, height) / maxTexSize));
  if (step === 1) return { data: rgba, width, height };
  const outW = Math.ceil(width / step);
  const outH = Math.ceil(height / step);
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(height - 1, y * step);
    for (let x = 0; x < outW; x++) {
      const si = (sy * width + Math.min(width - 1, x * step)) * 4;
      const di = (y * outW + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = rgba[si + 3];
    }
  }
  return { data: out, width: outW, height: outH };
}

function easeOutCubic(t) {
  return 1 - Math.pow(1 - t, 3);
}

/**
 * Samples terrain elevation across a 3×3 grid inside `bbox` to adapt the
 * cloud base cleanly for both coastal cities and high mountain plateaus.
 */
function estimateBaseElevation(map, bbox) {
  if (!map?.queryTerrainElevation || !bbox) return 0;
  const [w, s, e, n] = bbox;
  const samples = [];
  for (const fx of [0.2, 0.5, 0.8]) {
    for (const fy of [0.2, 0.5, 0.8]) {
      const elev = map.queryTerrainElevation([w + (e - w) * fx, s + (n - s) * fy], { exaggerated: false });
      if (Number.isFinite(elev) && elev > 0) samples.push(elev);
    }
  }
  if (!samples.length) return 0;
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

export function createCloudLayer(id = 'sky-clouds-3d') {
  let map = null;
  let gl = null;
  let program = null;
  let vao = null;
  let vbo = null;
  let dataTex = null;
  let fieldTex = null;
  let u = null;
  let maxTexSize = 2048;
  let dataFilter = 0;

  let currentArrays = null;
  let currentFields = null;
  let currentBbox = null;
  let currentViz = { vmin: 0, vmax: 3000, gamma: 1 };
  let currentMode = 'rgb';
  let visible = true;
  let enabled = false;

  let dataDirty = false;
  let fieldDirty = false;
  let quadDirty = false;
  let packScratch = null;
  let texW = 0;
  let texH = 0;
  let fieldW = 0;
  let fieldH = 0;
  let boxKm = [20, 20];
  let mercZPerMeter = 0;
  let baseTerrainElev = 0;

  // Smooth lift-off / land animation state
  let liftCurrent = 0;
  let liftFrom = 0;
  let liftTarget = 0;
  let liftStartMs = 0;
  let liftDurationMs = 650;

  function startLift(target, durationMs = 650) {
    liftFrom = liftCurrent;
    liftTarget = target;
    liftStartMs = performance.now();
    liftDurationMs = durationMs;
    map?.triggerRepaint();
  }

  function stepLift(now) {
    if (liftCurrent === liftTarget) return false;
    const t = Math.min(1, (now - liftStartMs) / Math.max(1, liftDurationMs));
    liftCurrent = liftFrom + (liftTarget - liftFrom) * easeOutCubic(t);
    if (t >= 1) liftCurrent = liftTarget;
    return liftCurrent !== liftTarget;
  }

  const customLayer = {
    id,
    type: 'custom',
    renderingMode: '3d',

    onAdd(mapInstance, glCtx) {
      map = mapInstance;
      gl = glCtx;
      const rawMax = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
      const isMobile = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
      maxTexSize = isMobile ? Math.min(rawMax, 1024) : Math.min(rawMax, 2048);
      dataFilter = gl.getExtension('OES_texture_float_linear') ? gl.LINEAR : gl.NEAREST;

      program = createProgram(gl);
      u = {
        matrix: gl.getUniformLocation(program, 'u_matrix'),
        altZ: gl.getUniformLocation(program, 'u_altZ'),
        data: gl.getUniformLocation(program, 'u_data'),
        cloudField: gl.getUniformLocation(program, 'u_cloudField'),
        latRange: gl.getUniformLocation(program, 'u_latRange'),
        boxKm: gl.getUniformLocation(program, 'u_boxKm'),
        sunStep: gl.getUniformLocation(program, 'u_sunStep'),
        vmin: gl.getUniformLocation(program, 'u_vmin'),
        invRng: gl.getUniformLocation(program, 'u_invRng'),
        gamma: gl.getUniformLocation(program, 'u_gamma'),
        isRgb: gl.getUniformLocation(program, 'u_isRgb'),
        pass: gl.getUniformLocation(program, 'u_pass'),
        sliceH: gl.getUniformLocation(program, 'u_sliceH'),
        opacity: gl.getUniformLocation(program, 'u_opacity'),
        time: gl.getUniformLocation(program, 'u_time'),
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

      fieldTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, fieldTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      gl.bindTexture(gl.TEXTURE_2D, null);

      texW = texH = fieldW = fieldH = 0;
      dataDirty = !!currentArrays;
      fieldDirty = !!currentFields?.rgba;
      quadDirty = !!currentBbox;
    },

    onRemove(_mapInstance, glCtx) {
      if (dataTex) glCtx.deleteTexture(dataTex);
      if (fieldTex) glCtx.deleteTexture(fieldTex);
      if (vbo) glCtx.deleteBuffer(vbo);
      if (vao) glCtx.deleteVertexArray(vao);
      if (program) glCtx.deleteProgram(program);
      gl = null;
      program = vao = vbo = dataTex = fieldTex = u = null;
      texW = texH = fieldW = fieldH = 0;
    },

    render(glCtx, options) {
      if (!program || !visible || !currentArrays || !currentFields?.rgba || !currentBbox) return;

      const now = performance.now();
      const animating = stepLift(now);
      if (liftCurrent <= 0.002 && !enabled) return;

      // Only float clouds in the sky when 3D terrain is active (or while animating down)
      const terrain = map?.getTerrain?.();
      if (!terrain && liftCurrent <= 0.002) return;
      const exag = terrain?.exaggeration ?? 1.5;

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

        const midLat = (s + n) / 2;
        const midLng = (w + e) / 2;
        mercZPerMeter = MercatorCoordinate.fromLngLat([midLng, midLat], 1).z;
        const kmLat = Math.max(0.5, (n - s) * 111.32);
        const kmLng = Math.max(0.5, (e - w) * 111.32 * Math.cos((midLat * Math.PI) / 180));
        boxKm = [kmLng, kmLat];
        baseTerrainElev = estimateBaseElevation(map, currentBbox);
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

      if (fieldDirty) {
        const ds = downsampleRGBA8(currentFields.rgba, currentFields.width, currentFields.height, maxTexSize);
        glCtx.activeTexture(glCtx.TEXTURE1);
        glCtx.bindTexture(glCtx.TEXTURE_2D, fieldTex);
        glCtx.pixelStorei(glCtx.UNPACK_FLIP_Y_WEBGL, 0);
        glCtx.pixelStorei(glCtx.UNPACK_ALIGNMENT, 4);
        if (ds.width === fieldW && ds.height === fieldH) {
          glCtx.texSubImage2D(glCtx.TEXTURE_2D, 0, 0, 0, ds.width, ds.height, glCtx.RGBA, glCtx.UNSIGNED_BYTE, ds.data);
        } else {
          glCtx.texImage2D(glCtx.TEXTURE_2D, 0, glCtx.RGBA, ds.width, ds.height, 0, glCtx.RGBA, glCtx.UNSIGNED_BYTE, ds.data);
          fieldW = ds.width;
          fieldH = ds.height;
        }
        fieldDirty = false;
      }

      glCtx.useProgram(program);
      glCtx.bindVertexArray(vao);

      glCtx.activeTexture(glCtx.TEXTURE0);
      glCtx.bindTexture(glCtx.TEXTURE_2D, dataTex);
      glCtx.uniform1i(u.data, 0);

      glCtx.activeTexture(glCtx.TEXTURE1);
      glCtx.bindTexture(glCtx.TEXTURE_2D, fieldTex);
      glCtx.uniform1i(u.cloudField, 1);

      const matrix = options.defaultProjectionData?.mainMatrix ?? options.modelViewProjectionMatrix;
      glCtx.uniformMatrix4fv(u.matrix, false, matrix);
      glCtx.uniform2f(u.latRange, currentBbox[1], currentBbox[3]);
      glCtx.uniform2f(u.boxKm, boxKm[0], boxKm[1]);
      // Sun direction roughly from NW/NE depending on hemisphere (morning Sentinel-2 overpass ~10:30 local)
      const southHemisphere = (currentBbox[1] + currentBbox[3]) < 0;
      glCtx.uniform2f(u.sunStep, 0.012, southHemisphere ? -0.012 : 0.012);
      glCtx.uniform1f(u.vmin, currentViz.vmin);
      glCtx.uniform1f(u.invRng, 1 / ((currentViz.vmax - currentViz.vmin) || 1));
      glCtx.uniform1f(u.gamma, currentViz.gamma);
      glCtx.uniform1i(u.isRgb, currentMode === 'rgb' ? 1 : 0);
      glCtx.uniform1f(u.opacity, Math.min(1, liftCurrent * 1.25));
      glCtx.uniform1f(u.time, (now * 0.0001) % 1000);

      glCtx.enable(glCtx.BLEND);
      glCtx.blendFunc(glCtx.ONE, glCtx.ONE_MINUS_SRC_ALPHA);
      glCtx.enable(glCtx.DEPTH_TEST);
      glCtx.depthFunc(glCtx.LEQUAL);
      glCtx.depthMask(false);
      glCtx.disable(glCtx.CULL_FACE);

      // Compute physically-scaled altitudes (meters * exaggeration * mercZPerMeter)
      const cumulusBaseM = Math.max(1350, baseTerrainElev + 950) * liftCurrent;
      const cumulusTopM = cumulusBaseM + 1100 * liftCurrent;
      const cirrusBaseM = Math.max(6800, baseTerrainElev + 5400) * liftCurrent;
      const cirrusTopM = cirrusBaseM + 600 * liftCurrent;

      // Draw volumetric cumulus slices bottom-to-top so sunlit upper domes
      // composite cleanly over shadowed bases.
      if (currentFields.hasCumulus) {
        glCtx.uniform1i(u.pass, 0);
        for (let i = 0; i < CUMULUS_SLICES; i++) {
          const h = i / (CUMULUS_SLICES - 1);
          const altM = cumulusBaseM + (cumulusTopM - cumulusBaseM) * h;
          glCtx.uniform1f(u.sliceH, h);
          glCtx.uniform1f(u.altZ, altM * exag * mercZPerMeter);
          glCtx.drawArrays(glCtx.TRIANGLE_STRIP, 0, 4);
        }
      }

      // Draw high-altitude translucent cirrus veil above the cumulus deck.
      if (currentFields.hasCirrus) {
        glCtx.uniform1i(u.pass, 1);
        for (let i = 0; i < CIRRUS_SLICES; i++) {
          const h = i / (CIRRUS_SLICES - 1);
          const altM = cirrusBaseM + (cirrusTopM - cirrusBaseM) * h;
          glCtx.uniform1f(u.sliceH, h);
          glCtx.uniform1f(u.altZ, altM * exag * mercZPerMeter);
          glCtx.drawArrays(glCtx.TRIANGLE_STRIP, 0, 4);
        }
      }

      glCtx.depthMask(true);
      glCtx.bindVertexArray(null);
      glCtx.activeTexture(glCtx.TEXTURE0);

      if (animating) map?.triggerRepaint();
    },
  };

  function ensureAttached(mapInstance) {
    map = mapInstance;
    if (!map || !map.getStyle?.()) return;
    if (!map.getLayer(id)) {
      map.addLayer(customLayer);
    } else {
      // Keep 3D sky clouds at the very top of the layer stack (above
      // preview-overlay and draw-box) so MapLibre renders the full terrain +
      // draped Sentinel-2 image first and composites clouds in the sky above it.
      map.moveLayer(id);
    }
  }

  return {
    attach(mapInstance) {
      ensureAttached(mapInstance);
      if (currentBbox && map) {
        baseTerrainElev = estimateBaseElevation(map, currentBbox);
      }
      map?.triggerRepaint();
    },

    setData(arrays, cloudFields, bbox, viz, mode) {
      const hadClouds = !!currentFields?.rgba;
      currentArrays = arrays;
      currentFields = cloudFields;
      currentBbox = bbox;
      if (viz) currentViz = viz;
      if (mode) currentMode = mode;
      dataDirty = true;
      fieldDirty = !!cloudFields?.rgba;
      quadDirty = true;

      if (map) {
        ensureAttached(map);
        if (enabled && cloudFields?.rgba) {
          if (!hadClouds || liftCurrent < 0.05) {
            liftCurrent = 0;
            startLift(1, 750);
          } else {
            liftCurrent = 1;
            liftTarget = 1;
          }
        }
        map.triggerRepaint();
      }
    },

    setViz(viz, mode) {
      currentViz = viz;
      currentMode = mode;
      map?.triggerRepaint();
    },

    setVisible(v) {
      visible = v;
      map?.triggerRepaint();
    },

    setEnabled(on) {
      enabled = !!on;
      if (map) ensureAttached(map);
      if (enabled) {
        if (currentFields?.rgba) startLift(1, 700);
        else { liftCurrent = 1; liftTarget = 1; }
      } else {
        startLift(0, 420);
      }
      map?.triggerRepaint();
    },

    hasClouds() {
      return !!(currentFields?.hasCumulus || currentFields?.hasCirrus);
    },

    clear() {
      currentArrays = null;
      currentFields = null;
      currentBbox = null;
      packScratch = null;
      dataDirty = false;
      fieldDirty = false;
      quadDirty = false;
      liftCurrent = 0;
      liftTarget = 0;
      if (gl && dataTex && (texW || texH)) {
        gl.bindTexture(gl.TEXTURE_2D, dataTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
        gl.bindTexture(gl.TEXTURE_2D, fieldTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        gl.bindTexture(gl.TEXTURE_2D, null);
        texW = texH = fieldW = fieldH = 0;
      }
      map?.triggerRepaint();
    },
  };
}
