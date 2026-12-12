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
