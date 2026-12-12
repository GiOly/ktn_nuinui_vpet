/**
 * System tray controller and re-export of the bilingual Kotone menu builder.
 * Features:
 *   - Uses `unpackAsarPath` for packaged `.asar` icon loading reliability
 *   - Windows native UX: left-click toggles visibility cleanly; right-click pops context menu
 *   - Live tooltip syncing for Presence Mode (Active / Focus / Quiet / Auto-Quiet) & Click-Through
 */

import { Menu, Tray, nativeImage } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { buildPetMenuTemplate } from '../core/menu-builder.mjs';

export { buildPetMenuTemplate };

const trayIconPath = fileURLToPath(new URL('../renderer/assets/tray-icon.png', import.meta.url));
const trayIcon2xPath = fileURLToPath(new URL('../renderer/assets/tray-icon@2x.png', import.meta.url));
const appIconPngPath = fileURLToPath(new URL('../renderer/assets/icon.png', import.meta.url));

function unpackAsarPath(p) {
  if (typeof p === 'string' && p.includes('app.asar') && !p.includes('app.asar.unpacked')) {
    const unpacked = p.replace('app.asar', 'app.asar.unpacked');
    if (existsSync(unpacked)) return unpacked;
  }
  return p;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function createProceduralTrayIcon() {
  const size = 32;
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;

  for (let y = 0; y < size; y++) {
    const rowOff = y * (1 + size * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - cx, y - cy);
      let rr = 0, gg = 0, bb = 0, aa = 0;
      if (r <= 14.5) {
        rr = 136; gg = 235; bb = 220; aa = 255;
        if (r <= 12.2) { rr = 249; gg = 213; bb = 110; aa = 255; }
        if (Math.hypot(x - 11.5, y - 16.5) <= 2.1 || Math.hypot(x - 20.5, y - 16.5) <= 2.1) {
          rr = 115; gg = 72; bb = 28; aa = 255;
        }
        if (Math.hypot(x - 10.8, y - 15.8) <= 0.8 || Math.hypot(x - 19.8, y - 15.8) <= 0.8) {
          rr = 255; gg = 252; bb = 235; aa = 255;
        }
        if (Math.hypot(x - 8.5, y - 19.5) <= 2.0 || Math.hypot(x - 23.5, y - 19.5) <= 2.0) {
          rr = 246; gg = 152; bb = 158; aa = 255;
        }
        if (y >= 24 && y <= 27 && Math.abs(x - 16) <= 5) {
          rr = 215; gg = 156; bb = 224; aa = 255;
        }
      }
      const p = rowOff + 1 + x * 4;
      raw[p] = rr; raw[p + 1] = gg; raw[p + 2] = bb; raw[p + 3] = aa;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  return nativeImage.createFromBuffer(png);
}

function createKotoneTrayIcon() {
  const path1x = unpackAsarPath(trayIconPath);
  const path2x = unpackAsarPath(trayIcon2xPath);
  const pathApp = unpackAsarPath(appIconPngPath);

  if (existsSync(path1x)) {
    try {
      const base = nativeImage.createFromPath(path1x);
      if (base && !base.isEmpty()) {
        if (existsSync(path2x)) {
          try {
            const existingScales = typeof base.getScaleFactors === 'function' ? base.getScaleFactors() : [];
            if (!existingScales.includes(2) && typeof base.addRepresentation === 'function') {
              const buf2x = readFileSync(path2x);
              const img2x = nativeImage.createFromBuffer(buf2x);
              if (img2x && !img2x.isEmpty()) {
                const sz = img2x.getSize();
                base.addRepresentation({
                  scaleFactor: 2.0,
                  width: sz.width,
                  height: sz.height,
                  buffer: buf2x
                });
              }
            }
          } catch {
            // Keep valid 1x tray icon if @2x fails to attach
          }
        }
        return base;
      }
    } catch {
      // Fall through to secondary assets or procedural icon
    }
  }

  if (existsSync(path2x)) {
    try {
      const img2x = nativeImage.createFromPath(path2x);
      if (img2x && !img2x.isEmpty()) return img2x;
    } catch {
      // Ignore
    }
  }

  if (existsSync(pathApp)) {
    try {
      const appImg = nativeImage.createFromPath(pathApp);
      if (appImg && !appImg.isEmpty()) {
        return appImg.resize({ width: 32, height: 32, quality: 'best' });
      }
    } catch {
      // Ignore
    }
  }

  return createProceduralTrayIcon();
}

function formatTrayTooltip(deps) {
  const cfg = deps?.config || {};
  const lang = cfg.language === 'ja' ? 'ja' : 'zh';
  const quiet = deps?.quietState || deps?.state?.quietState || deps?.runtime?.quietState || null;
  const presenceMode = quiet?.active
    ? 'quiet'
    : (quiet?.presenceMode || cfg.quiet?.presenceMode || 'active');
  const parts = ['ことね Desktop Pet'];

  if (quiet?.active) {
    if (quiet.indefinite) {
      parts.push(lang === 'ja' ? '通知オフ中' : '免打扰中');
    } else if (quiet.autoActive && !quiet.manualActive) {
      parts.push(lang === 'ja' ? '自動通知オフ中' : '自动免打扰中');
    } else {
      const mins = Math.max(1, Math.ceil((Number(quiet.remainingMs) || 0) / 60_000));
      parts.push(lang === 'ja' ? `通知オフ 残り${mins}分` : `免打扰 剩余${mins}分钟`);
    }
  } else if (presenceMode === 'focus') {
    parts.push(lang === 'ja' ? '集中サポート中' : '专注伴读中');
  }

  if (cfg.clickThrough) {
    parts.push(lang === 'ja' ? 'マウス透過ON（右クリックで解除）' : '鼠标穿透已开启（右键托盘取消）');
  }

  const upd = deps?.updateState;
  if (upd?.status === 'ready' && upd?.latestVersion) {
    parts.push(lang === 'ja' ? `v${upd.latestVersion} 更新準備完了` : `v${upd.latestVersion} 更新就绪`);
  } else if (upd?.status === 'available' && upd?.latestVersion) {
    parts.push(lang === 'ja' ? `新バージョン v${upd.latestVersion}` : `发现新版本 v${upd.latestVersion}`);
  }

  return parts.join(' · ');
}

export function createAppTray(getMenuDeps) {
  const icon = createKotoneTrayIcon();
  const tray = new Tray(icon);
  tray.setToolTip('ことね Desktop Pet');

  let quietRefreshTimer = null;

  function syncQuietCountdownTimer(deps) {
    const quiet = deps?.quietState || deps?.state?.quietState || deps?.runtime?.quietState || null;
    const needTick = Boolean(quiet?.active && !quiet?.indefinite && Number(quiet?.remainingMs) > 0);
    if (needTick && !quietRefreshTimer) {
      quietRefreshTimer = setInterval(() => {
        if (!tray.isDestroyed()) refresh();
      }, 30_000);
      quietRefreshTimer.unref?.();
    } else if (!needTick && quietRefreshTimer) {
      clearInterval(quietRefreshTimer);
      quietRefreshTimer = null;
    }
  }

  function refresh() {
    if (tray.isDestroyed()) return;
    const deps = getMenuDeps();
    const template = buildPetMenuTemplate(deps);
    tray.setContextMenu(Menu.buildFromTemplate(template));
    tray.setToolTip(formatTrayTooltip(deps));
    syncQuietCountdownTimer(deps);
  }

  // Windows native tray convention: left-click toggles visibility cleanly; right-click opens context menu
  tray.on('click', () => {
    const deps = getMenuDeps();
    deps?.handlers?.toggleVisibility?.();
  });

  tray.on('right-click', () => {
    refresh();
    tray.popUpContextMenu();
  });

  function destroy() {
    if (quietRefreshTimer) {
      clearInterval(quietRefreshTimer);
      quietRefreshTimer = null;
    }
    if (!tray.isDestroyed()) tray.destroy();
  }

  refresh();
  return { tray, refresh, destroy };
}
