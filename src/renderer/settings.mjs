const api = window.kotoneAPI;

let config = null;
let skins = [];
let voices = [];
let irodoriStatusPollTimer = null;
let quietTickTimer = null;
let lastQuietState = null;
let lastQuietUntil = 0;
let activeQuietPresetKey = '0';
let activeSettingsAudio = null;
let hotkeysSuspended = false;

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');

function formatAcceleratorForDisplay(acc) {
  return String(acc || '')
    .replace(/CommandOrControl/gi, IS_MAC ? 'Cmd' : 'Ctrl')
    .replace(/CmdOrCtrl/gi, IS_MAC ? 'Cmd' : 'Ctrl');
}

function setHotkeysSuspended(suspended) {
  const next = Boolean(suspended);
  if (next === hotkeysSuspended) return;
  hotkeysSuspended = next;
  try {
    api.suspendHotkeys?.(next);
  } catch {
    // Ignore IPC errors
  }
}

function setHotkeyInputValue(key, rawAcc) {
  const input = $(`hk-${key}`);
  if (!input) return;
  const clean = typeof rawAcc === 'string' ? rawAcc.trim() : '';
  input.dataset.accelerator = clean;
  input.value = formatAcceleratorForDisplay(clean);
}

function getHotkeyInputValue(key) {
  const input = $(`hk-${key}`);
  if (!input) return '';
  return String(input.dataset.accelerator ?? '').trim();
}

const HOTKEY_KEYS = ['toggleVisible', 'quickChat', 'toggleQuiet', 'toggleClickThrough'];
const BARE_MODIFIER_KEYS = new Set([
  'Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph',
  'CapsLock', 'NumLock', 'ScrollLock', 'Process', 'Unidentified', 'Dead'
]);
const CODE_TO_ACCEL_KEY = {
  Space: 'Space',
  Enter: 'Return',
  Tab: 'Tab',
  Insert: 'Insert',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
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

function stopSettingsAudio() {
  if (activeSettingsAudio) {
    const a = activeSettingsAudio;
    activeSettingsAudio = null;
    try {
      a.pause();
      a.removeAttribute('src');
    } catch {
      // Ignore
    }
  }
}

const $ = (id) => document.getElementById(id);

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseFiniteNumber(raw, fallback, min = -Infinity, max = Infinity) {
  const str = String(raw ?? '').trim();
  if (str === '') return fallback;
  const num = Number(str);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function setToast(msg) {
  $('toast').textContent = msg;
  if (msg) setTimeout(() => { if ($('toast').textContent === msg) $('toast').textContent = ''; }, 3000);
}

// Tab switching
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

function syncVoiceProviderVisibility() {
  const provider = $('v-provider').value || 'irodori';
  $('v-irodori-group').hidden = provider !== 'irodori';
  $('v-edge-group').hidden = provider !== 'edge';
  $('v-sapi-group').hidden = provider !== 'sapi';
}

$('v-provider').addEventListener('change', syncVoiceProviderVisibility);

function stopIrodoriStatusPolling() {
  if (irodoriStatusPollTimer) {
    clearInterval(irodoriStatusPollTimer);
    irodoriStatusPollTimer = null;
  }
}

function renderIrodoriManagerStatus(status) {
  const el = $('irodori-manager-status');
  if (!el) return;
  if (!status || typeof status !== 'object') {
    el.className = 'irodori-status-line hint';
    el.textContent = '本地服务状态：未知';
    return;
  }

  const models = Array.isArray(status.models) ? status.models : [];
  if (models.length > 0) {
    populateIrodoriDatalist(models);
  }
  const modelsText = models.length > 0 ? models.join(', ') : '待扫描';

  if (status.state === 'starting') {
    el.className = 'irodori-status-line status-warn';
    const pidPart = status.pid ? ` (PID ${status.pid})` : '';
    el.textContent = `⏳ 正在后台启动本地 Irodori-TTS 服务${pidPart}，首次加载模型可能需要 15~45 秒…`;
    startIrodoriStatusPolling();
    return;
  }

  stopIrodoriStatusPolling();

  if (status.state === 'running') {
    el.className = 'irodori-status-line status-ok';
    const pidPart = status.pid ? ` PID ${status.pid}` : '';
    el.textContent = `✓ 已由桌宠自动拉起运行${pidPart}（退出桌宠时自动关闭）· 模型：${modelsText}`;
  } else if (status.state === 'external-running') {
    el.className = 'irodori-status-line status-ok';
    el.textContent = `✓ 检测到外部已运行 Irodori-TTS 服务（退出桌宠时不会关闭）· 模型：${modelsText}`;
  } else if (status.state === 'error') {
    el.className = 'irodori-status-line status-err';
    el.textContent = `× ${status.lastError || '本地服务启动失败，请检查 Python 或服务脚本路径'}`;
  } else if (status.state === 'stopped') {
    el.className = 'irodori-status-line hint';
    el.textContent = '本地托管服务已停止（点击「立即启动服务」可重新拉起）';
  } else {
    el.className = 'irodori-status-line hint';
    el.textContent = '尚未拉起本地服务（可勾选自动启动或点击「立即启动服务」）';
  }
}

async function refreshIrodoriStatus() {
  if (typeof api.getIrodoriStatus !== 'function') return null;
  try {
    const status = await api.getIrodoriStatus();
    renderIrodoriManagerStatus(status);
    return status;
  } catch {
    return null;
  }
}

function startIrodoriStatusPolling() {
  if (irodoriStatusPollTimer) return;
  irodoriStatusPollTimer = setInterval(() => {
    refreshIrodoriStatus().catch(() => {});
  }, 1500);
}

window.addEventListener('beforeunload', () => {
  setHotkeysSuspended(false);
  stopIrodoriStatusPolling();
  stopQuietTickTimer();
  stopSettingsAudio();
});

function stopQuietTickTimer() {
  if (quietTickTimer) {
    clearInterval(quietTickTimer);
    quietTickTimer = null;
  }
}

function keyEventToAccelerator(e) {
  if (e.key === 'Escape') return { cancel: true };
  if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    return { clear: true };
  }
  if (BARE_MODIFIER_KEYS.has(e.key)) {
    return { ignore: true };
  }

  let mainKey = '';
  const code = e.code || '';
  if (/^Key[A-Z]$/.test(code)) {
    mainKey = code.slice(3);
  } else if (/^Digit[0-9]$/.test(code)) {
    mainKey = code.slice(5);
  } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) {
    mainKey = code;
  } else if (/^Numpad[0-9]$/.test(code)) {
    mainKey = `num${code.slice(6)}`;
  } else if (CODE_TO_ACCEL_KEY[code]) {
    mainKey = CODE_TO_ACCEL_KEY[code];
  } else if (typeof e.key === 'string' && e.key.length === 1 && !/\s/.test(e.key)) {
    mainKey = e.key.toUpperCase();
  }

  if (!mainKey) return { ignore: true };

  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');

  const isFunctionKey = /^F([1-9]|1[0-9]|2[0-4])$/.test(mainKey);
  if (!isFunctionKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    return { invalid: '请包含 Ctrl / Alt 等修饰键，或使用 F1~F12 功能键' };
  }

  return { accelerator: [...mods, mainKey].join('+') };
}

function setHotkeyBadge(key, state, label, title = '') {
  const badge = $(`hk-status-${key}`);
  const input = $(`hk-${key}`);
  if (badge) {
    badge.className = `hotkey-badge is-${state}`;
    badge.textContent = label;
    badge.title = title || label;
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
      setHotkeysSuspended(true);
    });

    input.addEventListener('blur', () => {
      input.classList.remove('is-recording');
      input.placeholder = '点击后按下组合键…';
      setHotkeysSuspended(false);
    });

    input.addEventListener('keydown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const parsed = keyEventToAccelerator(e);
      if (parsed.ignore) return;
      if (parsed.cancel) {
        input.blur();
        return;
      }
      if (parsed.clear) {
        setHotkeyInputValue(key, '');
        updateUnsavedHotkeyBadges(key);
        setToast('已清空该快捷键（保存后解除注册）');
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
      setToast('已清空该快捷键（保存后解除注册）');
    });
  });
}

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
  const pendingCount = Math.max(0, Number(state?.deferredCount ?? state?.pendingCount) || 0);

  if (!isActive) {
    activeQuietPresetKey = '0';
    lastQuietUntil = 0;
  } else if (isIndefinite) {
    activeQuietPresetKey = 'indefinite';
    lastQuietUntil = 0;
  } else {
    const untilChanged = until > 0 && Math.abs(until - lastQuietUntil) > 5000;
    if (untilChanged || !['900000', '1800000', '3600000'].includes(activeQuietPresetKey)) {
      activeQuietPresetKey = inferQuietPresetKey(remMs);
    }
    if (until > 0) lastQuietUntil = until;
  }

  statusEl.classList.toggle('is-active', isActive);
  if (isActive) {
    let text = '🌙 免打扰进行中';
    if (isIndefinite) {
      text += '（一直免打扰，直到手动关闭）';
    } else if (remMs > 0) {
      const mins = Math.max(1, Math.ceil(remMs / 60_000));
      const endDate = new Date(until > Date.now() ? until : Date.now() + remMs);
      const hhmm = `${String(endDate.getHours()).padStart(2, '0')}:${String(endDate.getMinutes()).padStart(2, '0')}`;
      text += `（剩余约 ${mins} 分钟，至 ${hhmm}）`;
    }
    if (pendingCount > 0) {
      text += ` · 已暂存 ${pendingCount} 条消息`;
    }
    statusEl.textContent = text;
    if (isIndefinite) {
      stopQuietTickTimer();
    } else if (!quietTickTimer) {
      quietTickTimer = setInterval(() => {
        if (!lastQuietState) return;
        const u = Number(lastQuietState.until) || 0;
        if (u > 0 && u <= Date.now()) {
          stopQuietTickTimer();
          refreshQuietState().catch(() => {});
        } else {
          renderQuietState({ ...lastQuietState, remainingMs: u > 0 ? Math.max(0, u - Date.now()) : lastQuietState.remainingMs });
        }
      }, 15_000);
    }
  } else {
    stopQuietTickTimer();
    statusEl.textContent = '☀️ 当前未开启免打扰（正常接收主动提醒与气泡）';
  }

  document.querySelectorAll('.quiet-btn').forEach((btn) => {
    btn.classList.toggle('is-selected', btn.dataset.quietMs === activeQuietPresetKey);
  });
}

async function refreshQuietState() {
  if (typeof api.getQuietState !== 'function') {
    renderQuietState({ active: false });
    return null;
  }
  try {
    const st = await api.getQuietState();
    renderQuietState(st);
    return st;
  } catch {
    renderQuietState({ active: false });
    return null;
  }
}

function setupQuietControls() {
  document.querySelectorAll('.quiet-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (typeof api.setQuietMode !== 'function') {
        setToast('当前版本暂不支持免打扰接口');
        return;
      }
      const raw = btn.dataset.quietMs;
      const isIndef = raw === 'indefinite';
      const payload = isIndef ? 'indefinite' : Math.max(0, Number(raw) || 0);
      btn.disabled = true;
      try {
        activeQuietPresetKey = isIndef ? 'indefinite' : String(payload);
        lastQuietUntil = 0;
        const res = await api.setQuietMode(payload);
        if (res && typeof res === 'object') {
          if (res.until) lastQuietUntil = Number(res.until) || 0;
          renderQuietState(res);
        } else {
          await refreshQuietState();
        }
        setToast(
          isIndef
            ? '已开启一直免打扰（直到手动关闭）'
            : payload > 0
              ? `已开启 ${Math.round(payload / 60_000)} 分钟免打扰`
              : '已关闭免打扰模式'
        );
      } catch (err) {
        setToast(`× 设置免打扰失败：${err?.message || err}`);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function populateIrodoriDatalist(models) {
  const datalist = $('v-irodori-models-list');
  if (!datalist) return;
  const list = Array.isArray(models) && models.length > 0
    ? models
    : [{ id: 'fktn', name: '藤田ことね' }];
  datalist.innerHTML = list
    .map((m) => {
      const id = typeof m === 'string' ? m : (m?.id || m?.model_name || '');
      const name = typeof m === 'string' ? m : (m?.name || m?.display_name || id);
      if (!id) return '';
      const label = name && name !== id ? `${id} (${name})` : id;
      return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
    })
    .filter(Boolean)
    .join('');
}

function renderPets() {
  const host = $('pets-list');
  host.innerHTML = '';
  const list = Array.isArray(config.pets) ? config.pets : [];

  list.forEach((pet, idx) => {
    const card = document.createElement('div');
    card.className = 'pet-card';

    const canRemove = list.length > 1 && pet.id !== 'main';
    const skinOpts = skins
      .map((s) => `<option value="${escapeHtml(s.id)}" ${s.id === pet.skin ? 'selected' : ''}>${escapeHtml(s.name?.zh || s.id)}</option>`)
      .join('');

    const safeName = escapeHtml(pet.name || '');
    const safeId = escapeHtml(pet.id || '');
    const safePrompt = escapeHtml(pet.whisperPrompt || '');
    const safeSize = parseFiniteNumber(pet.size, 220, 96, 520);

    card.innerHTML = `
      <div class="pet-card-head">
        <span class="pet-card-title">#${idx + 1} · ${safeName} (id: ${safeId})</span>
        ${canRemove ? `<button type="button" class="btn danger" data-remove="${idx}">移除</button>` : '<span class="hint">主宠物（不可删除）</span>'}
      </div>
      <div class="row"><label>显示名称</label><input type="text" data-k="name" value="${safeName}" /></div>
      <div class="row"><label>皮肤包 (Skin Pack)</label><select data-k="skin">${skinOpts}</select></div>
      <div class="row"><label>尺寸 (px)</label><input type="number" min="110" max="460" step="10" data-k="size" value="${safeSize}" /></div>
      <div class="row"><label>专属人设（留空跟随全局）</label><input type="text" data-k="whisperPrompt" value="${safePrompt}" /></div>
      <div class="check-grid">
        <label class="check-item"><input type="checkbox" data-k="fixedEnabled" ${pet.fixedEnabled ? 'checked' : ''} /> 固定原地（不乱走/不转向）</label>
        <label class="check-item"><input type="checkbox" data-k="whisperEnabled" ${pet.whisperEnabled !== false ? 'checked' : ''} /> 开启自动碎碎念</label>
        <label class="check-item"><input type="checkbox" data-k="balanceEnabled" ${pet.balanceEnabled !== false ? 'checked' : ''} /> 响应余额动画</label>
        <label class="check-item"><input type="checkbox" data-k="workStatusEnabled" ${pet.workStatusEnabled !== false ? 'checked' : ''} /> 响应工作状态联动</label>
      </div>
    `;

    const titleEl = card.querySelector('.pet-card-title');
    card.querySelectorAll('[data-k]').forEach((input) => {
      input.addEventListener('change', () => {
        const k = input.dataset.k;
        if (input.type === 'checkbox') {
          pet[k] = input.checked;
        } else if (input.type === 'number') {
          pet[k] = Math.round(parseFiniteNumber(input.value, 220, 96, 520));
        } else {
          pet[k] = input.value;
          if (k === 'name' && titleEl) {
            titleEl.textContent = `#${idx + 1} · ${pet.name || '藤田ことね'} (id: ${pet.id})`;
          }
        }
      });
    });

    const rm = card.querySelector('[data-remove]');
    if (rm) {
      rm.addEventListener('click', () => {
        if (!Array.isArray(config.pets) || config.pets.length <= 1 || pet.id === 'main') return;
        config.pets.splice(idx, 1);
        renderPets();
      });
    }

    host.appendChild(card);
  });
}

function updateWeightSummary() {
  const idle = parseFiniteNumber($('w-idle').value, 0, 0, 100);
  const turn = parseFiniteNumber($('w-turn').value, 0, 0, 100);
  const move = parseFiniteNumber($('w-move').value, 0, 0, 100);
  const rem = Math.max(0, 100 - idle - turn - move);
  $('w-summary').textContent = `随机分类动作占比：${rem}%（待机 ${idle}% + 转向 ${turn}% + 移动 ${move}% + 小动作 ${rem}%）`;
}

['w-idle', 'w-turn', 'w-move'].forEach((id) => $(id).addEventListener('input', updateWeightSummary));

function hydrateForm() {
  renderPets();

  // Physics
  const ph = config.physics || {};
  $('ph-gravity').value = ph.gravity ?? 1400;
  $('ph-restitution').value = ph.bounceRestitution ?? 0;
  $('ph-friction').value = ph.groundFriction ?? 2.5;
  $('ph-power').value = ph.throwPower ?? 1.0;
  $('ph-spring').checked = ph.dragSpring !== false;
  $('ph-ceil').checked = Boolean(ph.ceilingBounce);
  $('ph-tilt').checked = ph.flightTilt !== false;
  $('ph-collide').checked = ph.petCollision !== false;
  $('ph-impact').checked = ph.impactAnimEnabled !== false;
  $('ph-slingshot').checked = ph.slingshotEnabled !== false;

  // Weights (aligned with DEFAULT_CONFIG: { idle: 84, turn: 0, move: 10 })
  const w = config.animationWeights || { idle: 84, turn: 0, move: 10 };
  $('w-idle').value = w.idle ?? 84;
  $('w-turn').value = w.turn ?? 0;
  $('w-move').value = w.move ?? 10;
  updateWeightSummary();

  // AI & Balance
  const ai = config.ai || {};
  $('ai-enabled').checked = Boolean(ai.enabled);
  $('ai-base-url').value = ai.baseUrl || '';
  $('ai-api-key').value = ai.apiKey || '';
  $('ai-chat-model').value = ai.chatModel || '';
  $('ai-whisper-model').value = ai.whisperModel || '';
  $('ai-memory-rounds').value = Number.isFinite(Number(ai.chatMemoryRounds)) ? Number(ai.chatMemoryRounds) : 10;
  $('ev-whisper-sec').value = config.eventsRefreshSec?.whisper ?? 300;
  $('ai-persona').value = ai.persona || '';
  $('ai-whisper-img').checked = ai.whisperImageEnabled !== false;
  $('ai-chat-img').checked = ai.chatImageEnabled !== false;
  $('ai-chat-anim').checked = ai.chatAnimationEnabled !== false;

  const bal = config.balance || {};
  $('bal-provider').value = bal.provider || 'deepseek';
  $('bal-key').value = bal.apiKey || '';
  $('bal-url').value = bal.customUrl || '';

  // Voice & Weather
  const v = config.voice || {};
  $('v-enabled').checked = Boolean(v.enabled);
  $('v-provider').value = ['irodori', 'edge', 'sapi'].includes(v.provider) ? v.provider : 'irodori';
  $('v-irodori-autostart').checked = v.autoStartIrodori !== false;
  $('v-bilingual').checked = v.bilingualVoice !== false;
  $('v-precache').checked = v.precacheEnabled !== false;
  $('v-quote-voice').checked = v.quoteVoiceEnabled !== false;
  $('v-irodori-url').value = v.irodoriUrl || 'http://127.0.0.1:5000';
  $('v-irodori-python').value = v.irodoriPythonPath || '';
  $('v-irodori-script').value = v.irodoriServerScript || '';
  $('v-irodori-model').value = v.irodoriModel || 'fktn';
  $('v-irodori-style').value = v.irodoriStyle || 'Neutral';
  $('v-irodori-steps').value = Number.isFinite(Number(v.irodoriSteps)) ? Number(v.irodoriSteps) : 32;
  $('v-irodori-length').value = Number.isFinite(Number(v.irodoriLength)) ? Number(v.irodoriLength) : 1.0;
  $('v-irodori-cfg').value = Number.isFinite(Number(v.irodoriCfgScale)) ? Number(v.irodoriCfgScale) : 5.0;
  $('v-name').innerHTML = voices
    .map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === v.voiceName ? 'selected' : ''}>${escapeHtml(item.label)}</option>`)
    .join('');
  $('v-volume').value = Number.isFinite(Number(v.volume)) ? Number(v.volume) : 0.85;
  $('v-whisper').checked = Boolean(v.voiceWhisperEnabled);
  $('v-todo').checked = Boolean(v.voiceTodoEnabled);
  $('v-notify').checked = Boolean(v.voiceNotifyEnabled);
  syncVoiceProviderVisibility();

  $('env-city').value = config.environment?.city || '';

  // General
  $('font-family').value = config.font?.family || 'clean';
  $('font-size').value = config.font?.size ?? 14;
  $('gen-follow-pet').checked = config.font?.followPet !== false;
  $('gen-lang').value = config.language || 'zh';
  $('gen-port').value = config.httpPort ?? 17340;
  $('gen-bubbles').checked = config.showBubbles !== false;
  $('gen-sfx').checked = config.enableSfx !== false;
  $('gen-tooltip').checked = Boolean(config.nameTooltipEnabled);
  $('gen-top').checked = config.alwaysOnTop !== false;
  $('gen-through').checked = Boolean(config.clickThrough);
  $('gen-confine').checked = Boolean(config.confineToScreen);
  $('gen-notif').checked = config.notificationsEnabled !== false;
  $('gen-notif-focus').checked = Boolean(config.notifyWhenFocused);
  $('gen-autostart').checked = Boolean(config.autoStart);

  // Global Hotkeys
  const hk = config.hotkeys || {};
  for (const key of HOTKEY_KEYS) {
    setHotkeyInputValue(key, typeof hk[key] === 'string' ? hk[key] : '');
  }
}

function syncExternalConfigSwitches(nextCfg) {
  if (!nextCfg || typeof nextCfg !== 'object') return;
  $('gen-bubbles').checked = nextCfg.showBubbles !== false;
  $('gen-sfx').checked = nextCfg.enableSfx !== false;
  $('gen-tooltip').checked = Boolean(nextCfg.nameTooltipEnabled);
  $('gen-top').checked = nextCfg.alwaysOnTop !== false;
  $('gen-through').checked = Boolean(nextCfg.clickThrough);
  $('gen-confine').checked = Boolean(nextCfg.confineToScreen);
  $('gen-notif').checked = nextCfg.notificationsEnabled !== false;
  $('gen-notif-focus').checked = Boolean(nextCfg.notifyWhenFocused);
  $('gen-autostart').checked = Boolean(nextCfg.autoStart);
  $('gen-follow-pet').checked = nextCfg.font?.followPet !== false;
  if (document.activeElement !== $('gen-lang')) {
    $('gen-lang').value = nextCfg.language || 'zh';
  }
  if (document.activeElement !== $('font-family')) {
    $('font-family').value = nextCfg.font?.family || 'clean';
  }
  if (document.activeElement !== $('font-size')) {
    $('font-size').value = nextCfg.font?.size ?? 14;
  }
  if (nextCfg.ai) {
    $('ai-enabled').checked = Boolean(nextCfg.ai.enabled);
  }
  if (nextCfg.voice) {
    $('v-enabled').checked = Boolean(nextCfg.voice.enabled);
    $('v-whisper').checked = Boolean(nextCfg.voice.voiceWhisperEnabled);
    $('v-todo').checked = Boolean(nextCfg.voice.voiceTodoEnabled);
    $('v-notify').checked = Boolean(nextCfg.voice.voiceNotifyEnabled);
    $('v-quote-voice').checked = nextCfg.voice.quoteVoiceEnabled !== false;
  }
  if (!$('pets-list')?.contains(document.activeElement)) {
    renderPets();
  }
  if (nextCfg.hotkeys) {
    let anyUnfocusedUpdated = false;
    for (const key of HOTKEY_KEYS) {
      const input = $(`hk-${key}`);
      if (input && document.activeElement !== input && typeof nextCfg.hotkeys[key] === 'string') {
        setHotkeyInputValue(key, nextCfg.hotkeys[key]);
        anyUnfocusedUpdated = true;
      }
    }
    if (anyUnfocusedUpdated) {
      refreshHotkeyStatus().catch(() => {});
    }
  }
}

function collectVoiceConfigFromForm() {
  return {
    enabled: $('v-enabled').checked,
    provider: ['irodori', 'edge', 'sapi'].includes($('v-provider').value) ? $('v-provider').value : 'irodori',
    autoStartIrodori: $('v-irodori-autostart').checked,
    bilingualVoice: $('v-bilingual').checked,
    precacheEnabled: $('v-precache').checked,
    quoteVoiceEnabled: $('v-quote-voice').checked,
    irodoriUrl: $('v-irodori-url').value.trim() || 'http://127.0.0.1:5000',
    irodoriPythonPath: $('v-irodori-python').value.trim(),
    irodoriServerScript: $('v-irodori-script').value.trim(),
    irodoriModel: $('v-irodori-model').value.trim() || 'fktn',
    irodoriStyle: $('v-irodori-style').value || 'Neutral',
    irodoriSteps: Math.round(parseFiniteNumber($('v-irodori-steps').value, 32, 4, 100)),
    irodoriLength: parseFiniteNumber($('v-irodori-length').value, 1.0, 0.5, 2.0),
    irodoriCfgScale: parseFiniteNumber($('v-irodori-cfg').value, 5.0, 0.5, 15.0),
    voiceName: $('v-name').value || 'ja-JP-NanamiNeural',
    volume: parseFiniteNumber($('v-volume').value, 0.85, 0, 1),
    voiceWhisperEnabled: $('v-whisper').checked,
    voiceTodoEnabled: $('v-todo').checked,
    voiceNotifyEnabled: $('v-notify').checked
  };
}

function collectPatch() {
  const idle = Math.round(parseFiniteNumber($('w-idle').value, 84, 0, 100));
  const turn = Math.round(parseFiniteNumber($('w-turn').value, 0, 0, 100 - idle));
  const move = Math.round(parseFiniteNumber($('w-move').value, 10, 0, 100 - idle - turn));

  return {
    pets: config.pets,
    skin: config.pets?.[0]?.skin || config.skin,
    language: $('gen-lang').value,
    showBubbles: $('gen-bubbles').checked,
    enableSfx: $('gen-sfx').checked,
    nameTooltipEnabled: $('gen-tooltip').checked,
    alwaysOnTop: $('gen-top').checked,
    clickThrough: $('gen-through').checked,
    confineToScreen: $('gen-confine').checked,
    notificationsEnabled: $('gen-notif').checked,
    notifyWhenFocused: $('gen-notif-focus').checked,
    autoStart: $('gen-autostart').checked,
    httpPort: Math.round(parseFiniteNumber($('gen-port').value, 17340, 1024, 65535)),
    font: {
      family: $('font-family').value,
      size: Math.round(parseFiniteNumber($('font-size').value, 14, 10, 28)),
      followPet: $('gen-follow-pet').checked
    },
    animationWeights: { idle, turn, move },
    physics: {
      gravity: parseFiniteNumber($('ph-gravity').value, 1400, 0, 4000),
      bounceRestitution: parseFiniteNumber($('ph-restitution').value, 0, 0, 1),
      groundFriction: parseFiniteNumber($('ph-friction').value, 2.5, 0, 15),
      throwPower: parseFiniteNumber($('ph-power').value, 1.0, 0, 3),
      dragSpring: $('ph-spring').checked,
      ceilingBounce: $('ph-ceil').checked,
      flightTilt: $('ph-tilt').checked,
      petCollision: $('ph-collide').checked,
      impactAnimEnabled: $('ph-impact').checked,
      slingshotEnabled: $('ph-slingshot').checked
    },
    ai: {
      enabled: $('ai-enabled').checked,
      baseUrl: $('ai-base-url').value.trim(),
      apiKey: $('ai-api-key').value.trim(),
      chatModel: $('ai-chat-model').value.trim(),
      whisperModel: $('ai-whisper-model').value.trim(),
      chatMemoryRounds: Math.round(parseFiniteNumber($('ai-memory-rounds').value, 10, 0, 50)),
      persona: $('ai-persona').value.trim(),
      whisperImageEnabled: $('ai-whisper-img').checked,
      chatImageEnabled: $('ai-chat-img').checked,
      chatAnimationEnabled: $('ai-chat-anim').checked
    },
    eventsRefreshSec: {
      ...config.eventsRefreshSec,
      whisper: Math.round(parseFiniteNumber($('ev-whisper-sec').value, 300, 30, 86400))
    },
    balance: {
      provider: $('bal-provider').value,
      apiKey: $('bal-key').value.trim(),
      customUrl: $('bal-url').value.trim()
    },
    voice: collectVoiceConfigFromForm(),
    hotkeys: {
      toggleVisible: getHotkeyInputValue('toggleVisible'),
      quickChat: getHotkeyInputValue('quickChat'),
      toggleQuiet: getHotkeyInputValue('toggleQuiet'),
      toggleClickThrough: getHotkeyInputValue('toggleClickThrough')
    },
    environment: {
      city: $('env-city').value.trim()
    }
  };
}

$('add-pet-btn').addEventListener('click', () => {
  const existingIds = new Set((config.pets || []).map((p) => p.id));
  let n = (config.pets?.length || 1) + 1;
  while (existingIds.has(`pet_${n}`)) n += 1;
  const defaultSkin = config.pets?.[0]?.skin || 'casual';
  config.pets.push({
    id: `pet_${n}`,
    name: `藤田ことね #${n}`,
    skin: defaultSkin,
    size: 200,
    fixedEnabled: false,
    whisperEnabled: false,
    balanceEnabled: false,
    workStatusEnabled: false,
    whisperPrompt: '',
    position: null
  });
  renderPets();
});

$('save-btn').addEventListener('click', async () => {
  try {
    const saved = await api.saveSettings(collectPatch());
    config = saved;
    renderPets();
    if (saved?.hotkeys) {
      for (const key of HOTKEY_KEYS) {
        if (typeof saved.hotkeys[key] === 'string') {
          setHotkeyInputValue(key, saved.hotkeys[key]);
        }
      }
    }
    setToast('✓ 设置已保存并同步到桌宠！');
    refreshHotkeyStatus().catch(() => {});
    setTimeout(() => { refreshIrodoriStatus().catch(() => {}); }, 250);
  } catch (err) {
    setToast(`× 保存失败：${err?.message || err}`);
  }
});

$('reset-btn').addEventListener('click', async () => {
  const confirmed = window.confirm('确定要恢复默认配置吗？将恢复外观、物理与交互设置为默认，保留你的 API 密钥与本地 Irodori 路径。');
  if (!confirmed) return;
  try {
    config = await api.resetSettings();
    hydrateForm();
    refreshHotkeyStatus().catch(() => {});
    setToast('已恢复默认配置（已保留 API 密钥与本地 Irodori 路径）');
  } catch (err) {
    setToast(`× 重置失败：${err?.message || err}`);
  }
});

$('test-ai-btn').addEventListener('click', async () => {
  const btn = $('test-ai-btn');
  btn.disabled = true;
  $('test-ai-result').textContent = '测试中…';
  try {
    const res = await api.testAiConnection({
      baseUrl: $('ai-base-url').value.trim(),
      apiKey: $('ai-api-key').value.trim(),
      model: $('ai-chat-model').value.trim()
    });
    $('test-ai-result').textContent = res?.ok ? `✓ 连通成功：${res.sample}` : `× ${res?.error || '连接失败'}`;
  } catch (err) {
    $('test-ai-result').textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

$('test-bal-btn').addEventListener('click', async () => {
  const btn = $('test-bal-btn');
  btn.disabled = true;
  $('test-bal-result').textContent = '查询中…';
  try {
    // Do NOT silently save unsaved settings; query using selected provider directly
    const res = await api.queryBalance($('bal-provider').value);
    $('test-bal-result').textContent = res?.bubble || res?.reason || '完成（若刚修改了 Key/URL 请先点右下角保存）';
  } catch (err) {
    $('test-bal-result').textContent = `× ${err?.message || err}`;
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
  out.textContent = `${providerLabel} 合成中…`;
  try {
    const useJapaneseSample = vCfg.provider === 'irodori' || vCfg.voiceName.startsWith('ja-');
    const sampleText = useJapaneseSample
      ? 'あ、プロデューサー！ 世界一可愛いことねちゃんですよぉ♪'
      : '啊，制作人！今天也要好好看着世界第一可爱的我哦！';
    const res = await api.speakText({
      text: sampleText,
      ...vCfg,
      style: vCfg.irodoriStyle
    });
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
      const usedProvider = res?.provider || vCfg.provider;
      out.textContent = res.cached
        ? `✓ 命中缓存播放 (${usedProvider})`
        : `✓ 合成并播放成功 (${usedProvider})`;
    } else {
      out.textContent = '× 未返回有效音频数据';
    }
  } catch (err) {
    out.textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

$('test-weather-btn').addEventListener('click', async () => {
  const btn = $('test-weather-btn');
  btn.disabled = true;
  $('test-weather-result').textContent = '查询天气中…';
  try {
    const res = await api.queryWeather($('env-city').value.trim());
    $('test-weather-result').textContent = res?.bubble || '完成';
  } catch (err) {
    $('test-weather-result').textContent = `× ${err?.message || err}`;
  } finally {
    btn.disabled = false;
  }
});

async function init() {
  setupHotkeyRecorders();
  setupQuietControls();
  const subscribeConfig = typeof api.onConfig === 'function'
    ? api.onConfig
    : (typeof api.onConfigUpdate === 'function' ? api.onConfigUpdate : null);
  subscribeConfig?.((nextCfg) => {
    if (!nextCfg || typeof nextCfg !== 'object') return;
    config = nextCfg;
    syncExternalConfigSwitches(nextCfg);
  });
  api.onQuietState?.((st) => renderQuietState(st));
  api.onAudioStop?.((payload = {}) => {
    if (payload?.exceptChannelId !== 'settings') {
      stopSettingsAudio();
    }
  });
  const data = await api.getSettingsData();
  config = data.config;
  skins = data.skins || [];
  voices = data.voices || [];
  hydrateForm();
  refreshIrodoriStatus().catch(() => {});
  refreshHotkeyStatus().catch(() => {});
  refreshQuietState().catch(() => {});
}

init();
