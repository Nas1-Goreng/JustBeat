'use strict';

// Throwaway probe: the packaged build must expose next-track prefetch and fill
// the song cache from it. Uses an isolated profile and the extracted zip.

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe =
  process.env.PACKAGED_EXE ||
  path.join(
    'C:',
    'Users',
    'USER',
    'AppData',
    'Local',
    'Temp',
    'opencode',
    'jb-packaged-prefetch',
    'Just Beat-Desktop-Windows',
    'Just Beat.exe'
  );
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-packaged-prefetch-profile-'));
const port = 9340;
const videoId = process.env.PROBE_VIDEO_ID || 'dQw4w9WgXcQ';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(exe, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
  cwd: path.dirname(exe),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (stderr.length > 20000) stderr = stderr.slice(-20000);
});
child.stdout.on('data', () => {});

async function target() {
  for (let i = 0; i < 200; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((entry) => entry.type === 'page' && entry.url.startsWith('http://127.0.0.1:'));
      if (page) return page;
    } catch {
      // Not listening yet.
    }
    await sleep(250);
  }
  throw new Error('DevTools target did not appear');
}

async function main() {
  const page = await target();
  const base = new URL(page.url).origin;

  const health = await (await fetch(`${base}/api/health`)).json();
  console.log('health:', JSON.stringify(health));
  assert(health.ok, 'packaged health');
  assert(/resources[\\/]yt-dlp\.exe$/i.test(health.ytdlp), 'packaged yt-dlp path');

  const first = await fetch(`${base}/api/cache/audio/prefetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: videoId }),
  });
  assert.strictEqual(first.status, 200, 'prefetch status');
  const queued = await first.json();
  console.log('prefetch:', JSON.stringify(queued));
  assert.strictEqual(queued.queued, true, 'prefetch queued');

  let stats = null;
  for (let i = 0; i < 240; i += 1) {
    stats = await (await fetch(`${base}/api/cache`)).json();
    if (stats.audio.count >= 1) break;
    await sleep(250);
  }
  console.log('cache:', JSON.stringify(stats.audio));
  assert.strictEqual(stats.audio.count, 1, 'prefetch filled one entry');
  assert(stats.audio.size > 100000, 'prefetch size is audio');

  const files = fs.readdirSync(stats.audio.dir);
  assert(files.some((name) => name.startsWith(`${videoId}_high`)), 'prefetch cache file');
  assert(!files.some((name) => name.endsWith('.part')), 'no .part left');

  const replay = await fetch(`${base}/api/stream/${videoId}?probe=packaged-prefetch`, {
    headers: { Range: 'bytes=0-' },
  });
  assert.strictEqual(replay.status, 206, 'replay status');
  assert.strictEqual(replay.headers.get('x-audio-cache'), 'hit', 'replay cache hit');
  const body = Buffer.from(await replay.arrayBuffer());
  assert.strictEqual(body.length, stats.audio.size, 'replay bytes match');

  const cleared = await (await fetch(`${base}/api/cache/audio`, { method: 'DELETE' })).json();
  console.log('cleared:', JSON.stringify(cleared.audio));
  assert.strictEqual(cleared.audio.count, 0, 'cache cleared');

  console.log('packaged prefetch probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('packaged prefetch probe failed:', error.message);
    if (stderr) console.error(stderr.split(/\r?\n/).slice(-20).join('\n'));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    await sleep(1500);
    try {
      fs.rmSync(userData, { recursive: true, force: true });
    } catch {
      // Electron may still hold a file for a moment.
    }
  });
