import { invoke } from '@tauri-apps/api/core';
import { setPlaybackStatus, getPlaybackGeneration } from './playbackStatus.js';
import { playStream } from './streamPlayback.js';
import { ensureEqAttached } from './equalizerService.js';
import { isAndroid } from '../utils/platform.js';

const MAX_SAME_URL_RETRIES = 2;
const RETRY_DELAY_MS = 1500;

/** @type {null | {
 *   generation: number,
 *   audio: HTMLAudioElement,
 *   hlsPlayer: import('hls.js').default|null,
 *   station: object,
 *   url: string,
 *   kind: 'hls'|'native',
 *   formatId: string|null,
 *   options: Array<{ id: string, label: string, url: string, kind: 'hls'|'native' }>,
 *   setHlsPlayer: (p: import('hls.js').default|null) => void,
 *   onFormatChanged?: (formatId: string) => void|Promise<void>
 * }} */
let context = null;

/** @type {Set<string>} */
let triedFormatIds = new Set();
let sameUrlRetries = 0;
let handling = false;

/**
 * @param {object} ctx
 */
export function armStreamWatchdog(ctx) {
  context = ctx;
  triedFormatIds = new Set();
  if (ctx.formatId) triedFormatIds.add(ctx.formatId);
  sameUrlRetries = 0;
  handling = false;
}

export function disarmStreamWatchdog() {
  context = null;
  handling = false;
}

/**
 * @param {Partial<typeof context>} partial
 */
export function patchStreamWatchdog(partial) {
  if (!context || !partial) return;
  Object.assign(context, partial);
}

/**
 * @param {object} station
 * @param {string} title
 * @param {string} body
 * @param {string} [label]
 */
async function notifyStreamIssue(station, title, body, label = 'Поток') {
  try {
    if (await isAndroid()) return;
    const coverUrl = station?.logo || station?.cover || station?.artwork_url || null;
    await invoke('show_track_notification', {
      title: title || 'Поток оборвался',
      body: body || '',
      imageUrl: coverUrl,
      stationName: station?.name || null,
      label,
      isStationNotification: false,
      forceShow: true,
      kind: 'stream_error'
    });
  } catch (err) {
    console.warn('Не удалось показать уведомление об обрыве:', err);
  }
}

function pickAlternateOption(options, currentUrl, currentKind) {
  if (!Array.isArray(options) || options.length === 0) return null;

  const unused = options.filter((item) => {
    if (!item?.url) return false;
    if (item.url === currentUrl) return false;
    if (item.id && triedFormatIds.has(item.id)) return false;
    return true;
  });

  if (unused.length === 0) return null;

  // Сначала другой kind, потом любой оставшийся
  const otherKind = unused.find((item) => item.kind !== currentKind);
  return otherKind || unused[0];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Обработка fatal ошибки потока.
 * @param {{ reason?: string }} [info]
 */
export async function handleStreamFailure(info = {}) {
  if (!context || handling) return;
  const gen = context.generation;
  if (gen !== getPlaybackGeneration()) return;

  handling = true;
  setPlaybackStatus('reconnecting', gen);

  const { audio, station, url, kind, options, setHlsPlayer, onFormatChanged } = context;
  const reason = info.reason || 'network';

  try {
    const alternate = pickAlternateOption(options, url, kind);
    if (alternate) {
      const fromLabel = context.formatId || (kind === 'hls' ? 'HLS' : 'MP3');
      const toLabel = alternate.label || alternate.id || (alternate.kind === 'hls' ? 'HLS' : 'AAC');
      await notifyStreamIssue(
        station,
        `${fromLabel} недоступен`,
        `Переключаюсь на ${toLabel}`,
        'Поток'
      );

      if (alternate.id) triedFormatIds.add(alternate.id);
      sameUrlRetries = 0;

      const playback = await playStream({
        url: alternate.url,
        kind: alternate.kind,
        audio,
        hlsPlayer: context.hlsPlayer,
        station,
        fallbackOptions: options,
        onFatalError: (info) => {
          handleStreamFailure(info);
        }
      });
      setHlsPlayer?.(playback.hlsPlayer);
      context.hlsPlayer = playback.hlsPlayer;
      context.url = alternate.url;
      context.kind = alternate.kind;
      context.formatId = alternate.id || null;
      ensureEqAttached();
      if (alternate.id) {
        await onFormatChanged?.(alternate.id);
      }
      setPlaybackStatus('buffering', gen);
      return;
    }

    if (sameUrlRetries < MAX_SAME_URL_RETRIES) {
      sameUrlRetries += 1;
      await notifyStreamIssue(
        station,
        'Поток оборвался',
        'Переподключаюсь…',
        'Поток'
      );
      await sleep(RETRY_DELAY_MS);
      if (gen !== getPlaybackGeneration() || !context) return;

      const playback = await playStream({
        url,
        kind,
        audio,
        hlsPlayer: context.hlsPlayer,
        station,
        fallbackOptions: options,
        onFatalError: (info) => {
          handleStreamFailure(info);
        }
      });
      setHlsPlayer?.(playback.hlsPlayer);
      context.hlsPlayer = playback.hlsPlayer;
      ensureEqAttached();
      setPlaybackStatus('buffering', gen);
      return;
    }

    setPlaybackStatus('error', gen);
    await notifyStreamIssue(
      station,
      'Не удалось подключить поток',
      station?.name || reason,
      'Поток'
    );
  } catch (err) {
    console.error('streamWatchdog:', err);
    setPlaybackStatus('error', gen);
  } finally {
    handling = false;
  }
}

export default {
  armStreamWatchdog,
  disarmStreamWatchdog,
  patchStreamWatchdog,
  handleStreamFailure
};
