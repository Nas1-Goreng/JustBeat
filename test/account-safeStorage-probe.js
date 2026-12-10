'use strict';

// Real Electron safeStorage probe: writes and reloads account.bin through the
// production AccountStore using the actual OS keychain/DPAPI backend.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, safeStorage } = require('electron');
const account = require('../lib/account');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-account-dpapi-'));

const session = {
  cookie:
    'SAPISID=sapisid-value; SID=sid-value; HSID=hsid-value; SSID=ssid-value; APISID=apisid-value',
  visitorData: 'visitor-data-value',
  dataSyncId: 'sync-page||sync-user',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) JustBeatSafeStorageProbe/1.0',
  accountName: 'Probe Account',
  accountEmail: 'probe@example.com',
  accountChannelHandle: '@probe',
  savedAt: Date.now(),
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

app.whenReady().then(() => {
  console.log('dir:', dir);
  console.log('platform:', process.platform);
  console.log(
    'storage backend:',
    typeof safeStorage.getSelectedStorageBackend === 'function'
      ? safeStorage.getSelectedStorageBackend()
      : '(not exposed on this platform)'
  );
  console.log('encryption available:', safeStorage.isEncryptionAvailable());

  account.init({ dir, safeStorage });
  const saved = account.saveSession(session);
  assert(saved.signedIn === true, 'saveSession failed');

  const file = path.join(dir, 'account.bin');
  assert(fs.existsSync(file), 'account.bin was not written');
  const raw = fs.readFileSync(file);
  const rawText = raw.toString('latin1');
  for (const secret of ['SAPISID', 'visitor-data-value', 'sync-page', 'probe@example.com', 'Mozilla/5.0']) {
    assert(!rawText.includes(secret), `account.bin contains plaintext ${secret}`);
  }
  console.log('account.bin:', raw.length, 'bytes, encrypted at rest');

  const restarted = new account.AccountStore({ dir, safeStorage });
  const loaded = restarted.loadSession();
  assert(loaded?.accountEmail === 'probe@example.com', 'reload lost the email');
  assert(loaded?.userAgent === session.userAgent, 'reload lost the user agent');
  assert(loaded?.dataSyncId === 'sync-page', 'reload did not normalize the data sync id');
  console.log('decrypt after restart: identity, UA and normalized dataSyncId intact');

  restarted.clearSession();
  assert(!fs.existsSync(file), 'clearSession left account.bin');
  console.log('clearSession: account.bin removed');
  console.log('account safeStorage probe: all checks passed');
  app.exit(0);
}).catch((error) => {
  console.error('account safeStorage probe failed:', error.stack || error.message);
  app.exit(1);
}).finally(() => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
});
