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

  // Phase A settings: shipped defaults, corrupt fallbacks and valid boundaries.
  const phaseADefaults = {
    kawarpReactive: true,
    kawarpAnimationSpeed: 1,
    kawarpBlurPasses: 8,
    kawarpWarpIntensity: 0.65,
    kawarpAudioReactivity: 0.6,
    kawarpSaturation: 1.5,
    lyricsAutoFollow: true,
    lyricsFontSize: 'medium',
    lyricsFontSizeCustom: null,
    lyricsLineSpacing: 'normal',
    lyricsLineSpacingCustom: null,
    sleepDefaultFadeSeconds: 10,
    sleepDefaultAction: 'pause',
    sleepDefaultWaitTrackEnd: true,
    sleepDefaultCountSkipped: true,
  };
  for (const [key, expected] of Object.entries(phaseADefaults)) {
    assert.deepStrictEqual(
      DEFAULT_SETTINGS[key],
      expected,
      `shipped default for ${key} must be ${JSON.stringify(expected)}`
    );
  }
  console.log('15 Phase A defaults present');

  const corruptPhaseA = sanitizeSettings({
    kawarpReactive: 'yes',
    kawarpAnimationSpeed: 99,
    kawarpBlurPasses: 0,
    kawarpWarpIntensity: -2,
    kawarpAudioReactivity: 'loud',
    kawarpSaturation: 9,
    lyricsAutoFollow: 0,
    lyricsFontSize: 'giant',
    lyricsFontSizeCustom: 99,
    lyricsLineSpacing: 'wide',
    lyricsLineSpacingCustom: 0.2,
    sleepDefaultFadeSeconds: 60,
    sleepDefaultAction: 'hibernate',
    sleepDefaultWaitTrackEnd: 'no',
    sleepDefaultCountSkipped: 'off',
  });
  for (const [key, expected] of Object.entries(phaseADefaults)) {
    assert.deepStrictEqual(
      corruptPhaseA[key],
      expected,
      `invalid ${key} must fall back to the shipped default`
    );
  }
  // Explicit null / empty values are treated as missing.
  const emptyPhaseA = sanitizeSettings({
    kawarpAnimationSpeed: '',
    kawarpBlurPasses: null,
    kawarpWarpIntensity: undefined,
    lyricsFontSizeCustom: '',
    lyricsLineSpacingCustom: null,
    sleepDefaultFadeSeconds: '',
    sleepDefaultAction: null,
  });
  assert.strictEqual(emptyPhaseA.kawarpAnimationSpeed, 1);
  assert.strictEqual(emptyPhaseA.kawarpBlurPasses, 8);
  assert.strictEqual(emptyPhaseA.kawarpWarpIntensity, 0.65);
  assert.strictEqual(emptyPhaseA.lyricsFontSizeCustom, null);
  assert.strictEqual(emptyPhaseA.lyricsLineSpacingCustom, null);
  assert.strictEqual(emptyPhaseA.sleepDefaultFadeSeconds, 10);
  assert.strictEqual(emptyPhaseA.sleepDefaultAction, 'pause');
  console.log('corrupt and empty Phase A values fell back to defaults');

  const phaseALower = sanitizeSettings({
    kawarpReactive: false,
    kawarpAnimationSpeed: 0.2,
    kawarpBlurPasses: 4,
    kawarpWarpIntensity: 0,
    kawarpAudioReactivity: 0,
    kawarpSaturation: 1,
    lyricsAutoFollow: false,
    lyricsFontSize: 'small',
    lyricsFontSizeCustom: 12,
    lyricsLineSpacing: 'compact',
    lyricsLineSpacingCustom: 1,
    sleepDefaultFadeSeconds: 5,
    sleepDefaultAction: 'sleep',
    sleepDefaultWaitTrackEnd: false,
    sleepDefaultCountSkipped: false,
  });
  const phaseAUpper = sanitizeSettings({
    kawarpReactive: true,
    kawarpAnimationSpeed: 2,
    kawarpBlurPasses: 14,
    kawarpWarpIntensity: 1.2,
    kawarpAudioReactivity: 1,
    kawarpSaturation: 2,
    lyricsAutoFollow: true,
    lyricsFontSize: 'large',
    lyricsFontSizeCustom: 28,
    lyricsLineSpacing: 'relaxed',
    lyricsLineSpacingCustom: 2.2,
    sleepDefaultFadeSeconds: 20,
    sleepDefaultAction: 'shutdown',
    sleepDefaultWaitTrackEnd: true,
    sleepDefaultCountSkipped: true,
  });
  assert.deepStrictEqual(
    phaseALower,
    { ...DEFAULT_SETTINGS, ...{
      kawarpReactive: false,
      kawarpAnimationSpeed: 0.2,
      kawarpBlurPasses: 4,
      kawarpWarpIntensity: 0,
      kawarpAudioReactivity: 0,
      kawarpSaturation: 1,
      lyricsAutoFollow: false,
      lyricsFontSize: 'small',
      lyricsFontSizeCustom: 12,
      lyricsLineSpacing: 'compact',
      lyricsLineSpacingCustom: 1,
      sleepDefaultFadeSeconds: 5,
      sleepDefaultAction: 'sleep',
      sleepDefaultWaitTrackEnd: false,
      sleepDefaultCountSkipped: false,
    } }
  );
  assert.deepStrictEqual(
    phaseAUpper,
    { ...DEFAULT_SETTINGS, ...{
      kawarpAnimationSpeed: 2,
      kawarpBlurPasses: 14,
      kawarpWarpIntensity: 1.2,
      kawarpAudioReactivity: 1,
      kawarpSaturation: 2,
      lyricsFontSize: 'large',
      lyricsFontSizeCustom: 28,
      lyricsLineSpacing: 'relaxed',
      lyricsLineSpacingCustom: 2.2,
      sleepDefaultFadeSeconds: 20,
      sleepDefaultAction: 'shutdown',
    } }
  );
  assert.deepStrictEqual(
    sanitizeSettings({ ...phaseALower }),
    phaseALower,
    'sanitizeSettings must be idempotent on valid Phase A settings'
  );
  // Tie-break choices are case-insensitive and trimmed, and integer fields round.
  const phaseANormalized = sanitizeSettings({
    lyricsFontSize: '  LARGE ',
    lyricsLineSpacing: 'Relaxed',
    sleepDefaultAction: ' ShutDown ',
    kawarpBlurPasses: 7.6,
    sleepDefaultFadeSeconds: 12.4,
  });
  assert.strictEqual(phaseANormalized.lyricsFontSize, 'large');
  assert.strictEqual(phaseANormalized.lyricsLineSpacing, 'relaxed');
  assert.strictEqual(phaseANormalized.sleepDefaultAction, 'shutdown');
  assert.strictEqual(phaseANormalized.kawarpBlurPasses, 8);
  assert.strictEqual(phaseANormalized.sleepDefaultFadeSeconds, 12);
  console.log('Phase A valid boundaries, choices and round-trip verified');

  const phaseAImport = importBackup({
    playlists: [],
    liked: [],
    settings: {
      kawarpReactive: false,
      kawarpAnimationSpeed: 1.25,
      kawarpBlurPasses: 12,
      kawarpWarpIntensity: 0.9,
      kawarpAudioReactivity: 0.35,
      kawarpSaturation: 1.8,
      lyricsAutoFollow: false,
      lyricsFontSize: 'large',
      lyricsFontSizeCustom: 22,
      lyricsLineSpacing: 'relaxed',
      lyricsLineSpacingCustom: 1.75,
      sleepDefaultFadeSeconds: 15,
      sleepDefaultAction: 'shutdown',
      sleepDefaultWaitTrackEnd: false,
      sleepDefaultCountSkipped: false,
    },
  });
  assert.deepStrictEqual(phaseAImport.data.settings, {
    ...DEFAULT_SETTINGS,
    kawarpReactive: false,
    kawarpAnimationSpeed: 1.25,
    kawarpBlurPasses: 12,
    kawarpWarpIntensity: 0.9,
    kawarpAudioReactivity: 0.35,
    kawarpSaturation: 1.8,
    lyricsAutoFollow: false,
    lyricsFontSize: 'large',
    lyricsFontSizeCustom: 22,
    lyricsLineSpacing: 'relaxed',
    lyricsLineSpacingCustom: 1.75,
    sleepDefaultFadeSeconds: 15,
    sleepDefaultAction: 'shutdown',
    sleepDefaultWaitTrackEnd: false,
    sleepDefaultCountSkipped: false,
  });
  console.log('Phase A backup import persisted and round-tripped');

  // Phase B settings: defaults, corrupt fallbacks, boundaries, choices and booleans.
  const phaseBDefaults = {
    motionSpeed: 1,
    downloadMaxConcurrent: 2,
    sidebarWidth: 'normal',
    showExplicitBadge: true,
    showTrackNumbers: true,
  };
  for (const [key, expected] of Object.entries(phaseBDefaults)) {
    assert.deepStrictEqual(
      DEFAULT_SETTINGS[key],
      expected,
      `shipped default for ${key} must be ${JSON.stringify(expected)}`
    );
  }
  const corruptPhaseB = sanitizeSettings({
    motionSpeed: 'fast',
    downloadMaxConcurrent: 99,
    sidebarWidth: 'giant',
    showExplicitBadge: 'yes',
    showTrackNumbers: 0,
  });
  for (const [key, expected] of Object.entries(phaseBDefaults)) {
    assert.deepStrictEqual(
      corruptPhaseB[key],
      expected,
      `invalid ${key} must fall back to the shipped default`
    );
  }
  const emptyPhaseB = sanitizeSettings({
    motionSpeed: '',
    downloadMaxConcurrent: null,
    sidebarWidth: null,
    showExplicitBadge: null,
    showTrackNumbers: undefined,
  });
  for (const [key, expected] of Object.entries(phaseBDefaults)) {
    assert.deepStrictEqual(emptyPhaseB[key], expected, `empty ${key} must fall back to default`);
  }
  const outOfRangePhaseB = sanitizeSettings({
    motionSpeed: 0.49,
    downloadMaxConcurrent: 0,
    sidebarWidth: 'WIDE ',
    showExplicitBadge: false,
    showTrackNumbers: false,
  });
  assert.strictEqual(outOfRangePhaseB.motionSpeed, 1, 'motionSpeed below 0.5 must fall back');
  assert.strictEqual(outOfRangePhaseB.downloadMaxConcurrent, 2, '0 concurrency must fall back');
  assert.strictEqual(outOfRangePhaseB.sidebarWidth, 'wide', 'sidebar choice must trim/lowercase');
  assert.strictEqual(outOfRangePhaseB.showExplicitBadge, false, 'real false badge value must survive');
  assert.strictEqual(outOfRangePhaseB.showTrackNumbers, false, 'real false track numbers must survive');

  const phaseBLower = sanitizeSettings({
    motionSpeed: 0.5,
    downloadMaxConcurrent: 1,
    sidebarWidth: 'slim',
    showExplicitBadge: false,
    showTrackNumbers: false,
  });
  assert.strictEqual(phaseBLower.motionSpeed, 0.5);
  assert.strictEqual(phaseBLower.downloadMaxConcurrent, 1);
  assert.strictEqual(phaseBLower.sidebarWidth, 'slim');
  const phaseBUpper = sanitizeSettings({
    motionSpeed: 2,
    downloadMaxConcurrent: 10,
    sidebarWidth: ' WIDE ',
    showExplicitBadge: true,
    showTrackNumbers: true,
  });
  assert.strictEqual(phaseBUpper.motionSpeed, 2);
  assert.strictEqual(phaseBUpper.downloadMaxConcurrent, 10);
  assert.strictEqual(phaseBUpper.sidebarWidth, 'wide');
  const phaseBRounding = sanitizeSettings({ downloadMaxConcurrent: 4.6, motionSpeed: '1.25' });
  assert.strictEqual(phaseBRounding.downloadMaxConcurrent, 5, 'int concurrency must round');
  assert.strictEqual(phaseBRounding.motionSpeed, 1.25, 'numeric string speed must survive');
  const phaseBOutOfRangeHigh = sanitizeSettings({
    motionSpeed: 2.01,
    downloadMaxConcurrent: 11,
  });
  assert.strictEqual(phaseBOutOfRangeHigh.motionSpeed, 1, 'motionSpeed above 2 must fall back');
  assert.strictEqual(phaseBOutOfRangeHigh.downloadMaxConcurrent, 2, 'concurrency above 10 must fall back');
  assert.deepStrictEqual(
    sanitizeSettings({ ...phaseBLower }),
    phaseBLower,
    'sanitizeSettings must be idempotent on valid Phase B settings'
  );
  console.log('Phase B defaults, corrupt fallbacks, boundaries and boolean strictness verified');

  const phaseBImport = importBackup({
    playlists: [],
    liked: [],
    settings: {
      motionSpeed: 0.65,
      downloadMaxConcurrent: 8,
      sidebarWidth: 'wide',
      showExplicitBadge: false,
      showTrackNumbers: false,
    },
  });
  assert.deepStrictEqual(phaseBImport.data.settings, {
    ...DEFAULT_SETTINGS,
    motionSpeed: 0.65,
    downloadMaxConcurrent: 8,
    sidebarWidth: 'wide',
    showExplicitBadge: false,
    showTrackNumbers: false,
  });
  console.log('Phase B backup import persisted and round-tripped');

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
