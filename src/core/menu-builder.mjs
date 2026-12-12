/**
 * Pure bilingual menu template builder (Electron-free so it stays unit-testable in Node).
 * Pure Fujita Kotone companionship menu (~10 clean top-level items):
 *   - Quick Chat vs Full Chat Window, Whisper, Categorized Actions
 *   - Sleep toggle + 3-tier Presence Mode (Active / Focus / Quiet) & timed Quiet Mode
 *   - Compact Preferences submenu (Size / Language / AlwaysOnTop / AutoStart / Reset Position)
 *   - Localized action category names & unified global character naming: 「ことね」
 */

import { ACTION_LABELS, SCALE_PRESETS } from './constants.mjs';

const QUIET_ACTION_DURATIONS = Object.freeze({
  'quiet-off': 0,
  'quiet-15m': 15 * 60_000,
  'quiet-30m': 30 * 60_000,
  'quiet-60m': 60 * 60_000,
  'quiet-on': Infinity
});

const CATEGORY_LABELS = Object.freeze({
  偶像营业: { zh: '偶像营业', ja: 'アイドルアピール' },
  存折与攒钱: { zh: '存折与攒钱', ja: '通帳＆おカネ' },
  小动作: { zh: '小动作', ja: 'しぐさ' },
  吃什么: { zh: '吃什么', ja: 'もぐもぐタイム' },
  姐姐日常: { zh: '姐姐日常', ja: 'お姉ちゃんの一日' },
  偶像与赚钱: { zh: '偶像与赚钱', ja: 'アイドル＆おカネ' },
  自定义动画: { zh: '自定义动画', ja: 'カスタムアニメ' }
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

function resolveCategoryLabel(cat, lang) {
  if (cat?.label && typeof cat.label === 'object' && cat.label[lang]) {
    return cat.label[lang];
  }
  const id = String(cat?.id || '').trim();
  if (CATEGORY_LABELS[id]?.[lang]) {
    return CATEGORY_LABELS[id][lang];
  }
  return id;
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

function dispatchPresenceMode(handlers, mode) {
  if (!handlers) return;
  if (typeof handlers.setPresenceMode === 'function') {
    handlers.setPresenceMode(mode);
    return;
  }
  if (mode === 'quiet') {
    dispatchQuietAction(handlers, 'quiet-on');
  } else {
    dispatchQuietAction(handlers, 'quiet-off');
  }
}

const LABELS = {
  zh: {
    quickChat: (hk) => (hk ? `💬 快捷对话 (${hk})` : '💬 快捷对话'),
    fullChat: '🗨️ 完整聊天窗口',
    whisper: '💭 碎碎念一句',
    actions: '🎬 动作点播',
    sleep: (s) => (s ? '☀️ 叫醒ことね' : '🌙 让ことね睡觉'),
    quietMenu: (q, presenceMode, hk) => {
      const suffix = hk ? ` (${hk})` : '';
      if (q?.active) {
        if (q.indefinite) return `🔕 免打扰中（手动）${suffix}`;
        if (q.autoActive && !q.manualActive) return `🔕 自动免打扰中${suffix}`;
        const mins = Math.max(1, Math.ceil((Number(q.remainingMs) || 0) / 60_000));
        return `🔕 免打扰（剩余 ${mins} 分钟）${suffix}`;
      }
      if (presenceMode === 'focus') return `🎧 专注伴读中${suffix}`;
      return `🔕 存在感 / 免打扰${suffix}`;
    },
    presenceActive: '✨ 活跃陪伴（正常互动与巡逻）',
    presenceFocus: '🎧 专注伴读（侧边安静陪着你）',
    quietOff: (n) => (n > 0 ? `🔔 结束免打扰（查看 ${n} 条暂存）` : '🔔 结束免打扰'),
    quiet15m: '⏱️ 免打扰 15 分钟',
    quiet30m: '⏱️ 免打扰 30 分钟',
    quiet60m: '⏱️ 免打扰 1 小时',
    quietOn: '🌙 一直免打扰（直到手动关闭）',
    appearanceMenu: '🎨 外观与偏好',
    size: '📐 显示大小',
    language: '🌐 语言 / Language',
    settings: '⚙️ 桌宠设置…',
    checkUpdate: (u) => {
      if (u?.status === 'ready' && u?.latestVersion) return `🚀 重启升级到 v${u.latestVersion}`;
      if (u?.status === 'available' && u?.latestVersion) return `✨ 发现新版本 v${u.latestVersion}（点击更新）`;
      if (u?.status === 'downloading') return `⏳ 正在下载更新 (${Math.round((u.progress || 0) * 100)}%)…`;
      return u?.currentVersion ? `🔄 检查更新 (v${u.currentVersion})` : '🔄 检查更新';
    },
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
    quickChat: (hk) => (hk ? `💬 クイック会話 (${hk})` : '💬 クイック会話'),
    fullChat: '🗨️ チャットウィンドウを開く',
    whisper: '💭 ひとりごと',
    actions: '🎬 アクション再生',
    sleep: (s) => (s ? '☀️ ことねを起こす' : '🌙 ことねを寝かせる'),
    quietMenu: (q, presenceMode, hk) => {
      const suffix = hk ? ` (${hk})` : '';
      if (q?.active) {
        if (q.indefinite) return `🔕 通知オフ中（手動）${suffix}`;
        if (q.autoActive && !q.manualActive) return `🔕 自動通知オフ中${suffix}`;
        const mins = Math.max(1, Math.ceil((Number(q.remainingMs) || 0) / 60_000));
        return `🔕 通知オフ（残り ${mins} 分）${suffix}`;
      }
      if (presenceMode === 'focus') return `🎧 集中サポート中${suffix}`;
      return `🔕 モード切替 / 通知オフ${suffix}`;
    },
    presenceActive: '✨ アクティブ（通常どおりおしゃべり）',
    presenceFocus: '🎧 集中サポート（端っこで静かに見守り）',
    quietOff: (n) => (n > 0 ? `🔔 通知オフを解除（保留 ${n} 件）` : '🔔 通知オフを解除'),
    quiet15m: '⏱️ 15分間 通知オフ',
    quiet30m: '⏱️ 30分間 通知オフ',
    quiet60m: '⏱️ 1時間 通知オフ',
    quietOn: '🌙 ずっと通知オフ（手動解除まで）',
    appearanceMenu: '🎨 見た目と設定',
    size: '📐 サイズ',
    language: '🌐 言語 / Language',
    settings: '⚙️ 設定を開く…',
    checkUpdate: (u) => {
      if (u?.status === 'ready' && u?.latestVersion) return `🚀 再起動して v${u.latestVersion} に更新`;
      if (u?.status === 'available' && u?.latestVersion) return `✨ 新バージョン v${u.latestVersion}（更新する）`;
      if (u?.status === 'downloading') return `⏳ 更新をダウンロード中 (${Math.round((u.progress || 0) * 100)}%)…`;
      return u?.currentVersion ? `🔄 アップデート確認 (v${u.currentVersion})` : '🔄 アップデート確認';
    },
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
  updateState = null,
  activeSkin,
  petId = 'main',
  visible,
  handlers
}) {
  const lang = config?.language === 'ja' ? 'ja' : 'zh';
  const L = LABELS[lang];
  const perPetState = runtime?.petsState?.[petId];
  const sleeping = typeof perPetState?.sleeping === 'boolean'
    ? perPetState.sleeping
    : Boolean(runtime?.sleeping);
  const resolvedQuietState = quietState || state?.quietState || runtime?.quietState || null;
  const presenceMode = resolvedQuietState?.active
    ? 'quiet'
    : (resolvedQuietState?.presenceMode || config?.quiet?.presenceMode || 'active');

  const quickChatHotkey = resolveHotkeyDisplay(config, 'quickChat', 'CommandOrControl+Shift+C');
  const quietHotkey = resolveHotkeyDisplay(config, 'toggleQuiet', 'CommandOrControl+Shift+Q');
  const visibleHotkey = resolveHotkeyDisplay(config, 'toggleVisible', 'CommandOrControl+Shift+K');
  const clickThroughHotkey = resolveHotkeyDisplay(config, 'toggleClickThrough', 'CommandOrControl+Shift+P');

  // Categorized action submenu with localized category labels (pure companion actions only)
  const actionSubmenu = [];
  const categories = activeSkin?.pools?.categories || [];
  if (categories.length > 0) {
    for (const cat of categories) {
      const validActions = (cat.actions || []).filter(
        (actId) => !activeSkin?.actions || Boolean(activeSkin.actions[actId])
      );
      if (validActions.length === 0) continue;
      actionSubmenu.push({
        label: resolveCategoryLabel(cat, lang),
        submenu: validActions.map((actId) => ({
          label: ACTION_LABELS[actId]?.[lang] || actId,
          click: () => handlers?.triggerAction?.(actId, petId)
        }))
      });
    }
    if (actionSubmenu.length > 0) {
      actionSubmenu.push({ type: 'separator' });
    }
  }

  const whisperEvents = [...new Set((activeSkin?.pools?.events?.whisper || []).filter(
    (actId) => actId && (!activeSkin?.actions || Boolean(activeSkin.actions[actId]))
  ))];
  if (whisperEvents.length > 0) {
    actionSubmenu.push({
      label: lang === 'ja' ? 'ひとりごと演出' : '碎碎念演出',
      submenu: whisperEvents.map((actId) => ({
        label: ACTION_LABELS[actId]?.[lang] || actId,
        click: () => handlers?.triggerAction?.(actId, petId)
      }))
    });
    actionSubmenu.push({ type: 'separator' });
  }

  const basicIds = ['walk', 'edge_peek', 'idle', 'bounce_dizzy'].filter(
    (id) => !activeSkin?.actions || Boolean(activeSkin.actions[id])
  );
  for (const actId of basicIds) {
    actionSubmenu.push({
      label: ACTION_LABELS[actId]?.[lang] || actId,
      click: () => handlers?.triggerAction?.(actId, petId)
    });
  }

  const petCfg = (config?.pets || []).find((p) => p.id === petId) || config?.pets?.[0];
  const currentSize = petCfg?.size || Math.round(220 * (Number(config?.scale) || 1));

  const scaleItems = SCALE_PRESETS.map((preset) => ({
    label: preset.label[lang],
    type: 'radio',
    checked: Math.abs(currentSize / 220 - preset.value) < 0.08,
    click: () => handlers?.setScale?.(preset.value, petId)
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
      id: 'presence-active',
      label: L.presenceActive,
      type: 'radio',
      checked: presenceMode === 'active',
      click: () => dispatchPresenceMode(handlers, 'active')
    },
    {
      id: 'presence-focus',
      label: L.presenceFocus,
      type: 'radio',
      checked: presenceMode === 'focus',
      click: () => dispatchPresenceMode(handlers, 'focus')
    },
    { type: 'separator' },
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

  const appearanceSubmenu = [
    { label: L.size, submenu: scaleItems },
    {
      label: L.language,
      submenu: [
        { label: '简体中文', type: 'radio', checked: lang === 'zh', click: () => handlers?.setLanguage?.('zh') },
        { label: '日本語', type: 'radio', checked: lang === 'ja', click: () => handlers?.setLanguage?.('ja') }
      ]
    },
    { type: 'separator' },
    { label: L.alwaysOnTop, type: 'checkbox', checked: Boolean(config?.alwaysOnTop), click: () => handlers?.toggleConfig?.('alwaysOnTop') },
    { label: L.autoStart, type: 'checkbox', checked: Boolean(config?.autoStart), click: () => handlers?.toggleConfig?.('autoStart') },
    { label: L.resetPos, click: () => handlers?.resetPosition?.(petId) }
  ];

  const openQuickHandler = () => (
    typeof handlers?.openQuickChat === 'function'
      ? handlers.openQuickChat(petId)
      : handlers?.openChat?.(petId)
  );
  const openFullHandler = () => handlers?.openChat?.(petId);

  return [
    {
      id: 'quick-chat',
      label: L.quickChat(quickChatHotkey),
      click: openQuickHandler
    },
    {
      id: 'full-chat',
      label: L.fullChat,
      click: openFullHandler
    },
    {
      id: 'whisper',
      label: L.whisper,
      click: () => handlers?.triggerWhisper?.(petId)
    },
    {
      id: 'actions-menu',
      label: L.actions,
      submenu: actionSubmenu
    },
    { type: 'separator' },
    {
      id: 'sleep-toggle',
      label: L.sleep(sleeping),
      click: () => handlers?.toggleSleep?.(petId)
    },
    {
      id: 'quiet-menu',
      label: L.quietMenu(resolvedQuietState, presenceMode, quietHotkey),
      submenu: quietSubmenu
    },
    { type: 'separator' },
    {
      id: 'appearance-menu',
      label: L.appearanceMenu,
      submenu: appearanceSubmenu
    },
    {
      id: 'click-through',
      label: L.clickThrough(Boolean(config?.clickThrough), clickThroughHotkey),
      type: 'checkbox',
      checked: Boolean(config?.clickThrough),
      click: () => handlers?.toggleConfig?.('clickThrough')
    },
    {
      id: 'show-hide',
      label: L.showHide(visible, visibleHotkey),
      click: () => handlers?.toggleVisibility?.()
    },
    {
      id: 'settings',
      label: L.settings,
      click: () => handlers?.openSettings?.()
    },
    {
      id: 'check-update',
      label: L.checkUpdate(updateState),
      click: () => handlers?.checkUpdate?.()
    },
    { type: 'separator' },
    {
      id: 'quit',
      label: L.quit,
      click: () => handlers?.quit?.()
    }
  ];
}
