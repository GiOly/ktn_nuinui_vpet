/**
 * Inline Floating Quick-Chat Popup (dsh-pet chat/dialog.ts parity):
 *   - Anchors right next to Kotone inside her local transparent window
 *   - Enter sends (IME-safe) & immediately dismisses; reply appears in overhead speech bubble + voice + meme
 *   - Supports Ctrl+V image paste, file attach button, and drag-and-drop image pre-attach
 *   - Includes one-click "完整记录" button to open the full Chat history window (`chat.html`)
 */

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_SIDE = 1024;
const COMPRESS_DATAURL_THRESHOLD = 450_000;

export function createQuickChat({ container, api, petId = 'main', onVisibilityChange, onLayoutChange, onFocusRequest }) {
  let open = false;
  let sending = false;
  let composing = false;
  let pickingFile = false;
  let lang = 'zh';
  let petName = '藤田ことね';
  let pendingImage = null;

  container.innerHTML = `
    <div class="quick-chat">
      <div class="qc-header">
        <span class="qc-title">💬 <span class="qc-name"></span></span>
        <div class="qc-actions">
          <button type="button" class="qc-btn qc-expand" title="打开完整聊天记录">完整记录</button>
          <button type="button" class="qc-btn qc-close" title="关闭 (Esc)">✕</button>
        </div>
      </div>
      <div class="qc-img-bar" hidden>
        <img class="qc-img-thumb" alt="preview" />
        <span class="qc-img-label">已附带图片</span>
        <button type="button" class="qc-img-clear" title="移除图片">×</button>
      </div>
      <div class="qc-row">
        <button type="button" class="qc-attach" title="附加图片">📎</button>
        <input type="file" class="qc-file" accept="image/*" hidden />
        <textarea class="qc-input" rows="1" maxlength="1000" placeholder="跟ことね说点什么… (Enter发送)"></textarea>
        <button type="button" class="qc-send">发送</button>
      </div>
      <div class="qc-error" hidden></div>
    </div>
  `;

  const nameEl = container.querySelector('.qc-name');
  const expandBtn = container.querySelector('.qc-expand');
  const closeBtn = container.querySelector('.qc-close');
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
    nameEl.textContent = petName;
    if (lang === 'ja') {
      expandBtn.textContent = '履歴';
      expandBtn.title = 'フルチャットを開く';
      imgLabel.textContent = '画像添付済み';
      textarea.placeholder = 'ことねに話しかける… (Enterで送信)';
      sendBtn.textContent = sending ? '…' : '送信';
    } else {
      expandBtn.textContent = '完整记录';
      expandBtn.title = '打开完整聊天记录';
      imgLabel.textContent = '已附带图片';
      textarea.placeholder = '跟ことね说点什么… (Enter发送)';
      sendBtn.textContent = sending ? '…' : '发送';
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
      showError(lang === 'ja' ? '画像は5MB以内にしてください' : '图片请控制在 5MB 以内哦');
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

  function setSending(next) {
    sending = Boolean(next);
    textarea.disabled = sending;
    sendBtn.disabled = sending;
    attachBtn.disabled = sending;
    applyLabels();
  }

  async function submit() {
    if (sending) return;
    const text = textarea.value.trim();
    if (!text && !pendingImage) return;
    showError('');
    setSending(true);
    try {
      const res = await api.sendChat({
        petId,
        text,
        imageDataUrl: pendingImage
      });
      if (res?.error) {
        showError(res.error);
        setSending(false);
        textarea.focus();
        return;
      }
      textarea.value = '';
      autoGrow();
      setImage(null);
      setSending(false);
      close();
    } catch (err) {
      showError(err?.message || (lang === 'ja' ? '送信に失敗しました' : '发送失败'));
      setSending(false);
      textarea.focus();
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
    if (open && !e.target?.closest?.('.qc-close, .qc-expand')) {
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
    api.openChatWindow(petId, img);
  });

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    close();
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
  textarea.addEventListener('compositionend', () => { composing = false; });

  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !composing && !e.isComposing && e.keyCode !== 229) {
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
      petName = name || '藤田ことね';
      applyLabels();
    },
    setLanguage(nextLang) {
      lang = nextLang === 'ja' ? 'ja' : 'zh';
      applyLabels();
    }
  };
}
