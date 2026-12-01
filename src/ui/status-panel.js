import { attachStatus } from '../log.js';

export function renderStatusPanel(el) {
  const isMobile = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 768px)').matches;
  el.innerHTML = `
    <details id="status-details" class="status-details" ${isMobile ? '' : 'open'}>
      <summary class="status-summary">Activity log</summary>
      <div id="status-log" role="log"></div>
    </details>
  `;
  attachStatus(el.querySelector('#status-log'));
}
