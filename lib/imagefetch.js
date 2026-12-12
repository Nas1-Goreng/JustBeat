'use strict';

const net = require('net');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ALLOWED_HOSTS = new Set([
  'i.ytimg.com',
  'img.youtube.com',
  'lh3.googleusercontent.com',
  'yt3.googleusercontent.com',
  'i.googleusercontent.com',
  'lh3.ggpht.com',
  'yt3.ggpht.com',
]);

const TYPE_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_TYPE = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function normalizeType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  return EXT_BY_TYPE[type] ? type : '';
}

function typeFromUrl(value) {
  try {
    const pathname = new URL(value).pathname.toLowerCase();
    const ext = Object.keys(TYPE_BY_EXT).find((candidate) => pathname.endsWith(candidate));
    return ext ? TYPE_BY_EXT[ext] : '';
  } catch {
    return '';
  }
}

function extensionForType(type) {
  return EXT_BY_TYPE[normalizeType(type)] || '.jpg';
}

function isAllowedImageUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && ALLOWED_HOSTS.has(parsed.hostname);
}

// A redirect may not leave the allowlisted host, and it may never point at a
// loopback, private or link-local address. The host allowlist already contains
// public names only; this is the second line of defence in case a name is ever
// added or resolved unexpectedly.
function isPrivateHostname(value) {
  const host = String(value || '')
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = net.isIP(host);
  if (family === 0) return false;
  if (family === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return a >= 224;
  }
  if (host === '::1' || host === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true;
  if (/^ff[0-9a-f]{2}:/.test(host)) return true;
  if (host.startsWith('::ffff:')) return isPrivateHostname(host.slice(7));
  return false;
}

function isAllowedRedirectUrl(value, originHostname) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    return false;
  }
  if (!isAllowedImageUrl(parsed.href)) return false;
  if (parsed.hostname !== originHostname) return false;
  return !isPrivateHostname(parsed.hostname);
}

async function fetchImage(value) {
  if (!isAllowedImageUrl(value)) return null;
  let origin;
  try {
    origin = new URL(String(value));
  } catch {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    let current = origin.href;
    let redirects = 0;
    let response;
    for (;;) {
      response = await fetch(current, {
        headers: { 'User-Agent': UA, Accept: 'image/*' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get('location');
      try {
        await response.body?.cancel();
      } catch {
        // The redirect body is already closed.
      }
      if (!location || redirects >= MAX_REDIRECTS) return null;
      const next = new URL(location, current);
      if (!isAllowedRedirectUrl(next.href, origin.hostname)) return null;
      redirects += 1;
      current = next.href;
    }
    if (!response.ok || !response.body) return null;
    const declared = normalizeType(response.headers.get('content-type'));
    // After a redirect the body must announce one of the image types this
    // proxy serves; never guess the format from the URL once a hop happened.
    const type = declared || (redirects === 0 ? typeFromUrl(current) : '');
    if (!type) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > MAX_BYTES) return null;
    return { buffer, type };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  fetchImage,
  isAllowedImageUrl,
  extensionForType,
  normalizeType,
  typeFromUrl,
};
