'use strict';

// Unit probe for the shell:openPath allowlist (S-3). Only the exact download
// folder and known app data folders may be opened, and executables are always
// rejected. No shell or Electron call is made.

const assert = require('assert');
const path = require('path');
const { resolveAllowedOpenPath, isExecutablePath } = require('../lib/pathguard');

const downloadDir = path.resolve('C:\\Users\\Probe\\Music\\Just Beat');
const userData = path.resolve('C:\\Users\\Probe\\AppData\\Roaming\\Just Beat');
const allowed = [downloadDir, userData];

function rejected(target) {
  return resolveAllowedOpenPath(target, allowed) === '';
}

function main() {
  // Exact folder matches survive normalization.
  assert.strictEqual(resolveAllowedOpenPath(downloadDir, allowed), downloadDir);
  assert.strictEqual(resolveAllowedOpenPath(`${downloadDir}${path.sep}`, allowed), downloadDir);
  assert.strictEqual(resolveAllowedOpenPath(userData, allowed), userData);
  if (process.platform === 'win32') {
    assert.strictEqual(
      resolveAllowedOpenPath(downloadDir.toUpperCase(), allowed).toLowerCase(),
      downloadDir.toLowerCase(),
      'Windows paths compare case-insensitively'
    );
  }

  // Executables are refused even inside an allowed folder.
  assert.strictEqual(isExecutablePath('Setup.EXE'), true);
  assert.ok(rejected(path.join(downloadDir, 'setup.exe')));
  assert.ok(rejected(path.join(downloadDir, 'song.mp3.js')));
  assert.ok(rejected(path.join(userData, 'update.msi')));
  assert.ok(rejected(path.join(downloadDir, 'shortcut.lnk')));

  // Anything outside the exact folders is refused.
  assert.ok(rejected(path.join(downloadDir, '..', 'Secret.txt')));
  assert.ok(rejected(`${downloadDir} Evil`));
  assert.ok(rejected(path.join(downloadDir, 'song.m4a')));
  assert.ok(rejected(path.join(userData, '..', 'Other App')));
  assert.ok(rejected('C:\\Windows\\System32\\drivers\\etc\\hosts'));
  assert.ok(rejected('\\\\server\\share\\music'));
  assert.ok(rejected(''));
  assert.ok(rejected('   '));
  assert.ok(rejected(null));
  assert.ok(rejected(42));

  // A relative path resolves against the working directory, never the allowed
  // folder.
  assert.ok(rejected('song.m4a'));

  console.log('open path probe: all checks passed');
}

main();
