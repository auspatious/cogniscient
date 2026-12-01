import { attachStatus } from '../log.js';

export function renderStatusPanel(el) {
  el.innerHTML = `
    <details id="status-details" class="status-details">
      <summary class="status-summary">Activity log</summary>
      <div id="status-log" role="log"></div>
    </details>
  `;
  attachStatus(el.querySelector('#status-log'));
}
