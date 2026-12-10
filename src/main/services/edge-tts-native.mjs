/**
 * Zero-dependency Node.js native Edge-TTS client (RFC 6455 WSS over node:tls).
 * Removes any external Python / edge-tts / ffmpeg requirement while remaining
 * compatible with Microsoft's Sec-MS-GEC DRM token protocol.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import tls from 'node:tls';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const SEC_MS_GEC_VERSION = `1-${CHROMIUM_FULL_VERSION}`;
const WSS_HOST = 'speech.platform.bing.com';
const WSS_PORT = 443;
const WSS_BASE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const WIN_EPOCH_OFFSET = 11644473600;

export function generateSecMsGec(nowMs = Date.now()) {
  let ticks = Math.floor(nowMs / 1000) + WIN_EPOCH_OFFSET;
  ticks -= ticks % 300;
  const ticks100ns = BigInt(ticks) * 10000000n;
  const strToHash = `${ticks100ns.toString()}${TRUSTED_CLIENT_TOKEN}`;
  return createHash('sha256').update(strToHash, 'ascii').digest('hex').toUpperCase();
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeWsFrame(opcode, payloadBuf) {
  const maskKey = randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function buildConfigMessage() {
  const ts = new Date().toUTCString();
  const body = JSON.stringify({
    context: {
      synthesis: {
        audio: {
          metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
          outputFormat: 'audio-24khz-48kbitrate-mono-mp3'
        }
      }
    }
  });
  return `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${body}`;
}

function buildSsmlMessage({ requestId, voice, rate, text }) {
  const ts = new Date().toUTCString();
  const safeRate = typeof rate === 'string' && /^[+-]?\d+%$/.test(rate) ? rate : '+0%';
  const langMatch = /^([a-z]{2}-[A-Z]{2})/.exec(voice);
  const xmlLang = langMatch ? langMatch[1] : 'zh-CN';
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'>` +
    `<voice name='${escapeXml(voice)}'>` +
    `<prosody pitch='+0Hz' rate='${safeRate}' volume='+0%'>${escapeXml(text)}</prosody>` +
    `</voice></speak>`;
  return `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`;
}

export function synthesizeEdgeNative({ text, voice = 'zh-CN-XiaoyiNeural', rate = '+0%', timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const cleanText = String(text || '').trim();
    if (!cleanText) return reject(new Error('Empty text for Edge-TTS'));

    const connId = randomUUID().replace(/-/g, '');
    const requestId = randomUUID().replace(/-/g, '');
    const secMsGec = generateSecMsGec();
    const wsKey = randomBytes(16).toString('base64');
    const path =
      `${WSS_BASE_PATH}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
      `&ConnectionId=${connId}`;

    let settled = false;
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];
    const audioChunks = [];

    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(buf);
    };

    const timer = setTimeout(() => finish(new Error('Edge-TTS synthesis timeout')), timeoutMs);

    const socket = tls.connect({
      host: WSS_HOST,
      port: WSS_PORT,
      servername: WSS_HOST,
      rejectUnauthorized: true
    });

    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (!settled) {
        if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks));
        else finish(new Error('Edge-TTS WebSocket closed without audio'));
      }
    });

    socket.on('secureConnect', () => {
      const muid = randomBytes(16).toString('hex').toUpperCase();
      const req = [
        `GET ${path} HTTP/1.1`,
        `Host: ${WSS_HOST}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Pragma: no-cache',
        'Cache-Control: no-cache',
        'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmgbianbfold',
        `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
        `Cookie: muid=${muid};`,
        '\r\n'
      ].join('\r\n');
      socket.write(req);
    });

    function handleMessage(opcode, payload) {
      if (opcode === 0x01) {
        const textMsg = payload.toString('utf8');
        if (textMsg.includes('Path:turn.end')) {
          if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks));
          else finish(new Error('Edge-TTS returned turn.end with 0 audio bytes'));
          return true;
        }
      } else if (opcode === 0x02) {
        if (payload.length >= 2) {
          const headerLen = payload.readUInt16BE(0);
          if (2 + headerLen <= payload.length) {
            const headerText = payload.subarray(2, 2 + headerLen).toString('utf8');
            if (headerText.includes('Path:audio')) {
              const audioData = payload.subarray(2 + headerLen);
              if (audioData.length > 0) audioChunks.push(Buffer.from(audioData));
            }
          }
        }
      }
      return false;
    }

    function processFrames() {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
            finish(new Error('Edge-TTS frame length overflow'));
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        const maskOffset = masked ? 4 : 0;
        if (recvBuf.length < offset + maskOffset + payloadLen) return;

        const payload = Buffer.from(recvBuf.subarray(offset + maskOffset, offset + maskOffset + payloadLen));
        if (masked) {
          const mk = recvBuf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mk[i & 3];
        }
        recvBuf = recvBuf.subarray(offset + maskOffset + payloadLen);

        // Control frames (may arrive between fragmented data frames per RFC 6455)
        if (opcode === 0x09) {
          socket.write(encodeWsFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        if (opcode === 0x08) {
          if (audioChunks.length > 0) finish(null, Buffer.concat(audioChunks));
          else finish(new Error('Edge-TTS closed connection'));
          return;
        }

        // Data frames with RFC 6455 FIN & continuation support
        if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            fragOpcode = null;
            fragChunks = [];
            if (handleMessage(opcode, payload)) return;
          } else {
            fragOpcode = opcode;
            fragChunks = [payload];
          }
        } else if (opcode === 0x00) {
          if (fragOpcode !== null) {
            fragChunks.push(payload);
            if (fin) {
              const full = Buffer.concat(fragChunks);
              const op = fragOpcode;
              fragOpcode = null;
              fragChunks = [];
              if (handleMessage(op, full)) return;
            }
          }
        }
      }
    }

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!upgraded) {
        const headerEnd = recvBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const head = recvBuf.subarray(0, headerEnd).toString('utf8');
        if (!/^HTTP\/1\.1 101 /i.test(head)) {
          return finish(new Error(`Edge-TTS upgrade failed: ${head.split('\r\n')[0]}`));
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(headerEnd + 4);
        socket.write(encodeWsFrame(0x01, Buffer.from(buildConfigMessage(), 'utf8')));
        socket.write(encodeWsFrame(0x01, Buffer.from(buildSsmlMessage({ requestId, voice, rate, text: cleanText }), 'utf8')));
      }
      processFrames();
    });
  });
}
