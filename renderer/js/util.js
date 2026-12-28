import { artPrimary, imageSrc } from './artwork.js';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export function isTrackId(value) {
  return VIDEO_ID.test(String(value || ''));
}

// Owner emails are display metadata, but they do not need to be readable in
// full. Keep the first five characters and the domain so the account is still
// recognisable, and obscure the rest. The active account sees its own address
// elsewhere; this helper is only used for playlists linked to another account.
export function maskEmail(value) {
  const email = String(value || '').trim();
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length <= 5) return `${local}@${domain}`;
  return `${local.slice(0, 5)}•••@${domain}`;
}

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function fmtTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

export function fmtCount(value) {
  const number = Number(value) || 0;
  const trim = (text) => text.replace(/\.0$/, '');
  if (number >= 1e9) return `${trim((number / 1e9).toFixed(1))}B`;
  if (number >= 1e6) return `${trim((number / 1e6).toFixed(1))}M`;
  if (number >= 1e3) return `${trim((number / 1e3).toFixed(1))}K`;
  return String(number);
}

export function parsePlayCount(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const match = /^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([KMB])?(?:\s*[A-Za-z]+)?$/i.exec(raw);
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ''));
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = (match[2] || '').toUpperCase();
  const scale = unit === 'B' ? 1e9 : unit === 'M' ? 1e6 : unit === 'K' ? 1e3 : 1;
  return value * scale;
}

export function formatPlayCount(text) {
  const count = parsePlayCount(text);
  return count === null ? '' : `${fmtCount(count)} plays`;
}

export function fmtBytes(bytes) {
  const number = Number(bytes) || 0;
  if (number >= 1024 ** 3) return `${(number / 1024 ** 3).toFixed(2)} GB`;
  if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(1)} MB`;
  if (number >= 1024) return `${(number / 1024).toFixed(0)} KB`;
  return `${number} B`;
}

async function request(method, url, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status})`);
    error.status = response.status;
    if (data?.code) error.code = data.code;
    if (data?.account) error.account = data.account;
    throw error;
  }
  return data;
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body) => request('POST', url, body),
  patch: (url, body) => request('PATCH', url, body),
  del: (url) => request('DELETE', url),
};

export function qs(selector, root = document) {
  return root.querySelector(selector);
}

export function qsa(selector, root = document) {
  return [...root.querySelectorAll(selector)];
}

export function debounce(fn, wait = 250) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

export const LYRIC_FONT_PRESETS = Object.freeze({
  small: { base: 15, full: 22 },
  medium: { base: 17, full: 26 },
  large: { base: 20, full: 30 },
});

export const LYRIC_SPACING_PRESETS = Object.freeze({
  compact: 1.2,
  normal: 1.35,
  relaxed: 1.55,
});

export const MOTION_SPEED_PRESETS = Object.freeze({
  slow: 1.5,
  normal: 1,
  fast: 0.65,
});

// Read the app's live motion multiplier from the root CSS variable. Durations
// above 1 play slower and below 1 faster; `body.no-animations` resolves to zero
// so JS-held nodes (menus, modals, toasts, fades) are removed on the next beat.
export function motionMs(baseMs, fallback = 1) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  if (typeof document === 'undefined' || !document.documentElement) return base;
  if (document.body?.classList.contains('no-animations')) return 0;
  let speed = Number(fallback);
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--motion-speed');
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed)) speed = parsed;
  } catch {
    // Fall back to the provided / default multiplier.
  }
  if (!Number.isFinite(speed)) speed = 1;
  speed = Math.min(2, Math.max(0.5, speed));
  return Math.round(base * speed);
}

// Resolve the effective lyric typography from a settings object. A non-null
// custom size overrides the preset and scales the Full Player up from it; the
// same applies to custom line spacing. Invalid values fall back to the presets.
export function lyricTypography(settings = {}) {
  const custom = Number(settings.lyricsFontSizeCustom);
  const customFont = Number.isFinite(custom) && custom >= 12 && custom <= 28;
  const preset = LYRIC_FONT_PRESETS[settings.lyricsFontSize] || LYRIC_FONT_PRESETS.medium;
  const base = customFont ? Math.round(custom) : preset.base;
  const full = customFont ? Math.round(custom * 1.5) : preset.full;
  const customSpacingRaw = Number(settings.lyricsLineSpacingCustom);
  const customSpacing =
    settings.lyricsLineSpacingCustom !== null &&
    settings.lyricsLineSpacingCustom !== undefined &&
    settings.lyricsLineSpacingCustom !== '' &&
    Number.isFinite(customSpacingRaw) &&
    customSpacingRaw >= 1 &&
    customSpacingRaw <= 2.2;
  const spacing = customSpacing
    ? Math.round(customSpacingRaw * 100) / 100
    : LYRIC_SPACING_PRESETS[settings.lyricsLineSpacing] || LYRIC_SPACING_PRESETS.normal;
  return { base, full, spacing, customFont, customSpacing };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function thumbFor(item, size = 'normal') {
  return artPrimary(item, size === 'big' ? 'card' : 'list');
}

export function placeholderGradient(seed = '') {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) % 360;
  return `linear-gradient(135deg, hsl(${hash} 38% 26%), hsl(${(hash + 60) % 360} 32% 14%))`;
}

export function trackLine(track) {
  if (!track) return '';
  const album = track.album?.name || track.album || '';
  return [track.artist, album].filter(Boolean).join(' • ');
}

export function setImage(img, url, seed = '') {
  if (!img) return;
  img.onerror = () => {
    img.onerror = null;
    img.src = '';
    img.style.background = placeholderGradient(seed);
    img.classList.add('img-fallback');
  };
  if (url) img.src = url;
  else {
    img.style.background = placeholderGradient(seed);
    img.classList.add('img-fallback');
  }
}

const colorCache = new Map();
const ACCENT_SAMPLE_SIZE = 64;
const ACCENT_HUE_BINS = 36;
const ACCENT_MIN_SATURATION = 0.2;
const ACCENT_MIN_LIGHTNESS = 0.08;
const ACCENT_MAX_LIGHTNESS = 0.95;
const ACCENT_MIN_CHROMA_RATIO = 0.06;
const ACCENT_MIN_BIN_SHARE = 0.02;
const NEUTRAL_ACCENT = { hex: '#f0f0f0', rgb: '240, 240, 240' };

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function rgbToHsl(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: lightness };
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue;
  if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return { h: hue * 60, s: saturation, l: lightness };
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r, g, b].map((value) => Math.round((value + m) * 255));
}

export async function accentFromImage(url) {
  if (!url) return null;
  if (colorCache.has(url)) return colorCache.get(url);
  const proxied = imageSrc(url);
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.referrerPolicy = 'no-referrer';
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = ACCENT_SAMPLE_SIZE;
        canvas.height = ACCENT_SAMPLE_SIZE;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, ACCENT_SAMPLE_SIZE, ACCENT_SAMPLE_SIZE);
        const { data } = context.getImageData(0, 0, ACCENT_SAMPLE_SIZE, ACCENT_SAMPLE_SIZE);
        const bins = Array.from({ length: ACCENT_HUE_BINS }, () => ({
          weight: 0,
          saturation: 0,
          lightness: 0,
          sin: 0,
          cos: 0,
        }));
        let opaque = 0;
        let chromatic = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          opaque += 1;
          const hsl = rgbToHsl(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
          if (hsl.l < ACCENT_MIN_LIGHTNESS || hsl.l > ACCENT_MAX_LIGHTNESS) continue;
          if (hsl.s < ACCENT_MIN_SATURATION) continue;
          const weight = hsl.s * (1 - Math.abs(hsl.l - 0.5) * 2);
          if (weight <= 0) continue;
          chromatic += 1;
          const bin = bins[Math.floor(hsl.h / 10) % ACCENT_HUE_BINS];
          const radians = (hsl.h * Math.PI) / 180;
          bin.weight += weight;
          bin.saturation += hsl.s * weight;
          bin.lightness += hsl.l * weight;
          bin.sin += Math.sin(radians) * weight;
          bin.cos += Math.cos(radians) * weight;
        }
        if (!opaque) {
          resolve(null);
          return;
        }

        let dominant = 0;
        for (let i = 1; i < bins.length; i += 1) {
          if (bins[i].weight > bins[dominant].weight) dominant = i;
        }
        const bin = bins[dominant];
        const chromaRatio = chromatic / opaque;
        if (chromaRatio < ACCENT_MIN_CHROMA_RATIO || bin.weight < opaque * ACCENT_MIN_BIN_SHARE) {
          const neutral = { ...NEUTRAL_ACCENT };
          colorCache.set(url, neutral);
          resolve(neutral);
          return;
        }

        // The winning hue owns the accent; neighbouring bins smooth a gradient
        // without pulling in a second, unrelated color region.
        let weight = 0;
        let saturation = 0;
        let lightness = 0;
        let sin = 0;
        let cos = 0;
        for (let offset = -1; offset <= 1; offset += 1) {
          const neighbour = bins[(dominant + offset + ACCENT_HUE_BINS) % ACCENT_HUE_BINS];
          weight += neighbour.weight;
          saturation += neighbour.saturation;
          lightness += neighbour.lightness;
          sin += neighbour.sin;
          cos += neighbour.cos;
        }
        if (!weight) {
          const neutral = { ...NEUTRAL_ACCENT };
          colorCache.set(url, neutral);
          resolve(neutral);
          return;
        }
        const hue = ((Math.atan2(sin, cos) * 180) / Math.PI + 360) % 360;
        const normalizedSaturation = clamp(saturation / weight, 0.55, 0.85);
        const normalizedLightness = clamp(lightness / weight, 0.58, 0.75);
        const [rr, gg, bb] = hslToRgb(hue, normalizedSaturation, normalizedLightness);
        const result = {
          hex: `#${[rr, gg, bb].map((value) => value.toString(16).padStart(2, '0')).join('')}`,
          rgb: `${rr}, ${gg}, ${bb}`,
        };
        colorCache.set(url, result);
        resolve(result);
      } catch {
        resolve(null);
      }
    };
    image.onerror = () => resolve(null);
    image.src = proxied;
  });
}

const DEFAULT_ACCENT = { r: 242, g: 196, b: 109 };
const ACCENT_TRANSITION_MS = 650;
let accentFrame = 0;
let accentDisplayed = null;
let accentInitialized = false;
let accentTargetKey = '';
let accentTransitionTarget = null;

function parseHexColor(hex) {
  const value = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  return {
    r: parseInt(value.slice(0, 2), 16),
    g: parseInt(value.slice(2, 4), 16),
    b: parseInt(value.slice(4, 6), 16),
  };
}

function parseRgbColor(rgb) {
  const parts = String(rgb || '').split(',').map((part) => Number(part.trim()));
  if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return null;
  return {
    r: Math.max(0, Math.min(255, Math.round(parts[0]))),
    g: Math.max(0, Math.min(255, Math.round(parts[1]))),
    b: Math.max(0, Math.min(255, Math.round(parts[2]))),
  };
}

function normalizeAccent(hex, rgb) {
  const fromHex = parseHexColor(hex);
  if (fromHex) return fromHex;
  const fromRgb = parseRgbColor(rgb);
  return fromRgb || null;
}

function colorKey(color) {
  return `${color.r},${color.g},${color.b}`;
}

function sameColor(a, b) {
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

function colorHex(color) {
  return `#${[color.r, color.g, color.b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function writeAccent(color) {
  const root = document.documentElement;
  const hex = colorHex(color);
  root.style.setProperty('--accent', hex);
  root.style.setProperty('--accent-rgb', `${color.r}, ${color.g}, ${color.b}`);
  const luminance = (0.299 * color.r + 0.587 * color.g + 0.114 * color.b) / 255;
  root.style.setProperty('--accent-ink', luminance > 0.62 ? '#2A1C08' : '#fff9f2');
  accentDisplayed = color;
  accentInitialized = true;
}

function readAccentColor() {
  const root = document.documentElement;
  const live =
    parseRgbColor(root.style.getPropertyValue('--accent-rgb')) ||
    parseHexColor(root.style.getPropertyValue('--accent')) ||
    accentDisplayed;
  if (live) return live;
  const computed = getComputedStyle(root);
  return (
    parseRgbColor(computed.getPropertyValue('--accent-rgb')) ||
    parseHexColor(computed.getPropertyValue('--accent')) ||
    DEFAULT_ACCENT
  );
}

function cancelAccentTransition() {
  if (accentFrame) cancelAnimationFrame(accentFrame);
  accentFrame = 0;
  accentTargetKey = '';
  accentTransitionTarget = null;
}

export function applyAccent(hex, rgb) {
  cancelAccentTransition();
  writeAccent(normalizeAccent(hex, rgb) || DEFAULT_ACCENT);
}

// Dynamic album colors change between tracks. Interpolating in RGB keeps every
// element that reads the accent variables in step, without per-component
// transitions or fixed colors. The first theme application, the app's
// no-animations mode and a hidden document stay instant; the OS motion
// preference does not override the in-app toggle.
export function animateAccentTo(hex, rgb) {
  const target = normalizeAccent(hex, rgb) || DEFAULT_ACCENT;
  const targetKey = colorKey(target);
  if (
    !accentInitialized ||
    document.body?.classList.contains('no-animations') ||
    document.hidden
  ) {
    applyAccent(colorHex(target), `${target.r}, ${target.g}, ${target.b}`);
    return;
  }
  if (accentFrame && accentTargetKey === targetKey) return;
  const from = readAccentColor();
  if (sameColor(from, target)) {
    cancelAccentTransition();
    writeAccent(target);
    return;
  }

  cancelAccentTransition();
  accentTargetKey = targetKey;
  accentTransitionTarget = target;
  const duration = motionMs(ACCENT_TRANSITION_MS);
  const started = performance.now();
  const step = (now) => {
    const progress = duration > 0 ? Math.min(1, Math.max(0, (now - started) / duration)) : 1;
    const eased = 1 - Math.pow(1 - progress, 3);
    if (progress >= 1) {
      accentFrame = 0;
      accentTargetKey = '';
      accentTransitionTarget = null;
      writeAccent(target);
      return;
    }
    writeAccent({
      r: Math.round(from.r + (target.r - from.r) * eased),
      g: Math.round(from.g + (target.g - from.g) * eased),
      b: Math.round(from.b + (target.b - from.b) * eased),
    });
    accentFrame = requestAnimationFrame(step);
  };
  accentFrame = requestAnimationFrame(step);
}

// A hidden or minimized window pauses requestAnimationFrame. Land on the
// target before the frame loop stalls so the stored theme is never left on an
// intermediate color.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !accentFrame) return;
    const target = accentTransitionTarget;
    cancelAccentTransition();
    if (target) writeAccent(target);
  });
}

export function hexToRgb(hex) {
  const value = String(hex || '').replace('#', '');
  if (value.length !== 6) return '242, 196, 109';
  return `${parseInt(value.slice(0, 2), 16)}, ${parseInt(value.slice(2, 4), 16)}, ${parseInt(value.slice(4, 6), 16)}`;
}

export async function copyText(text) {
  const value = String(text ?? '');
  if (window.desktop?.copyText) {
    await window.desktop.copyText(value);
    return;
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall through to the legacy selection-based copy.
    }
  }
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none;';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, value.length);
  const copied = document.execCommand('copy');
  area.remove();
  if (!copied) throw new Error('Clipboard unavailable');
}

export function mediaUrl(id) {
  return `/api/stream/${encodeURIComponent(id)}`;
}

export function skeletonRows(count = 6) {
  return Array.from({ length: count }, () => '<div class="skeleton-row"></div>').join('');
}

export function skeletonCards(count = 6) {
  return `<div class="skeleton-grid">${Array.from(
    { length: count },
    () => '<div class="skeleton-card"><div class="skeleton-art"></div><div class="skeleton-line"></div><div class="skeleton-line short"></div></div>'
  ).join('')}</div>`;
}
