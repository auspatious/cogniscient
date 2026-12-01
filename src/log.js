/**
 * Small logging helper wired into the #status-log panel, with a lightweight
 * listener hook so the mobile bottom-sheet peek bar can mirror the latest status.
 */

let el = null;
const listeners = new Set();

export function attachStatus(target) {
  el = target;
}

export function onLog(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function push(cls, msg) {
  for (const fn of listeners) fn(cls, msg);
  if (!el) {
    console.log(`[${cls}]`, msg);
    return;
  }
  const line = document.createElement('div');
  line.className = cls;
  line.textContent = msg;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

export const log = {
  info: (m) => push('info', m),
  ok: (m) => push('ok', m),
  warn: (m) => push('warn', m),
  err: (m) => push('err', m),
};
