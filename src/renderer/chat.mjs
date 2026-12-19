import { ACTION_LABELS, DEFAULT_VOICE_VOLUME, FONT_PRESETS, toPerceptualVoiceGain } from '../core/constants.mjs';
import { splitBubbleInnerThought } from '../core/bubble-parser.mjs';

const api = window.kotoneAPI || window.ktnPet;

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_SIDE = 1024;
const COMPRESS_DATAURL_THRESHOLD = 450_000;
const MAX_SESSION_VOICE_META = 60;

const VOICE_RING_SVG = `
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none"></polygon>
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
  </svg>
`;

const I18N = {
  zh: {
    pageTitle: '藤田ことね · HATSUBOSHI TALK',
    headerName: '藤田ことね',
    onlineLabel: '在线',
    whisperBtn: '♪ 碎碎念',
    clearBtn: '清空记录',
    openAiSettings: '✦ 前往配置 AI',
    attachLabel: '已附带图片（发送后一起给ことね看）',
    attachRemove: '移除',
    pickImgTitle: '附加图片 (也可直接 Ctrl+V 粘贴)',
    inputPlaceholder: '和ことね说点什么…（Enter 发送 / 贴图）',
    sendBtn: '发送',
    stopBtn: '■ 停止',
    emptyEyebrow: 'HATSUBOSHI TALK // READY',
    emptyLead: '制作人，今天有什么想和ことね聊的吗？不管是工作吐槽还是摸鱼闲聊，ことね随时都在哦♪',
    starters: ['夸夸我吧！', '今天有点累…', '在干嘛呀？'],
    bannerDisabled: 'AI 对话开关当前处于关闭状态，开启后就能和ことね自由聊天咯♪',
    bannerNoKey: '还没填 AI API Key 呢，配好之后ことね就能随时陪你聊啦♪',
    memoryCutoff: (n) => `最近 ${n} 轮对话记忆`,
    memoryZero: '当前记忆轮数为 0（仅发送本轮输入）',
    deleteRoundTitle: '删除整轮对话（问+答）以保持上下文连贯',
    deleteRound: '× 删除本轮',
    speakTitle: '重播ことね语音',
    innerBadge: '小声',
    copyBtn: '复制',
    copiedBtn: '✓ 已复制',
    actionPerformed: (label) => `（ことね表演了：${label}）`,
    thinking: 'ことね正在认真组织语言…',
    typingStatus: 'ことね正在打字回复中…',
    cancelingStatus: '正在停下来哦…',
    canceledStatus: '已停止生成。',
    imgOnlyErr: '只支持附加图片文件哦～',
    imgTooBig: (mb) => `图片过大（${mb}MB，上限 5MB），换张小一点的给ことね看吧～`,
    imgFail: (msg) => `图片处理失败：${msg}`,
    speakFail: (msg) => `语音合成失败：${msg}`,
    deleteFail: (msg) => `删除失败：${msg}`,
    sendFail: (msg) => `发送失败：${msg}`,
    whisperRunning: '让ことね碎碎念一句…',
    whisperFail: (msg) => `碎碎念失败：${msg}`,
    clearEmpty: '现在还没有聊天记录可以清空哦。',
    clearConfirm: '确定要清空当前对话记录吗？清空后无法恢复哦。',
    clearDone: '已经把刚才的对话记忆清干净啦。',
    clickToZoom: '点击查看大图'
  },
  ja: {
    pageTitle: '藤田ことね · HATSUBOSHI TALK',
    headerName: '藤田ことね',
    onlineLabel: 'オンライン',
    whisperBtn: '♪ ひとりごと',
    clearBtn: '履歴クリア',
    openAiSettings: '✦ AI設定を開く',
    attachLabel: '画像を添付済み（送信するとことねに見せられます）',
    attachRemove: '外す',
    pickImgTitle: '画像を添付（Ctrl+V で貼り付け可）',
    inputPlaceholder: 'ことねに話しかける…（Enter 送信 · Ctrl+V 画像）',
    sendBtn: '送信',
    stopBtn: '■ 停止',
    emptyEyebrow: 'HATSUBOSHI TALK // READY',
    emptyLead: 'プロデューサー、今日ことねとお話しすることありますぅ？ お仕事の愚痴でも息抜きでも、いつでも聞いてあげますよぉ♪',
    starters: ['ほめてほしい！', 'ちょっと疲れたかも…', '今なにしてる？'],
    bannerDisabled: 'AIチャット機能がオフになっています。設定でオンにすると自由にお話しできますよぉ♪',
    bannerNoKey: 'AI API Key が未設定です。設定するとことねと自由におしゃべりできますよぉ♪',
    memoryCutoff: (n) => `直近 ${n} 往復を記憶として送信`,
    memoryZero: '記憶往復数は 0 です（今回の入力のみ送信）',
    deleteRoundTitle: 'この往復（質問＋返答）をまとめて削除',
    deleteRound: '× この往復を削除',
    speakTitle: 'ことねボイスを再生',
    innerBadge: 'こっそり',
    copyBtn: 'コピー',
    copiedBtn: '✓ コピー済',
    actionPerformed: (label) => `（ことねのアクション：${label}）`,
    thinking: 'ことねがお返事考えてますよぉ…',
    typingStatus: 'ことねが入力中…',
    cancelingStatus: 'お返事を止めています…',
    canceledStatus: '生成を停止しました。',
    imgOnlyErr: '画像ファイルだけ添付できますよぉ～',
    imgTooBig: (mb) => `画像が大きすぎます（${mb}MB / 上限 5MB）。もう少し小さめにしてくださいね！`,
    imgFail: (msg) => `画像の処理に失敗しました：${msg}`,
    speakFail: (msg) => `音声合成に失敗しました：${msg}`,
    deleteFail: (msg) => `削除に失敗しました：${msg}`,
    sendFail: (msg) => `送信に失敗しました：${msg}`,
    whisperRunning: 'ことねにひとこと喋ってもらってます…',
    whisperFail: (msg) => `ひとりごと失敗：${msg}`,
    clearEmpty: '消せるチャット履歴はまだありませんよぉ。',
    clearConfirm: 'ことねとのチャット履歴をすべて消去しますか？（元に戻せません）',
    clearDone: 'チャット履歴をすっきり消去しました♪',
    clickToZoom: 'クリックで拡大表示'
  }
};

const els = {
  chatTitle: document.getElementById('chat-title'),
  chatTitleName: document.getElementById('chat-title-name'),
  chatOnlineText: document.getElementById('chat-online-text'),
  whisperBtn: document.getElementById('whisper-btn'),
  clearBtn: document.getElementById('clear-btn'),
  configBanner: document.getElementById('config-banner'),
  configBannerText: document.getElementById('config-banner-text'),
  openAiSettingsBtn: document.getElementById('open-ai-settings-btn'),
  openAiSettingsLabel: document.getElementById('open-ai-settings-label'),
  messages: document.getElementById('messages'),
  attachPreview: document.getElementById('attach-preview'),
  attachThumb: document.getElementById('attach-thumb'),
  attachLabel: document.getElementById('attach-label'),
  attachRemove: document.getElementById('attach-remove'),
  fileInput: document.getElementById('file-input'),
  pickImgBtn: document.getElementById('pick-img-btn'),
  input: document.getElementById('input'),
  stopBtn: document.getElementById('stop-btn'),
  sendBtn: document.getElementById('send-btn'),
  sendBtnLabel: document.getElementById('send-btn-label'),
  status: document.getElementById('status'),
  lightbox: document.getElementById('lightbox'),
  lightboxImg: document.getElementById('lightbox-img')
};

let currentPetId = 'main';
let lang = 'zh';
let memoryRounds = 10;
let pendingImageDataUrl = null;
let busy = false;
let activeStreamRequestId = null;
let activeStreamTextEl = null;
let streamAccumText = '';
let pendingSyncAfterBusy = false;
let currentHistory = [];
let activeChatAudio = null;
let activeSpeakBtn = null;
let chatSpeakSeq = 0;
let initialized = false;
let lastConfig = null;
const sessionVoiceMetaById = new Map(); // bounded fallback cache; persisted jaText/style takes precedence

function t() {
  return I18N[lang === 'ja' ? 'ja' : 'zh'];
}

function formatActionName(actionId) {
  const id = String(actionId || '').trim();
  if (!id) return '';
  return ACTION_LABELS[id]?.[lang] || ACTION_LABELS[id]?.zh || id;
}

function setSessionVoiceMeta(replyId, meta) {
  if (!replyId || !meta) return;
  if (sessionVoiceMetaById.has(replyId)) {
    sessionVoiceMetaById.delete(replyId);
  }
  sessionVoiceMetaById.set(replyId, meta);
  while (sessionVoiceMetaById.size > MAX_SESSION_VOICE_META) {
    const oldestKey = sessionVoiceMetaById.keys().next().value;
    sessionVoiceMetaById.delete(oldestKey);
  }
}

function stripStreamingDirectives(raw) {
  return String(raw || '')
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')
    .replace(/[\[【]\s*(?:MEME|ACTION|JA|STYLE)\s*[:：][^\]】]*(?:[\]】]|$)/gi, '')
    .trim();
}

function autoGrowInput() {
  els.input.style.height = 'auto';
  const scrollH = els.input.scrollHeight;
  const nextH = Math.min(110, Math.max(38, scrollH));
  els.input.style.height = `${nextH}px`;
  els.input.style.overflowY = scrollH > 110 ? 'auto' : 'hidden';
}

function clearActiveSpeakButton(btn = activeSpeakBtn) {
  if (btn) {
    btn.classList.remove('is-playing');
  }
  if (!btn || btn === activeSpeakBtn) {
    activeSpeakBtn = null;
  }
}

function stopChatAudio({ bumpSeq = true } = {}) {
  if (bumpSeq) chatSpeakSeq += 1;
  clearActiveSpeakButton();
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
  if (e.key !== 'Escape') return;
  if (!els.lightbox.hidden) {
    els.lightbox.hidden = true;
    els.lightboxImg.removeAttribute('src');
    return;
  }
  e.preventDefault();
  window.close();
});

window.addEventListener('beforeunload', () => {
  stopChatAudio();
  sessionVoiceMetaById.clear();
  if (activeStreamRequestId) {
    api.chatCancel?.(activeStreamRequestId);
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

function applyLocale() {
  const L = t();
  document.documentElement.lang = lang === 'ja' ? 'ja' : 'zh-CN';
  document.title = L.pageTitle;
  if (els.chatTitleName) els.chatTitleName.textContent = L.headerName;
  if (els.chatOnlineText) els.chatOnlineText.textContent = L.onlineLabel;
  els.whisperBtn.textContent = L.whisperBtn;
  els.clearBtn.textContent = L.clearBtn;
  if (els.openAiSettingsLabel) {
    els.openAiSettingsLabel.textContent = L.openAiSettings;
  } else {
    els.openAiSettingsBtn.textContent = L.openAiSettings;
  }
  els.attachLabel.textContent = L.attachLabel;
  els.attachRemove.textContent = L.attachRemove;
  els.pickImgBtn.title = L.pickImgTitle;
  els.input.placeholder = L.inputPlaceholder;
  if (els.sendBtnLabel) {
    els.sendBtnLabel.textContent = L.sendBtn;
  } else {
    els.sendBtn.textContent = L.sendBtn;
  }
  els.stopBtn.textContent = L.stopBtn;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read-failed'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('decode-failed'));
    img.src = src;
  });
}

async function compressDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    throw new Error('invalid-image');
  }
  const img = await loadImageElement(dataUrl);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return dataUrl;

  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));

  if (scale >= 1 && dataUrl.length <= COMPRESS_DATAURL_THRESHOLD) {
    return dataUrl;
  }

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return dataUrl;
  ctx.drawImage(img, 0, 0, outW, outH);

  let compressed = canvas.toDataURL('image/webp', 0.84);
  if (!compressed.startsWith('data:image/webp')) {
    compressed = canvas.toDataURL('image/jpeg', 0.84);
  }
  return compressed.length < dataUrl.length ? compressed : dataUrl;
}

async function handleImageFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    setStatus(t().imgOnlyErr);
    return;
  }
  if (file.size > MAX_IMAGE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    setStatus(t().imgTooBig(mb));
    return;
  }
  try {
    const raw = await readFileAsDataUrl(file);
    const compressed = await compressDataUrl(raw);
    setAttachment(compressed);
    setStatus('');
  } catch (err) {
    setStatus(t().imgFail(err?.message || err));
  }
}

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

function buildMemoryDivider(labelText) {
  const div = document.createElement('div');
  div.className = 'memory-divider';
  const leftStar = document.createElement('span');
  leftStar.className = 'mem-star';
  leftStar.textContent = '• ✦';
  const textSpan = document.createElement('span');
  textSpan.textContent = labelText;
  const rightStar = document.createElement('span');
  rightStar.className = 'mem-star';
  rightStar.textContent = '✦ •';
  div.append(leftStar, textSpan, rightStar);
  return div;
}

function buildMessageBox(item) {
  const L = t();
  const isAssistant = item.role === 'assistant';
  const row = document.createElement('div');
  row.className = `msg-row ${isAssistant ? 'is-assistant' : 'is-user'}`;

  if (isAssistant) {
    const avatar = document.createElement('img');
    avatar.className = 'msg-avatar';
    avatar.src = './assets/gakumas/fktn-sd-avatar.webp';
    avatar.alt = 'ことね';
    row.appendChild(avatar);
  }

  const box = document.createElement('div');
  box.className = `msg ${item.role}${item.pending ? ' pending' : ''}`;

  const textEl = document.createElement('div');
  textEl.className = `msg-text${item.thinking ? ' is-thinking' : ''}`;

  let innerThought = null;
  if (item.text) {
    if (isAssistant && !item.pending) {
      const split = splitBubbleInnerThought(item.text, item.inner);
      textEl.textContent = split.main || item.text;
      innerThought = split.inner;
    } else {
      textEl.textContent = item.text;
    }
    box.appendChild(textEl);
  } else if (!item.imageDataUrl && item.action) {
    textEl.textContent = L.actionPerformed(formatActionName(item.action));
    box.appendChild(textEl);
  }

  if (item.streamingTarget) {
    activeStreamTextEl = textEl;
    const caret = document.createElement('span');
    caret.className = 'stream-caret';
    textEl.appendChild(caret);
  }

  if (innerThought) {
    const divider = document.createElement('div');
    divider.className = 'gk-sparkle-divider msg-inner-divider';
    divider.setAttribute('aria-hidden', 'true');
    const star = document.createElement('span');
    star.className = 'gk-star';
    star.textContent = '✦';
    divider.appendChild(star);
    box.appendChild(divider);

    const innerEl = document.createElement('div');
    innerEl.className = 'msg-inner';
    const badge = document.createElement('span');
    badge.className = 'msg-inner-badge';
    badge.textContent = L.innerBadge;
    innerEl.appendChild(badge);
    innerEl.appendChild(document.createTextNode(innerThought));
    box.appendChild(innerEl);
  }

  if (item.imageDataUrl) {
    const img = document.createElement('img');
    img.className = 'attach';
    img.src = item.imageDataUrl;
    img.title = L.clickToZoom;
    img.addEventListener('click', () => openLightbox(item.imageDataUrl));
    box.appendChild(img);
  }

  if (!item.pending) {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const ts = item.ts ? new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

    if (isAssistant && item.text && item.text.trim()) {
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'speak-btn gk-voice-ring';
      speakBtn.title = L.speakTitle;
      speakBtn.setAttribute('aria-label', L.speakTitle);
      speakBtn.innerHTML = VOICE_RING_SVG;
      speakBtn.addEventListener('click', async () => {
        speakBtn.disabled = true;
        const mySeq = ++chatSpeakSeq;
        try {
          stopChatAudio({ bumpSeq: false });
          const voiceMeta = item.id ? sessionVoiceMetaById.get(item.id) : null;
          // Persisted jaText & style from chat-memory.json work across reloads and quick-chat handoffs
          const resolvedJaText = item.jaText || voiceMeta?.jaText || undefined;
          const resolvedStyle = item.style || voiceMeta?.style || undefined;
          const res = await api.speakText({
            text: item.text,
            jaText: resolvedJaText,
            style: resolvedStyle,
            mood: item.action || undefined
          });
          if (mySeq !== chatSpeakSeq) return;
          if (res?.quiet) {
            setStatus(lang === 'ja' ? '通知オフ中のため音声をミュートしています' : '免打扰模式已开启，已静音');
            return;
          }
          const src = res?.audioDataUrl || res?.dataUrl;
          if (src) {
            api.claimAudioChannel?.('chat');
            const audio = new Audio(src);
            const vol = Number(res?.volume);
            audio.volume = toPerceptualVoiceGain(Number.isFinite(vol) ? vol : DEFAULT_VOICE_VOLUME);
            activeChatAudio = audio;
            activeSpeakBtn = speakBtn;
            speakBtn.classList.add('is-playing');
            const onFinish = () => {
              if (activeChatAudio === audio) activeChatAudio = null;
              clearActiveSpeakButton(speakBtn);
            };
            audio.addEventListener('ended', onFinish, { once: true });
            audio.addEventListener('error', onFinish, { once: true });
            await audio.play();
          }
        } catch (err) {
          clearActiveSpeakButton(speakBtn);
          if (mySeq === chatSpeakSeq) {
            setStatus(t().speakFail(err?.message || err));
          }
        } finally {
          speakBtn.disabled = false;
        }
      });
      meta.appendChild(speakBtn);
    }

    if (item.action) {
      const actionTag = document.createElement('span');
      actionTag.className = 'msg-action-tag';
      actionTag.textContent = `✦ ${formatActionName(item.action)}`;
      meta.appendChild(actionTag);
    }

    if (ts) {
      const timeSpan = document.createElement('span');
      timeSpan.className = 'msg-time';
      timeSpan.textContent = ts;
      meta.appendChild(timeSpan);
    }

    if (isAssistant && item.text && item.text.trim()) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'copy-btn';
      copyBtn.textContent = L.copyBtn;
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(item.text);
          copyBtn.textContent = t().copiedBtn;
          setTimeout(() => { copyBtn.textContent = t().copyBtn; }, 1400);
        } catch {
          // Ignore clipboard permission errors
        }
      });
      meta.appendChild(copyBtn);
    }

    if (meta.childNodes.length > 0) {
      box.appendChild(meta);
    }
  }

  row.appendChild(box);
  return row;
}

function renderHistory(history, { optimistic = null } = {}) {
  const L = t();
  currentHistory = Array.isArray(history) ? history : [];
  const items = optimistic ? [...currentHistory, ...optimistic] : currentHistory;
  activeStreamTextEl = null;
  els.messages.innerHTML = '';

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const hero = document.createElement('div');
    hero.className = 'empty-hero';
    const stamp = document.createElement('img');
    stamp.className = 'empty-stamp';
    stamp.src = './assets/gakumas/fktn-stamp-casual.webp';
    stamp.alt = 'ことね';
    const sign = document.createElement('div');
    sign.className = 'empty-sign gk-sign-mask';
    sign.setAttribute('aria-hidden', 'true');
    hero.append(stamp, sign);
    empty.appendChild(hero);

    const eyebrow = document.createElement('div');
    eyebrow.className = 'gk-eyebrow empty-eyebrow';
    eyebrow.textContent = L.emptyEyebrow;
    empty.appendChild(eyebrow);

    const lead = document.createElement('div');
    lead.className = 'empty-lead';
    lead.textContent = L.emptyLead;
    empty.appendChild(lead);

    const chips = document.createElement('div');
    chips.className = 'starter-chips';
    for (const starter of L.starters) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'gk-commu-chip starter-chip';
      const label = document.createElement('span');
      label.className = 'starter-label';
      label.textContent = starter;
      const arrow = document.createElement('span');
      arrow.className = 'gk-chip-arrow';
      arrow.textContent = '>>';
      chip.append(label, arrow);
      chip.addEventListener('click', () => {
        if (busy) return;
        els.input.value = starter;
        autoGrowInput();
        els.input.focus();
        sendMessage();
      });
      chips.appendChild(chip);
    }
    empty.appendChild(chips);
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
      els.messages.appendChild(buildMemoryDivider(L.memoryCutoff(memoryRounds)));
    }

    const roundEl = document.createElement('div');
    roundEl.className = 'msg-round';

    for (const entry of round.entries) {
      roundEl.appendChild(buildMessageBox(entry));
    }

    if (roundIdx < persistedRounds.length) {
      const actions = document.createElement('div');
      actions.className = 'round-actions';
      const delRoundBtn = document.createElement('button');
      delRoundBtn.type = 'button';
      delRoundBtn.className = 'del-round-btn';
      delRoundBtn.title = L.deleteRoundTitle;
      delRoundBtn.textContent = L.deleteRound;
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
          setStatus(t().deleteFail(err?.message || err));
        }
      });
      actions.appendChild(delRoundBtn);
      roundEl.appendChild(actions);
    }

    els.messages.appendChild(roundEl);
  });

  if (memoryRounds === 0 && allRounds.length > 0) {
    els.messages.appendChild(buildMemoryDivider(L.memoryZero));
  }

  els.messages.scrollTop = els.messages.scrollHeight;
}

async function loadHistory() {
  const hist = await api.getChatHistory(currentPetId);
  renderHistory(hist);
}

function updateConfigBanner(cfg) {
  if (!els.configBanner || !els.configBannerText) return;
  const L = t();
  if (!cfg?.ai?.enabled) {
    els.configBannerText.textContent = L.bannerDisabled;
    els.configBanner.hidden = false;
  } else if (!cfg?.ai?.apiKey) {
    els.configBannerText.textContent = L.bannerNoKey;
    els.configBanner.hidden = false;
  } else {
    els.configBannerText.textContent = '';
    els.configBanner.hidden = true;
  }
}

function applyConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return;
  lastConfig = cfg;

  lang = cfg.language === 'ja' ? 'ja' : 'zh';
  const fontFamily = FONT_PRESETS[cfg.font?.family] || FONT_PRESETS.clean;
  document.documentElement.style.setProperty('--chat-font', fontFamily);
  applyLocale();

  const rawRounds = Number(cfg.ai?.chatMemoryRounds);
  memoryRounds = Number.isFinite(rawRounds) ? Math.max(0, Math.round(rawRounds)) : 10;

  if (activeChatAudio) {
    const vEnabled = cfg.voice?.enabled !== false;
    const vol = Number.isFinite(Number(cfg.voice?.volume)) ? Math.max(0, Math.min(1, Number(cfg.voice.volume))) : DEFAULT_VOICE_VOLUME;
    if (!vEnabled || vol <= 0) {
      stopChatAudio();
    } else {
      activeChatAudio.volume = toPerceptualVoiceGain(vol);
    }
  }

  updateConfigBanner(cfg);

  if (initialized && !busy) {
    renderHistory(currentHistory);
  }
}

function updateStreamingPreview(delta, fullText) {
  if (!activeStreamTextEl) return;
  if (typeof fullText === 'string') {
    streamAccumText = fullText;
  } else if (typeof delta === 'string') {
    streamAccumText += delta;
  }
  const clean = stripStreamingDirectives(streamAccumText);
  activeStreamTextEl.classList.remove('is-thinking');
  activeStreamTextEl.textContent = clean || t().thinking;
  const caret = document.createElement('span');
  caret.className = 'stream-caret';
  activeStreamTextEl.appendChild(caret);
  els.messages.scrollTop = els.messages.scrollHeight;
}

async function sendMessage() {
  if (busy) return;
  const text = els.input.value.trim();
  if (!text && !pendingImageDataUrl) return;

  busy = true;
  pendingSyncAfterBusy = false;
  streamAccumText = '';
  const useStream = typeof api.chatSendStream === 'function';
  const requestId = useStream ? `cs_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : null;
  activeStreamRequestId = requestId;

  els.sendBtn.disabled = true;
  els.input.disabled = true;
  els.pickImgBtn.disabled = true;
  els.attachRemove.disabled = true;
  if (useStream) {
    els.stopBtn.hidden = false;
    els.stopBtn.disabled = false;
  }
  setStatus(t().typingStatus);
  const img = pendingImageDataUrl;

  renderHistory(currentHistory, {
    optimistic: [
      { role: 'user', text: text || '[图片]', imageDataUrl: img || undefined, pending: true },
      { role: 'assistant', text: t().thinking, pending: true, thinking: true, streamingTarget: useStream }
    ]
  });

  try {
    const res = useStream
      ? await api.chatSendStream({ petId: currentPetId, text, imageDataUrl: img, requestId })
      : await api.sendChat({ petId: currentPetId, text, imageDataUrl: img });

    if (res?.error) {
      setStatus(res.aborted ? t().canceledStatus : res.error);
      renderHistory(currentHistory);
    } else {
      els.input.value = '';
      autoGrowInput();
      setAttachment(null);
      setStatus(res?.aborted ? t().canceledStatus : '');
      const replyId = res?.reply?.id;
      const jaText = res?.reply?.jaText || res?.jaText || null;
      const style = res?.reply?.style || res?.style || null;
      if (replyId && (jaText || style)) {
        setSessionVoiceMeta(replyId, { jaText, style });
      }
      renderHistory(res?.history || currentHistory);
    }
  } catch (err) {
    setStatus(t().sendFail(err?.message || err));
    renderHistory(currentHistory);
  } finally {
    busy = false;
    activeStreamRequestId = null;
    activeStreamTextEl = null;
    streamAccumText = '';
    els.stopBtn.hidden = true;
    els.sendBtn.disabled = false;
    els.input.disabled = false;
    els.pickImgBtn.disabled = false;
    els.attachRemove.disabled = false;
    if (pendingSyncAfterBusy) {
      pendingSyncAfterBusy = false;
      loadHistory().catch(() => {});
    }
    els.input.focus();
  }
}

els.sendBtn.addEventListener('click', sendMessage);
els.stopBtn.addEventListener('click', () => {
  if (!activeStreamRequestId) return;
  els.stopBtn.disabled = true;
  setStatus(t().cancelingStatus);
  api.chatCancel?.(activeStreamRequestId);
});

els.openAiSettingsBtn.addEventListener('click', () => {
  if (typeof api.openSettingsTab === 'function') {
    api.openSettingsTab('ai');
  } else {
    api.openSettingsWindow?.();
  }
});

els.input.addEventListener('input', autoGrowInput);
els.input.addEventListener('compositionstart', () => {
  isComposing = true;
});
els.input.addEventListener('compositionend', () => {
  isComposing = false;
  lastCompositionEndTs = Date.now();
});
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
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
  setStatus(t().whisperRunning);
  try {
    const res = await api.triggerWhisper(currentPetId);
    setStatus(res?.text ? `ことね：${res.text}` : '');
  } catch (err) {
    setStatus(t().whisperFail(err?.message || err));
  }
});

els.clearBtn.addEventListener('click', async () => {
  if (currentHistory.length === 0) {
    setStatus(t().clearEmpty);
    return;
  }
  const confirmed = window.confirm(t().clearConfirm);
  if (!confirmed) return;
  sessionVoiceMetaById.clear();
  const hist = await api.clearChat(currentPetId, null);
  renderHistory(hist);
  setStatus(t().clearDone);
});

// Register IPC listeners BEFORE any async IPC calls so first-open attach-image & config updates are never missed
if (typeof api.onAttachImage === 'function') {
  api.onAttachImage(async ({ imageDataUrl } = {}) => {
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

if (typeof api.onChatStreamChunk === 'function') {
  api.onChatStreamChunk((payload = {}) => {
    if (!activeStreamRequestId || payload.requestId !== activeStreamRequestId) return;
    if (payload.petId && payload.petId !== currentPetId) return;
    updateStreamingPreview(payload.delta, payload.fullText ?? payload.text);
  });
}

if (typeof api.onChatHistoryUpdated === 'function') {
  api.onChatHistoryUpdated((payload = {}) => {
    if (payload?.petId && payload.petId !== currentPetId) return;
    if (busy) {
      pendingSyncAfterBusy = true;
      return;
    }
    if (Array.isArray(payload?.history)) {
      renderHistory(payload.history);
    } else {
      loadHistory().catch(() => {});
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
  applyLocale();
  const data = await api.getSettingsData();
  applyConfig(data?.config);
  initialized = true;
  await loadHistory();
  autoGrowInput();
}

init();
