import { state, on, emit } from './state.js';
import * as player from './player.js';

const MODES = new Set(['time', 'tracks', 'queue-end']);
const ACTIONS = new Set(['pause', 'sleep', 'shutdown']);
const POWER_COUNTDOWN_SECONDS = 10;
// One tick drives the countdown, the wait-for-track-end phase, the fade and the
// power countdown. A single clock is the only thing that can fire, so a lost
// event can never leave the audio playing after the timer.
const TICK_MS = 250;

const DEFAULTS = Object.freeze({
  mode: 'time',
  minutes: 30,
  tracks: 5,
  action: 'pause',
  waitForTrackEnd: true,
  fadeOut: true,
  fadeOutSeconds: 10,
  countSkipped: true,
});

let lastConfig = { ...DEFAULTS };
let session = null;
// A queued `ended` event can arrive just after the stop completed and cleared
// the session. Automatic advance stays blockable for a moment so the next
// queue track cannot start behind a paused player.
let suppressAutoAdvanceUntil = 0;

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeConfig(input = {}) {
  const merged = { ...lastConfig, ...input };
  return {
    mode: MODES.has(merged.mode) ? merged.mode : DEFAULTS.mode,
    minutes: clampInt(merged.minutes, 1, 480, DEFAULTS.minutes),
    tracks: clampInt(merged.tracks, 1, 100, DEFAULTS.tracks),
    action: ACTIONS.has(merged.action) ? merged.action : DEFAULTS.action,
    waitForTrackEnd: merged.waitForTrackEnd !== false,
    fadeOut: merged.fadeOut !== false,
    fadeOutSeconds: clampInt(merged.fadeOutSeconds, 5, 20, DEFAULTS.fadeOutSeconds),
    countSkipped: merged.countSkipped !== false,
  };
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatRemaining(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(rest)}`;
  }
  return `${minutes}:${pad2(rest)}`;
}

function formatBarRemaining(totalSeconds) {
  const seconds = Math.max(0, Math.ceil(Number(totalSeconds) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(rest)}`;
  }
  return `${pad2(minutes)}:${pad2(rest)}`;
}

function actionLabel(action) {
  if (action === 'sleep') return 'Sleep PC';
  if (action === 'shutdown') return 'Shut down PC';
  return 'Pause playback';
}

function log(message, detail = '') {
  const suffix = detail ? ` ${detail}` : '';
  console.log(`[SleepTimer] ${message}${suffix}`);
}

function emitChanged() {
  emit('sleep:changed', getSleepSnapshot());
}

function audioIsPlaying() {
  const audio = player.audio;
  return Boolean(audio) && !audio.paused && !audio.ended;
}

// Seconds of wall-clock playback left on the current track, or 0 when the
// duration is unknown (live/stream before metadata).
function currentTrackRemainingSeconds(audio = player.audio) {
  const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  if (!total) return 0;
  const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const rate = Number.isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1;
  return Math.max(0, (total - position) / rate);
}

// The queue ends after the current entry. A detached current track (removed
// from the queue while playing) is followed by the entry at `index`, so only
// `index >= queue.length` counts as the end for it.
function queueEndReached() {
  const { queue, index, detachedCurrent } = state.player;
  if (!queue.length) return true;
  return detachedCurrent ? index >= queue.length : index >= queue.length - 1;
}

function clearTick() {
  if (!session) return;
  clearInterval(session.tickTimer);
  session.tickTimer = null;
}

function restoreFadeVolume(ending) {
  if (!ending || !ending.volumeRestorePending) return;
  ending.volumeRestorePending = false;
  if (!Number.isFinite(ending.baseVolume)) return;
  player.setFadeVolume(ending.baseVolume);
}

function stopSession(notifyCancel = false) {
  if (!session) return null;
  const ending = session;
  clearTick();
  const wasFading = ending.phase === 'fading' && ending.volumeRestorePending;
  restoreFadeVolume(ending);
  if (wasFading) log('Cancelled fade. Restoring volume.');
  session = null;
  emitChanged();
  if (notifyCancel && ending.phase === 'power-countdown') {
    emit('sleep:cancelled', { action: ending.config.action, power: true });
  }
  return ending;
}

function finishPlayback() {
  if (!session || session.finishing) return;
  if (session.phase === 'power-countdown') return;
  session.finishing = true;
  const ending = session;
  const action = ending.config.action;
  suppressAutoAdvanceUntil = Date.now() + 3000;
  if (ending.volumeRestorePending) {
    log('Fade complete. Restoring volume.');
  }
  player.pause();
  restoreFadeVolume(ending);
  log('Paused');
  if (action === 'pause') {
    stopSession();
    emit('sleep:done', {
      message: 'Sleep timer finished. Playback paused.',
      kind: 'success',
    });
    return;
  }
  startPowerCountdown();
}

function startFadeOrFinish(preemptive = '') {
  if (!session || session.finishing) return;
  if (session.phase === 'power-countdown') return;
  const audio = player.audio;
  const configured = session.config.fadeOut
    ? Math.max(1, Number(session.config.fadeOutSeconds) || 10)
    : 0;
  const baseVolume = player.getVolume();
  if (!configured || audio.paused || audio.ended) {
    finishPlayback();
    return;
  }
  // Compress the fade into the time left on the current track so a track that
  // ends sooner than the configured fade (Finish current song, the final counted
  // track, the last queue entry, or a timer that expires near the end) still
  // fades all the way down instead of cutting off partway. Stop half a second
  // early so the player pauses before the queue advances.
  let seconds = configured;
  const remaining = currentTrackRemainingSeconds(audio);
  if (remaining > 0) {
    const compress = Math.round((remaining - 0.5) * 100) / 100;
    seconds = Math.max(1, Math.min(configured, compress));
  }
  session.baseVolume = baseVolume;
  session.fadeSeconds = seconds;
  session.volumeRestorePending = true;
  session.phase = 'fading';
  session.preemptiveFade = preemptive;
  session.fadeStartedAt = Date.now();
  session.lastFadeStep = null;
  log('Fading out', `(${seconds}s)`);
  emitChanged();
  applyFade();
}

function applyFade() {
  if (!session || session.phase !== 'fading') return;
  const seconds = Math.max(1, Number(session.fadeSeconds) || session.config.fadeOutSeconds);
  const ratio = Math.min(1, (Date.now() - session.fadeStartedAt) / (seconds * 1000));
  const next = Math.max(0, session.baseVolume * (1 - ratio));
  const step = Number(next.toFixed(2));
  if (step !== session.lastFadeStep) {
    session.lastFadeStep = step;
    log(`Fading volume step: ${step.toFixed(2)}`);
  }
  player.setFadeVolume(next);
  if (ratio >= 1) finishPlayback();
}

function cancelQueueEndFadeIfExtended() {
  if (
    !session ||
    session.phase !== 'fading' ||
    session.preemptiveFade !== 'queue-end' ||
    session.config.mode !== 'queue-end' ||
    queueEndReached()
  ) {
    return false;
  }
  restoreFadeVolume(session);
  session.phase = 'active';
  session.preemptiveFade = '';
  session.fadeStartedAt = 0;
  session.fadeSeconds = 0;
  session.lastFadeStep = null;
  log('Queue extended. Cancelled fade. Restoring volume.');
  emitChanged();
  return true;
}

function startPowerCountdown() {
  if (!session) return;
  session.phase = 'power-countdown';
  session.powerSeconds = POWER_COUNTDOWN_SECONDS;
  session.powerEndsAt = Date.now() + POWER_COUNTDOWN_SECONDS * 1000;
  log('Power countdown', `(${session.config.action})`);
  emitChanged();
  emit('sleep:countdown', {
    seconds: POWER_COUNTDOWN_SECONDS,
    action: session.config.action,
  });
}

function firePowerAction() {
  if (!session) return;
  const action = session.config.action;
  clearTick();
  session = null;
  emitChanged();
  emit('sleep:countdown-end', { action });
  const pending = window.desktop?.systemPower?.(action);
  Promise.resolve(pending)
    .then((result) => {
      if (result?.ok === false) {
        emit('sleep:done', {
          message: 'Could not run the system power action.',
          kind: 'error',
        });
        return;
      }
      const label = action === 'shutdown' ? 'Shutdown' : 'Sleep';
      if (result?.mocked) {
        emit('sleep:done', {
          message: `${label} simulated (mock build).`,
          kind: 'info',
        });
        return;
      }
      emit('sleep:done', {
        message: `${label} requested.`,
        kind: 'success',
      });
    })
    .catch(() => {
      emit('sleep:done', {
        message: 'Could not run the system power action.',
        kind: 'error',
      });
    });
}

function beginStop(reason = '', preemptive = '') {
  if (!session || session.phase !== 'active') return;
  log('Trigger hit', reason ? `(${reason})` : '');
  if (session.config.mode === 'time' && session.config.waitForTrackEnd && audioIsPlaying()) {
    session.phase = 'waiting';
    log('Timer hit 0. Waiting for track end...');
    emitChanged();
    return;
  }
  startFadeOrFinish(preemptive);
}

function decrementTrack() {
  if (!session || session.config.mode !== 'tracks') return false;
  if (session.phase !== 'active' || session.tracksLeft <= 0) return false;
  session.tracksLeft = Math.max(0, session.tracksLeft - 1);
  emitChanged();
  return session.tracksLeft === 0;
}

function checkTrackProgress(time, duration) {
  if (!session || session.phase !== 'active') return;
  if (session.config.mode !== 'tracks' || session.config.countSkipped) return;
  const current = player.getCurrent();
  if (!current?.id || session.qualifiedId === current.id) return;
  const total = duration || player.audio.duration || 0;
  const position = time || player.audio.currentTime || 0;
  if (total <= 0 || position / total < 0.9) return;
  // Reaching 90% makes a track count even if the user skips it afterwards.
  session.qualifiedId = current.id;
}

function maybeStartWaitFade() {
  if (!session || session.phase !== 'waiting') return;
  const audio = player.audio;
  if (audio.paused || audio.ended) {
    startFadeOrFinish();
    return;
  }
  if (!session.config.fadeOut) return;
  const remaining = currentTrackRemainingSeconds(audio);
  if (remaining > 0 && remaining <= session.config.fadeOutSeconds) {
    startFadeOrFinish();
  }
}

function currentTrackWillCount() {
  const current = player.getCurrent();
  if (!current?.id || session.pendingTrackId !== current.id) return false;
  if (session.config.countSkipped || session.qualifiedId === current.id) return true;
  const audio = player.audio;
  const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  const position = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  return total > 0 && position / total >= 0.9;
}

// Tracks and End of queue stop on a track boundary, so the fade has to begin
// on the final track before it ends; waiting for `ended` leaves nothing to
// fade. Queue-End is re-checked every tick and cancelled if the queue grows.
function maybeStartPreemptiveFade() {
  if (!session || session.phase !== 'active' || !session.config.fadeOut) return;
  const mode = session.config.mode;
  if (mode !== 'queue-end' && mode !== 'tracks') return;
  const audio = player.audio;
  if (audio.paused || audio.ended) return;
  if (mode === 'queue-end') {
    if (!queueEndReached()) return;
  } else if (session.tracksLeft !== 1 || !currentTrackWillCount()) {
    return;
  }
  const remaining = currentTrackRemainingSeconds(audio);
  if (!remaining || remaining > session.config.fadeOutSeconds) return;
  beginStop(mode, mode);
}

// The primary pre-emptive stop. timeupdate fires before `ended`, so pausing at
// the last half second keeps player.next() from ever starting the next queue
// track. `ended` remains a backstop.
function maybeStopAtNearEnd(duration, time) {
  if (!session) return false;
  if (session.phase !== 'waiting' && session.phase !== 'fading') return false;
  const audio = player.audio;
  const rawTotal = Number(duration);
  const total = Number.isFinite(rawTotal) && rawTotal > 0
    ? rawTotal
    : Number.isFinite(audio.duration)
      ? audio.duration
      : 0;
  const rawPosition = Number(time);
  const position = Number.isFinite(rawPosition) ? rawPosition : audio.currentTime || 0;
  if (!Number.isFinite(total) || total <= 0) return false;
  if (position < total - 0.5) return false;
  log('Track reached end (or near end). Executing pause...');
  finishPlayback();
  return true;
}

function tick() {
  if (!session) return;
  const now = Date.now();
  if (session.phase === 'active') {
    if (session.config.mode === 'time' && now >= session.endsAt) {
      beginStop('time');
    } else {
      maybeStartPreemptiveFade();
    }
  } else if (session.phase === 'waiting') {
    if (!maybeStopAtNearEnd()) maybeStartWaitFade();
  } else if (session.phase === 'fading') {
    if (!cancelQueueEndFadeIfExtended() && !maybeStopAtNearEnd()) applyFade();
  } else if (session.phase === 'power-countdown') {
    const remaining = Math.max(0, Math.ceil((session.powerEndsAt - now) / 1000));
    if (remaining !== session.powerSeconds) {
      session.powerSeconds = remaining;
      emitChanged();
      if (remaining > 0) {
        emit('sleep:countdown', {
          seconds: remaining,
          action: session.config.action,
        });
      }
    }
    if (remaining <= 0) firePowerAction();
  }
  updateBarLabel();
}

function updateBarLabel() {
  if (!session) return;
  const label = sleepBarLabel();
  if (label === session.lastBarLabel) return;
  session.lastBarLabel = label;
  emitChanged();
}

export function getSleepConfig() {
  if (session) return { ...session.config };
  return { ...lastConfig };
}

export function getSleepSnapshot() {
  if (!session) return { active: false };
  const config = session.config;
  const snapshot = {
    active: true,
    mode: config.mode,
    action: config.action,
    phase: session.phase,
    minutes: config.minutes,
    tracks: config.tracks,
    tracksLeft: session.tracksLeft,
    countSkipped: config.countSkipped,
    waitForTrackEnd: config.waitForTrackEnd,
    fadeOut: config.fadeOut,
    fadeOutSeconds: config.fadeOutSeconds,
    powerSeconds: session.powerSeconds,
  };
  if (config.mode === 'time') {
    snapshot.remainingSeconds = Math.max(
      0,
      Math.ceil((session.endsAt - Date.now()) / 1000)
    );
  }
  return snapshot;
}

export function sleepBarLabel() {
  const snapshot = getSleepSnapshot();
  if (!snapshot.active) return '';
  if (snapshot.mode === 'time') return formatBarRemaining(snapshot.remainingSeconds);
  if (snapshot.mode === 'tracks') return `Tracks: ${snapshot.tracksLeft} left`;
  return 'Queue end';
}

export function sleepStatusLabel() {
  const snapshot = getSleepSnapshot();
  if (!snapshot.active) return 'Sleep timer';
  if (snapshot.phase === 'power-countdown') {
    const label = snapshot.action === 'shutdown' ? 'Shutting down' : 'Going to sleep';
    return `${label} in ${snapshot.powerSeconds}s`;
  }
  if (snapshot.mode === 'time') {
    return `Sleep timer: ${formatRemaining(snapshot.remainingSeconds)} left`;
  }
  if (snapshot.mode === 'tracks') {
    return `Sleep timer: ${snapshot.tracksLeft} track${
      snapshot.tracksLeft === 1 ? '' : 's'
    } left`;
  }
  return 'Sleep timer: end of queue';
}

export function describeSleepTimer() {
  const snapshot = getSleepSnapshot();
  if (!snapshot.active) return 'Sleep timer';
  const action = actionLabel(snapshot.action);
  if (snapshot.mode === 'time') {
    return `${action} in ${formatRemaining(snapshot.remainingSeconds)}`;
  }
  if (snapshot.mode === 'tracks') {
    return `${action} after ${snapshot.tracksLeft} track${
      snapshot.tracksLeft === 1 ? '' : 's'
    }`;
  }
  return `${action} at the end of the queue`;
}

export function startSleepTimer(input = {}) {
  const config = normalizeConfig(input);
  if (config.mode === 'tracks' && !player.getCurrent()) {
    return { ok: false, error: 'Play a track before using a track count.' };
  }
  if (config.mode === 'queue-end') {
    if (!player.getCurrent() || !state.player.queue.length) {
      return { ok: false, error: 'Start a queue before using End of queue.' };
    }
  }

  stopSession(true);
  lastConfig = { ...config };
  const now = Date.now();
  session = {
    config,
    phase: 'active',
    startedAt: now,
    endsAt: config.mode === 'time' ? now + config.minutes * 60000 : 0,
    tracksLeft: config.tracks,
    qualifiedId: '',
    pendingTrackId: player.getCurrent()?.id || '',
    baseVolume: player.getVolume(),
    volumeRestorePending: false,
    preemptiveFade: '',
    powerSeconds: 0,
    powerEndsAt: 0,
    fadeStartedAt: 0,
    fadeSeconds: 0,
    lastFadeStep: null,
    finishing: false,
    lastBarLabel: '',
    tickTimer: setInterval(tick, TICK_MS),
  };
  updateBarLabel();
  emitChanged();
  return { ok: true, snapshot: getSleepSnapshot() };
}

export function cancelSleepTimer() {
  return Boolean(stopSession(true));
}

on('player:track', (track) => {
  if (!session) return;
  if (session.phase === 'fading') {
    // A manual track change during the fade must not leave the new song fading
    // from the old volume. Finish the stop and restore the saved level now.
    finishPlayback();
    return;
  }
  if (session.phase === 'waiting') {
    // A new track while the timer is waiting for the current one means the
    // user skipped, so finish the fade on the song that just started.
    startFadeOrFinish();
    return;
  }
  if (session.config.mode !== 'tracks' || session.phase !== 'active') return;
  const id = track?.id || player.getCurrent()?.id || '';
  const previous = session.pendingTrackId;
  session.pendingTrackId = id;
  if (!previous || previous === id) {
    if (!session.config.countSkipped) session.qualifiedId = '';
    return;
  }
  const counts = session.config.countSkipped || session.qualifiedId === previous;
  session.qualifiedId = '';
  if (!counts) return;
  // A skipped track (or one skipped after 90%) counts at the boundary. Stop
  // right here instead of waiting through the song that just started.
  if (decrementTrack()) beginStop('tracks');
});

on('player:time', ({ time, duration }) => {
  if (!session) return;
  if (session.phase === 'active') {
    checkTrackProgress(time, duration);
    // A track can end just after the deadline but before the 250 ms tick. The
    // last timeupdate must not let that track advance into the next one.
    if (session.config.mode === 'time' && Date.now() >= session.endsAt) {
      beginStop('time');
    } else {
      maybeStartPreemptiveFade();
    }
    return;
  }
  if (maybeStopAtNearEnd(duration, time)) return;
  maybeStartWaitFade();
});

on('queue:update', () => {
  cancelQueueEndFadeIfExtended();
});

on('player:update', () => {
  if (!session) return;
  if (session.phase === 'fading') {
    // Pausing mid-fade ends the stop immediately: the paused song must get its
    // original volume back instead of waiting for the fade timeline to end.
    if (player.audio.paused || player.audio.ended) finishPlayback();
    return;
  }
  if (session.phase !== 'waiting') return;
  if (player.audio.paused) startFadeOrFinish();
});

// Closing or reloading the window must not leave a ticking interval or a faded
// audio element behind. The main process owns no power timer, so the countdown
// dies with the page and no OS command is sent after the window is gone.
window.addEventListener('pagehide', () => {
  if (!session) return;
  clearTick();
  restoreFadeVolume(session);
  session = null;
});

// The player normally advances on `ended`. While a sleep timer is finishing it
// owns that event so the next song does not start after the user asked to stop.
player.addTrackEndGuard(() => {
  if (!session) return Date.now() < suppressAutoAdvanceUntil;

  // The track ended at or after the deadline but the tick did not run yet.
  // Enforce the deadline here before the player can advance the queue.
  if (session.phase === 'active' && session.config.mode === 'time' && Date.now() >= session.endsAt) {
    beginStop('time');
    if (session && (session.phase === 'waiting' || session.phase === 'fading')) {
      log('Track reached end (or near end). Executing pause...');
      finishPlayback();
    }
    return true;
  }

  if (session.phase === 'fading' || session.phase === 'waiting') {
    log('Track reached end (or near end). Executing pause...');
    finishPlayback();
    return true;
  }
  if (session.phase === 'power-countdown') return true;
  if (session.phase !== 'active') return false;

  if (session.config.mode === 'queue-end') {
    if (queueEndReached()) {
      beginStop('queue-end');
      return true;
    }
    return false;
  }

  if (session.config.mode === 'tracks') {
    const current = player.getCurrent();
    const id = current?.id || '';
    if (id && session.pendingTrackId === id) {
      session.pendingTrackId = '';
      session.qualifiedId = '';
      const finished = decrementTrack();
      if (finished) {
        beginStop('tracks');
        return true;
      }
      if (state.player.repeat === 'one') {
        // Repeat-one replays the same entry without emitting player:track.
        session.pendingTrackId = id;
      }
    }
    return false;
  }

  return false;
});

// `ended` is not the only automatic advance: a stream error schedules
// next(true), and a late ended event can fire after the stop already cleared
// the session. This gate pauses instead of advancing while the timer is
// stopping or within the post-stop suppression window.
player.setAutoAdvanceGuard(() => {
  if (!session) return Date.now() < suppressAutoAdvanceUntil;
  // Any automatic advance that lands after the deadline but before the tick
  // must start the stop instead of moving to the next queue track.
  if (session.phase === 'active' && session.config.mode === 'time' && Date.now() >= session.endsAt) {
    beginStop('time');
  }
  return (
    !session ||
    session.phase === 'waiting' ||
    session.phase === 'fading' ||
    session.phase === 'power-countdown' ||
    Date.now() < suppressAutoAdvanceUntil
  );
});
