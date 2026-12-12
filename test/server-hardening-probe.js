'use strict';

// Proves the Wave 3 server hardening in the real Express app:
//  - S-4: malformed JSON returns 400 "Invalid JSON payload"; unexpected 500s
//         return a generic message while the detail stays in the console.
//  - S-5: only 127.0.0.1:<port> / localhost:<port> Host headers are accepted,
//         and no route sends a wildcard Access-Control-Allow-Origin header.
//  - L-1: /api/health reports the package version, not the old 1.0.0.
//  - L-5: a download start failure returns "Failed to start download" and the
//         raw yt-dlp text is logged only in the main process.
// A fake DownloadManager is used; no yt-dlp process, network call or real
// download runs.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Store } = require('../lib/store');
const { startServer } = require('../server');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-server-hardening-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SECRET = 'SECRET-ytdlp-command-line-cookie=abc';

function fakeDownloads(secret) {
  const fail = () => {
    throw new Error(secret);
  };
  return {
    ensureCovers() {},
    start: fail,
    queueBatch: fail,
    list: () => [],
    localPath: () => '',
    isActive: () => false,
    isQueued: () => false,
    queuePosition: () => 0,
    coverUrl: () => '',
    removeMany: () => ({ deleted: 0, cancelled: 0 }),
    cancelAll: () => 0,
    cancel: () => false,
    remove: () => false,
  };
}

function requestHost(port, host, pathname = '/api/health') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: pathname, headers: { Host: host } },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body: text }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  console.log('profile:', profile);
  const logged = [];
  const realError = console.error;
  console.error = (...args) => {
    logged.push(args.map((value) => String(value)).join(' '));
  };

  const store = new Store(path.join(profile, 'library.json'));
  const handle = await startServer({
    store,
    downloads: fakeDownloads(SECRET),
    port: 0,
    cacheDir: path.join(profile, 'image-cache'),
    coversDir: path.join(profile, 'covers'),
    audioCacheDir: path.join(profile, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${handle.port}`;

  try {
    // S-4: malformed JSON is a client error, not a 500 with parser internals.
    const badJson = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"volume":',
    });
    assert.strictEqual(badJson.status, 400, 'malformed JSON must return 400');
    const badJsonBody = await badJson.json();
    assert.strictEqual(badJsonBody.error, 'Invalid JSON payload');
    console.log('S-4: malformed JSON -> 400 Invalid JSON payload');

    // L-1: the version comes from the app/package, not a hardcoded string.
    const health = await (await fetch(`${base}/api/health`)).json();
    const expectedVersion = require('../package.json').version;
    assert.strictEqual(health.version, expectedVersion, 'health must report the app version');
    assert.notStrictEqual(health.version, '1.0.0');
    console.log(`L-1: /api/health reports ${health.version}`);

    // S-5: Host validation blocks DNS-rebinding style names.
    assert.strictEqual((await requestHost(handle.port, 'evil.example')).status, 403);
    assert.strictEqual(
      (await requestHost(handle.port, `localhost.evil.example:${handle.port}`)).status,
      403
    );
    assert.strictEqual(
      (await requestHost(handle.port, `127.0.0.1:${handle.port + 1}`)).status,
      403,
      'a different port must be rejected'
    );
    assert.strictEqual((await requestHost(handle.port, `127.0.0.1:${handle.port}`)).status, 200);
    assert.strictEqual((await requestHost(handle.port, `localhost:${handle.port}`)).status, 200);
    console.log('S-5: loopback Host accepted, foreign Host rejected');

    // S-5: the wildcard CORS header is gone from every route.
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.ok(
      !source.includes('Access-Control-Allow-Origin'),
      'server.js must not send Access-Control-Allow-Origin'
    );
    const cacheResponse = await fetch(`${base}/api/cache`);
    assert.strictEqual(cacheResponse.status, 200);
    assert.strictEqual(cacheResponse.headers.get('access-control-allow-origin'), null);
    console.log('S-5: no wildcard CORS header on API responses');

    // L-5: POST /api/downloads hides the raw yt-dlp failure.
    const startResponse = await fetch(`${base}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track: { id: 'dQw4w9WgXcQ', title: 'Probe' } }),
    });
    assert.strictEqual(startResponse.status, 500);
    const startBody = await startResponse.json();
    assert.strictEqual(startBody.error, 'Failed to start download');
    assert.ok(!JSON.stringify(startBody).includes('SECRET'), 'raw error must not be returned');
    assert.ok(
      logged.some((line) => line.includes('SECRET')),
      'the raw error must still be logged in the main process'
    );
    console.log('L-5: download start error sanitized, detail logged');

    // S-4: an unexpected route failure returns a generic 500.
    const batchResponse = await fetch(`${base}/api/downloads/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tracks: [] }),
    });
    assert.strictEqual(batchResponse.status, 500);
    const batchBody = await batchResponse.json();
    assert.strictEqual(batchBody.error, 'Failed to queue downloads');
    assert.ok(!JSON.stringify(batchBody).includes('SECRET'));
    console.log('S-4: batch failure sanitized');
  } finally {
    console.error = realError;
    await new Promise((resolve) => {
      handle.server.closeAllConnections?.();
      handle.server.close(resolve);
    });
    await sleep(100);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  }

  console.log('server hardening probe: all checks passed');
}

main().catch((error) => {
  console.error('server hardening probe failed:', error.message);
  process.exitCode = 1;
});
