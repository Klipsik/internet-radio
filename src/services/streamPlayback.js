/**
 * Абстракция воспроизведения: desktop HTMLAudio/hls.js, Android native ExoPlayer.
 */

import Hls from 'hls.js';
import { isHlsUrl } from '../utils/helpers.js';
import { isAndroid } from '../utils/platform.js';
import { attachStreamClock, detachStreamClock } from './streamClock.js';
import { createVolnaHlsLoader } from './hlsProxyLoader.js';
import { applyNativePlaybackUrl } from './mediaProxyUrl.js';

/** @type {boolean|null} */
let androidMode = null;

/** @type {null | typeof import('tauri-plugin-native-audio-api')} */
let nativeAudioApi = null;

/** @type {(() => void)|null} */
let unlistenNativeState = null;

/** @type {(() => void)|null} */
let unlistenNativeAction = null;

/** @type {{ audio: HTMLAudioElement|null, hlsPlayer: import('hls.js').default|null }} */
let desktopRefs = { audio: null, hlsPlayer: null };

/**
 * @returns {Promise<boolean>}
 */
async function useNativeAndroid() {
  if (androidMode === null) {
    androidMode = await isAndroid();
  }
  return androidMode;
}

async function ensureNativeApi() {
  if (nativeAudioApi) return nativeAudioApi;
  nativeAudioApi = await import('tauri-plugin-native-audio-api');
  await nativeAudioApi.initialize();
  return nativeAudioApi;
}

/**
 * @param {(state: object) => void} onState
 * @param {(action: 'next'|'previous') => void} onAction
 */
export async function initPlaybackBackend({ onState, onAction } = {}) {
  if (!(await useNativeAndroid())) return;

  const api = await ensureNativeApi();

  if (unlistenNativeState) {
    try { unlistenNativeState(); } catch { /* ignore */ }
    unlistenNativeState = null;
  }
  if (unlistenNativeAction) {
    try { unlistenNativeAction(); } catch { /* ignore */ }
    unlistenNativeAction = null;
  }

  if (typeof onState === 'function') {
    unlistenNativeState = await api.addStateListener(onState);
  }
  if (typeof onAction === 'function') {
    unlistenNativeAction = await api.addActionListener((payload) => {
      const action = payload?.action;
      if (action === 'next' || action === 'previous') {
        onAction(action);
      }
    });
  }
}

/**
 * @param {import('hls.js').default|null} hlsPlayer
 */
export function destroyHlsPlayer(hlsPlayer) {
  detachStreamClock();
  if (!hlsPlayer) return null;
  try {
    hlsPlayer.destroy();
  } catch {
    // ignore
  }
  return null;
}

/**
 * @param {{ audio: HTMLAudioElement|null, hlsPlayer: import('hls.js').default|null }} params
 */
export async function pauseStreamPlayback({ audio, hlsPlayer }) {
  if (await useNativeAndroid()) {
    try {
      const api = await ensureNativeApi();
      await api.pause();
    } catch (err) {
      console.warn('Native pause failed:', err);
    }
    return;
  }

  if (!audio) return;

  audio.pause();

  if (hlsPlayer) {
    try {
      hlsPlayer.stopLoad();
    } catch {
      // ignore
    }
    return;
  }

  if (audio.src) {
    audio.dataset.resumeSrc = audio.src;
    audio.removeAttribute('src');
    try {
      audio.load();
    } catch {
      // ignore
    }
  }
}

/**
 * @param {{ audio: HTMLAudioElement|null, hlsPlayer: import('hls.js').default|null }} params
 * @returns {Promise<void>}
 */
export async function resumeStreamPlayback({ audio, hlsPlayer }) {
  if (await useNativeAndroid()) {
    try {
      const api = await ensureNativeApi();
      await api.play();
    } catch (err) {
      console.warn('Native play failed:', err);
    }
    return;
  }

  if (!audio) return;

  if (hlsPlayer) {
    try {
      hlsPlayer.startLoad();
    } catch {
      // ignore
    }
    return audio.play().then(() => {}).catch(() => {});
  }

  const resumeSrc = audio.dataset.resumeSrc;
  if (resumeSrc && !audio.src) {
    audio.src = resumeSrc;
    delete audio.dataset.resumeSrc;
    try {
      audio.load();
    } catch {
      // ignore
    }
  }

  return audio.play().then(() => {}).catch(() => {});
}

/**
 * Обновить метаданные в шторке (Android MediaSession).
 * @param {{ title?: string, artist?: string, cover?: string, station?: { name?: string } }} trackInfo
 */
export async function updateNativeMetadata(trackInfo) {
  if (!(await useNativeAndroid()) || !trackInfo) return;
  try {
    const api = await ensureNativeApi();
    const state = await api.getState();
    // setSource без смены URL обновляет metadata только при новом play;
    // для live держим title/artist через повторный setSource нельзя без рестарта.
    // Плагин принимает metadata в setSource - обновляем при смене трека вместе с текущим src.
    if (!state?.isPlaying && state?.status !== 'loading' && state?.status !== 'playing') return;
  } catch {
    // ignore
  }
}

/**
 * @param {object} params
 * @param {string} params.url
 * @param {'hls'|'native'} params.kind
 * @param {HTMLAudioElement} params.audio
 * @param {import('hls.js').default|null} params.hlsPlayer
 * @param {object|null} params.station
 * @param {Array<{ url: string, kind: 'hls'|'native' }>|null} [params.fallbackOptions]
 * @param {(info: { reason: string }) => void} [params.onFatalError]
 * @param {{ title?: string, artist?: string, artworkUrl?: string }} [params.metadata]
 * @returns {Promise<{ hlsPlayer: import('hls.js').default|null, usesHlsJs: boolean }>}
 */
export async function playStream({
  url,
  kind,
  audio,
  hlsPlayer,
  station,
  fallbackOptions = null,
  onFatalError = null,
  metadata = null
}) {
  if (await useNativeAndroid()) {
    desktopRefs = { audio: null, hlsPlayer: null };
    destroyHlsPlayer(hlsPlayer);

    const reportFatal = (reason) => {
      if (typeof onFatalError === 'function') {
        onFatalError({ reason });
        return true;
      }
      return false;
    };

    const preferNative = (fallbackOptions || []).find((item) => item.kind === 'native');
    let playUrl = url;
    // На Android ExoPlayer лучше с native MP3/AAC; HLS тоже поддерживается
    if (kind === 'hls' && preferNative?.url) {
      playUrl = preferNative.url;
    }

    try {
      const api = await ensureNativeApi();
      const stationName = station?.name || metadata?.artist || 'Интернет радио';
      const title = metadata?.title || 'Прямой эфир';
      await api.setSource({
        src: playUrl,
        title,
        artist: stationName,
        artworkUrl: metadata?.artworkUrl || station?.logo || station?.image || undefined
      });
      await api.play();
      return { hlsPlayer: null, usesHlsJs: false };
    } catch (err) {
      console.error('Native playback error:', err);
      reportFatal('native-error');
      return { hlsPlayer: null, usesHlsJs: false };
    }
  }

  let nextHlsPlayer = destroyHlsPlayer(hlsPlayer);
  let usesHlsJs = false;
  let networkRetries = 0;
  const MAX_NETWORK_RETRIES = 2;

  const shouldUseHls = kind === 'hls' || isHlsUrl(url);

  const reportFatal = (reason) => {
    if (typeof onFatalError === 'function') {
      onFatalError({ reason });
      return true;
    }
    return false;
  };

  const fallbackToNative = async (reason) => {
    if (reportFatal(reason)) return true;
    nextHlsPlayer = destroyHlsPlayer(nextHlsPlayer);
    usesHlsJs = false;
    const nativeFallback = (fallbackOptions || []).find((item) => item.kind === 'native')
      || (station?.stream_url ? { url: station.stream_url, kind: 'native' } : null);
    if (nativeFallback?.url) {
      console.warn(`HLS недоступен (${reason}), переключаюсь на native:`, station?.name || '');
      await applyNativePlaybackUrl(audio, nativeFallback.url);
      audio.play().catch(() => {});
      return true;
    }
    return false;
  };

  const HlsCtor = typeof Hls !== 'undefined' ? Hls : null;

  if (shouldUseHls && HlsCtor?.isSupported?.()) {
    usesHlsJs = true;
    nextHlsPlayer = new HlsCtor({
      enableWorker: false,
      lowLatencyMode: false,
      backBufferLength: 30,
      liveSyncDurationCount: 3,
      loader: createVolnaHlsLoader()
    });

    nextHlsPlayer.on(HlsCtor.Events.MANIFEST_PARSED, () => {
      networkRetries = 0;
      audio.play().catch((err) => {
        console.error('Ошибка воспроизведения HLS:', err);
      });
    });

    nextHlsPlayer.on(HlsCtor.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;

      switch (data.type) {
        case HlsCtor.ErrorTypes.NETWORK_ERROR:
          if (networkRetries >= MAX_NETWORK_RETRIES) {
            fallbackToNative('network');
            break;
          }
          networkRetries += 1;
          nextHlsPlayer?.startLoad();
          break;
        case HlsCtor.ErrorTypes.MEDIA_ERROR:
          nextHlsPlayer?.recoverMediaError();
          break;
        default:
          fallbackToNative(data.type || 'fatal');
          break;
      }
    });

    nextHlsPlayer.loadSource(url);
    nextHlsPlayer.attachMedia(audio);
    attachStreamClock(nextHlsPlayer, audio);
    desktopRefs = { audio, hlsPlayer: nextHlsPlayer };
    return { hlsPlayer: nextHlsPlayer, usesHlsJs };
  }

  if (shouldUseHls && audio.canPlayType('application/vnd.apple.mpegurl')) {
    audio.src = url;
    audio.play().catch((err) => {
      console.error('Ошибка воспроизведения HLS (native):', err);
      fallbackToNative('native-hls');
    });
    desktopRefs = { audio, hlsPlayer: null };
    return { hlsPlayer: null, usesHlsJs: false };
  }

  if (shouldUseHls) {
    if (await fallbackToNative('no-hls-support')) {
      desktopRefs = { audio, hlsPlayer: null };
      return { hlsPlayer: null, usesHlsJs: false };
    }
  }

  await applyNativePlaybackUrl(audio, url);
  audio.play().catch((err) => {
    console.error('Ошибка воспроизведения:', err);
  });
  desktopRefs = { audio, hlsPlayer: null };
  return { hlsPlayer: null, usesHlsJs: false };
}

/**
 * Перезапустить native source с обновлёнными метаданными (смена трека).
 * @param {string} url
 * @param {{ title?: string, artist?: string, artworkUrl?: string }} meta
 * @param {boolean} [wasPlaying=true]
 */
export async function refreshNativeSourceMetadata(url, meta, wasPlaying = true) {
  if (!(await useNativeAndroid()) || !url) return;
  try {
    const api = await ensureNativeApi();
    await api.setSource({
      src: url,
      title: meta?.title || 'Прямой эфир',
      artist: meta?.artist || 'Интернет радио',
      artworkUrl: meta?.artworkUrl || undefined
    });
    if (wasPlaying) {
      await api.play();
    }
  } catch (err) {
    console.warn('refreshNativeSourceMetadata failed:', err);
  }
}

export async function stopNativePlayback() {
  if (!(await useNativeAndroid())) return;
  try {
    const api = await ensureNativeApi();
    await api.pause();
  } catch {
    // ignore
  }
}

export default {
  playStream,
  destroyHlsPlayer,
  pauseStreamPlayback,
  resumeStreamPlayback,
  initPlaybackBackend,
  updateNativeMetadata,
  refreshNativeSourceMetadata,
  stopNativePlayback
};
