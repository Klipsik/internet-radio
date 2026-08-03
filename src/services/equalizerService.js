/**
 * Desktop EQ через Web Audio API.
 * Источник: HTMLAudioElement (+ hls.js).
 */

import { invoke } from '@tauri-apps/api/core';

export const EQ_FREQUENCIES = [60, 230, 910, 3600, 14000];
export const EQ_LABELS = ['60', '230', '910', '3.6k', '14k'];

export const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0],
  bass: [6, 4, 0, 0, 0],
  treble: [0, 0, 0, 4, 6],
  pop: [-1, 2, 4, 2, -1],
  rock: [4, 2, -1, 2, 4]
};

/** @type {AudioContext|null} */
let audioContext = null;
/** @type {MediaElementAudioSourceNode|null} */
let sourceNode = null;
/** @type {BiquadFilterNode[]} */
let filters = [];
/** @type {GainNode|null} */
let outputGain = null;
/** @type {HTMLAudioElement|null} */
let attachedAudio = null;
let enabled = false;
let available = true;
/** @type {number[]} */
let bands = [0, 0, 0, 0, 0];
/** @type {string} */
let preset = 'flat';

function ensureContext() {
  if (!audioContext) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      available = false;
      return null;
    }
    audioContext = new Ctx();
  }
  return audioContext;
}

function buildFilters(ctx) {
  return EQ_FREQUENCIES.map((freq, index) => {
    const filter = ctx.createBiquadFilter();
    if (index === 0) {
      filter.type = 'lowshelf';
    } else if (index === EQ_FREQUENCIES.length - 1) {
      filter.type = 'highshelf';
    } else {
      filter.type = 'peaking';
      filter.Q.value = 1.0;
    }
    filter.frequency.value = freq;
    filter.gain.value = bands[index] || 0;
    return filter;
  });
}

function connectChain(src, filterNodes, gain) {
  let prev = src;
  for (const filter of filterNodes) {
    prev.connect(filter);
    prev = filter;
  }
  prev.connect(gain);
  gain.connect(audioContext.destination);
}

/**
 * @param {HTMLAudioElement} audio
 */
export function attachEqualizer(audio) {
  if (!audio || !available) return false;
  const ctx = ensureContext();
  if (!ctx) return false;

  detachEqualizer();

  try {
    // MediaElementSource можно создать только один раз на элемент
    sourceNode = ctx.createMediaElementSource(audio);
    filters = buildFilters(ctx);
    outputGain = ctx.createGain();
    outputGain.gain.value = 1;
    connectChain(sourceNode, filters, outputGain);
    attachedAudio = audio;
    audio.volume = 1;
    applyEnabledState();
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return true;
  } catch (err) {
    console.warn('EQ недоступен для этого потока:', err);
    available = false;
    sourceNode = null;
    filters = [];
    outputGain = null;
    attachedAudio = null;
    return false;
  }
}

export function detachEqualizer() {
  try {
    sourceNode?.disconnect();
  } catch {
    // ignore
  }
  for (const filter of filters) {
    try { filter.disconnect(); } catch { /* ignore */ }
  }
  try {
    outputGain?.disconnect();
  } catch {
    // ignore
  }
  sourceNode = null;
  filters = [];
  outputGain = null;
  attachedAudio = null;
}

function applyEnabledState() {
  if (!filters.length) return;
  filters.forEach((filter, i) => {
    filter.gain.value = enabled ? (bands[i] || 0) : 0;
  });
}

/**
 * @param {boolean} value
 */
export function setEqEnabled(value) {
  enabled = !!value;
  applyEnabledState();
  persist();
  syncUi();
}

export function isEqEnabled() {
  return enabled;
}

export function isEqAvailable() {
  return available;
}

/**
 * @param {number[]} nextBands gains in dB
 * @param {string} [presetName]
 */
export function setEqBands(nextBands, presetName = 'custom') {
  bands = EQ_FREQUENCIES.map((_, i) => {
    const v = Number(nextBands[i] ?? 0);
    return Math.max(-12, Math.min(12, v));
  });
  preset = presetName;
  applyEnabledState();
  persist();
  syncUi();
}

/**
 * @param {keyof typeof EQ_PRESETS | string} name
 */
export function applyEqPreset(name) {
  const values = EQ_PRESETS[name] || EQ_PRESETS.flat;
  setEqBands(values, name);
}

/**
 * @param {number} volume 0..1
 */
export function setEqOutputVolume(volume) {
  const v = Math.max(0, Math.min(1, volume));
  if (outputGain && available && attachedAudio) {
    outputGain.gain.value = v;
    attachedAudio.volume = 1;
  } else if (attachedAudio) {
    attachedAudio.volume = v;
  }
}

export function getEqState() {
  return {
    enabled,
    available,
    bands: [...bands],
    preset,
    frequencies: [...EQ_FREQUENCIES],
    labels: [...EQ_LABELS]
  };
}

/**
 * @param {object} settings
 */
export function loadEqFromSettings(settings) {
  enabled = !!settings?.eq_enabled;
  preset = settings?.eq_preset || 'flat';
  if (Array.isArray(settings?.eq_bands) && settings.eq_bands.length === 5) {
    bands = settings.eq_bands.map((v) => Number(v) || 0);
  } else if (EQ_PRESETS[preset]) {
    bands = [...EQ_PRESETS[preset]];
  }
  applyEnabledState();
  syncUi();
}

async function persist() {
  try {
    await invoke('set_eq_settings', {
      enabled,
      preset,
      bands
    });
  } catch (err) {
    console.warn('Не удалось сохранить EQ:', err);
  }
}

export function syncUi() {
  const panel = document.getElementById('eqPanel');
  const toggle = document.getElementById('eqEnabledToggle');
  const btn = document.getElementById('eqToggleBtn');
  if (btn) {
    btn.classList.toggle('active', enabled);
    btn.disabled = !available;
    btn.title = available ? 'Эквалайзер' : 'Эквалайзер недоступен';
  }
  if (toggle) toggle.checked = enabled;

  EQ_FREQUENCIES.forEach((_, i) => {
    const slider = document.getElementById(`eqBand${i}`);
    const label = document.getElementById(`eqBandValue${i}`);
    if (slider) slider.value = String(bands[i] || 0);
    if (label) label.textContent = `${bands[i] > 0 ? '+' : ''}${bands[i]} dB`;
  });

  document.querySelectorAll('[data-eq-preset]').forEach((el) => {
    el.classList.toggle('active', el.getAttribute('data-eq-preset') === preset);
  });

  if (panel) {
    panel.classList.toggle('eq-disabled', !enabled || !available);
  }
}

export function initEqPanelHandlers() {
  const btn = document.getElementById('eqToggleBtn');
  const panel = document.getElementById('eqPanel');
  const enabledToggle = document.getElementById('eqEnabledToggle');

  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!available) return;
    panel?.classList.toggle('visible');
  });

  enabledToggle?.addEventListener('change', (e) => {
    setEqEnabled(e.target.checked);
  });

  EQ_FREQUENCIES.forEach((_, i) => {
    const slider = document.getElementById(`eqBand${i}`);
    slider?.addEventListener('input', (e) => {
      const next = [...bands];
      next[i] = Number(e.target.value);
      setEqBands(next, 'custom');
    });
  });

  document.querySelectorAll('[data-eq-preset]').forEach((el) => {
    el.addEventListener('click', () => {
      const name = el.getAttribute('data-eq-preset');
      if (name) applyEqPreset(name);
    });
  });

  document.getElementById('eqResetBtn')?.addEventListener('click', () => {
    applyEqPreset('flat');
  });

  document.addEventListener('click', (e) => {
    if (!panel?.classList.contains('visible')) return;
    if (panel.contains(e.target) || btn?.contains(e.target)) return;
    panel.classList.remove('visible');
  });

  syncUi();
}
