'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const account = require('./account');

const STREAM_TTL_MS = 3 * 60 * 60 * 1000;
const streamCache = new Map();
const inflightResolves = new Map();
const activeDownloads = new Map();

function ytdlpBinaryName(platform = process.platform) {
  if (platform === 'win32') return 'yt-dlp.exe';
  // Not bundled yet; Phase 3+.
  if (platform === 'darwin') return 'yt-dlp_macos';
  // Not bundled yet; Phase 3+.
  return 'yt-dlp';
}

function toolPath() {
  const name = ytdlpBinaryName();
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, name));
  candidates.push(path.join(__dirname, '..', 'tools', name));
  candidates.push(path.join(process.cwd(), 'tools', name));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return name;
}

function videoUrl(id) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
}

const AUDIO_FORMAT_FALLBACK = 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best';

function formatFor(quality) {
  if (quality === 'normal') return `bestaudio[abr<=128]/${AUDIO_FORMAT_FALLBACK}`;
  if (quality === 'saver') return `bestaudio[abr<=96]/${AUDIO_FORMAT_FALLBACK}`;
  return AUDIO_FORMAT_FALLBACK;
}

function isAgeRestrictedError(value) {
  return /age[- ]?restricted|confirm your age|age verification|inappropriate for some users|\b18\+/i.test(
    String(value || '')
  );
}

function isAuthRequiredError(value) {
  return /sign in|log ?in|login required|cookies for the authentication|use --cookies|not a bot|private video|members[- ]only|HTTP Error 401/i.test(
    String(value || '')
  );
}

function classifyPlaybackError(value) {
  if (isAgeRestrictedError(value)) return 'AGE_RESTRICTED';
  if (isAuthRequiredError(value)) return 'AUTH_REQUIRED';
  return '';
}

// Playback cookies are only used when the setting is on and a saved session
// exists. Disabled or signed-out playback stays anonymous.
function authCookiesEnabled(settings) {
  if (!settings || settings.allowAgeRestricted === false) return false;
  return Boolean(account.loadSession());
}

function playbackErrorMessage(error, options = {}) {
  const message = String(error?.message || error || 'Playback failed');
  const code = error?.code || classifyPlaybackError(message);
  if (code === 'AGE_RESTRICTED') {
    // A request that already used the saved session cannot be fixed by asking
    // the user to sign in again; report the upstream block instead.
    if (options.authenticated) {
      return 'YouTube blocked this age-restricted track. Check your sign-in or try again later.';
    }
    return 'This track is age-restricted (18+). Sign in and turn on “Allow age-restricted content (18+)” in Settings → Playback.';
  }
  if (code === 'AUTH_REQUIRED') {
    return 'Playback failed. Your YouTube session might be expired, or YouTube is blocking the request.';
  }
  return message;
}

function cleanupPlaybackCookies(file) {
  try {
    account.cleanupTempCookieFile(file);
  } catch {
    // Cleanup is best-effort and must never mask the yt-dlp result.
  }
}

function createPlaybackCookieFile(useCookies) {
  if (!useCookies) return null;
  try {
    return account.getTempCookieFile();
  } catch {
    // A cookie-file failure falls back to anonymous playback instead of
    // breaking every song.
    return null;
  }
}

function resolveFailure(error, firstError) {
  const message = String(error?.message || error || 'Could not resolve stream');
  const code = classifyPlaybackError(message) || classifyPlaybackError(firstError?.message || '');
  if (code) error.code = code;
  return error;
}

function execResolve(id, quality, useCookies) {
  const exe = toolPath();
  const cookieFile = createPlaybackCookieFile(useCookies);
  const args = [
    '-g',
    '-f',
    formatFor(quality),
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--retries',
    '3',
    ...(cookieFile ? ['--cookies', cookieFile] : []),
    videoUrl(id),
  ];
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        cleanupPlaybackCookies(cookieFile);
        if (error) {
          if (error.code === 'ENOENT') {
            reject(new Error('yt-dlp.exe was not found. Re-extract Just Beat so resources\\yt-dlp.exe is present.'));
            return;
          }
          const detail = String(stderr || error.message || '')
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-2)
            .join(' ');
          reject(new Error(detail || 'Could not resolve stream'));
          return;
        }
        const url = String(stdout || '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => /^https?:\/\//.test(line));
        if (!url) {
          reject(new Error('No playable audio stream returned'));
          return;
        }
        resolve(url);
      }
    );
  });
}

async function resolveStream(id, quality = 'high', force = false, options = {}) {
  const useCookies = Boolean(options.useCookies);
  const key = `${id}:${quality}:${useCookies ? 'auth' : 'anon'}`;
  const cached = streamCache.get(key);
  if (!force && cached && Date.now() - cached.at < STREAM_TTL_MS) return cached.url;
  const pending = inflightResolves.get(key);
  if (pending) return pending;
  const promise = (async () => {
    let firstError = null;
    if (useCookies) {
      try {
        return await execResolve(String(id), quality, true);
      } catch (error) {
        if (error.code === 'ENOENT') throw error;
        firstError = error;
      }
    }
    try {
      return await execResolve(String(id), quality, false);
    } catch (error) {
      throw resolveFailure(error, firstError);
    }
  })()
    .then((url) => {
      streamCache.set(key, { url, at: Date.now() });
      return url;
    })
    .finally(() => {
      if (inflightResolves.get(key) === promise) inflightResolves.delete(key);
    });
  inflightResolves.set(key, promise);
  return promise;
}

function invalidateStream(id) {
  const prefix = `${String(id)}:`;
  for (const key of streamCache.keys()) {
    if (key.startsWith(prefix)) streamCache.delete(key);
  }
}

function findDownloadedFile(dir, id) {
  try {
    const entries = fs.readdirSync(dir);
    const match = entries.find(
      (name) => name.startsWith(`${id}.`) && !name.endsWith('.part') && !name.endsWith('.ytdl')
    );
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

function startDownload({ id, dir, onProgress, onOutput, useCookies = false }) {
  if (activeDownloads.has(id)) return activeDownloads.get(id);
  fs.mkdirSync(dir, { recursive: true });
  const existing = findDownloadedFile(dir, id);
  if (existing) {
    const result = {
      promise: Promise.resolve({ file: existing, size: fs.statSync(existing).size }),
      cancel: () => {},
    };
    activeDownloads.set(id, result);
    return result;
  }

  const exe = toolPath();
  const cookieFile = createPlaybackCookieFile(useCookies);
  const args = [
    '--no-playlist',
    '--newline',
    '--no-warnings',
    '--retries',
    '3',
    '--fragment-retries',
    '3',
    ...(cookieFile ? ['--cookies', cookieFile] : []),
    '-f',
    AUDIO_FORMAT_FALLBACK,
    '-o',
    path.join(dir, `${id}.%(ext)s`),
    videoUrl(id),
  ];

  let proc;
  try {
    proc = spawn(exe, args, { windowsHide: true });
  } catch (error) {
    cleanupPlaybackCookies(cookieFile);
    throw error;
  }
  let stderr = '';
  let cleaned = false;
  const cleanupCookies = () => {
    if (cleaned) return;
    cleaned = true;
    cleanupPlaybackCookies(cookieFile);
  };

  const promise = new Promise((resolve, reject) => {
    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      if (onOutput) {
        onOutput(text);
        return;
      }
      const matches = [...text.matchAll(/\[download\]\s+(\d+(?:\.\d+)?)%/g)];
      if (matches.length) {
        const percent = Number(matches[matches.length - 1][1]);
        onProgress?.(percent);
      }
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    proc.on('error', (error) => {
      activeDownloads.delete(id);
      cleanupCookies();
      reject(
        error.code === 'ENOENT'
          ? new Error('yt-dlp.exe was not found. Re-extract Just Beat so resources\\yt-dlp.exe is present.')
          : error
      );
    });
    proc.on('close', (code) => {
      activeDownloads.delete(id);
      cleanupCookies();
      if (code !== 0) {
        const detail = stderr
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-2)
          .join(' ');
        reject(new Error(detail || `Download failed (${code})`));
        return;
      }
      const file = findDownloadedFile(dir, id);
      if (!file) {
        reject(new Error('Download finished but the file was not found'));
        return;
      }
      resolve({ file, size: fs.statSync(file).size });
    });
  });

  const handle = {
    promise,
    cancel: () => {
      try {
        proc.kill();
      } catch {
        // Already gone.
      }
    },
  };
  activeDownloads.set(id, handle);
  return handle;
}

function cancelDownload(id) {
  const handle = activeDownloads.get(id);
  if (handle) {
    handle.cancel();
    activeDownloads.delete(id);
    return true;
  }
  return false;
}

function isActive(id) {
  return activeDownloads.has(id);
}

module.exports = {
  resolveStream,
  invalidateStream,
  startDownload,
  cancelDownload,
  isActive,
  findDownloadedFile,
  toolPath,
  ytdlpBinaryName,
  authCookiesEnabled,
  isAgeRestrictedError,
  isAuthRequiredError,
  classifyPlaybackError,
  playbackErrorMessage,
};
