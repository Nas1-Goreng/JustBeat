'use strict';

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

async function fetchImage(value) {
  if (!isAllowedImageUrl(value)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(value, {
      headers: { 'User-Agent': UA, Accept: 'image/*' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok || !response.body) return null;
    const type = normalizeType(response.headers.get('content-type')) || typeFromUrl(value);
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
