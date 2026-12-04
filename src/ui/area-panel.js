import { state, set, subscribe, HARD_LIMIT_KM2 } from '../state.js';
import { nativePixelWidth, outputSize, sliderRange } from '../overviews.js';
import { estimateBytes } from '../size-estimate.js';
import { activeBands } from '../filename.js';

const MIN_WIDTH = 256;
const STEP = 128;

let lastPaintKey = null;

export function renderAreaPanel(el, { onDraw, onUseView, onClear }) {
  subscribe(() => paint(el, onDraw, onUseView, onClear));
}

function tierClass(tier) {
  return tier === 'small' ? 'ok' : tier === 'medium' ? 'warn' : 'danger';
}
function tierLabel(tier) {
  return tier === 'too-large' ? 'too large' : tier;
}
function sizeLabel(s) {
  const mPerPx = s.widthMeters / s.width;
  return `${s.width} × ${s.height} px · ${mPerPx.toFixed(1)} m/px`;
}
function formatMb(mb) {
  if (mb < 1) return '<1 MB';
  return mb < 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(0)} MB`;
}

function paint(el, onDraw, onUseView, onClear) {
  const bbox = state.drawnBbox;

  if (!bbox) {
    if (lastPaintKey === 'empty') return;
    lastPaintKey = 'empty';
    el.innerHTML = `
      <div class="panel-head"><h2>Where</h2></div>
      <div class="row">
        <button id="draw-btn">Draw box</button>
        <button id="use-view-btn" class="secondary" title="Select ~70% of the visible map area">Use view</button>
      </div>
      <p class="hint">Drag on the map, or capture what's on screen.</p>
    `;
    el.querySelector('#draw-btn').addEventListener('click', onDraw);
    el.querySelector('#use-view-btn').addEventListener('click', onUseView);
    return;
  }

  const nativeMax = nativePixelWidth(bbox, state.nativeGSD);
  const { min: sliderMin, max: sliderMax, collapsed } = sliderRange(nativeMax, MIN_WIDTH, STEP);
  // Collapsed = native resolution is the only achievable size (outputSize
  // always clamps to it) — pin to it rather than whatever targetWidth was
  // left over from a previous, larger box.
  const currentWidth = collapsed ? sliderMax : Math.min(Math.max(state.targetWidth, sliderMin), sliderMax);
  const overLimit = state.drawnAreaKm2 > HARD_LIMIT_KM2;

  // Clamp state to slider range if needed (one clean write).
  if (state.targetWidth !== currentWidth) {
    set({ targetWidth: currentWidth });
    return; // subscribe will re-invoke paint with the clamped value
  }

  const group = state.itemsByDay.find((g) => g.day === state.selectedDay);
  const itemCount = group?.renderItems?.length ?? group?.items.length ?? 1;
  const bandKeys = Object.values(activeBands(state));
  const sizeNow = outputSize(bbox, currentWidth, state.nativeGSD);
  const estNow = estimateBytes({
    width: sizeNow.width,
    height: sizeNow.height,
    widthMeters: sizeNow.widthMeters,
    heightMeters: sizeNow.heightMeters,
    itemCount,
    bandKeys,
  });

  // Skip DOM rebuild when nothing this panel shows has changed — otherwise
  // unrelated state emits (e.g. loading progress) yank the slider mid-drag.
  const paintKey = `${bbox.join(',')}|${currentWidth}|${sliderMin}|${collapsed}|${itemCount}|${overLimit}|${bandKeys.join(',')}`;
  if (paintKey === lastPaintKey) return;
  lastPaintKey = paintKey;

  el.innerHTML = `
    <div class="panel-head${overLimit ? ' has-meta' : ''}">
      <h2>Where</h2>
      ${overLimit ? '<span class="badge danger">too large</span>' : ''}
    </div>
    <div class="row">
      <button id="draw-btn" class="secondary">Redraw</button>
      <button id="use-view-btn" class="secondary" title="Select ~70% of the visible map area">Use view</button>
      <button id="clear-btn" class="secondary">Clear</button>
    </div>
    <p class="hint">${state.drawnAreaKm2.toFixed(1)} km² · native max <b>${nativeMax} px</b> (${state.nativeGSD} m/px)</p>
    <div class="field">
      <label class="range-label" for="tw"><span>Resolution</span><span id="tw-val" class="range-val">${sizeLabel(sizeNow)}</span></label>
      <input id="tw" type="range" min="${sliderMin}" max="${sliderMax}" step="${STEP}" value="${currentWidth}" ${collapsed ? 'disabled title="Already at native resolution — nothing smaller to choose from"' : ''} />
    </div>
    <div id="tw-badge"><span class="badge ${tierClass(estNow.tier)}">fetches ~${formatMb(estNow.megabytes)} · ${tierLabel(estNow.tier)}</span></div>
    ${overLimit ? `<p class="hint" style="color:var(--danger)">Exceeds ${HARD_LIMIT_KM2.toLocaleString()} km² hard limit — zoom in or redraw smaller.</p>` : ''}
  `;

  el.querySelector('#draw-btn').addEventListener('click', onDraw);
  el.querySelector('#use-view-btn').addEventListener('click', onUseView);
  el.querySelector('#clear-btn').addEventListener('click', onClear);

  const tw = el.querySelector('#tw');
  const twVal = el.querySelector('#tw-val');
  const twBadge = el.querySelector('#tw-badge');

  // Live estimate while dragging (no state write, no refetch).
  tw.addEventListener('input', (e) => {
    const w = Number(e.target.value);
    const s = outputSize(bbox, w, state.nativeGSD);
    const est = estimateBytes({
      width: s.width,
      height: s.height,
      widthMeters: s.widthMeters,
      heightMeters: s.heightMeters,
      itemCount,
      bandKeys,
    });
    twVal.textContent = sizeLabel(s);
    twBadge.innerHTML = `<span class="badge ${tierClass(est.tier)}">fetches ~${formatMb(est.megabytes)} · ${tierLabel(est.tier)}</span>`;
  });

  // Commit on release → triggers refetch.
  tw.addEventListener('change', (e) => {
    set({ targetWidth: Number(e.target.value) });
  });
}
