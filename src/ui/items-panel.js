import flatpickr from 'flatpickr';
import 'flatpickr/dist/flatpickr.min.css';
import { state, set, subscribe } from '../state.js';
import { setHoverItem } from '../footprint-layer.js';
import { escapeHtml } from './html.js';

/** Formats a local-time Date (e.g. from flatpickr) as YYYY-MM-DD without UTC drift. */
export function formatLocalDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const DATE_PRESETS = [
  { id: '7d', label: 'Last week', days: 7 },
  { id: '30d', label: 'Last month', days: 30 },
  { id: '90d', label: 'Last 3 months', days: 90 },
];

export function datePresetRange(days, nowMs = Date.now()) {
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  return {
    dateFrom: iso(nowMs - days * 86400_000),
    dateTo: iso(nowMs),
  };
}

export function activeDatePresetId(dateFrom, dateTo, nowMs = Date.now()) {
  for (const preset of DATE_PRESETS) {
    const r = datePresetRange(preset.days, nowMs);
    if (r.dateFrom === dateFrom && r.dateTo === dateTo) return preset.id;
  }
  return null;
}

/** Semantic tone for cloud cover % (lower is better). */
export function cloudTone(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'neutral';
  if (pct <= 15) return 'ok';
  if (pct <= 45) return 'warn';
  return 'danger';
}

/** Semantic tone for box coverage % (higher is better). */
export function coverageTone(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return 'neutral';
  if (pct >= 95) return 'ok';
  if (pct >= 50) return 'warn';
  return 'danger';
}

// Opens the item's canonical STAC JSON (its "self" link) in a new tab. Falls
// back to a blob of the item as fetched, on the rare item with no self link.
function openItemJSON(item) {
  const selfHref = item.links?.find((l) => l.rel === 'self')?.href;
  if (selfHref) {
    window.open(selfHref, '_blank', 'noopener');
    return;
  }
  const blob = new Blob([JSON.stringify(item, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Unified "When" panel: compact Dates + instant client-side Max clouds filters
 * mounted once above the reactive acquisition days list so dragging the cloud
 * slider filters scenes live without rebuilding controls or re-querying STAC.
 */
export function renderItemsPanel(el, { onDateChange, onCloudChange, onSelect, onRedraw, isRedrawAvailable, map }) {
  el.innerHTML = `
    <div class="panel-head has-meta">
      <h2>When</h2>
      <span id="when-badge" class="badge">no days</span>
    </div>
    <div class="when-filters">
      <div class="field">
        <label for="date-range">Dates</label>
        <input id="date-range" type="text" readonly placeholder="Pick a range…" />
      </div>
      <div class="field">
        <label class="range-label" for="cloud"><span>Max clouds</span><span id="cloud-val" class="range-val">${state.cloudCoverMax}%</span></label>
        <input id="cloud" type="range" min="0" max="100" step="1" value="${state.cloudCoverMax}" />
      </div>
    </div>
    <div id="when-list-wrap"></div>
  `;

  // Single date-range picker — disableMobile keeps range selection working on
  // iOS/Android, and appendTo: document.body avoids clipping in the sheet.
  // Allow UTC today when ahead of local time so eastern-hemisphere "today"
  // passes aren't clamped when synced from Magic Search.
  const utcToday = new Date().toISOString().slice(0, 10);
  const localToday = formatLocalDate(new Date());
  let presetBtns = [];
  function syncPresetPills() {
    const activeId = activeDatePresetId(state.dateFrom, state.dateTo);
    for (const btn of presetBtns) {
      const active = btn.dataset.preset === activeId;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  let lastDateKey = `${state.dateFrom}|${state.dateTo}`;
  function commitDateRange(from, to) {
    if (from > to) [from, to] = [to, from];
    lastDateKey = `${from}|${to}`;
    if (from === state.dateFrom && to === state.dateTo) {
      syncPresetPills();
      return false;
    }
    set({ dateFrom: from, dateTo: to });
    syncPresetPills();
    onDateChange?.();
    return true;
  }

  const datePicker = flatpickr(el.querySelector('#date-range'), {
    mode: 'range',
    dateFormat: 'Y-m-d',
    defaultDate: [state.dateFrom, state.dateTo],
    maxDate: utcToday > localToday ? utcToday : localToday,
    disableMobile: true,
    appendTo: document.body,
    onReady(_dates, _str, fp) {
      const bar = document.createElement('div');
      bar.className = 'fp-presets';
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', 'Quick date ranges');
      bar.innerHTML = DATE_PRESETS.map(
        (p) => `<button type="button" class="fp-preset-btn" data-preset="${p.id}" aria-pressed="false">${p.label}</button>`,
      ).join('');
      presetBtns = [...bar.querySelectorAll('.fp-preset-btn')];
      bar.addEventListener('click', (e) => {
        const btn = e.target.closest('.fp-preset-btn');
        if (!btn) return;
        const preset = DATE_PRESETS.find((p) => p.id === btn.dataset.preset);
        if (!preset) return;
        const { dateFrom, dateTo } = datePresetRange(preset.days);
        fp.setDate([dateFrom, dateTo], false);
        fp.close();
        commitDateRange(dateFrom, dateTo);
      });
      fp.calendarContainer.prepend(bar);
      syncPresetPills();
    },
    onOpen() {
      syncPresetPills();
    },
    onChange: (dates) => {
      if (dates.length !== 2) return;
      const [from, to] = dates.map(formatLocalDate);
      commitDateRange(from, to);
    },
    onClose: (dates, _dateStr, fp) => {
      if (dates.length === 1) {
        const day = formatLocalDate(dates[0]);
        fp.setDate([day, day], false);
        commitDateRange(day, day);
      } else if (dates.length === 0) {
        fp.setDate([state.dateFrom, state.dateTo], false);
      }
    },
  });

  // Live client-side cloud filter: updates days & footprints on every tick
  // with zero network requests.
  const cloud = el.querySelector('#cloud');
  const cloudVal = el.querySelector('#cloud-val');
  cloud.addEventListener('input', (e) => {
    const maxCloud = Number(e.target.value);
    cloudVal.textContent = `${maxCloud}%`;
    onCloudChange?.(maxCloud);
  });

  const badgeEl = el.querySelector('#when-badge');
  const listWrap = el.querySelector('#when-list-wrap');

  // Which days have their per-scene dropdown open. UI-only state — not
  // part of the app store, so it survives repaints but not page reload.
  const expandedDays = new Set();
  let lastGroups = null;
  let lastPaintKey = null;

  function paint() {
    const bbox = state.drawnBbox;
    const groups = state.itemsByDay;
    const selected = state.selectedDay;
    const loading = state.loading;
    const zoomedIn = map.getZoom() >= state.minSearchZoom;
    const hasUnfiltered = state.allItems.length > 0;
    const redrawAvailable = !!(selected && !loading.active && isRedrawAvailable?.());

    // Keep date picker synced when updated externally (e.g. Magic Search).
    const dateKey = `${state.dateFrom}|${state.dateTo}`;
    if (dateKey !== lastDateKey) {
      lastDateKey = dateKey;
      datePicker.setDate([state.dateFrom, state.dateTo], false);
      syncPresetPills();
    }

    // Keep cloud slider synced if restored externally (never tug while focused).
    if (document.activeElement !== cloud && Number(cloud.value) !== state.cloudCoverMax) {
      cloud.value = String(state.cloudCoverMax);
      cloudVal.textContent = `${state.cloudCoverMax}%`;
    }

    // Skip full DOM rebuild on unrelated state emits (e.g. Look slider ticks).
    const paintKey = `${bbox ? bbox.join(',') : ''}|${selected ?? ''}|${zoomedIn}|${hasUnfiltered}|${loading.active}|${loading.done}|${loading.total}|${loading.message}|${redrawAvailable}|${[...expandedDays].sort().join(',')}`;
    if (groups === lastGroups && paintKey === lastPaintKey) return;
    lastGroups = groups;
    lastPaintKey = paintKey;

    let body;
    if (groups.length === 0) {
      if (!zoomedIn) {
        body = `<p class="hint">Zoom in closer to see available days.</p>`;
      } else if (hasUnfiltered && state.cloudCoverMax < 100) {
        body = `<p class="hint">No scenes under ${state.cloudCoverMax}% clouds. Raise max clouds or widen dates.</p>`;
      } else if (bbox) {
        body = `<p class="hint">No scenes match this box. Widen dates or pan elsewhere.</p>`;
      } else {
        body = `<p class="hint">No scenes in view for these dates. Widen dates or pan elsewhere.</p>`;
      }
    } else {
      body = `<ul id="items-list">${groups
        .map((g) => {
          const isSel = selected === g.day ? 'selected' : '';
          const day = escapeHtml(g.day);
          const cloudText = g.meanCloud == null ? '—' : `${g.meanCloud.toFixed(0)}% cloud`;
          const cloudBadge = `<span class="metric-badge tone-${cloudTone(g.meanCloud)}">${cloudText}</span>`;
          const coverBadge = g.coverage == null
            ? ''
            : `<span class="metric-badge tone-${coverageTone(g.coverage)}">${g.coverage.toFixed(0)}% coverage</span>`;
          const expanded = expandedDays.has(g.day);
          const itemRows = g.items
            .map((it, idx) => {
              const rawCloud = it.properties?.['eo:cloud_cover'];
              const hasCloud = typeof rawCloud === 'number';
              const itCloud = hasCloud ? `${rawCloud.toFixed(0)}%` : '—';
              const outside = g.intersectingIds && !g.intersectingIds.has(it.id);
              return `<li class="stac-item-row${outside ? ' outside-box' : ''}" data-idx="${idx}" title="${outside ? 'Outside the drawn box, not used in the mosaic. ' : ''}Hover to highlight, click to open the original STAC item">
                <span>${escapeHtml(it.id)}</span>
                <span class="metric-badge tone-${cloudTone(hasCloud ? rawCloud : null)}">${itCloud} cloud</span>
              </li>`;
            })
            .join('');

          let progressHtml = '';
          if (loading.active && g.day === selected) {
            const pct = loading.total > 0 ? Math.min(100, (loading.done / loading.total) * 100) : 0;
            const indeterminate = loading.done === 0;
            progressHtml = `
              <div class="day-progress" title="${escapeHtml(loading.message || 'Loading…')}">
                <div class="bar${indeterminate ? ' indeterminate' : ''}"><span style="${indeterminate ? '' : `transform: scaleX(${pct / 100})`}"></span></div>
              </div>`;
          }

          const redrawHtml = g.day === selected && redrawAvailable
            ? `<button type="button" class="redraw-btn" data-redraw title="More/different scenes are now available for this day">Redraw</button>`
            : '';

          return `<li class="${isSel}" data-day="${day}">
            <div class="day-row">
              <span class="day-main" data-select>
                <span class="day-date">${day}</span>
                <span class="day-metrics">${cloudBadge}${coverBadge}</span>
              </span>
              ${redrawHtml}
              <button type="button" class="expand-btn" data-toggle aria-expanded="${expanded}" title="${expanded ? 'Hide' : 'Show'} individual scenes">${g.items.length} ${expanded ? '▾' : '▸'}</button>
              ${progressHtml}
            </div>
            ${expanded ? `<ul class="stac-item-list">${itemRows}</ul>` : ''}
          </li>`;
        })
        .join('')}</ul>`;
    }

    badgeEl.textContent = groups.length === 0
      ? 'no days'
      : bbox
        ? `${groups.length} ${groups.length === 1 ? 'day' : 'days'} in box`
        : `${groups.length} ${groups.length === 1 ? 'day' : 'days'} in view`;

    const scrollTop = listWrap.querySelector('#items-list')?.scrollTop ?? 0;
    listWrap.innerHTML = body;
    const newList = listWrap.querySelector('#items-list');
    if (newList) newList.scrollTop = scrollTop;

    listWrap.querySelectorAll('#items-list > li').forEach((li) => {
      const day = li.getAttribute('data-day');
      const group = groups.find((g) => g.day === day);
      if (!group) return;

      li.querySelector('.day-main')?.addEventListener('click', () => onSelect?.(day));

      li.querySelector('.redraw-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        onRedraw?.();
      });

      const toggleBtn = li.querySelector('.expand-btn');
      toggleBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (expandedDays.has(day)) expandedDays.delete(day);
        else expandedDays.add(day);
        paint();
      });

      li.querySelectorAll('.stac-item-row').forEach((row) => {
        const item = group.items[Number(row.getAttribute('data-idx'))];
        if (!item) return;
        row.addEventListener('mouseenter', () => setHoverItem(map, item));
        row.addEventListener('mouseleave', () => setHoverItem(map, null));
        row.addEventListener('click', () => openItemJSON(item));
      });
    });
  }

  subscribe(paint);
  map.on('zoomend', paint);
}
