import { state } from './state.js';
import { getAudioLevels } from './player.js';
import { artPrimary, imageSrc } from './artwork.js';
import { kawarpMotionEnabled, kawarpOptions, readKawarpConfig } from './kawarp-config.js';

// The Settings live preview owns its own small Kawarp surface so it can start
// and dispose with the Settings route. The Full Player instance in full-bg.js
// is never shared with it.
const KAWARP_MODULE = '/vendor/kawarp/index.js';
const ACCENT_FALLBACK_RGB = [242, 196, 109];
const FRAME_INTERVAL_MS = 40;

const RETRY_COOLDOWN_MS = 1000;

let canvas = null;
let kawarp = null;
let initPromise = null;
let loadQueue = Promise.resolve();
let resizeObserver = null;
let failed = false;
let failedConfigKey = '';
let retryAfter = 0;
let motionWasEnabled = false;
let active = false;
let bound = false;
let starting = false;
let frameId = null;
let lastFrameAt = 0;
let energy = 0;
let artworkUrl = '';
let artworkUsable = false;
let loadedArtwork = null;
let generation = 0;
let lastGradientKey = '';
let accentObserver = null;
let artFrame = null;

function configSignature() {
  const config = readKawarpConfig();
  return [
    config.reactive,
    config.speed,
    config.blurPasses,
    config.warpIntensity,
    config.audioReactivity,
    config.saturation,
  ].join('|');
}

function markFailed() {
  failed = true;
  failedConfigKey = configSignature();
  retryAfter = Date.now() + RETRY_COOLDOWN_MS;
  frame()?.classList.add('kawarp-failed');
  canvas?.classList.add('kawarp-failed');
}

function clearFailure() {
  failed = false;
  failedConfigKey = '';
  retryAfter = 0;
  frame()?.classList.remove('kawarp-failed');
  canvas?.classList.remove('kawarp-failed');
}

function frame() {
  return canvas?.closest('.kawarp-preview') || null;
}

function accentGradient() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb');
  const parts = String(raw || '')
    .split(',')
    .map((value) => Number(value.trim()));
  const valid = parts.length === 3 && parts.every((value) => Number.isFinite(value));
  const channels = valid
    ? parts.map((value) => Math.max(0, Math.min(255, Math.round(value))))
    : ACCENT_FALLBACK_RGB;
  return {
    key: channels.join(','),
    colors: [`rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, 0.5)`, 'rgba(0, 0, 0, 1)'],
  };
}

function applyAccentGradient(force = false) {
  if (!kawarp) return;
  const accent = accentGradient();
  if (!force && accent.key === lastGradientKey) return;
  lastGradientKey = accent.key;
  kawarp.loadGradient(accent.colors);
}

function applyFrameArtwork(url) {
  const surface = frame();
  const cover = surface?.querySelector('.kawarp-preview-art') || null;
  if (surface) {
    surface.classList.toggle('has-art', Boolean(url));
    if (url) {
      surface.style.setProperty('--kawarp-preview-art', `url("${url.replace(/["\\]/g, '\\$&')}")`);
    } else {
      surface.style.removeProperty('--kawarp-preview-art');
    }
  }
  if (cover) {
    if (url) {
      if (cover.getAttribute('src') !== url) cover.setAttribute('src', url);
    } else if (cover.hasAttribute('src')) {
      cover.removeAttribute('src');
    }
  }
}

function markArtworkUnusable() {
  artworkUsable = false;
  applyFrameArtwork('');
}

function handleArtError(event) {
  const target = event.target;
  if (!target || typeof target.closest !== 'function') return;
  const cover = target.closest('.kawarp-preview-art');
  if (!cover || !artworkUsable || !artworkUrl) return;
  if ((cover.getAttribute('src') || '') !== artworkUrl) return;
  const surface = frame();
  if (!surface || !surface.classList.contains('has-art')) return;
  markArtworkUnusable();
  applyAccentGradient(true);
}

function handleAccentStyleMutation() {
  if (!active || !kawarp || artworkUsable) return;
  applyAccentGradient();
}

function bindArtFrameListener(nextFrame) {
  if (artFrame === nextFrame) return;
  if (artFrame) artFrame.removeEventListener('error', handleArtError, true);
  artFrame = nextFrame;
  if (artFrame) artFrame.addEventListener('error', handleArtError, true);
}

function previewAllowed() {
  return (
    active &&
    state.route.name === 'settings' &&
    kawarpMotionEnabled() &&
    !document.hidden
  );
}

function setStatic(isStatic) {
  frame()?.classList.toggle('is-static', Boolean(isStatic));
  canvas?.classList.toggle('is-static', Boolean(isStatic));
  if (isStatic) {
    canvas?.classList.remove('is-ready');
  }
}

function resizeCanvas() {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const width = Math.max(1, Math.round(rect.width * dpr));
  const height = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width === width && canvas.height === height) return;
  canvas.width = width;
  canvas.height = height;
  kawarp?.resize();
}

function ensureInstance() {
  if (kawarp) return Promise.resolve(kawarp);
  if (failed || !canvas) return Promise.resolve(null);
  if (initPromise) return initPromise;
  const token = generation;
  initPromise = (async () => {
    try {
      const module = await import(KAWARP_MODULE);
      const Ctor = module.Kawarp || module.default;
      if (!Ctor) throw new Error('Kawarp export missing');
      if (!canvas || failed || token !== generation) return null;
      if (kawarp) return kawarp;
      const instance = new Ctor(canvas, kawarpOptions().options);
      const accent = accentGradient();
      instance.loadGradient(accent.colors);
      kawarp = instance;
      lastGradientKey = accent.key;
      resizeCanvas();
      return kawarp;
    } catch (error) {
      // A failure from a disposed/replaced preview must not poison the new one.
      if (token !== generation) return null;
      markFailed();
      console.warn('[kawarp] Settings preview unavailable:', error?.message || error);
      return null;
    } finally {
      initPromise = null;
    }
  })();
  return initPromise;
}

function queueArtwork(url) {
  if (!kawarp || url === loadedArtwork) return loadQueue;
  const instance = kawarp;
  loadQueue = loadQueue
    .then(async () => {
      if (!kawarp || kawarp !== instance || url !== artworkUrl || failed) return;
      if (url === loadedArtwork) return;
      if (!url) {
        applyAccentGradient(true);
        loadedArtwork = url;
        return;
      }
      try {
        await instance.loadImage(url);
        loadedArtwork = url;
      } catch (error) {
        if (url !== artworkUrl) return;
        loadedArtwork = url;
        markArtworkUnusable();
        applyAccentGradient(true);
        console.warn('[kawarp] preview artwork fallback:', error?.message || error);
      }
    })
    .catch(() => {});
  return loadQueue;
}

function applyLiveOptions() {
  if (!kawarp) return;
  const config = readKawarpConfig();
  kawarp.warpIntensity = config.warpIntensity;
  kawarp.blurPasses = config.blurPasses;
  kawarp.animationSpeed = config.speed;
  kawarp.saturation = config.saturation;
}

function stopAnimation() {
  if (frameId !== null) cancelAnimationFrame(frameId);
  frameId = null;
  energy = 0;
  kawarp?.stop();
}

function startTick() {
  if (frameId !== null) return;
  lastFrameAt = 0;
  const tick = (now) => {
    frameId = null;
    if (!previewAllowed() || !kawarp) return;
    if (now - lastFrameAt >= FRAME_INTERVAL_MS) {
      lastFrameAt = now;
      const config = readKawarpConfig();
      const levels = getAudioLevels();
      const target = Math.min(1, levels.low * 0.8 + levels.rms * 0.4);
      energy += (target - energy) * (target > energy ? 0.35 : 0.06);
      const warpBoost = 0.35 * config.audioReactivity;
      const speedBoost = 1.5 * config.audioReactivity * Math.max(0.5, config.speed);
      kawarp.warpIntensity = Math.min(1.2, config.warpIntensity + energy * warpBoost);
      kawarp.animationSpeed = Math.min(16, config.speed + energy * speedBoost);
    }
    frameId = requestAnimationFrame(tick);
  };
  frameId = requestAnimationFrame(tick);
}

async function startPreview() {
  if (!previewAllowed()) return;
  const instance = await ensureInstance();
  if (!instance || kawarp !== instance) return;
  if (!previewAllowed()) return;
  resizeCanvas();
  if (starting) return;
  starting = true;
  try {
    await queueArtwork(artworkUrl);
  } finally {
    starting = false;
  }
  if (!previewAllowed() || kawarp !== instance) return;
  applyLiveOptions();
  instance.start();
  canvas?.classList.remove('is-static');
  canvas?.classList.add('is-ready');
  startTick();
}

function handleVisibility() {
  if (document.hidden) {
    stopAnimation();
    return;
  }
  if (active) syncPreview();
}

function resetInstance() {
  stopAnimation();
  starting = false;
  generation += 1;
  loadQueue = Promise.resolve();
  initPromise = null;
  loadedArtwork = null;
  artworkUsable = false;
  lastGradientKey = '';
  failed = false;
  failedConfigKey = '';
  retryAfter = 0;
  motionWasEnabled = false;
  frame()?.classList.remove('kawarp-failed');
  canvas?.classList.remove('kawarp-failed');
  kawarp?.dispose();
  kawarp = null;
}

export function attach(element) {
  if (!element) {
    dispose();
    return;
  }
  if (canvas === element) {
    resizeCanvas();
    syncPreview();
    return;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
  resetInstance();
  // A rebuilt Settings view starts with a fresh canvas; force the current
  // track artwork to load into the new instance on the next setTrack().
  artworkUrl = '';
  canvas = element;
  const surface = frame();
  surface?.classList.remove('kawarp-failed', 'is-static', 'has-art');
  surface?.style.removeProperty('--kawarp-preview-art');
  surface?.querySelector('.kawarp-preview-art')?.removeAttribute('src');
  bindArtFrameListener(surface);
  canvas.classList.remove('is-ready', 'kawarp-failed');
  resizeCanvas();
  if (!bound) {
    bound = true;
    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('pagehide', dispose);
    document.addEventListener('visibilitychange', handleVisibility);
    if ('MutationObserver' in window) {
      accentObserver = new MutationObserver(handleAccentStyleMutation);
      accentObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    }
  }
  if ('ResizeObserver' in window) {
    resizeObserver = new ResizeObserver(resizeCanvas);
    resizeObserver.observe(canvas);
  }
  syncPreview();
}

export function setTrack(track) {
  const primary = track ? artPrimary(track, 'player') : '';
  const next = primary ? imageSrc(primary) : '';
  // The static fallback (reactivity off / animations off / WebGL unavailable)
  // shows the same blurred cover, so the frame never drops to a bare gradient
  // when artwork exists.
  if (next === artworkUrl) {
    applyFrameArtwork(artworkUsable && next ? next : '');
    return;
  }
  artworkUsable = Boolean(next);
  artworkUrl = next;
  applyFrameArtwork(artworkUsable ? next : '');
  if (kawarp) queueArtwork(next);
}

export function syncPreview() {
  if (!canvas) return;
  if (!previewAllowed()) {
    stopAnimation();
    setStatic(true);
    // Remember that motion was off so turning it back on gets one immediate
    // retry even if the previous init failed a moment ago.
    motionWasEnabled = false;
    return;
  }
  const reenabled = !motionWasEnabled;
  motionWasEnabled = true;
  if (failed) {
    // Recover from a WebGL/import failure without rebuilding Settings: a
    // Reactive off->on cycle, a relevant option change, or a cooldown retry
    // clears the latch and tries again. Failure stays non-fatal.
    const changed = configSignature() !== failedConfigKey;
    if (reenabled || changed || Date.now() >= retryAfter) clearFailure();
    else {
      setStatic(true);
      return;
    }
  }
  applyLiveOptions();
  setStatic(false);
  if (kawarp) {
    applyLiveOptions();
    if (frameId === null) startTick();
  }
  startPreview();
}

export function setActive(next) {
  active = Boolean(next);
  if (!active) {
    stopAnimation();
    return;
  }
  syncPreview();
}

export function dispose() {
  resetInstance();
  accentObserver?.disconnect();
  accentObserver = null;
  bindArtFrameListener(null);
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (bound) {
    bound = false;
    window.removeEventListener('resize', resizeCanvas);
    window.removeEventListener('pagehide', dispose);
    document.removeEventListener('visibilitychange', handleVisibility);
  }
  frame()?.classList.remove('kawarp-failed', 'is-static');
  canvas?.classList.remove('is-ready', 'is-static', 'kawarp-failed');
  canvas = null;
  artworkUrl = '';
  artworkUsable = false;
  active = false;
}
