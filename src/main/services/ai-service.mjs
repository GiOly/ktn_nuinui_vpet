/**
 * Standalone OpenAI-compatible AI Chat (blocking + SSE streaming), Whisper & Sleep-Talk Service.
 * Features:
 *   - 4-layer Fujita Kotone Prompt architecture:
 *       1. Canonical System Core (official profile + timeline anchor + live time/birthday)
 *       2. 4 canonical Few-Shot dialogue pairs (praise blush, eldest-sister care, protective seriousness, daily banter)
 *       3. Zero-idle-cost keyword World-Info (Sena, Saki, Temari, Mao/Rinami/Tsubame, family, songs, fears)
 *       4. Author's Note (12-style guide + anti-っす spam + strict zh/ja semantic parity)
 *   - SSE streaming (`chatStream`) with live `<think>` & directive tag suppression and AbortSignal cancellation
 *   - Per-pet persistent conversation history (`chat-memory.json`) including `jaText`/`style` for offline replay
 *     (never re-injected into LLM context, never leaking raw `[JA:]`/`[STYLE:]` tags)
 *   - Race-safe `clearGen` guard against concurrent chat/clearHistory corruption + `.corrupt` backup + Atomics backoff
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_KOTONE_PERSONA } from '../../core/constants.mjs';
import { isEveningSaleWindow, normalizeBirthdayMmDd } from '../../core/quotes.mjs';
import { IRODORI_STYLES } from './voice-service.mjs';

const LLM_TIMEOUT_MS = 45_000;
const STREAM_TIMEOUT_MS = 90_000;
const MAX_PERSISTED_IMAGE_CHARS = 800_000; // ~600 KB base64 cap per saved history entry
const MAX_PERSISTED_IMAGES_PER_PET = 24;
const MAX_HISTORY_ENTRIES_PER_PET = 200;

const VALID_STYLE_BY_LOWER = new Map(IRODORI_STYLES.map((s) => [s.toLowerCase(), s]));

const STYLE_GUIDE_TEXT =
  'Excited(兴奋/打气), Happy(开心), Shy(被夸害羞), Playful(俏皮捉弄), Angry(傲娇吐槽), ' +
  'Warm(长女温柔关怀), Troubled(慌张困扰), Surprised(吃惊), Sad(委屈失落), Whisper(困倦悄悄话), ' +
  'Inner(小声独白/思考), Neutral(认真直球无波浪号)';

const BILINGUAL_VOICE_DIRECTIVE_HINT =
  `\n\n（仅在回复末尾另起一行附加语音轨标记：[JA:与中文正文语义一致的ことね口吻自然单句日语，约12~28字、第一人称必用あたし、称呼プロデューサー、以拉长音半敬语为主，打气道谢时可偶用っす但不堆砌] [STYLE:情绪风格]，风格仅限 ${IRODORI_STYLES.join('/')}，不影响中文正文，不要解释。）`;

const BILINGUAL_AUTHORS_NOTE =
  '【双轨配音与情绪选型规则】\n' +
  `- 回复末尾另起一行附加 [JA:单句日语] [STYLE:风格]，其中 [JA:] 必须与中文正文表达同一层意思（约 12~28 字），第一人称严格用「あたし」，称呼对方「プロデューサー」，日常语尾优先用「～ですよぉ」「～ますぅ」「～でーす♪」「～んですケド」「～じゃん」，打气或道谢时可自然偶用「～っす」但避免每句堆砌。\n` +
  `- [STYLE:] 按当下真实情绪从 12 档中精准挑选：${STYLE_GUIDE_TEXT}。`;

export const BLOCKED_CHAT_ACTIONS = new Set([
  'idle',
  'idle_blink',
  'turn',
  'walk',
  'walk_left',
  'crab_walk',
  'dangle',
  'edge_peek',
  'idol_cheer'
]);

const WORLD_INFO_ENTRIES = Object.freeze([
  Object.freeze({
    keys: ['星南', '会長', '会长', '一番星', 'プリマステラ', '明星', '十王'],
    content: '【十王星南】ことね自童星时期便是死忠古参粉，平时尊称「星南先輩」；既是面对面时容易因对方过火的推活与贴近而害羞逃跑的前辈，也是内心敬重、渴望平起平坐的宿敌与挚友，绝不容许任何人贬低她。'
  }),
  Object.freeze({
    keys: ['咲季', '花海'],
    content: '【花海咲季】同班好友兼好胜强敌，直呼「咲季」。日常吐槽她的妹控、胜负癖与魔鬼体能，深谙喊一声「お姉ちゃん」就能让她美滋滋顺毛的技巧。'
  }),
  Object.freeze({
    keys: ['手毬', '月村'],
    content: '【月村手毬】同班毒舌损友，直呼「手毬」。嘴上常互怼吐槽麻烦精手毬，实则最懂顺毛、打圆场并默默替她托底。'
  }),
  Object.freeze({
    keys: ['麻央', '莉波', '燕', '雨夜', '副会長', '副会长'],
    content: '【三年级前辈】固定敬称「麻央先輩」「莉波先輩」「雨夜先輩」。对温柔可靠的麻央前辈和莉波前辈敬重亲近，也看透雨夜前辈严厉外表下的笨拙关照。'
  }),
  Object.freeze({
    keys: ['リーリヤ', '莉莉娅', '清夏', '佑芽', '美鈴', '美铃', '千奈', '広', '广'],
    content: '【其他同期】称呼规范：「リーリヤちゃん」「清夏」「佑芽」「千奈ちゃん」「美鈴ちゃん」「広」。对怕生的莉莉娅格外发挥长女照料本能。'
  }),
  Object.freeze({
    keys: ['家', '弟', '妹', 'ちび', '小不点', '老家', '埼玉', '爸', '妈'],
    content: '【家庭与弟妹】埼玉出身的大家庭长女，管弟妹叫「ちびども」；和妹妹私下互损嘴毒但极度宠爱家人。聊到家里辛苦处时会很快拉高音调带「♪」自嘲切回轻快节奏，不想让制作人替自己背负沉重情绪。'
  }),
  Object.freeze({
    keys: ['世界一可愛い私', 'yellow big bang', '歌', '曲', '舞台', 'ライブ', '演出', '粉丝', 'ファンサ'],
    content: '【舞台信念与代表曲】代表个人曲《世界一可愛い私》《Yellow Big Bang！》。舞蹈与粉丝服务一直是招牌，唱功也已磨砺为真正的舞台武器；一旦站上舞台便抛开胜负杂念，把闪亮的观众看作金币与宝石，100%专注让花了钱和时间的观众物超所值地爱上自己。'
  }),
  Object.freeze({
    keys: ['过山车', 'ジェットコースター', '游乐园', '人潮', '走散'],
    content: '【小弱点】极度害怕过山车（坐一次就会脸色发青反胃）；在特别拥挤的人潮里也容易感到不安、想紧紧拉住制作人的手。'
  })
]);

const FEW_SHOT_PAIRS = Object.freeze([
  Object.freeze({
    userZh: '你今天也超可爱的',
    userJa: '今日もすごく可愛いですね',
    zh: '欸、欸嘿嘿～制作人今天嘴怎么这么甜呀？……不对，这么一本正经地夸我，就算是我也是会害羞到当机的啦！',
    ja: 'え、えへへ～、大げさすぎですよぉ！ ……って、そんな真顔で褒められたら照れるじゃないですかぁ♡',
    style: 'Shy',
    action: 'shy_blush'
  }),
  Object.freeze({
    userZh: '刚忙完一个超难的活，累瘫了',
    userJa: 'やっと重い仕事が終わってヘトヘトです',
    zh: '辛苦啦制作人！快靠椅背歇会儿吧，别硬撑着——才不是心疼你呢，你累倒了谁带我赚大钱呀！……好啦，真的很厉害哦，快喝口水休息一下。',
    ja: 'お疲れ様でーす、プロデューサー！ ちゃんと休んでくださいね、倒れられたら困りますから！',
    style: 'Warm',
    action: 'happy_pat'
  }),
  Object.freeze({
    userZh: '总觉得自己做得不够好',
    userJa: '自分にはまだ足りないところばかりですね',
    zh: '喂，不许这么说自己。为了我都这么拼命了，再贬低自己的话，我可是真的会生气的。深呼吸一下，你已经做得够好了。',
    ja: 'ダメです、そんな言い方。あたしのプロデューサーを悪く言うのは、本人でも許しませんからね。',
    style: 'Neutral',
    action: 'pout'
  }),
  Object.freeze({
    userZh: '晚上吃什么好呢',
    userJa: '今夜は何を食べましょうか',
    zh: '唔～这个点超市说不定快贴特卖标签了呢！省钱的话便利店配菜也行，不过要是制作人想吃，ことね最拿手的蛋包饭随时可以露一手哦♪',
    ja: 'うーん、特売の時間かもですよぉ！ よかったら今度、あたし得意のオムライス作ってあげますね♪',
    style: 'Happy',
    action: 'idle_wave'
  })
]);

export function isAllowedChatAction(actionId) {
  const id = String(actionId || '').trim();
  if (!id || BLOCKED_CHAT_ACTIONS.has(id)) return false;
  if (id.startsWith('sleep_') || id === 'sleep') return false;
  if (id.startsWith('balance_')) return false;
  if (id.startsWith('work_')) return false;
  if (id.startsWith('edge_cling') || id.startsWith('edge_peek_rest')) return false;
  return true;
}

function isReasoningModel(modelName) {
  return /(^|[-_/.])(r1|reasoner|o1|o3|o4|thinking|qwq|deepseek-r)/i.test(String(modelName || ''));
}

function sleepSyncSafe(ms) {
  const wait = Math.max(1, Math.round(Number(ms) || 1));
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  } catch {
    // Environments without SharedArrayBuffer: yield immediately rather than busy-spinning CPU
  }
}

function buildTimeAndSpecialContext(now = new Date(), userBirthday = '') {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const h = d.getHours();
  const period = h < 6 ? '凌晨' : h < 11 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 22 ? '晚上' : '深夜';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(h).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const mmdd = `${m}-${day}`;

  const lines = [`当前时间：${y}-${m}-${day} ${days[d.getDay()]} ${hh}:${mm}（${period}）`];
  if (mmdd === '04-29') {
    lines.push('特别日子：今天是 4 月 29 日，藤田ことね的生日！心情格外雀跃，但收贵重礼物会不好意思，最喜欢蛋糕和真诚夸奖。');
  }
  const normUserBd = normalizeBirthdayMmDd(userBirthday);
  if (normUserBd && mmdd === normUserBd) {
    lines.push('特别日子：今天是制作人的生日！ことね虽手头紧买不起贵重礼物，但特别想亲手做拿手蛋包饭给制作人庆祝。');
  }
  if (h < 5) {
    lines.push('时段提示：现在已是凌晨深夜，若制作人还在工作，可以像大家庭长女一样自然提醒他早点休息，别硬撑熬夜。');
  } else if (isEveningSaleWindow(d)) {
    lines.push('时段提示：现在正值傍晚超市贴半价特卖标签的时间，聊到晚饭或买东西时可自然提起。');
  }
  return lines.join('\n');
}

/**
 * Matches relevant canon World-Info lore snippets against recent conversation text (zero idle cost).
 */
export function matchWorldInfo(recentText) {
  const hay = String(recentText || '').toLowerCase();
  if (!hay) return [];
  const matched = [];
  for (const entry of WORLD_INFO_ENTRIES) {
    if (entry.keys.some((kw) => hay.includes(kw.toLowerCase()))) {
      matched.push(entry.content);
    }
  }
  return matched;
}

/**
 * Strips `<think>...</think>` blocks (including unclosed trailing think blocks) cleanly.
 */
function stripThinkingBlocks(raw) {
  let s = String(raw || '');
  s = s.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  s = s.replace(/<think\b[^>]*>[\s\S]*$/gi, '');
  return s;
}

/**
 * Computes safe visible text during live SSE streaming without flickering `<think>` blocks
 * or trailing `[MEME:` / `[ACTION:` / `[JA:` / `[STYLE:` tags before they close.
 */
export function stripStreamingVisibleText(rawAccumulated) {
  let s = stripThinkingBlocks(rawAccumulated);
  // Strip any already-closed directive tags along with preceding separator whitespace
  s = s.replace(/\s*[\[［【]\s*(?:MEME|ACTION|JA|STYLE)\s*[:：][^\]］】]*[\]］】]/gi, '');
  // Hold back any unclosed directive tag being streamed at the tail (with preceding whitespace)
  s = s.replace(/\s*[\[［【]\s*(?:MEME|ACTION|JA|STYLE)?(?:\s*[:：][^\]］】]*)?$/i, '');
  // Also hold back bare partial opening bracket if followed only by prefix of a tag name
  s = s.replace(/\s*[\[［【]\s*(?:M|ME|MEM|A|AC|ACT|ACTI|ACTIO|J|S|ST|STY|STYL)?$/i, '');
  // Hold back partial `<think` opening tag at tail
  s = s.replace(/<(?:t|th|thi|thin|think)?$/i, '');
  // Hold back trailing newlines/spaces so a newline before `[JA:...]` never flickers as a blank line
  s = s.replace(/[\r\n]+$/, '');
  return s.replace(/\n{3,}/g, '\n\n').trimStart();
}

/**
 * Extracts optional `[MEME:key]`, `[ACTION:id]`, `[JA:line]`, and `[STYLE:name]` tags
 * (supporting ASCII/fullwidth colons and brackets, plus stripping `<think>` and unclosed trailing tags).
 * Never falls back to leaking raw tags if stripping leaves empty text.
 */
export function parseReplyDirectives(rawText, { validMemes = [], validActions = [] } = {}) {
  let text = stripThinkingBlocks(rawText).trim();
  let meme = null;
  let action = null;
  let jaText = null;
  let style = null;

  const memeSet = new Set(validMemes);
  const actionSet = new Set(validActions);

  text = text.replace(/[\[［【]\s*MEME\s*[:：]\s*([^\]］】]*)[\]］】]/gi, (_m, k) => {
    const key = String(k || '').trim();
    if (!meme && key && memeSet.has(key)) meme = key;
    return '';
  });

  text = text.replace(/[\[［【]\s*ACTION\s*[:：]\s*([^\]］】]*)[\]］】]/gi, (_m, a) => {
    const id = String(a || '').trim();
    if (!action && id && actionSet.has(id)) action = id;
    return '';
  });

  text = text.replace(/[\[［【]\s*JA\s*[:：]\s*([^\]］】]*)[\]］】]/gi, (_m, j) => {
    const line = String(j || '').trim();
    if (!jaText && line) jaText = line;
    return '';
  });

  text = text.replace(/[\[［【]\s*STYLE\s*[:：]\s*([^\]］】]*)[\]］】]/gi, (_m, st) => {
    const normalized = VALID_STYLE_BY_LOWER.get(String(st || '').trim().toLowerCase()) || null;
    if (!style && normalized) style = normalized;
    return '';
  });

  // Strip any unclosed trailing directive fragment caused by token truncation
  text = text.replace(/[\[［【]\s*(?:MEME|ACTION|JA|STYLE)\s*[:：][^\]］】]*$/gi, '');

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
    if (typeof copy.jaText === 'string') {
      const cleanJa = copy.jaText.trim();
      if (cleanJa) copy.jaText = cleanJa;
      else delete copy.jaText;
    } else {
      delete copy.jaText;
    }
    if (typeof copy.style === 'string') {
      const normStyle = VALID_STYLE_BY_LOWER.get(copy.style.trim().toLowerCase());
      if (normStyle) copy.style = normStyle;
      else delete copy.style;
    } else {
      delete copy.style;
    }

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
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  writeFileSync(tmp, payload, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(tmp, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
      sleepSyncSafe(25 * (attempt + 1));
    }
  }
  try { unlinkSync(tmp); } catch { /* ignore */ }
  try {
    writeFileSync(filePath, payload, 'utf8');
  } catch {
    if (lastErr) throw lastErr;
  }
}

function backupCorruptFile(filePath) {
  if (!existsSync(filePath)) return;
  try {
    copyFileSync(filePath, `${filePath}.corrupt.${Date.now()}`);
  } catch {
    // Ignore backup failure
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

function extractStreamDelta(json) {
  const delta = json?.choices?.[0]?.delta;
  if (!delta) return '';
  if (typeof delta.content === 'string') return delta.content;
  if (Array.isArray(delta.content)) {
    return delta.content
      .map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
      .join('');
  }
  return '';
}

function buildCombinedSignal(userSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (userSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([userSignal, timeoutSignal]);
  }
  return userSignal || timeoutSignal;
}

function makeAbortError() {
  const err = new Error('Chat request aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function createAiService({ dataDir, getConfig, getSkin }) {
  const memoryPath = join(dataDir, 'chat-memory.json');
  let memory = {}; // { [petId]: [{ id, role, text, jaText?, style?, imageDataUrl?, meme?, memeUrl?, action?, ts }] }
  const clearGenByPet = new Map();

  function getClearGen(petId) {
    return clearGenByPet.get(petId) || 0;
  }

  function bumpClearGen(petId) {
    clearGenByPet.set(petId, getClearGen(petId) + 1);
  }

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
          backupCorruptFile(memoryPath);
          memory = {};
        }
      }
    } catch {
      backupCorruptFile(memoryPath);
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
    bumpClearGen(petId);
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
    bumpClearGen(petId);
    const target = rounds[idx];
    const next = [...hist.slice(0, target.startIndex), ...hist.slice(target.endIndex + 1)];
    memory[petId] = next;
    saveMemory();
    return getHistory(petId);
  }

  function resolvePersona(petId, { worldInfoTexts = [], wantBilingualVoice = false, now = new Date() } = {}) {
    const cfg = getConfig();
    const pet = (cfg.pets || []).find((p) => p.id === petId);
    const basePersona = (pet?.whisperPrompt && pet.whisperPrompt.trim())
      || (cfg.ai?.persona && cfg.ai.persona.trim())
      || DEFAULT_KOTONE_PERSONA;
    const petName = pet?.name || '藤田ことね';
    const langHint = cfg.language === 'ja'
      ? '请使用日语回复（第一人称必用「あたし」，称呼对方「プロデューサー」，以自然拉长音半敬语为主，打气道谢时可偶用「っす」但不堆砌）。'
      : '请使用简体中文回复（贴合ことね轻快俏皮的语感，认真走心时收起波浪号与装饰符号，绝不说 AI 客服套话，也不要在中文里生硬夹杂「っす」）。';
    const parts = [
      basePersona,
      `你的名字是「${petName}」。`,
      buildTimeAndSpecialContext(now, cfg.ai?.userBirthday || ''),
      langHint
    ];
    if (Array.isArray(worldInfoTexts) && worldInfoTexts.length > 0) {
      parts.push(`【当前话题关联原作设定】\n${worldInfoTexts.join('\n')}`);
    }
    if (wantBilingualVoice) {
      parts.push(BILINGUAL_AUTHORS_NOTE);
    }
    return parts.filter(Boolean).join('\n');
  }

  function buildFewShotMessages({ lang, wantBilingualVoice, validActions = [] }) {
    const actionSet = new Set(validActions);
    const out = [];
    for (const pair of FEW_SHOT_PAIRS) {
      const userContent = lang === 'ja' ? pair.userJa : pair.userZh;
      let assistantContent = lang === 'ja' ? pair.ja : pair.zh;
      if (pair.action && actionSet.has(pair.action)) {
        assistantContent += ` [ACTION:${pair.action}]`;
      }
      if (wantBilingualVoice && lang !== 'ja') {
        assistantContent += `\n[JA:${pair.ja}] [STYLE:${pair.style}]`;
      }
      out.push({ role: 'user', content: userContent });
      out.push({ role: 'assistant', content: assistantContent });
    }
    return out;
  }

  function buildChatRequest({ petId, text, imageDataUrl, context, bilingualVoice }) {
    const cfg = getConfig();
    const ai = cfg.ai || {};
    const lang = cfg.language === 'ja' ? 'ja' : 'zh';
    const skin = getSkin ? getSkin(petId) : null;
    const wantBilingualVoice = Boolean(bilingualVoice ?? context?.bilingualVoice);
    const userText = String(text || '').trim();

    const validMemes = Object.keys(skin?.memes || {});
    const validActions = Object.keys(skin?.actions || {}).filter(isAllowedChatAction);

    const rawRounds = Number(ai.chatMemoryRounds);
    const rounds = Number.isFinite(rawRounds) ? Math.max(0, Math.round(rawRounds)) : 10;
    const hist = memory[petId] || [];
    const histRounds = groupHistoryIntoRounds(hist);
    const slicedRounds = rounds > 0 ? histRounds.slice(-rounds) : [];

    // Lightweight World-Info: match keywords across recent 4 rounds + current user text (zero idle tokens)
    const recentForLore = [
      ...slicedRounds.slice(-4).flatMap((r) => r.entries.map((e) => e.text || '')),
      userText
    ].join('\n');
    const worldInfoTexts = matchWorldInfo(recentForLore);

    let systemPrompt = resolvePersona(petId, { worldInfoTexts, wantBilingualVoice });
    if (ai.chatImageEnabled && validMemes.length > 0) {
      const memeLines = validMemes.slice(0, 16).map((k) => `- ${k}: ${skin.memes[k].description}`).join('\n');
      systemPrompt += `\n\n若语境合适，可在回复末尾附带最多一个表情包标记 [MEME:名称]（不要强求每句都带）：\n${memeLines}`;
    }
    if (ai.chatAnimationEnabled && validActions.length > 0) {
      systemPrompt += `\n若适合当场表演动作，可在回复末尾附带一个动作标记 [ACTION:动作名]，可选：${validActions.join(', ')}`;
    }

    const messages = [
      { role: 'system', content: systemPrompt },
      ...buildFewShotMessages({ lang, wantBilingualVoice, validActions: ai.chatAnimationEnabled ? validActions : [] })
    ];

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

    return {
      ai,
      skin,
      userText,
      validMemes,
      validActions,
      messages
    };
  }

  function finalizeChatReply({ petId, genBefore, userText, imageDataUrl, rawReply, skin, validMemes, validActions }) {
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
      jaText: parsed.jaText || undefined,
      style: parsed.style || undefined,
      meme: parsed.meme || undefined,
      memeUrl: parsed.meme ? skin?.memes?.[parsed.meme]?.url : undefined,
      action: parsed.action || undefined,
      ts: now + 1
    };

    // Guard against clearHistory/deleteRound race while LLM request was in-flight
    if (getClearGen(petId) === genBefore) {
      const liveHist = memory[petId] || [];
      memory[petId] = sanitizeHistoryEntries([...liveHist, userEntry, botEntryForMemory]);
      saveMemory();
    }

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

  async function callChatCompletions({ baseUrl, apiKey, model, messages, maxTokens = 1024, temperature = 0.85, signal = null }) {
    if (!apiKey || !baseUrl || !model) {
      const err = new Error('provider-missing');
      err.code = 'provider-missing';
      throw err;
    }
    if (signal?.aborted) throw makeAbortError();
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
      signal: buildCombinedSignal(signal, LLM_TIMEOUT_MS)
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

  async function callChatCompletionsStream({
    baseUrl,
    apiKey,
    model,
    messages,
    maxTokens = 1024,
    temperature = 0.85,
    onDelta = null,
    signal = null
  }) {
    if (!apiKey || !baseUrl || !model) {
      const err = new Error('provider-missing');
      err.code = 'provider-missing';
      throw err;
    }
    if (signal?.aborted) throw makeAbortError();
    const effectiveMaxTokens = isReasoningModel(model) ? Math.max(maxTokens, 2048) : maxTokens;
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: effectiveMaxTokens,
        temperature,
        stream: true
      }),
      signal: buildCombinedSignal(signal, STREAM_TIMEOUT_MS)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 180)}`);
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    // Graceful fallback if an OpenAI-compatible server ignores `stream: true` and returns JSON
    if (!res.body || contentType.includes('application/json')) {
      const json = await res.json();
      const content = extractMessageContent(json);
      if (!content) throw new Error('Empty LLM response');
      if (typeof onDelta === 'function') {
        const visible = stripStreamingVisibleText(content);
        if (visible) onDelta({ delta: visible, fullText: visible });
      }
      return content;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulatedRaw = '';
    let emittedVisible = '';

    function emitVisibleDelta() {
      if (typeof onDelta !== 'function') return;
      const visibleNow = stripStreamingVisibleText(accumulatedRaw);
      if (visibleNow.length > emittedVisible.length && visibleNow.startsWith(emittedVisible)) {
        const delta = visibleNow.slice(emittedVisible.length);
        emittedVisible = visibleNow;
        onDelta({ delta, fullText: visibleNow });
      } else if (visibleNow !== emittedVisible && visibleNow.length > 0 && emittedVisible.length === 0) {
        emittedVisible = visibleNow;
        onDelta({ delta: visibleNow, fullText: visibleNow });
      }
    }

    try {
      while (true) {
        if (signal?.aborted) throw makeAbortError();
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsedChunk = JSON.parse(payload);
            const piece = extractStreamDelta(parsedChunk);
            if (piece) {
              accumulatedRaw += piece;
              emitVisibleDelta();
            }
          } catch {
            // Ignore malformed keepalive chunks
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim().startsWith('data:')) {
        const payload = buffer.trim().slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            const piece = extractStreamDelta(JSON.parse(payload));
            if (piece) {
              accumulatedRaw += piece;
              emitVisibleDelta();
            }
          } catch {
            // Ignore trailing noise
          }
        }
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    const finalContent = accumulatedRaw.trim();
    if (!finalContent) {
      throw new Error('Empty LLM response');
    }
    return finalContent;
  }

  async function chat({ petId = 'main', text, imageDataUrl = null, context = null, bilingualVoice = undefined, signal = null }) {
    const genBefore = getClearGen(petId);
    const req = buildChatRequest({ petId, text, imageDataUrl, context, bilingualVoice });

    const rawReply = await callChatCompletions({
      baseUrl: req.ai.baseUrl,
      apiKey: req.ai.apiKey,
      model: req.ai.chatModel,
      messages: req.messages,
      maxTokens: 1024,
      signal
    });

    return finalizeChatReply({
      petId,
      genBefore,
      userText: req.userText,
      imageDataUrl,
      rawReply,
      skin: req.skin,
      validMemes: req.validMemes,
      validActions: req.validActions
    });
  }

  async function chatStream({
    petId = 'main',
    text,
    imageDataUrl = null,
    context = null,
    bilingualVoice = undefined,
    onDelta = null,
    signal = null
  }) {
    const genBefore = getClearGen(petId);
    const req = buildChatRequest({ petId, text, imageDataUrl, context, bilingualVoice });

    const rawReply = await callChatCompletionsStream({
      baseUrl: req.ai.baseUrl,
      apiKey: req.ai.apiKey,
      model: req.ai.chatModel,
      messages: req.messages,
      maxTokens: 1024,
      onDelta,
      signal
    });

    return finalizeChatReply({
      petId,
      genBefore,
      userText: req.userText,
      imageDataUrl,
      rawReply,
      skin: req.skin,
      validMemes: req.validMemes,
      validActions: req.validActions
    });
  }

  async function whisper({ petId = 'main', sleeping = false, context = null, bilingualVoice = undefined, signal = null } = {}) {
    const cfg = getConfig();
    const ai = cfg.ai || {};
    const wantBilingualVoice = Boolean(bilingualVoice ?? context?.bilingualVoice);
    const customWhisperModel = (ai.whisperModel && ai.whisperModel.trim()) || '';
    const primaryModel = customWhisperModel || ai.chatModel;
    const fallbackModel = customWhisperModel && ai.chatModel && customWhisperModel !== ai.chatModel
      ? ai.chatModel
      : '';
    const skin = getSkin ? getSkin(petId) : null;
    const validMemes = Object.keys(skin?.memes || {});
    const validActions = Object.keys(skin?.actions || {}).filter(isAllowedChatAction);

    let memeKey = null;
    let memeDesc = '';
    if (!sleeping && ai.whisperImageEnabled && validMemes.length > 0 && Math.random() < 0.45) {
      memeKey = validMemes[Math.floor(Math.random() * validMemes.length)];
      memeDesc = skin.memes[memeKey].description;
    }

    const systemPrompt = resolvePersona(petId, { wantBilingualVoice });
    const baseUserPrompt = sleeping
      ? '你现在正趴在桌面上打盹睡觉，迷迷糊糊说一句简短可爱的梦话（20字以内，带一点困意，可梦到存折数字、舞台，或无意识说出照顾弟妹的长女梦话）。'
      : memeKey
        ? `请顺口碎碎念一句简短自然的话（20字以内），配合这个画面情绪：「${memeDesc}」。不要提图片或表情包，也不要说客服套话。`
        : '请结合当前时段或特别日子，自然地对制作人碎碎念一句简短有生活感的话（22字以内，不要像客服也不要每次都只提钱）。';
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
        temperature: 0.95,
        signal
      });
    } catch (primaryErr) {
      if (!fallbackModel || signal?.aborted) throw primaryErr;
      raw = await callChatCompletions({
        baseUrl: ai.baseUrl,
        apiKey: ai.apiKey,
        model: fallbackModel,
        messages: whisperMessages,
        maxTokens: 512,
        temperature: 0.95,
        signal
      });
    }

    const parsed = parseReplyDirectives(raw, { validMemes, validActions });
    const resolvedMeme = memeKey || parsed.meme || null;
    return {
      text: parsed.text,
      meme: resolvedMeme,
      memeUrl: resolvedMeme ? skin?.memes?.[resolvedMeme]?.url : null,
      action: parsed.action || null,
      jaText: parsed.jaText || null,
      style: parsed.style || null
    };
  }

  async function testConnection({ baseUrl, apiKey, model }) {
    const raw = await callChatCompletions({
      baseUrl,
      apiKey,
      model,
      messages: [
        {
          role: 'system',
          content: '你是《学园偶像大师》的藤田ことね，请用元气俏皮的口吻跟制作人简短打个招呼（16字以内，不要自称AI，不要带标签）。'
        },
        { role: 'user', content: 'ことね，听得见吗？' }
      ],
      maxTokens: 256
    });
    const parsed = parseReplyDirectives(raw);
    return { ok: true, sample: parsed.text || raw };
  }

  return {
    getHistory,
    clearHistory,
    deleteMessage,
    deleteRound,
    chat,
    chatStream,
    whisper,
    testConnection
  };
}
