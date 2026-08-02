import { isHlsUrl } from '../utils/helpers.js';
import { attachStreamClock, detachStreamClock } from './streamClock.js';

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
 * Остановить воспроизведение и сетевую загрузку (без уничтожения HLS-плеера).
 * @param {{ audio: HTMLAudioElement|null, hlsPlayer: import('hls.js').default|null }} params
 */
export function pauseStreamPlayback({ audio, hlsPlayer }) {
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
 * Возобновить воспроизведение после pauseStreamPlayback.
 * @param {{ audio: HTMLAudioElement|null, hlsPlayer: import('hls.js').default|null }} params
 * @returns {Promise<void>}
 */
export function resumeStreamPlayback({ audio, hlsPlayer }) {
  if (!audio) return Promise.resolve();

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
 * @param {object} params
 * @param {string} params.url
 * @param {'hls'|'native'} params.kind
 * @param {HTMLAudioElement} params.audio
 * @param {import('hls.js').default|null} params.hlsPlayer
 * @param {object|null} params.station
 * @param {Array<{ url: string, kind: 'hls'|'native' }>|null} [params.fallbackOptions]
 * @returns {Promise<{ hlsPlayer: import('hls.js').default|null, usesHlsJs: boolean }>}
 */
export async function playStream({
  url,
  kind,
  audio,
  hlsPlayer,
  station,
  fallbackOptions = null
}) {
  let nextHlsPlayer = destroyHlsPlayer(hlsPlayer);
  let usesHlsJs = false;

  const shouldUseHls = kind === 'hls' || isHlsUrl(url);

  if (shouldUseHls && typeof Hls !== 'undefined' && Hls.isSupported()) {
    usesHlsJs = true;
    nextHlsPlayer = new Hls({
      enableWorker: false,
      lowLatencyMode: false,
      backBufferLength: 30,
      liveSyncDurationCount: 3
    });

    nextHlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
      audio.play().catch((err) => {
        console.error('Ошибка воспроизведения HLS:', err);
      });
    });

    nextHlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return;

      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          nextHlsPlayer?.startLoad();
          break;
        case Hls.ErrorTypes.MEDIA_ERROR:
          nextHlsPlayer?.recoverMediaError();
          break;
        default: {
          nextHlsPlayer = destroyHlsPlayer(nextHlsPlayer);
          usesHlsJs = false;
          const nativeFallback = (fallbackOptions || []).find((item) => item.kind === 'native')
            || (station?.stream_url ? { url: station.stream_url, kind: 'native' } : null);
          if (nativeFallback?.url) {
            console.warn('HLS недоступен, переключаюсь на native:', station?.name || '');
            audio.src = nativeFallback.url;
            audio.play().catch(() => {});
          }
          break;
        }
      }
    });

    nextHlsPlayer.loadSource(url);
    nextHlsPlayer.attachMedia(audio);
    attachStreamClock(nextHlsPlayer, audio);
    return { hlsPlayer: nextHlsPlayer, usesHlsJs };
  }

  if (shouldUseHls && audio.canPlayType('application/vnd.apple.mpegurl')) {
    audio.src = url;
    audio.play().catch((err) => {
      console.error('Ошибка воспроизведения HLS (native):', err);
    });
    return { hlsPlayer: null, usesHlsJs: false };
  }

  audio.src = url;
  audio.play().catch((err) => {
    console.error('Ошибка воспроизведения:', err);
  });
  return { hlsPlayer: null, usesHlsJs: false };
}

export default {
  playStream,
  destroyHlsPlayer,
  pauseStreamPlayback,
  resumeStreamPlayback
};
