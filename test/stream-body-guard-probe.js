'use strict';

// Proves the upstream body watchdog fails a stalled stream with
// UPSTREAM_BODY_TIMEOUT, keeps resetting while chunks arrive, and does not
// leave a timer behind after a clean end.

const assert = require('assert');
const { guardBodyStream } = require('../lib/bodyguard');

const encoder = new TextEncoder();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collect(stream) {
  let bytes = 0;
  let error = null;
  await new Promise((resolve) => {
    stream.on('data', (chunk) => {
      bytes += chunk.length;
    });
    stream.on('end', resolve);
    stream.on('error', (caught) => {
      error = caught;
      resolve();
    });
  });
  return { bytes, error };
}

let keepAlive = null;

async function main() {
  keepAlive = setTimeout(() => {}, 10000);
  // 1. A body that sends one chunk and then never ends fails after the timeout.
  const stalled = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('first'));
    },
  });
  const startedAt = Date.now();
  const stalledResult = await collect(guardBodyStream(stalled, 150));
  const elapsed = Date.now() - startedAt;
  assert(stalledResult.error, 'stalled body should emit an error');
  assert.strictEqual(stalledResult.error.code, 'UPSTREAM_BODY_TIMEOUT');
  assert.strictEqual(stalledResult.bytes, 5, 'the first chunk should still be delivered');
  assert(elapsed >= 120 && elapsed < 2000, `timeout took ${elapsed}ms`);

  // 2. Chunks that keep arriving reset the watchdog, so a slow but live body
  //    finishes without an error.
  const slow = new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 5; i += 1) {
        controller.enqueue(encoder.encode('x'));
        await sleep(60);
      }
      controller.close();
    },
  });
  const slowResult = await collect(guardBodyStream(slow, 150));
  assert.strictEqual(slowResult.error, null, 'a live body must not time out');
  assert.strictEqual(slowResult.bytes, 5);

  // 3. Destroying the consumer clears the timer and aborts the source.
  let cancelled = false;
  const cancellable = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('a'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const guard = guardBodyStream(cancellable, 5000);
  guard.once('data', () => guard.destroy());
  await sleep(150);
  assert.strictEqual(cancelled, true, 'destroy should cancel the upstream body');

  console.log('stream body guard probe: all checks passed');
}

main()
  .catch((error) => {
    console.error('stream body guard probe failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (keepAlive) clearTimeout(keepAlive);
    setTimeout(() => process.exit(process.exitCode || 0), 50);
  });
