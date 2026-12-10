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
  if (number >= 1e9) return `${(number / 1e9).toFixed(1)}B`;
  if (number >= 1e6) return `${(number / 1e6).toFixed(1)}M`;
  if (number >= 1e3) return `${(number / 1e3).toFixed(1)}K`;
  return String(number);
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
        canvas.width = 36;
        canvas.height = 36;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0, 36, 36);
        const { data } = context.getImageData(0, 0, 36, 36);
        let best = null;
        let bestScore = -1;
        const buckets = new Map();
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const max = Math.max(r, g, b);
          const min = Math.min(r, g, b);
          const lightness = (max + min) / 510;
          if (lightness < 0.16 || lightness > 0.9) continue;
          const saturation = max === min ? 0 : (max - min) / (255 - Math.abs(max + min - 255));
          if (saturation < 0.12) continue;
          const key = `${r >> 4}-${g >> 4}-${b >> 4}`;
          const bucket = buckets.get(key) || { r: 0, g: 0, b: 0, count: 0 };
          bucket.r += r;
          bucket.g += g;
          bucket.b += b;
          bucket.count += 1;
          buckets.set(key, bucket);
          const score = saturation * 2 + lightness * 0.5;
          if (score > bestScore) {
            bestScore = score;
            best = { r, g, b };
          }
        }
        if (!best && buckets.size) {
          const top = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
          best = { r: top.r / top.count, g: top.g / top.count, b: top.b / top.count };
        }
        if (!best) {
          resolve(null);
          return;
        }
        const r = best.r / 255;
        const g = best.g / 255;
        const b = best.b / 255;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        let h = 0;
        if (max !== min) {
          if (max === r) h = ((g - b) / (max - min)) % 6;
          else if (max === g) h = (b - r) / (max - min) + 2;
          else h = (r - g) / (max - min) + 4;
          h *= 60;
          if (h < 0) h += 360;
        }
        let s = max === 0 ? 0 : (max - min) / max;
        s = Math.min(0.85, Math.max(0.42, s));
        const l = 0.68;
        const [rr, gg, bb] = hslToRgb(h, s, l);
        const hex = `#${[rr, gg, bb].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
        const result = { hex, rgb: `${rr}, ${gg}, ${bb}` };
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

export function applyAccent(hex, rgb) {
  const root = document.documentElement;
  root.style.setProperty('--accent', hex);
  if (rgb) root.style.setProperty('--accent-rgb', rgb);
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  root.style.setProperty('--accent-ink', luminance > 0.62 ? '#2A1C08' : '#fff9f2');
  root.style.setProperty('--accent-rgb', rgb || `${r}, ${g}, ${b}`);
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
