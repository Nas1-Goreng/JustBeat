'use strict';

// Proves a hand-edited or corrupt backup cannot inject settings: unknown keys
// are dropped, wrong types fall back to the shipped default, numeric ranges are
// enforced and EQ gains stay exactly ten finite numbers. Uses the real
// lib/store.js sanitizer and Store loader; no server or network.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store, DEFAULT_SETTINGS, sanitizeSettings } = require('../lib/store');

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-settings-'));

function importBackup(data) {
  // Mirrors app:import-data: sanitize, write atomically, then Store.reload().
  const file = path.join(profile, 'library.json');
  const sanitized = { ...data, settings: sanitizeSettings(data.settings) };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  const store = new Store(file);
  store.reload();
  return store;
}

function main() {
  console.log('profile:', profile);

  const bad = importBackup({
    playlists: [],
    liked: [],
    settings: {
      volume: 'loud',
      playbackRate: 999,
      accent: 'neon',
      customAccent: 'red',
      quality: 'ultra',
      downloadDir: 42,
      eq: { enabled: 'yes', preset: 'Nope', preamp: 99, gains: [1, 2, 3] },
      imageCacheLimit: 'huge',
      songCacheLimit: 1e9,
      allowAgeRestricted: 'false',
      discordActivityType: 9,
      discordPresenceStatus: 'invisible',
      discordDetailsSource: 'bogus',
      unexpectedKey: true,
    },
  });
  const settings = bad.data.settings;

  assert.strictEqual(settings.volume, DEFAULT_SETTINGS.volume, 'volume must fall back');
  assert.strictEqual(settings.playbackRate, DEFAULT_SETTINGS.playbackRate, 'rate must fall back');
  assert.strictEqual(settings.accent, DEFAULT_SETTINGS.accent);
  assert.strictEqual(settings.customAccent, DEFAULT_SETTINGS.customAccent);
  assert.strictEqual(settings.quality, DEFAULT_SETTINGS.quality);
  assert.strictEqual(settings.downloadDir, DEFAULT_SETTINGS.downloadDir);
  assert.strictEqual(settings.eq.enabled, DEFAULT_SETTINGS.eq.enabled);
  assert.strictEqual(settings.eq.preset, DEFAULT_SETTINGS.eq.preset);
  assert.strictEqual(settings.eq.preamp, DEFAULT_SETTINGS.eq.preamp);
  assert.deepStrictEqual(settings.eq.gains, DEFAULT_SETTINGS.eq.gains);
  assert.strictEqual(settings.imageCacheLimit, DEFAULT_SETTINGS.imageCacheLimit);
  assert.strictEqual(settings.songCacheLimit, DEFAULT_SETTINGS.songCacheLimit);
  assert.strictEqual(settings.allowAgeRestricted, DEFAULT_SETTINGS.allowAgeRestricted);
  assert.strictEqual(settings.discordActivityType, DEFAULT_SETTINGS.discordActivityType);
  assert.strictEqual(settings.discordPresenceStatus, 'online');
  assert.strictEqual(settings.discordDetailsSource, DEFAULT_SETTINGS.discordDetailsSource);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(settings, 'unexpectedKey'), false);
  assert.strictEqual(settings.eq.gains.length, 10, 'EQ must always have ten bands');
  console.log('corrupt import fell back to defaults without unknown keys');

  const partial = sanitizeSettings({ volume: 0.3, playbackRate: 999 });
  assert.strictEqual(partial.volume, 0.3, 'a valid value must survive');
  assert.strictEqual(partial.playbackRate, 1, 'an out-of-range value must use the default');
  const edges = sanitizeSettings({
    volume: 0,
    playbackRate: 0.5,
    muted: true,
    normalize: true,
    eq: { enabled: true, preset: 'Bass boost', preamp: -12, gains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
    imageCacheLimit: 0,
    songCacheLimit: -1,
    discordActivityType: 5,
    discordPresenceStatus: 'dnd',
    discordSmallImage: 'artist',
  });
  assert.strictEqual(edges.volume, 0);
  assert.strictEqual(edges.playbackRate, 0.5);
  assert.strictEqual(edges.muted, true);
  assert.strictEqual(edges.normalize, true);
  assert.strictEqual(edges.eq.enabled, true);
  assert.strictEqual(edges.eq.preset, 'Bass boost');
  assert.strictEqual(edges.eq.preamp, -12);
  assert.deepStrictEqual(edges.eq.gains, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.strictEqual(edges.imageCacheLimit, 0);
  assert.strictEqual(edges.songCacheLimit, -1);
  assert.strictEqual(edges.discordActivityType, 5);
  assert.strictEqual(edges.discordPresenceStatus, 'dnd');
  assert.strictEqual(edges.discordSmallImage, 'artist');
  console.log('valid boundary values survived');

  const customPreset = sanitizeSettings({ eq: { preset: 'Custom', gains: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0] } });
  assert.strictEqual(customPreset.eq.preset, 'Custom', 'the app-owned Custom preset must survive');
  console.log('Custom EQ preset preserved');

  const tooManyGains = sanitizeSettings({ eq: { gains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] } });
  assert.deepStrictEqual(
    tooManyGains.eq.gains,
    DEFAULT_SETTINGS.eq.gains,
    'an EQ array that is not exactly ten bands must reset'
  );
  const mixedGains = sanitizeSettings({
    eq: { gains: [1, 'loud', 3, 4, 5, 6, 7, 8, '9', 10] },
  });
  assert.strictEqual(mixedGains.eq.gains.length, 10);
  assert.strictEqual(mixedGains.eq.gains[0], 1);
  assert.strictEqual(mixedGains.eq.gains[1], 0, 'a non-numeric band must be silent');
  assert.strictEqual(mixedGains.eq.gains[8], 9, 'numeric strings count as numbers');
  console.log('EQ band count and per-band fallback enforced');

  const fresh = sanitizeSettings(null);
  fresh.eq.gains[0] = 99;
  assert.strictEqual(sanitizeSettings(undefined).eq.gains[0], 0, 'defaults must not be shared');
  console.log('defaults are a fresh copy');

  // The live library file now holds only the sanitized settings.
  const raw = JSON.parse(fs.readFileSync(path.join(profile, 'library.json'), 'utf8'));
  assert.strictEqual(raw.settings.volume, DEFAULT_SETTINGS.volume);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(raw.settings, 'unexpectedKey'), false);
  console.log('imported file was written with sanitized settings');

  console.log('store settings probe: all checks passed');
}

try {
  main();
} catch (error) {
  console.error('store settings probe failed:', error.message);
  process.exitCode = 1;
} finally {
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}
