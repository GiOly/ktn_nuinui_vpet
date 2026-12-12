/**
 * OS-level desktop notifications for companion notices & recovery hints
 * (e.g., hiding to tray or enabling click-through mode).
 *
 * Anti-double-interruption policy:
 *   - When the pet window is already visible on screen and the notification is not `force` / `urgent`
 *     (and `notifyWhenFocused` is false), suppress duplicate Windows OS Toast popups so the user isn't
 *     bombarded by BOTH an overhead pet bubble AND an OS toast chime simultaneously.
 *   - Forwards `{ category, petId }` to `onClick`.
 */

import electron from 'electron';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { Notification: DefaultNotification, nativeImage } =
  electron && typeof electron === 'object' ? electron : {};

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
  if (!nativeImage?.createFromPath) return undefined;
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

export function createNotifyService({
  getConfig,
  isHostFocused,
  isPetVisible,
  onClick: defaultOnClick,
  NotificationCtor = DefaultNotification
} = {}) {
  const activeNotifications = new Set();

  function send(payload = {}, opts = {}) {
    const cfg = getConfig?.() || {};
    const {
      title = 'ことね',
      body = '',
      silent = false,
      force: payloadForce = false,
      urgent: payloadUrgent = false,
      category = 'notice',
      petId = 'main',
      onClick: payloadOnClick = null
    } = (payload && typeof payload === 'object') ? payload : {};

    const force = Boolean(payloadForce || opts?.force);
    const urgent = Boolean(payloadUrgent || opts?.urgent);
    const clickHandler = typeof payloadOnClick === 'function'
      ? payloadOnClick
      : (typeof opts?.onClick === 'function' ? opts.onClick : defaultOnClick);

    if (!force && !cfg.notificationsEnabled) return false;
    if (!force && !urgent && !cfg.notifyWhenFocused) {
      if (isHostFocused?.()) return false;
      // Suppress duplicate OS toast when the pet bubble is already visible on the desktop
      if (typeof isPetVisible === 'function' && isPetVisible(petId)) return false;
    }
    if (!NotificationCtor || (typeof NotificationCtor.isSupported === 'function' && !NotificationCtor.isSupported())) {
      return false;
    }

    const clickMeta = { category, petId };

    try {
      const icon = resolveNotificationIcon();
      const notif = new NotificationCtor({
        title,
        body: String(body || '').slice(0, 160),
        silent: Boolean(silent),
        ...(icon ? { icon } : {})
      });
      activeNotifications.add(notif);
      const cleanup = () => activeNotifications.delete(notif);
      notif.once?.('close', cleanup);
      notif.once?.('failed', cleanup);
      notif.on?.('click', () => {
        try {
          clickHandler?.(clickMeta);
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
