'use strict';

// Proves PATCH /api/settings validates every shipped settings key against the
// real Express server and Store:
//  - all 45 keys reject malformed values and fall back to the shipped default;
//  - the 13 legacy keys (accent, volume, EQ, caches, downloadDir, ...) clamp,
//    round and normalize like the newer keys instead of persisting raw input;
//  - unknown/prototype keys and malformed eq shapes are dropped, never written
//    to library.json or applied to the live caches;
//  - Store.patchSettings applies the same whitelist/sanitizer when called
//    directly (main.js download folder writes or other in-process callers).
// No network, yt-dlp, Electron or real downloads; temp profile only.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, DEFAULT_SETTINGS } = require('../lib/store');
const { startServer } = require('../server');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-settings-patch-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log('profile:', profile);
  const store = new Store(path.join(profile, 'library.json'));
  const appliedConcurrency = [];
  const downloads = {
    ensureCovers() {},
    list: () => [],
    setMaxConcurrent(value) {
      appliedConcurrency.push(value);
    },
  };
  const handle = await startServer({
    store,
    downloads,
    port: 0,
    cacheDir: path.join(profile, 'image-cache'),
    coversDir: path.join(profile, 'covers'),
    audioCacheDir: path.join(profile, 'audio-cache'),
  });
  const base = `http://127.0.0.1:${handle.port}`;
  const patch = async (body) => {
    const res = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const library = async () => (await (await fetch(`${base}/api/library`)).json()).settings;
  const disk = () =>
    JSON.parse(fs.readFileSync(path.join(profile, 'library.json'), 'utf8')).settings;

  try {
    // 1. Every shipped default survives a PATCH and is flushed to disk.
    const seeded = await patch(DEFAULT_SETTINGS);
    assert.strictEqual(seeded.status, 200);
    assert.deepStrictEqual(seeded.data, DEFAULT_SETTINGS, 'defaults PATCH must round-trip');
    store.flush();
    assert.deepStrictEqual(disk(), DEFAULT_SETTINGS, 'library.json must hold valid defaults');
    console.log('all 45 shipped defaults round-trip through PATCH and disk');

    // 2. Every known key with a malformed value falls back to its default.
    const everyKeyInvalid = {};
    for (const key of Object.keys(DEFAULT_SETTINGS)) everyKeyInvalid[key] = [];
    const invalidAll = await patch(everyKeyInvalid);
    assert.strictEqual(invalidAll.status, 200);
    assert.deepStrictEqual(
      invalidAll.data,
      DEFAULT_SETTINGS,
      'malformed values for every key must fall back to defaults'
    );
    assert.deepStrictEqual(await library(), DEFAULT_SETTINGS);
    console.log('malformed values for all 45 keys fall back to defaults');

    // 3. Legacy keys reject invalid strings instead of persisting raw input.
    const legacyInvalid = await patch({
      accent: 'neon',
      customAccent: 'red',
      quality: 'ultra',
      downloadDir: 42,
      volume: 'loud',
      muted: 'yes',
      normalize: 2,
      playbackRate: 'abc',
      eq: null,
      animations: 'yes',
      lyricsPanel: null,
      imageCacheLimit: 'huge',
      songCacheLimit: 'huge',
    });
    assert.strictEqual(legacyInvalid.status, 200);
    assert.deepStrictEqual(legacyInvalid.data, DEFAULT_SETTINGS);
    store.flush();
    assert.deepStrictEqual(disk(), DEFAULT_SETTINGS, 'library.json must not contain raw legacy input');
    console.log('legacy invalid values fall back to defaults on response and disk');

    // 3b. Array-wrapped, nested wrong types and NUL paths are not coerced.
    const wrongTypes = await patch({
      accent: ['custom'],
      customAccent: ['#86efac'],
      quality: ['saver'],
      downloadDir: `${profile}\0bad`,
      eq: { enabled: [true], preset: ['Jazz'], preamp: ['3'], gains: Array(10).fill(['1']) },
      discordActivityType: [3],
      discordPresenceStatus: ['idle'],
      lyricsFontSize: ['large'],
      sidebarWidth: ['wide'],
    });
    assert.strictEqual(wrongTypes.status, 200);
    assert.deepStrictEqual(wrongTypes.data, DEFAULT_SETTINGS);
    store.flush();
    assert.deepStrictEqual(disk(), DEFAULT_SETTINGS, 'wrong-type choices must fall back to defaults');
    console.log('array-wrapped choices and NUL download paths fall back to defaults');

    // 4. Legacy keys clamp/round/normalize valid input and apply live effects.
    const downloadDir = path.join(profile, 'downloads');
    const clamped = await patch({
      accent: ' CUSTOM ',
      customAccent: ' #86EFAC ',
      quality: ' SAVER ',
      downloadDir,
      volume: 9,
      muted: 'false',
      normalize: 1,
      playbackRate: 0.01,
      eq: {
        enabled: 'true',
        preset: ' bass boost ',
        preamp: 99,
        gains: [-99, 2, '3', 'x', 4, 5, 6, 7, 8, 12.4],
      },
      animations: '0',
      lyricsPanel: 'true',
      imageCacheLimit: 999999.6,
      songCacheLimit: -99,
      downloadMaxConcurrent: 99.6,
    });
    assert.strictEqual(clamped.status, 200);
    assert.strictEqual(clamped.data.accent, 'custom');
    assert.strictEqual(clamped.data.customAccent, '#86efac');
    assert.strictEqual(clamped.data.quality, 'saver');
    assert.strictEqual(clamped.data.downloadDir, downloadDir);
    assert.strictEqual(clamped.data.volume, 1);
    assert.strictEqual(clamped.data.muted, false);
    assert.strictEqual(clamped.data.normalize, true);
    assert.strictEqual(clamped.data.playbackRate, 0.5);
    assert.strictEqual(clamped.data.eq.enabled, true);
    assert.strictEqual(clamped.data.eq.preset, 'Bass boost');
    assert.strictEqual(clamped.data.eq.preamp, 12);
    assert.deepStrictEqual(clamped.data.eq.gains, [-12, 2, 3, 0, 4, 5, 6, 7, 8, 12]);
    assert.strictEqual(clamped.data.animations, false);
    assert.strictEqual(clamped.data.lyricsPanel, true);
    assert.strictEqual(clamped.data.imageCacheLimit, 102400);
    assert.strictEqual(clamped.data.songCacheLimit, -1);
    assert.strictEqual(clamped.data.downloadMaxConcurrent, 10);
    assert.strictEqual(appliedConcurrency.at(-1), 10, 'live download concurrency must clamp too');
    assert.strictEqual(handle.imageCache.limitBytes, 102400 * 1024 * 1024);
    assert.strictEqual(handle.audioCache.limitBytes, Infinity);
    store.flush();
    assert.deepStrictEqual(disk(), clamped.data, 'validated legacy values must persist');
    console.log('legacy values clamp, round, normalize and apply live');

    const low = await patch({
      volume: -3,
      playbackRate: 9,
      imageCacheLimit: -5,
      songCacheLimit: 0,
      eq: { gains: [1, 2, 3] },
    });
    assert.strictEqual(low.status, 200);
    assert.strictEqual(low.data.volume, 0);
    assert.strictEqual(low.data.playbackRate, 3);
    assert.strictEqual(low.data.imageCacheLimit, 0);
    assert.strictEqual(low.data.songCacheLimit, 0);
    assert.deepStrictEqual(low.data.eq.gains, DEFAULT_SETTINGS.eq.gains);
    assert.strictEqual(low.data.eq.enabled, true, 'partial EQ PATCH keeps other EQ fields');
    assert.strictEqual(low.data.eq.preset, 'Bass boost');
    assert.strictEqual(low.data.eq.preamp, 12);
    assert.strictEqual(handle.imageCache.limitBytes, 0);
    assert.strictEqual(handle.audioCache.limitBytes, 0);
    console.log('low clamps, zero cache limits and short EQ arrays are handled');

    // 5. Malformed EQ shapes and unknown-only patches leave stored settings alone.
    const beforeEq = JSON.stringify((await library()).eq);
    for (const badEq of [null, 'loud', 42, true, [1, 2, 3]]) {
      const res = await patch({ eq: badEq });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(JSON.stringify(res.data.eq), beforeEq, 'malformed eq must be ignored');
    }
    const beforeUnknown = JSON.stringify(await library());
    const unknownOnly = await patch({ unexpectedKey: true, nested: { a: 1 } });
    assert.strictEqual(unknownOnly.status, 200);
    assert.strictEqual(JSON.stringify(unknownOnly.data), beforeUnknown);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(unknownOnly.data, 'unexpectedKey'), false);
    console.log('malformed EQ shapes and unknown-only patches keep stored settings');

    // 6. Prototype keys and unknown keys are dropped while a valid sibling saves.
    const rawProto = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"volume":0.35,"unexpectedKey":123,"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    });
    assert.strictEqual(rawProto.status, 200);
    const protoData = await rawProto.json();
    assert.strictEqual(protoData.volume, 0.35);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(protoData, 'unexpectedKey'), false);
    assert.strictEqual(Object.prototype.polluted, undefined, 'Object.prototype must stay clean');
    assert.strictEqual(Object.getPrototypeOf(store.data.settings), Object.prototype);
    assert.strictEqual(store.data.settings.polluted, undefined);
    store.flush();
    const rawDisk = JSON.parse(fs.readFileSync(path.join(profile, 'library.json'), 'utf8'));
    assert.strictEqual(rawDisk.settings.volume, 0.35);
    assert.ok(!JSON.stringify(rawDisk.settings).includes('polluted'));
    assert.ok(!JSON.stringify(rawDisk.settings).includes('unexpectedKey'));
    assert.ok(!JSON.stringify(rawDisk.settings).includes('constructor'));
    console.log('proto/unknown keys are dropped and never reach disk');

    const arrayBody = await patch([1, 2, 3]);
    assert.strictEqual(arrayBody.status, 200);
    assert.strictEqual(arrayBody.data.volume, 0.35);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(arrayBody.data, '0'), false);
    console.log('non-object array bodies are ignored');

    // 7. Store.patchSettings applies the same guard for direct in-process calls.
    const beforeStoreEq = JSON.parse(JSON.stringify(store.data.settings.eq));
    const direct = store.patchSettings(
      JSON.parse('{"volume":"loud","unexpectedKey":true,"__proto__":{"polluted":true},"eq":null}')
    );
    assert.strictEqual(direct.volume, DEFAULT_SETTINGS.volume);
    assert.deepStrictEqual(direct.eq, beforeStoreEq);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(direct, 'unexpectedKey'), false);
    assert.strictEqual(Object.prototype.polluted, undefined);
    assert.strictEqual(direct.polluted, undefined);
    const directWrong = store.patchSettings({
      accent: ['custom'],
      customAccent: ['#86efac'],
      quality: ['saver'],
      downloadDir: `${profile}\0bad`,
      discordActivityType: [3],
      discordPresenceStatus: ['idle'],
      lyricsFontSize: ['large'],
      sidebarWidth: ['wide'],
      eq: { preset: ['Jazz'], gains: [1, 2, 3] },
    });
    assert.strictEqual(directWrong.accent, DEFAULT_SETTINGS.accent);
    assert.strictEqual(directWrong.customAccent, DEFAULT_SETTINGS.customAccent);
    assert.strictEqual(directWrong.quality, DEFAULT_SETTINGS.quality);
    assert.strictEqual(directWrong.downloadDir, DEFAULT_SETTINGS.downloadDir);
    assert.strictEqual(directWrong.discordActivityType, DEFAULT_SETTINGS.discordActivityType);
    assert.strictEqual(directWrong.discordPresenceStatus, DEFAULT_SETTINGS.discordPresenceStatus);
    assert.strictEqual(directWrong.lyricsFontSize, DEFAULT_SETTINGS.lyricsFontSize);
    assert.strictEqual(directWrong.sidebarWidth, DEFAULT_SETTINGS.sidebarWidth);
    assert.strictEqual(directWrong.eq.preset, DEFAULT_SETTINGS.eq.preset);
    assert.deepStrictEqual(directWrong.eq.gains, DEFAULT_SETTINGS.eq.gains);
    const directEq = store.patchSettings({
      eq: { preset: 'jazz', gains: [9, 9, 9, 9, 9, 9, 9, 9, 9, 9] },
    });
    assert.strictEqual(directEq.eq.preset, 'Jazz');
    assert.deepStrictEqual(directEq.eq.gains, Array(10).fill(9));
    assert.strictEqual(directEq.eq.enabled, true);
    assert.strictEqual(directEq.eq.preamp, 12);
    store.patchSettings({ eq: { gains: [1, 2, 3] } });
    assert.deepStrictEqual(store.data.settings.eq.gains, DEFAULT_SETTINGS.eq.gains);
    assert.strictEqual(store.patchSettings(null), store.data.settings);
    console.log('Store.patchSettings whitelists, sanitizes and merges EQ directly');

    console.log('settings patch probe: all checks passed');
  } finally {
    clearTimeout(store.timer);
    store.timer = null;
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
}

main().catch((error) => {
  console.error('settings patch probe failed:', error.stack || error.message);
  process.exitCode = 1;
});
