/**
 * Splits a Kotone speech bubble into surface dialogue (`main`) and an optional
 * Gakumas Commu-style inner-monologue sub-layer (`inner`) for trailing
 * parenthetical whispers like `（其实偷偷看了你半天了……）`.
 *
 * Pure ESM utility shared by desktop bubble (`app.mjs`) and chat window (`chat.mjs`).
 */

const TECHNICAL_PAREN_RE =
  /^(?:ctrl|alt|shift|cmd|http|https|esc|enter|tab|main|api|tts|ai|skin\b|剩余|残り|\d+\s*(?:分钟|分|秒|小时|%|ms|px|mb|kb|条|件|次)|已开启|手动|自动)/i;

const TRAILING_INNER_RE = /([\s\S]+?)[\s\u3000]*[（(]([^（）()]{4,90})[）)]\s*$/;

/**
 * @param {string} rawText
 * @param {string | null} [explicitInner]
 * @returns {{ main: string, inner: string | null }}
 */
export function splitBubbleInnerThought(rawText, explicitInner = null) {
  const text = String(rawText ?? '').trim();
  const forcedInner = typeof explicitInner === 'string' ? explicitInner.trim() : '';
  if (forcedInner) {
    return { main: text, inner: forcedInner };
  }
  if (!text) return { main: '', inner: null };

  const match = text.match(TRAILING_INNER_RE);
  if (!match) return { main: text, inner: null };

  const mainPart = match[1].trim();
  const innerPart = match[2].trim();
  if (!mainPart || mainPart.length < 2) {
    return { main: text, inner: null };
  }
  if (TECHNICAL_PAREN_RE.test(innerPart)) {
    return { main: text, inner: null };
  }
  // Avoid splitting pure numeric / shortcut / ASCII code notes
  if (/^[0-9A-Za-z+\-_./:\s]+$/.test(innerPart)) {
    return { main: text, inner: null };
  }

  return { main: mainPart, inner: innerPart };
}
