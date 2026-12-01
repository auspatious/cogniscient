/**
 * Responsive 3-state bottom sheet + 4-tab bar (Where / When / What / Share)
 * for narrow viewports (<= 768px). Complete no-op on desktop (> 768px), where
 * #sidebar stays a 360px column.
 *
 * Snap states (reflected in #sidebar[data-sheet]):
 *   - 'peek' : collapsed bottom bar showing handle, 1-line status, and tabs
 *   - 'half' : ~48% viewport height so the live map stays visible above
 *   - 'full' : ~84% viewport height for browsing long lists
 */

const MOBILE_QUERY = '(max-width: 768px)';
const SNAP_RATIOS = { half: 0.48, full: 0.84 };
const DRAG_THRESHOLD_PX = 6;
const DIRECTION_BIAS_PX = 28;

export function createMobileSheet({
  sidebar = document.getElementById('sidebar'),
  chrome = document.getElementById('sheet-chrome'),
  handle = document.getElementById('sheet-handle'),
  toggleBtn = document.getElementById('sheet-toggle'),
  statusEl = document.getElementById('sheet-status'),
  scrollEl = document.getElementById('sidebar-scroll'),
  tabsEl = document.getElementById('mobile-tabs'),
  whenCountEl = document.getElementById('when-tab-count'),
  mapTopLeftEl = document.getElementById('map-top-left'),
  drawBanner = document.getElementById('draw-banner'),
  drawBannerText = document.getElementById('draw-banner-text'),
  initialState = 'half',
  initialTab = 'where',
} = {}) {
  const mq = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia(MOBILE_QUERY)
    : { matches: false };

  let sheetState = initialState;
  let activeTab = initialTab;

  function isMobile() {
    return !!mq.matches;
  }

  function peekHeight() {
    const h = chrome?.getBoundingClientRect().height || 88;
    return Math.max(76, Math.round(h));
  }

  function updateToggleIcon() {
    if (!toggleBtn) return;
    const collapsed = sheetState === 'peek';
    toggleBtn.textContent = collapsed ? '▴' : '▾';
    toggleBtn.setAttribute('aria-label', collapsed ? 'Expand controls' : 'Collapse controls');
  }

  function setState(next) {
    if (!sidebar) return;
    if (next !== 'peek' && next !== 'half' && next !== 'full') return;
    sheetState = next;
    sidebar.dataset.sheet = next;
    sidebar.style.height = '';
    updateToggleIcon();
  }

  function setTab(tab) {
    if (!sidebar) return;
    activeTab = tab;
    sidebar.dataset.tab = tab;
    if (scrollEl) scrollEl.scrollTop = 0;
    tabsEl?.querySelectorAll('[data-tab-btn]').forEach((btn) => {
      const selected = btn.getAttribute('data-tab-btn') === tab;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
  }

  function toggleCollapsed() {
    setState(sheetState === 'peek' ? 'half' : 'peek');
  }

  function setStatus(cls, msg) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.className = `sheet-status ${cls}`;
  }

  function setWhenCount(count) {
    if (!whenCountEl) return;
    const n = Number(count) || 0;
    whenCountEl.hidden = n <= 0;
    whenCountEl.textContent = n > 0 ? String(n) : '';
  }

  function openLog() {
    setTab('share');
    if (sheetState === 'peek') setState('half');
    const details = document.getElementById('status-details');
    if (details) {
      details.open = true;
      details.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function setDrawing(drawing) {
    if (sidebar) sidebar.dataset.drawing = drawing ? 'true' : 'false';
    if (mapTopLeftEl) mapTopLeftEl.hidden = !!drawing;
    if (drawBanner) {
      drawBanner.hidden = !drawing;
      if (drawing && drawBannerText) {
        const coarse = window.matchMedia?.('(pointer: coarse)').matches;
        drawBannerText.textContent = coarse
          ? 'Drag with one finger to draw a box'
          : 'Click-drag on the map to draw a box';
      }
    }
  }

  // Tabs: tapping a new tab opens the sheet if collapsed; tapping the active
  // tab toggles between peek and half for quick one-thumb dismissal.
  tabsEl?.querySelectorAll('[data-tab-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab-btn');
      if (tab === activeTab) {
        toggleCollapsed();
      } else {
        setTab(tab);
        if (sheetState === 'peek') setState('half');
      }
    });
  });

  // Expand/collapse button inside the handle bar.
  toggleBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleCollapsed();
  });

  // Dragging (pointer events cover both touch and mouse) + tap on the handle.
  if (handle && sidebar) {
    let pointerId = null;
    let startY = 0;
    let startH = 0;
    let lastDy = 0;
    let dragged = false;
    let startedOnStatus = false;

    handle.addEventListener('pointerdown', (e) => {
      if (!isMobile()) return;
      if (e.target.closest('#sheet-toggle')) return;
      pointerId = e.pointerId;
      startY = e.clientY;
      startH = sidebar.getBoundingClientRect().height;
      lastDy = 0;
      dragged = false;
      startedOnStatus = !!e.target.closest('#sheet-status');
      handle.setPointerCapture?.(pointerId);
    });

    handle.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      const dy = startY - e.clientY;
      if (!dragged && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      if (!dragged) {
        dragged = true;
        sidebar.classList.add('dragging');
      }
      lastDy = dy;
      const minH = peekHeight();
      const maxH = Math.round(window.innerHeight * 0.88);
      const nextH = Math.min(maxH, Math.max(minH, startH + dy));
      sidebar.style.height = `${nextH}px`;
    });

    function finishDrag(e) {
      if (pointerId === null || e.pointerId !== pointerId) return;
      handle.releasePointerCapture?.(pointerId);
      pointerId = null;

      if (!dragged) {
        if (startedOnStatus) openLog();
        else toggleCollapsed();
        return;
      }

      const finalH = sidebar.getBoundingClientRect().height;
      sidebar.classList.remove('dragging');
      sidebar.style.height = '';

      const vh = window.innerHeight || 800;
      const targets = [
        ['peek', peekHeight()],
        ['half', vh * SNAP_RATIOS.half],
        ['full', vh * SNAP_RATIOS.full],
      ];
      const biased = finalH + (lastDy > 10 ? DIRECTION_BIAS_PX : lastDy < -10 ? -DIRECTION_BIAS_PX : 0);
      let best = targets[0][0];
      let bestDist = Infinity;
      for (const [name, h] of targets) {
        const d = Math.abs(biased - h);
        if (d < bestDist) { bestDist = d; best = name; }
      }
      setState(best);
    }

    handle.addEventListener('pointerup', finishDrag);
    handle.addEventListener('pointercancel', finishDrag);

    handle.addEventListener('keydown', (e) => {
      if (!isMobile()) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleCollapsed();
      }
    });
  }

  setTab(initialTab);
  setState(initialState);

  return {
    isMobile,
    getState: () => sheetState,
    getTab: () => activeTab,
    setState,
    setTab,
    setStatus,
    setWhenCount,
    openLog,
    setDrawing,
    /**
     * Pixel height occluded at the bottom of the map when computing "Use view".
     * Accounts for the floating search pill at top on mobile too.
     */
    getBottomInsetForView() {
      if (!isMobile()) return 0;
      if (sheetState === 'full') {
        setState('half');
        return Math.round((window.innerHeight || 800) * SNAP_RATIOS.half);
      }
      return Math.round(sidebar?.getBoundingClientRect().height || 0);
    },
    getTopInsetForView() {
      return isMobile() ? 52 : 0;
    },
    getFitBoundsPadding() {
      if (!isMobile()) return 40;
      return { top: 64, right: 32, bottom: peekHeight() + 24, left: 32 };
    },
  };
}
