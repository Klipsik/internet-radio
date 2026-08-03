/**
 * UI-состояние воспроизведения: buffering / playing / reconnecting / error.
 * Spinner снимается на playing и timeupdate, equaliser только в playing.
 */

/** @typedef {'idle'|'buffering'|'playing'|'reconnecting'|'error'} PlaybackStatus */

/** @type {PlaybackStatus} */
let status = 'idle';
/** @type {number} */
let generation = 0;
/** @type {HTMLAudioElement|null} */
let boundAudio = null;
/** @type {Array<[string, EventListener]>} */
let boundHandlers = [];

/**
 * @returns {number}
 */
export function bumpPlaybackGeneration() {
  generation += 1;
  return generation;
}

/**
 * @returns {number}
 */
export function getPlaybackGeneration() {
  return generation;
}

/**
 * @returns {PlaybackStatus}
 */
export function getPlaybackStatus() {
  return status;
}

function syncUi() {
  if (typeof document === 'undefined') return;
  const bufferingEl = document.getElementById('playbackBuffering');
  const equaliser = document.getElementById('equaliser');
  const showBuffering = status === 'buffering' || status === 'reconnecting';
  const showEqualiser = status === 'playing';

  if (bufferingEl) {
    bufferingEl.classList.toggle('visible', showBuffering);
    bufferingEl.setAttribute('aria-hidden', showBuffering ? 'false' : 'true');
  }

  if (equaliser) {
    // Взаимоисключение со spinner; play/pause из main тоже дергает equaliser
    if (showBuffering) {
      equaliser.style.display = 'none';
    } else if (showEqualiser) {
      equaliser.style.display = 'flex';
    }
  }
}

/**
 * @param {PlaybackStatus} next
 * @param {number} [forGeneration]
 */
export function setPlaybackStatus(next, forGeneration) {
  if (forGeneration != null && forGeneration !== generation) return;
  if (status === next) {
    syncUi();
    return;
  }
  status = next;
  syncUi();
}

function unbindMedia() {
  if (!boundAudio) return;
  for (const [type, handler] of boundHandlers) {
    boundAudio.removeEventListener(type, handler);
  }
  boundHandlers = [];
  boundAudio = null;
}

/**
 * @param {HTMLAudioElement} audio
 * @param {{ generation: number, onFatalError?: (ev: Event) => void, userPaused?: () => boolean }} opts
 */
export function bindPlaybackMedia(audio, opts) {
  unbindMedia();
  if (!audio) return;

  const gen = opts.generation;
  boundAudio = audio;

  const isCurrent = () => gen === generation && boundAudio === audio;
  const userPaused = () => Boolean(opts.userPaused?.());

  /** @type {Array<[string, EventListener]>} */
  const handlers = [
    ['loadstart', () => {
      if (!isCurrent() || userPaused()) return;
      if (status === 'playing' || status === 'reconnecting') return;
      setPlaybackStatus('buffering', gen);
    }],
    ['waiting', () => {
      if (!isCurrent() || userPaused()) return;
      setPlaybackStatus('buffering', gen);
    }],
    ['stalled', () => {
      if (!isCurrent() || userPaused()) return;
      setPlaybackStatus('buffering', gen);
    }],
    ['playing', () => {
      if (!isCurrent()) return;
      setPlaybackStatus('playing', gen);
    }],
    ['timeupdate', () => {
      if (!isCurrent() || userPaused()) return;
      if (audio.paused) return;
      if (audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (status === 'buffering' || status === 'reconnecting') {
          setPlaybackStatus('playing', gen);
        }
      }
    }],
    ['pause', () => {
      if (!isCurrent()) return;
      // Пользовательская пауза / смена станции - не крутим buffering
      if (status === 'buffering') {
        setPlaybackStatus('idle', gen);
      } else if (status === 'playing') {
        setPlaybackStatus('idle', gen);
      }
    }],
    ['error', (ev) => {
      if (!isCurrent()) return;
      opts.onFatalError?.(ev);
    }]
  ];

  for (const [type, handler] of handlers) {
    audio.addEventListener(type, handler);
    boundHandlers.push([type, handler]);
  }
}

export function clearPlaybackMediaBinding() {
  unbindMedia();
  setPlaybackStatus('idle');
}

export default {
  bumpPlaybackGeneration,
  getPlaybackGeneration,
  getPlaybackStatus,
  setPlaybackStatus,
  bindPlaybackMedia,
  clearPlaybackMediaBinding
};
