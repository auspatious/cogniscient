import { searchPlaces } from '../geocode.js';
import { jumpToWithVfx } from '../map.js';

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const SEARCH_ICON = `
  <svg class="map-search-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="7"/>
    <line x1="20" y1="20" x2="16.2" y2="16.2"/>
  </svg>
`;

const PIN_ICON = `
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 1 1 13 0c0 5.4-6.5 11-6.5 11Z"/>
    <circle cx="12" cy="10" r="2.2"/>
  </svg>
`;

/**
 * Floating Place autocomplete pill anchored top-left over the map canvas.
 * Collapses into a circular magnifying-glass button once an area is drawn
 * (`setCompact(true)`), expanding on tap and re-collapsing when dismissed.
 */
export function renderPlaceSearch(el, { map, onPlaceChosen, onFocusChange, getFitBoundsPadding }) {
  el.innerHTML = `
    <div class="map-search-box">
      <button type="button" id="place-toggle" class="map-search-trigger" aria-label="Jump to a place" title="Jump to a place">
        ${SEARCH_ICON}
      </button>
      <input id="place" type="text" placeholder="Jump to a place…" autocomplete="off" aria-label="Jump to a place" />
      <button type="button" id="place-clear" class="clear-btn" aria-label="Clear" title="Clear" hidden>×</button>
    </div>
    <ul id="place-results"></ul>
  `;

  const toggleBtn = el.querySelector('#place-toggle');
  const placeInput = el.querySelector('#place');
  const placeResults = el.querySelector('#place-results');
  const placeClear = el.querySelector('#place-clear');
  let placeTimer = null;
  let placeAbort = null;
  let results = [];
  let activeIndex = -1;
  let compactMode = false;
  let collapsed = false;
  let blurTimer = null;

  function setSearchActive(active) {
    clearTimeout(blurTimer);
    onFocusChange?.(active);
  }

  placeInput.addEventListener('focus', () => setSearchActive(true));
  placeInput.addEventListener('blur', () => {
    clearTimeout(blurTimer);
    // Brief delay lets a tap on #place-results or #place-clear complete before
    // restoring the bottom sheet.
    blurTimer = setTimeout(() => {
      if (document.activeElement !== placeInput) onFocusChange?.(false);
    }, 150);
  });

  function applyCollapsed(next) {
    collapsed = next;
    el.dataset.collapsed = next ? 'true' : 'false';
    toggleBtn.setAttribute('aria-expanded', next ? 'false' : 'true');
    if (next) closeResults();
  }

  function syncClear() {
    placeClear.hidden = !placeInput.value;
  }

  function closeResults() {
    results = [];
    activeIndex = -1;
    placeResults.innerHTML = '';
  }

  function clearPlace() {
    placeAbort?.abort();
    placeInput.value = '';
    syncClear();
    closeResults();
    placeInput.focus();
  }

  toggleBtn.addEventListener('click', () => {
    if (collapsed) {
      applyCollapsed(false);
      placeInput.focus();
      if (!window.matchMedia?.('(pointer: coarse)').matches) {
        placeInput.select();
      }
    } else if (compactMode) {
      placeInput.blur();
      applyCollapsed(true);
    } else {
      placeInput.focus();
    }
  });

  placeClear.addEventListener('click', clearPlace);

  function renderResults(emptyQuery = false) {
    if (!results.length) {
      placeResults.innerHTML = emptyQuery
        ? `<li class="place-empty">No matching places found</li>`
        : '';
      return;
    }
    placeResults.innerHTML = results
      .map((r, i) => {
        const title = r.title || r.label;
        const sub = r.subtitle ? `<span class="place-sub">${escapeHtml(r.subtitle)}</span>` : '';
        const kind = r.kind ? `<span class="place-kind">${escapeHtml(r.kind)}</span>` : '';
        return `<li data-i="${i}" class="place-item${i === activeIndex ? ' active' : ''}">
          <span class="place-pin" aria-hidden="true">${PIN_ICON}</span>
          <span class="place-text">
            <span class="place-title">${escapeHtml(title)}</span>
            ${sub}
          </span>
          ${kind}
        </li>`;
      })
      .join('');
    placeResults.querySelectorAll('li[data-i]').forEach((li) => {
      li.addEventListener('click', () => chooseResult(Number(li.getAttribute('data-i'))));
    });
  }

  function chooseResult(i) {
    const r = results[i];
    if (!r) return;
    const padding = getFitBoundsPadding?.() ?? 40;
    const bounds = [[r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]];
    const camera = map.cameraForBounds(bounds, { padding, maxZoom: 16 });
    if (!camera || !jumpToWithVfx(map, camera)) {
      map.fitBounds(bounds, { padding, maxZoom: 16 });
    }
    placeInput.value = r.label;
    syncClear();
    placeInput.blur();
    closeResults();
    if (compactMode) applyCollapsed(true);
    setSearchActive(false);
    onPlaceChosen?.(r);
  }

  placeInput.addEventListener('input', (e) => {
    clearTimeout(placeTimer);
    const query = e.target.value;
    syncClear();
    activeIndex = -1;
    if (!query.trim()) { closeResults(); return; }
    placeTimer = setTimeout(async () => {
      placeAbort?.abort();
      const controller = new AbortController();
      placeAbort = controller;
      const found = await searchPlaces(query, controller.signal);
      if (controller.signal.aborted) return;
      results = found;
      activeIndex = -1;
      renderResults(true);
    }, 300);
  });

  placeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeResults();
      placeInput.blur();
      if (compactMode) applyCollapsed(true);
      return;
    }
    if (!results.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % results.length;
      renderResults();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + results.length) % results.length;
      renderResults();
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault();
      chooseResult(activeIndex);
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (el.contains(e.target)) return;
    closeResults();
    if (compactMode && !collapsed) applyCollapsed(true);
  });

  applyCollapsed(false);

  return {
    /** When true (e.g. a box is drawn), collapses to a magnifying-glass circle. */
    setCompact(on) {
      compactMode = !!on;
      if (compactMode) {
        if (document.activeElement !== placeInput) applyCollapsed(true);
      } else {
        applyCollapsed(false);
      }
    },
  };
}
