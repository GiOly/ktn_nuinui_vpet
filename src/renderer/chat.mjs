const api = window.kotoneAPI;

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_SIDE = 1024;
const COMPRESS_DATAURL_THRESHOLD = 450_000;

const els = {
  petSelect: document.getElementById('pet-select'),
  whisperBtn: document.getElementById('whisper-btn'),
  clearBtn: document.getElementById('clear-btn'),
  configBanner: document.getElementById('config-banner'),
  messages: document.getElementById('messages'),
  attachPreview: document.getElementById('attach-preview'),
  attachThumb: document.getElementById('attach-thumb'),
  attachRemove: document.getElementById('attach-remove'),
  fileInput: document.getElementById('file-input'),
  pickImgBtn: document.getElementById('pick-img-btn'),
  input: document.getElementById('input'),
  sendBtn: document.getElementById('send-btn'),
  status: document.getElementById('status'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img')
};

let currentPetId = new URLSearchParams(location.search).get('pet') || 'main';
let memoryRounds = 10;
let pendingImageDataUrl = null;
let busy = false;
let currentHistory = [];
let activeChatAudio = null;
let chatSpeakSeq = 0;
let initialized = false;
const sessionVoiceMetaById = new Map(); // msgId -> { jaText, style } (session-only, never persisted to chat-memory.json)

function stopChatAudio({ bumpSeq = true } = {}) {
  if (bumpSeq) chatSpeakSeq += 1;
  if (activeChatAudio) {
    const a = activeChatAudio;
    activeChatAudio = null;
    try {
      a.pause();
      a.removeAttribute('src');
    } catch {
      // Ignore
    }
  }
}

// IME composition state guards (prevents Chinese/Japanese IME Enter confirmation from auto-sending)
let isComposing = false;
let lastCompositionEndTs = 0;

function openLightbox(src) {
  if (!src) return;
  els.lightboxImg.src = src;
  els.lightbox.hidden = false;
}
els.lightbox.addEventListener('click', () => {
  els.lightbox.hidden = true;
  els.lightboxImg.removeAttribute('src');
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.lightbox.hidden) {
    els.lightbox.hidden = true;
    els.lightboxImg.removeAttribute('src');
  }
});

function setStatus(msg) {
  els.status.textContent = msg || '';
}

function setAttachment(dataUrl) {
  pendingImageDataUrl = dataUrl || null;
  els.attachPreview.hidden = !pendingImageDataUrl;
  if (pendingImageDataUrl) {
    els.attachThumb.src = pendingImageDataUrl;
  } else {
    els.attachThumb.removeAttribute('src');
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法解码该图片'));
    img.src = src;
  });
}

async function compressDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    throw new Error('无效的图片格式');
  }
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return dataUrl;

  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));

  // If already within size bounds and compact enough, keep original
  if (scale >= 1 && dataUrl.length <= COMPRESS_DATAURL_THRESHOLD) {
    return dataUrl;
  }

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return dataUrl;
  ctx.drawImage(img, 0, 0, outW, outH);

  // Prefer WebP (smaller + preserves alpha), fallback to JPEG if WebP unsupported
  let compressed = canvas.toDataURL('image/webp', 0.84);
  if (!compressed.startsWith('data:image/webp')) {
    compressed = canvas.toDataURL('image/jpeg', 0.84);
  }
  return compressed.length < dataUrl.length ? compressed : dataUrl;
}

async function handleImageFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    setStatus('只支持附加图片文件哦～');
    return;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    setStatus(`图片过大（${mb}MB，上限 5MB），请换一张小一点的图片哦～`);
    return;
  }
  try {
    const raw = await readFileAsDataUrl(file);
    const compressed = await compressDataUrl(raw);
    setAttachment(compressed);
    setStatus('');
  } catch (err) {
    setStatus(`图片处理失败：${err?.message || err}`);
  }
}

/**
 * Groups flat history array into conversation rounds matching ai-service.mjs:
 * a `user` entry followed immediately by an `assistant` entry forms 1 round;
 * otherwise a standalone entry forms its own 1-entry round.
 */
function groupIntoRounds(list) {
  const rounds = [];
  let i = 0;
  while (i < list.length) {
    const cur = list[i];
    const next = list[i + 1];
    if (cur?.role === 'user' && next?.role === 'assistant') {
      rounds.push({ entries: [cur, next] });
      i += 2;
    } else {
      rounds.push({ entries: [cur] });
      i += 1;
    }
  }
  return rounds;
}

function buildMessageBox(item) {
  const box = document.createElement('div');
  box.className = `msg ${item.role}${item.pending ? ' pending' : ''}`;

  if (item.text) {
    const textEl = document.createElement('div');
    textEl.className = 'msg-text';
    textEl.textContent = item.text;
    box.appendChild(textEl);
  } else if (!item.imageDataUrl && !item.memeUrl && item.action) {
    const textEl = document.createElement('div');
    textEl.className = 'msg-text';
    textEl.textContent = `（表演了动作：${item.action}）`;
    box.appendChild(textEl);
  }

  if (item.imageDataUrl) {
    const img = document.createElement('img');
    img.className = 'attach';
    img.src = item.imageDataUrl;
    img.title = '点击查看大图';
    img.addEventListener('click', () => openLightbox(item.imageDataUrl));
    box.appendChild(img);
  }
  if (item.memeUrl) {
    const img = document.createElement('img');
    img.className = 'meme';
    img.src = item.memeUrl;
    img.title = (item.meme ? `${item.meme}（点击查看大图）` : '点击查看大图');
    img.addEventListener('click', () => openLightbox(item.memeUrl));
    box.appendChild(img);
  }

  if (!item.pending) {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const ts = item.ts ? new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const timeSpan = document.createElement('span');
    timeSpan.textContent = ts + (item.action ? ` · 动作:${item.action}` : '');
    meta.appendChild(timeSpan);

    if (item.role === 'assistant' && item.text && item.text.trim()) {
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'speak-btn';
      speakBtn.textContent = '🔊 朗读';
      speakBtn.addEventListener('click', async () => {
        speakBtn.disabled = true;
        const mySeq = ++chatSpeakSeq;
        try {
          stopChatAudio({ bumpSeq: false });
          const voiceMeta = item.id ? sessionVoiceMetaById.get(item.id) : null;
          const res = await api.speakText({
            text: item.text,
            jaText: voiceMeta?.jaText || item.jaText || undefined,
            style: voiceMeta?.style || item.style || undefined,
            mood: item.action || undefined
          });
          if (mySeq !== chatSpeakSeq) return;
          const src = res?.audioDataUrl || res?.dataUrl;
          if (src) {
            api.claimAudioChannel?.('chat');
            const audio = new Audio(src);
            const vol = Number(res?.volume);
            audio.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 0.85;
            activeChatAudio = audio;
            audio.addEventListener('ended', () => { if (activeChatAudio === audio) activeChatAudio = null; }, { once: true });
            audio.addEventListener('error', () => { if (activeChatAudio === audio) activeChatAudio = null; }, { once: true });
            await audio.play();
          }
        } catch (err) {
          if (mySeq === chatSpeakSeq) {
            setStatus(`语音合成失败：${err?.message || err}`);
          }
        } finally {
          speakBtn.disabled = false;
        }
      });
      meta.appendChild(speakBtn);
    }

    box.appendChild(meta);
  }

  return box;
}

function renderHistory(history, { optimistic = null } = {}) {
  currentHistory = Array.isArray(history) ? history : [];
  const items = optimistic ? [...currentHistory, ...optimistic] : currentHistory;
  els.messages.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'memory-divider';
    empty.textContent = '还没有聊天记录，先和ことね打个招呼吧♪';
    els.messages.appendChild(empty);
    return;
  }

  const persistedRounds = groupIntoRounds(currentHistory);
  const optimisticRounds = optimistic ? groupIntoRounds(optimistic) : [];
  const allRounds = [...persistedRounds, ...optimisticRounds];

  const cutoffRoundIdx = memoryRounds > 0
    ? Math.max(0, allRounds.length - memoryRounds)
    : allRounds.length;

  allRounds.forEach((round, roundIdx) => {
    if (memoryRounds > 0 && roundIdx === cutoffRoundIdx && cutoffRoundIdx > 0) {
      const div = document.createElement('div');
      div.className = 'memory-divider';
      div.textContent = `以下最近 ${memoryRounds} 轮将作为对话记忆发送给模型`;
      els.messages.appendChild(div);
    }

    const roundEl = document.createElement('div');
    roundEl.className = 'msg-round';

    for (const entry of round.entries) {
      roundEl.appendChild(buildMessageBox(entry));
    }

    // Only persisted rounds get a paired round-delete button
    if (roundIdx < persistedRounds.length) {
      const actions = document.createElement('div');
      actions.className = 'round-actions';
      const delRoundBtn = document.createElement('button');
      delRoundBtn.type = 'button';
      delRoundBtn.className = 'del-round-btn';
      delRoundBtn.title = '删除整轮对话（问+答）以保持上下文连贯';
      delRoundBtn.textContent = '× 删除本轮';
      delRoundBtn.addEventListener('click', async () => {
        if (busy) return;
        try {
          let hist;
          if (typeof api.deleteChatRound === 'function') {
            hist = await api.deleteChatRound(currentPetId, roundIdx);
          } else {
            const ids = round.entries.map((e) => e.id).filter(Boolean);
            hist = await api.clearChat(currentPetId, ids);
          }
          renderHistory(hist);
        } catch (err) {
          setStatus(`删除失败：${err?.message || err}`);
        }
      });
      actions.appendChild(delRoundBtn);
      roundEl.appendChild(actions);
    }

    els.messages.appendChild(roundEl);
  });

  if (memoryRounds === 0 && allRounds.length > 0) {
    const div = document.createElement('div');
    div.className = 'memory-divider';
    div.textContent = '当前记忆轮数为 0（不携带历史记录，仅发送本轮输入）';
    els.messages.appendChild(div);
  }

  els.messages.scrollTop = els.messages.scrollHeight;
}

async function loadHistory() {
  const hist = await api.getChatHistory(currentPetId);
  renderHistory(hist);
}

function applyConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;

  const rawRounds = Number(cfg.ai?.chatMemoryRounds);
  memoryRounds = Number.isFinite(rawRounds) ? Math.max(0, Math.round(rawRounds)) : 10;

  const pets = Array.isArray(cfg.pets) && cfg.pets.length > 0 ? cfg.pets : [{ id: 'main', name: '藤田ことね' }];
  const prevPetId = currentPetId;
  const stillExists = pets.some((p) => p.id === currentPetId);
  if (!stillExists) {
    currentPetId = pets[0].id;
  }

  els.petSelect.innerHTML = '';
  for (const pet of pets) {
    const opt = document.createElement('option');
    opt.value = pet.id;
    opt.textContent = `${pet.name} (${pet.id})`;
    if (pet.id === currentPetId) opt.selected = true;
    els.petSelect.appendChild(opt);
  }

  if (els.configBanner) {
    if (!cfg.ai?.enabled) {
      els.configBanner.textContent = '提示：AI 对话开关当前处于关闭状态，请在「设置 → AI 对话与余额」中勾选启用。';
      els.configBanner.hidden = false;
    } else if (!cfg.ai?.apiKey) {
      els.configBanner.textContent = '提示：尚未配置 AI API Key，请先在「设置 → AI 对话与余额」中填写后开启自由对话。';
      els.configBanner.hidden = false;
    } else {
      els.configBanner.textContent = '';
      els.configBanner.hidden = true;
    }
  }

  if (initialized) {
    if (prevPetId !== currentPetId) {
      loadHistory().catch(() => {});
    } else {
      renderHistory(currentHistory);
    }
  }
}

async function sendMessage() {
  if (busy) return;
  const text = els.input.value.trim();
  if (!text && !pendingImageDataUrl) return;

  busy = true;
  els.sendBtn.disabled = true;
  els.input.disabled = true;
  els.pickImgBtn.disabled = true;
  els.attachRemove.disabled = true;
  setStatus('ことね正在打字回复中…');
  const img = pendingImageDataUrl;

  renderHistory(currentHistory, {
    optimistic: [
      { role: 'user', text: text || '[图片]', imageDataUrl: img || undefined, pending: true },
      { role: 'assistant', text: 'ことね正在认真回复中…', pending: true }
    ]
  });

  try {
    const res = await api.sendChat({ petId: currentPetId, text, imageDataUrl: img });
    if (res?.error) {
      setStatus(res.error);
      renderHistory(currentHistory);
    } else {
      els.input.value = '';
      setAttachment(null);
      setStatus('');
      const replyId = res?.reply?.id;
      const jaText = res?.reply?.jaText || res?.jaText || null;
      const style = res?.reply?.style || res?.style || null;
      if (replyId && (jaText || style)) {
        sessionVoiceMetaById.set(replyId, { jaText, style });
      }
      renderHistory(res.history);
    }
  } catch (err) {
    setStatus(`发送失败：${err?.message || err}`);
    renderHistory(currentHistory);
  } finally {
    busy = false;
    els.sendBtn.disabled = false;
    els.input.disabled = false;
    els.pickImgBtn.disabled = false;
    els.attachRemove.disabled = false;
    els.input.focus();
  }
}

els.sendBtn.addEventListener('click', sendMessage);

els.input.addEventListener('compositionstart', () => {
  isComposing = true;
});
els.input.addEventListener('compositionend', () => {
  isComposing = false;
  lastCompositionEndTs = Date.now();
});
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    // Guard Chinese/Japanese IME candidate selection Enter
    if (e.isComposing || isComposing || e.keyCode === 229 || (Date.now() - lastCompositionEndTs < 40)) {
      return;
    }
    e.preventDefault();
    sendMessage();
  }
});

// Paste image (Ctrl+V)
window.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items || [];
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const file = it.getAsFile();
      if (!file) continue;
      handleImageFile(file);
      break;
    }
  }
});

els.pickImgBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files?.[0];
  els.fileInput.value = '';
  if (!file) return;
  handleImageFile(file);
});
els.attachRemove.addEventListener('click', () => setAttachment(null));

els.whisperBtn.addEventListener('click', async () => {
  setStatus('让ことね碎碎念一句…');
  try {
    const res = await api.triggerWhisper(currentPetId);
    setStatus(res?.text ? `ことね：${res.text}` : '');
  } catch (err) {
    setStatus(`碎碎念失败：${err?.message || err}`);
  }
});

els.clearBtn.addEventListener('click', async () => {
  if (currentHistory.length === 0) {
    setStatus('当前没有可清空的聊天记录。');
    return;
  }
  const confirmed = window.confirm('确定要清空当前宠物的全部对话记录吗？清空后无法恢复。');
  if (!confirmed) return;
  const hist = await api.clearChat(currentPetId, null);
  renderHistory(hist);
  setStatus('已清空当前宠物的对话记忆。');
});

els.petSelect.addEventListener('change', () => {
  currentPetId = els.petSelect.value;
  loadHistory();
});

// Register IPC listeners BEFORE any async IPC calls so first-open attach-image & config updates are never missed!
if (typeof api.onAttachImage === 'function') {
  api.onAttachImage(async ({ petId, imageDataUrl } = {}) => {
    if (petId && petId !== currentPetId) {
      currentPetId = petId;
      if (els.petSelect.querySelector(`option[value="${CSS.escape(petId)}"]`)) {
        els.petSelect.value = petId;
      }
      if (initialized) {
        loadHistory().catch(() => {});
      }
    }
    if (imageDataUrl) {
      try {
        const compressed = await compressDataUrl(imageDataUrl);
        setAttachment(compressed);
      } catch {
        setAttachment(imageDataUrl);
      }
      els.input.focus();
    }
  });
}

const registerConfigListener = typeof api.onConfig === 'function'
  ? api.onConfig
  : (typeof api.onConfigUpdate === 'function' ? api.onConfigUpdate : null);

if (registerConfigListener) {
  registerConfigListener((cfg) => applyConfig(cfg));
}

if (typeof api.onAudioStop === 'function') {
  api.onAudioStop((payload = {}) => {
    if (payload?.exceptChannelId !== 'chat') {
      stopChatAudio();
    }
  });
}

// Notify main process that listeners are armed so buffered attach-image can flush immediately
api.notifyChatReady?.();

async function init() {
  const data = await api.getSettingsData();
  applyConfig(data?.config);
  initialized = true;
  await loadHistory();
}

init();
