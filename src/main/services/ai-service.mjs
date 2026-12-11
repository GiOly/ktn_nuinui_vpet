/**
 * Standalone OpenAI-compatible AI Chat, Whisper & Sleep-Talk Service (dsh-pet parity).
 * Features:
 *   - Per-pet persistent conversation history (`chat-memory.json`) with configurable `chatMemoryRounds`
 *   - Round-based paired deletion (`deleteRound`) to keep strict user/assistant alternation
 *   - Supports image attachments (base64 data URLs) via OpenAI vision content blocks with disk bloat guard
 *   - Injects current date/time + live weather/city context automatically
 *   - Safe interactive-only `validActions` whitelist & bilingual colon `[MEME:key]` / `[ACTION:id]` parsing
 *   - 45s fetch timeout, reasoning-model friendly `max_tokens`, and whisperModel -> chatModel fallback
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_KOTONE_PERSONA } from '../../core/constants.mjs';
import { IRODORI_STYLES } from './voice-service.mjs';

const LLM_TIMEOUT_MS = 45_000;
const MAX_PERSISTED_IMAGE_CHARS = 800_000; // ~600 KB base64 cap per saved history entry
const MAX_PERSISTED_IMAGES_PER_PET = 24;
const MAX_HISTORY_ENTRIES_PER_PET = 200;

const VALID_STYLE_BY_LOWER = new Map(IRODORI_STYLES.map((s) => [s.toLowerCase(), s]));
const BILINGUAL_VOICE_DIRECTIVE_HINT =
  `\n\n（仅在回复末尾另起一行附加语音轨标记：[JA:ことね口吻的自然简短日语台词，第一人称必用あたし、称呼プロデューサー] [STYLE:情绪风格]，风格仅限 ${IRODORI_STYLES.join('/')}，不影响中文正文，不要解释。）`;

const BLOCKED_CHAT_ACTIONS = new Set([
  'idle',
  'idle_blink',
  'turn',
  'walk',
  'crab_walk',
  'dangle',
  'edge_peek'
]);

function isAllowedChatAction(actionId) {
  const id = String(actionId || '').trim();
  if (!id || BLOCKED_CHAT_ACTIONS.has(id)) return false;
  if (id.startsWith('sleep_') || id === 'sleep') return false;
  if (id.startsWith('balance_')) return false;
  if (id.startsWith('work_')) return false;
  return true;
}

function isReasoningModel(modelName) {
  return /(^|[-_/.])(r1|reasoner|o1|o3|o4|thinking|qwq|deepseek-r)/i.test(String(modelName || ''));
}

function buildTimeContext() {
  const now = new Date();
  const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const h = now.getHours();
  const period = h < 6 ? '凌晨' : h < 11 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 22 ? '晚上' : '深夜';
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const hh = String(h).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `当前时间：${y}-${m}-${d} ${days[now.getDay()]} ${hh}:${mm}（${period}）`;
}

/**
 * Extracts optional `[MEME:key]`, `[ACTION:id]`, `[JA:line]`, and `[STYLE:name]` tags
 * (both `:` and `：`) from model replies cleanly.
 * Never falls back to leaking raw tags if stripping leaves empty text.
 */
export function parseReplyDirectives(rawText, { validMemes = [], validActions = [] } = {}) {
  let text = String(rawText || '').trim();
  let meme = null;
  let action = null;
  let jaText = null;
  let style = null;

  const memeSet = new Set(validMemes);
  const actionSet = new Set(validActions);

  text = text.replace(/\[MEME\s*[:：]\s*([^\]]*)\]/gi, (_m, k) => {
    const key = String(k || '').trim();
    if (!meme && key && memeSet.has(key)) meme = key;
    return '';
  });

  text = text.replace(/\[ACTION\s*[:：]\s*([^\]]*)\]/gi, (_m, a) => {
    const id = String(a || '').trim();
    if (!action && id && actionSet.has(id)) action = id;
    return '';
  });

  text = text.replace(/\[JA\s*[:：]\s*([^\]]*)\]/gi, (_m, j) => {
    const line = String(j || '').trim();
    if (!jaText && line) jaText = line;
    return '';
  });

  text = text.replace(/\[STYLE\s*[:：]\s*([^\]]*)\]/gi, (_m, st) => {
    const normalized = VALID_STYLE_BY_LOWER.get(String(st || '').trim().toLowerCase()) || null;
    if (!style && normalized) style = normalized;
    return '';
  });

  return {
    text: text.replace(/\n{3,}/g, '\n\n').trim(),
    meme,
    action,
    jaText,
    style
  };
}

/**
 * Groups flat history array into ordered rounds (paired user+assistant, or orphan single entry).
 */
export function groupHistoryIntoRounds(history) {
  const list = Array.isArray(history) ? history : [];
  const rounds = [];
  let i = 0;
  while (i < list.length) {
    const cur = list[i];
    const next = list[i + 1];
    if (cur?.role === 'user' && next?.role === 'assistant') {
      rounds.push({ startIndex: i, endIndex: i + 1, entries: [cur, next] });
      i += 2;
    } else {
      rounds.push({ startIndex: i, endIndex: i, entries: [cur] });
      i += 1;
    }
  }
  return rounds;
}

function sanitizeHistoryEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const cleaned = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    const hasImg = typeof item.imageDataUrl === 'string' && item.imageDataUrl.startsWith('data:image/');
    const hasMeme = typeof item.memeUrl === 'string' && item.memeUrl.length > 0;
    const hasAction = typeof item.action === 'string' && item.action.length > 0;
    if (!text && !hasImg && !hasMeme && !hasAction) continue;

    const copy = { ...item, text };
    if (hasImg && copy.imageDataUrl.length > MAX_PERSISTED_IMAGE_CHARS) {
      delete copy.imageDataUrl;
      if (!copy.text) copy.text = '[图片]';
    }
    cleaned.push(copy);
  }

  // Trim total length and cap persisted base64 images so chat-memory.json never bloats
  const sliced = cleaned.slice(-MAX_HISTORY_ENTRIES_PER_PET);
  let imgCount = 0;
  for (let i = sliced.length - 1; i >= 0; i--) {
    if (sliced[i].imageDataUrl) {
      imgCount += 1;
      if (imgCount > MAX_PERSISTED_IMAGES_PER_PET) {
        delete sliced[i].imageDataUrl;
      }
    }
  }
  return sliced;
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
      while (Date.now() < waitUntil) { /* brief sync backoff for Windows antivirus/lock */ }
    }
  }
  try { unlinkSync(tmp); } catch { /* ignore */ }
  try {
    writeFileSync(filePath, payload, 'utf8');
  } catch {
    if (lastErr) throw lastErr;
  }
}

function extractMessageContent(json) {
  const msg = json?.choices?.[0]?.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
      .join('')
      .trim();
  }
  return '';
}

export function createAiService({ dataDir, getConfig, getWeatherSummary, getSkin }) {
  const memoryPath = join(dataDir, 'chat-memory.json');
  let memory = {}; // { [petId]: [{ id, role, text, imageDataUrl?, meme?, action?, ts }] }

  function loadMemory() {
    try {
      if (existsSync(memoryPath)) {
        const parsed = JSON.parse(readFileSync(memoryPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const next = {};
          for (const [petId, list] of Object.entries(parsed)) {
            next[petId] = sanitizeHistoryEntries(list);
          }
          memory = next;
        } else {
          memory = {};
        }
      }
    } catch {
      memory = {};
    }
  }

  function saveMemory() {
    for (const petId of Object.keys(memory)) {
      memory[petId] = sanitizeHistoryEntries(memory[petId]);
    }
    atomicWriteJson(memoryPath, memory);
  }

  loadMemory();

  function getHistory(petId = 'main') {
    return structuredClone(memory[petId] || []);
  }

  function clearHistory(petId = 'main', idsToDelete = null) {
    if (!Array.isArray(idsToDelete) || idsToDelete.length === 0) {
      memory[petId] = [];
    } else {
      const drop = new Set(idsToDelete);
      memory[petId] = (memory[petId] || []).filter((m) => !drop.has(m.id));
    }
    saveMemory();
    return getHistory(petId);
  }

  function deleteMessage(petId = 'main', id) {
    if (!id) return getHistory(petId);
    return clearHistory(petId, [id]);
  }

  /**
   * Deletes an entire conversation round (user + assistant pair) by 0-based round index,
   * preserving strict user/assistant alternation for downstream LLM calls.
   */
  function deleteRound(petId = 'main', roundIndex) {
    const hist = memory[petId] || [];
    const rounds = groupHistoryIntoRounds(hist);
    const idx = Number(roundIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rounds.length) {
      return getHistory(petId);
    }
    const target = rounds[idx];
    const next = [...hist.slice(0, target.startIndex), ...hist.slice(target.endIndex + 1)];
    memory[petId] = next;
    saveMemory();
    return getHistory(petId);
  }

  function resolvePersona(petId) {
    const cfg = getConfig();
    const pet = (cfg.pets || []).find((p) => p.id === petId);
    const basePersona = (pet?.whisperPrompt && pet.whisperPrompt.trim())
      || (cfg.ai?.persona && cfg.ai.persona.trim())
      || DEFAULT_KOTONE_PERSONA;
    const petName = pet?.name || '藤田ことね';
    const langHint = cfg.language === 'ja'
      ? '请使用日语回复（第一人称必用「あたし」，称呼对方「プロデューサー」）。'
      : '请使用简体中文回复（贴合ことね轻快俏皮的语感，认真走心时收起浮夸符号，不要生硬夹杂日语假名「っす」）。';
    const weatherLine = getWeatherSummary ? getWeatherSummary() : '';
    return [
      basePersona,
      `你的名字是「${petName}」。`,
      buildTimeContext(),
      weatherLine,
      langHint
    ].filter(Boolean).join('\n');
  }

  async function callChatCompletions({ baseUrl, apiKey, model, messages, maxTokens = 1024, temperature = 0.85 }) {
    if (!apiKey || !baseUrl || !model) {
      const err = new Error('provider-missing');
      err.code = 'provider-missing';
      throw err;
    }
    const effectiveMaxTokens = isReasoningModel(model) ? Math.max(maxTokens, 2048) : maxTokens;
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: effectiveMaxTokens,
        temperature
      }),
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 180)}`);
    }
    const json = await res.json();
    const content = extractMessageContent(json);
    if (!content) {
      throw new Error('Empty LLM response');
    }
    return content;
  }

  async function chat({ petId = 'main', text, imageDataUrl = null, context = null, bilingualVoice = undefined }) {
    const cfg = getConfig();
    const ai = cfg.ai || {};
    const model = ai.chatModel;
    const skin = getSkin ? getSkin(petId) : null;
    const wantBilingualVoice = Boolean(bilingualVoice ?? context?.bilingualVoice);

    let systemPrompt = resolvePersona(petId);
    const validMemes = Object.keys(skin?.memes || {});
    const validActions = Object.keys(skin?.actions || {}).filter(isAllowedChatAction);

    if (ai.chatImageEnabled && validMemes.length > 0) {
      const memeLines = validMemes.slice(0, 16).map((k) => `- ${k}: ${skin.memes[k].description}`).join('\n');
      systemPrompt += `\n\n若语境合适，可在回复末尾附带最多一个表情包标记 [MEME:名称]（不要强求每句都带）：\n${memeLines}`;
    }
    if (ai.chatAnimationEnabled && validActions.length > 0) {
      systemPrompt += `\n若适合当场表演动作，可在回复末尾附带一个动作标记 [ACTION:动作名]，可选：${validActions.join(', ')}`;
    }

    const rawRounds = Number(ai.chatMemoryRounds);
    const rounds = Number.isFinite(rawRounds) ? Math.max(0, Math.round(rawRounds)) : 10;
    const hist = memory[petId] || [];
    const histRounds = groupHistoryIntoRounds(hist);
    const slicedRounds = rounds > 0 ? histRounds.slice(-rounds) : [];

    const messages = [{ role: 'system', content: systemPrompt }];
    for (const round of slicedRounds) {
      for (const item of round.entries) {
        const msgText = String(item.text || '').trim() || (item.imageDataUrl ? '[图片]' : '');
        if (!msgText) continue;
        // Maintain strict role alternation to avoid HTTP 400 from strict OpenAI-compatible backends
        const prev = messages[messages.length - 1];
        if (prev && prev.role === item.role && item.role !== 'system') {
          if (typeof prev.content === 'string') {
            prev.content = `${prev.content}\n${msgText}`;
          }
          continue;
        }
        messages.push({ role: item.role, content: msgText });
      }
    }

    const userText = String(text || '').trim();
    const promptUserText = wantBilingualVoice
      ? `${userText || '看看这张图！'}${BILINGUAL_VOICE_DIRECTIVE_HINT}`
      : (userText || (imageDataUrl ? '看看这张图！' : ''));
    if (imageDataUrl) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: promptUserText },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      });
    } else {
      messages.push({ role: 'user', content: promptUserText });
    }

    const rawReply = await callChatCompletions({
      baseUrl: ai.baseUrl,
      apiKey: ai.apiKey,
      model,
      messages,
      maxTokens: 1024
    });

    const parsed = parseReplyDirectives(rawReply, { validMemes, validActions });
    const now = Date.now();
    const persistedImg =
      typeof imageDataUrl === 'string' &&
      imageDataUrl.startsWith('data:image/') &&
      imageDataUrl.length <= MAX_PERSISTED_IMAGE_CHARS
        ? imageDataUrl
        : undefined;

    const userEntry = {
      id: `u_${now}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text: userText || '[图片]',
      imageDataUrl: persistedImg,
      ts: now
    };
    const botEntryForMemory = {
      id: `a_${now + 1}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      text: parsed.text,
      meme: parsed.meme || undefined,
      memeUrl: parsed.meme ? skin?.memes?.[parsed.meme]?.url : undefined,
      action: parsed.action || undefined,
      ts: now + 1
    };

    memory[petId] = sanitizeHistoryEntries([...hist, userEntry, botEntryForMemory]);
    saveMemory();

    const reply = {
      ...botEntryForMemory,
      jaText: parsed.jaText || null,
      style: parsed.style || null
    };

    return {
      reply,
      history: getHistory(petId),
      text: parsed.text,
      meme: parsed.meme,
      action: parsed.action,
      jaText: parsed.jaText,
      style: parsed.style
    };
  }

  async function whisper({ petId = 'main', sleeping = false, context = null, bilingualVoice = undefined } = {}) {
    const cfg = getConfig();
    const ai = cfg.ai || {};
    const wantBilingualVoice = Boolean(bilingualVoice ?? context?.bilingualVoice);
    const customWhisperModel = (ai.whisperModel && ai.whisperModel.trim()) || '';
    const primaryModel = customWhisperModel || ai.chatModel;
    const fallbackModel = customWhisperModel && ai.chatModel && customWhisperModel !== ai.chatModel
      ? ai.chatModel
      : '';
    const skin = getSkin ? getSkin(petId) : null;

    let memeKey = null;
    let memeDesc = '';
    const memeKeys = Object.keys(skin?.memes || {});
    if (!sleeping && ai.whisperImageEnabled && memeKeys.length > 0 && Math.random() < 0.45) {
      memeKey = memeKeys[Math.floor(Math.random() * memeKeys.length)];
      memeDesc = skin.memes[memeKey].description;
    }

    const systemPrompt = resolvePersona(petId);
    const baseUserPrompt = sleeping
      ? '你现在正趴在桌面上打盹睡觉，迷迷糊糊说一句简短可爱的梦话（20字以内，带一点困意，可梦到存折数字、舞台，或无意识说出照顾弟妹的长女梦话）。'
      : memeKey
        ? `请顺口碎碎念一句简短自然的话（20字以内），配合这个画面情绪：「${memeDesc}」。不要提图片或表情包。`
        : '请结合当前时段或天气，自然地对制作人碎碎念一句简短可爱的话（20字以内）。';
    const userPrompt = wantBilingualVoice
      ? `${baseUserPrompt}${BILINGUAL_VOICE_DIRECTIVE_HINT}`
      : baseUserPrompt;

    const whisperMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];

    let raw;
    try {
      raw = await callChatCompletions({
        baseUrl: ai.baseUrl,
        apiKey: ai.apiKey,
        model: primaryModel,
        messages: whisperMessages,
        maxTokens: 512,
        temperature: 0.95
      });
    } catch (primaryErr) {
      if (!fallbackModel) throw primaryErr;
      raw = await callChatCompletions({
        baseUrl: ai.baseUrl,
        apiKey: ai.apiKey,
        model: fallbackModel,
        messages: whisperMessages,
        maxTokens: 512,
        temperature: 0.95
      });
    }

    const parsed = parseReplyDirectives(raw);
    return {
      text: parsed.text,
      meme: memeKey,
      memeUrl: memeKey ? skin?.memes?.[memeKey]?.url : null,
      action: parsed.action || null,
      jaText: parsed.jaText || null,
      style: parsed.style || null
    };
  }

  async function testConnection({ baseUrl, apiKey, model }) {
    const reply = await callChatCompletions({
      baseUrl,
      apiKey,
      model,
      messages: [
        { role: 'system', content: '用一句话简短打个招呼（12字以内）。' },
        { role: 'user', content: '你好！' }
      ],
      maxTokens: 256
    });
    return { ok: true, sample: reply };
  }

  return {
    getHistory,
    clearHistory,
    deleteMessage,
    deleteRound,
    chat,
    whisper,
    testConnection
  };
}
