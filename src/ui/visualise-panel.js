import { state, set, setViz, subscribe, DEFAULT_STATE } from '../state.js';
import { COLORMAPS } from '../colormap.js';
import { PRESETS, vizRangesForMode } from '../presets.js';

// Sentinel-2 L2A bands as exposed by Earth Search asset keys.
const BANDS = [
  { key: 'coastal', label: 'Coastal' },
  { key: 'blue', label: 'Blue' },
  { key: 'green', label: 'Green' },
  { key: 'red', label: 'Red' },
  { key: 'rededge1', label: 'RedEdge1' },
  { key: 'rededge2', label: 'RedEdge2' },
  { key: 'rededge3', label: 'RedEdge3' },
  { key: 'nir', label: 'NIR' },
  { key: 'nir08', label: 'NIR narrow' },
  { key: 'nir09', label: 'WaterVap' },
  { key: 'swir16', label: 'SWIR1' },
  { key: 'swir22', label: 'SWIR2' },
];

const CHANNELS = ['r', 'g', 'b'];
const VIZ_KEYS = ['vmin', 'vmax', 'gamma'];
const VIZ_LABELS = { vmin: 'Min', vmax: 'Max', gamma: 'Gamma' };

function rangesFor(mode) {
  return vizRangesForMode(mode);
}

// Minimum gap enforced between vmin and vmax so the stretch never inverts —
// scaled to the slider's own step size (1 for DN, 0.01 for indices).
function minGap(mode) {
  return mode === 'index' ? 0.01 : 1;
}

function bandOptions(selected) {
  return BANDS.map((b) => `<option value="${b.key}" ${selected === b.key ? 'selected' : ''}>${b.label}</option>`).join('');
}

export function applyPreset(id, vizOverrides = null) {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset || preset.mode === null) {
    set({ preset: id }); // 'custom': label only, leaves bands/mode/viz untouched
    return;
  }
  const nextViz = { ...state.viz, ...preset.viz };
  if (vizOverrides) {
    const gap = minGap(preset.mode);
    if (typeof vizOverrides.vmin === 'number') nextViz.vmin = vizOverrides.vmin;
    if (typeof vizOverrides.vmax === 'number') nextViz.vmax = vizOverrides.vmax;
    if (nextViz.vmin >= nextViz.vmax) {
      nextViz.vmin = preset.viz.vmin;
      nextViz.vmax = preset.viz.vmax;
    } else if (nextViz.vmax - nextViz.vmin < gap) {
      nextViz.vmax = nextViz.vmin + gap;
    }
    if (typeof vizOverrides.gamma === 'number') nextViz.gamma = vizOverrides.gamma;
  }
  set({
    preset: id,
    vizMode: preset.mode,
    ...(preset.bands ? { bands: preset.bands } : {}),
    ...(preset.singleBand ? { singleBand: preset.singleBand } : {}),
    ...(preset.indexBands ? { indexBands: preset.indexBands } : {}),
    viz: nextViz,
  });
}

function resetToDefaults() {
  set({
    preset: DEFAULT_STATE.preset,
    vizMode: DEFAULT_STATE.vizMode,
    bands: { ...DEFAULT_STATE.bands },
    singleBand: DEFAULT_STATE.singleBand,
    indexBands: { ...DEFAULT_STATE.indexBands },
    viz: { ...DEFAULT_STATE.viz },
  });
}

// Rebuilds just the mode-specific band pickers, and marks the preset
// selector "Custom" the moment the user hand-edits one away from a preset.
function renderBandControls(panelEl) {
  const container = panelEl.querySelector('#band-controls');
  const presetSelect = panelEl.querySelector('#preset');
  const markCustom = (patch) => {
    set({ preset: 'custom', ...patch });
    if (presetSelect) presetSelect.value = 'custom';
  };

  if (state.vizMode === 'single') {
    container.innerHTML = `
      <div class="field">
        <label for="band-single">Band</label>
        <select id="band-single">${bandOptions(state.singleBand)}</select>
      </div>`;
    container.querySelector('#band-single').addEventListener('change', (e) => {
      markCustom({ singleBand: e.target.value });
    });
  } else if (state.vizMode === 'index') {
    container.innerHTML = `
      <p class="hint">Index = (A − B) / (A + B)</p>
      <div class="row">
        <div class="field">
          <label for="band-a">A</label>
          <select id="band-a">${bandOptions(state.indexBands.a)}</select>
        </div>
        <div class="field">
          <label for="band-b">B</label>
          <select id="band-b">${bandOptions(state.indexBands.b)}</select>
        </div>
      </div>`;
    container.querySelector('#band-a').addEventListener('change', (e) => {
      markCustom({ indexBands: { ...state.indexBands, a: e.target.value } });
    });
    container.querySelector('#band-b').addEventListener('change', (e) => {
      markCustom({ indexBands: { ...state.indexBands, b: e.target.value } });
    });
  } else {
    // 'rgb'
    container.innerHTML = `
      <div class="row">
        ${CHANNELS.map((ch) => `
          <div class="field">
            <label for="band-${ch}">${ch.toUpperCase()}</label>
            <select id="band-${ch}">${bandOptions(state.bands[ch])}</select>
          </div>`).join('')}
      </div>`;
    for (const ch of CHANNELS) {
      container.querySelector(`#band-${ch}`).addEventListener('change', (e) => {
        markCustom({ bands: { ...state.bands, [ch]: e.target.value } });
      });
    }
  }
}

export function renderVisualisePanel(el) {
  function build() {
    const ranges = rangesFor(state.vizMode);
    const showColormap = state.vizMode !== 'rgb';

    el.innerHTML = `
      <div class="panel-head has-meta">
        <h2>What</h2>
        <button type="button" id="reset-viz" class="reset-btn" title="Back to true colour, all defaults">Reset</button>
      </div>
      <div class="field">
        <label for="preset">Preset</label>
        <select id="preset">
          ${PRESETS.map((p) => `<option value="${p.id}" ${state.preset === p.id ? 'selected' : ''}>${p.label}</option>`).join('')}
        </select>
      </div>
      <div id="band-controls"></div>
      ${showColormap ? `
        <div class="field">
          <div class="field-header">
            <label for="colormap">Colour map</label>
            <label class="checkbox-label"><input type="checkbox" id="colormap-reverse" ${state.viz.colormapReversed ? 'checked' : ''} /> Reverse</label>
          </div>
          <select id="colormap">
            ${COLORMAPS.map((c) => `<option value="${c.id}" ${state.viz.colormap === c.id ? 'selected' : ''}>${c.label}</option>`).join('')}
          </select>
        </div>
      ` : ''}
      ${field('vmin', ...ranges.vmin, state.viz.vmin, state.vizMode)}
      ${field('vmax', ...ranges.vmax, state.viz.vmax, state.vizMode)}
      ${field('gamma', ...ranges.gamma, state.viz.gamma, state.vizMode)}
    `;

    // Always rebuild after a preset change, not just when vizMode itself
    // changes — e.g. NDVI -> NDBI stays in 'index' mode but still needs to
    // pick up different index bands and a different colour map.
    el.querySelector('#preset').addEventListener('change', (e) => {
      applyPreset(e.target.value);
      build();
    });
    el.querySelector('#reset-viz').addEventListener('click', () => {
      resetToDefaults();
      build();
    });

    renderBandControls(el);

    if (showColormap) {
      el.querySelector('#colormap').addEventListener('change', (e) => setViz({ colormap: e.target.value }));
      el.querySelector('#colormap-reverse').addEventListener('change', (e) => setViz({ colormapReversed: e.target.checked }));
    }

    for (const key of VIZ_KEYS) {
      const input = el.querySelector(`[data-input="${key}"]`);
      const label = el.querySelector(`[data-val="${key}"]`);
      input.addEventListener('input', (e) => {
        let v = Number(e.target.value);
        // Keep vmin < vmax — an inverted range silently breaks the stretch.
        const gap = minGap(state.vizMode);
        if (key === 'vmin') v = Math.min(v, state.viz.vmax - gap);
        if (key === 'vmax') v = Math.max(v, state.viz.vmin + gap);
        if (v !== Number(e.target.value)) input.value = String(v);
        setViz({ [key]: v });
        label.textContent = format(key, v, state.vizMode);
      });
    }
  }

  build();

  // Sync slider values from outside (e.g. a future auto-stretch feature)
  // without a full rebuild — don't overwrite a focused slider, that would
  // tug it out of the user's hand. Full rebuilds (band pickers, colour
  // map, slider ranges) only ever happen via the preset select's own
  // handler above, since that's the sole place vizMode/bands/colormap
  // change from.
  let last = { ...state.viz };
  let lastPreset = state.preset;
  let lastVizMode = state.vizMode;
  subscribe((s) => {
    if (s.preset !== lastPreset || s.vizMode !== lastVizMode) {
      lastPreset = s.preset;
      lastVizMode = s.vizMode;
      last = { ...s.viz };
      build();
      return;
    }
    for (const key of VIZ_KEYS) {
      if (s.viz[key] === last[key]) continue;
      last[key] = s.viz[key];
      const input = el.querySelector(`[data-input="${key}"]`);
      const label = el.querySelector(`[data-val="${key}"]`);
      if (input && document.activeElement !== input) input.value = String(s.viz[key]);
      if (label) label.textContent = format(key, s.viz[key], s.vizMode);
    }
  });
}

function field(key, min, max, step, value, mode) {
  return `
    <div class="field">
      <label class="range-label"><span>${VIZ_LABELS[key] ?? key}</span><span data-val="${key}" class="range-val">${format(key, value, mode)}</span></label>
      <input data-input="${key}" type="range" min="${min}" max="${max}" step="${step}" value="${value}" />
    </div>`;
}

function format(key, v, mode) {
  if (key === 'gamma' || mode === 'index') return v.toFixed(2);
  return String(Math.round(v));
}
