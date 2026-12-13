/**
 * Hatsuboshi 6-Node Smart Star-Ring Quick Dock (`star-ring.mjs`)
 *
 * Pure-ESM compatible (Node-testable `computeStarRingLayout` + DOM `createStarRing`):
 *   - Replaces jarring Win32 context menu on normal right-click while keeping Shift+Right-Click
 *     and the compact `[⋯]` micro-button as full native menu fallbacks.
 *   - Adaptive 200-deg arc automatically mirrors right near left edges and flips downward near top edges,
 *     strictly clamping every satellite node inside the visible viewport/workArea.
 *   - 6 focused companion nodes: TALK (orange-gold primary), VOICE (whisper), ACT (4-tile micro-drawer),
 *     MODE (active/focus/quiet cycle), SLEEP/WAKE, CONF (settings).
 */

export const STAR_RING_QUICK_ACTIONS = Object.freeze([
  Object.freeze({
    id: 'idol_wink_kiss',
    eyebrow: 'WINK',
    label: { zh: '偶像飞吻', ja: 'ウィンク' }
  }),
  Object.freeze({
    id: 'peek_passbook',
    eyebrow: 'BANK',
    label: { zh: '偷看存折', ja: '通帳チラ見' }
  }),
  Object.freeze({
    id: 'eat_pudding',
    eyebrow: 'SWEETS',
    label: { zh: '吃布丁', ja: 'プリン' }
  }),
  Object.freeze({
    id: 'music_groove',
    eyebrow: 'GROOVE',
    label: { zh: '听歌摇摆', ja: 'ノリノリ' }
  })
]);

export const STAR_RING_ITEMS = Object.freeze([
  Object.freeze({
    id: 'talk',
    eyebrow: 'TALK',
    primary: true,
    label: { zh: '快捷对话', ja: 'クイック会話' }
  }),
  Object.freeze({
    id: 'whisper',
    eyebrow: 'VOICE',
    label: { zh: '碎碎念', ja: 'ひとりごと' }
  }),
  Object.freeze({
    id: 'actions',
    eyebrow: 'ACT',
    hasDrawer: true,
    label: { zh: '招牌动作', ja: 'アクション' }
  }),
  Object.freeze({
    id: 'mode',
    eyebrow: 'MODE',
    label: { zh: '陪伴模式', ja: 'モード切替' }
  }),
  Object.freeze({
    id: 'sleep',
    eyebrow: 'SLEEP',
    label: { zh: '去睡觉', ja: 'おやすみ' }
  }),
  Object.freeze({
    id: 'settings',
    eyebrow: 'CONF',
    label: { zh: '桌宠设置', ja: '設定を開く' }
  })
]);

const MODE_META = Object.freeze({
  active: {
    eyebrow: 'ACTIVE',
    zh: '活跃陪伴',
    ja: 'アクティブ',
    dot: '#F8C112'
  },
  focus: {
    eyebrow: 'FOCUS',
    zh: '专注伴读',
    ja: '集中サポート',
    dot: '#5CCEB8'
  },
  quiet: {
    eyebrow: 'QUIET',
    zh: '免打扰中',
    ja: '通知オフ中',
    dot: '#2B3548'
  }
});

const MODE_CYCLE = ['active', 'focus', 'quiet'];
const DEG2RAD = Math.PI / 180;
const AUTO_CLOSE_BUFFER_MS = 420;
const CLOSE_ANIM_MS = 125;

function clamp(v, lo, hi) {
  if (hi < lo) return (lo + hi) / 2;
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Pure geometry solver for the 6-node Hatsuboshi Star-Ring arc.
 * Safe to import and unit test directly under Node without DOM globals.
 */
export function computeStarRingLayout({
  anchorX,
  anchorY,
  viewportW,
  viewportH,
  radius = 136,
  count = 6,
  nodeSize = 42,
  margin = 12,
  bounds = null
} = {}) {
  const vw = Math.max(120, Number(viewportW) || 640);
  const vh = Math.max(120, Number(viewportH) || 640);
  const minX = Number.isFinite(bounds?.minX) ? Math.max(0, bounds.minX) : 0;
  const minY = Number.isFinite(bounds?.minY) ? Math.max(0, bounds.minY) : 0;
  const maxX = Number.isFinite(bounds?.maxX) ? Math.min(vw, bounds.maxX) : vw;
  const maxY = Number.isFinite(bounds?.maxY) ? Math.min(vh, bounds.maxY) : vh;

  const ax = Number.isFinite(anchorX) ? anchorX : (minX + maxX) / 2;
  const ay = Number.isFinite(anchorY) ? anchorY : (minY + maxY) / 2;
  const n = Math.max(1, Math.round(Number(count) || 6));
  const halfNode = Math.max(14, (Number(nodeSize) || 42) / 2);
  const pad = halfNode + Math.max(4, Number(margin) || 12);

  const availW = Math.max(60, maxX - minX - pad * 2);
  const availH = Math.max(60, maxY - minY - pad * 2);
  const r = Math.max(76, Math.min(Number(radius) || 136, Math.min(availW, availH) * 0.56));

  const relX = ax - minX;
  const relY = ay - minY;
  const spaceRight = maxX - ax;
  const nearLeft = relX < 180;
  const nearTop = relY < 140;
  const nearRight = !nearLeft && spaceRight < 155;

  let placement = 'upper-left';
  let startAngleDeg = -225;
  let endAngleDeg = -25;

  if (nearTop && nearLeft) {
    placement = 'lower-right';
    startAngleDeg = -18;
    endAngleDeg = 142;
  } else if (nearTop && nearRight) {
    placement = 'lower-left';
    startAngleDeg = 38;
    endAngleDeg = 198;
  } else if (nearTop) {
    placement = 'lower';
    startAngleDeg = -10;
    endAngleDeg = 190;
  } else if (nearLeft) {
    placement = 'upper-right';
    startAngleDeg = -115;
    endAngleDeg = 85;
  } else if (nearRight) {
    placement = 'upper-left';
    startAngleDeg = -255;
    endAngleDeg = -55;
  }

  const nodes = [];
  const step = n > 1 ? (endAngleDeg - startAngleDeg) / (n - 1) : 0;
  let minNodeX = ax;
  let maxNodeX = ax;
  let minNodeY = ay;
  let maxNodeY = ay;

  for (let i = 0; i < n; i++) {
    const angleDeg = startAngleDeg + step * i;
    const rad = angleDeg * DEG2RAD;
    const rawX = ax + Math.cos(rad) * r;
    const rawY = ay + Math.sin(rad) * r;
    const x = Math.round(clamp(rawX, minX + pad, maxX - pad) * 10) / 10;
    const y = Math.round(clamp(rawY, minY + pad, maxY - pad) * 10) / 10;
    const dx = x - ax;
    const dy = y - ay;
    const labelSide = Math.abs(dx) >= Math.abs(dy) * 0.65
      ? (dx < 0 ? 'left' : 'right')
      : (dy <= 0 ? 'top' : 'bottom');

    nodes.push({
      index: i,
      x,
      y,
      dx: Math.round(dx * 10) / 10,
      dy: Math.round(dy * 10) / 10,
      angleDeg: Math.round(angleDeg * 10) / 10,
      labelSide
    });
    if (x < minNodeX) minNodeX = x;
    if (x > maxNodeX) maxNodeX = x;
    if (y < minNodeY) minNodeY = y;
    if (y > maxNodeY) maxNodeY = y;
  }

  // Compact [⋯] native fallback micro-button tucked on the calm side of Kotone
  const moreOffsetX = (placement === 'upper-right' || placement === 'lower-right')
    ? -r * 0.56
    : (nearRight ? -r * 0.58 : r * 0.58);
  const moreOffsetY = nearTop ? -r * 0.36 : r * 0.62;
  const morePad = 18;
  const moreBtn = {
    x: Math.round(clamp(ax + moreOffsetX, minX + morePad, maxX - morePad) * 10) / 10,
    y: Math.round(clamp(ay + moreOffsetY, minY + morePad, maxY - morePad) * 10) / 10
  };

  if (moreBtn.x < minNodeX) minNodeX = moreBtn.x;
  if (moreBtn.x > maxNodeX) maxNodeX = moreBtn.x;
  if (moreBtn.y < minNodeY) minNodeY = moreBtn.y;
  if (moreBtn.y > maxNodeY) maxNodeY = moreBtn.y;

  const first = nodes[0] || { x: ax, y: ay };
  const last = nodes[nodes.length - 1] || first;
  const spanAbs = Math.abs(endAngleDeg - startAngleDeg);
  const largeArc = spanAbs > 180 ? 1 : 0;
  const sweepFlag = endAngleDeg >= startAngleDeg ? 1 : 0;
  const arcPath = nodes.length >= 2
    ? `M ${first.x} ${first.y} A ${r.toFixed(1)} ${r.toFixed(1)} 0 ${largeArc} ${sweepFlag} ${last.x} ${last.y}`
    : '';

  const haloPad = halfNode + 20;
  const bx1 = clamp(minNodeX - haloPad, 0, vw);
  const by1 = clamp(minNodeY - haloPad, 0, vh);
  const bx2 = clamp(maxNodeX + haloPad, 0, vw);
  const by2 = clamp(maxNodeY + haloPad, 0, vh);

  return {
    placement,
    anchorX: ax,
    anchorY: ay,
    radius: Math.round(r * 10) / 10,
    startAngleDeg,
    endAngleDeg,
    nodes,
    moreBtn,
    startStar: { x: first.x, y: first.y },
    endStar: { x: last.x, y: last.y },
    arcPath,
    bounds: { minX, minY, maxX, maxY },
    orbitBox: {
      x: Math.round(bx1),
      y: Math.round(by1),
      width: Math.max(0, Math.round(bx2 - bx1)),
      height: Math.max(0, Math.round(by2 - by1)),
      cornerRadius: 42
    }
  };
}

function renderIconSvg(id, { sleeping = false } = {}) {
  switch (id) {
    case 'talk':
      // Official Hatsuboshi Commu bubble with diagonal highlight slash
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M5 6.5C5 5.1 6.1 4 7.5 4h9C17.9 4 19 5.1 19 6.5v7c0 1.4-1.1 2.5-2.5 2.5H11l-4 3.5V16H7.5C6.1 16 5 14.9 5 13.5v-7Z"/>
        <path d="M9 9.5h6M9 12.5h3.5"/>
      </svg>`;
    case 'whisper':
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 4l1.4 3.6L17 9l-3.6 1.4L12 14l-1.4-3.6L7 9l3.6-1.4L12 4Z"/>
        <path d="M17.5 13.5v4.2a1.8 1.8 0 1 1-1.8-1.8h1.8Z"/>
        <circle cx="6.8" cy="17.2" r="1.2" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'actions':
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polygon points="8,6 19,12 8,18" fill="currentColor" fill-opacity="0.16"/>
        <path d="M5 5l.9 2.1L8 8l-2.1.9L5 11l-.9-2.1L2 8l2.1-.9L5 5Z" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'mode':
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4.5 13a7.5 7.5 0 0 1 15 0"/>
        <rect x="4" y="13" width="3.5" height="6" rx="1.6"/>
        <rect x="16.5" y="13" width="3.5" height="6" rx="1.6"/>
      </svg>`;
    case 'sleep':
      if (sleeping) {
        return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4"/>
          <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"/>
        </svg>`;
      }
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z"/>
        <path d="M16 5l.7 1.8L18.5 7.5l-1.8.7L16 10l-.7-1.8-1.8-.7 1.8-.7L16 5Z" fill="currentColor" stroke="none"/>
      </svg>`;
    case 'settings':
    default:
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3.2"/>
        <path d="M12 3.8v2M12 18.2v2M4.9 7.9l1.7 1M17.4 15.1l1.7 1M4.9 16.1l1.7-1M17.4 8.9l1.7-1"/>
      </svg>`;
  }
}

export function createStarRing({
  container,
  onAction,
  onOpenNativeMenu,
  onHitChange,
  getLanguage
} = {}) {
  let openState = false;
  let drawerOpen = false;
  let currentLayout = null;
  let sleeping = false;
  let presenceMode = 'active';
  let closeAnimTimer = null;
  let autoCloseTimer = null;
  let lastOpenClientPt = { x: 0, y: 0 };

  function lang() {
    const raw = typeof getLanguage === 'function' ? getLanguage() : 'zh';
    return raw === 'ja' ? 'ja' : 'zh';
  }

  container.innerHTML = `
    <div class="star-ring" role="menu" aria-label="ことね快捷星环">
      <svg class="star-ring-orbit" aria-hidden="true">
        <path class="star-ring-arc" d="" />
        <g class="star-ring-star-start">
          <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" />
        </g>
        <g class="star-ring-star-end">
          <path d="M0 -6 L1.5 -1.5 L6 0 L1.5 1.5 L0 6 L-1.5 1.5 L-6 0 L-1.5 -1.5 Z" />
        </g>
      </svg>
      <div class="star-ring-nodes"></div>
      <div class="star-ring-drawer" hidden role="menu" aria-label="招牌动作"></div>
      <button type="button" class="star-ring-more" title="完整菜单 (Shift+右键)" aria-label="完整菜单">
        <span aria-hidden="true">⋯</span>
      </button>
    </div>
  `;

  const ringEl = container.querySelector('.star-ring');
  const orbitSvg = container.querySelector('.star-ring-orbit');
  const arcPathEl = container.querySelector('.star-ring-arc');
  const startStarG = container.querySelector('.star-ring-star-start');
  const endStarG = container.querySelector('.star-ring-star-end');
  const nodesHost = container.querySelector('.star-ring-nodes');
  const drawerEl = container.querySelector('.star-ring-drawer');
  const moreBtnEl = container.querySelector('.star-ring-more');

  const nodeButtons = new Map();

  function bindReliableActivate(el, handler) {
    let downPtrId = null;
    let lastPointerActivateAt = -Infinity;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      cancelAutoClose();
      downPtrId = e.pointerId;
    });
    el.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || downPtrId === null || e.pointerId !== downPtrId) return;
      downPtrId = null;
      e.stopPropagation();
      const r = el.getBoundingClientRect();
      const slop = 10;
      const inBounds =
        r.width > 0 &&
        r.height > 0 &&
        e.clientX >= r.left - slop &&
        e.clientX <= r.right + slop &&
        e.clientY >= r.top - slop &&
        e.clientY <= r.bottom + slop;
      if (!inBounds) return;
      lastPointerActivateAt = performance.now();
      handler(e);
    });
    el.addEventListener('pointercancel', () => {
      downPtrId = null;
    });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      downPtrId = null;
      if (performance.now() - lastPointerActivateAt < 350) return;
      handler(e);
    });
  }

  for (let i = 0; i < STAR_RING_ITEMS.length; i++) {
    const item = STAR_RING_ITEMS[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'star-ring-node';
    btn.dataset.ringId = item.id;
    btn.setAttribute('role', 'menuitem');
    if (item.primary) btn.classList.add('is-primary');
    if (item.hasDrawer) btn.classList.add('has-drawer');
    btn.style.setProperty('--sr-delay', `${i * 24}ms`);
    btn.innerHTML = `
      <span class="sr-icon">${renderIconSvg(item.id, { sleeping })}</span>
      <span class="sr-mode-dot" hidden aria-hidden="true"></span>
      <span class="sr-tag" aria-hidden="true">
        <span class="sr-tag-eyebrow gk-eyebrow"></span>
        <span class="sr-tag-label"></span>
      </span>
    `;
    bindReliableActivate(btn, () => {
      cancelAutoClose();
      if (item.id === 'actions') {
        toggleDrawer();
        return;
      }
      if (item.id === 'mode') {
        const idx = MODE_CYCLE.indexOf(presenceMode);
        const nextMode = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
        onAction?.({ id: 'mode', nextMode });
        close();
        return;
      }
      onAction?.({ id: item.id });
      close();
    });
    nodesHost.appendChild(btn);
    nodeButtons.set(item.id, btn);
  }

  for (const act of STAR_RING_QUICK_ACTIONS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'star-ring-action-chip';
    chip.dataset.actionId = act.id;
    chip.setAttribute('role', 'menuitem');
    chip.innerHTML = `
      <span class="sr-act-star" aria-hidden="true">✦</span>
      <span class="sr-act-text">
        <span class="sr-act-eyebrow gk-eyebrow">${act.eyebrow}</span>
        <span class="sr-act-label"></span>
      </span>
    `;
    bindReliableActivate(chip, () => {
      cancelAutoClose();
      onAction?.({ id: 'play-action', actionId: act.id });
      close();
    });
    drawerEl.appendChild(chip);
  }

  bindReliableActivate(moreBtnEl, (e) => {
    const x = Number.isFinite(e.clientX) ? e.clientX : lastOpenClientPt.x;
    const y = Number.isFinite(e.clientY) ? e.clientY : lastOpenClientPt.y;
    close({ immediate: true });
    onOpenNativeMenu?.({ x, y });
  });

  function clearCloseAnimTimer() {
    if (closeAnimTimer) {
      clearTimeout(closeAnimTimer);
      closeAnimTimer = null;
    }
  }

  function cancelAutoClose() {
    if (autoCloseTimer) {
      clearTimeout(autoCloseTimer);
      autoCloseTimer = null;
    }
  }

  function scheduleAutoClose() {
    if (!openState || autoCloseTimer) return;
    autoCloseTimer = setTimeout(() => {
      autoCloseTimer = null;
      if (openState) close();
    }, AUTO_CLOSE_BUFFER_MS);
  }

  function refreshLabelsAndState() {
    const L = lang();
    moreBtnEl.title = L === 'ja' ? 'フルメニュー (Shift+右クリック)' : '完整菜单 (Shift+右键)';

    for (const item of STAR_RING_ITEMS) {
      const btn = nodeButtons.get(item.id);
      if (!btn) continue;
      const iconEl = btn.querySelector('.sr-icon');
      const dotEl = btn.querySelector('.sr-mode-dot');
      const eyeEl = btn.querySelector('.sr-tag-eyebrow');
      const lblEl = btn.querySelector('.sr-tag-label');

      if (item.id === 'mode') {
        const meta = MODE_META[presenceMode] || MODE_META.active;
        eyeEl.textContent = meta.eyebrow;
        lblEl.textContent = meta[L] || meta.zh;
        btn.setAttribute('aria-label', meta[L] || meta.zh);
        btn.dataset.mode = presenceMode;
        dotEl.hidden = false;
        dotEl.style.backgroundColor = meta.dot;
      } else if (item.id === 'sleep') {
        eyeEl.textContent = sleeping ? 'WAKE' : 'SLEEP';
        const txt = sleeping
          ? (L === 'ja' ? 'ことねを起こす' : '叫醒ことね')
          : (L === 'ja' ? 'おやすみ' : '去睡觉');
        lblEl.textContent = txt;
        btn.setAttribute('aria-label', txt);
        btn.classList.toggle('is-sleeping', sleeping);
        iconEl.innerHTML = renderIconSvg('sleep', { sleeping });
      } else {
        eyeEl.textContent = item.eyebrow;
        const txt = item.label[L] || item.label.zh;
        lblEl.textContent = txt;
        btn.setAttribute('aria-label', txt);
      }
    }

    for (const act of STAR_RING_QUICK_ACTIONS) {
      const chip = drawerEl.querySelector(`[data-action-id="${act.id}"]`);
      if (!chip) continue;
      const lbl = chip.querySelector('.sr-act-label');
      if (lbl) lbl.textContent = act.label[L] || act.label.zh;
    }
  }

  function positionDrawer() {
    if (!currentLayout) return;
    const actNode = currentLayout.nodes[2];
    if (!actNode) return;
    const { minX, minY, maxX, maxY } = currentLayout.bounds;
    const dw = drawerEl.offsetWidth || 208;
    const dh = drawerEl.offsetHeight || 104;

    let left = actNode.x < currentLayout.anchorX
      ? actNode.x - dw - 28
      : actNode.x + 28;
    if (left < minX + 8) {
      left = actNode.x + 28;
    }
    if (left + dw > maxX - 8) {
      left = Math.max(minX + 8, maxX - dw - 8);
    }

    let top = actNode.y - dh / 2;
    top = clamp(top, minY + 8, maxY - dh - 8);

    drawerEl.style.left = `${Math.round(left)}px`;
    drawerEl.style.top = `${Math.round(top)}px`;
  }

  function setDrawerOpen(next) {
    const val = Boolean(next);
    if (drawerOpen === val) return;
    drawerOpen = val;
    const actBtn = nodeButtons.get('actions');
    actBtn?.classList.toggle('is-expanded', drawerOpen);
    ringEl.classList.toggle('is-drawer-open', drawerOpen);
    if (drawerOpen) {
      drawerEl.hidden = false;
      positionDrawer();
      requestAnimationFrame(() => {
        if (drawerOpen && openState) {
          positionDrawer();
          drawerEl.classList.add('is-on');
          onHitChange?.();
        }
      });
    } else {
      drawerEl.classList.remove('is-on');
      drawerEl.hidden = true;
      onHitChange?.();
    }
  }

  function toggleDrawer() {
    setDrawerOpen(!drawerOpen);
  }

  function applyLayoutToDom(layout, viewportW, viewportH) {
    orbitSvg.setAttribute('width', String(Math.round(viewportW)));
    orbitSvg.setAttribute('height', String(Math.round(viewportH)));
    orbitSvg.setAttribute('viewBox', `0 0 ${Math.round(viewportW)} ${Math.round(viewportH)}`);
    arcPathEl.setAttribute('d', layout.arcPath);
    startStarG.setAttribute('transform', `translate(${layout.startStar.x}, ${layout.startStar.y})`);
    endStarG.setAttribute('transform', `translate(${layout.endStar.x}, ${layout.endStar.y})`);

    for (let i = 0; i < STAR_RING_ITEMS.length; i++) {
      const item = STAR_RING_ITEMS[i];
      const pos = layout.nodes[i];
      const btn = nodeButtons.get(item.id);
      if (!btn || !pos) continue;
      btn.style.left = `${pos.x}px`;
      btn.style.top = `${pos.y}px`;
      btn.style.setProperty('--sr-from-x', `${Math.round(-pos.dx * 0.45)}px`);
      btn.style.setProperty('--sr-from-y', `${Math.round(-pos.dy * 0.45)}px`);
      btn.dataset.labelSide = pos.labelSide;
    }

    moreBtnEl.style.left = `${layout.moreBtn.x}px`;
    moreBtnEl.style.top = `${layout.moreBtn.y}px`;
  }

  function open({
    anchorX,
    anchorY,
    viewportW,
    viewportH,
    radius = 136,
    bounds = null,
    clientX = undefined,
    clientY = undefined
  } = {}) {
    clearCloseAnimTimer();
    cancelAutoClose();
    setDrawerOpen(false);

    lastOpenClientPt = {
      x: Number.isFinite(clientX) ? clientX : anchorX,
      y: Number.isFinite(clientY) ? clientY : anchorY
    };

    const layout = computeStarRingLayout({
      anchorX,
      anchorY,
      viewportW,
      viewportH,
      radius,
      count: STAR_RING_ITEMS.length,
      bounds
    });
    currentLayout = layout;
    refreshLabelsAndState();
    applyLayoutToDom(layout, viewportW, viewportH);

    openState = true;
    container.hidden = false;
    container.setAttribute('aria-hidden', 'false');
    ringEl.classList.remove('is-closing', 'is-open');

    requestAnimationFrame(() => {
      if (!openState) return;
      ringEl.classList.add('is-open');
      onHitChange?.();
    });
    onHitChange?.();
  }

  function close({ immediate = false } = {}) {
    if (!openState && container.hidden) return;
    openState = false;
    cancelAutoClose();
    clearCloseAnimTimer();
    setDrawerOpen(false);

    if (immediate) {
      ringEl.classList.remove('is-open', 'is-closing');
      container.hidden = true;
      container.setAttribute('aria-hidden', 'true');
      currentLayout = null;
      onHitChange?.();
      return;
    }

    ringEl.classList.remove('is-open');
    ringEl.classList.add('is-closing');
    onHitChange?.();
    closeAnimTimer = setTimeout(() => {
      closeAnimTimer = null;
      if (openState) return;
      ringEl.classList.remove('is-closing');
      container.hidden = true;
      container.setAttribute('aria-hidden', 'true');
      currentLayout = null;
      onHitChange?.();
    }, CLOSE_ANIM_MS);
  }

  function getDrawerBridgeRect() {
    if (!drawerOpen || drawerEl.hidden || !currentLayout?.nodes?.[2]) return null;
    const dr = drawerEl.getBoundingClientRect();
    if (!(dr.width > 0 && dr.height > 0)) return null;
    const actNode = currentLayout.nodes[2];
    const left = Math.min(dr.left, actNode.x - 24);
    const right = Math.max(dr.right, actNode.x + 24);
    const top = Math.min(dr.top, actNode.y - 26);
    const bottom = Math.max(dr.bottom, actNode.y + 26);
    return {
      x: Math.round(left - 6),
      y: Math.round(top - 6),
      width: Math.max(0, Math.round(right - left + 12)),
      height: Math.max(0, Math.round(bottom - top + 12)),
      cornerRadius: 16
    };
  }

  function isPointInSafeBuffer(cx, cy) {
    if (!currentLayout) return false;
    const dist = Math.hypot(cx - currentLayout.anchorX, cy - currentLayout.anchorY);
    if (dist <= currentLayout.radius + 64) return true;
    if (drawerOpen && !drawerEl.hidden) {
      const dr = drawerEl.getBoundingClientRect();
      if (cx >= dr.left - 20 && cx <= dr.right + 20 && cy >= dr.top - 20 && cy <= dr.bottom + 20) {
        return true;
      }
      const bridge = getDrawerBridgeRect();
      if (bridge && cx >= bridge.x && cx <= bridge.x + bridge.width && cy >= bridge.y && cy <= bridge.y + bridge.height) {
        return true;
      }
    }
    const mr = moreBtnEl.getBoundingClientRect();
    if (mr.width > 0 && cx >= mr.left - 18 && cx <= mr.right + 18 && cy >= mr.top - 18 && cy <= mr.bottom + 18) {
      return true;
    }
    return false;
  }

  container.addEventListener('pointerdown', (e) => {
    if (!openState) return;
    if (e.target === container || e.target === ringEl || e.target === orbitSvg) {
      close();
      return;
    }
    e.stopPropagation();
  });

  container.addEventListener('contextmenu', (e) => {
    if (!openState) return;
    e.preventDefault();
    if (e.shiftKey) {
      close({ immediate: true });
      onOpenNativeMenu?.({ x: e.clientX, y: e.clientY });
      return;
    }
    close();
  });

  window.addEventListener('pointermove', (e) => {
    if (!openState) return;
    if (isPointInSafeBuffer(e.clientX, e.clientY)) {
      cancelAutoClose();
    } else {
      scheduleAutoClose();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (!openState) return;
    if (container.contains(e.target)) return;
    if (e.button === 2) return; // let hitbox contextmenu handler toggle cleanly
    close();
  });

  window.addEventListener('keydown', (e) => {
    if (openState && e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  refreshLabelsAndState();

  return {
    open,
    close,
    isOpen: () => openState,
    onPointerLeft: () => {
      if (openState) scheduleAutoClose();
    },
    setState(next = {}) {
      let changed = false;
      if (typeof next.sleeping === 'boolean' && next.sleeping !== sleeping) {
        sleeping = next.sleeping;
        changed = true;
      }
      if (typeof next.presenceMode === 'string' && MODE_META[next.presenceMode] && next.presenceMode !== presenceMode) {
        presenceMode = next.presenceMode;
        changed = true;
      }
      if (changed || next.forceRefresh) {
        refreshLabelsAndState();
      }
    },
    getInteractiveRects() {
      if (!openState || !currentLayout) return [];
      const rects = [currentLayout.orbitBox];
      if (drawerOpen && !drawerEl.hidden) {
        const bridge = getDrawerBridgeRect();
        if (bridge && bridge.width > 0 && bridge.height > 0) {
          rects.push(bridge);
        }
        const dr = drawerEl.getBoundingClientRect();
        if (dr.width > 0 && dr.height > 0) {
          rects.push({
            x: Math.round(dr.left - 4),
            y: Math.round(dr.top - 4),
            width: Math.round(dr.width + 8),
            height: Math.round(dr.height + 8),
            cornerRadius: 14
          });
        }
      }
      const mr = moreBtnEl.getBoundingClientRect();
      if (mr.width > 0 && mr.height > 0) {
        rects.push({
          x: Math.round(mr.left - 4),
          y: Math.round(mr.top - 4),
          width: Math.round(mr.width + 8),
          height: Math.round(mr.height + 8),
          cornerRadius: 14
        });
      }
      return rects;
    }
  };
}
