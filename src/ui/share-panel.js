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
    <div class="subsection" id="export-section">
      <div class="subhead">Export</div>
      <div class="row">
        <select id="fmt" aria-label="Export format">
          <option value="png">PNG</option>
          <option value="jpg">JPG</option>
          <option value="tif">COG</option>
        </select>
        <button id="dl-btn">Download</button>
        <button id="dl-stac-btn" class="secondary">Metadata</button>
      </div>
      <div class="export-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="Preparing download" hidden>
        <div class="export-progress-head">
          <span class="export-progress-label">Preparing download…</span>
          <span class="export-progress-pct"></span>
        </div>
        <div class="bar"><span></span></div>
      </div>
      <p class="hint" hidden></p>
    </div>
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

  const fmtEl = el.querySelector('#fmt');
  const dlBtn = el.querySelector('#dl-btn');
  const stacBtn = el.querySelector('#dl-stac-btn');
  const progressEl = el.querySelector('.export-progress');
  const progressLabel = el.querySelector('.export-progress-label');
  const progressPct = el.querySelector('.export-progress-pct');
  const barEl = el.querySelector('.export-progress .bar');
  const barFill = el.querySelector('.export-progress .bar span');
  const hintEl = el.querySelector('#export-section .hint');

  fmtEl.addEventListener('change', (e) => setViz({ format: e.target.value }));
  dlBtn.addEventListener('click', onDownload);
  stacBtn.addEventListener('click', onDownloadStac);

  subscribe(() => {
    const reason = !state.drawnBbox
      ? 'Draw a box first'
      : !state.selectedDay
        ? 'Pick a day first'
        : state.loading.active
          ? 'Preview is still loading…'
          : '';
    const isExporting = !!state.exporting.active;
    const canDl = !reason && !isExporting;

    if (fmtEl.value !== state.viz.format) fmtEl.value = state.viz.format;
    fmtEl.disabled = isExporting;

    dlBtn.disabled = !canDl;
    dlBtn.textContent = isExporting ? 'Preparing…' : 'Download';
    dlBtn.title = isExporting ? 'Preparing download…' : (reason || 'Download the current preview');

    stacBtn.disabled = !canDl;
    stacBtn.title = reason || 'Save a STAC document describing how this export was produced';

    hintEl.hidden = !reason || isExporting;
    hintEl.textContent = reason;

    progressEl.hidden = !isExporting;
    if (isExporting) {
      progressLabel.textContent = state.exporting.message || 'Preparing download…';
      const frac = state.exporting.progress;
      if (typeof frac === 'number' && Number.isFinite(frac)) {
        const clamped = Math.max(0, Math.min(1, frac));
        const pct = Math.round(clamped * 100);
        barEl.classList.remove('indeterminate');
        barFill.style.transform = `scaleX(${clamped})`;
        progressPct.textContent = `${pct}%`;
        progressEl.setAttribute('aria-valuenow', String(pct));
      } else {
        barEl.classList.add('indeterminate');
        barFill.style.transform = '';
        progressPct.textContent = '';
        progressEl.removeAttribute('aria-valuenow');
      }
    }
  });
}
