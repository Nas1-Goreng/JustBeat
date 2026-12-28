import { state } from './state.js';
import { getAudioLevels } from './player.js';
import { artPrimary, imageSrc } from './artwork.js';
import { kawarpMotionEnabled, kawarpOptions, readKawarpConfig } from './kawarp-config.js';

// @kawarp/core is served from node_modules by server.js; there is no bundler.
const KAWARP_MODULE = '/vendor/kawarp/index.js';
const FALLBACK_GRADIENT = ['#1a1206', '#0b0a0d', '#2a1c08'];
const FRAME_INTERVAL_MS = 33;

let canvas = null;
let kawarp = null;
let initPromise = null;
let loadQueue = Promise.resolve();
let resizeObserver = null;
let failed = false;
let active = false;
let bound = false;
let frameId = null;
let lastFrameAt = 0;
let energy = 0;
let artworkUrl = '';
let loadedArtwork = null;
let starting = false;
let generation = 0;

// Settings -> Animations is the only motion switch. The OS reduced-motion
// preference is deliberately not consulted: the app exposes its own control and
// users expect that toggle to be the single source of truth.
function animationsEnabled() {
  return state.settings.animations !== false && !document.body.classList.contains('no-animations');
}

function motionEnabled() {
  return animationsEnabled() && kawarpMotionEnabled();
}

function applyLiveOptions() {
  if (!kawarp) return;
  const config = readKawarpConfig();
  kawarp.warpIntensity = config.warpIntensity;
  kawarp.blurPasses = config.blurPasses;
  kawarp.animationSpeed = config.speed;
  kawarp.saturation = config.saturation;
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
      kawarp = new Ctor(canvas, kawarpOptions().options);
      resizeCanvas();
      return kawarp;
    } catch (error) {
      failed = true;
      canvas?.classList.add('kawarp-failed');
      console.warn('[kawarp] animated background unavailable:', error?.message || error);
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
        instance.loadGradient(FALLBACK_GRADIENT);
        loadedArtwork = url;
        return;
      }
      try {
        await instance.loadImage(url);
        loadedArtwork = url;
      } catch (error) {
        if (url !== artworkUrl) return;
        instance.loadGradient(FALLBACK_GRADIENT);
        loadedArtwork = url;
        console.warn('[kawarp] artwork fallback:', error?.message || error);
      }
    })
    .catch(() => {});
  return loadQueue;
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
    if (!active || !motionEnabled() || document.hidden || !kawarp) return;
    if (now - lastFrameAt >= FRAME_INTERVAL_MS) {
      lastFrameAt = now;
      const config = readKawarpConfig();
      const levels = getAudioLevels();
      const target = Math.min(1, levels.low * 0.8 + levels.rms * 0.4);
      // Jump up quickly with the beat and ease back down slowly. The settings
      // scale the modulation range: audio reactivity controls both boosts and
      // the speed setting is the base Kawarp animation speed.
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

async function startKawarp() {
  if (!active || !motionEnabled() || document.hidden) return;
  const instance = await ensureInstance();
  if (!instance || kawarp !== instance) return;
  if (!active || !motionEnabled() || document.hidden) return;
  resizeCanvas();
  if (starting) return;
  starting = true;
  try {
    await queueArtwork(artworkUrl);
  } finally {
    starting = false;
  }
  if (!active || !motionEnabled() || document.hidden || kawarp !== instance) return;
  applyLiveOptions();
  canvas?.classList.remove('is-static');
  instance.start();
  canvas?.classList.add('is-ready');
  startTick();
}

function handleVisibility() {
  if (document.hidden) {
    stopAnimation();
    return;
  }
  if (active && motionEnabled()) startKawarp();
}

export function attach(element) {
  if (canvas === element) {
    resizeCanvas();
    return;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
  // A rebuilt overlay brings a fresh canvas. The old Kawarp instance is bound
  // to the detached element, so release it before adopting the new one.
  generation += 1;
  if (kawarp) {
    stopAnimation();
    kawarp.dispose();
    kawarp = null;
    loadedArtwork = null;
    loadQueue = Promise.resolve();
    initPromise = null;
    failed = false;
  }
  canvas = element || null;
  if (!canvas) return;
  resizeCanvas();
  if (!bound) {
    bound = true;
    window.addEventListener('resize', resizeCanvas);
    window.addEventListener('pagehide', dispose);
    document.addEventListener('visibilitychange', handleVisibility);
  }
  if ('ResizeObserver' in window) {
    resizeObserver = new ResizeObserver(resizeCanvas);
    resizeObserver.observe(canvas);
  }
}

export function setTrack(track) {
  const primary = track ? artPrimary(track, 'player') : '';
  const next = primary ? imageSrc(primary) : '';
  if (next === artworkUrl) return;
  artworkUrl = next;
  if (kawarp) queueArtwork(next);
}

export function setActive(next) {
  active = Boolean(next);
  if (!active) {
    stopAnimation();
    return;
  }
  if (!motionEnabled()) {
    stopAnimation();
    canvas?.classList.remove('is-ready');
    canvas?.classList.add('is-static');
    return;
  }
  canvas?.classList.remove('is-static');
  startKawarp();
}

export function syncSettings() {
  if (!active) return;
  applyLiveOptions();
  if (!motionEnabled()) {
    stopAnimation();
    canvas?.classList.remove('is-ready');
    canvas?.classList.add('is-static');
    return;
  }
  canvas?.classList.remove('is-static');
  if (kawarp) {
    applyLiveOptions();
    if (frameId === null) startTick();
  }
  startKawarp();
}

export function dispose() {
  stopAnimation();
  active = false;
  starting = false;
  generation += 1;
  resizeObserver?.disconnect();
  resizeObserver = null;
  kawarp?.dispose();
  kawarp = null;
  loadedArtwork = null;
  artworkUrl = '';
  loadQueue = Promise.resolve();
  initPromise = null;
  canvas?.classList.remove('is-ready', 'is-static', 'kawarp-failed');
  canvas = null;
  failed = false;
  if (bound) {
    bound = false;
    window.removeEventListener('resize', resizeCanvas);
    window.removeEventListener('pagehide', dispose);
    document.removeEventListener('visibilitychange', handleVisibility);
  }
}
