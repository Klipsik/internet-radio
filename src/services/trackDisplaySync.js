import { getStreamNowMs, isStreamClockActive } from './streamClock.js';

const SYNC_TOLERANCE_MS = 400;
const SYNC_POLL_MS = 200;
/** Если clock так и не появился - не держим обложку/трек бесконечно */
const CLOCK_GRACE_MS = 2500;
/** Макс. ожидание: буфер HLS + длинный трек */
const MAX_SYNC_WAIT_MS = 180000;

let syncPollTimer = null;
let syncTimeoutTimer = null;

export function cancelPendingTrackDisplay() {
  if (syncPollTimer) {
    clearInterval(syncPollTimer);
    syncPollTimer = null;
  }
  if (syncTimeoutTimer) {
    clearTimeout(syncTimeoutTimer);
    syncTimeoutTimer = null;
  }
}

/**
 * Отложить обновление UI до момента startAtMs в эфире HLS.
 * @param {{ startAtMs: number|null|undefined, apply: () => void|Promise<void>, immediatePreview?: () => void }} params
 */
export function scheduleTrackDisplaySync({ startAtMs, apply, immediatePreview }) {
  cancelPendingTrackDisplay();

  immediatePreview?.();

  if (!startAtMs || !isStreamClockActive()) {
    apply();
    return;
  }

  const startedAt = Date.now();
  let sawStreamNow = false;

  const attempt = () => {
    const streamNow = getStreamNowMs();

    if (streamNow == null) {
      // HLS clock не стартовал (403/битый плейлист) - не ждём 3 минуты
      if (!sawStreamNow && Date.now() - startedAt >= CLOCK_GRACE_MS) {
        cancelPendingTrackDisplay();
        apply();
        return;
      }
      if (Date.now() - startedAt >= MAX_SYNC_WAIT_MS) {
        cancelPendingTrackDisplay();
        apply();
      }
      return;
    }

    sawStreamNow = true;
    const delta = startAtMs - streamNow;

    if (delta <= SYNC_TOLERANCE_MS) {
      cancelPendingTrackDisplay();
      apply();
      return;
    }

    if (delta > MAX_SYNC_WAIT_MS || Date.now() - startedAt >= MAX_SYNC_WAIT_MS) {
      cancelPendingTrackDisplay();
      apply();
    }
  };

  attempt();
  syncPollTimer = setInterval(attempt, SYNC_POLL_MS);
  syncTimeoutTimer = setTimeout(() => {
    cancelPendingTrackDisplay();
    apply();
  }, MAX_SYNC_WAIT_MS);
}

export default {
  cancelPendingTrackDisplay,
  scheduleTrackDisplaySync
};
