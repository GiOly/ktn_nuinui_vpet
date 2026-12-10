/**
 * OS-level desktop notifications when work status completes / needs approval / errors,
 * as well as forced recovery hints when hiding to tray or enabling click-through.
 */

import { Notification, nativeImage } from 'electron';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const iconPngPath = fileURLToPath(new URL('../../renderer/assets/icon.png', import.meta.url));
const iconIcoPath = fileURLToPath(new URL('../../renderer/assets/icon.ico', import.meta.url));

function unpackAsarPath(p) {
  if (typeof p === 'string' && p.includes('app.asar') && !p.includes('app.asar.unpacked')) {
    const unpacked = p.replace('app.asar', 'app.asar.unpacked');
    if (existsSync(unpacked)) return unpacked;
  }
  return p;
}

function resolveNotificationIcon() {
  for (const candidate of [iconPngPath, iconIcoPath].map(unpackAsarPath)) {
    if (!existsSync(candidate)) continue;
    try {
      const img = nativeImage.createFromPath(candidate);
      if (img && !img.isEmpty()) return img;
    } catch {
      // Ignore unreadable icon and try fallback
    }
  }
  return undefined;
}

export function createNotifyService({ getConfig, isHostFocused, onClick: defaultOnClick } = {}) {
  const activeNotifications = new Set();

  function send(payload = {}, opts = {}) {
    const cfg = getConfig?.() || {};
    const {
      title = '藤田ことね',
      body = '',
      silent = false,
      force: payloadForce = false,
      onClick: payloadOnClick = null
    } = (payload && typeof payload === 'object') ? payload : {};
    const force = Boolean(payloadForce || opts?.force);
    const clickHandler = typeof payloadOnClick === 'function'
      ? payloadOnClick
      : (typeof opts?.onClick === 'function' ? opts.onClick : defaultOnClick);

    if (!cfg.notificationsEnabled) return false;
    if (!force && !cfg.notifyWhenFocused && isHostFocused?.()) return false;
    if (!Notification.isSupported()) return false;

    try {
      const icon = resolveNotificationIcon();
      const notif = new Notification({
        title,
        body: String(body || '').slice(0, 160),
        silent: Boolean(silent),
        ...(icon ? { icon } : {})
      });
      activeNotifications.add(notif);
      const cleanup = () => activeNotifications.delete(notif);
      notif.once('close', cleanup);
      notif.once('failed', cleanup);
      notif.on('click', () => {
        try {
          clickHandler?.();
        } catch {
          // Ignore click callback errors
        }
        cleanup();
      });
      notif.show();
      return true;
    } catch {
      return false;
    }
  }

  return { send, notify: send };
}
