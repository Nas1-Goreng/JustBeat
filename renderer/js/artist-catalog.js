// Artist catalog loader for the Explore view. Dependency-free ES module with
// no DOM access, so the same code runs in the renderer and in Node probes.
//
// Requests (relative, same-origin, every request carries an AbortSignal):
//   GET /api/artist/:id/releases[?retry=failed]
//   GET /api/release/:id/tracks
//
// Result object resolved by loadCatalog():
// {
//   artistId,
//   releases: [{ id, title, thumb, typeLabel, year }],
//   pages: { loaded, total },
//   failedPages,                 // page identities reported by the server
//   pagesComplete,               // envelope complete === true && no failed pages
//   tracksByRelease,             // plain object: release id -> tracks array
//   tracklists: { loaded, total },
//   failedReleases,              // release ids whose tracklist never loaded
//   tracklistsComplete,          // every release tracklist loaded (true for 0)
//   complete,                    // pagesComplete && tracklistsComplete
//   fromCache,
// }
//
// Abort semantics: loader.abort(), aborting opts.signal, or starting a new
// loadCatalog() run (artist switch) aborts in-flight requests and pending
// retry waits. No further requests start. The pending loadCatalog() promise
// rejects with an Error whose name is 'AbortError'.
//
// Cache: one combined result is kept per artist id. A later loadCatalog() for
// the same artist calls opts.onStale(cached) synchronously before the refresh
// starts, then resolves the fresh result and replaces the cached entry.
// opts.refresh === false with a cached entry resolves that entry with
// fromCache: true and no network request; with no cached entry the load
// proceeds normally. Another artist id is never cross-served.
//
// Retries: each failed request (network error, non-2xx, invalid JSON,
// artistId mismatch, malformed arrays) is retried up to maxRetries times.
// The wait before retry n is
//   baseDelayMs * 2^n + floor(random() * baseDelayMs)
// (exponential with bounded jitter). HTTP 429 honours Retry-After (numeric
// seconds or HTTP-date) so the wait is at least that long. A request waiting
// on a retry gives up its concurrency slot while the delay runs.
//
// Progress: after the release list is known onProgress reports
// { loaded: 0, total, stage: 'tracks' } (loaded is the count of already loaded
// tracklists when retrying failures), then once per settled tracklist with
// the releaseId. onChunk({ release, releaseId, tracks }) fires as each
// tracklist arrives.

const DEFAULT_BASE_DELAY_MS = 300;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_IN_FLIGHT = 3;

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, Math.max(0, Number(ms) || 0));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function cloneFailedPages(pages) {
  if (!Array.isArray(pages)) return [];
  return pages.map((page) => (page && typeof page === 'object' ? { ...page } : page));
}

function cloneResult(result, fromCache) {
  const tracksByRelease = {};
  const sourceTracks = result.tracksByRelease || {};
  for (const releaseId of Object.keys(sourceTracks)) {
    const tracks = sourceTracks[releaseId];
    tracksByRelease[releaseId] = Array.isArray(tracks) ? tracks.slice() : [];
  }
  return {
    artistId: result.artistId,
    releases: (result.releases || []).map((release) => ({ ...release })),
    pages: { ...(result.pages || { loaded: 0, total: 1 }) },
    failedPages: cloneFailedPages(result.failedPages),
    pagesComplete: Boolean(result.pagesComplete),
    tracksByRelease,
    tracklists: { ...(result.tracklists || { loaded: 0, total: 0 }) },
    failedReleases: (result.failedReleases || []).slice(),
    tracklistsComplete: Boolean(result.tracklistsComplete),
    complete: Boolean(result.complete),
    fromCache: Boolean(fromCache),
  };
}

function readHeader(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    let value = headers.get(name);
    if (value == null) {
      value = headers.get(String(name).toLowerCase());
    }
    if (value == null) {
      value = headers.get('Retry-After');
    }
    return value == null ? null : String(value);
  }
  const wanted = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return value == null ? null : String(value);
    }
  }
  return null;
}

function parseRetryAfterMs(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - Date.now());
}

function artistReleasesUrl(artistId, retryFailed) {
  const encoded = encodeURIComponent(artistId);
  return `/api/artist/${encoded}/releases${retryFailed ? '?retry=failed' : ''}`;
}

function releaseTracksUrl(releaseId) {
  return `/api/release/${encodeURIComponent(releaseId)}/tracks`;
}

function validateReleasesResponse(data, artistId) {
  if (!data || typeof data !== 'object') throw new Error('Malformed release list response');
  if (data.artistId !== artistId) throw new Error('Release list artistId mismatch');
  if (!Array.isArray(data.releases)) {
    throw new Error('Malformed release list response: releases missing');
  }
  if (!Array.isArray(data.failedPages)) {
    throw new Error('Malformed release list response: failedPages missing');
  }
  for (const release of data.releases) {
    if (!release || typeof release !== 'object' || typeof release.id !== 'string' || !release.id) {
      throw new Error('Malformed release list response: invalid release entry');
    }
  }
  return data;
}

function validateTracksResponse(data, artistId, releaseId) {
  if (!data || typeof data !== 'object') throw new Error('Malformed release tracks response');
  if (data.artistId !== artistId) throw new Error('Release tracks artistId mismatch');
  if (data.releaseId != null && data.releaseId !== releaseId) {
    throw new Error('Release tracks releaseId mismatch');
  }
  if (!Array.isArray(data.tracks)) {
    throw new Error('Malformed release tracks response: tracks missing');
  }
  return data;
}

function normalizeReleases(data) {
  const seen = new Set();
  const releases = [];
  for (const release of data.releases) {
    if (seen.has(release.id)) continue;
    seen.add(release.id);
    releases.push({
      id: release.id,
      title: typeof release.title === 'string' ? release.title : '',
      thumb: typeof release.thumb === 'string' ? release.thumb : '',
      typeLabel: typeof release.typeLabel === 'string' ? release.typeLabel : '',
      year:
        typeof release.year === 'string'
          ? release.year
          : release.year == null
            ? ''
            : String(release.year),
    });
  }
  return releases;
}

function normalizePages(pages) {
  const loadedValue = Number(pages?.loaded);
  const totalValue = Number(pages?.total);
  const loaded = Number.isFinite(loadedValue) ? Math.max(0, Math.trunc(loadedValue)) : 0;
  const total = Number.isFinite(totalValue) ? Math.max(0, Math.trunc(totalValue)) : 0;
  return { loaded, total: Math.max(loaded, total) };
}

function buildResult(fields) {
  const releases = fields.releases || [];
  const sourceTracks = fields.tracksByRelease || {};
  const tracksByRelease = {};
  const failedReleases = [];
  for (const release of releases) {
    if (hasOwn(sourceTracks, release.id)) {
      tracksByRelease[release.id] = Array.isArray(sourceTracks[release.id])
        ? sourceTracks[release.id].slice()
        : [];
    } else {
      failedReleases.push(release.id);
    }
  }
  const failedPages = cloneFailedPages(fields.failedPages);
  const pagesComplete = fields.pagesComplete === true && failedPages.length === 0;
  const tracklistsComplete = failedReleases.length === 0;
  return {
    artistId: fields.artistId,
    releases: releases.map((release) => ({ ...release })),
    pages: { ...(fields.pages || { loaded: 0, total: 1 }) },
    failedPages,
    pagesComplete,
    tracksByRelease,
    tracklists: {
      loaded: releases.length - failedReleases.length,
      total: releases.length,
    },
    failedReleases,
    tracklistsComplete,
    complete: pagesComplete && tracklistsComplete,
    fromCache: false,
  };
}

export function createArtistCatalogLoader(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fetchImpl =
    typeof opts.fetchImpl === 'function'
      ? opts.fetchImpl
      : (url, init) => globalThis.fetch(url, init);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const random = typeof opts.random === 'function' ? opts.random : Math.random;
  const cache =
    opts.cache && typeof opts.cache.get === 'function' && typeof opts.cache.set === 'function'
      ? opts.cache
      : new Map();
  const baseDelayValue = Number(opts.baseDelayMs);
  const baseDelayMs =
    opts.baseDelayMs != null && Number.isFinite(baseDelayValue) && baseDelayValue >= 0
      ? baseDelayValue
      : DEFAULT_BASE_DELAY_MS;
  const maxRetriesValue = Number(opts.maxRetries);
  const maxRetries =
    opts.maxRetries != null && Number.isFinite(maxRetriesValue)
      ? Math.max(0, Math.floor(maxRetriesValue))
      : DEFAULT_MAX_RETRIES;
  const maxInFlightValue = Number(opts.maxInFlight);
  const maxInFlight =
    opts.maxInFlight != null && Number.isFinite(maxInFlightValue)
      ? Math.max(1, Math.floor(maxInFlightValue))
      : DEFAULT_MAX_IN_FLIGHT;

  let currentRun = null;

  function abortRun(run) {
    if (!run || run.aborted) return;
    run.aborted = true;
    run.controller.abort();
    while (run.waiters.length) {
      run.waiters.shift().reject(abortError());
    }
  }

  function createRun(artistId, externalSignal) {
    const controller = new AbortController();
    const run = {
      artistId,
      controller,
      signal: controller.signal,
      active: 0,
      waiters: [],
      aborted: false,
      removeExternalListener: null,
    };
    if (externalSignal && typeof externalSignal.addEventListener === 'function') {
      const onExternalAbort = () => abortRun(run);
      run.removeExternalListener = () => {
        try {
          externalSignal.removeEventListener('abort', onExternalAbort);
        } catch {
          // Listener removal is best effort; abort is idempotent.
        }
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      if (externalSignal.aborted) onExternalAbort();
    }
    return run;
  }

  function settleRun(run) {
    if (run.removeExternalListener) {
      run.removeExternalListener();
      run.removeExternalListener = null;
    }
    if (currentRun === run) currentRun = null;
  }

  function acquireSlot(run) {
    return new Promise((resolve, reject) => {
      if (run.signal.aborted) {
        reject(abortError());
        return;
      }
      if (run.active < maxInFlight) {
        run.active += 1;
        resolve();
        return;
      }
      run.waiters.push({ resolve, reject });
    });
  }

  function releaseSlot(run) {
    run.active = Math.max(0, run.active - 1);
    while (run.waiters.length && run.active < maxInFlight) {
      const waiter = run.waiters.shift();
      if (run.signal.aborted) {
        waiter.reject(abortError());
        continue;
      }
      run.active += 1;
      waiter.resolve();
    }
  }

  function raceWithAbort(signal, promise) {
    if (signal.aborted) {
      Promise.resolve(promise).then(
        () => {},
        () => {}
      );
      return Promise.reject(abortError());
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          reject(error);
        }
      );
    });
  }

  function waitForRetry(run, ms) {
    const signal = run.signal;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const onAbort = () => {
        if (!finish()) return;
        reject(abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      let pending;
      try {
        pending = Promise.resolve(sleep(ms, signal));
      } catch (error) {
        finish();
        reject(error);
        return;
      }
      pending.then(
        () => {
          if (!finish()) return;
          if (signal.aborted) reject(abortError());
          else resolve();
        },
        (error) => {
          if (!finish()) return;
          reject(isAbortError(error) || signal.aborted ? abortError() : error);
        }
      );
    });
  }

  function retryDelayForAttempt(attempt) {
    const raw = Number(random());
    const unit = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    const exponential = baseDelayMs * Math.pow(2, attempt);
    return Math.round(exponential + unit * baseDelayMs);
  }

  async function fetchJsonWithRetry(run, url, validate) {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (run.signal.aborted) throw abortError();
      try {
        await acquireSlot(run);
        try {
          if (run.signal.aborted) throw abortError();
          const response = await raceWithAbort(
            run.signal,
            fetchImpl(url, {
              signal: run.signal,
              headers: { accept: 'application/json' },
            })
          );
          if (run.signal.aborted) throw abortError();
          const statusValue = Number(response?.status);
          const hasStatus = Number.isFinite(statusValue) && statusValue > 0;
          const status = hasStatus ? statusValue : response?.ok ? 200 : 0;
          if (!(status >= 200 && status < 300)) {
            const error = new Error(`Request failed (${status || 'network'}) for ${url}`);
            error.status = status;
            if (status === 429) {
              const retryAfterMs = parseRetryAfterMs(readHeader(response, 'retry-after'));
              if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
            }
            throw error;
          }
          let data;
          try {
            data = await raceWithAbort(run.signal, response.json());
          } catch (parseError) {
            if (run.signal.aborted || isAbortError(parseError)) throw abortError();
            throw new Error(`Invalid JSON from ${url}`);
          }
          if (run.signal.aborted) throw abortError();
          return validate(data);
        } finally {
          releaseSlot(run);
        }
      } catch (error) {
        if (run.signal.aborted || isAbortError(error)) throw abortError();
        lastError = error;
        if (attempt >= maxRetries) break;
        let delayMs = retryDelayForAttempt(attempt);
        if (error && Number.isFinite(Number(error.retryAfterMs))) {
          delayMs = Math.max(delayMs, Math.max(0, Number(error.retryAfterMs)));
        }
        await waitForRetry(run, delayMs);
      }
    }
    throw lastError || new Error(`Request failed for ${url}`);
  }

  async function loadCatalogInternal(run, artistId, runOptions, cached) {
    let releases = [];
    let pages = { loaded: 0, total: 1 };
    let failedPages = [];
    let pagesComplete = false;
    let tracksByRelease = {};
    let targets = releases;
    let priorLoaded = 0;

    const targetedRetry = Boolean(cached && runOptions.retryFailed === true);

    if (targetedRetry) {
      for (const releaseId of Object.keys(cached.tracksByRelease || {})) {
        const tracks = cached.tracksByRelease[releaseId];
        tracksByRelease[releaseId] = Array.isArray(tracks) ? tracks.slice() : [];
      }
      releases = (cached.releases || []).map((release) => ({ ...release }));
      pages = { ...(cached.pages || { loaded: 0, total: 1 }) };
      failedPages = cloneFailedPages(cached.failedPages);
      pagesComplete = Boolean(cached.pagesComplete);

      if (failedPages.length > 0) {
        try {
          const data = await fetchJsonWithRetry(
            run,
            artistReleasesUrl(artistId, true),
            (body) => validateReleasesResponse(body, artistId)
          );
          releases = normalizeReleases(data);
          pages = normalizePages(data.pages);
          failedPages = cloneFailedPages(data.failedPages);
          pagesComplete = data.complete === true && failedPages.length === 0;
        } catch (error) {
          if (run.signal.aborted || isAbortError(error)) throw abortError();
          // Keep the prior page list so a later retry can try the pages again.
        }
      }

      for (const releaseId of Object.keys(tracksByRelease)) {
        if (!releases.some((release) => release.id === releaseId)) {
          delete tracksByRelease[releaseId];
        }
      }
      targets = releases.filter((release) => !hasOwn(tracksByRelease, release.id));
      priorLoaded = releases.length - targets.length;
    } else {
      let data = null;
      try {
        data = await fetchJsonWithRetry(
          run,
          artistReleasesUrl(artistId, false),
          (body) => validateReleasesResponse(body, artistId)
        );
      } catch (error) {
        if (run.signal.aborted || isAbortError(error)) throw abortError();
        data = null;
      }
      if (data) {
        releases = normalizeReleases(data);
        pages = normalizePages(data.pages);
        failedPages = cloneFailedPages(data.failedPages);
        pagesComplete = data.complete === true && failedPages.length === 0;
      } else {
        releases = [];
        pages = { loaded: 0, total: 1 };
        failedPages = [{ kind: 'releases', page: 1 }];
        pagesComplete = false;
      }
      tracksByRelease = {};
      targets = releases;
      priorLoaded = 0;
    }

    if (typeof runOptions.onProgress === 'function') {
      runOptions.onProgress({
        loaded: priorLoaded,
        total: releases.length,
        stage: 'tracks',
      });
    }

    if (targets.length) {
      let settled = priorLoaded;
      const tasks = targets.map((release) =>
        (async () => {
          try {
            const data = await fetchJsonWithRetry(
              run,
              releaseTracksUrl(release.id),
              (body) => validateTracksResponse(body, artistId, release.id)
            );
            if (run.signal.aborted) throw abortError();
            const tracks = Array.isArray(data.tracks) ? data.tracks : [];
            tracksByRelease[release.id] = tracks;
            if (typeof runOptions.onChunk === 'function') {
              runOptions.onChunk({ release, releaseId: release.id, tracks });
            }
            settled += 1;
            if (typeof runOptions.onProgress === 'function') {
              runOptions.onProgress({
                loaded: settled,
                total: releases.length,
                releaseId: release.id,
                stage: 'tracks',
              });
            }
          } catch (error) {
            if (run.signal.aborted || isAbortError(error)) throw abortError();
            settled += 1;
            if (typeof runOptions.onProgress === 'function') {
              runOptions.onProgress({
                loaded: settled,
                total: releases.length,
                releaseId: release.id,
                stage: 'tracks',
              });
            }
          }
        })()
      );
      await Promise.all(tasks);
      if (run.signal.aborted) throw abortError();
    }

    return buildResult({
      artistId,
      releases,
      pages,
      failedPages,
      pagesComplete,
      tracksByRelease,
    });
  }

  function loadCatalog(artistId, opts = {}) {
    const id = String(artistId || '').trim();
    const runOptions = opts && typeof opts === 'object' ? opts : {};
    if (!id) return Promise.reject(new Error('Invalid artist id'));
    const externalSignal = runOptions.signal || null;
    if (externalSignal && externalSignal.aborted) return Promise.reject(abortError());

    const cached = cache.get(id) || null;
    if (cached && runOptions.refresh === false) {
      return Promise.resolve(cloneResult(cached, true));
    }

    abortRun(currentRun);
    if (cached && typeof runOptions.onStale === 'function') {
      runOptions.onStale(cloneResult(cached, true));
    }

    const run = createRun(id, externalSignal);
    currentRun = run;
    if (run.signal.aborted) {
      settleRun(run);
      return Promise.reject(abortError());
    }

    return loadCatalogInternal(run, id, runOptions, cached).then(
      (result) => {
        settleRun(run);
        if (run.signal.aborted) throw abortError();
        cache.set(id, cloneResult(result, false));
        return cloneResult(result, false);
      },
      (error) => {
        settleRun(run);
        if (isAbortError(error) || run.signal.aborted) throw abortError();
        throw error;
      }
    );
  }

  function abort() {
    abortRun(currentRun);
  }

  function getCached(artistId) {
    const id = String(artistId || '').trim();
    const cached = cache.get(id);
    return cached ? cloneResult(cached, true) : null;
  }

  function clearCache(artistId) {
    if (artistId == null) {
      if (typeof cache.clear === 'function') cache.clear();
      return;
    }
    if (typeof cache.delete === 'function') cache.delete(String(artistId).trim());
  }

  return { loadCatalog, abort, getCached, clearCache };
}

// Artist catalog model (pure). buildArtistCatalog({ artist, catalog }) never
// fetches, touches the DOM or mutates its inputs; it only aggregates the data
// already loaded by createArtistCatalogLoader().
//
// Result:
// {
//   artistId,
//   topSongs,      // up to the first 15 Top Songs occurrences, payload order
//   songs,         // All Songs: Top Songs first, then release tracklists with
//                  // the newest release first and album track order preserved
//   releases,      // ordered release list used: 4-digit-year releases newest
//                  // first (ties keep input order), undated after in input order
//   albums,        // ordered releases whose typeLabel is neither 'Single' nor 'EP'
//   singlesAndEps, // ordered releases whose typeLabel is 'Single' or 'EP'
//   latestRelease, // clone of the first ordered release with a real parsed
//                  // 4-digit string year; null when none. Never reads
//                  // artist.latestRelease and never falls back to releases[0].
//   completion,    // null when catalog is absent; else a cloned summary built
//                  // from independent completeness signals (below)
// }
//
// Completion (computed from catalog inputs, never from catalog.complete):
//   failedPages          copy of catalog.failedPages entries (non-array -> []).
//   pagesComplete        catalog.pagesComplete === true with no failed pages;
//                        when catalog.pagesComplete is not a boolean, derived
//                        from finite pages total > 0, loaded === total and no
//                        failed pages (missing/invalid pages -> false).
//   failedReleases       unique ordered ids: string entries of
//                        catalog.failedReleases plus every ordered release id
//                        with no own array in catalog.tracksByRelease.
//   tracklistsComplete   no failed releases and every ordered release id has
//                        an own array in catalog.tracksByRelease (0 -> true).
//   complete             pagesComplete && tracklistsComplete.
//   status               'complete' only when complete, else 'partial'.
//   statusLabel          "<N> unique songs" or "<N> unique songs · partial"
//                        (N = songs.length; U+00B7 middle dot).
//   warning              "Some releases could not be loaded." or "".
//   sectionNote          "may be incomplete — <x> of <y> pages loaded" (em dash
//                        U+2014, x/y non-negative integers from catalog.pages,
//                        else 0) or "" when pagesComplete.
//   failedPages/failedReleases  cloned copies of the failed sets.
//   retry                { needed: !complete, retryFailed: true, failedPages,
//                        failedReleases } with fresh copies of the failed sets.
//   retryLabel           "Retry Failed Releases" or "".
//   No returned object or array aliases an input or another result object.
//
// Release source: catalog.releases when it is an array, else artist.releases
// when it is an array, else none. Release ids are unique (first occurrence
// wins) and both partition arrays cover every release id exactly once.
// Tracklists come from catalog.tracksByRelease[release.id] only; a release
// without a loaded array (for example a failed release) contributes no tracks.
//
// Occurrence order: artist.tracks (first 15, payload order), then each ordered
// release's tracklist in album track order. Occurrences without a non-empty
// string id are skipped. Each occurrence carries at most one release
// descriptor: release tracks use the release from the ordered list; a Top Song
// album { id, name } maps to the matching ordered release when known, else to
// { id, title: name, typeLabel: '', year: '' } when album.id is non-empty.
//
// Dedupe tiers, first matching tier wins:
//   a) same id -> merge.
//   b) ISRC: both sides carry the same trimmed non-empty isrc -> exactly one
//      existing song matches => merge; more than one => keep separate; zero or
//      one-sided isrc => not an ISRC match, fall through.
//   c) strict metadata: normalized primary artist equal, normalized base title
//      equal, sorted unique version-word sets equal, both durations finite and
//      > 0, |a - b| <= 1; merge only when exactly one existing song matches,
//      that song does not already include the candidate's release id, and the
//      song has had no prior metadata merge (so at most two items share the
//      metadata key; a third item stays separate). Zero/multiple matches keep
//      the occurrence separate.
//
// Title splitting: parenthetical (...) and bracketed [...] segments and a
// trailing " - <text>" suffix are version text; the remainder is the base
// title. Version segments starting with a credit word (feat, ft, featuring,
// with) are ignored for both base and version words. Text normalization:
// lowercase, strip diacritics, "&" -> "and", keep only letters/digits/spaces,
// collapse whitespace, trim. Version words are the sorted unique normalized
// tokens of the version text (two empty sets are identical). Primary artist is
// artists[0].name, else the first comma-separated name of artist.
//
// Merge behaviour: the first-seen occurrence stays primary (id, title, artist,
// artists, duration, type, explicit, plays, album); thumb/plays/isrc are
// adopted when the primary lacks them; album stays a single primary object
// (first non-null album wins); releaseIds is the union in first-appearance
// order (existing ids first) and releases mirrors it with { id, title,
// typeLabel, year } descriptors (catalog metadata when known, else the
// occurrence's album descriptor). A merged song keeps the position of its
// first occurrence, so Top Songs stay at the front of songs.

const CATALOG_TOP_SONGS_LIMIT = 15;
const CATALOG_CREDIT_WORDS = new Set(['feat', 'ft', 'featuring', 'with']);

function isCatalogNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeCatalogText(value) {
  return String(value == null ? '' : value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isCatalogCreditSegment(text) {
  const normalized = normalizeCatalogText(text);
  if (!normalized) return false;
  return CATALOG_CREDIT_WORDS.has(normalized.split(' ')[0]);
}

function splitCatalogTitle(title) {
  let base = typeof title === 'string' ? title : '';
  const segments = [];
  base = base.replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g, (match, parenthetical, bracketed) => {
    const inner = parenthetical != null ? parenthetical : bracketed != null ? bracketed : '';
    if (!isCatalogCreditSegment(inner)) segments.push(inner);
    return ' ';
  });
  const suffixIndex = base.lastIndexOf(' - ');
  if (suffixIndex >= 0) {
    const suffix = base.slice(suffixIndex + 3);
    if (suffix.trim()) {
      if (!isCatalogCreditSegment(suffix)) segments.push(suffix);
      base = base.slice(0, suffixIndex);
    }
  }
  const versionWords = Array.from(
    new Set(
      normalizeCatalogText(segments.join(' '))
        .split(' ')
        .filter(Boolean)
    )
  ).sort();
  return {
    baseKey: normalizeCatalogText(base),
    versionKey: versionWords.join(' '),
  };
}

function catalogPrimaryArtistKey(track) {
  const artists = track && Array.isArray(track.artists) ? track.artists : [];
  const first = artists[0];
  if (first && typeof first.name === 'string' && first.name.trim()) {
    return normalizeCatalogText(first.name);
  }
  if (track && typeof track.artist === 'string') {
    const firstArtist = track.artist.split(',')[0];
    return normalizeCatalogText(firstArtist);
  }
  return '';
}

function normalizeCatalogRelease(release) {
  if (!release || typeof release !== 'object') return null;
  if (!isCatalogNonEmptyString(release.id)) return null;
  const rawYear = release.year;
  const year =
    typeof rawYear === 'string'
      ? rawYear.trim()
      : rawYear == null
        ? ''
        : String(rawYear).trim();
  return {
    id: release.id,
    title: typeof release.title === 'string' ? release.title : '',
    thumb: typeof release.thumb === 'string' ? release.thumb : '',
    typeLabel: typeof release.typeLabel === 'string' ? release.typeLabel : '',
    year,
  };
}

function catalogReleaseYearNumber(year) {
  return /^\d{4}$/.test(year) ? Number(year) : null;
}

function orderCatalogReleases(releases) {
  return releases
    .map((release, index) => ({ release, index, yearNumber: catalogReleaseYearNumber(release.year) }))
    .sort((a, b) => {
      const aDated = a.yearNumber != null;
      const bDated = b.yearNumber != null;
      if (aDated !== bDated) return aDated ? -1 : 1;
      if (aDated && a.yearNumber !== b.yearNumber) return b.yearNumber - a.yearNumber;
      return a.index - b.index;
    })
    .map((entry) => entry.release);
}

function collectCatalogReleases(artist, catalog) {
  const raw = Array.isArray(catalog?.releases)
    ? catalog.releases
    : Array.isArray(artist?.releases)
      ? artist.releases
      : [];
  const seen = new Set();
  const list = [];
  const datedIds = new Set();
  for (const entry of raw) {
    const release = normalizeCatalogRelease(entry);
    if (!release || seen.has(release.id)) continue;
    seen.add(release.id);
    if (typeof entry.year === 'string' && /^\d{4}$/.test(entry.year.trim())) {
      datedIds.add(release.id);
    }
    list.push(release);
  }
  return { releases: orderCatalogReleases(list), datedIds };
}

function catalogReleaseDescriptor(release) {
  return {
    id: release.id,
    title: release.title,
    typeLabel: release.typeLabel,
    year: release.year,
  };
}

function cloneCatalogRelease(release) {
  return {
    id: release.id,
    title: release.title,
    thumb: release.thumb,
    typeLabel: release.typeLabel,
    year: release.year,
  };
}

function pickLatestCatalogRelease(orderedReleases, datedIds) {
  for (const release of orderedReleases) {
    if (datedIds.has(release.id) && /^\d{4}$/.test(String(release.year).trim())) {
      return cloneCatalogRelease(release);
    }
  }
  return null;
}

function catalogPageCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function catalogPagesComplete(catalog, failedPages) {
  if (typeof catalog.pagesComplete === 'boolean') {
    return catalog.pagesComplete === true && failedPages.length === 0;
  }
  const pages = catalog.pages && typeof catalog.pages === 'object' ? catalog.pages : null;
  if (!pages) return false;
  const loaded = pages.loaded;
  const total = pages.total;
  if (typeof loaded !== 'number' || !Number.isFinite(loaded)) return false;
  if (typeof total !== 'number' || !Number.isFinite(total)) return false;
  return total > 0 && loaded === total && failedPages.length === 0;
}

function collectFailedReleaseIds(catalog, orderedReleases, tracksByRelease) {
  const ids = [];
  const seen = new Set();
  const add = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  const listed = Array.isArray(catalog?.failedReleases) ? catalog.failedReleases : [];
  for (const entry of listed) {
    if (typeof entry === 'string' && entry.trim() !== '') add(entry);
  }
  for (const release of orderedReleases) {
    const hasLoadedArray =
      tracksByRelease != null &&
      hasOwn(tracksByRelease, release.id) &&
      Array.isArray(tracksByRelease[release.id]);
    if (!hasLoadedArray) add(release.id);
  }
  return ids;
}

function buildCatalogCompletion(catalog, orderedReleases, tracksByRelease, songCount) {
  const failedPages = cloneFailedPages(catalog.failedPages);
  const failedReleases = collectFailedReleaseIds(catalog, orderedReleases, tracksByRelease);
  const pagesComplete = catalogPagesComplete(catalog, failedPages);
  let tracklistsComplete = failedReleases.length === 0;
  if (tracklistsComplete) {
    for (const release of orderedReleases) {
      const loaded =
        tracksByRelease != null &&
        hasOwn(tracksByRelease, release.id) &&
        Array.isArray(tracksByRelease[release.id]);
      if (!loaded) {
        tracklistsComplete = false;
        break;
      }
    }
  }
  const complete = pagesComplete && tracklistsComplete;
  const pages = catalog.pages && typeof catalog.pages === 'object' ? catalog.pages : {};
  const loadedPages = catalogPageCount(pages.loaded);
  const totalPages = catalogPageCount(pages.total);
  return {
    pagesComplete,
    tracklistsComplete,
    complete,
    status: complete ? 'complete' : 'partial',
    statusLabel: complete
      ? `${songCount} unique songs`
      : `${songCount} unique songs \u00b7 partial`,
    warning: complete ? '' : 'Some releases could not be loaded.',
    sectionNote: pagesComplete
      ? ''
      : `may be incomplete \u2014 ${loadedPages} of ${totalPages} pages loaded`,
    failedPages: cloneFailedPages(failedPages),
    failedReleases: failedReleases.slice(),
    retry: {
      needed: !complete,
      retryFailed: true,
      failedPages: cloneFailedPages(failedPages),
      failedReleases: failedReleases.slice(),
    },
    retryLabel: complete ? '' : 'Retry Failed Releases',
  };
}

export function buildArtistCatalog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const artist = opts.artist && typeof opts.artist === 'object' ? opts.artist : {};
  const catalog = opts.catalog && typeof opts.catalog === 'object' ? opts.catalog : null;

  const { releases: orderedReleases, datedIds } = collectCatalogReleases(artist, catalog);
  const knownReleases = new Map(orderedReleases.map((release) => [release.id, release]));
  const tracksByRelease =
    catalog && catalog.tracksByRelease && typeof catalog.tracksByRelease === 'object'
      ? catalog.tracksByRelease
      : null;

  const records = [];
  const recordsById = new Map();

  function descriptorForAlbum(album) {
    if (!album || typeof album !== 'object' || !isCatalogNonEmptyString(album.id)) return null;
    const known = knownReleases.get(album.id);
    if (known) return catalogReleaseDescriptor(known);
    return {
      id: album.id,
      title: typeof album.name === 'string' ? album.name : '',
      typeLabel: '',
      year: '',
    };
  }

  function cloneAlbum(album) {
    if (!album || typeof album !== 'object') return null;
    return { ...album };
  }

  function attachRelease(record, descriptor) {
    if (!descriptor || !isCatalogNonEmptyString(descriptor.id)) return;
    if (record.releaseIds.includes(descriptor.id)) return;
    record.releaseIds.push(descriptor.id);
    if (!knownReleases.has(descriptor.id) && !record.fallbackDescriptors.has(descriptor.id)) {
      record.fallbackDescriptors.set(descriptor.id, {
        id: descriptor.id,
        title: typeof descriptor.title === 'string' ? descriptor.title : '',
        typeLabel: typeof descriptor.typeLabel === 'string' ? descriptor.typeLabel : '',
        year: typeof descriptor.year === 'string' ? descriptor.year : '',
      });
    }
  }

  function createRecord(track, descriptor) {
    const artists = Array.isArray(track.artists)
      ? track.artists.map((entry) => (entry && typeof entry === 'object' ? { ...entry } : entry))
      : [];
    const duration = typeof track.duration === 'number' && Number.isFinite(track.duration) ? track.duration : 0;
    const hasPlays = track.plays !== undefined && track.plays !== null;
    const isrc = typeof track.isrc === 'string' && track.isrc.trim() ? track.isrc.trim() : null;
    const split = splitCatalogTitle(track.title);
    const record = {
      id: track.id,
      title: typeof track.title === 'string' ? track.title : '',
      artist: typeof track.artist === 'string' ? track.artist : '',
      artists,
      album: cloneAlbum(track.album),
      duration,
      thumb: typeof track.thumb === 'string' ? track.thumb : '',
      type: typeof track.type === 'string' ? track.type : '',
      explicit: Boolean(track.explicit),
      hasPlays,
      plays: hasPlays ? track.plays : undefined,
      isrc,
      releaseIds: [],
      fallbackDescriptors: new Map(),
      artistKey: catalogPrimaryArtistKey(track),
      baseTitleKey: split.baseKey,
      versionKey: split.versionKey,
      metadataMergeCount: 0,
    };
    attachRelease(record, descriptor);
    return record;
  }

  function metadataMatches(record, candidate) {
    if (!candidate.artistKey || !candidate.baseTitleKey) return false;
    if (record.artistKey !== candidate.artistKey) return false;
    if (record.baseTitleKey !== candidate.baseTitleKey) return false;
    if (record.versionKey !== candidate.versionKey) return false;
    if (!Number.isFinite(record.duration) || record.duration <= 0) return false;
    if (!Number.isFinite(candidate.duration) || candidate.duration <= 0) return false;
    return Math.abs(record.duration - candidate.duration) <= 1;
  }

  function mergeInto(record, candidate, descriptor, viaMetadata) {
    if (!record.thumb && candidate.thumb) record.thumb = candidate.thumb;
    if (!record.hasPlays && candidate.hasPlays) {
      record.hasPlays = true;
      record.plays = candidate.plays;
    }
    if (!record.isrc && candidate.isrc) record.isrc = candidate.isrc;
    if (record.album == null && candidate.album != null) record.album = candidate.album;
    attachRelease(record, descriptor);
    if (viaMetadata) record.metadataMergeCount += 1;
  }

  function pushNewRecord(record) {
    records.push(record);
    recordsById.set(record.id, record);
  }

  function processOccurrence(track, descriptor) {
    if (!track || typeof track !== 'object') return;
    if (!isCatalogNonEmptyString(track.id)) return;
    const candidate = createRecord(track, descriptor);

    const byId = recordsById.get(candidate.id);
    if (byId) {
      mergeInto(byId, candidate, descriptor, false);
      return;
    }

    if (candidate.isrc) {
      const isrcMatches = [];
      for (const record of records) {
        if (record.isrc && record.isrc === candidate.isrc) isrcMatches.push(record);
      }
      if (isrcMatches.length === 1) {
        mergeInto(isrcMatches[0], candidate, descriptor, false);
        return;
      }
      if (isrcMatches.length > 1) {
        // Ambiguous ISRC: the first matching tier decides, keep separate.
        pushNewRecord(candidate);
        return;
      }
    }

    const metadataMatchesList = [];
    for (const record of records) {
      if (metadataMatches(record, candidate)) metadataMatchesList.push(record);
    }
    if (metadataMatchesList.length === 1) {
      const target = metadataMatchesList[0];
      const sameRelease = candidate.releaseIds.some((id) => target.releaseIds.includes(id));
      if (!sameRelease && target.metadataMergeCount < 1) {
        mergeInto(target, candidate, descriptor, true);
        return;
      }
    }
    pushNewRecord(candidate);
  }

  const topTracks = Array.isArray(artist.tracks)
    ? artist.tracks.slice(0, CATALOG_TOP_SONGS_LIMIT)
    : [];
  for (const track of topTracks) {
    const descriptor = track && typeof track === 'object' ? descriptorForAlbum(track.album) : null;
    processOccurrence(track, descriptor);
  }
  const topRecordCount = records.length;

  for (const release of orderedReleases) {
    if (!tracksByRelease || !hasOwn(tracksByRelease, release.id)) continue;
    const tracks = tracksByRelease[release.id];
    if (!Array.isArray(tracks)) continue;
    const descriptor = catalogReleaseDescriptor(release);
    for (const track of tracks) processOccurrence(track, descriptor);
  }

  function finalizeRecord(record) {
    const releaseIds = record.releaseIds.slice();
    const releases = [];
    for (const id of releaseIds) {
      const known = knownReleases.get(id);
      if (known) {
        releases.push(catalogReleaseDescriptor(known));
        continue;
      }
      const fallback = record.fallbackDescriptors.get(id);
      releases.push(
        fallback
          ? {
              id: fallback.id,
              title: fallback.title,
              typeLabel: fallback.typeLabel,
              year: fallback.year,
            }
          : { id, title: '', typeLabel: '', year: '' }
      );
    }
    const song = {
      id: record.id,
      title: record.title,
      artist: record.artist,
      artists: record.artists.map((entry) => (entry && typeof entry === 'object' ? { ...entry } : entry)),
      album: record.album ? { ...record.album } : null,
      duration: record.duration,
      thumb: record.thumb,
      type: record.type,
      explicit: record.explicit,
      releaseIds,
      releases,
    };
    if (record.hasPlays) song.plays = record.plays;
    if (record.isrc) song.isrc = record.isrc;
    return song;
  }

  const songByRecord = new Map();
  const songs = records.map((record) => {
    const song = finalizeRecord(record);
    songByRecord.set(record, song);
    return song;
  });
  const topSongs = records.slice(0, topRecordCount).map((record) => songByRecord.get(record));

  const albums = [];
  const singlesAndEps = [];
  for (const release of orderedReleases) {
    if (release.typeLabel === 'Single' || release.typeLabel === 'EP') {
      singlesAndEps.push(cloneCatalogRelease(release));
    } else {
      albums.push(cloneCatalogRelease(release));
    }
  }

  const artistId = isCatalogNonEmptyString(artist.id)
    ? artist.id
    : catalog && isCatalogNonEmptyString(catalog.artistId)
      ? catalog.artistId
      : '';

  const latestRelease = pickLatestCatalogRelease(orderedReleases, datedIds);
  const completion = catalog
    ? buildCatalogCompletion(catalog, orderedReleases, tracksByRelease, songs.length)
    : null;

  return {
    artistId,
    topSongs,
    songs,
    releases: orderedReleases.map(cloneCatalogRelease),
    albums,
    singlesAndEps,
    latestRelease,
    completion,
  };
}
