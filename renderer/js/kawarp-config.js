import { state } from './state.js';

// Defaults mirror lib/store.js DEFAULT_SETTINGS and renderer/js/state.js. The
// renderer reads live values from state.settings; these are only fallbacks for
// a partial or not-yet-loaded settings object.
export const KAWARP_DEFAULTS = Object.freeze({
  kawarpReactive: true,
  kawarpAnimationSpeed: 1,
  kawarpBlurPasses: 8,
  kawarpWarpIntensity: 0.65,
  kawarpAudioReactivity: 0.6,
  kawarpSaturation: 1.5,
});

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function readKawarpConfig(settings = state.settings) {
  const source = settings || {};
  return {
    reactive: source.kawarpReactive !== false,
    speed: clampNumber(
      source.kawarpAnimationSpeed,
      0.2,
      2,
      KAWARP_DEFAULTS.kawarpAnimationSpeed
    ),
    blurPasses: Math.round(
      clampNumber(source.kawarpBlurPasses, 4, 14, KAWARP_DEFAULTS.kawarpBlurPasses)
    ),
    warpIntensity: clampNumber(
      source.kawarpWarpIntensity,
      0,
      1.2,
      KAWARP_DEFAULTS.kawarpWarpIntensity
    ),
    audioReactivity: clampNumber(
      source.kawarpAudioReactivity,
      0,
      1,
      KAWARP_DEFAULTS.kawarpAudioReactivity
    ),
    saturation: clampNumber(
      source.kawarpSaturation,
      1,
      2,
      KAWARP_DEFAULTS.kawarpSaturation
    ),
  };
}

// @kawarp/core constructor options. transitionDuration, dithering, scale and
// tint are fixed art-direction values; the six settings map onto the rest.
export function kawarpOptions(settings = state.settings) {
  const config = readKawarpConfig(settings);
  return {
    config,
    options: {
      warpIntensity: config.warpIntensity,
      blurPasses: config.blurPasses,
      animationSpeed: config.speed,
      transitionDuration: 1000,
      saturation: config.saturation,
      dithering: 0.01,
      scale: 1.1,
      tintColor: [0.06, 0.05, 0.07],
      tintIntensity: 0.12,
    },
  };
}

// Settings -> Animations is the only motion switch; kawarpReactive adds a
// second gate for the Full Player backdrop and its Settings preview. The OS
// reduced-motion preference is deliberately not consulted.
export function kawarpMotionEnabled(settings = state.settings) {
  const source = settings || {};
  if (source.animations === false || source.kawarpReactive === false) return false;
  return !document.body.classList.contains('no-animations');
}
