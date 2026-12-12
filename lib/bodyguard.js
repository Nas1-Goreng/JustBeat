'use strict';

const { Readable, Transform } = require('stream');

const BODY_IDLE_TIMEOUT_MS = 15000;

// Wrap an upstream response body so a stall after the headers cannot hang a
// stream, a cache writer or a prefetch forever. Each chunk re-arms a 15 second
// watchdog; the first timeout destroys both ends with UPSTREAM_BODY_TIMEOUT.
// A Transform is used instead of a plain 'data' listener because switching the
// source to flowing mode would bypass the consumer's backpressure.
function guardBodyStream(body, timeoutMs = BODY_IDLE_TIMEOUT_MS) {
  if (!body) {
    throw Object.assign(new Error('Upstream body is missing'), {
      code: 'UPSTREAM_BODY_MISSING',
    });
  }
  const source = Readable.fromWeb(body);
  const guard = new Transform({
    transform(chunk, _encoding, callback) {
      arm();
      callback(null, chunk);
    },
  });
  let timer = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function arm() {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      const error = new Error('Upstream body timed out');
      error.code = 'UPSTREAM_BODY_TIMEOUT';
      source.destroy(error);
      guard.destroy(error);
    }, timeoutMs);
    timer.unref?.();
  }

  source.on('error', (error) => {
    clearTimer();
    guard.destroy(error);
  });
  // Keep a local error listener so a timed-out body cannot crash the process
  // before the consumer attaches its own handler. Additional listeners still
  // receive the error.
  guard.on('error', clearTimer);
  guard.on('end', clearTimer);
  guard.on('close', () => {
    clearTimer();
    source.destroy();
  });
  arm();
  source.pipe(guard);
  return guard;
}

module.exports = { guardBodyStream, BODY_IDLE_TIMEOUT_MS };
