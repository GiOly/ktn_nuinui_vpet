/**
 * Streamlined 3-Tab Settings Renderer for Fujita Kotone Desktop Pet:
 *   - Tab 1 (`overview`): Presence mode & auto-quiet, display/window prefs, global hotkeys, folded physics/weights
 *   - Tab 2 (`ai`): OpenAI-compatible AI settings, Kotone persona, user birthday, whisper & sleep-talk
 *   - Tab 3 (`voice`): Layer 0 offline voice-pack info, Irodori / Edge / SAPI provider, dual Edge voices, volumes, test voice
 * Features:
 *   - Dirty-state tracking + `beforeunload` unsaved-changes guard
 *   - Deep-link tab activation via `?tab=<name>` & `api.onSettingsTab`
 *   - Full zh / ja i18n
 */

import { DEFAULT_KOTONE_PERSONA } from '../core/constants.mjs';
import { KOTONE_QUOTE_PAIRS } from '../core/quotes.mjs';

const api = window.kotoneAPI || window.ktnPet;
const $ = (id) => document.getElementById(id);

const VALID_TABS = new Set(['overview', 'ai', 'voice']);
const TAB_ALIASES = Object.freeze({
  general: 'overview',
  pets: 'overview',
  physics: 'overview',
  hotkeys: 'overview',
  quiet: 'overview',
  update: 'overview',
  updates: 'overview',
  overview: 'overview',
  ai: 'ai',
  chat: 'ai',
  voice: 'voice',
  audio: 'voice'
});

const HOTKEY_KEYS = ['toggleVisible', 'quickChat', 'toggleQuiet', 'toggleClickThrough'];
const FALLBACK_HOTKEYS = Object.freeze({
  toggleVisible: 'CommandOrControl+Shift+K',
  quickChat: 'CommandOrControl+Shift+C',
  toggleQuiet: 'CommandOrControl+Shift+Q',
  toggleClickThrough: 'CommandOrControl+Shift+P'
});

const DEFAULT_WEIGHTS = Object.freeze({ idle: 72, turn: 0, move: 12 });
const DEFAULT_BLACKLIST_STR = 'Zoom, Teams, TencentMeeting, wemeetapp, obs64, POWERPNT';

// Canonical `welcome[0]` Japanese sample synced directly from `KOTONE_QUOTE_PAIRS` so clean machines hit bundled offline `voice-pack` 100%!
const VOICE_SAMPLE_WELCOME_ENTRY = KOTONE_QUOTE_PAIRS.welcome[0];
const VOICE_SAMPLE_WELCOME_JA = VOICE_SAMPLE_WELCOME_ENTRY.ja;
const VOICE_SAMPLE_WELCOME_ZH = VOICE_SAMPLE_WELCOME_ENTRY.zh;
const VOICE_SAMPLE_WELCOME_STYLE = VOICE_SAMPLE_WELCOME_ENTRY.style || 'Excited';

const FALLBACK_JA_VOICES = [
  { id: 'ja-JP-NanamiNeural', label: 'Nanami（清晰标准 · 日语）', lang: 'ja' },
  { id: 'ja-JP-MayuNeural', label: 'Mayu（元气可爱 · 日语）', lang: 'ja' },
  { id: 'ja-JP-AoiNeural', label: 'Aoi（软萌少女 · 日语）', lang: 'ja' }
];
const FALLBACK_ZH_VOICES = [
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊（活泼少女 · 中文）', lang: 'zh' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（温暖自然 · 中文）', lang: 'zh' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北（俏皮东北腔 · 中文）', lang: 'zh' }
];

const UI_LOCALE = {
  zh: {
    title: 'ことね · 陪伴设定',
    dirty: '● 有未保存修改',
    reset: '恢复默认',
    close: '关闭',
    save: '保存并立即生效',
    tabs: { overview: '陪伴与互动', ai: '对话与人设', voice: '语音与音效' },
    saved: '✓ 已保存并即时生效！',
    resetPersona: '恢复默认人设',
    resetPersonaDone: '✓ 已填入最新默认人设（点击底部「保存并立即生效」即可应用）',
    resetConfirm: '确定要恢复所有设置为默认值吗？（保留你的 API 密钥与本地 Irodori 路径）',
    resetDone: '✓ 已恢复默认设置（已保留你的 API 密钥与本地路径）',
    unsavedLeave: '还有未保存的修改，确定要直接关闭吗？',
    weightOverflow: (sum) => `动作权重之和为 ${sum}%（不能超过 100%），请调低后再保存`,
    birthdayBad: '生日格式请填写 MM-DD（例如 08-15），或留空'
  },
  ja: {
    title: 'ことね · コンパニオン設定',
    dirty: '● 未保存の変更あり',
    reset: '初期値に戻す',
    close: '閉じる',
    save: '保存してすぐ反映',
    tabs: { overview: 'モード＆表示', ai: 'チャット＆人格', voice: 'ボイス＆効果音' },
    saved: '✓ 保存してすぐに反映しました！',
    resetPersona: 'デフォルト人格に戻す',
    resetPersonaDone: '✓ 最新のデフォルト人格を入力しました（「保存してすぐ反映」で適用）',
    resetConfirm: '設定を初期値に戻しますか？（APIキーとローカルのIrodoriパスは保持されます）',
    resetDone: '✓ 初期値に戻しました（APIキーとローカルパスは保持済み）',
    unsavedLeave: '未保存の変更があります。そのまま閉じますか？',
    weightOverflow: (sum) => `アクション重みの合計が ${sum}% です（100% 以下に調整してください）`,
    birthdayBad: '誕生日は MM-DD 形式で入力してください（例：08-15）'
  }
};

let config = null;
let voices = [];
let lang = 'zh';
let isDirty = false;
let isHydrating = false;
let irodoriPollTimer = null;
let quietTickTimer = null;
let lastQuietState = null;
let activeQuietPresetKey = '0';
let lastQuietUntil = 0;
let activeSettingsAudio = null;

function L() {
  return UI_LOCALE[lang === 'ja' ? 'ja' : 'zh'];
}

function setToast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg || '';
  if (msg) {
    setTimeout(() => {
      if (el.textContent === msg) el.textContent = '';
    }, 3600);
  }
}

function markDirty(next = true) {
  if (isHydrating && next) return;
  isDirty = Boolean(next);
  const pill = $('dirty-pill');
  if (pill) {
    pill.hidden = !isDirty;
    pill.textContent = L().dirty;
  }
}

function applySettingsLocale() {
  const tr = L();
  document.documentElement.lang = lang === 'ja' ? 'ja' : 'zh-CN';
  document.title = tr.title;
  if ($('settings-header-title')) $('settings-header-title').textContent = tr.title;
  if ($('dirty-pill')) $('dirty-pill').textContent = tr.dirty;
  if ($('reset-btn')) $('reset-btn').textContent = tr.reset;
  if ($('reset-persona-btn')) $('reset-persona-btn').textContent = tr.resetPersona;
  if ($('close-btn')) $('close-btn').textContent = tr.close;
  const saveLabel = $('save-btn-label');
  if (saveLabel) {
    saveLabel.textContent = tr.save;
  } else if ($('save-btn')) {
    $('save-btn').textContent = tr.save;
  }
  for (const [key, label] of Object.entries(tr.tabs)) {
    const btn = $(`tab-btn-${key}`);
    if (!btn) continue;
    const labelEl = btn.querySelector('.tab-label');
    if (labelEl) {
      labelEl.textContent = label;
    } else {
      btn.textContent = label;
    }
  }
}

function activateTab(rawTab) {
  const target = TAB_ALIASES[String(rawTab || '').trim().toLowerCase()] || 'overview';
  if (!VALID_TABS.has(target)) return;
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === target);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${target}`);
  });
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
});

function stopSettingsAudio() {
  if (!activeSettingsAudio) return;
  const a = activeSettingsAudio;
  activeSettingsAudio = null;
  try {
    a.pause();
    a.removeAttribute('src');
    a.load();
  } catch {
    // Ignore cleanup errors
  }
}

function stopIrodoriStatusPolling() {
  if (irodoriPollTimer) {
    clearInterval(irodoriPollTimer);
    irodoriPollTimer = null;
  }
}

function stopQuietTickTimer() {
  if (quietTickTimer) {
    clearInterval(quietTickTimer);
    quietTickTimer = null;
  }
}

window.addEventListener('beforeunload', (e) => {
  if (isDirty) {
    e.preventDefault();
    e.returnValue = L().unsavedLeave;
    return;
  }
  stopIrodoriStatusPolling();
  stopQuietTickTimer();
  stopSettingsAudio();
});

// Track form edits cleanly for dirty badge & close guard
document.querySelector('main')?.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || el.classList.contains('hotkey-input')) return;
  markDirty(true);
});
document.querySelector('main')?.addEventListener('change', (e) => {
  const el = e.target;
  if (!el || el.classList.contains('hotkey-input')) return;
  markDirty(true);
});

// ===== Hotkeys =====
function formatAcceleratorForDisplay(acc) {
  return String(acc || '')
    .replace(/CommandOrControl/gi, 'Ctrl')
    .replace(/CmdOrCtrl/gi, 'Ctrl');
}

function keyEventToElectronAccelerator(e) {
  const rawKey = e.key || '';
  if (rawKey === 'Escape') return { cancel: true };
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(rawKey)) return { modifierOnly: true };

  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (mods.length === 0) {
    return { invalid: '请包含至少一个修饰键（Ctrl / Alt / Shift）' };
  }

  let mainKey = '';
  const code = e.code || '';
  if (/^Key([A-Z])$/.test(code)) {
    mainKey = code.slice(3);
  } else if (/^Digit([0-9])$/.test(code)) {
    mainKey = code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  } else {
    const special = {
      Space: 'Space',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      Backspace: 'Backspace',
      Delete: 'Delete',
      Tab: 'Tab',
      Enter: 'Return',
      Minus: '-',
      Equal: '=',
      BracketLeft: '[',
      BracketRight: ']',
      Backslash: '\\',
      Semicolon: ';',
      Quote: "'",
      Comma: ',',
      Period: '.',
      Slash: '/',
      Backquote: '`'
    };
    mainKey = special[code] || (rawKey.length === 1 ? rawKey.toUpperCase() : '');
  }
  if (!mainKey) {
    return { invalid: '暂不支持该按键，请尝试字母、数字或 F1-F12' };
  }
  return { accelerator: [...mods, mainKey].join('+') };
}

function getHotkeyInputValue(key) {
  const input = $(`hk-${key}`);
  return input ? String(input.dataset.accelerator || '').trim() : '';
}

function setHotkeyInputValue(key, accelerator) {
  const input = $(`hk-${key}`);
  if (!input) return;
  const clean = String(accelerator || '').trim();
  input.dataset.accelerator = clean;
  input.value = clean ? formatAcceleratorForDisplay(clean) : '';
}

function setHotkeyBadge(key, state, text, title = '') {
  const badge = $(`hk-status-${key}`);
  const input = $(`hk-${key}`);
  if (badge) {
    badge.className = `hotkey-badge${state === 'ok' ? ' is-ok' : state === 'conflict' ? ' is-conflict' : state === 'pending' ? ' is-pending' : ''}`;
    badge.textContent = text;
    if (title) badge.title = title;
  }
  if (input) {
    input.classList.toggle('is-conflict', state === 'conflict');
  }
}

function renderHotkeyStatus(statusMap) {
  const accByKey = {};
  const counts = new Map();
  for (const key of HOTKEY_KEYS) {
    const st = statusMap && typeof statusMap === 'object' ? statusMap[key] : null;
    const acc = String(st?.accelerator ?? getHotkeyInputValue(key) ?? '').trim();
    accByKey[key] = acc;
    if (acc) {
      const norm = acc.toLowerCase();
      counts.set(norm, (counts.get(norm) || 0) + 1);
    }
  }

  for (const key of HOTKEY_KEYS) {
    const st = statusMap && typeof statusMap === 'object' ? statusMap[key] : null;
    const acc = accByKey[key];
    const norm = acc.toLowerCase();
    const isInternalDup = Boolean(acc && ((counts.get(norm) || 0) > 1 || st?.duplicateOf || st?.duplicate || st?.reason === 'duplicate'));
    if (!acc) {
      setHotkeyBadge(key, 'unset', '未设置', '未绑定快捷键');
    } else if (isInternalDup) {
      setHotkeyBadge(key, 'conflict', '⚠ 与本软件重复', '与本软件其他热键重复，请修改其中一项');
    } else if (st && st.ok && !st.conflict) {
      setHotkeyBadge(key, 'ok', '✓ 已生效', `全局热键 ${formatAcceleratorForDisplay(acc)} 已生效`);
    } else if (st && (st.conflict || st.ok === false)) {
      setHotkeyBadge(key, 'conflict', '⚠ 外部软件占用', '该组合键已被其他软件占用，请换一个组合键');
    } else {
      setHotkeyBadge(key, 'pending', '待保存', '修改后请点击右下角「保存并立即生效」');
    }
  }
}

function updateUnsavedHotkeyBadges(changedKey) {
  const counts = new Map();
  for (const k of HOTKEY_KEYS) {
    const acc = getHotkeyInputValue(k);
    if (acc) {
      const norm = acc.toLowerCase();
      counts.set(norm, (counts.get(norm) || 0) + 1);
    }
  }
  for (const k of HOTKEY_KEYS) {
    const acc = getHotkeyInputValue(k);
    const savedAcc = String(config?.hotkeys?.[k] || '').trim();
    if (!acc) {
      if (k === changedKey || savedAcc) {
        setHotkeyBadge(k, 'pending', '待保存', '已清空，保存后解除注册');
      } else {
        setHotkeyBadge(k, 'unset', '未设置', '未绑定快捷键');
      }
    } else if ((counts.get(acc.toLowerCase()) || 0) > 1) {
      setHotkeyBadge(k, 'conflict', '⚠ 与本软件重复', '与本软件其他热键重复，保存前请调整');
    } else if (k === changedKey || acc.toLowerCase() !== savedAcc.toLowerCase()) {
      setHotkeyBadge(k, 'pending', '待保存', '修改后请点击右下角「保存并立即生效」');
    }
  }
}

async function refreshHotkeyStatus() {
  if (typeof api.getHotkeyStatus !== 'function') {
    renderHotkeyStatus(null);
    return null;
  }
  try {
    const status = await api.getHotkeyStatus();
    renderHotkeyStatus(status);
    return status;
  } catch {
    renderHotkeyStatus(null);
    return null;
  }
}

function setupHotkeyRecorders() {
  for (const key of HOTKEY_KEYS) {
    const input = $(`hk-${key}`);
    if (!input) continue;

    input.addEventListener('focus', () => {
      input.classList.add('is-recording');
      input.placeholder = '请按下组合键（Esc 取消）…';
      api.suspendHotkeys?.(true);
    });

    input.addEventListener('blur', () => {
      input.classList.remove('is-recording');
      input.placeholder = '未设置（点击录制）';
      const anyFocused = HOTKEY_KEYS.some((k) => document.activeElement === $(`hk-${k}`));
      if (!anyFocused) {
        api.suspendHotkeys?.(false);
      }
    });

    input.addEventListener('keydown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const parsed = keyEventToElectronAccelerator(e);
      if (parsed.modifierOnly) return;
      if (parsed.cancel) {
        input.blur();
        return;
      }
      if (parsed.invalid) {
        setToast(parsed.invalid);
        return;
      }
      if (parsed.accelerator) {
        setHotkeyInputValue(key, parsed.accelerator);
        updateUnsavedHotkeyBadges(key);
        markDirty(true);
        const displayAcc = formatAcceleratorForDisplay(parsed.accelerator);
        const duplicate = HOTKEY_KEYS.some(
          (other) => other !== key && getHotkeyInputValue(other).toLowerCase() === parsed.accelerator.toLowerCase()
        );
        setToast(duplicate
          ? `⚠ 快捷键 ${displayAcc} 与本软件其他热键重复，保存前请调整`
          : `已录制 ${displayAcc}（点击右下角保存后生效）`);
        input.blur();
      }
    });
  }

  document.querySelectorAll('[data-clear-hotkey]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.clearHotkey;
      const input = $(`hk-${key}`);
      if (!input) return;
      setHotkeyInputValue(key, '');
      updateUnsavedHotkeyBadges(key);
      markDirty(true);
      setToast('已清空该快捷键（保存后解除注册）');
    });
  });
}

// ===== Presence Mode & Quiet Mode =====
function inferQuietPresetKey(remMs) {
  if (remMs <= 15 * 60_000 + 30_000) return '900000';
  if (remMs <= 30 * 60_000 + 30_000) return '1800000';
  return '3600000';
}

function renderQuietState(state) {
  lastQuietState = state || null;
  const statusEl = $('quiet-status-text');
  if (!statusEl) return;

  const until = Number(state?.until) || 0;
  const hasUntil = until > Date.now();
  const remMs = Number.isFinite(Number(state?.remainingMs))
    ? Math.max(0, Number(state.remainingMs))
    : (hasUntil ? Math.max(0, until - Date.now()) : 0);
  const isActive = Boolean(state?.active ?? state?.enabled ?? (remMs > 0));
  const isIndefinite = Boolean(state?.indefinite);
  const isAutoOnly = Boolean(state?.autoActive && !state?.manualActive);
  const pendingCount = Math.max(0, Number(state?.deferredCount ?? state?.pendingCount) || 0);
  const presenceMode = isActive
    ? 'quiet'
    : (state?.presenceMode || config?.quiet?.presenceMode || 'active');

  if (!isActive) {
    activeQuietPresetKey = '0';
    lastQuietUntil = 0;
  } else if (isIndefinite) {
    activeQuietPresetKey = 'indefinite';
    lastQuietUntil = 0;
  } else if (!isAutoOnly) {
    const untilChanged = until > 0 && Math.abs(until - lastQuietUntil) > 5000;
    if (untilChanged || !['900000', '1800000', '3600000'].includes(activeQuietPresetKey)) {
      activeQuietPresetKey = inferQuietPresetKey(remMs);
    }
    if (until > 0) lastQuietUntil = until;
  }

  statusEl.classList.toggle('is-active', isActive || presenceMode === 'focus');
  if (isActive) {
    let text = lang === 'ja' ? '🌙 通知オフ中' : '🌙 免打扰进行中';
    if (isAutoOnly) {
      const reason = state?.autoReason ? ` · ${state.autoReason}` : '';
      text = lang === 'ja'
        ? `🌙 自動通知オフ中（フルスクリーン/アプリ検知${reason}）`
        : `🌙 自动免打扰中（检测到全屏/专注应用${reason}）`;
    } else if (isIndefinite) {
      text += lang === 'ja' ? '（手動解除までずっと）' : '（一直免打扰，直到手动关闭）';
    } else if (remMs > 0) {
      const mins = Math.max(1, Math.ceil(remMs / 60_000));
      const endDate = new Date(until > Date.now() ? until : Date.now() + remMs);
      const hhmm = `${String(endDate.getHours()).padStart(2, '0')}:${String(endDate.getMinutes()).padStart(2, '0')}`;
      text += lang === 'ja' ? `（残り約 ${mins} 分、${hhmm} まで）` : `（剩余约 ${mins} 分钟，至 ${hhmm}）`;
    }
    if (pendingCount > 0) {
      text += lang === 'ja' ? ` · 保留 ${pendingCount} 件` : ` · 已暂存 ${pendingCount} 条消息`;
    }
    statusEl.textContent = text;
    if (isIndefinite || isAutoOnly) {
      stopQuietTickTimer();
    } else if (!quietTickTimer) {
      quietTickTimer = setInterval(() => {
        if (!lastQuietState) return;
        const u = Number(lastQuietState.until) || 0;
        if (u > 0 && u <= Date.now()) {
          stopQuietTickTimer();
          refreshQuietState().catch(() => {});
        } else {
          renderQuietState({
            ...lastQuietState,
            remainingMs: u > 0 ? Math.max(0, u - Date.now()) : 0
          });
        }
      }, 15_000);
    }
  } else if (presenceMode === 'focus') {
    stopQuietTickTimer();
    statusEl.textContent = lang === 'ja'
      ? '🎧 集中サポート中：ことねは端っこで静かに見守っています♪'
      : '🎧 专注伴读中：ことね正安静地在屏幕边陪着你，不会主动打断思路哦♪';
  } else {
    stopQuietTickTimer();
    statusEl.textContent = pendingCount > 0
      ? (lang === 'ja' ? `✨ アクティブ中 · 未読メモ ${pendingCount} 件` : `✨ 活跃陪伴中 · 有 ${pendingCount} 条暂存消息`)
      : (lang === 'ja' ? '✨ アクティブ中：ことねがいつものペースでお話ししますよぉ♪' : '✨ 当前为活跃陪伴模式，ことね会按设定正常陪着你哦♪');
  }

  document.querySelectorAll('.presence-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.presence === presenceMode);
  });
  document.querySelectorAll('.quiet-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.quiet === activeQuietPresetKey);
  });
}

async function refreshQuietState() {
  if (typeof api.getQuietState !== 'function') return null;
  try {
    const st = await api.getQuietState();
    renderQuietState(st);
    return st;
  } catch {
    return null;
  }
}

function setupQuietControls() {
  document.querySelectorAll('.presence-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.presence;
      try {
        let nextState = null;
        if (typeof api.setPresenceMode === 'function') {
          nextState = await api.setPresenceMode(mode);
        } else if (mode === 'quiet') {
          nextState = await api.setQuietMode?.('indefinite');
        } else {
          nextState = await api.setQuietMode?.(0);
        }
        if (nextState && typeof nextState === 'object') {
          renderQuietState(nextState);
        } else {
          await refreshQuietState();
        }
        const msgMap = {
          active: '✓ 已切换为「活跃陪伴」模式',
          focus: '✓ 已切换为「专注伴读」模式',
          quiet: '✓ 已开启「彻底免打扰」模式'
        };
        setToast(msgMap[mode] || '✓ 模式已更新');
      } catch (err) {
        setToast(`× 模式切换失败：${err?.message || err}`);
      }
    });
  });

  document.querySelectorAll('.quiet-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (typeof api.setQuietMode !== 'function') {
        setToast('× 当前宿主版本不支持免打扰接口');
        return;
      }
      const raw = btn.dataset.quiet;
      const arg = raw === 'indefinite' ? 'indefinite' : Number(raw);
      activeQuietPresetKey = raw;
      try {
        const nextState = await api.setQuietMode(arg);
        if (nextState && typeof nextState === 'object') {
          renderQuietState(nextState);
        } else {
          await refreshQuietState();
        }
        setToast(raw === '0' ? '✓ 已关闭免打扰模式' : '✓ 免打扰模式已更新');
      } catch (err) {
        setToast(`× 设置免打扰失败：${err?.message || err}`);
      }
    });
  });
}

// ===== Animation Weights Preview & Validation =====
function updateAnimWeightPreview() {
  const idle = Math.max(0, Number($('aw-idle')?.value) || 0);
  const turn = Math.max(0, Number($('aw-turn')?.value) || 0);
  const move = Math.max(0, Number($('aw-move')?.value) || 0);
  const sum = idle + turn + move;
  const el = $('aw-other-preview');
  if (!el) return;
  if (sum > 100) {
    el.className = 'hint status-err';
    el.textContent = L().weightOverflow(sum);
  } else {
    el.className = 'hint';
    const rem = Math.max(0, 100 - sum);
    el.textContent = lang === 'ja'
      ? `残りのかわいい日常アクション比率：${rem}%`
      : `剩余日常可爱动作权重：${rem}%`;
  }
}

['aw-idle', 'aw-turn', 'aw-move'].forEach((id) => {
  $(id)?.addEventListener('input', updateAnimWeightPreview);
});

// ===== Volume Sliders =====
function syncVolumeLabels() {
  const v = Math.round((Number($('v-volume')?.value) || 0) * 100);
  const s = Math.round((Number($('v-sfx-volume')?.value) || 0) * 100);
  if ($('v-volume-val')) $('v-volume-val').textContent = `${v}%`;
  if ($('v-sfx-volume-val')) $('v-sfx-volume-val').textContent = `${s}%`;
}

$('v-volume')?.addEventListener('input', syncVolumeLabels);
$('v-sfx-volume')?.addEventListener('input', syncVolumeLabels);

// ===== Voice Provider UI =====
function updateVoiceProviderVisibility() {
  const provider = $('v-provider').value;
  const irodoriGroup = $('irodori-settings-group');
  const edgeGroup = $('edge-settings-group');
  if (irodoriGroup) irodoriGroup.hidden = provider !== 'irodori';
  if (edgeGroup) edgeGroup.hidden = provider === 'sapi';
}

$('v-provider')?.addEventListener('change', updateVoiceProviderVisibility);

function populateEdgeVoiceSelects() {
  const list = Array.isArray(voices) && voices.length > 0
    ? voices
    : [...FALLBACK_JA_VOICES, ...FALLBACK_ZH_VOICES];
  const jaList = list.filter((v) => String(v.id || '').startsWith('ja-') || v.lang === 'ja');
  const zhList = list.filter((v) => String(v.id || '').startsWith('zh-') || v.lang === 'zh');

  const jaSel = $('v-name');
  jaSel.innerHTML = '';
  for (const v of (jaList.length ? jaList : FALLBACK_JA_VOICES)) {
    const opt = document.createElement('option');
    opt.value = v.id;
    opt.textContent = v.label || v.id;
    jaSel.appendChild(opt);
  }

  const zhSel = $('v-zh-name');
  zhSel.innerHTML = '';
  for (const v of (zhList.length ? zhList : FALLBACK_ZH_VOICES)) {
    const opt = document.createElement('option');
    opt.value = v.id;
    opt.textContent = v.label || v.id;
    zhSel.appendChild(opt);
  }
}

function populateIrodoriDatalist(models) {
  const dl = $('irodori-model-list');
  if (!dl || !Array.isArray(models) || models.length === 0) return;
  dl.innerHTML = '';
  for (const item of models) {
    const id = typeof item === 'string' ? item : item?.id;
    const name = typeof item === 'string' ? item : (item?.name || item?.id);
    if (!id) continue;
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = name && name !== id ? `${name} (${id})` : id;
    dl.appendChild(opt);
  }
}

function renderIrodoriManagerStatus(status) {
  const pill = $('irodori-status-pill');
  const startBtn = $('start-irodori-btn');
  if (!pill) return;
  if (!status || !status.state) {
    pill.className = 'status-pill';
    pill.textContent = '未检测';
    return;
  }
  const map = {
    idle: { cls: '', text: '未启动' },
    starting: { cls: 'is-starting', text: '启动中…' },
    running: { cls: 'is-running', text: `运行中 (PID ${status.pid ?? '-'})` },
    'external-running': { cls: 'is-running', text: '外部服务在线' },
    stopped: { cls: '', text: '已停止' },
    error: { cls: 'is-error', text: '启动失败' }
  };
  const view = map[status.state] || { cls: '', text: status.state };
  pill.className = `status-pill${view.cls ? ` ${view.cls}` : ''}`;
  pill.textContent = view.text;
  if (Array.isArray(status.models) && status.models.length > 0) {
    populateIrodoriDatalist(status.models);
  }
  if (startBtn && status.state !== 'starting') {
    startBtn.disabled = false;
  }
}

async function refreshIrodoriStatus() {
  if (typeof api.getIrodoriStatus !== 'function') return null;
  try {
    const st = await api.getIrodoriStatus();
    renderIrodoriManagerStatus(st);
    return st;
  } catch {
    return null;
  }
}

function startIrodoriStatusPolling() {
  stopIrodoriStatusPolling();
  irodoriPollTimer = setInterval(async () => {
    const st = await refreshIrodoriStatus();
    if (!st || ['running', 'external-running', 'error', 'stopped'].includes(st.state)) {
      stopIrodoriStatusPolling();
    }
  }, 1500);
}

// ===== Scale Helper =====
function resolveScaleOption(scaleVal) {
  const target = Number(scaleVal) || 1;
  const presets = [0.72, 1, 1.28, 1.55];
  let best = 1;
  let bestDist = Infinity;
  for (const p of presets) {
    const d = Math.abs(target - p);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return String(best);
}

// ===== Hydrate Form =====
function hydrateForm() {
  isHydrating = true;
  try {
    lang = config.language === 'ja' ? 'ja' : 'zh';
    applySettingsLocale();

    // Overview tab
    $('set-language').value = lang;
    const petSize = config.pets?.[0]?.size;
    const effectiveScale = Number.isFinite(Number(petSize)) ? Number(petSize) / 220 : (Number(config.scale) || 1);
    $('set-scale').value = resolveScaleOption(effectiveScale);
    $('set-font-family').value = config.font?.family || 'clean';
    $('set-font-size').value = config.font?.size ?? 14;
    $('set-font-follow').checked = config.font?.followPet !== false;
    $('set-bubbles').checked = config.showBubbles !== false;
    $('set-sfx').checked = config.enableSfx !== false;
    $('set-wander').checked = config.enableWander !== false;
    $('set-top').checked = config.alwaysOnTop !== false;
    $('set-autostart').checked = Boolean(config.autoStart);
    $('set-clickthrough').checked = Boolean(config.clickThrough);
    $('set-notify').checked = config.notificationsEnabled !== false;
    $('set-notify-focused').checked = Boolean(config.notifyWhenFocused);
    $('set-confine').checked = Boolean(config.confineToScreen);

    // Quiet auto-sensing
    $('quiet-auto-fullscreen').checked = config.quiet?.autoFullscreen !== false;
    const bl = Array.isArray(config.quiet?.blacklistApps)
      ? config.quiet.blacklistApps.join(', ')
      : DEFAULT_BLACKLIST_STR;
    $('quiet-blacklist').value = bl;

    // Delta updater preference
    if ($('set-update-autocheck')) {
      $('set-update-autocheck').checked = config.updates?.autoCheck !== false;
    }

    // Hotkeys
    const hkCfg = config.hotkeys || {};
    for (const key of HOTKEY_KEYS) {
      const val = Object.prototype.hasOwnProperty.call(hkCfg, key) ? hkCfg[key] : FALLBACK_HOTKEYS[key];
      setHotkeyInputValue(key, val);
    }

    // Folded physics & animation weights
    const p = config.physics || {};
    $('phy-spring').checked = p.dragSpring !== false;
    $('phy-flight-tilt').checked = p.flightTilt !== false;
    $('phy-impact').checked = p.impactAnimEnabled !== false;
    $('phy-slingshot').checked = p.slingshotEnabled !== false;
    $('phy-ceiling').checked = p.ceilingBounce !== false;
    $('phy-stiffness').value = p.springStiffness ?? 200;
    $('phy-damping').value = p.springDamping ?? 30;
    $('phy-gravity').value = p.gravity ?? 1400;
    $('phy-throw-power').value = p.throwPower ?? 1.0;
    $('phy-throw-threshold').value = p.throwThreshold ?? 500;
    $('phy-friction').value = p.groundFriction ?? 2.5;
    $('phy-restitution').value = p.bounceRestitution ?? 0.42;

    const aw = config.animationWeights || DEFAULT_WEIGHTS;
    $('aw-idle').value = aw.idle ?? 72;
    $('aw-turn').value = aw.turn ?? 0;
    $('aw-move').value = aw.move ?? 12;
    updateAnimWeightPreview();

    // AI & Persona tab
    const ai = config.ai || {};
    $('ai-enabled').checked = Boolean(ai.enabled);
    $('ai-base-url').value = ai.baseUrl || '';
    $('ai-api-key').value = ai.apiKey || '';
    $('ai-chat-model').value = ai.chatModel || '';
    $('ai-whisper-model').value = ai.whisperModel || '';
    $('ai-rounds').value = ai.chatMemoryRounds ?? 10;
    $('ai-chat-img').checked = ai.chatImageEnabled !== false;
    $('ai-chat-anim').checked = ai.chatAnimationEnabled !== false;
    $('ai-whisper-img').checked = ai.whisperImageEnabled !== false;
    $('ai-birthday').value = ai.userBirthday || '';
    $('ai-persona').value = ai.persona || '';
    $('ai-sleep-talk').checked = Boolean(ai.sleepTalkEnabled);
    $('ev-whisper').value = config.eventsRefreshSec?.whisper ?? 300;
    $('ev-sleeptalk').value = config.eventsRefreshSec?.sleepTalk ?? 900;

    // Voice & SFX tab
    populateEdgeVoiceSelects();
    const v = config.voice || {};
    $('v-enabled').checked = v.enabled !== false;
    $('v-provider').value = v.provider || 'irodori';
    $('v-bilingual').checked = v.bilingualVoice !== false;
    $('v-quote-voice').checked = v.quoteVoiceEnabled !== false;
    $('v-precache').checked = v.precacheEnabled !== false;
    $('v-whisper').checked = Boolean(v.voiceWhisperEnabled);
    $('v-offline-mode').value = v.offlineFallbackMode || (v.irodoriFallbackToEdge ? 'edge' : 'bundled-only');
    $('v-allow-sapi').checked = Boolean(v.allowSapiFallback);
    $('v-volume').value = v.volume ?? 0.85;
    $('v-sfx-volume').value = v.sfxVolume ?? config.sfxVolume ?? 0.7;
    syncVolumeLabels();

    $('v-name').value = v.jaVoiceName || (String(v.voiceName || '').startsWith('ja-') ? v.voiceName : 'ja-JP-NanamiNeural');
    $('v-zh-name').value = v.zhVoiceName || (String(v.voiceName || '').startsWith('zh-') ? v.voiceName : 'zh-CN-XiaoyiNeural');
    $('v-rate').value = v.rate || '+0%';

    $('v-irodori-url').value = v.irodoriUrl || 'http://127.0.0.1:5000';
    $('v-irodori-model').value = v.irodoriModel || 'fktn';
    $('v-irodori-style').value = v.irodoriStyle || 'Neutral';
    $('v-irodori-autostart').checked = v.autoStartIrodori !== false;
    $('v-irodori-steps').value = v.irodoriSteps ?? 16;
    $('v-irodori-length').value = v.irodoriLength ?? 1.0;
    $('v-irodori-cfg').value = v.irodoriCfgScale ?? 5.0;
    $('v-irodori-python').value = v.irodoriPythonPath || '';
    $('v-irodori-script').value = v.irodoriServerScript || '';
    updateVoiceProviderVisibility();

    markDirty(false);
  } finally {
    isHydrating = false;
  }
}

function syncExternalConfigSwitches(nextCfg) {
  if (!nextCfg || typeof nextCfg !== 'object') return;
  const prevHydrating = isHydrating;
  isHydrating = true;
  try {
    if ($('set-top')) $('set-top').checked = nextCfg.alwaysOnTop !== false;
    if ($('set-autostart')) $('set-autostart').checked = Boolean(nextCfg.autoStart);
    if ($('set-clickthrough')) $('set-clickthrough').checked = Boolean(nextCfg.clickThrough);
    if ($('set-language') && nextCfg.language) {
      lang = nextCfg.language === 'ja' ? 'ja' : 'zh';
      $('set-language').value = lang;
      applySettingsLocale();
    }
    if ($('set-scale')) {
      const petSize = nextCfg.pets?.[0]?.size;
      const effectiveScale = Number.isFinite(Number(petSize)) ? Number(petSize) / 220 : (Number(nextCfg.scale) || 1);
      $('set-scale').value = resolveScaleOption(effectiveScale);
    }
  } finally {
    isHydrating = prevHydrating;
  }
}

function collectVoiceConfigFromForm() {
  const provider = $('v-provider').value || 'irodori';
  const offlineMode = $('v-offline-mode').value || 'bundled-only';
  const jaVoiceName = $('v-name').value || 'ja-JP-NanamiNeural';
  const zhVoiceName = $('v-zh-name').value || 'zh-CN-XiaoyiNeural';
  return {
    enabled: $('v-enabled').checked,
    provider,
    bilingualVoice: $('v-bilingual').checked,
    quoteVoiceEnabled: $('v-quote-voice').checked,
    precacheEnabled: $('v-precache').checked,
    voiceWhisperEnabled: $('v-whisper').checked,
    offlineFallbackMode: offlineMode,
    irodoriFallbackToEdge: offlineMode === 'edge',
    allowSapiFallback: $('v-allow-sapi').checked,
    volume: Math.max(0, Math.min(1, Number($('v-volume').value) || 0.85)),
    sfxVolume: Math.max(0, Math.min(1, Number($('v-sfx-volume').value) || 0.7)),
    voiceName: lang === 'ja' ? jaVoiceName : zhVoiceName,
    jaVoiceName,
    zhVoiceName,
    rate: $('v-rate').value.trim() || '+0%',
    irodoriUrl: $('v-irodori-url').value.trim() || 'http://127.0.0.1:5000',
    irodoriModel: $('v-irodori-model').value.trim() || 'fktn',
    irodoriStyle: $('v-irodori-style').value || 'Neutral',
    autoStartIrodori: $('v-irodori-autostart').checked,
    irodoriSteps: Math.max(8, Math.min(64, Number($('v-irodori-steps').value) || 16)),
    irodoriLength: Math.max(0.5, Math.min(2.0, Number($('v-irodori-length').value) || 1.0)),
    irodoriCfgScale: Math.max(1.0, Math.min(10.0, Number($('v-irodori-cfg').value) || 5.0)),
    irodoriPythonPath: $('v-irodori-python').value.trim(),
    irodoriServerScript: $('v-irodori-script').value.trim()
  };
}

function collectPatch() {
  const awIdle = Math.max(0, Number($('aw-idle').value) || 0);
  const awTurn = Math.max(0, Number($('aw-turn').value) || 0);
  const awMove = Math.max(0, Number($('aw-move').value) || 0);
  const awSum = awIdle + awTurn + awMove;
  if (awSum > 100) {
    throw new Error(L().weightOverflow(awSum));
  }

  const birthdayRaw = $('ai-birthday').value.trim();
  if (birthdayRaw && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthdayRaw)) {
    throw new Error(L().birthdayBad);
  }

  const hotkeys = {};
  for (const key of HOTKEY_KEYS) {
    hotkeys[key] = getHotkeyInputValue(key);
  }

  const blacklistApps = $('quiet-blacklist').value
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const scaleVal = Math.max(0.5, Math.min(2.0, Number($('set-scale').value) || 1));
  const petSize = Math.round(220 * scaleVal);
  const vCfg = collectVoiceConfigFromForm();
  const basePet = config?.pets?.[0] || { id: 'main', name: 'ことね', skin: 'casual' };

  return {
    language: $('set-language').value,
    skin: 'casual',
    scale: scaleVal,
    pets: [{
      ...basePet,
      id: 'main',
      skin: 'casual',
      size: petSize
    }],
    font: {
      family: $('set-font-family').value || 'clean',
      size: Math.max(11, Math.min(24, Number($('set-font-size').value) || 14)),
      followPet: $('set-font-follow').checked
    },
    showBubbles: $('set-bubbles').checked,
    enableSfx: $('set-sfx').checked,
    sfxVolume: vCfg.sfxVolume,
    enableWander: $('set-wander').checked,
    alwaysOnTop: $('set-top').checked,
    autoStart: $('set-autostart').checked,
    clickThrough: $('set-clickthrough').checked,
    notificationsEnabled: $('set-notify').checked,
    notifyWhenFocused: $('set-notify-focused').checked,
    confineToScreen: $('set-confine').checked,
    hotkeys,
    quiet: {
      ...(config?.quiet || {}),
      autoFullscreen: $('quiet-auto-fullscreen').checked,
      blacklistApps
    },
    physics: {
      dragSpring: $('phy-spring').checked,
      flightTilt: $('phy-flight-tilt').checked,
      impactAnimEnabled: $('phy-impact').checked,
      slingshotEnabled: $('phy-slingshot').checked,
      ceilingBounce: $('phy-ceiling').checked,
      springStiffness: Number($('phy-stiffness').value) || 200,
      springDamping: Number($('phy-damping').value) || 30,
      gravity: Number($('phy-gravity').value) || 1400,
      throwPower: Number($('phy-throw-power').value) ?? 1.0,
      throwThreshold: Number($('phy-throw-threshold').value) || 500,
      groundFriction: Number($('phy-friction').value) || 2.5,
      bounceRestitution: Math.max(0, Math.min(0.9, Number($('phy-restitution').value) || 0))
    },
    animationWeights: {
      idle: awIdle,
      turn: awTurn,
      move: awMove
    },
    ai: {
      enabled: $('ai-enabled').checked,
      baseUrl: $('ai-base-url').value.trim(),
      apiKey: $('ai-api-key').value.trim(),
      chatModel: $('ai-chat-model').value.trim(),
      whisperModel: $('ai-whisper-model').value.trim(),
      chatMemoryRounds: Math.max(0, Math.min(30, Number($('ai-rounds').value) || 0)),
      chatImageEnabled: $('ai-chat-img').checked,
      chatAnimationEnabled: $('ai-chat-anim').checked,
      whisperImageEnabled: $('ai-whisper-img').checked,
      userBirthday: birthdayRaw,
      persona: $('ai-persona').value,
      sleepTalkEnabled: $('ai-sleep-talk').checked
    },
    eventsRefreshSec: {
      whisper: Math.max(30, Number($('ev-whisper').value) || 300),
      sleepTalk: Math.max(60, Number($('ev-sleeptalk').value) || 900)
    },
    updates: {
      ...(config?.updates || {}),
      autoCheck: $('set-update-autocheck') ? $('set-update-autocheck').checked : true
    },
    voice: vCfg
  };
}

// ===== Footer Buttons =====
$('save-btn').addEventListener('click', async () => {
  try {
    const patch = collectPatch();
    config = await api.saveSettings(patch);
    hydrateForm();
    await refreshHotkeyStatus();
    await refreshQuietState();
    setToast(L().saved);
  } catch (err) {
    setToast(`× ${err?.message || err}`);
  }
});

$('close-btn').addEventListener('click', () => {
  if (isDirty) {
    const ok = window.confirm(L().unsavedLeave);
    if (!ok) return;
    markDirty(false);
  }
  window.close();
});

$('reset-persona-btn')?.addEventListener('click', () => {
  const textarea = $('ai-persona');
  if (!textarea) return;
  textarea.value = DEFAULT_KOTONE_PERSONA;
  markDirty(true);
  setToast(L().resetPersonaDone);
});

$('reset-btn').addEventListener('click', async () => {
  const confirmed = window.confirm(L().resetConfirm);
  if (!confirmed) return;
  config = await api.resetSettings();
  hydrateForm();
  await refreshHotkeyStatus();
  await refreshQuietState();
  setToast(L().resetDone);
});

// ===== Interactive Tests =====
$('test-ai-btn').addEventListener('click', async () => {
  const btn = $('test-ai-btn');
  const out = $('test-ai-result');
  btn.disabled = true;
  out.className = 'hint';
  out.textContent = '连接测试中…';
  try {
    const res = await api.testAiConnection({
      baseUrl: $('ai-base-url').value.trim(),
      apiKey: $('ai-api-key').value.trim(),
      chatModel: $('ai-chat-model').value.trim()
    });
    if (res?.ok) {
      out.className = 'hint status-ok';
      out.textContent = `✓ 成功：${res.reply || '已连通'}`;
    } else {
      out.className = 'hint status-err';
      out.textContent = `× ${res?.error || '连接失败'}`;
    }
  } catch (err) {
    out.className = 'hint status-err';
    out.textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

$('start-irodori-btn').addEventListener('click', async () => {
  const btn = $('start-irodori-btn');
  const out = $('irodori-health-result');
  const vCfg = collectVoiceConfigFromForm();
  btn.disabled = true;
  out.className = 'hint';
  out.textContent = '正在启动服务…';
  renderIrodoriManagerStatus({ state: 'starting', pid: null, models: [] });
  startIrodoriStatusPolling();
  try {
    if (typeof api.startIrodoriServer !== 'function') {
      throw new Error('当前宿主版本未暴露 startIrodoriServer 接口');
    }
    const status = await api.startIrodoriServer({
      irodoriUrl: vCfg.irodoriUrl,
      irodoriPythonPath: vCfg.irodoriPythonPath,
      irodoriServerScript: vCfg.irodoriServerScript
    });
    renderIrodoriManagerStatus(status);
    if (status?.state === 'running' || status?.state === 'external-running') {
      out.className = 'hint status-ok';
      out.textContent = status.state === 'running'
        ? `✓ 服务已就绪 (PID ${status.pid ?? '-'})`
        : '✓ 外部服务已在线';
    } else {
      out.className = 'hint status-err';
      out.textContent = `× ${status?.lastError || '启动未就绪'}`;
    }
  } catch (err) {
    stopIrodoriStatusPolling();
    out.className = 'hint status-err';
    out.textContent = `× 启动失败：${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

$('check-irodori-btn').addEventListener('click', async () => {
  const btn = $('check-irodori-btn');
  const out = $('irodori-health-result');
  const url = $('v-irodori-url').value.trim() || 'http://127.0.0.1:5000';
  btn.disabled = true;
  out.className = 'hint';
  out.textContent = '检测连接中…';
  try {
    if (typeof api.checkIrodoriHealth !== 'function') {
      throw new Error('当前宿主版本未暴露 checkIrodoriHealth 接口');
    }
    const res = await api.checkIrodoriHealth(url);
    if (res?.managerStatus) {
      renderIrodoriManagerStatus(res.managerStatus);
    }
    if (res?.ok) {
      let details = Array.isArray(res.modelDetails) ? res.modelDetails : [];
      if (details.length === 0 && typeof api.listIrodoriModels === 'function') {
        try {
          const listed = await api.listIrodoriModels(url);
          if (Array.isArray(listed)) details = listed;
        } catch {
          // Ignore secondary fetch failure
        }
      }
      if (details.length > 0) {
        populateIrodoriDatalist(details);
      } else if (Array.isArray(res.models) && res.models.length > 0) {
        populateIrodoriDatalist(res.models);
      }
      const modelListStr = details.length > 0
        ? details.map((m) => (m.name && m.name !== m.id ? `${m.id}(${m.name})` : m.id)).join(', ')
        : ((res.models || []).join(', ') || '无');
      const devLabel = res.initializing ? 'initializing (加载中)' : (res.device || 'ready');
      out.className = 'hint status-ok';
      out.textContent = `✓ 在线 [${devLabel}] · 已加载模型：${modelListStr}`;
    } else {
      out.className = 'hint status-err';
      out.textContent = `× 未连接：${res?.error || '服务不可达'}`;
    }
  } catch (err) {
    out.className = 'hint status-err';
    out.textContent = `× 检测失败：${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

$('test-voice-btn').addEventListener('click', async () => {
  const btn = $('test-voice-btn');
  const out = $('test-voice-result');
  btn.disabled = true;
  const vCfg = collectVoiceConfigFromForm();
  const providerLabel = vCfg.provider === 'irodori'
    ? `Irodori-TTS (${vCfg.irodoriModel}/${vCfg.irodoriStyle})`
    : (vCfg.provider === 'sapi' ? 'Windows SAPI' : 'Edge-TTS');
  out.className = 'hint';
  out.textContent = `${providerLabel} 合成中…`;
  try {
    // Use canonical `welcome[0]` Japanese sample for Irodori so clean machines hit bundled `voice-pack` 100%!
    const useJapaneseSample = vCfg.provider === 'irodori' || lang === 'ja';
    const sampleText = useJapaneseSample ? VOICE_SAMPLE_WELCOME_JA : VOICE_SAMPLE_WELCOME_ZH;
    const startedAt = performance.now();
    const res = await api.speakText({
      text: sampleText,
      jaText: VOICE_SAMPLE_WELCOME_JA,
      ...vCfg,
      style: vCfg.provider === 'irodori'
        ? (vCfg.irodoriStyle && vCfg.irodoriStyle !== 'Neutral' ? vCfg.irodoriStyle : VOICE_SAMPLE_WELCOME_STYLE)
        : undefined,
      bypassBundled: vCfg.provider !== 'irodori'
    });
    const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(2);
    const src = res?.audioDataUrl || res?.dataUrl;
    if (src) {
      stopSettingsAudio();
      api.claimAudioChannel?.('settings');
      const audio = new Audio(src);
      audio.volume = vCfg.volume;
      activeSettingsAudio = audio;
      audio.addEventListener('ended', () => { if (activeSettingsAudio === audio) activeSettingsAudio = null; }, { once: true });
      audio.addEventListener('error', () => { if (activeSettingsAudio === audio) activeSettingsAudio = null; }, { once: true });
      await audio.play();
      const usedProvider = res?.bundled ? '离线ことね原声包' : (res?.provider || vCfg.provider);
      out.className = 'hint status-ok';
      out.textContent = res.cached
        ? `✓ 命中缓存播放 (${usedProvider} · ${elapsedSec}s)`
        : `✓ 合成并播放成功 (${usedProvider} · ${elapsedSec}s)`;
    } else {
      out.className = 'hint status-err';
      out.textContent = '× 未返回有效音频数据';
    }
  } catch (err) {
    out.className = 'hint status-err';
    out.textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

// ===== Built-in SHA-256 Delta Updater UI =====
function formatBytesShort(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function renderUpdateState(st) {
  if (!st || typeof st !== 'object') return;
  const verEl = $('update-current-ver');
  const modeEl = $('update-install-mode');
  const pill = $('update-status-pill');
  const summary = $('update-summary');
  const progWrap = $('update-progress-wrap');
  const progFill = $('update-progress-fill');
  const progText = $('update-progress-text');
  const notesBox = $('update-notes-box');
  const checkBtn = $('check-update-btn');
  const dlBtn = $('download-update-btn');
  const cancelBtn = $('cancel-update-btn');
  const applyBtn = $('apply-update-btn');
  if (!pill || !summary) return;

  if (verEl) verEl.textContent = `v${st.currentVersion || '0.0.0'}`;
  if (modeEl) {
    modeEl.textContent = st.canSelfUpdate
      ? (lang === 'ja' ? 'ポータブル版 · 差分更新対応' : '免安装便携版 · 支持增量热更新')
      : (lang === 'ja' ? 'ソース開発モード' : '源码开发模式（仅检查版本）');
  }

  let pillCls = '';
  let pillText = lang === 'ja' ? '未確認' : '未检查';
  let summaryCls = 'hint';
  let summaryText = lang === 'ja'
    ? '変更されたファイルのみをダウンロード（通常 1〜3 MB）、SHA-256 検証付きで設定や会話履歴をすべて保持します。'
    : '仅下载变动文件（通常仅 1~3 MB），自动校验 SHA-256，保留全部设置、人设与聊天记录。';

  if (st.status === 'checking') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? '確認中…' : '正在检查…';
    summaryText = lang === 'ja' ? 'GitHub Releases から最新の更新マニフェストを取得中…' : '正在从 GitHub Releases 获取最新更新清单…';
  } else if (st.status === 'up-to-date') {
    pillCls = 'is-ok';
    pillText = lang === 'ja' ? '最新バージョン' : '已是最新';
    summaryCls = 'hint status-ok';
    summaryText = lang === 'ja'
      ? `✓ 現在の v${st.currentVersion} は最新です！`
      : `✓ 当前 v${st.currentVersion} 已是最新版本！`;
  } else if (st.status === 'available') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? `新バージョン v${st.latestVersion}` : `发现 v${st.latestVersion}`;
    if (st.requiresFullPackage) {
      summaryText = lang === 'ja'
        ? `v${st.latestVersion} は基盤 Electron ランタイムを更新しています。「リリースページを開く」から最新の完全版 ZIP をダウンロードしてください。`
        : `发现 v${st.latestVersion}（底层 Electron 内核升级），请点击「打开发布页」下载完整便携压缩包覆盖更新。`;
    } else {
      const sizeStr = formatBytesShort(st.downloadBytes);
      const delHint = st.deletionCount > 0 ? (lang === 'ja' ? `・不要ファイル ${st.deletionCount} 件整理` : `，清理旧文件 ${st.deletionCount} 个`) : '';
      summaryText = lang === 'ja'
        ? `✨ 新バージョン v${st.latestVersion} が利用可能です！差分ファイル ${st.changedFileCount} 件（計 ${sizeStr}${delHint}）のみ更新します。`
        : `✨ 发现新版本 v${st.latestVersion}！仅需增量下载 ${st.changedFileCount} 个变动文件（共 ${sizeStr}${delHint}），自动保留你的设置与聊天记录。`;
    }
  } else if (st.status === 'downloading') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? 'ダウンロード中…' : '下载校验中…';
    summaryText = st.currentFile
      ? (lang === 'ja' ? `取得中：${st.currentFile}` : `正在下载并校验：${st.currentFile}`)
      : (lang === 'ja' ? '差分ファイルをダウンロード中…' : '正在下载增量文件…');
  } else if (st.status === 'ready') {
    pillCls = 'is-ok';
    pillText = lang === 'ja' ? `v${st.latestVersion} 準備完了` : `v${st.latestVersion} 已就绪`;
    summaryCls = 'hint status-ok';
    summaryText = lang === 'ja'
      ? `✓ すべての差分ファイルの SHA-256 検証が完了しました！「今すぐ再起動して更新」を押すと数秒で反映されます。`
      : `✓ 所有增量文件已通过 SHA-256 校验！点击「立即重启并升级」，ことね将在 3 秒内自动替换并重新启动。`;
  } else if (st.status === 'applying') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? '適用中…' : '正在重启升级…';
    summaryText = lang === 'ja' ? 'ことねを終了して差分を適用し、自動で再起動します…' : '正在安全关闭旧进程、替换变动文件并自动拉起新版ことね…';
  } else if (st.status === 'error') {
    pillCls = 'is-err';
    pillText = lang === 'ja' ? '更新エラー' : '检查/更新失败';
    summaryCls = 'hint status-err';
    summaryText = `× ${st.error || '未知错误'}`;
  } else if (st.lastApplyError) {
    summaryCls = 'hint status-err';
    summaryText = `上次重启应用更新失败并已自动回滚：${st.lastApplyError}`;
  }

  pill.className = `status-pill${pillCls ? ` ${pillCls}` : ''}`;
  pill.textContent = pillText;
  summary.className = summaryCls;
  summary.textContent = summaryText;

  if (progWrap && progFill && progText) {
    const showProg = st.status === 'downloading' || st.status === 'ready';
    progWrap.hidden = !showProg;
    const pct = Math.max(0, Math.min(100, Math.round((Number(st.progress) || 0) * 100)));
    progFill.style.width = `${pct}%`;
    progText.textContent = st.status === 'ready'
      ? `100% · ${formatBytesShort(st.downloadBytes)} (SHA-256 ✓)`
      : `${pct}% · ${formatBytesShort(st.downloadedBytes)} / ${formatBytesShort(st.downloadBytes)}`;
  }

  if (notesBox) {
    const hasNotes = Boolean(st.notes && (st.status === 'available' || st.status === 'downloading' || st.status === 'ready'));
    notesBox.hidden = !hasNotes;
    if (hasNotes) notesBox.textContent = st.notes;
  }

  if (checkBtn) {
    checkBtn.disabled = st.status === 'checking' || st.status === 'downloading' || st.status === 'applying';
  }
  if (dlBtn) {
    const canDeltaDl = st.status === 'available' && st.canSelfUpdate && !st.requiresFullPackage;
    dlBtn.hidden = !canDeltaDl;
    dlBtn.disabled = !canDeltaDl;
    const inner = dlBtn.querySelector('.gk-btn-inner');
    if (inner && canDeltaDl) {
      inner.textContent = lang === 'ja'
        ? `⬇ 差分をダウンロード (${formatBytesShort(st.downloadBytes)})`
        : `⬇ 一键下载增量更新 (${formatBytesShort(st.downloadBytes)})`;
    }
  }
  if (cancelBtn) {
    cancelBtn.hidden = st.status !== 'downloading';
  }
  if (applyBtn) {
    const canApply = st.status === 'ready' && st.canSelfUpdate;
    applyBtn.hidden = !canApply;
    applyBtn.disabled = !canApply;
  }
}

function setupUpdateControls() {
  $('check-update-btn')?.addEventListener('click', async () => {
    try {
      const st = await api.checkForUpdates?.();
      if (st) renderUpdateState(st);
    } catch (err) {
      renderUpdateState({ status: 'error', currentVersion: '', error: err?.message || String(err) });
    }
  });
  $('download-update-btn')?.addEventListener('click', async () => {
    try {
      const st = await api.downloadUpdate?.();
      if (st) renderUpdateState(st);
    } catch (err) {
      renderUpdateState({ status: 'error', currentVersion: '', error: err?.message || String(err) });
    }
  });
  $('cancel-update-btn')?.addEventListener('click', async () => {
    const st = await api.cancelUpdateDownload?.();
    if (st) renderUpdateState(st);
  });
  $('apply-update-btn')?.addEventListener('click', async () => {
    const res = await api.applyUpdate?.();
    if (res && !res.ok && res.error) {
      setToast(`× ${res.error}`);
    }
  });
  $('open-release-btn')?.addEventListener('click', () => {
    api.openUpdateReleasePage?.().catch?.(() => {});
  });
}

async function refreshUpdateState() {
  if (typeof api.getUpdateState !== 'function') return null;
  try {
    const st = await api.getUpdateState();
    if (st) renderUpdateState(st);
    return st;
  } catch {
    return null;
  }
}

function scrollToUpdateCardIfRequested(rawTab) {
  if (rawTab === 'update' || rawTab === 'updates') {
    setTimeout(() => {
      $('update-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  }
}

// ===== Bootstrap =====
async function init() {
  const initialTab = new URLSearchParams(location.search).get('tab');
  if (initialTab) {
    activateTab(initialTab);
    scrollToUpdateCardIfRequested(initialTab);
  }

  setupHotkeyRecorders();
  setupQuietControls();
  setupUpdateControls();

  const subscribeConfig = typeof api.onConfig === 'function'
    ? api.onConfig
    : (typeof api.onConfigUpdate === 'function' ? api.onConfigUpdate : null);
  subscribeConfig?.((nextCfg) => {
    if (!nextCfg || typeof nextCfg !== 'object') return;
    config = nextCfg;
    syncExternalConfigSwitches(nextCfg);
  });

  api.onQuietState?.((st) => renderQuietState(st));
  api.onUpdateState?.((st) => renderUpdateState(st));
  api.onPresenceMode?.((payload) => {
    const mode = typeof payload === 'string' ? payload : payload?.mode;
    if (!mode) return;
    if (lastQuietState) {
      renderQuietState({ ...lastQuietState, presenceMode: mode });
    } else {
      refreshQuietState().catch(() => {});
    }
  });

  const subscribeSettingsTab = typeof api.onSettingsTab === 'function'
    ? api.onSettingsTab
    : (typeof api.onSelectSettingsTab === 'function' ? api.onSelectSettingsTab : null);
  subscribeSettingsTab?.((payload) => {
    const tabName = typeof payload === 'string' ? payload : payload?.tab;
    if (tabName) {
      activateTab(tabName);
      scrollToUpdateCardIfRequested(tabName);
    }
  });

  api.onAudioStop?.((payload = {}) => {
    if (payload?.exceptChannelId !== 'settings') {
      stopSettingsAudio();
    }
  });

  const data = await api.getSettingsData();
  config = data.config;
  voices = data.voices || [];
  hydrateForm();
  refreshIrodoriStatus().catch(() => {});
  refreshHotkeyStatus().catch(() => {});
  refreshUpdateState().catch(() => {});
  refreshQuietState().catch(() => {});
}

init();
