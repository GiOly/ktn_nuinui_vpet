/**
 * Gakumas (学園アイドルマスター) x Fujita Kotone UI/UX Regression Guard Suite.
 * Verifies:
 *   1. Dual-layer Commu bubble inner-monologue parser (`src/core/bubble-parser.mjs`)
 *   2. 6-node smart Star-Ring geometry solver (`src/renderer/star-ring.mjs`)
 *   3. Lightweight Gakumas asset budget (< 220 KB), software-rendering zero-blur red-line,
 *      removal of legacy warm-cream template colors, strict CSP, and Star-Ring hit-test / fallback wiring.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { splitBubbleInnerThought } from '../src/core/bubble-parser.mjs';
import {
  STAR_RING_ITEMS,
  STAR_RING_QUICK_ACTIONS,
  computeStarRingDrawerPosition,
  computeStarRingLayout
} from '../src/renderer/star-ring.mjs';

const PROJECT_ROOT = resolve('.');

// ============================================================================
// 1. Bubble Inner-Monologue Parser (Commu Dual-Layer Dialogue)
// ============================================================================
test('Gakumas UX #1: splitBubbleInnerThought splits trailing ZH/JA inner thoughts, skips stage cues & technical parens, honors explicitInner', () => {
  // Trailing Chinese full-width parenthetical inner monologue
  assert.deepEqual(
    splitBubbleInnerThought('才不是担心制作人呢！（其实偷偷看了你半天了……）'),
    { main: '才不是担心制作人呢！', inner: '其实偷偷看了你半天了……' }
  );

  // Trailing Japanese parenthetical inner monologue
  assert.deepEqual(
    splitBubbleInnerThought('プロデューサー、大丈夫ですよぉ（本当はすごく心配だったんだから…）'),
    { main: 'プロデューサー、大丈夫ですよぉ', inner: '本当はすごく心配だったんだから…' }
  );

  // Trailing ASCII parens with CJK inner monologue
  assert.deepEqual(
    splitBubbleInnerThought('哼，谁管你呀 (其实超在意的啦…)'),
    { main: '哼，谁管你呀', inner: '其实超在意的啦…' }
  );

  // Leading stage direction must NOT be split
  assert.deepEqual(
    splitBubbleInnerThought('（刷家计簿）嗯哼哼～'),
    { main: '（刷家计簿）嗯哼哼～', inner: null }
  );

  // Pure standalone parenthetical or too-short (< 4 chars) trailing paren must NOT be split
  assert.deepEqual(
    splitBubbleInnerThought('（偷偷溜走）'),
    { main: '（偷偷溜走）', inner: null }
  );
  assert.deepEqual(
    splitBubbleInnerThought('好耶！（耶！）'),
    { main: '好耶！（耶！）', inner: null }
  );

  // Technical / shortcut / duration / HTTP status / pure ASCII parens must NOT be split
  for (const techSample of [
    '快捷聊已就绪 (Ctrl+Shift+C)',
    '免打扰已开启（剩余 15 分钟）',
    'おやすみ中（残り 20 分）',
    '连接失败 (HTTP 401)',
    '配置提示 (Shift+右键打开完整菜单)',
    '语音提示 (API Key 未填写)',
    '状态更新（已开启自动静默）',
    '版本号确认 (v2.0.1-rc1)'
  ]) {
    assert.deepEqual(
      splitBubbleInnerThought(techSample),
      { main: techSample, inner: null },
      `technical parenthetical must not split: ${techSample}`
    );
  }

  // Explicit inner monologue takes precedence even without parens or when parens exist
  assert.deepEqual(
    splitBubbleInnerThought('今天也要元气满满哦！', '其实好想偷吃一颗布丁……'),
    { main: '今天也要元气满满哦！', inner: '其实好想偷吃一颗布丁……' }
  );
  assert.deepEqual(
    splitBubbleInnerThought('才不是呢！（括号正文）', '强制内心独白优先'),
    { main: '才不是呢！（括号正文）', inner: '强制内心独白优先' }
  );

  // Whitespace-only explicitInner falls back to trailing parser; empty input stays safe
  assert.deepEqual(
    splitBubbleInnerThought('哼！（其实是想被夸啦）', '   '),
    { main: '哼！', inner: '其实是想被夸啦' }
  );
  assert.deepEqual(splitBubbleInnerThought(''), { main: '', inner: null });
  assert.deepEqual(splitBubbleInnerThought(null), { main: '', inner: null });
});

// ============================================================================
// 2. Hatsuboshi 6-Node Smart Star-Ring Geometry Solver
// ============================================================================
test('Gakumas UX #2: computeStarRingLayout keeps all 6 nodes, stars & [⋯] strictly inside viewport across 5 extreme placements', () => {
  assert.equal(STAR_RING_ITEMS.length, 6);
  assert.equal(STAR_RING_ITEMS[0].id, 'talk');
  assert.equal(STAR_RING_ITEMS[0].primary, true);
  assert.deepEqual(
    STAR_RING_ITEMS.map((it) => it.id),
    ['talk', 'whisper', 'actions', 'mode', 'sleep', 'settings']
  );
  assert.deepEqual(
    STAR_RING_QUICK_ACTIONS.map((a) => a.id),
    ['idol_wink_kiss', 'peek_passbook', 'eat_pudding', 'music_groove']
  );

  const NODE_SIZE = 42;
  const HALF_NODE = NODE_SIZE / 2;

  const scenarios = [
    {
      name: 'center (default upper-left 200° arc)',
      input: { anchorX: 360, anchorY: 340, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'upper-left'
    },
    {
      name: 'near left edge (<180px mirrors upper-right)',
      input: { anchorX: 88, anchorY: 340, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'upper-right'
    },
    {
      name: 'near top edge (<140px flips downward)',
      input: { anchorX: 360, anchorY: 82, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'lower'
    },
    {
      name: 'near right edge',
      input: { anchorX: 640, anchorY: 340, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'upper-left'
    },
    {
      name: 'compact workArea bounds',
      input: {
        anchorX: 280,
        anchorY: 240,
        viewportW: 720,
        viewportH: 680,
        radius: 136,
        count: 6,
        nodeSize: NODE_SIZE,
        bounds: { minX: 120, minY: 90, maxX: 440, maxY: 390 }
      },
      expectedPlacement: 'upper-right' // anchorX - minX = 160 < 180 -> mirrors safely inside compact workArea
    },
    {
      name: 'top-left corner (<180px left & <140px top -> lower-right)',
      input: { anchorX: 70, anchorY: 70, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'lower-right'
    },
    {
      name: 'top-right corner (near right & <140px top -> lower-left)',
      input: { anchorX: 650, anchorY: 70, viewportW: 720, viewportH: 680, radius: 136, count: 6, nodeSize: NODE_SIZE },
      expectedPlacement: 'lower-left'
    }
  ];

  for (const sc of scenarios) {
    const layout = computeStarRingLayout(sc.input);
    const { minX, minY, maxX, maxY } = layout.bounds;

    assert.equal(layout.placement, sc.expectedPlacement, `${sc.name}: unexpected placement`);
    assert.equal(layout.nodes.length, 6, `${sc.name}: expected 6 nodes`);

    for (const node of layout.nodes) {
      assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y), `${sc.name}: non-finite node coords`);
      assert.ok(
        node.x - HALF_NODE >= minX && node.x + HALF_NODE <= maxX,
        `${sc.name}: node[${node.index}] x=${node.x} clips horizontal bounds [${minX}, ${maxX}]`
      );
      assert.ok(
        node.y - HALF_NODE >= minY && node.y + HALF_NODE <= maxY,
        `${sc.name}: node[${node.index}] y=${node.y} clips vertical bounds [${minY}, ${maxY}]`
      );
    }

    // SVG arcPath must be non-empty valid arc command
    assert.match(
      layout.arcPath,
      /^M\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+A\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+0\s+[01]\s+[01]\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?$/,
      `${sc.name}: invalid SVG arcPath "${layout.arcPath}"`
    );

    // Start & end ✦ stars must match arc endpoints and stay inside bounds
    assert.deepEqual(layout.startStar, { x: layout.nodes[0].x, y: layout.nodes[0].y }, `${sc.name}: startStar mismatch`);
    assert.deepEqual(layout.endStar, { x: layout.nodes[5].x, y: layout.nodes[5].y }, `${sc.name}: endStar mismatch`);

    // [⋯] native fallback micro-button must have legal coordinates strictly inside bounds
    assert.ok(Number.isFinite(layout.moreBtn.x) && Number.isFinite(layout.moreBtn.y), `${sc.name}: non-finite moreBtn`);
    assert.ok(
      layout.moreBtn.x >= minX && layout.moreBtn.x <= maxX && layout.moreBtn.y >= minY && layout.moreBtn.y <= maxY,
      `${sc.name}: moreBtn (${layout.moreBtn.x}, ${layout.moreBtn.y}) out of bounds [${minX},${minY}]..[${maxX},${maxY}]`
    );

    // Interactive orbit envelope stays non-empty and within viewport (allow 1px Math.round(bx1)+Math.round(bx2-bx1) slack)
    assert.ok(layout.orbitBox.width > 0 && layout.orbitBox.height > 0, `${sc.name}: empty orbitBox`);
    assert.ok(
      layout.orbitBox.x >= 0 &&
      layout.orbitBox.y >= 0 &&
      layout.orbitBox.x + layout.orbitBox.width <= sc.input.viewportW + 1 &&
      layout.orbitBox.y + layout.orbitBox.height <= sc.input.viewportH + 1,
      `${sc.name}: orbitBox escapes viewport (${JSON.stringify(layout.orbitBox)})`
    );
  }
});

// ============================================================================
// 3. Gakumas Asset Budget, Theme Hygiene, Zero-Blur Red-Line & App Wiring
// ============================================================================
test('Gakumas UX #3: curated assets <220KB, zero backdrop-filter/blur/warm-cream regressions, strict CSP & Star-Ring wiring', () => {
  // 3a. All 8 curated Gakumas assets + 2 BarlowCondensed woff2 weights exist and stay strictly < 220 KB total
  const expectedAssets = [
    'src/renderer/assets/gakumas/hatsuboshi-crest.svg',
    'src/renderer/assets/gakumas/fktn-sd-avatar.webp',
    'src/renderer/assets/gakumas/fktn-stamp-casual.webp',
    'src/renderer/assets/gakumas/fktn-sign.webp',
    'src/renderer/assets/gakumas/fktn-banner.webp',
    'src/renderer/assets/gakumas/fktn-pocketbook.webp',
    'src/renderer/assets/gakumas/fktn-key.webp',
    'src/renderer/assets/gakumas/fktn-portrait-soft.webp',
    'src/renderer/fonts/BarlowCondensed-600.woff2',
    'src/renderer/fonts/BarlowCondensed-700.woff2'
  ];

  let totalBytes = 0;
  for (const rel of expectedAssets) {
    const abs = join(PROJECT_ROOT, rel);
    assert.equal(existsSync(abs), true, `missing curated Gakumas asset: ${rel}`);
    const sz = statSync(abs).size;
    assert.ok(sz > 0, `empty Gakumas asset: ${rel}`);
    totalBytes += sz;
  }
  assert.ok(
    totalBytes < 220 * 1024,
    `curated Gakumas assets + BarlowCondensed fonts must stay < 220 KB, got ${(totalBytes / 1024).toFixed(1)} KB`
  );

  // 3b. Zero backdrop-filter, zero filter: blur(, and zero legacy warm-cream template hex across all 5 theme/HTML files
  const themeFiles = [
    'src/renderer/gakumas-theme.css',
    'src/renderer/styles.css',
    'src/renderer/index.html',
    'src/renderer/chat.html',
    'src/renderer/settings.html'
  ];
  for (const rel of themeFiles) {
    const src = readFileSync(join(PROJECT_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /backdrop-filter\s*:/i, `${rel} must NOT use backdrop-filter (software-rendering red-line)`);
    assert.doesNotMatch(src, /filter\s*:[^;\n}]*blur\s*\(/i, `${rel} must NOT use filter: blur() (software-rendering red-line)`);
    assert.doesNotMatch(src, /#FFFDF5\b/i, `${rel} must NOT retain legacy warm-cream #FFFDF5`);
    assert.doesNotMatch(src, /#FFF6DA\b/i, `${rel} must NOT retain legacy warm-cream #FFF6DA`);
  }

  // 3c. All 3 renderer HTML pages load ./gakumas-theme.css and enforce strict Content-Security-Policy
  for (const htmlRel of ['src/renderer/index.html', 'src/renderer/chat.html', 'src/renderer/settings.html']) {
    const html = readFileSync(join(PROJECT_ROOT, htmlRel), 'utf8');
    assert.match(
      html,
      /<link\s+rel=["']stylesheet["']\s+href=["']\.\/gakumas-theme\.css["']/i,
      `${htmlRel} must link ./gakumas-theme.css`
    );
    assert.match(
      html,
      /http-equiv=["']Content-Security-Policy["']/i,
      `${htmlRel} must retain strict Content-Security-Policy`
    );
  }
  const indexHtml = readFileSync(join(PROJECT_ROOT, 'src/renderer/index.html'), 'utf8');
  assert.ok(
    indexHtml.indexOf('./gakumas-theme.css') < indexHtml.indexOf('./styles.css'),
    'index.html must load ./gakumas-theme.css before ./styles.css'
  );
  assert.ok(indexHtml.includes('id="star-ring-root"'), 'index.html must include #star-ring-root mount point');

  // 3d. app.mjs wires starRing.getInteractiveRects(), splitBubbleInnerThought, and Shift+Right-Click native menu fallback
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src/renderer/app.mjs'), 'utf8');
  assert.ok(appSrc.includes('starRing.getInteractiveRects()'), 'app.mjs must merge starRing.getInteractiveRects() into hit regions');
  assert.ok(appSrc.includes('splitBubbleInnerThought'), 'app.mjs must parse dual-layer bubble inner monologue');
  assert.match(
    appSrc,
    /if\s*\(e\.shiftKey\)\s*\{[\s\S]{0,160}api\.openContextMenu\(/,
    'app.mjs must preserve Shift+Right-Click native context menu fallback'
  );
  assert.match(
    appSrc,
    /onOpenNativeMenu[\s\S]{0,120}api\.openContextMenu\(/,
    'app.mjs must wire Star-Ring [⋯] native context menu fallback'
  );

  // 3e. chat.mjs & quick-chat.mjs wire Gakumas Commu components cleanly
  const chatSrc = readFileSync(join(PROJECT_ROOT, 'src/renderer/chat.mjs'), 'utf8');
  assert.ok(chatSrc.includes('splitBubbleInnerThought'), 'chat.mjs must render dual-layer inner monologue');
  assert.ok(chatSrc.includes('fktn-sd-avatar.webp'), 'chat.mjs must use curated fktn-sd-avatar.webp');

  const quickChatSrc = readFileSync(join(PROJECT_ROOT, 'src/renderer/quick-chat.mjs'), 'utf8');
  assert.ok(quickChatSrc.includes('fktn-sd-avatar.webp'), 'quick-chat.mjs must display curated fktn-sd-avatar.webp');
  assert.ok(quickChatSrc.includes('gk-commu-chip'), 'quick-chat.mjs must use Commu chips for offline guidance');
});

// ============================================================================
// 4. All-Edge / All-Corner / Edge-Peek Exact Circle & Drawer Alignment Matrix
// ============================================================================
function reconstructSvgArcCenter(arcPath) {
  const m = arcPath.match(
    /^M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+A\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+0\s+([01])\s+([01])\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/
  );
  assert.ok(m, `unexpected arcPath format: ${arcPath}`);
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const rx = Number(m[3]);
  const ry = Number(m[4]);
  const largeArc = Number(m[5]);
  const sweep = Number(m[6]);
  const x2 = Number(m[7]);
  const y2 = Number(m[8]);
  assert.equal(rx, ry, 'Star-Ring orbit must be circular (rx === ry)');

  // SVG 1.1 Appendix F.6.5 endpoint-to-center parameterization for circular arc (phi = 0, rx = ry = r)
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const d2 = dx2 * dx2 + dy2 * dy2;
  let r = rx;
  if (d2 > r * r) r = Math.sqrt(d2);
  const num = Math.max(0, r * r - d2);
  const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(num / Math.max(1e-9, d2));
  const cx = (x1 + x2) / 2 + coef * dy2;
  const cy = (y1 + y2) / 2 + coef * (-dx2);

  // Compute directed angular span from start -> end along the SVG sweep direction
  const a1 = Math.atan2(y1 - cy, x1 - cx);
  const a2 = Math.atan2(y2 - cy, x2 - cx);
  let delta = a2 - a1;
  if (sweep === 1 && delta < 0) delta += Math.PI * 2;
  if (sweep === 0 && delta > 0) delta -= Math.PI * 2;
  return { cx, cy, r, a1, delta, sweep, largeArc };
}

function buildDesktopPetScenario(name, { sz = 220, workW = 1920, workH = 1040, petX, petY }) {
  const m = {
    l: Math.round(Math.max(190, sz * 0.9)),
    r: Math.round(Math.max(190, sz * 0.9)),
    t: Math.round(Math.max(320, sz * 1.35)),
    b: Math.round(Math.max(150, sz * 0.6))
  };
  const winCssW = sz + m.l + m.r;
  const winCssH = sz + m.t + m.b;
  const winOriginX = petX - m.l;
  const winOriginY = petY - m.t;
  return {
    name,
    input: {
      anchorX: m.l + sz / 2,
      anchorY: m.t + sz * 0.48,
      viewportW: winCssW,
      viewportH: winCssH,
      radius: Math.round(Math.max(106, Math.min(144, sz * 0.62))),
      count: 6,
      nodeSize: 42,
      bounds: {
        minX: Math.max(0, 0 - winOriginX),
        minY: Math.max(0, 0 - winOriginY),
        maxX: Math.min(winCssW, workW - winOriginX),
        maxY: Math.min(winCssH, workH - winOriginY)
      }
    }
  };
}

test('Gakumas UX #4: Star-Ring SVG arc, all 6 buttons, [⋯] & ACT drawer align with <0.35px error across ALL 18 edge, corner, edge_peek & scale scenarios', () => {
  const NODE_SIZE = 42;
  const HALF_NODE = NODE_SIZE / 2;
  const W = 1920;
  const H = 1040;
  const S = 220;
  const peekRestVis = Math.round(S * 0.46); // 101px (54% off-screen!)
  const peekHoverVis = Math.round(S * 0.74); // 163px

  const scenarios = [
    buildDesktopPetScenario('center floating', { petX: 850, petY: 420 }),
    buildDesktopPetScenario('bottom-center grounded (above taskbar)', { petX: 850, petY: H - S }),
    buildDesktopPetScenario('top-center ceiling', { petX: 850, petY: 0 }),
    buildDesktopPetScenario('left-mid normal edge', { petX: 0, petY: 420 }),
    buildDesktopPetScenario('right-mid normal edge', { petX: W - S, petY: 420 }),
    buildDesktopPetScenario('top-left normal corner', { petX: 0, petY: 0 }),
    buildDesktopPetScenario('top-right normal corner', { petX: W - S, petY: 0 }),
    buildDesktopPetScenario('bottom-left normal grounded corner', { petX: 0, petY: H - S }),
    buildDesktopPetScenario('bottom-right default spawn corner', { petX: W - S, petY: H - S }),
    buildDesktopPetScenario('LEFT edge_peek resting (46%) mid-height', { petX: peekRestVis - S, petY: 420 }),
    buildDesktopPetScenario('LEFT edge_peek hovered (74%) mid-height', { petX: peekHoverVis - S, petY: 420 }),
    buildDesktopPetScenario('LEFT edge_peek resting (46%) top corner', { petX: peekRestVis - S, petY: 0 }),
    buildDesktopPetScenario('LEFT edge_peek resting (46%) bottom corner', { petX: peekRestVis - S, petY: H - S }),
    buildDesktopPetScenario('RIGHT edge_peek resting (46%) mid-height', { petX: W - peekRestVis, petY: 420 }),
    buildDesktopPetScenario('RIGHT edge_peek hovered (74%) mid-height', { petX: W - peekHoverVis, petY: 420 }),
    buildDesktopPetScenario('RIGHT edge_peek resting (46%) top corner', { petX: W - peekRestVis, petY: 0 }),
    buildDesktopPetScenario('RIGHT edge_peek resting (46%) bottom corner', { petX: W - peekRestVis, petY: H - S }),
    buildDesktopPetScenario('small scale (0.72x / 158px) RIGHT edge_peek bottom', {
      sz: 158,
      petX: W - Math.round(158 * 0.46),
      petY: H - 158
    }),
    buildDesktopPetScenario('large scale (1.55x / 340px) LEFT edge_peek bottom', {
      sz: 340,
      petX: Math.round(340 * 0.46) - 340,
      petY: H - 340
    })
  ];

  for (const sc of scenarios) {
    const layout = computeStarRingLayout(sc.input);
    const { minX, minY, maxX, maxY } = layout.bounds;
    const svg = reconstructSvgArcCenter(layout.arcPath);

    // 1. SVG arc circle center & radius MUST match layout.centerX/Y/radius with sub-pixel accuracy
    const centerDrift = Math.hypot(svg.cx - layout.centerX, svg.cy - layout.centerY);
    assert.ok(
      centerDrift < 0.35,
      `${sc.name}: SVG arc center (${svg.cx.toFixed(2)}, ${svg.cy.toFixed(2)}) drifted ${centerDrift.toFixed(2)}px from layout center (${layout.centerX}, ${layout.centerY})`
    );

    // 2. EVERY SINGLE ONE of the 6 buttons MUST lie directly on the SVG circle AND along the exact swept arc!
    for (const node of layout.nodes) {
      const radialErr = Math.abs(Math.hypot(node.x - svg.cx, node.y - svg.cy) - svg.r);
      assert.ok(
        radialErr < 0.25,
        `${sc.name}: node[${node.index}] (${node.x}, ${node.y}) is ${radialErr.toFixed(2)}px off the SVG circle r=${svg.r}`
      );
      // Verify angular progress monotonically follows the SVG arc sweep (never on the opposite complement arc!)
      const ang = Math.atan2(node.y - svg.cy, node.x - svg.cx);
      let prog = ang - svg.a1;
      if (svg.sweep === 1) {
        while (prog < -0.02) prog += Math.PI * 2;
        while (prog > Math.PI * 2 + 0.02) prog -= Math.PI * 2;
        assert.ok(
          prog >= -0.02 && prog <= svg.delta + 0.02,
          `${sc.name}: node[${node.index}] angle progress ${prog.toFixed(3)} outside CW arc [0, ${svg.delta.toFixed(3)}]`
        );
      } else {
        while (prog > 0.02) prog -= Math.PI * 2;
        while (prog < -Math.PI * 2 - 0.02) prog += Math.PI * 2;
        assert.ok(
          prog <= 0.02 && prog >= svg.delta - 0.02,
          `${sc.name}: node[${node.index}] angle progress ${prog.toFixed(3)} outside CCW arc [${svg.delta.toFixed(3)}, 0]`
        );
      }

      // Strictly inside visible screen workArea with full node radius clearance
      assert.ok(
        node.x - HALF_NODE >= minX && node.x + HALF_NODE <= maxX,
        `${sc.name}: node[${node.index}] x=${node.x} clipped by [${minX}, ${maxX}]`
      );
      assert.ok(
        node.y - HALF_NODE >= minY && node.y + HALF_NODE <= maxY,
        `${sc.name}: node[${node.index}] y=${node.y} clipped by [${minY}, ${maxY}]`
      );
    }

    // 3. Zero button-to-button overlap along the ring
    for (let i = 0; i < layout.nodes.length; i++) {
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const d = Math.hypot(layout.nodes[i].x - layout.nodes[j].x, layout.nodes[i].y - layout.nodes[j].y);
        assert.ok(
          d >= NODE_SIZE + 3,
          `${sc.name}: nodes[${i}] & [${j}] overlap/crowd (dist=${d.toFixed(1)}px < ${NODE_SIZE + 3}px)`
        );
      }
    }

    // 4. [⋯] micro-button strictly inside bounds and clear of ALL 6 ring buttons
    assert.ok(
      layout.moreBtn.x - 12 >= minX && layout.moreBtn.x + 12 <= maxX &&
      layout.moreBtn.y - 12 >= minY && layout.moreBtn.y + 12 <= maxY,
      `${sc.name}: moreBtn (${layout.moreBtn.x}, ${layout.moreBtn.y}) clips bounds`
    );
    for (const node of layout.nodes) {
      const d = Math.hypot(layout.moreBtn.x - node.x, layout.moreBtn.y - node.y);
      assert.ok(
        d >= HALF_NODE + 12 + 8,
        `${sc.name}: moreBtn too close to node[${node.index}] (dist=${d.toFixed(1)}px)`
      );
    }

    // 5. ACT 4-tile mini-drawer stays strictly inside bounds and does NOT cover ANY of the 6 ring button centers
    const DW = 208;
    const DH = 104;
    const drawer = computeStarRingDrawerPosition(layout, DW, DH);
    assert.ok(
      drawer.left >= minX && drawer.left + DW <= maxX,
      `${sc.name}: ACT drawer x=[${drawer.left}, ${drawer.left + DW}] clips [${minX}, ${maxX}]`
    );
    assert.ok(
      drawer.top >= minY && drawer.top + DH <= maxY,
      `${sc.name}: ACT drawer y=[${drawer.top}, ${drawer.top + DH}] clips [${minY}, ${maxY}]`
    );
    for (const node of layout.nodes) {
      const coversNode =
        node.x >= drawer.left - 12 && node.x <= drawer.left + DW + 12 &&
        node.y >= drawer.top - 12 && node.y <= drawer.top + DH + 12;
      assert.equal(coversNode, false, `${sc.name}: ACT drawer collides with ring node[${node.index}] (${node.x}, ${node.y})`);
    }
  }

  // 6. Edge-peek proximity freeze wiring: opening Star-Ring must lock peeking OS window in place
  const wmSrc = readFileSync(join(PROJECT_ROOT, 'src/main/window-manager.mjs'), 'utf8');
  assert.match(
    wmSrc,
    /if\s*\(petMeta\.edgePeekSide\s*===\s*'left'\s*\|\|\s*petMeta\.edgePeekSide\s*===\s*'right'\)\s*\{[\s\S]{0,260}if\s*\(!petMeta\.busyUi\)/,
    'window-manager.mjs must freeze edge-peek proximity while petMeta.busyUi (Star-Ring / Quick-Chat) is open'
  );
  const appSrc = readFileSync(join(PROJECT_ROOT, 'src/renderer/app.mjs'), 'utf8');
  assert.match(
    appSrc,
    /api\.onEdgeProximity\?\.\([\s\S]{0,260}if\s*\(starRing\.isOpen\(\)\s*\|\|\s*quickChat\.isOpen\(\)\)\s*return/,
    'app.mjs must ignore edge-proximity retraction while Star-Ring or Quick-Chat is open'
  );
  assert.match(
    appSrc,
    /if\s*\(starRing\.isOpen\(\)\s*&&\s*boundsChanged\)[\s\S]{0,160}starRing\.reposition\(/,
    'app.mjs must smoothly reposition an open Star-Ring if the window shifts during a settling slide'
  );
});
