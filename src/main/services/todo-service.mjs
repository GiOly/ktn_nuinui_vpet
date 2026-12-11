/**
 * Todo list persistence and tiered reminder engine (aligned with dsh-pet `host/todo/policy.ts`).
 *
 * Reminder cadence before due time (within 7 days):
 *   >= 3d: every 24h
 *   >= 1d: every 12h
 *   >= 6h: every 4h
 *   >= 1h: every 1h
 *   >= 15m: every 20m
 *   < 15m: every 5m
 * Overdue: every 30m within 24h, every 6h within 7d, then quiet.
 * New items created inside the 7d window are scheduled from `createdAt` so they never
 * fire spuriously 30s after creation.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Ahead-of-due steps: [minRemainingMs, intervalMs, tierId], matched widest to narrowest. */
const AHEAD_STEPS = [
  [3 * DAY, DAY, '24h'],
  [DAY, 12 * HOUR, '12h'],
  [6 * HOUR, 4 * HOUR, '4h'],
  [HOUR, HOUR, '1h'],
  [15 * MINUTE, 20 * MINUTE, '20m'],
  [0, 5 * MINUTE, '5m']
];

const OVERDUE_FRESH_INTERVAL_MS = 30 * MINUTE;
const OVERDUE_OLD_INTERVAL_MS = 6 * HOUR;
const OVERDUE_STOP_MS = 7 * DAY;
const AHEAD_START_MS = 7 * DAY;

export function sortTodos(list) {
  return [...list].sort((a, b) => {
    if (Boolean(a.done) !== Boolean(b.done)) return a.done ? 1 : -1;
    const da = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
    const db = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
    if (da !== db) return da - db;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}

/**
 * Returns the reminder interval in ms for a given `remainingMs` (`dueAt - now`),
 * or `Infinity` when outside the active reminder window.
 */
export function reminderIntervalMs(remainingMs) {
  if (remainingMs <= 0) {
    const overdueBy = -remainingMs;
    if (overdueBy >= OVERDUE_STOP_MS) return Number.POSITIVE_INFINITY;
    return overdueBy >= DAY ? OVERDUE_OLD_INTERVAL_MS : OVERDUE_FRESH_INTERVAL_MS;
  }
  if (remainingMs > AHEAD_START_MS) return Number.POSITIVE_INFINITY;
  for (const [minRemaining, interval] of AHEAD_STEPS) {
    if (remainingMs >= minRemaining) return interval;
  }
  return 5 * MINUTE;
}

function tierForRemainingMs(remainingMs) {
  if (remainingMs <= 0) {
    const overdueBy = -remainingMs;
    if (overdueBy >= OVERDUE_STOP_MS) return null;
    return overdueBy >= DAY ? 'overdue_7d' : 'overdue_1d';
  }
  if (remainingMs > AHEAD_START_MS) return null;
  for (const [minRemaining, _interval, tier] of AHEAD_STEPS) {
    if (remainingMs >= minRemaining) return tier;
  }
  return '5m';
}

/**
 * Computes the next epoch timestamp (ms) when `todo` should remind, matching dsh-pet `policy.ts`.
 * Returns `null` if completed, undated, or outside the reminder window.
 */
export function nextReminderAt(todo, now = Date.now()) {
  if (!todo || todo.done || !todo.dueAt) return null;
  const dueMs = typeof todo.dueAt === 'number' ? todo.dueAt : new Date(todo.dueAt).getTime();
  if (!Number.isFinite(dueMs)) return null;

  const intervalNow = reminderIntervalMs(dueMs - now);
  if (!Number.isFinite(intervalNow)) return null;

  const lastAt = Number(todo.lastRemindedAt);
  if (Number.isFinite(lastAt) && lastAt > 0) {
    return lastAt + intervalNow;
  }

  const createdAt = Number(todo.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    // Legacy record lacking createdAt: eligible immediately inside active window
    return dueMs - AHEAD_START_MS;
  }

  const remainingAtCreation = dueMs - createdAt;
  if (remainingAtCreation > AHEAD_START_MS) {
    // Far-future item entering the 7d window: schedule point is already in the past -> fire on first tick
    return createdAt + intervalNow;
  }

  const intervalAtCreation = reminderIntervalMs(remainingAtCreation);
  const step = Math.min(
    Number.isFinite(intervalAtCreation) ? intervalAtCreation : 0,
    Math.max(0, remainingAtCreation)
  );
  return createdAt + step;
}

/**
 * Evaluates whether a todo item is due for a reminder right now.
 * Returns `{ tier, overdue, remainingMs, at }` or `null`.
 */
export function evaluateTodoReminder(todo, now = Date.now()) {
  if (!todo || todo.done || !todo.dueAt) return null;
  const dueMs = typeof todo.dueAt === 'number' ? todo.dueAt : new Date(todo.dueAt).getTime();
  if (!Number.isFinite(dueMs)) return null;

  const at = nextReminderAt(todo, now);
  if (at === null || at > now) return null;

  const remaining = dueMs - now;
  const tier = tierForRemainingMs(remaining);
  if (!tier) return null;

  return {
    tier,
    overdue: remaining <= 0,
    remainingMs: remaining,
    at
  };
}

function spanText(ms, lang = 'zh') {
  const mins = Math.max(1, Math.round(Math.abs(ms) / MINUTE));
  if (mins < 60) return lang === 'ja' ? `${mins}分` : `${mins} 分钟`;
  const hours = Math.max(1, Math.round(mins / 60));
  if (hours < 24) return lang === 'ja' ? `${hours}時間` : `${hours} 小时`;
  const days = Math.max(1, Math.round(hours / 24));
  return lang === 'ja' ? `${days}日` : `${days} 天`;
}

function truncateTodoText(text, max = 24) {
  const chars = Array.from(String(text || ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}

export function formatTodoReminderText(todo, evalRes, lang = 'zh') {
  const label = truncateTodoText(todo?.text || '', 24);
  if (evalRes?.overdue) {
    const overdueMs = Math.abs(Number(evalRes.remainingMs) || 0);
    if (overdueMs < MINUTE) {
      return lang === 'ja'
        ? `プロデューサー！「${label}」ちょうど時間ですよぉ！`
        : `制作人！「${label}」到点啦，记得处理哦！`;
    }
    const span = spanText(overdueMs, lang);
    return lang === 'ja'
      ? `プロデューサー！「${label}」${span}すぎちゃってますよぉ！`
      : `制作人！「${label}」已经逾期 ${span} 啦，快看看哦！`;
  }
  const span = spanText(evalRes?.remainingMs || 0, lang);
  return lang === 'ja'
    ? `メモっす！「${label}」まであと${span}ですよぉ～`
    : `提醒一下！「${label}」还有 ${span} 到期哦～`;
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, payload, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
      const waitUntil = Date.now() + 25 * (attempt + 1);
      while (Date.now() < waitUntil) { /* brief sync backoff for Windows file lock */ }
    }
  }
  try { unlinkSync(tmp); } catch { /* ignore */ }
  try {
    writeFileSync(filePath, payload, 'utf8');
  } catch {
    if (lastErr) throw lastErr;
  }
}

export function createTodoService({ dataDir }) {
  const filePath = join(dataDir, 'todos.json');
  let todos = [];

  function load() {
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        todos = Array.isArray(parsed) ? parsed : [];
      }
    } catch {
      todos = [];
    }
  }

  function save() {
    atomicWriteJson(filePath, todos);
  }

  load();

  function list() {
    return sortTodos(todos);
  }

  function add({ text, dueAt = null }) {
    const clean = String(text || '').trim();
    if (!clean) throw new Error('Todo text is required');
    if (dueAt) {
      const ms = new Date(dueAt).getTime();
      if (!Number.isFinite(ms)) throw new Error('Invalid dueAt timestamp');
      if (ms < Date.now() - 30_000) throw new Error('Due time cannot be in the past');
    }
    const now = Date.now();
    const item = {
      id: `td_${now}_${Math.random().toString(36).slice(2, 7)}`,
      text: clean,
      done: false,
      dueAt: dueAt ? new Date(dueAt).toISOString() : null,
      createdAt: now,
      lastRemindedAt: 0,
      lastRemindedTier: null
    };
    todos.push(item);
    save();
    return item;
  }

  function update(id, patch) {
    const idx = todos.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const prev = todos[idx];
    const item = { ...prev };
    if (typeof patch.text === 'string' && patch.text.trim()) item.text = patch.text.trim();
    if (typeof patch.done === 'boolean') {
      item.done = patch.done;
      // Re-opening a completed todo clears reminder history so it reschedules cleanly
      if (patch.done === false && prev.done === true) {
        item.lastRemindedAt = 0;
        item.lastRemindedTier = null;
      }
    }
    if ('dueAt' in patch) {
      item.dueAt = patch.dueAt ? new Date(patch.dueAt).toISOString() : null;
      item.lastRemindedTier = null;
      item.lastRemindedAt = 0;
    }
    todos[idx] = item;
    save();
    return item;
  }

  function remove(id) {
    const before = todos.length;
    todos = todos.filter((t) => t.id !== id);
    if (todos.length !== before) save();
    return true;
  }

  /**
   * Picks ONLY the single most urgent due todo (earliest scheduled reminder time, then earliest dueAt),
   * and marks ONLY that single item as reminded so other concurrently-due todos are preserved for the next tick.
   */
  function pickNextDueReminder(now = Date.now(), markReminded = true) {
    let bestItem = null;
    let bestEval = null;

    for (const item of todos) {
      const res = evaluateTodoReminder(item, now);
      if (!res) continue;
      if (!bestEval || res.at < bestEval.at) {
        bestItem = item;
        bestEval = res;
        continue;
      }
      if (res.at === bestEval.at) {
        const itemDue = item.dueAt ? new Date(item.dueAt).getTime() : Number.POSITIVE_INFINITY;
        const bestDue = bestItem.dueAt ? new Date(bestItem.dueAt).getTime() : Number.POSITIVE_INFINITY;
        if (itemDue < bestDue) {
          bestItem = item;
          bestEval = res;
        }
      }
    }

    if (!bestItem || !bestEval) return null;

    if (markReminded) {
      bestItem.lastRemindedAt = now;
      bestItem.lastRemindedTier = bestEval.tier;
      save();
    }

    return {
      todo: { ...bestItem },
      eval: bestEval,
      at: bestEval.at
    };
  }

  function checkDueReminders(now = Date.now(), markDelivered = true) {
    const due = [];
    for (const item of todos) {
      const res = evaluateTodoReminder(item, now);
      if (res) {
        due.push({ item, res });
      }
    }
    due.sort((a, b) => {
      if (a.res.at !== b.res.at) return a.res.at - b.res.at;
      const da = a.item.dueAt ? new Date(a.item.dueAt).getTime() : Number.POSITIVE_INFINITY;
      const db = b.item.dueAt ? new Date(b.item.dueAt).getTime() : Number.POSITIVE_INFINITY;
      return da - db;
    });

    const out = due.map(({ item, res }) => {
      if (markDelivered) {
        item.lastRemindedAt = now;
        item.lastRemindedTier = res.tier;
      }
      return { todo: { ...item }, eval: res };
    });
    if (out.length > 0 && markDelivered) save();
    return out;
  }

  return {
    filePath,
    list,
    add,
    update,
    remove,
    pickNextDueReminder,
    checkDueReminders
  };
}
