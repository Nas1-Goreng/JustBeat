'use strict';

const path = require('path');

// Extensions Windows (or a user's shell) may launch as code. shell:openPath is
// only meant for the download folder, so anything executable is refused even
// when it sits inside an allowed directory.
const EXECUTABLE_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.msi',
  '.msp',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.lnk',
  '.url',
  '.reg',
  '.pif',
  '.cpl',
  '.hta',
  '.jar',
  '.dll',
  '.ocx',
  '.msc',
  '.appref-ms',
]);

const WINDOWS = process.platform === 'win32';

function comparable(value) {
  return WINDOWS ? value.toLowerCase() : value;
}

function isExecutablePath(target) {
  return EXECUTABLE_EXTENSIONS.has(path.extname(String(target || '')).toLowerCase());
}

// Returns the resolved path when it is exactly one of the allowed directories
// (and not an executable), otherwise ''. Exact matching is intentional: the
// renderer only opens the download folder, so accepting descendants would widen
// the bridge for no feature.
function resolveAllowedOpenPath(target, allowedDirs = []) {
  if (typeof target !== 'string') return '';
  const trimmed = target.trim();
  if (!trimmed) return '';
  let resolved;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return '';
  }
  if (isExecutablePath(resolved)) return '';
  const wanted = comparable(resolved);
  for (const dir of allowedDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    let allowed;
    try {
      allowed = path.resolve(dir.trim());
    } catch {
      continue;
    }
    if (comparable(allowed) === wanted) return resolved;
  }
  return '';
}

module.exports = { resolveAllowedOpenPath, isExecutablePath, EXECUTABLE_EXTENSIONS };
