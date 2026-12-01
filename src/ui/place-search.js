import { searchPlaces } from '../geocode.js';

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Floating Place autocomplete pill anchored to the top-left of the map canvas.
 * Debounced (300ms) Nominatim forward search; arrow keys / Enter / click jumps
 * the map via fitBounds (moveend then refreshes STAC footprints).
 */
export function renderPlaceSearch(el, { map, onPlaceChosen, getFitBoundsPadding }) {
  el.innerHTML = `
    <div class="map-search-box">
      <svg class="map-search-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" d="M8.5 3a5.5 5.5 0 0 1 4.38 8.82l3.65 3.65a.75.75 0 1 1-1.06 1.06l-3.65-3.65A5.5 5.5 0 1 1 8.5 3Zm0 1.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"/>
      </svg>
      <input id="place" type="text" placeholder="Jump to a place…" autocomplete="off" aria-label="Jump to a place" />
      <button type="button" id="place-clear" class="clear-btn" aria-label="Clear" title="Clear" hidden>×</button>
    </div>
    <ul id="place-results"></ul>
  `;

  const placeInput = el.querySelector('#place');
  const placeResults = el.querySelector('#place-results');
  const placeClear = el.querySelector('#place-clear');
  let placeTimer = null;
  let placeAbort = null;
  let results = [];
  let activeIndex = -1;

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
  placeClear.addEventListener('click', clearPlace);

  function renderResults() {
    placeResults.innerHTML = results
      .map((r, i) => `<li data-i="${i}" class="${i === activeIndex ? 'active' : ''}">${escapeHtml(r.label)}</li>`)
      .join('');
    placeResults.querySelectorAll('li').forEach((li) => {
      li.addEventListener('click', () => chooseResult(Number(li.getAttribute('data-i'))));
    });
  }

  function chooseResult(i) {
    const r = results[i];
    if (!r) return;
    const padding = getFitBoundsPadding?.() ?? 40;
    map.fitBounds([[r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]], { padding, maxZoom: 16 });
    placeInput.value = r.label;
    syncClear();
    placeInput.blur();
    closeResults();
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
      placeAbort = new AbortController();
      results = await searchPlaces(query, placeAbort.signal);
      activeIndex = -1;
      renderResults();
    }, 300);
  });

  placeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeResults();
      placeInput.blur();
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
    if (!el.contains(e.target)) closeResults();
  });
}
