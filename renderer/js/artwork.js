// Artwork resolution, fallback chains and a small decoded-image cache.
// Remote images load through /api/image so the disk cache can serve them.

const YT_HOSTS = new Set(['i.ytimg.com', 'img.youtube.com']);
const GOOGLE_HOST_RE = /(^|\.)(googleusercontent\.com|ggpht\.com)$/i;
// These endpoints need the browser's YouTube session and reject server-side fetches.
const DIRECT_IMAGE_HOSTS = new Set(['music.youtube.com']);

// Lists stay small on purpose. Only the main player art asks for maxres.
const TIER_PLANS = {
  list: { yt: ['mqdefault', 'default'], google: [120, 60] },
  card: { yt: ['hqdefault', 'mqdefault', 'default'], google: [320, 120] },
  hero: {
    yt: ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault', 'default'],
    google: [1280, 544, 320],
  },
  player: {
    yt: ['maxresdefault', 'sddefault', 'hqdefault', 'mqdefault', 'default'],
    google: [1280, 544, 320, 120],
  },
};

const RESOLVED_LIMIT = 200;
const CANDIDATE_TIMEOUT = 7000;
const RETRY_DELAY = 700;

const resolved = new Map();
const inflight = new Map();

function planFor(tier) {
  return TIER_PLANS[tier] || TIER_PLANS.card;
}

export function imageSrc(url) {
  const value = String(url || '').trim();
  if (!value || !/^https?:\/\//i.test(value)) return value;
  try {
    if (DIRECT_IMAGE_HOSTS.has(new URL(value).hostname)) return value;
  } catch {
    return value;
  }
  return `/api/image?url=${encodeURIComponent(value)}`;
}

function logicalUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value, location.origin);
    if (parsed.pathname === '/api/image') return parsed.searchParams.get('url') || value;
  } catch {
    return value;
  }
  return value;
}

function escAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

function hash(value) {
  let result = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16777619);
  }
  return (result >>> 0).toString(36);
}

function sourceOf(itemOrUrl) {
  if (typeof itemOrUrl === 'string') return itemOrUrl.trim();
  return String(itemOrUrl?.thumb || itemOrUrl?.thumbnail || '').trim();
}

function idOf(itemOrUrl) {
  return typeof itemOrUrl === 'object' && itemOrUrl?.id ? String(itemOrUrl.id) : '';
}

function youtubeCandidates(url, plan) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (!YT_HOSTS.has(parsed.hostname)) return [];
  const match = /^\/(?:vi|vi_webp)\/([A-Za-z0-9_-]{11})\//.exec(parsed.pathname);
  if (!match) return [];
  return plan.yt.map((name) => `https://i.ytimg.com/vi/${match[1]}/${name}.jpg`);
}

function googleSuffix(original, size) {
  if (/^=s\d+/.test(original)) return `=s${size}`;
  if (original.includes('-l90-rj')) return `=w${size}-h${size}-l90-rj`;
  return `=w${size}-h${size}`;
}

function googleCandidates(url, plan) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (!GOOGLE_HOST_RE.test(parsed.hostname)) return [];
  const cut = url.search(/[?#]/);
  const clean = cut >= 0 ? url.slice(0, cut) : url;
  const equals = clean.lastIndexOf('=');
  const slash = clean.lastIndexOf('/');
  const base = equals > slash ? clean.slice(0, equals) : clean;
  const suffix = equals > slash ? clean.slice(equals) : '';
  return plan.google.map((size) => `${base}${googleSuffix(suffix, size)}`);
}

export function artCandidates(itemOrUrl, tier = 'card') {
  const plan = planFor(tier);
  const source = sourceOf(itemOrUrl);
  let remote = [];
  if (source) {
    const youtube = youtubeCandidates(source, plan);
    if (youtube.length) {
      remote = youtube;
    } else {
      const google = googleCandidates(source, plan);
      remote = google.length ? google : [source];
    }
  } else {
    const id = idOf(itemOrUrl);
    if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
      remote = plan.yt.map((name) => `https://i.ytimg.com/vi/${id}/${name}.jpg`);
    }
  }
  const display = itemOrUrl && typeof itemOrUrl === 'object' ? String(itemOrUrl.displayThumb || '').trim() : '';
  if (!display) return remote;
  return [display, ...remote.filter((url) => url !== display)];
}

export function artPrimary(itemOrUrl, tier = 'card') {
  return artCandidates(itemOrUrl, tier)[0] || '';
}

export function artKey(itemOrUrl, tier = 'card') {
  const id = idOf(itemOrUrl);
  if (id) return `${id}:${tier}`;
  return `${hash(sourceOf(itemOrUrl))}:${tier}`;
}

function remember(key, url, original) {
  if (!key || !url) return;
  resolved.delete(key);
  resolved.set(key, { url, original });
  while (resolved.size > RESOLVED_LIMIT) {
    const oldest = resolved.keys().next().value;
    resolved.delete(oldest);
  }
}

export function resolvedArt(itemOrUrl, tier = 'card') {
  const candidates = artCandidates(itemOrUrl, tier);
  if (!candidates.length) return '';
  const entry = resolved.get(artKey(itemOrUrl, tier));
  if (!entry || entry.original !== candidates[0]) return '';
  return entry.url;
}

export function artImg(itemOrUrl, tier = 'card', options = {}) {
  const { className = '', loading = 'lazy', alt = '', immediate = false } = options;
  const candidates = artCandidates(itemOrUrl, tier);
  if (!candidates.length) return '';
  const known = immediate ? resolvedArt(itemOrUrl, tier) : '';
  const src = imageSrc(known || candidates[0]);
  const step = known ? Math.max(0, candidates.indexOf(known)) : 0;
  const classes = ['art'];
  if (known) classes.push('is-loaded');
  if (className) classes.push(className);
  const display = itemOrUrl && typeof itemOrUrl === 'object' ? String(itemOrUrl.displayThumb || '').trim() : '';
  const thumb = display ? sourceOf(itemOrUrl) : '';
  return `<img class="${classes.join(' ')}" src="${escAttr(src)}" data-art-tier="${escAttr(
    tier
  )}" data-art-original="${escAttr(candidates[0])}" data-art-thumb="${escAttr(
    thumb
  )}" data-art-step="${step}" data-art-key="${escAttr(
    artKey(itemOrUrl, tier)
  )}" loading="${escAttr(loading)}" decoding="async" alt="${escAttr(alt)}">`;
}

function retryUrl(url) {
  return `${url}${url.includes('?') ? '&' : '?'}_r=${Date.now().toString(36)}`;
}

function isPlaceholderSize(url, width, height) {
  if (!width || !height) return false;
  const logical = logicalUrl(url);
  let parsed;
  try {
    parsed = new URL(logical);
  } catch {
    return false;
  }
  if (YT_HOSTS.has(parsed.hostname)) {
    if (parsed.pathname.endsWith('/default.jpg') || parsed.pathname.endsWith('/mqdefault.jpg')) return false;
    return width <= 120 && height <= 90;
  }
  if (GOOGLE_HOST_RE.test(parsed.hostname)) return width <= 1 || height <= 1;
  return false;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadImage(url) {
  return new Promise((resolve) => {
    const image = new Image();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      if (!ok) image.src = '';
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), CANDIDATE_TIMEOUT);
    image.onload = () => {
      const finishDecoded = () =>
        finish(!isPlaceholderSize(url, image.naturalWidth, image.naturalHeight));
      if (image.decode) image.decode().then(finishDecoded, finishDecoded);
      else finishDecoded();
    };
    image.onerror = () => finish(false);
    image.src = imageSrc(url);
  });
}

async function loadFirst(candidates) {
  for (const url of candidates) {
    if (await loadImage(url)) return url;
  }
  await wait(RETRY_DELAY);
  if (await loadImage(retryUrl(candidates[0]))) return candidates[0];
  return '';
}

export function preloadArt(itemOrUrl, tier = 'player') {
  const candidates = artCandidates(itemOrUrl, tier);
  if (!candidates.length) return Promise.resolve('');
  const key = artKey(itemOrUrl, tier);
  const entry = resolved.get(key);
  if (entry && entry.original === candidates[0]) return Promise.resolve(entry.url);
  const flightKey = `${key}|${hash(candidates[0])}`;
  if (inflight.has(flightKey)) return inflight.get(flightKey);
  const promise = loadFirst(candidates)
    .then((url) => {
      if (url) remember(key, url, candidates[0]);
      return url;
    })
    .catch(() => '')
    .finally(() => inflight.delete(flightKey));
  inflight.set(flightKey, promise);
  return promise;
}

function imgItem(img) {
  const original = img.dataset.artOriginal || '';
  const thumb = img.dataset.artThumb || '';
  if (!original) return '';
  return thumb && thumb !== original ? { thumb, displayThumb: original } : original;
}

function imgCandidates(img) {
  return artCandidates(imgItem(img), img.dataset.artTier || 'player');
}

function applyArt(img, key, original, url) {
  img.dataset.artKey = key;
  img.dataset.artOriginal = original;
  const candidates = imgCandidates(img);
  img.dataset.artStep = String(Math.max(0, candidates.indexOf(url)));
  img.dataset.artRetried = '';
  img.dataset.artFailed = '';
  const src = imageSrc(url);
  if (img.getAttribute('src') !== src) img.src = src;
  img.classList.add('is-loaded');
  img.classList.remove('is-failed');
}

function clearArtwork(img) {
  img.dataset.artToken = String((Number(img.dataset.artToken) || 0) + 1);
  img.removeAttribute('src');
  img.classList.remove('is-loaded', 'is-failed');
  img.dataset.artKey = '';
}

function failArt(img) {
  img.classList.remove('is-loaded');
  img.classList.add('is-failed');
}

export function setArtwork(img, itemOrUrl, tier = 'player') {
  if (!img) return;
  const candidates = artCandidates(itemOrUrl, tier);
  if (!candidates.length) {
    clearArtwork(img);
    return;
  }
  const key = artKey(itemOrUrl, tier);
  if (img.dataset.artKey === key && img.dataset.artOriginal === candidates[0] && !img.classList.contains('is-failed')) {
    return;
  }
  const token = String((Number(img.dataset.artToken) || 0) + 1);
  img.dataset.artToken = token;
  img.dataset.artTier = tier;
  const thumb = itemOrUrl && typeof itemOrUrl === 'object' ? String(itemOrUrl.thumb || '').trim() : '';
  img.dataset.artThumb = candidates[0] !== thumb ? thumb : '';
  const known = resolvedArt(itemOrUrl, tier);
  if (known) {
    applyArt(img, key, candidates[0], known);
    return;
  }
  img.dataset.artKey = key;
  img.dataset.artOriginal = candidates[0];
  preloadArt(itemOrUrl, tier).then((url) => {
    if (img.dataset.artToken !== token) return;
    if (url) applyArt(img, key, candidates[0], url);
    else failArt(img);
  });
}

export function hydrateArtwork(root = document) {
  root.querySelectorAll('img.art').forEach((img) => {
    if (
      img.complete &&
      img.naturalWidth > 0 &&
      !isPlaceholderSize(img.currentSrc || img.src, img.naturalWidth, img.naturalHeight)
    ) {
      img.classList.add('is-loaded');
      img.classList.remove('is-failed');
    }
  });
}

function advanceArt(img) {
  if (img.dataset.artFailed === '1') return;
  const candidates = imgCandidates(img);
  if (!candidates.length) {
    failArt(img);
    return;
  }
  let step = Number(img.dataset.artStep || 0) + 1;
  while (step < candidates.length && logicalUrl(img.src) === candidates[step]) step += 1;
  if (step < candidates.length) {
    img.dataset.artStep = String(step);
    img.classList.remove('is-loaded');
    img.src = imageSrc(candidates[step]);
    return;
  }
  if (img.dataset.artRetried !== '1') {
    img.dataset.artRetried = '1';
    img.classList.remove('is-loaded');
    setTimeout(() => {
      if (!img.isConnected || img.dataset.artFailed === '1') return;
      img.src = imageSrc(retryUrl(candidates[0]));
    }, RETRY_DELAY);
    return;
  }
  failArt(img);
}

function isKnownCandidate(url, img) {
  if (!url) return false;
  const base = (value) => logicalUrl(value).split(/[?#]/)[0];
  const loadedBase = base(url);
  return imgCandidates(img).some((candidate) => base(candidate) === loadedBase);
}

function handleArtLoad(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.artTier) return;
  if (isPlaceholderSize(img.currentSrc || img.src, img.naturalWidth, img.naturalHeight)) {
    advanceArt(img);
    return;
  }
  const loaded = logicalUrl(img.currentSrc || img.src);
  if (img.dataset.artKey && img.dataset.artOriginal && isKnownCandidate(loaded, img)) {
    remember(img.dataset.artKey, loaded, img.dataset.artOriginal);
  }
  img.classList.add('is-loaded');
  img.classList.remove('is-failed');
}

function handleArtError(event) {
  const img = event.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.artTier) return;
  advanceArt(img);
}

let installed = false;

export function initArtwork() {
  if (installed) return;
  installed = true;
  document.addEventListener('load', handleArtLoad, true);
  document.addEventListener('error', handleArtError, true);
}
