/**
 * Проверка и установка обновлений (desktop / Tauri updater).
 */

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const SNOOZE_MS = 24 * 60 * 60 * 1000;
const RELEASES_URL = 'https://github.com/Klipsik/intyrnet-radivo/releases/latest';

/** @type {ReturnType<typeof setInterval>|null} */
let checkTimer = null;
/** @type {(() => void)|null} */
let unlistenAction = null;
let skipToastUntilNextTick = false;
let installInProgress = false;
let started = false;

/**
 * @param {unknown} err
 * @returns {string}
 */
export function formatUpdaterError(err) {
  if (!err) return 'Неизвестная ошибка обновления';
  if (typeof err === 'string') {
    return humanizeUpdaterMessage(err);
  }
  if (typeof err === 'object') {
    const message = /** @type {{ message?: unknown, error?: unknown }} */ (err).message
      ?? /** @type {{ error?: unknown }} */ (err).error;
    if (typeof message === 'string' && message.trim()) {
      return humanizeUpdaterMessage(message);
    }
    try {
      return humanizeUpdaterMessage(JSON.stringify(err));
    } catch {
      // fall through
    }
  }
  return humanizeUpdaterMessage(String(err));
}

/**
 * @param {string} message
 */
function humanizeUpdaterMessage(message) {
  const lower = message.toLowerCase();
  if (lower.includes('invalid updater binary format')) {
    return 'Автообновление не смогло поставить пакет (часто на старом .deb). Скачайте 1.4.2+ вручную с Releases - дальше обновления заработают.';
  }
  if (lower.includes('could not fetch') || lower.includes('network') || lower.includes('error sending request')) {
    return 'Не удалось проверить обновления (сеть). Откройте Releases вручную.';
  }
  return message;
}

/**
 * @param {string} text
 * @param {boolean} [isError]
 */
function setAboutStatus(text, isError = false) {
  const statusEl = document.getElementById('updateStatus');
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.style.color = isError ? '#ff6b6b' : 'rgba(255,255,255,0.9)';
}

async function isSnoozed() {
  try {
    const settings = await invoke('get_settings');
    const until = settings?.update_snooze_until;
    return typeof until === 'number' && until > Date.now();
  } catch {
    return false;
  }
}

/**
 * @param {boolean} enabled
 */
async function applySnoozeToday(enabled) {
  if (!enabled) return;
  await invoke('set_update_snooze_until', { snoozeUntil: Date.now() + SNOOZE_MS });
}

async function openReleasesPage() {
  try {
    await invoke('open_external_url', { url: RELEASES_URL });
  } catch (err) {
    console.error('Не удалось открыть Releases:', err);
  }
}

/**
 * @param {{ onStatus?: (text: string, isError?: boolean) => void }} [options]
 */
export async function installAvailableUpdate(options = {}) {
  const onStatus = options.onStatus || setAboutStatus;
  if (installInProgress) {
    onStatus('Установка уже выполняется...', true);
    return false;
  }

  installInProgress = true;
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const { relaunch } = await import('@tauri-apps/plugin-process');

    onStatus('Проверка обновлений...');
    const update = await check();
    if (!update) {
      onStatus('Установлена последняя версия');
      return false;
    }

    onStatus(`Доступна версия ${update.version}. Загрузка...`);
    await update.downloadAndInstall((event) => {
      if (event?.event === 'Started') {
        onStatus(`Загрузка ${update.version}...`);
      } else if (event?.event === 'Progress') {
        const { downloaded, contentLength } = event.data || {};
        if (contentLength) {
          const pct = Math.min(100, Math.round((downloaded / contentLength) * 100));
          onStatus(`Загрузка ${update.version}... ${pct}%`);
        }
      } else if (event?.event === 'Finished') {
        onStatus('Установка (может понадобиться пароль)...');
      }
    });

    onStatus('Перезапуск...');
    await relaunch();
    return true;
  } catch (err) {
    const message = formatUpdaterError(err);
    console.error('Ошибка обновления:', err);
    onStatus(message || 'Ошибка обновления', true);
    await openReleasesPage();
    return false;
  } finally {
    installInProgress = false;
  }
}

/**
 * @param {{ forceToast?: boolean }} [options]
 */
export async function checkForUpdateToast(options = {}) {
  const forceToast = options.forceToast === true;
  try {
    if (await isSnoozed()) return null;

    if (skipToastUntilNextTick && !forceToast) {
      return null;
    }

    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) return null;

    await invoke('show_update_notification', { version: update.version });
    return update;
  } catch (err) {
    console.warn('Фоновая проверка обновлений не удалась:', formatUpdaterError(err));
    return null;
  }
}

async function handleNotificationAction(payload) {
  const action = payload?.action;
  const snoozeToday = !!payload?.snoozeToday;

  if (action === 'postpone') {
    skipToastUntilNextTick = true;
    if (snoozeToday) {
      try {
        await applySnoozeToday(true);
      } catch (err) {
        console.error('Не удалось сохранить snooze:', err);
      }
    }
    return;
  }

  if (action === 'update') {
    if (snoozeToday) {
      try {
        await applySnoozeToday(true);
      } catch {
        // ignore
      }
    }
    await installAvailableUpdate({ onStatus: setAboutStatus });
  }
}

/**
 * Запуск автопроверки (старт + раз в час) и слушателя toast-кнопок.
 */
export async function startUpdateChecker() {
  if (started) return;
  started = true;

  try {
    unlistenAction = await listen('update-notification-action', (event) => {
      handleNotificationAction(event.payload);
    });
  } catch (err) {
    console.warn('Не удалось подписаться на update-notification-action:', err);
  }

  // Первая проверка чуть позже старта, чтобы не мешать загрузке станций
  setTimeout(() => {
    checkForUpdateToast({ forceToast: true });
  }, 8000);

  checkTimer = setInterval(() => {
    skipToastUntilNextTick = false;
    checkForUpdateToast({ forceToast: false });
  }, CHECK_INTERVAL_MS);
}

export function stopUpdateChecker() {
  if (checkTimer) {
    clearInterval(checkTimer);
    checkTimer = null;
  }
  if (unlistenAction) {
    unlistenAction();
    unlistenAction = null;
  }
  started = false;
}
