'use strict';

// Proves a Discord handshake that finishes after logout (or after a new login)
// cannot publish a client for the old token. The Gateway and RPC transports are
// stubbed; no socket, token or network request is real.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const instances = [];
let fetchCalls = 0;

class FakeGateway {
  constructor() {
    this.ready = false;
    this.closed = null;
    this.token = '';
    this._resolve = null;
    this._reject = null;
    instances.push(this);
  }

  connect(token) {
    this.token = token;
    this.connectCalled = true;
    return new Promise((resolve, reject) => {
      this._resolve = () => {
        this.ready = true;
        resolve();
      };
      this._reject = reject;
    });
  }

  isReady() {
    return this.ready;
  }

  sendPresence() {
    return true;
  }

  close(code, reason) {
    this.closed = { code, reason };
    this.ready = false;
  }
}

class FakeAssetResolver {
  constructor() {}
  clear() {}
}

const fakeGatewayModule = {
  DiscordGateway: FakeGateway,
  DiscordAssetResolver: FakeAssetResolver,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === './discord-gateway' && parent?.filename.endsWith(`lib${path.sep}discord.js`)) {
    return fakeGatewayModule;
  }
  if (request === '@xhayper/discord-rpc') {
    return {
      Client: class {
        async connect() {}
        async destroy() {}
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { DiscordManager } = require('../lib/discord');

global.fetch = async () => {
  fetchCalls += 1;
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-discord-epoch-'));
const session = (token) => ({
  accessToken: token,
  refreshToken: 'refresh-token',
  tokenType: 'Bearer',
  scope: 'openid identify sdk.social_layer_presence rpc',
  expiresAt: Date.now() + 3600_000,
  savedAt: Date.now(),
});

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate, label) {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${label}`);
}

const manager = new DiscordManager({
  dir,
  getSettings: () => ({ discordRpcEnabled: true }),
  logger: { info() {}, warn() {}, error() {} },
});

async function main() {
  manager.session = session('old-token');
  const oldPromise = manager.connectGateway();
  oldPromise.catch(() => {});
  await waitFor(() => instances.length === 1 && instances[0].connectCalled, 'old handshake');
  const oldGateway = instances[0];
  assert.strictEqual(oldGateway.token, 'old-token');

  await manager.logout();
  assert.strictEqual(manager.session, null, 'logout should clear the session');
  assert.strictEqual(manager.gateway, null, 'logout should leave no gateway');

  // A new login starts a second handshake before the first one resolves.
  manager.session = session('new-token');
  const newPromise = manager.connectGateway();
  await waitFor(() => instances.length === 2 && instances[1].connectCalled, 'new handshake');
  const newGateway = instances[1];
  assert.strictEqual(newGateway.token, 'new-token');
  newGateway._resolve();
  await newPromise;
  assert.strictEqual(manager.gateway, newGateway, 'the new gateway should be published');
  assert.strictEqual(manager.gatewayToken, 'new-token');

  // The old handshake resolves last and must be discarded, not published.
  oldGateway._resolve();
  let superseded = null;
  try {
    await oldPromise;
  } catch (error) {
    superseded = error;
  }
  await waitFor(() => oldGateway.closed, 'old gateway close');
  assert(superseded, 'the old connect should reject');
  assert.strictEqual(superseded.code, 'SUPERSEDED', `unexpected code: ${superseded.code}`);
  assert.strictEqual(manager.gateway, newGateway, 'the old handshake must not replace the new gateway');
  assert.strictEqual(manager.gatewayToken, 'new-token');
  assert.strictEqual(oldGateway.closed.code, 1000);

  // Logout while the new handshake is already published still tears it down.
  await manager.logout();
  assert.strictEqual(manager.gateway, null);
  assert.strictEqual(manager.session, null);
  assert.strictEqual(manager.connectionEpoch >= 2, true);

  console.log('discord epoch probe: all checks passed');
  console.log('revoke fetches (mocked):', fetchCalls);
}

main()
  .catch((error) => {
    console.error('discord epoch probe failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await manager.shutdown();
    } catch {
      // The probe may already have torn everything down.
    }
    Module._load = originalLoad;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort.
    }
    setTimeout(() => process.exit(process.exitCode || 0), 50);
  });
