'use strict';

// Account session probe. Uses a mock DPAPI-compatible safeStorage so it can
// run in plain Node (no Electron) and cover encryption, corruption, restart,
// UA persistence and the Linux basic_text refusal.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  AccountStore,
  normalizeSession,
  normalizeDataSyncId,
  hasMinimumCookies,
} = require('../lib/account');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-probe-'));
const key = crypto.randomBytes(32);

function mockSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (text) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    decryptString: (buffer) => {
      const iv = buffer.subarray(0, 12);
      const tag = buffer.subarray(12, 28);
      const encrypted = buffer.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    },
  };
}

function session(overrides = {}) {
  return {
    cookie:
      'SAPISID=sapisid-value; SID=sid-value; HSID=hsid-value; SSID=ssid-value; APISID=apisid-value',
    visitorData: 'visitor-data-value',
    dataSyncId: 'sync-page||sync-user',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) JustBeatProbe/1.0',
    accountName: 'Probe Account',
    accountEmail: 'probe@example.com',
    accountChannelHandle: '@probe',
    savedAt: 1700000000000,
    ...overrides,
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function expectThrow(fn, pattern, label) {
  try {
    fn();
  } catch (error) {
    assert(pattern.test(error.message), `${label}: unexpected message "${error.message}"`);
    return;
  }
  throw new Error(`${label}: expected a throw`);
}

async function main() {
  console.log('dir:', dir);

  const store = new AccountStore({ dir, safeStorage: mockSafeStorage(), platform: 'win32' });
  const saved = store.saveSession(session());
  assert(saved.signedIn === true, 'saveSession did not report signed in');
  assert(saved.name === 'Probe Account', 'saveSession returned the wrong name');
  assert(!('cookie' in saved) && !('visitorData' in saved), 'public info leaked secrets');

  const file = path.join(dir, 'account.bin');
  assert(fs.existsSync(file), 'account.bin was not written');
  const raw = fs.readFileSync(file);
  const rawText = raw.toString('latin1');
  assert(!rawText.includes('SAPISID'), 'encrypted file contains the cookie');
  assert(!rawText.includes('probe@example.com'), 'encrypted file contains the email');
  assert(!rawText.includes('Mozilla/5.0'), 'encrypted file contains the user agent');
  console.log('encrypted file:', raw.length, 'bytes, no plaintext secrets');

  const loaded = store.loadSession();
  assert(loaded.cookie === session().cookie, 'cookie did not round-trip');
  assert(loaded.userAgent === session().userAgent, 'user agent did not round-trip');
  assert(loaded.dataSyncId === 'sync-page', 'DATASYNC_ID was not normalized on save');
  assert(loaded.savedAt === 1700000000000, 'timestamp did not round-trip');
  console.log('save/load round-trip: ok; UA persisted:', loaded.userAgent);

  const restarted = new AccountStore({ dir, safeStorage: mockSafeStorage(), platform: 'win32' });
  assert(restarted.isLoggedIn(), 'a fresh store could not load the saved session after restart');
  assert(restarted.getAccountInfo().email === 'probe@example.com', 'restart lost account identity');
  console.log('restart persistence: ok');

  const noSapisid = session({ cookie: 'SID=a; HSID=b; SSID=c; APISID=d' });
  expectThrow(() => normalizeSession(noSapisid), /incomplete/, 'missing SAPISID');
  const secureVariant = session({
    cookie: 'SAPISID=a; SID=b; HSID=c; SSID=d; __Secure-3PAPISID=e',
  });
  assert(normalizeSession(secureVariant).cookie.includes('__Secure-3PAPISID'), 'secure PAPISID variant failed');
  assert(hasMinimumCookies(['SAPISID', 'SID', 'HSID', 'SSID', '__Secure-1PAPISID']), 'minimum cookie check failed');
  console.log('cookie validation: ok');

  assert(normalizeDataSyncId('page-id||user-id') === 'page-id', 'normalizeDataSyncId split failed');
  assert(normalizeDataSyncId('page-id') === 'page-id', 'normalizeDataSyncId passthrough failed');
  expectThrow(() => normalizeSession(session({ visitorData: '' })), /Visitor data/, 'missing visitor data');
  expectThrow(() => normalizeSession(session({ dataSyncId: '' })), /DataSync ID/, 'missing data sync id');
  expectThrow(() => normalizeSession(session({ userAgent: '' })), /User agent/, 'missing user agent');
  expectThrow(() => normalizeSession(session({ accountEmail: '' })), /email/, 'missing email');
  expectThrow(() => normalizeSession(session({ savedAt: 0 })), /timestamp/, 'missing timestamp');
  console.log('required field validation: ok');

  fs.writeFileSync(file, Buffer.from('not-an-encrypted-session'));
  const corrupt = new AccountStore({ dir, safeStorage: mockSafeStorage(), platform: 'win32' });
  assert(corrupt.loadSession() === null, 'corrupt session did not return null');
  assert(!fs.existsSync(file), 'corrupt account.bin was not deleted');
  console.log('corrupt session cleanup: ok');

  const unavailable = new AccountStore({
    dir: path.join(dir, 'unavailable'),
    safeStorage: mockSafeStorage({ available: false }),
    platform: 'win32',
  });
  expectThrow(() => unavailable.saveSession(session()), /unavailable/i, 'safeStorage unavailable');
  assert(!fs.existsSync(path.join(dir, 'unavailable', 'account.bin')), 'unavailable backend wrote a file');

  const basic = new AccountStore({
    dir: path.join(dir, 'basic'),
    safeStorage: mockSafeStorage({ backend: 'basic_text' }),
    platform: 'linux',
  });
  expectThrow(() => basic.saveSession(session()), /plain-text/, 'Linux basic_text backend');
  assert(!fs.existsSync(path.join(dir, 'basic', 'account.bin')), 'basic_text backend wrote a file');
  console.log('safeStorage refusal: unavailable and Linux basic_text both blocked');

  const normalLinux = new AccountStore({
    dir: path.join(dir, 'linux-ok'),
    safeStorage: mockSafeStorage({ backend: 'gnome_libsecret' }),
    platform: 'linux',
  });
  assert(normalLinux.saveSession(session()).signedIn, 'Linux with a real keyring was refused');
  console.log('Linux keyring backend: accepted');

  console.log('account session probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('account session probe failed:', error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
  });
