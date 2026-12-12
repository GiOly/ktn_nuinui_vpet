/**
 * Zero-dependency Node.js native Edge-TTS client (RFC 6455 WSS over node:tls).
 * Features:
 *   - Microsoft Sec-MS-GEC DRM token protocol
 *   - Full RFC 6455 fragmented continuation & interleaved Ping/Pong support
 *   - HTTP/HTTPS proxy CONNECT tunneling via HTTPS_PROXY / HTTP_PROXY (respecting NO_PROXY)
 *   - Strict `Path:turn.end` verification so truncated streams never poison disk cache
 *   - Hard memory bounds (`MAX_RECV_BUF_BYTES` / `MAX_AUDIO_BYTES`) and unref'd timers
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const SEC_MS_GEC_VERSION = `1-${CHROMIUM_FULL_VERSION}`;
const WSS_HOST = 'speech.platform.bing.com';
const WSS_PORT = 443;
const WSS_BASE_PATH = '/consumer/speech/synthesize/readaloud/edge/v1';
const WIN_EPOCH_OFFSET = 11644473600;
const MAX_RECV_BUF_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_PROXY_HEADER_BYTES = 64 * 1024;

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

function isHostBypassedByNoProxy(host, noProxyRaw) {
  const raw = String(noProxyRaw || '').trim();
  if (!raw) return false;
  const target = String(host || '').toLowerCase();
  const items = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const item of items) {
    if (item === '*') return true;
    const clean = item.replace(/:\d+$/, '');
    if (!clean) continue;
    if (clean === target) return true;
    if (clean.startsWith('.') && target.endsWith(clean)) return true;
    if (target.endsWith(`.${clean}`)) return true;
  }
  return false;
}

export function resolveEdgeProxyUrl(explicitProxyUrl = null, env = process.env) {
  if (explicitProxyUrl !== null && explicitProxyUrl !== undefined) {
    const clean = String(explicitProxyUrl).trim();
    return clean || null;
  }
  const noProxy = env?.NO_PROXY || env?.no_proxy || '';
  if (isHostBypassedByNoProxy(WSS_HOST, noProxy)) return null;
  const candidate = String(
    env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || ''
  ).trim();
  return candidate || null;
}

function parseProxyEndpoint(proxyUrl) {
  let parsed;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new Error(`Invalid proxy URL: ${proxyUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported Edge-TTS proxy protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname;
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid proxy host/port: ${proxyUrl}`);
  }
  let proxyAuth = null;
  if (parsed.username || parsed.password) {
    const user = decodeURIComponent(parsed.username || '');
    const pass = decodeURIComponent(parsed.password || '');
    proxyAuth = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
  }
  return { protocol: parsed.protocol, host, port, proxyAuth };
}

function openProxyTunnel(proxyUrl, targetHost, targetPort) {
  return new Promise((resolveTunnel, rejectTunnel) => {
    let info;
    try {
      info = parseProxyEndpoint(proxyUrl);
    } catch (err) {
      return rejectTunnel(err);
    }

    let settled = false;
    let buf = Buffer.alloc(0);
    const rawSocket = info.protocol === 'https:'
      ? tls.connect({ host: info.host, port: info.port, servername: info.host, rejectUnauthorized: true })
      : net.connect({ host: info.host, port: info.port });

    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', onErr);
      rawSocket.removeListener('close', onClose);
      if (err) {
        try { rawSocket.destroy(); } catch { /* ignore */ }
        rejectTunnel(err);
      } else {
        resolveTunnel(sock);
      }
    };

    const onErr = (err) => done(new Error(`Edge-TTS proxy connect error: ${err?.message || err}`));
    const onClose = () => done(new Error('Edge-TTS proxy closed before CONNECT completed'));
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_PROXY_HEADER_BYTES) {
        return done(new Error('Edge-TTS proxy response header too large'));
      }
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buf.subarray(0, headerEnd).toString('utf8');
      const statusLine = head.split('\r\n')[0] || '';
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        return done(new Error(`Edge-TTS proxy CONNECT rejected: ${statusLine}`));
      }
      const extra = buf.subarray(headerEnd + 4);
      if (extra.length > 0) {
        rawSocket.unshift(extra);
      }
      done(null, rawSocket);
    };

    rawSocket.on('error', onErr);
    rawSocket.on('close', onClose);
    rawSocket.on('data', onData);

    const connectEvent = info.protocol === 'https:' ? 'secureConnect' : 'connect';
    rawSocket.once(connectEvent, () => {
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        'Proxy-Connection: Keep-Alive'
      ];
      if (info.proxyAuth) {
        headers.push(`Proxy-Authorization: ${info.proxyAuth}`);
      }
      headers.push('', '');
      rawSocket.write(headers.join('\r\n'));
    });
  });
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

export function synthesizeEdgeNative({
  text,
  voice = 'zh-CN-XiaoyiNeural',
  rate = '+0%',
  timeoutMs = 15_000,
  proxyUrl = undefined
}) {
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
    let turnEnded = false;
    let recvBuf = Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];
    const audioChunks = [];
    let totalAudioBytes = 0;
    let socket = null;
    let tunnelSocket = null;

    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.destroy?.(); } catch { /* ignore */ }
      try { tunnelSocket?.destroy?.(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(buf);
    };

    const timer = setTimeout(() => finish(new Error('Edge-TTS synthesis timeout')), timeoutMs);
    timer.unref?.();

    function handleMessage(opcode, payload) {
      if (opcode === 0x01) {
        const textMsg = payload.toString('utf8');
        if (textMsg.includes('Path:turn.end')) {
          turnEnded = true;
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
              if (audioData.length > 0) {
                totalAudioBytes += audioData.length;
                if (totalAudioBytes > MAX_AUDIO_BYTES) {
                  finish(new Error('Edge-TTS audio payload exceeded size limit'));
                  return true;
                }
                audioChunks.push(Buffer.from(audioData));
              }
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
          if (bigLen > BigInt(MAX_RECV_BUF_BYTES)) {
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
          if (turnEnded && audioChunks.length > 0) finish(null, Buffer.concat(audioChunks));
          else finish(new Error('Edge-TTS stream truncated before turn.end'));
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
            const fragTotal = fragChunks.reduce((sum, c) => sum + c.length, 0);
            if (fragTotal > MAX_RECV_BUF_BYTES) {
              finish(new Error('Edge-TTS fragmented payload exceeded limit'));
              return;
            }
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

    function attachTlsSocket(tlsSock) {
      socket = tlsSock;
      socket.on('error', (err) => finish(err));
      socket.on('close', () => {
        if (!settled) {
          if (turnEnded && audioChunks.length > 0) finish(null, Buffer.concat(audioChunks));
          else finish(new Error('Edge-TTS stream truncated before turn.end'));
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

      socket.on('data', (chunk) => {
        if (settled) return;
        recvBuf = Buffer.concat([recvBuf, chunk]);
        if (recvBuf.length > MAX_RECV_BUF_BYTES) {
          return finish(new Error('Edge-TTS receive buffer limit exceeded'));
        }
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
    }

    const effectiveProxy = resolveEdgeProxyUrl(proxyUrl);
    if (!effectiveProxy) {
      const directSocket = tls.connect({
        host: WSS_HOST,
        port: WSS_PORT,
        servername: WSS_HOST,
        rejectUnauthorized: true
      });
      attachTlsSocket(directSocket);
      return;
    }

    openProxyTunnel(effectiveProxy, WSS_HOST, WSS_PORT)
      .then((rawSock) => {
        if (settled) {
          try { rawSock.destroy(); } catch { /* ignore */ }
          return;
        }
        tunnelSocket = rawSock;
        const proxiedTls = tls.connect({
          socket: rawSock,
          servername: WSS_HOST,
          rejectUnauthorized: true
        });
        attachTlsSocket(proxiedTls);
      })
      .catch((err) => finish(err));
  });
}
