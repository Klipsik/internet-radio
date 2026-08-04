/**
 * Часы эфира HLS по EXT-X-PROGRAM-DATE-TIME (hls.js playingDate / FRAG_CHANGED).
 */

import Hls from 'hls.js';

/** @type {import('hls.js').default|null} */
let hlsRef = null;
/** @type {HTMLAudioElement|null} */
let audioRef = null;
/** @type {number|null} */
let lastFragProgramDateTime = null;
/** @type {number|null} */
let lastFragStart = null;
/** @type {((event: string, data: object) => void)|null} */
let fragChangedHandler = null;

/**
 * @param {import('hls.js').default} hls
 * @param {HTMLAudioElement} audio
 */
export function attachStreamClock(hls, audio) {
  detachStreamClock();
  hlsRef = hls;
  audioRef = audio;
  lastFragProgramDateTime = null;
  lastFragStart = null;

  if (typeof Hls === 'undefined' || !hls) return;

  fragChangedHandler = (_event, data) => {
    const frag = data?.frag;
    if (frag?.programDateTime == null) return;
    lastFragProgramDateTime = frag.programDateTime;
    lastFragStart = typeof frag.start === 'number' ? frag.start : null;
  };
  hls.on(Hls.Events.FRAG_CHANGED, fragChangedHandler);
}

export function detachStreamClock() {
  if (hlsRef && fragChangedHandler && typeof Hls !== 'undefined') {
    try {
      hlsRef.off(Hls.Events.FRAG_CHANGED, fragChangedHandler);
    } catch {
      // ignore
    }
  }
  hlsRef = null;
  audioRef = null;
  lastFragProgramDateTime = null;
  lastFragStart = null;
  fragChangedHandler = null;
}

export function isStreamClockActive() {
  return hlsRef != null && audioRef != null;
}

/**
 * Текущее время в эфире (Unix ms) по PROGRAM-DATE-TIME.
 * @returns {number|null}
 */
export function getStreamNowMs() {
  if (hlsRef?.playingDate instanceof Date) {
    const t = hlsRef.playingDate.getTime();
    if (Number.isFinite(t)) return t;
  }

  if (
    lastFragProgramDateTime != null
    && lastFragStart != null
    && audioRef
  ) {
    const offsetSec = audioRef.currentTime - lastFragStart;
    if (offsetSec >= -0.25) {
      return lastFragProgramDateTime + offsetSec * 1000;
    }
  }

  return null;
}

/**
 * Смещение эфира относительно системных часов (положительное = звук отстаёт от «сейчас»).
 * @returns {number|null}
 */
export function getStreamLagMs() {
  const streamNow = getStreamNowMs();
  if (streamNow == null) return null;
  return Date.now() - streamNow;
}

export default {
  attachStreamClock,
  detachStreamClock,
  isStreamClockActive,
  getStreamNowMs,
  getStreamLagMs
};
