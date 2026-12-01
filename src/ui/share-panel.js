import { state, setViz, subscribe } from '../state.js';
import { log } from '../log.js';

/**
 * Unified Share section: combines link sharing (URL is kept live by main.js)
 * and image/STAC export in two distinct subsections ("Link" and "Export").
 */
export function renderSharePanel(el, { onDownload, onDownloadStac }) {
  const canWebShare = typeof window !== 'undefined'
    && window.matchMedia?.('(pointer: coarse)').matches
    && typeof navigator !== 'undefined'
    && typeof navigator.share === 'function';
  const shareLabel = canWebShare ? 'Share link' : 'Copy link';

  el.innerHTML = `
    <div class="panel-head"><h2>Share</h2></div>
    <div class="subsection">
      <div class="subhead">Link</div>
      <button id="share-btn" class="secondary" title="${canWebShare ? 'Share link to this view' : 'Copy link to this view'}">${shareLabel}</button>
    </div>
    <div class="subsection" id="export-section"></div>
  `;

  const shareBtn = el.querySelector('#share-btn');
  shareBtn.addEventListener('click', async () => {
    const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (coarse && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: document.title, url: location.href });
        log.ok('Shared link.');
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
        // Fall through to clipboard copy if Web Share fails.
      }
    }
    try {
      await navigator.clipboard.writeText(location.href);
      shareBtn.textContent = 'Copied!';
      log.ok('Share link copied to clipboard.');
      setTimeout(() => { shareBtn.textContent = shareLabel; }, 1500);
    } catch (err) {
      log.err(`Couldn't copy link: ${err.message}`);
    }
  });

  const exportEl = el.querySelector('#export-section');
  let lastKey = null;
  subscribe(() => {
    const reason = !state.drawnBbox
      ? 'Draw a box first'
      : !state.selectedDay
        ? 'Pick a day first'
        : state.loading.active
          ? 'Preview is still loading…'
          : '';
    const canDl = !reason;

    const key = `${reason}|${state.viz.format}`;
    if (key === lastKey) return;
    lastKey = key;

    exportEl.innerHTML = `
      <div class="subhead">Export</div>
      <div class="row">
        <select id="fmt" aria-label="Export format">
          <option value="png" ${state.viz.format === 'png' ? 'selected' : ''}>PNG</option>
          <option value="jpg" ${state.viz.format === 'jpg' ? 'selected' : ''}>JPG</option>
          <option value="tif" ${state.viz.format === 'tif' ? 'selected' : ''}>COG</option>
        </select>
        <button id="dl-btn" ${canDl ? '' : 'disabled'} title="${reason || 'Download the current preview'}">Download</button>
        <button id="dl-stac-btn" class="secondary" ${canDl ? '' : 'disabled'} title="${reason || 'Save a STAC document describing how this export was produced'}">Metadata</button>
      </div>
      ${reason ? `<p class="hint">${reason}</p>` : ''}
    `;
    exportEl.querySelector('#fmt').addEventListener('change', (e) => setViz({ format: e.target.value }));
    exportEl.querySelector('#dl-btn').addEventListener('click', onDownload);
    exportEl.querySelector('#dl-stac-btn').addEventListener('click', onDownloadStac);
  });
}
