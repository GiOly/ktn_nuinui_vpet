/**
 * Process-wide Quiet Mode (Do Not Disturb) state machine with delivery-acknowledgement
 * semantics (inspired by reference/dsh-pet-indesktop/pet/quiet_mode.py).
 *
 * Pure Node module (Electron-free) so it stays directly unit-testable with an injectable clock.
 */

export const MAX_DEFERRED_ITEMS = 20;
const MAX_PREVIEW_ITEMS = 4;
const MAX_ITEM_TEXT_LEN = 56;
const MAX_TIMEOUT_MS = 2_147_483_647;

export const QUIET_ACTION_DURATIONS = Object.freeze({
  'quiet-off': 0,
  'quiet-15m': 15 * 60_000,
  'quiet-30m': 30 * 60_000,
  'quiet-60m': 60 * 60_000,
  'quiet-on': Infinity
});

function truncateSingleLine(raw, maxLen = MAX_ITEM_TEXT_LEN) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatDeferredBullet(item) {
  const title = String(item?.title || '').trim();
  const text = String(item?.text || '').trim();
  if (title && text && title !== text && !text.includes(title)) {
    return truncateSingleLine(`${title}：${text}`);
  }
  return truncateSingleLine(text || title);
}

function buildSummaryText(items, language = 'zh') {
  const count = items.length;
  const lines = items.slice(0, MAX_PREVIEW_ITEMS).map((it) => `• ${formatDeferredBullet(it)}`);
  if (language === 'ja') {
    const header = `プロデューサー、お疲れさまっす！おやすみモードの間に${count}件メモしておいたっすよ♪`;
    const footer = count > MAX_PREVIEW_ITEMS ? `\n……ほか計${count}件` : '';
    return `${header}\n${lines.join('\n')}${footer}`;
  }
  const header = `制作人忙完啦？刚才免打扰期间有 ${count} 件事我帮你记下来咯：`;
  const footer = count > MAX_PREVIEW_ITEMS ? `\n……等共 ${count} 项` : '';
  return `${header}\n${lines.join('\n')}${footer}`;
}

function buildVoiceText(count) {
  return `プロデューサー、お疲れさまっす！おやすみモードの間に${count}件メモしておいたっすよ♪`;
}

export function createQuietMode({ onChange, nowFn = Date.now } = {}) {
  let active = false;
  let indefinite = false;
  let until = null;
  let timer = null;
  const deferred = [];
  let pendingReport = null;
  let reportSeq = 0;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function snapshotState() {
    const now = nowFn();
    const remainingMs = active && !indefinite && until !== null
      ? Math.max(0, until - now)
      : 0;
    return {
      active,
      until: active && !indefinite ? until : null,
      remainingMs,
      deferredCount: deferred.length,
      indefinite: active ? indefinite : false
    };
  }

  function emitChange(meta = {}) {
    if (typeof onChange !== 'function') return;
    try {
      onChange(snapshotState(), meta);
    } catch {
      // Never allow listener errors to break quiet-mode state transitions
    }
  }

  function syncExpiry() {
    if (active && !indefinite && until !== null && nowFn() >= until) {
      clearTimer();
      active = false;
      indefinite = false;
      until = null;
      emitChange({ exited: true, autoExpired: true });
    }
  }

  function scheduleExpiry(delayMs) {
    clearTimer();
    const clampedWait = Math.max(1, Math.min(Math.round(delayMs), MAX_TIMEOUT_MS));
    timer = setTimeout(() => {
      timer = null;
      if (!active || indefinite || until === null) return;
      if (delayMs > MAX_TIMEOUT_MS) {
        const left = until - nowFn();
        if (left > 50) {
          scheduleExpiry(left);
          return;
        }
      }
      active = false;
      indefinite = false;
      until = null;
      emitChange({ exited: true, autoExpired: true });
    }, clampedWait);
    timer.unref?.();
  }

  function setQuiet(durationMs) {
    const wasActive = active;
    if (durationMs === Infinity || durationMs === 'Infinity' || durationMs === 'indefinite') {
      clearTimer();
      active = true;
      indefinite = true;
      until = null;
      emitChange({ exited: false, wasActive });
      return snapshotState();
    }

    const num = Number(durationMs);
    if (!durationMs || !Number.isFinite(num) || num <= 0) {
      clearTimer();
      active = false;
      indefinite = false;
      until = null;
      emitChange({ exited: true, wasActive });
      return snapshotState();
    }

    active = true;
    indefinite = false;
    until = nowFn() + num;
    scheduleExpiry(num);
    emitChange({ exited: false, wasActive });
    return snapshotState();
  }

  function isQuiet() {
    syncExpiry();
    return active;
  }

  function getState() {
    syncExpiry();
    return snapshotState();
  }

  function defer({ key, category = 'notice', title = '', text = '', petId = null, createdAt } = {}) {
    if (!isQuiet()) return false;
    const cleanTitle = String(title || '').trim();
    const cleanText = String(text || '').trim();
    if (!cleanTitle && !cleanText) return false;

    const cleanCategory = String(category || 'notice').trim() || 'notice';
    const entryKey = key != null && String(key).trim()
      ? String(key).trim()
      : `${cleanCategory}:${cleanTitle || cleanText.slice(0, 48)}`;

    const entry = {
      key: entryKey,
      category: cleanCategory,
      title: cleanTitle,
      text: cleanText || cleanTitle,
      petId: petId || null,
      createdAt: Number.isFinite(createdAt) ? createdAt : nowFn()
    };

    const existingIdx = deferred.findIndex((it) => it.key === entryKey);
    if (existingIdx >= 0) {
      deferred[existingIdx] = entry;
    } else {
      deferred.push(entry);
      if (deferred.length > MAX_DEFERRED_ITEMS) {
        deferred.splice(0, deferred.length - MAX_DEFERRED_ITEMS);
      }
    }

    // Any new/updated deferred item supersedes any previously unacknowledged snapshot
    pendingReport = null;
    emitChange({ exited: false, deferred: true });
    return true;
  }

  function takeReport({ language = 'zh' } = {}) {
    syncExpiry();
    if (active || deferred.length === 0) return null;

    const lang = language === 'ja' ? 'ja' : 'zh';
    if (pendingReport) {
      return {
        reportId: pendingReport.reportId,
        count: pendingReport.count,
        items: pendingReport.items.map((it) => ({ ...it })),
        summaryText: lang === pendingReport.language
          ? pendingReport.summaryText
          : buildSummaryText(pendingReport.items, lang),
        voiceText: pendingReport.voiceText,
        style: pendingReport.style
      };
    }

    reportSeq += 1;
    const reportId = `qr_${nowFn()}_${reportSeq}`;
    const items = deferred.map((it) => ({ ...it }));
    const count = items.length;
    const summaryText = buildSummaryText(items, lang);
    const voiceText = buildVoiceText(count);
    const style = 'Warm';

    pendingReport = {
      reportId,
      count,
      items,
      summaryText,
      voiceText,
      style,
      language: lang
    };

    return {
      reportId,
      count,
      items: items.map((it) => ({ ...it })),
      summaryText,
      voiceText,
      style
    };
  }

  function ackReport(reportId) {
    if (!pendingReport || !reportId || pendingReport.reportId !== reportId) {
      return false;
    }
    deferred.length = 0;
    pendingReport = null;
    emitChange({ exited: false, acked: true, reportId });
    return true;
  }

  function dispose() {
    clearTimer();
  }

  return {
    setQuiet,
    isQuiet,
    getState,
    defer,
    takeReport,
    ackReport,
    dispose
  };
}
