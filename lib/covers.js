'use strict';

const fs = require('fs');
const path = require('path');
const { fetchImage, extensionForType } = require('./imagefetch');

const COVER_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

function findCover(dir, id) {
  if (!dir || !id) return null;
  for (const ext of COVER_EXTS) {
    const file = path.join(dir, `${id}${ext}`);
    try {
      if (fs.statSync(file).size > 0) return file;
    } catch {
      // Try the next extension.
    }
  }
  return null;
}

async function ensureCover(dir, id, thumb) {
  const existing = findCover(dir, id);
  if (existing) return existing;
  if (!thumb) return null;
  const image = await fetchImage(thumb);
  if (!image) return null;
  const file = path.join(dir, `${id}${extensionForType(image.type)}`);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    await fs.promises.writeFile(tmp, image.buffer);
    await fs.promises.rename(tmp, file);
    return file;
  } catch {
    await fs.promises.unlink(tmp).catch(() => {});
    return null;
  }
}

function removeCovers(dir, id) {
  if (!dir || !id) return;
  for (const ext of COVER_EXTS) {
    fs.promises.unlink(path.join(dir, `${id}${ext}`)).catch(() => {});
  }
}

async function stats(dir) {
  if (!dir) return { count: 0, size: 0 };
  const names = await fs.promises.readdir(dir).catch(() => []);
  let count = 0;
  let size = 0;
  for (const name of names) {
    if (!COVER_EXTS.some((ext) => name.toLowerCase().endsWith(ext))) continue;
    const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
    if (!stat?.size) continue;
    count += 1;
    size += stat.size;
  }
  return { count, size };
}

module.exports = { findCover, ensureCover, removeCovers, stats };
