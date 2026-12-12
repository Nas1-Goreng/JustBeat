'use strict';

// Proves /api/image cannot be turned into an SSRF pivot: redirects are followed
// manually, must stay on the original allowlisted host, may not point at a
// loopback/private host, and must announce a supported image type afterwards.
// No real network request is made; global fetch is mocked.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const nativeFetch = global.fetch;

const { Store } = require('../lib/store');
const { DownloadManager } = require('../lib/downloads');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-image-probe-'));
const routes = new Map();
const calls = [];

function redirect(location) {
  return () => new Response(null, { status: 302, headers: { location } });
}

function image(body) {
  return () =>
    new Response(Buffer.from(body), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    });
}

function html(body) {
  return () =>
    new Response(Buffer.from(body), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
}

global.fetch = async (input) => {
  const url = String(input?.url || input);
  calls.push(url);
  const handler = routes.get(url);
  if (!handler) throw new Error(`unexpected fetch: ${url}`);
  return handler();
};

async function main() {
  const store = new Store(path.join(dir, 'library.json'));
  const downloads = new DownloadManager(
    store,
    () => path.join(dir, 'downloads'),
    () => path.join(dir, 'covers')
  );
  const handle = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(dir, 'image-cache'),
    coversDir: path.join(dir, 'covers'),
    audioCacheDir: path.join(dir, 'audio-cache'),
    accountPlaylistsCachePath: path.join(dir, 'account-playlists-cache.json'),
  });
  const base = `http://127.0.0.1:${handle.port}`;

  async function request(key, initial, handler) {
    routes.set(initial, handler);
    const response = await nativeFetch(`${base}/api/image?url=${encodeURIComponent(initial)}`);
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      text: Buffer.from(await response.arrayBuffer()).toString(),
    };
  }

  try {
    // 1. Redirect to loopback is rejected and never fetched.
    const loopbackStart = 'https://i.ytimg.com/vi/probe-ssrf-1/hqdefault.jpg';
    const loopbackTarget = 'http://127.0.0.1:41999/secret.jpg';
    let result = await request('loopback', loopbackStart, redirect(loopbackTarget));
    assert.strictEqual(result.status, 502, 'loopback redirect should be rejected');
    assert(!calls.includes(loopbackTarget), 'loopback target must never be fetched');

    // 2. Redirect to a different allowlisted host is rejected.
    const crossStart = 'https://i.ytimg.com/vi/probe-ssrf-2/hqdefault.jpg';
    const crossTarget = 'https://lh3.googleusercontent.com/probe-secret.jpg';
    routes.set(crossTarget, image('cross-host'));
    result = await request('cross-host', crossStart, redirect(crossTarget));
    assert.strictEqual(result.status, 502, 'cross-host redirect should be rejected');
    assert(!calls.includes(crossTarget), 'cross-host target must never be fetched');

    // 3. A same-host redirect with a real image type is followed.
    const okStart = 'https://i.ytimg.com/vi/probe-ssrf-3/hqdefault.jpg';
    const okTarget = 'https://i.ytimg.com/probe-ssrf-3-target.jpg';
    routes.set(okTarget, image('image-bytes'));
    result = await request('ok', okStart, redirect(okTarget));
    assert.strictEqual(result.status, 200, 'same-host image redirect should work');
    assert.strictEqual(result.text, 'image-bytes');
    assert.strictEqual(result.type, 'image/jpeg');

    // 4. A redirect that lands on HTML is rejected even with a .jpg URL.
    const htmlStart = 'https://i.ytimg.com/vi/probe-ssrf-4/hqdefault.jpg';
    const htmlTarget = 'https://i.ytimg.com/probe-ssrf-4-target.jpg';
    routes.set(htmlTarget, html('<html>not an image</html>'));
    result = await request('html', htmlStart, redirect(htmlTarget));
    assert.strictEqual(result.status, 502, 'non-image redirect body should be rejected');

    // 5. Three redirect hops are allowed, four are not.
    const chainBase = 'https://i.ytimg.com/vi/probe-ssrf-5/hqdefault.jpg';
    const chain = [chainBase];
    for (let i = 1; i <= 4; i += 1) chain.push(`https://i.ytimg.com/probe-ssrf-5-hop-${i}.jpg`);
    for (let i = 0; i < 3; i += 1) routes.set(chain[i], redirect(chain[i + 1]));
    routes.set(chain[3], image('three-hop'));
    result = await request('three-hop', chainBase, redirect(chain[1]));
    assert.strictEqual(result.status, 200, 'three redirect hops should be followed');
    assert.strictEqual(result.text, 'three-hop');

    const longBase = 'https://i.ytimg.com/vi/probe-ssrf-6/hqdefault.jpg';
    const longChain = [longBase];
    for (let i = 1; i <= 5; i += 1) longChain.push(`https://i.ytimg.com/probe-ssrf-6-hop-${i}.jpg`);
    for (let i = 0; i < 4; i += 1) routes.set(longChain[i], redirect(longChain[i + 1]));
    routes.set(longChain[4], image('four-hop'));
    result = await request('four-hop', longBase, redirect(longChain[1]));
    assert.strictEqual(result.status, 502, 'four redirect hops should be rejected');
    assert(!calls.includes(longChain[4]), 'the fourth hop must never be fetched');

    console.log('image redirect probe: all checks passed');
    console.log('fetches:', calls.length);
  } finally {
    await new Promise((resolve) => handle.server.close(resolve));
  }
}

main()
  .catch((error) => {
    console.error('image redirect probe failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
    setTimeout(() => process.exit(process.exitCode || 0), 50);
  });
