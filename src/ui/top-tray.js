/**
 * Compact top drop-down info tray — mirrors the bottom sheet's dark tray style
 * with rounded bottom corners. Slides down from the top edge of the map for
 * draw prompts, action confirmations, warnings, and errors. Tapping anywhere
 * on the tray dismisses it immediately.
 */

const AUTO_DISMISS_MS = {
  info: 3200,
  ok: 3200,
  warn: 5500,
  err: 0, // errors stay visible until tapped
};

export function createTopTray(el = document.getElementById('top-tray')) {
  if (!el) {
    return { show() {}, dismiss() {} };
  }

  el.innerHTML = `
    <div class="top-tray-row">
      <span class="top-tray-dot" aria-hidden="true"></span>
      <span class="top-tray-msg"></span>
      <button type="button" class="top-tray-action secondary" hidden></button>
    </div>
    <div class="top-tray-pill" aria-hidden="true"></div>
  `;

  const msgEl = el.querySelector('.top-tray-msg');
  const actionBtn = el.querySelector('.top-tray-action');
  let dismissTimer = null;
  let actionHandler = null;

  function dismiss() {
    clearTimeout(dismissTimer);
    dismissTimer = null;
    el.dataset.open = 'false';
    el.setAttribute('aria-hidden', 'true');
  }

  function show(message, { tone = 'info', actionLabel = '', onAction = null, persist = false } = {}) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
    msgEl.textContent = message;
    el.dataset.tone = tone;
    actionHandler = onAction;

    if (actionLabel && onAction) {
      actionBtn.textContent = actionLabel;
      actionBtn.hidden = false;
    } else {
      actionBtn.hidden = true;
    }

    el.dataset.open = 'true';
    el.setAttribute('aria-hidden', 'false');

    const ms = persist ? 0 : (AUTO_DISMISS_MS[tone] ?? 3200);
    if (ms > 0) {
      dismissTimer = setTimeout(dismiss, ms);
    }
  }

  actionBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const fn = actionHandler;
    dismiss();
    fn?.();
  });

  // Tap anywhere on the tray to dismiss it.
  el.addEventListener('click', () => dismiss());
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dismiss();
    }
  });

  dismiss();

  return { show, dismiss };
}
