/**
 * Clean 3-Tab Settings Renderer for Fujita Kotone Desktop Pet:
 *   - Tab 1 (`overview`): Presence mode & auto-quiet, appearance/window, delta updater, folded weights (97/2/1) & physics
 *   - Tab 2 (`ai`): Optional OpenAI-compatible AI connection, persona, birthday, whisper & offline sleep-talk
 *   - Tab 3 (`voice`): Live volume & mute controls, 68 offline voice-pack switches, optional local Irodori-TTS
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
  quiet: 'overview',
  update: 'overview',
  updates: 'overview',
  overview: 'overview',
  ai: 'ai',
  chat: 'ai',
  voice: 'voice',
  audio: 'voice',
  volume: 'voice'
});

const DEFAULT_WEIGHTS = Object.freeze({ idle: 97, move: 2, ambient: 1 });
const DEFAULT_BLACKLIST_STR = 'Zoom, Teams, TencentMeeting, wemeetapp, obs64, POWERPNT';

// Canonical `welcome[0]` Japanese sample synced directly from `KOTONE_QUOTE_PAIRS` so clean machines hit bundled offline `voice-pack` 100%!
const VOICE_SAMPLE_WELCOME_ENTRY = KOTONE_QUOTE_PAIRS.welcome[0];
const VOICE_SAMPLE_WELCOME_JA = VOICE_SAMPLE_WELCOME_ENTRY.ja;
const VOICE_SAMPLE_WELCOME_STYLE = VOICE_SAMPLE_WELCOME_ENTRY.style || 'Excited';

const UI_LOCALE = {
  zh: {
    title: 'ことね 设置',
    dirty: '有未保存修改',
    reset: '恢复默认',
    close: '关闭',
    save: '保存设置',
    tabs: { overview: '基础陪伴', ai: 'AI 聊天', voice: '声音与语音' },
    saved: '✓ 已保存并生效',
    resetPersona: '恢复默认人设',
    resetPersonaDone: '✓ 已恢复默认人设，点右下角保存即可生效',
    resetConfirm: '确定要恢复默认设置吗？（你的 API 密钥和本地语音路径会被保留）',
    resetDone: '✓ 已恢复默认设置',
    unsavedLeave: '还有未保存的修改，确定直接关闭吗？',
    weightOverflow: (sum) => `散步 + 小动作共 ${sum}%，不能超过 100%`,
    birthdayBad: '生日请按 月-日 填写（如 08-15），或留空',
    muteAll: '🔇 一键静音',
    unmuteAll: '🔊 恢复声音',
    aiSwitchQuotaToast: '⚠️ 提醒：开启 AI 聊天或任意 AI 开关后，对应请求均会消耗你填写的 API 额度',
    whisperSwitchQuotaToast: (sec) => `⚠️ 提醒：已勾选 AI 碎碎念，保存后每 ${sec} 秒将自动调用接口并持续消耗 API 额度`,
    whisperOffHint: '当前已关闭：不会在后台请求 AI；手动点「碎碎念」改用纯离线内置台词与原声，不耗额度。',
    whisperOnHint: (sec) => `⚠️ 已开启 AI 碎碎念：保存后每 ${sec} 秒会自动调用一次接口，持续消耗你的 API 额度（可随时关闭）。`,
    whisperOnNeedAiHint: (sec) => `⚠️ 已勾选 AI 碎碎念（每 ${sec} 秒）：需同时勾选上方「开启 AI 聊天」并填写密钥后生效，开启后会持续消耗 API 额度。`
  },
  ja: {
    title: 'ことね 設定',
    dirty: '未保存の変更あり',
    reset: '初期値に戻す',
    close: '閉じる',
    save: '設定を保存',
    tabs: { overview: '基本とモード', ai: 'AI チャット', voice: '音量とボイス' },
    saved: '✓ 保存して反映しました',
    resetPersona: 'デフォルト人格に戻す',
    resetPersonaDone: '✓ デフォルト人格を入力しました（保存で反映）',
    resetConfirm: '設定を初期値に戻しますか？（APIキーとローカルパスは保持されます）',
    resetDone: '✓ 初期値に戻しました',
    unsavedLeave: '未保存の変更があります。このまま閉じますか？',
    weightOverflow: (sum) => `お散歩＋小動作の合計が ${sum}% です（100% 以下にしてください）`,
    birthdayBad: '誕生日は MM-DD 形式で入力してください（例：08-15）',
    muteAll: '🔇 すべてミュート',
    unmuteAll: '🔊 サウンド再開',
    aiSwitchQuotaToast: '⚠️ 注意：AI チャットや各 AI スイッチを ON にすると API クォータを消費します',
    whisperSwitchQuotaToast: (sec) => `⚠️ 注意：AI ひとりごとを ON にすると保存後 ${sec} 秒ごとに API クォータを消費します`,
    whisperOffHint: '現在 OFF：バックグラウンドで AI を呼び出しません。手動「ひとりごと」も完全オフラインの収録セリフ＆ボイス（消費ゼロ）で動作します。',
    whisperOnHint: (sec) => `⚠️ AI ひとりごと ON：保存後 ${sec} 秒ごとに自動で API を呼び出し、クォータを継続消費します（いつでも OFF に戻せます）。`,
    whisperOnNeedAiHint: (sec) => `⚠️ AI ひとりごと選択中（${sec} 秒間隔）：上の「AI チャットを有効化」と API キー設定後に有効になり、API クォータを継続消費します。`
  }
};

let config = null;
let lang = 'zh';
let isDirty = false;
let isHydrating = false;
let irodoriPollTimer = null;
let quietTickTimer = null;
let lastQuietState = null;
let activeQuietPresetKey = '0';
let lastQuietUntil = 0;
let activeSettingsAudio = null;
let liveVolumeTimer = null;
let lastNonZeroVoiceVol = 0.85;
let lastNonZeroSfxVol = 0.55;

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
    }, 3400);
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
  syncVolumeUiState();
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
  if (liveVolumeTimer) clearTimeout(liveVolumeTimer);
  stopIrodoriStatusPolling();
  stopQuietTickTimer();
  stopSettingsAudio();
});

// Track non-live form edits cleanly for dirty badge & close guard
const LIVE_VOLUME_IDS = new Set(['v-volume', 'v-sfx-volume', 'v-enabled', 'set-sfx']);
document.querySelector('main')?.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || LIVE_VOLUME_IDS.has(el.id)) return;
  markDirty(true);
});
document.querySelector('main')?.addEventListener('change', (e) => {
  const el = e.target;
  if (!el || LIVE_VOLUME_IDS.has(el.id)) return;
  markDirty(true);
});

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
        ? `🌙 自動通知オフ中（${reason || 'フルスクリーン検知'}）`
        : `🌙 自动免打扰中（检测到全屏/指定程序${reason}）`;
    } else if (isIndefinite) {
      text += lang === 'ja' ? '（手動解除まで）' : '（手动关闭前保持安静）';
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
      : '🎧 专注伴读中：ことね贴在屏幕边安静陪着你哦♪';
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
          active: '✓ 已切换到活跃陪伴',
          focus: '✓ 已切换到专注伴读',
          quiet: '✓ 已开启免打扰'
        };
        setToast(msgMap[mode] || '✓ 模式已切换');
      } catch (err) {
        setToast(`× 模式切换失败：${err?.message || err}`);
      }
    });
  });

  document.querySelectorAll('.quiet-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (typeof api.setQuietMode !== 'function') return;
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
        setToast(raw === '0' ? '✓ 已关闭免打扰' : '✓ 临时免打扰已生效');
      } catch (err) {
        setToast(`× 设置失败：${err?.message || err}`);
      }
    });
  });
}

// ===== Animation Weights Preview & Validation (Move + Ambient -> Auto Idle) =====
function updateAnimWeightPreview() {
  const move = Math.max(0, Math.round(Number($('aw-move')?.value) || 0));
  const ambient = Math.max(0, Math.round(Number($('aw-ambient')?.value) || 0));
  const sum = move + ambient;
  const idle = Math.max(0, 100 - sum);
  const idleValEl = $('aw-idle-val');
  const idleTile = $('aw-idle-tile');
  const previewEl = $('aw-other-preview');

  if (idleValEl) {
    idleValEl.textContent = sum > 100 ? '超出' : `${idle}%`;
  }
  if (idleTile) {
    idleTile.classList.toggle('is-error', sum > 100);
  }
  if (!previewEl) return;
  if (sum > 100) {
    previewEl.className = 'hint status-err';
    previewEl.textContent = L().weightOverflow(sum);
  } else {
    previewEl.className = 'hint';
    previewEl.textContent = lang === 'ja'
      ? `お散歩 ${move}% · 小動作 ${ambient}% · 待機 ${idle}%`
      : `散步 ${move}% · 小动作 ${ambient}% · 待机 ${idle}%`;
  }
}

['aw-move', 'aw-ambient'].forEach((id) => {
  $(id)?.addEventListener('input', updateAnimWeightPreview);
});

// ===== Live Volume & Mute Controls =====
function readVolumeControls() {
  const voiceEnabled = Boolean($('v-enabled')?.checked);
  const rawVoiceVol = Number($('v-volume')?.value);
  const volume = Number.isFinite(rawVoiceVol) ? Math.max(0, Math.min(1, rawVoiceVol)) : 0.85;
  const enableSfx = Boolean($('set-sfx')?.checked);
  const rawSfxVol = Number($('v-sfx-volume')?.value);
  const sfxVolume = Number.isFinite(rawSfxVol) ? Math.max(0, Math.min(1, rawSfxVol)) : 0.55;
  if (volume > 0) lastNonZeroVoiceVol = volume;
  if (sfxVolume > 0) lastNonZeroSfxVol = sfxVolume;
  return { voiceEnabled, volume, enableSfx, sfxVolume };
}

function syncVolumeUiState() {
  const { voiceEnabled, volume, enableSfx, sfxVolume } = readVolumeControls();
  const vPct = Math.round(volume * 100);
  const sPct = Math.round(sfxVolume * 100);
  if ($('v-volume-val')) {
    $('v-volume-val').textContent = (!voiceEnabled || vPct === 0) ? '静音' : `${vPct}%`;
  }
  if ($('v-sfx-volume-val')) {
    $('v-sfx-volume-val').textContent = (!enableSfx || sPct === 0) ? '静音' : `${sPct}%`;
  }
  $('voice-vol-card')?.classList.toggle('is-muted', !voiceEnabled || vPct === 0);
  $('sfx-vol-card')?.classList.toggle('is-muted', !enableSfx || sPct === 0);

  const allMuted = (!voiceEnabled || vPct === 0) && (!enableSfx || sPct === 0);
  const muteBtn = $('mute-all-btn');
  if (muteBtn) {
    muteBtn.classList.toggle('is-muted', allMuted);
    muteBtn.textContent = allMuted ? L().unmuteAll : L().muteAll;
  }

  if (activeSettingsAudio) {
    if (!voiceEnabled || volume <= 0) {
      stopSettingsAudio();
    } else {
      try { activeSettingsAudio.volume = volume; } catch { /* ignore */ }
    }
  }
}

function pushLiveVolumeUpdate({ immediate = false } = {}) {
  if (isHydrating) return;
  syncVolumeUiState();
  const send = () => {
    liveVolumeTimer = null;
    const payload = readVolumeControls();
    api.setVolume?.(payload).catch?.(() => {});
  };
  if (liveVolumeTimer) clearTimeout(liveVolumeTimer);
  if (immediate) {
    send();
  } else {
    liveVolumeTimer = setTimeout(send, 60);
  }
}

$('v-volume')?.addEventListener('input', () => {
  if (Number($('v-volume').value) > 0 && $('v-enabled') && !$('v-enabled').checked) {
    $('v-enabled').checked = true;
  }
  pushLiveVolumeUpdate();
});
$('v-sfx-volume')?.addEventListener('input', () => {
  if (Number($('v-sfx-volume').value) > 0 && $('set-sfx') && !$('set-sfx').checked) {
    $('set-sfx').checked = true;
  }
  pushLiveVolumeUpdate();
});
$('v-enabled')?.addEventListener('change', () => pushLiveVolumeUpdate({ immediate: true }));
$('set-sfx')?.addEventListener('change', () => pushLiveVolumeUpdate({ immediate: true }));

$('mute-all-btn')?.addEventListener('click', () => {
  const { voiceEnabled, volume, enableSfx, sfxVolume } = readVolumeControls();
  const allMuted = (!voiceEnabled || volume <= 0) && (!enableSfx || sfxVolume <= 0);
  if (allMuted) {
    if ($('v-enabled')) $('v-enabled').checked = true;
    if ($('set-sfx')) $('set-sfx').checked = true;
    if ($('v-volume') && Number($('v-volume').value) <= 0) $('v-volume').value = String(lastNonZeroVoiceVol || 0.85);
    if ($('v-sfx-volume') && Number($('v-sfx-volume').value) <= 0) $('v-sfx-volume').value = String(lastNonZeroSfxVol || 0.55);
    pushLiveVolumeUpdate({ immediate: true });
    setToast('🔊 已恢复声音');
  } else {
    if ($('v-enabled')) $('v-enabled').checked = false;
    if ($('set-sfx')) $('set-sfx').checked = false;
    pushLiveVolumeUpdate({ immediate: true });
    setToast('🔇 已全部静音');
  }
});

// ===== Local Irodori-TTS Status =====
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
    pill.textContent = '未连接';
    return;
  }
  const map = {
    idle: { cls: '', text: '未启动' },
    starting: { cls: 'is-starting', text: '启动中…' },
    running: { cls: 'is-running', text: '运行中' },
    'external-running': { cls: 'is-running', text: '已连接' },
    stopped: { cls: '', text: '已停止' },
    error: { cls: 'is-error', text: '未就绪' }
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

// ===== AI Whisper Toggle & API Quota Warning Sync =====
function syncAiWhisperUiState() {
  const aiOn = Boolean($('ai-enabled')?.checked);
  const whisperOn = Boolean($('ai-whisper-enabled')?.checked);
  const sec = Math.max(30, Math.round(Number($('ev-whisper')?.value) || 300));
  const row = $('ev-whisper-row');
  const input = $('ev-whisper');
  const hint = $('ai-whisper-quota-hint');

  if (row) row.classList.toggle('is-dimmed', !whisperOn);
  if (input) input.disabled = !whisperOn;
  if (hint) {
    if (!whisperOn) {
      hint.className = 'hint';
      hint.textContent = L().whisperOffHint;
    } else {
      hint.className = 'quota-warning-inline';
      hint.textContent = aiOn ? L().whisperOnHint(sec) : L().whisperOnNeedAiHint(sec);
    }
  }
}

$('ai-enabled')?.addEventListener('change', () => {
  syncAiWhisperUiState();
  if (!isHydrating && $('ai-enabled')?.checked) {
    setToast(L().aiSwitchQuotaToast);
  }
});

$('ai-whisper-enabled')?.addEventListener('change', () => {
  syncAiWhisperUiState();
  if (!isHydrating && $('ai-whisper-enabled')?.checked) {
    const sec = Math.max(30, Math.round(Number($('ev-whisper')?.value) || 300));
    setToast(L().whisperSwitchQuotaToast(sec));
  }
});

$('ev-whisper')?.addEventListener('input', () => {
  syncAiWhisperUiState();
});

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

    // Tab 1: 基础陪伴
    $('set-language').value = lang;
    const petSize = config.pets?.[0]?.size;
    const effectiveScale = Number.isFinite(Number(petSize)) ? Number(petSize) / 220 : (Number(config.scale) || 1);
    $('set-scale').value = resolveScaleOption(effectiveScale);
    $('set-font-family').value = config.font?.family || 'clean';
    $('set-font-size').value = config.font?.size ?? 14;
    $('set-font-follow').checked = config.font?.followPet !== false;
    $('set-bubbles').checked = config.showBubbles !== false;
    $('set-wander').checked = config.enableWander !== false;
    $('set-top').checked = config.alwaysOnTop !== false;
    $('set-autostart').checked = Boolean(config.autoStart);
    $('set-clickthrough').checked = Boolean(config.clickThrough);
    $('set-notify').checked = config.notificationsEnabled !== false;
    $('set-notify-focused').checked = Boolean(config.notifyWhenFocused);
    $('set-confine').checked = Boolean(config.confineToScreen);

    $('quiet-auto-fullscreen').checked = config.quiet?.autoFullscreen !== false;
    const bl = Array.isArray(config.quiet?.blacklistApps)
      ? config.quiet.blacklistApps.join(', ')
      : DEFAULT_BLACKLIST_STR;
    $('quiet-blacklist').value = bl;

    if ($('set-update-autocheck')) {
      $('set-update-autocheck').checked = config.updates?.autoCheck !== false;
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
    const moveW = Number.isFinite(Number(aw.move)) ? Number(aw.move) : DEFAULT_WEIGHTS.move;
    const ambientW = Number.isFinite(Number(aw.ambient))
      ? Number(aw.ambient)
      : Math.max(0, 100 - (Number(aw.idle) || 0) - moveW);
    $('aw-move').value = moveW;
    $('aw-ambient').value = ambientW;
    updateAnimWeightPreview();

    // Tab 2: AI 聊天
    const ai = config.ai || {};
    $('ai-enabled').checked = Boolean(ai.enabled);
    $('ai-whisper-enabled').checked = ai.whisperEnabled === true && config.pets?.[0]?.whisperEnabled !== false;
    $('ai-base-url').value = ai.baseUrl || '';
    $('ai-api-key').value = ai.apiKey || '';
    $('ai-chat-model').value = ai.chatModel || '';
    $('ai-whisper-model').value = ai.whisperModel || '';
    $('ai-rounds').value = ai.chatMemoryRounds ?? 10;
    $('ai-chat-anim').checked = ai.chatAnimationEnabled !== false;
    $('ai-birthday').value = ai.userBirthday || '';
    $('ai-persona').value = ai.persona || '';
    $('ai-sleep-talk').checked = Boolean(ai.sleepTalkEnabled);
    $('ev-whisper').value = config.eventsRefreshSec?.whisper ?? 300;
    $('ev-sleeptalk').value = config.eventsRefreshSec?.sleepTalk ?? 900;
    syncAiWhisperUiState();

    // Tab 3: 声音与语音
    const v = config.voice || {};
    $('v-enabled').checked = v.enabled !== false;
    $('set-sfx').checked = config.enableSfx !== false;
    $('v-volume').value = v.volume ?? 0.85;
    $('v-sfx-volume').value = config.sfxVolume ?? v.sfxVolume ?? 0.55;
    syncVolumeUiState();

    $('v-bilingual').checked = v.bilingualVoice !== false;
    $('v-quote-voice').checked = v.quoteVoiceEnabled !== false;
    $('v-precache').checked = v.precacheEnabled !== false;
    $('v-whisper').checked = Boolean(v.voiceWhisperEnabled);
    $('v-offline-mode').value = v.offlineFallbackMode === 'silent' ? 'silent' : 'bundled-only';

    $('v-irodori-url').value = v.irodoriUrl || 'http://127.0.0.1:5000';
    $('v-irodori-model').value = v.irodoriModel || 'fktn';
    $('v-irodori-style').value = v.irodoriStyle || 'Neutral';
    $('v-irodori-autostart').checked = v.autoStartIrodori !== false;
    $('v-irodori-steps').value = v.irodoriSteps ?? 16;
    $('v-irodori-length').value = v.irodoriLength ?? 1.04;
    $('v-irodori-cfg').value = v.irodoriCfgScale ?? 5.0;
    $('v-irodori-python').value = v.irodoriPythonPath || '';
    $('v-irodori-script').value = v.irodoriServerScript || '';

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
    if (nextCfg.voice) {
      if ($('v-enabled')) $('v-enabled').checked = nextCfg.voice.enabled !== false;
      if ($('v-volume') && Number.isFinite(Number(nextCfg.voice.volume))) {
        $('v-volume').value = String(nextCfg.voice.volume);
      }
    }
    if ($('set-sfx') && typeof nextCfg.enableSfx === 'boolean') {
      $('set-sfx').checked = nextCfg.enableSfx;
    }
    if ($('v-sfx-volume') && Number.isFinite(Number(nextCfg.sfxVolume))) {
      $('v-sfx-volume').value = String(nextCfg.sfxVolume);
    }
    syncVolumeUiState();
    syncAiWhisperUiState();
  } finally {
    isHydrating = prevHydrating;
  }
}

function collectVoiceConfigFromForm() {
  const { voiceEnabled, volume, sfxVolume } = readVolumeControls();
  const offlineMode = $('v-offline-mode').value === 'silent' ? 'silent' : 'bundled-only';
  return {
    enabled: voiceEnabled,
    provider: 'irodori',
    bilingualVoice: $('v-bilingual').checked,
    quoteVoiceEnabled: $('v-quote-voice').checked,
    precacheEnabled: $('v-precache').checked,
    voiceWhisperEnabled: $('v-whisper').checked,
    offlineFallbackMode: offlineMode,
    volume,
    sfxVolume,
    irodoriUrl: $('v-irodori-url').value.trim() || 'http://127.0.0.1:5000',
    irodoriModel: $('v-irodori-model').value.trim() || 'fktn',
    irodoriStyle: $('v-irodori-style').value || 'Neutral',
    autoStartIrodori: $('v-irodori-autostart').checked,
    irodoriSteps: Math.max(8, Math.min(64, Number($('v-irodori-steps').value) || 16)),
    irodoriLength: Math.max(0.5, Math.min(2.0, Number($('v-irodori-length').value) || 1.04)),
    irodoriCfgScale: Math.max(1.0, Math.min(10.0, Number($('v-irodori-cfg').value) || 5.0)),
    irodoriPythonPath: $('v-irodori-python').value.trim(),
    irodoriServerScript: $('v-irodori-script').value.trim()
  };
}

function collectPatch() {
  const awMove = Math.max(0, Math.round(Number($('aw-move').value) || 0));
  const awAmbient = Math.max(0, Math.round(Number($('aw-ambient').value) || 0));
  const awSum = awMove + awAmbient;
  if (awSum > 100) {
    throw new Error(L().weightOverflow(awSum));
  }
  const awIdle = Math.max(0, 100 - awSum);

  const birthdayRaw = $('ai-birthday').value.trim();
  if (birthdayRaw && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthdayRaw)) {
    throw new Error(L().birthdayBad);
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
      size: petSize,
      whisperEnabled: $('ai-whisper-enabled').checked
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
      move: awMove,
      ambient: awAmbient
    },
    ai: {
      enabled: $('ai-enabled').checked,
      whisperEnabled: $('ai-whisper-enabled').checked,
      baseUrl: $('ai-base-url').value.trim(),
      apiKey: $('ai-api-key').value.trim(),
      chatModel: $('ai-chat-model').value.trim(),
      whisperModel: $('ai-whisper-model').value.trim(),
      chatMemoryRounds: Math.max(0, Math.min(30, Number($('ai-rounds').value) || 0)),
      chatAnimationEnabled: $('ai-chat-anim').checked,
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
      model: $('ai-chat-model').value.trim()
    });
    if (res?.ok) {
      out.className = 'hint status-ok';
      out.textContent = `✓ 已连通：${res.sample || res.reply || '连接成功'}`;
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
  out.textContent = '正在启动…';
  renderIrodoriManagerStatus({ state: 'starting', pid: null, models: [] });
  startIrodoriStatusPolling();
  try {
    if (typeof api.startIrodoriServer !== 'function') {
      throw new Error('当前版本不支持自动启动');
    }
    const status = await api.startIrodoriServer({
      irodoriUrl: vCfg.irodoriUrl,
      irodoriPythonPath: vCfg.irodoriPythonPath,
      irodoriServerScript: vCfg.irodoriServerScript
    });
    renderIrodoriManagerStatus(status);
    if (status?.state === 'running' || status?.state === 'external-running') {
      out.className = 'hint status-ok';
      out.textContent = '✓ 本地语音服务已就绪';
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
  out.textContent = '检测中…';
  try {
    if (typeof api.checkIrodoriHealth !== 'function') {
      throw new Error('当前版本不支持状态检测');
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
      out.className = 'hint status-ok';
      out.textContent = `✓ 已连接 · 模型：${modelListStr}`;
    } else {
      out.className = 'hint status-err';
      out.textContent = `× 未连接（不影响内置离线原声）`;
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
  out.className = 'hint';
  out.textContent = '准备播放试听…';
  try {
    const startedAt = performance.now();
    const res = await api.speakText({
      text: VOICE_SAMPLE_WELCOME_JA,
      jaText: VOICE_SAMPLE_WELCOME_JA,
      ...vCfg,
      style: vCfg.irodoriStyle && vCfg.irodoriStyle !== 'Neutral' ? vCfg.irodoriStyle : VOICE_SAMPLE_WELCOME_STYLE,
      bypassBundled: false
    });
    const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(2);
    const src = res?.audioDataUrl || res?.dataUrl;
    if (src) {
      stopSettingsAudio();
      api.claimAudioChannel?.('settings');
      const audio = new Audio(src);
      audio.volume = vCfg.volume > 0 ? vCfg.volume : 0.85;
      activeSettingsAudio = audio;
      audio.addEventListener('ended', () => { if (activeSettingsAudio === audio) activeSettingsAudio = null; }, { once: true });
      audio.addEventListener('error', () => { if (activeSettingsAudio === audio) activeSettingsAudio = null; }, { once: true });
      await audio.play();
      const sourceLabel = res?.bundled ? '内置离线原声' : '本地实时语音';
      out.className = 'hint status-ok';
      out.textContent = `✓ 正在播放（${sourceLabel} · ${elapsedSec}s）`;
    } else {
      out.className = 'hint status-err';
      out.textContent = '× 未获取到音频';
    }
  } catch (err) {
    out.className = 'hint status-err';
    out.textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

// ===== Built-in Delta Updater UI =====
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
      ? (lang === 'ja' ? 'ポータブル版 · 差分更新対応' : '免安装版 · 支持一键更新')
      : (lang === 'ja' ? '開発モード' : '开发模式');
  }

  let pillCls = '';
  let pillText = lang === 'ja' ? '未確認' : '未检查';
  let summaryCls = 'hint';
  let summaryText = lang === 'ja'
    ? '変更されたファイルのみをダウンロードし、設定と会話履歴をそのまま保持します。'
    : '仅下载变动文件，自动保留你的设置、人设与聊天记录。';

  if (st.status === 'checking') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? '確認中…' : '正在检查…';
    summaryText = lang === 'ja' ? '最新バージョンを確認しています…' : '正在检查有没有新版本…';
  } else if (st.status === 'up-to-date') {
    pillCls = 'is-ok';
    pillText = lang === 'ja' ? '最新' : '已是最新';
    summaryCls = 'hint status-ok';
    summaryText = lang === 'ja'
      ? `✓ 現在の v${st.currentVersion} は最新です`
      : `✓ 当前 v${st.currentVersion} 已经是最新版`;
  } else if (st.status === 'available') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? `新着 v${st.latestVersion}` : `发现 v${st.latestVersion}`;
    if (st.requiresFullPackage) {
      summaryText = lang === 'ja'
        ? `v${st.latestVersion} は完全版パッケージの更新が必要です。「リリースページ」からダウンロードしてください。`
        : `发现 v${st.latestVersion}（需下载完整压缩包覆盖更新），请点「查看发布页」。`;
    } else {
      const sizeStr = formatBytesShort(st.downloadBytes);
      summaryText = lang === 'ja'
        ? `✨ 新バージョン v${st.latestVersion} が届いています（差分 ${sizeStr}）`
        : `✨ 发现新版本 v${st.latestVersion}，只需下载 ${sizeStr}，设置和记录都会保留。`;
    }
  } else if (st.status === 'downloading') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? 'ダウンロード中…' : '正在下载…';
    summaryText = st.currentFile
      ? (lang === 'ja' ? `取得中：${st.currentFile}` : `正在下载：${st.currentFile}`)
      : (lang === 'ja' ? '更新ファイルをダウンロード中…' : '正在下载更新文件…');
  } else if (st.status === 'ready') {
    pillCls = 'is-ok';
    pillText = lang === 'ja' ? '更新準備完了' : '准备就绪';
    summaryCls = 'hint status-ok';
    summaryText = lang === 'ja'
      ? '✓ 更新の準備ができました！「再起動して更新」で反映されます。'
      : '✓ 更新包已下载校验完成，点击「重启并更新」即可自动完成升级。';
  } else if (st.status === 'applying') {
    pillCls = 'is-warn';
    pillText = lang === 'ja' ? '適用中…' : '正在重启升级…';
    summaryText = lang === 'ja' ? 'ことねを再起動しています…' : '正在替换文件并重启ことね…';
  } else if (st.status === 'error') {
    pillCls = 'is-err';
    pillText = lang === 'ja' ? '失敗' : '更新失败';
    summaryCls = 'hint status-err';
    summaryText = `× ${st.error || '未知错误'}`;
  } else if (st.lastApplyError) {
    summaryCls = 'hint status-err';
    summaryText = `上次更新失败并已回滚：${st.lastApplyError}`;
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
      ? `100% · ${formatBytesShort(st.downloadBytes)}`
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
        ? `ダウンロード (${formatBytesShort(st.downloadBytes)})`
        : `下载更新 (${formatBytesShort(st.downloadBytes)})`;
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
  hydrateForm();
  refreshIrodoriStatus().catch(() => {});
  refreshUpdateState().catch(() => {});
  refreshQuietState().catch(() => {});
}

init();
