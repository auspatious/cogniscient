/**
 * Magic Search modal (powered by Cloudflare Workers AI Clairic) + cookie
 * persistence for the first-load "Don't show this again" choice.
 */

export const MAGIC_DISMISSED_COOKIE = 'cogniscient_magic_dismissed';
export const MAGIC_FEEDBACK_EMAIL = 'cogniscient@auspatious.com';

export const SPARKLE_ICON = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M19 3v4M21 5h-4M5 17v3M6.5 18.5h-3"/></svg>`;

const FEEDBACK_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"/><path d="m22 7-10 6L2 7"/></svg>`;

export function buildMagicFeedbackHref({ query = '', status = '' } = {}) {
  const lines = [];
  const q = query.trim();
  const s = status.trim();
  if (q) lines.push(`Search: ${q}`);
  if (s) lines.push(`Status: ${s}`);
  if (lines.length) lines.push('');
  lines.push('What happened / what did you expect to see?');
  lines.push('');
  const params = new URLSearchParams({
    subject: 'Cogniscient Magic Search feedback',
    body: lines.join('\n'),
  });
  return `mailto:${MAGIC_FEEDBACK_EMAIL}?${params.toString().replace(/\+/g, '%20')}`;
}

export const MAGIC_PLACEHOLDER = 'e.g. Water index over Noumea in September 2019';

export const MAGIC_EXAMPLES = [
  'Most recent clear view over Hobart',
  'Show me the water over San Francisco Bay in June 2023',
  'NDVI over the Ba River, Fiji last month',
  'False colour Eye of the Sahara, max 4500, gamma 1.75',
];

export function hasMagicDismissedCookie(cookieStr = typeof document !== 'undefined' ? document.cookie : '') {
  if (!cookieStr) return false;
  return cookieStr
    .split(';')
    .some((part) => part.trim() === `${MAGIC_DISMISSED_COOKIE}=1`);
}

/**
 * Returns true only on a fresh visit where the user has not dismissed Magic
 * Search and the URL carries no recognized app parameters (such as `bbox`,
 * `datetime`, date range, `preset`, visualization settings, `basemap`, etc.).
 * Unrecognized query params (e.g. `utm_source`) are ignored by `parseParams()`
 * and therefore still allow auto-open.
 */
export function shouldAutoOpenMagicSearch(urlState = {}, cookieStr) {
  if (hasMagicDismissedCookie(cookieStr)) return false;
  if (urlState && Object.keys(urlState).length > 0) return false;
  return true;
}

export function setMagicDismissedCookie(dismissed = true) {
  if (typeof document === 'undefined') return;
  if (dismissed) {
    document.cookie = `${MAGIC_DISMISSED_COOKIE}=1; Max-Age=31536000; Path=/; SameSite=Lax`;
  } else {
    document.cookie = `${MAGIC_DISMISSED_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`;
  }
}

export function createMagicSearch({ onSearch, onCancel }) {
  const backdrop = document.createElement('div');
  backdrop.id = 'magic-modal';
  backdrop.className = 'magic-backdrop';
  backdrop.hidden = true;
  backdrop.innerHTML = `
    <div class="magic-dialog" role="dialog" aria-modal="true" aria-labelledby="magic-title">
      <div class="magic-head">
        <div class="magic-title-wrap">
          <span class="magic-badge" aria-hidden="true">${SPARKLE_ICON}</span>
          <h2 id="magic-title">Magic Search</h2>
        </div>
        <div class="magic-head-actions">
          <a id="magic-feedback" class="magic-feedback" href="${buildMagicFeedbackHref()}" title="Email feedback about Magic Search">${FEEDBACK_ICON}<span>Feedback</span></a>
          <button type="button" id="magic-close" class="magic-close" aria-label="Close">×</button>
        </div>
      </div>
      <p class="magic-sub">Describe a place, time and analysis and Cogniscient will frame it and load the clearest view.</p>
      <form id="magic-form" class="magic-form">
        <div class="magic-input-wrap">
          <input id="magic-input" type="text" maxlength="240" autocomplete="off" placeholder="${MAGIC_PLACEHOLDER}" aria-label="Describe what you want to see" />
          <button type="button" id="magic-clear" class="clear-btn" aria-label="Clear search" title="Clear" hidden>×</button>
        </div>
        <button type="submit" id="magic-submit">Search</button>
      </form>
      <div class="magic-examples" aria-label="Example searches">
        ${MAGIC_EXAMPLES.map((ex) => `<button type="button" class="magic-chip" data-example="${ex.replace(/"/g, '&quot;')}">${ex}</button>`).join('')}
      </div>
      <p id="magic-status" class="magic-status" role="status" aria-live="polite" hidden></p>
      <div class="magic-footer">
        <label class="magic-checkbox">
          <input type="checkbox" id="magic-dont-show" />
          <span>Don't show this again</span>
        </label>
        <button type="button" id="magic-skip" class="secondary">Let me do it myself</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const form = backdrop.querySelector('#magic-form');
  const input = backdrop.querySelector('#magic-input');
  const clearBtn = backdrop.querySelector('#magic-clear');
  const submitBtn = backdrop.querySelector('#magic-submit');
  const statusEl = backdrop.querySelector('#magic-status');
  const dontShow = backdrop.querySelector('#magic-dont-show');
  const skipBtn = backdrop.querySelector('#magic-skip');
  const closeBtn = backdrop.querySelector('#magic-close');
  const feedbackLink = backdrop.querySelector('#magic-feedback');
  const chips = backdrop.querySelectorAll('.magic-chip');

  let busy = false;
  let openState = false;
  let lastQuery = '';
  let lastStatus = '';
  let runSeq = 0;

  function syncClear() {
    clearBtn.hidden = !input.value || busy;
    clearBtn.disabled = busy;
  }

  function syncFeedbackLink() {
    feedbackLink.href = buildMagicFeedbackHref({
      query: input.value.trim() || lastQuery,
      status: lastStatus,
    });
  }

  function persistPreference() {
    setMagicDismissedCookie(dontShow.checked);
  }

  function setStatus(message, tone = 'info') {
    lastStatus = message || '';
    syncFeedbackLink();
    if (!message) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      delete statusEl.dataset.tone;
      return;
    }
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
    statusEl.hidden = false;
  }

  function setBusy(next) {
    busy = next;
    input.disabled = next;
    submitBtn.disabled = next;
    submitBtn.textContent = next ? 'Working…' : 'Search';
    chips.forEach((c) => { c.disabled = next; });
    syncClear();
  }

  function open({ focus = true } = {}) {
    openState = true;
    dontShow.checked = hasMagicDismissedCookie();
    setStatus('');
    syncClear();
    backdrop.hidden = false;
    if (focus) {
      requestAnimationFrame(() => {
        input.focus();
        if (!window.matchMedia?.('(pointer: coarse)').matches) {
          input.select();
        }
      });
    }
  }

  function close() {
    if (!openState) return;
    if (busy) {
      runSeq++;
      onCancel?.();
    }
    persistPreference();
    openState = false;
    backdrop.hidden = true;
    setBusy(false);
    setStatus('');
  }

  function clearInput() {
    if (busy) return;
    input.value = '';
    lastQuery = '';
    syncClear();
    setStatus('');
    input.focus();
  }

  async function runQuery(raw) {
    const query = raw.trim();
    if (!query || busy) return;
    const seq = ++runSeq;
    lastQuery = query;
    persistPreference();
    setBusy(true);
    setStatus('Understanding your search…', 'info');
    try {
      const ok = await onSearch?.(query, {
        onStatus: (msg, tone = 'info') => {
          if (seq === runSeq) setStatus(msg, tone);
        },
      });
      if (seq !== runSeq) return;
      if (ok !== false) {
        openState = false;
        backdrop.hidden = true;
        setStatus('');
      }
    } catch (err) {
      if (seq !== runSeq || err?.name === 'AbortError') return;
      setStatus(err?.message || 'Magic search failed. Try rephrasing or search manually.', 'err');
    } finally {
      if (seq === runSeq) setBusy(false);
    }
  }

  input.addEventListener('input', () => {
    syncClear();
    syncFeedbackLink();
  });
  clearBtn.addEventListener('click', clearInput);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    runQuery(input.value);
  });

  chips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const ex = chip.getAttribute('data-example') || '';
      input.value = ex;
      syncClear();
      runQuery(ex);
    });
  });

  dontShow.addEventListener('change', persistPreference);
  skipBtn.addEventListener('click', close);
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  window.addEventListener('keydown', (e) => {
    if (openState && e.key === 'Escape') close();
  });

  return {
    open,
    close,
    isOpen: () => openState,
    shouldAutoOpen: (urlState) => shouldAutoOpenMagicSearch(urlState),
  };
}
