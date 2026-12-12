/**
 * Inline Floating Quick-Chat Popup (Gakumas Commu Mini Contact Card):
 *   - Anchors right next to Kotone inside her local transparent window
 *   - Top bar: circular casual SD avatar + `KOTONE // QUICK` Barlow Condensed eyebrow + expand/close
 *   - Unconfigured AI state: two `.gk-commu-chip` choice pills (`✦ 前往配置 AI 密钥 >>` / `♪ 先听一句碎碎念`)
 *   - Enter sends (IME-safe with 40ms post-compositionend guard) & IMMEDIATELY clears and dismisses
 *     so the main process / pet bubble takes over with `work_thinking` animation + reply/error feedback
 *     (never freezes popup or swallows errors on window blur!)
 *   - Supports Ctrl+V image paste, file attach button (`keepFocusable` lock), and drag-and-drop image pre-attach
 */

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1024;
const COMPRESS_DATAURL_THRESHOLD = 450_000;

export function createQuickChat({
  container,
  api: passedApi,
  petId = 'main',
  onVisibilityChange,
  onLayoutChange,
  onFocusRequest,
  onSubmitStart,
  onSubmitError
}) {
  const api = passedApi || window.kotoneAPI || window.ktnPet;

  let open = false;
  let sending = false;
  let composing = false;
  let lastCompositionEndTs = 0;
  let pickingFile = false;
  let lang = 'zh';
  let petName = 'ことね';
  let aiReady = true;
  let pendingImage = null;

  container.innerHTML = `
    <div class="quick-chat">
      <div class="qc-header">
        <div class="qc-brand">
          <img class="qc-avatar" src="./assets/gakumas/fktn-sd-avatar.webp" alt="ことね" />
          <div class="qc-title">
            <span class="qc-eyebrow gk-eyebrow">KOTONE // QUICK</span>
            <span class="qc-name"></span>
          </div>
        </div>
        <div class="qc-actions">
          <button type="button" class="qc-btn qc-expand" title="打开完整聊天记录">记录↗</button>
          <button type="button" class="qc-btn qc-close" title="关闭 (Esc)" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="qc-offline-bar" hidden>
        <div class="qc-offline-hint"></div>
        <div class="qc-offline-actions">
          <button type="button" class="gk-commu-chip qc-setup-ai qc-chip-primary">
            <span class="qc-chip-label">✦ 前往配置 AI 密钥</span>
            <span class="gk-chip-arrow">&gt;&gt;</span>
          </button>
          <button type="button" class="gk-commu-chip qc-act-whisper">
            <span class="qc-chip-label">♪ 先听一句碎碎念</span>
            <span class="gk-chip-arrow">&gt;&gt;</span>
          </button>
        </div>
      </div>
      <div class="qc-img-bar" hidden>
        <img class="qc-img-thumb" alt="preview" />
        <span class="qc-img-label">已附带图片</span>
        <button type="button" class="qc-img-clear" title="移除图片" aria-label="移除图片">×</button>
      </div>
      <div class="qc-row">
        <button type="button" class="qc-attach" title="附加图片" aria-label="附加图片">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </button>
        <input type="file" class="qc-file" accept="image/*" hidden />
        <textarea class="qc-input" rows="1" maxlength="1000" placeholder="和ことね说点什么… (Enter发送)"></textarea>
        <button type="button" class="qc-send">发送</button>
      </div>
      <div class="qc-error" hidden></div>
    </div>
  `;

  const nameEl = container.querySelector('.qc-name');
  const expandBtn = container.querySelector('.qc-expand');
  const closeBtn = container.querySelector('.qc-close');
  const offlineBar = container.querySelector('.qc-offline-bar');
  const offlineHint = container.querySelector('.qc-offline-hint');
  const setupAiBtn = container.querySelector('.qc-setup-ai');
  const setupAiLabel = setupAiBtn.querySelector('.qc-chip-label');
  const actWhisperBtn = container.querySelector('.qc-act-whisper');
  const actWhisperLabel = actWhisperBtn.querySelector('.qc-chip-label');
  const imgBar = container.querySelector('.qc-img-bar');
  const imgThumb = container.querySelector('.qc-img-thumb');
  const imgLabel = container.querySelector('.qc-img-label');
  const imgClear = container.querySelector('.qc-img-clear');
  const attachBtn = container.querySelector('.qc-attach');
  const fileInput = container.querySelector('.qc-file');
  const textarea = container.querySelector('.qc-input');
  const sendBtn = container.querySelector('.qc-send');
  const errEl = container.querySelector('.qc-error');

  function applyLabels() {
    nameEl.textContent = petName || 'ことね';
    offlineBar.hidden = aiReady;
    if (lang === 'ja') {
      expandBtn.textContent = '履歴↗';
      expandBtn.title = 'チャットウィンドウを開く';
      closeBtn.title = '閉じる (Esc)';
      closeBtn.setAttribute('aria-label', '閉じる');
      imgLabel.textContent = '画像添付済み';
      imgClear.title = '画像を削除';
      imgClear.setAttribute('aria-label', '画像を削除');
      attachBtn.title = '画像を添付';
      attachBtn.setAttribute('aria-label', '画像を添付');
      textarea.placeholder = 'ことねに話しかける… (Enterで送信)';
      sendBtn.textContent = '送信';
      offlineHint.textContent = 'AI未設定でもことねのひとことはすぐ聴けますよぉ♪';
      setupAiLabel.textContent = '✦ AIキーを設定する';
      actWhisperLabel.textContent = '♪ まずはひとこと聞く';
    } else {
      expandBtn.textContent = '记录↗';
      expandBtn.title = '打开完整聊天窗口';
      closeBtn.title = '关闭 (Esc)';
      closeBtn.setAttribute('aria-label', '关闭');
      imgLabel.textContent = '已附带图片';
      imgClear.title = '移除图片';
      imgClear.setAttribute('aria-label', '移除图片');
      attachBtn.title = '附加图片';
      attachBtn.setAttribute('aria-label', '附加图片');
      textarea.placeholder = '和ことね说点什么… (Enter发送)';
      sendBtn.textContent = '发送';
      offlineHint.textContent = '还没配置 AI 密钥呢，先去配置，或先听ことね碎碎念一句♪';
      setupAiLabel.textContent = '✦ 前往配置 AI 密钥';
      actWhisperLabel.textContent = '♪ 先听一句碎碎念';
    }
  }

  function autoGrow() {
    textarea.style.height = 'auto';
    const nextH = Math.min(86, Math.max(30, textarea.scrollHeight));
    textarea.style.height = `${nextH}px`;
  }

  function showError(msg) {
    if (!msg) {
      errEl.hidden = true;
      errEl.textContent = '';
      return;
    }
    errEl.hidden = false;
    errEl.textContent = msg;
    onLayoutChange?.();
  }

  function setImage(dataUrl) {
    pendingImage = dataUrl || null;
    if (pendingImage) {
      imgThumb.src = pendingImage;
      imgBar.hidden = false;
    } else {
      imgThumb.removeAttribute('src');
      imgBar.hidden = true;
    }
    onLayoutChange?.();
  }

  async function requestFocus(opts = {}) {
    if (typeof onFocusRequest === 'function') {
      await onFocusRequest(opts);
      return;
    }
    if (typeof api.setFocusable === 'function') {
      await api.setFocusable({ petId, focusable: true, focus: true, ...opts });
      return;
    }
    api.requestKeyboardFocus?.(petId);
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
      return dataUrl;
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

  async function readImageFile(file) {
    if (!file || !file.type?.startsWith('image/')) return;
    if (file.size > MAX_IMAGE_BYTES) {
      showError(lang === 'ja' ? '画像は5MB以内にしてくださいね！' : '图片请控制在 5MB 以内哦');
      return;
    }
    showError('');
    try {
      const raw = await readFileAsDataUrl(file);
      const compressed = await compressDataUrl(raw);
      setImage(typeof compressed === 'string' ? compressed : null);
    } catch {
      showError(lang === 'ja' ? '画像の読み込みに失敗しました' : '图片读取失败，请重试');
    }
  }

  async function submit() {
    if (sending) return;
    const text = textarea.value.trim();
    if (!text && !pendingImage) return;

    if (!aiReady) {
      showError(
        lang === 'ja'
          ? 'まずは上の「✦ AIキーを設定する」から API Key を設定してくださいね♪'
          : '请先点上方「✦ 前往配置 AI 密钥」开启并填写 API Key 哦♪'
      );
      return;
    }

    const img = pendingImage;
    showError('');
    sending = true;

    // Immediately clear and dismiss popup so Kotone transitions straight into `work_thinking`
    // and delivers the reply/error via her overhead speech bubble without freezing the popup.
    textarea.value = '';
    autoGrow();
    setImage(null);
    close();

    try {
      onSubmitStart?.({ petId, text, imageDataUrl: img });
    } catch {
      // Ignore callback error
    }

    try {
      const res = await api.sendChat({
        petId,
        text,
        imageDataUrl: img
      });
      if (res?.error) {
        onSubmitError?.(res.error, { needsSetup: /API Key|未开启 AI|未配置 AI/i.test(String(res.error)) });
      }
    } catch (err) {
      const msg = err?.message || (lang === 'ja' ? '送信に失敗しました' : '发送失败');
      onSubmitError?.(msg, { needsSetup: false });
    } finally {
      sending = false;
    }
  }

  async function focusInputAfterReady() {
    try {
      await requestFocus();
    } catch {
      // Ignore focus errors
    }
    if (!open) return;
    autoGrow();
    textarea.focus();
    requestAnimationFrame(() => {
      if (open && document.activeElement !== textarea) {
        textarea.focus();
      }
    });
  }

  function openPopup({ initialImageDataUrl = null } = {}) {
    const wasOpen = open;
    open = true;
    container.hidden = false;
    showError('');
    applyLabels();
    if (initialImageDataUrl) {
      setImage(initialImageDataUrl);
      compressDataUrl(initialImageDataUrl)
        .then((compressed) => {
          if (open && pendingImage === initialImageDataUrl && compressed && compressed !== initialImageDataUrl) {
            setImage(compressed);
          }
        })
        .catch(() => {});
    }
    if (!wasOpen) {
      onVisibilityChange?.(true);
    } else {
      onLayoutChange?.();
    }
    focusInputAfterReady();
  }

  function close() {
    if (!open) return;
    open = false;
    if (pickingFile) {
      pickingFile = false;
      api.setFocusable?.({ petId, focusable: false, focus: false, keepFocusable: false });
    }
    container.hidden = true;
    showError('');
    onVisibilityChange?.(false);
  }

  container.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    if (open && !e.target?.closest?.('.qc-close, .qc-expand, .qc-setup-ai, .qc-act-whisper')) {
      requestFocus().catch(() => {});
    }
  });
  container.addEventListener('focusin', () => {
    if (open) requestFocus().catch(() => {});
  });

  expandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const img = pendingImage;
    close();
    setImage(null);
    api.openChatWindow?.(petId, img);
  });

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
  });

  setupAiBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
    if (typeof api.openSettingsTab === 'function') {
      api.openSettingsTab('ai');
    } else {
      api.openSettingsWindow?.();
    }
  });

  actWhisperBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
    api.triggerWhisper?.(petId);
  });

  imgClear.addEventListener('click', (e) => {
    e.stopPropagation();
    setImage(null);
  });

  async function finishFilePick({ restoreFocus = true } = {}) {
    if (!pickingFile) return;
    pickingFile = false;
    try {
      if (typeof api.setFocusable === 'function') {
        await api.setFocusable({
          petId,
          focusable: open,
          focus: Boolean(open && restoreFocus),
          keepFocusable: false
        });
      }
    } catch {
      // Ignore focus errors
    }
    if (open && restoreFocus) {
      textarea.focus();
      requestAnimationFrame(() => {
        if (open && document.activeElement !== textarea) textarea.focus();
      });
    }
  }

  attachBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    pickingFile = true;
    try {
      if (typeof api.setFocusable === 'function') {
        await api.setFocusable({ petId, focusable: true, focus: true, keepFocusable: true });
      }
    } catch {
      // Ignore focus errors
    }
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) readImageFile(file);
    finishFilePick({ restoreFocus: true });
  });

  fileInput.addEventListener('cancel', () => {
    finishFilePick({ restoreFocus: true });
  });

  window.addEventListener('focus', () => {
    if (pickingFile) {
      setTimeout(() => {
        if (pickingFile) finishFilePick({ restoreFocus: true });
      }, 180);
    }
  });

  textarea.addEventListener('input', autoGrow);
  textarea.addEventListener('compositionstart', () => { composing = true; });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    lastCompositionEndTs = Date.now();
  });

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // Guard Chinese/Japanese IME candidate confirmation Enter (40ms post-compositionend window)
      if (composing || e.isComposing || e.keyCode === 229 || (Date.now() - lastCompositionEndTs < 40)) {
        return;
      }
      e.preventDefault();
      submit();
    }
  });

  textarea.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((item) => item.type?.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) {
        e.preventDefault();
        readImageFile(file);
      }
    }
  });

  sendBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    submit();
  });

  document.addEventListener('pointerdown', (e) => {
    if (!open) return;
    if (container.contains(e.target)) return;
    close();
  });

  window.addEventListener('keydown', (e) => {
    if (open && e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });

  applyLabels();

  return {
    isOpen: () => open,
    isSending: () => sending,
    isPickingFile: () => pickingFile,
    open: openPopup,
    close,
    toggle: () => (open ? close() : openPopup()),
    focusInput: () => {
      if (open) textarea.focus();
    },
    setPetName(name) {
      petName = name || 'ことね';
      applyLabels();
    },
    setLanguage(nextLang) {
      lang = nextLang === 'ja' ? 'ja' : 'zh';
      applyLabels();
    },
    setAiConfigured(ready) {
      aiReady = Boolean(ready);
      applyLabels();
      if (open) onLayoutChange?.();
    }
  };
}
