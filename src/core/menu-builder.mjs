/**
 * Pure bilingual menu template builder (Electron-free so it stays unit-testable in Node).
 * Organizes categorized daily animations, event showcase animations, toys, skins, and per-pet sleep state.
 */

import { ACTION_LABELS, SCALE_PRESETS } from './constants.mjs';

const QUIET_ACTION_DURATIONS = Object.freeze({
  'quiet-off': 0,
  'quiet-15m': 15 * 60_000,
  'quiet-30m': 30 * 60_000,
  'quiet-60m': 60 * 60_000,
  'quiet-on': Infinity
});

function formatAcceleratorLabel(accel) {
  const raw = typeof accel === 'string' ? accel.trim() : '';
  if (!raw) return '';
  const isMac = typeof process !== 'undefined' && process.platform === 'darwin';
  return raw
    .replace(/CommandOrControl/gi, isMac ? 'Cmd' : 'Ctrl')
    .replace(/CmdOrCtrl/gi, isMac ? 'Cmd' : 'Ctrl')
    .replace(/Control/gi, 'Ctrl');
}

function resolveHotkeyDisplay(config, key, fallbackAccel) {
  const hotkeys = config?.hotkeys;
  if (hotkeys && typeof hotkeys === 'object' && Object.prototype.hasOwnProperty.call(hotkeys, key)) {
    return formatAcceleratorLabel(hotkeys[key]);
  }
  return formatAcceleratorLabel(fallbackAccel);
}

function dispatchQuietAction(handlers, action) {
  if (!handlers) return;
  const durationMs = QUIET_ACTION_DURATIONS[action];
  if (typeof handlers.handleQuietAction === 'function') {
    handlers.handleQuietAction(action, durationMs);
  } else if (typeof handlers.quietAction === 'function') {
    handlers.quietAction(action, durationMs);
  } else if (typeof handlers.onQuietAction === 'function') {
    handlers.onQuietAction(action, durationMs);
  } else if (typeof handlers.setQuietAction === 'function') {
    handlers.setQuietAction(action, durationMs);
  } else if (typeof handlers.setQuietMode === 'function') {
    handlers.setQuietMode(durationMs, action);
  } else if (typeof handlers.setQuiet === 'function') {
    handlers.setQuiet(durationMs, action);
  }
}

const LABELS = {
  zh: {
    chat: (hk) => (hk ? `💬 对话聊天 (${hk})` : '💬 对话聊天'),
    whisper: '💭 碎碎念一句',
    todo: '📋 待办事项',
    weather: '🌤️ 查询天气',
    balance: '💰 查看余额',
    sleep: (s) => (s ? '☀️ 叫醒ことね' : '🌙 让ことね睡觉'),
    quietMenu: (q, hk) => {
      const suffix = hk ? ` (${hk})` : '';
      if (!q?.active) return `🔕 免打扰模式${suffix}`;
      if (q.indefinite) return `🔕 免打扰中（手动）${suffix}`;
      const mins = Math.max(1, Math.ceil((Number(q.remainingMs) || 0) / 60_000));
      return `🔕 免打扰（剩余 ${mins} 分钟）${suffix}`;
    },
    quietOff: (n) => (n > 0 ? `🔔 结束免打扰（查看 ${n} 条暂存）` : '🔔 结束免打扰'),
    quiet15m: '⏱️ 免打扰 15 分钟',
    quiet30m: '⏱️ 免打扰 30 分钟',
    quiet60m: '⏱️ 免打扰 1 小时',
    quietOn: '🌙 一直免打扰（直到手动关闭）',
    toys: '🎀 桌宠玩具',
    toyCoin: '🪙 闪亮金币诱饵',
    toyGlowstick: '✨ 应援荧光棒',
    toyNone: '📦 收起玩具',
    actions: '🎬 动作点播',
    skins: '👗 切换服装 (Skin Pack)',
    size: '📐 显示大小',
    language: '🌐 语言 / Language',
    settings: '⚙️ 桌宠设置…',
    clickThrough: (on, hk) => {
      if (on) {
        return hk ? `🖱️ 鼠标穿透（已开启 · 按 ${hk} 或点此取消）` : '🖱️ 鼠标穿透（已开启 · 点此取消）';
      }
      return hk ? `🖱️ 鼠标穿透（防误触 · ${hk}）` : '🖱️ 鼠标穿透（防误触）';
    },
    alwaysOnTop: '📌 始终置顶',
    autoStart: '🚀 开机自启',
    showHide: (v, hk) => {
      const base = v ? '👁️ 隐藏桌宠' : '👀 显示桌宠';
      return hk ? `${base} (${hk})` : base;
    },
    resetPos: '📍 回到原位',
    quit: '🚪 退出桌宠'
  },
  ja: {
    chat: (hk) => (hk ? `💬 チャット (${hk})` : '💬 チャット'),
    whisper: '💭 ひとりごと',
    todo: '📋 ToDo リスト',
    weather: '🌤️ 天気を調べる',
    balance: '💰 残高チェック',
    sleep: (s) => (s ? '☀️ ことねを起こす' : '🌙 おやすみモード'),
    quietMenu: (q, hk) => {
      const suffix = hk ? ` (${hk})` : '';
      if (!q?.active) return `🔕 通知オフモード${suffix}`;
      if (q.indefinite) return `🔕 通知オフ中（手動）${suffix}`;
      const mins = Math.max(1, Math.ceil((Number(q.remainingMs) || 0) / 60_000));
      return `🔕 通知オフ（残り ${mins} 分）${suffix}`;
    },
    quietOff: (n) => (n > 0 ? `🔔 通知オフを解除（保留 ${n} 件）` : '🔔 通知オフを解除'),
    quiet15m: '⏱️ 15分間 通知オフ',
    quiet30m: '⏱️ 30分間 通知オフ',
    quiet60m: '⏱️ 1時間 通知オフ',
    quietOn: '🌙 ずっと通知オフ（手動解除まで）',
    toys: '🎀 おもちゃ',
    toyCoin: '🪙 キラキラコイン',
    toyGlowstick: '✨ 応援ペンライト',
    toyNone: '📦 おもちゃをしまう',
    actions: '🎬 アクション再生',
    skins: '👗 きせかえ (Skin Pack)',
    size: '📐 サイズ',
    language: '🌐 言語 / Language',
    settings: '⚙️ 設定を開く…',
    clickThrough: (on, hk) => {
      if (on) {
        return hk ? `🖱️ マウス透過（ON · ${hk} またはクリックで解除）` : '🖱️ マウス透過（ON · クリックで解除）';
      }
      return hk ? `🖱️ マウス透過 (${hk})` : '🖱️ マウス透過';
    },
    alwaysOnTop: '📌 常に最前面',
    autoStart: '🚀 ログイン時に自動起動',
    showHide: (v, hk) => {
      const base = v ? '👁️ ことねを隠す' : '👀 ことねを表示';
      return hk ? `${base} (${hk})` : base;
    },
    resetPos: '📍 位置をリセット',
    quit: '🚪 終了'
  }
};

export function buildPetMenuTemplate({
  config,
  runtime,
  state,
  quietState,
  skins,
  activeSkin,
  petId = 'main',
  visible,
  fromContextMenu = false,
  handlers
}) {
  const lang = config.language === 'ja' ? 'ja' : 'zh';
  const L = LABELS[lang];
  const activeToy = runtime?.activeToy || 'none';
  const perPetState = runtime?.petsState?.[petId];
  const sleeping = typeof perPetState?.sleeping === 'boolean'
    ? perPetState.sleeping
    : Boolean(runtime?.sleeping);
  const resolvedQuietState = quietState || state?.quietState || runtime?.quietState || null;
  const quickChatHotkey = resolveHotkeyDisplay(config, 'quickChat', 'CommandOrControl+Shift+C');
  const quietHotkey = resolveHotkeyDisplay(config, 'toggleQuiet', 'CommandOrControl+Shift+Q');
  const visibleHotkey = resolveHotkeyDisplay(config, 'toggleVisible', 'CommandOrControl+Shift+K');
  const clickThroughHotkey = resolveHotkeyDisplay(config, 'toggleClickThrough', 'CommandOrControl+Shift+P');

  // Build categorized action submenu matching dsh-pet (categories + events showcase + basic)
  const actionSubmenu = [];
  const categories = activeSkin?.pools?.categories || [];
  if (categories.length > 0) {
    for (const cat of categories) {
      actionSubmenu.push({
        label: cat.id,
        submenu: (cat.actions || []).map((actId) => ({
          label: ACTION_LABELS[actId]?.[lang] || actId,
          click: () => handlers.triggerAction(actId, petId)
        }))
      });
    }
    actionSubmenu.push({ type: 'separator' });
  }
  const eventGroups = [];
  const ev = activeSkin?.pools?.events || {};
  const uniqueEvents = (arr) => [...new Set((arr || []).filter(Boolean))];
  if (uniqueEvents(ev.workStatus).length > 0) {
    eventGroups.push({
      label: lang === 'ja' ? 'お仕事ステータス' : '工作状态演示',
      submenu: uniqueEvents(ev.workStatus).map((actId) => ({
        label: ACTION_LABELS[actId]?.[lang] || actId,
        click: () => handlers.triggerAction(actId, petId)
      }))
    });
  }
  if (uniqueEvents(ev.balance).length > 0) {
    eventGroups.push({
      label: lang === 'ja' ? '残高リアクション' : '余额演出',
      submenu: uniqueEvents(ev.balance).map((actId) => ({
        label: ACTION_LABELS[actId]?.[lang] || actId,
        click: () => handlers.triggerAction(actId, petId)
      }))
    });
  }
  if (uniqueEvents(ev.whisper).length > 0) {
    eventGroups.push({
      label: lang === 'ja' ? 'ひとりごと' : '碎碎念演出',
      submenu: uniqueEvents(ev.whisper).map((actId) => ({
        label: ACTION_LABELS[actId]?.[lang] || actId,
        click: () => handlers.triggerAction(actId, petId)
      }))
    });
  }
  if (eventGroups.length > 0) {
    actionSubmenu.push({
      label: lang === 'ja' ? 'イベント演出' : '事件演出',
      submenu: eventGroups
    });
    actionSubmenu.push({ type: 'separator' });
  }
  const basicIds = ['walk', 'edge_peek', 'idle', 'bounce_dizzy'].filter(
    (id) => !activeSkin?.actions || Boolean(activeSkin.actions[id])
  );
  for (const actId of basicIds) {
    actionSubmenu.push({
      label: ACTION_LABELS[actId]?.[lang] || actId,
      click: () => handlers.triggerAction(actId, petId)
    });
  }

  const petCfg = (config.pets || []).find(p => p.id === petId) || config.pets?.[0];
  const currentSkinId = petCfg?.skin || config.skin;

  const skinItems = (skins || []).map((s) => ({
    label: s.name?.[lang] || s.id,
    type: 'radio',
    checked: currentSkinId === s.id,
    click: () => handlers.selectSkin(s.id, petId)
  }));

  const scaleItems = SCALE_PRESETS.map((preset) => ({
    label: preset.label[lang],
    type: 'radio',
    checked: Math.abs((petCfg?.size || 220) / 220 - preset.value) < 0.08,
    click: () => handlers.setScale(preset.value, petId)
  }));

  const quietSubmenu = [];
  if (resolvedQuietState?.active) {
    quietSubmenu.push(
      {
        id: 'quiet-off',
        action: 'quiet-off',
        label: L.quietOff(Number(resolvedQuietState.deferredCount) || 0),
        click: () => dispatchQuietAction(handlers, 'quiet-off')
      },
      { type: 'separator' }
    );
  }
  quietSubmenu.push(
    {
      id: 'quiet-15m',
      action: 'quiet-15m',
      label: L.quiet15m,
      click: () => dispatchQuietAction(handlers, 'quiet-15m')
    },
    {
      id: 'quiet-30m',
      action: 'quiet-30m',
      label: L.quiet30m,
      click: () => dispatchQuietAction(handlers, 'quiet-30m')
    },
    {
      id: 'quiet-60m',
      action: 'quiet-60m',
      label: L.quiet60m,
      click: () => dispatchQuietAction(handlers, 'quiet-60m')
    },
    {
      id: 'quiet-on',
      action: 'quiet-on',
      label: L.quietOn,
      type: 'checkbox',
      checked: Boolean(resolvedQuietState?.active && resolvedQuietState?.indefinite),
      click: () => dispatchQuietAction(
        handlers,
        (resolvedQuietState?.active && resolvedQuietState?.indefinite) ? 'quiet-off' : 'quiet-on'
      )
    }
  );

  return [
    {
      label: L.chat(quickChatHotkey),
      click: () => (fromContextMenu && handlers.openQuickChat ? handlers.openQuickChat(petId) : handlers.openChat(petId))
    },
    { label: L.whisper, click: () => handlers.triggerWhisper(petId) },
    { label: L.todo, click: () => handlers.toggleTodo(petId) },
    { label: L.weather, click: () => handlers.queryWeather(petId) },
    { label: L.balance, click: () => handlers.queryBalance(petId) },
    { type: 'separator' },
    { label: L.sleep(sleeping), click: () => handlers.toggleSleep(petId) },
    { id: 'quiet-menu', label: L.quietMenu(resolvedQuietState, quietHotkey), submenu: quietSubmenu },
    {
      label: L.toys,
      submenu: [
        { label: L.toyCoin, type: 'radio', checked: activeToy === 'coin', click: () => handlers.setToy(activeToy === 'coin' ? 'none' : 'coin') },
        { label: L.toyGlowstick, type: 'radio', checked: activeToy === 'glowstick', click: () => handlers.setToy(activeToy === 'glowstick' ? 'none' : 'glowstick') },
        { type: 'separator' },
        { label: L.toyNone, enabled: activeToy !== 'none', click: () => handlers.setToy('none') }
      ]
    },
    { label: L.actions, submenu: actionSubmenu },
    { type: 'separator' },
    { label: L.skins, submenu: skinItems.length > 0 ? skinItems : [{ label: 'casual', enabled: false }] },
    { label: L.size, submenu: scaleItems },
    {
      label: L.language,
      submenu: [
        { label: '简体中文', type: 'radio', checked: lang === 'zh', click: () => handlers.setLanguage('zh') },
        { label: '日本語', type: 'radio', checked: lang === 'ja', click: () => handlers.setLanguage('ja') }
      ]
    },
    { type: 'separator' },
    { label: L.settings, click: () => handlers.openSettings() },
    { label: L.autoStart, type: 'checkbox', checked: Boolean(config.autoStart), click: () => handlers.toggleConfig('autoStart') },
    { label: L.alwaysOnTop, type: 'checkbox', checked: Boolean(config.alwaysOnTop), click: () => handlers.toggleConfig('alwaysOnTop') },
    {
      id: 'click-through',
      label: L.clickThrough(Boolean(config.clickThrough), clickThroughHotkey),
      type: 'checkbox',
      checked: Boolean(config.clickThrough),
      click: () => handlers.toggleConfig('clickThrough')
    },
    { label: L.showHide(visible, visibleHotkey), click: () => handlers.toggleVisibility() },
    { label: L.resetPos, click: () => handlers.resetPosition(petId) },
    { type: 'separator' },
    { label: L.quit, click: () => handlers.quit() }
  ];
}
