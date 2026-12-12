# Just Beat — 2026-12-12 change notes

## v1.0.4 — Security & Stability Hotfix

### Security & Core Fixes

- **SSRF protection.** The artwork proxy (`/api/image`) now follows redirects
  manually: at most three hops, each one must stay on the original allowlisted
  host, and loopback, private and link-local targets are rejected. The final
  response must declare a real image type, so a redirect to an HTML page or an
  internal service can no longer be used as an SSRF pivot.
- **Discord race condition.** A Gateway or RPC handshake that finishes after
  Log out (or after a new sign-in) now closes its socket and is discarded
  instead of publishing a client for the old token. A slow handshake can no
  longer restore a cleared session or receive activity updates.
- **API hardening.** The local server accepts only requests whose `Host` header
  is `127.0.0.1:<port>` or `localhost:<port>` for its bound port, which blocks
  DNS-rebinding pages. Malformed JSON returns `400 Invalid JSON payload`,
  unexpected failures return a generic `Internal Server Error` while the detail
  stays in the main-process log, and no route sends a wildcard CORS header.
- **Restricted local path access.** `shell:openPath` opens only the configured
  download folder or the app's own data folders, and refuses executables
  (`.exe`, `.bat`, `.cmd`, `.ps1`, `.lnk` and similar), so a compromised
  renderer cannot launch arbitrary programs.
- **Download engine update.** The bundled yt-dlp engine is updated from
  2026.10.26 to 2026.12.06, restoring downloads and stream resolution after
  YouTube's backend change produced "Requested format is not available". Every
  resolve and download now uses the
  `bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best` chain, so a track that
  offers no m4a or webm audio tries any available audio and finally any best
  format instead of failing.
- **Health and download errors.** `/api/health` reports the real running version
  instead of `1.0.0`. A failed download start or batch returns a stable message
  while the raw yt-dlp error stays in the main-process console.

### Stability & Performance

- **UI race conditions.** Navigating quickly (album A → album B, Home →
  Settings, an Explore mood, or two searches in a row) now ignores a slower
  response from the page or query you already left, so the newest page, results
  and scroll position stay put. The "Go to album" fallback issues one search
  instead of two, and a forced Home refresh requested while Home is loading runs
  as soon as that load finishes instead of being dropped.
- **Optimistic UI fixes.** Likes, saved albums, followed artists and playlist
  saves send rapid clicks one at a time. Only the last click may roll back, and
  it restores the last server-confirmed state, so Like → Unlike with failing
  requests can no longer leave the heart opposite to the library.
- **Stream timeout.** A playback or prefetch response that stops delivering
  bytes for 15 seconds is aborted instead of hanging forever; the player skips
  on with the normal stream error handling.
- **Memory leak.** The Discord artist-thumbnail cache is FIFO-capped at 500
  entries, so a long session with many artists no longer keeps every image URL
  in memory.
- **Download polling.** Download polling is single-flight, so the 2.5-second
  timer cannot overlap itself or leave duplicate completion announcements.

### Polish

- Fixed duplicate "Download Complete" toasts: a completion toast fires once when
  a download moves from queued or downloading to finished, and files that were
  already complete before the app saw them stay silent.
- Backup imports now strictly validate settings. Imported settings are rebuilt
  from the known keys: unknown keys are dropped, wrong types and out-of-range
  values fall back to the shipped defaults, and the EQ always keeps exactly ten
  bands, so a hand-edited or corrupt backup cannot break playback, caches or
  Discord settings.
- Fixed the in-app Update Modal showing raw HTML tags instead of formatted
  text. Release notes now render from either Markdown or GitHub's HTML release
  feed, with styled headings, lists and bold text.

## v1.0.2 — Sleep Timer, Data & Backup and in-app updates

- **New Sleep Timer.** The moon button beside the volume control opens a timer
  with **Time**, **Tracks** and **End of queue** modes, 5m–1h presets, a live
  "stops at" clock, optional **Fade out** (5–20 seconds) and **Finish current
  song**. It can **Pause**, put the PC to **Sleep** or **Shut down**. Sleep and
  shutdown need a press-and-hold start and a cancellable 10-second countdown.
  The fade uses the player's master output gain, so it lowers the real speaker
  level, and the timer pauses at the end of the current song instead of
  advancing the queue.
- **Data & Backup.** Settings → Data & Backup exports playlists, likes,
  history, saved albums and artists, and settings to one JSON file, and imports
  it back after a confirmation. Logins and downloaded audio are not included.
  Import replaces `library.json` atomically and reloads the library immediately.
- **Dynamic update pill.** The redundant Explore button in the top-right is
  replaced by an in-app updater. When GitHub has a newer build, an amber pill
  fades in showing `v1.0.1 → v1.0.2`; it becomes `Downloading... N%` during a
  user-started download and then `Restart to Update`. Clicking it opens the
  release notes with View on GitHub / Later / Update Now. Nothing downloads
  until you ask, and Settings → About adds a manual Check for Updates button.
- The Windows build is an NSIS installer with delta updates from the published
  `.blockmap`. The detailed notes below cover the sleep timer and the earlier
  1.0.1 work.

## Sleep timer in detail

- A moon button sits in the player bar beside the volume control and shows the
  remaining time (`01:00`) or song count (`Tracks: 3 left`) next to it. It opens
  a redesigned sleep timer panel: a **Sleep timer** header, three tabs
  (**Time**, **Tracks**, **End of queue**), scrollable presets from 5 minutes to
  1 hour, a large minutes/tracks dial, a live **Stops at** clock line, and two
  large switches for **Finish current song** and **Fade out** (5–20 seconds,
  default 10).
- The action row uses compact **Pause**, **Sleep** and **Shut down** tabs. Sleep
  and shutdown show the red warning and require a 1.4-second press-and-hold on
  Start, then run a full-screen 10-second countdown with Cancel and Esc.
- The timer now reliably waits for the current song to finish, fades the volume
  and then pauses. One 250 ms tick drives the countdown, the wait-for-track-end
  phase, the fade and the power countdown, so a missed event cannot leave audio
  playing. The fade now runs through the player's master output gain (the same
  path as the volume slider), so the speakers fade too, and the saved level is
  restored after pausing.
- The timer stops the current song before it can advance. A near-end check
  pauses half a second before `ended`, and every automatic Next is blocked while
  the timer is waiting, fading or counting down. Trace logs show
  `[SleepTimer] Timer hit 0. Waiting for track end...`,
  `[SleepTimer] Track reached end (or near end). Executing pause...`,
  `[SleepTimer] Fading volume step: 0.42` and
  `[SleepTimer] Fade complete. Restoring volume.`.
- Tracks mode counts the song that is already playing and can ignore skipped
  songs (off means only 90%-played songs count). Reopening the panel shows the
  active timer with a Stop button.
- System power actions are live: when the 10-second countdown reaches zero,
  Windows shuts down or sleeps. Save your work first; Cancel or Esc aborts the
  countdown before anything happens. There is no dry-run switch.
- The window disables Chromium background timer throttling so a countdown stays
  accurate while minimized, and the fade never overwrites the saved volume
  setting.
- Cleanup and edge-case fixes: cancelling during the fade, pausing, or changing
  track now restores the captured volume immediately; a replacement timer clears
  the previous interval and any live power countdown; closing the window clears
  the tick through `pagehide`; and the panel and `normalizeConfig()` clamp 0 to a
  1-minute / 1-track minimum (fade stays 5–20 seconds).
- Automation can now test the full countdown safely. Launch the dev app with
  `MOCK_OS_POWER=true` (or `--mock-os-power`): `app:system-power` only logs
  `[Mock System Power] Would have executed: <command>` and returns
  `{ ok:true, mocked:true }`. Real launches keep the actual Windows command and
  there is no user-facing dry run.
- New `test/sleep-timer-mock-power-probe.js` verifies the mocked shutdown end to
  end (hold, 10-second countdown, toast, overlay removal), Escape cancellation,
  one live interval after replacing a timer, the 0 → 1 clamps, and volume
  restore on cancel, pause, track change and window close. The existing
  `test/sleep-timer-cdp-probe.js` still cancels the countdown before it fires.

## 1.0.1 — Windows installer, in-app updates and backups

- Settings → Data & Backup can export the library to a JSON file and import it
  again. A backup carries playlists, likes, history, saved albums and artists,
  and settings. Logins and downloaded audio files are not included.
- Import validates the file, asks for confirmation, replaces `library.json`
  atomically and reloads the in-memory store, so a pending save from before the
  import cannot overwrite the restored data. The renderer reloads the library
  immediately; an invalid file is rejected with a clear message.
- Just Beat now ships as a Windows installer instead of a portable zip.
  `Just-Beat-Setup-1.0.1.exe` installs per-user by default, lets you choose the
  install folder, creates Desktop and Start menu shortcuts, and shows the
  GPL-3.0 license before installing.
- The installer is built with `electron-builder` and uses the Just Beat icon for
  the setup, header and uninstaller. `resources\yt-dlp.exe` ships inside the
  installed `resources` folder.
- Updates happen in the app. The top-right Explore pill is replaced by a hidden
  amber update pill that fades in when GitHub has a newer version, showing
  `v1.0.1 → v1.0.2`. Clicking it opens an in-app dialog with the version change,
  scrollable release notes, and View on GitHub / Later / Update Now. The pill
  shows `Downloading... N%` while the installer downloads and becomes
  `Restart to Update` when it is ready.
- `electron-updater` checks GitHub Releases at launch, but nothing downloads
  until the user presses Update Now. A finished download still installs when the
  app quits. The native "Update Ready" dialog is gone.
- Settings → About now shows the running version from `app.getVersion()` and has
  a Check for Updates button for a manual check. Delta downloads use the
  `.blockmap` published next to the installer.
- The old portable zip is retired. Install the `.exe` once and delete the old
  extracted folder; the library in `%APPDATA%\Just Beat`, downloads in
  `Music\Just Beat` and both encrypted sessions are kept.

This build introduces Just Beat with a new amber identity. The name, executable,
window title, About box and every screen say Just Beat, the icon is a new mark,
and the default accent is amber `#F2C46D` instead of pink. The data folder is new
as well, so this is a fresh start. Everything below from the 2026-12-07 build is
included.

## Just Beat identity

- The product is now **Just Beat**. The AppUserModelId is
  `io.github.nas1goreng.justbeat`, and the release folder is
  `Just Beat-Desktop-Windows`. The window title, sidebar, About card, login
  notice, error text and README all use the new name. JUST BEAT appears only as
  a small uppercase eyebrow on the cover artwork.
- Amber is the default accent: `#F2C46D` with `#2A1C08` ink. The pink
  `#F2B8C6`/`#2A1219` pair is gone from the stylesheet, defaults, player accent
  code and Discord card. A custom accent still works, and artwork colour
  extraction is unchanged.
- The new icon uses the "Icon 256 - Dark tile" variant for the exe, desktop,
  Start menu, taskbar and Alt-Tab, and "Icon 256 - Dark tile (trasparant)" for
  the title bar, sidebar and About mark. `desktop-app/build/icon.ico` and the two
  renderer assets were re-exported from `figcraft/icon.figcraft`.
- The data folder is `%APPDATA%\Just Beat`, and the default download folder is
  `Music\Just Beat`. Library, likes, playlists, history, settings, the Google
  session and the Discord session start empty.
- The UI/UX review document `figcraft/ui-ux.figcraft` was refreshed with the new
  name, amber tokens and 38 new 1480 × 940 screenshots of the real app.

## App icon

- The icon is drawn on a 256 px canvas with a seven-size ICO (16, 24, 32, 48,
  64, 128 and 256 px) built from the same source, so small sizes stay sharp.
- The executable, desktop shortcut and taskbar use "Icon 256 - Dark tile"; the
  in-app brand mark uses "Icon 256 - Dark tile (trasparant)" so it sits cleanly
  on the dark title bar and sidebar.
- The icon source and all variants live in `figcraft/icon.figcraft`.

---

# Previous release — 2026-12-07 change notes (included)

This build lets Discord Rich Presence change your real Discord account status.
The Activity status choice in Settings now drives Online, Idle and Do Not
Disturb through Discord's social presence Gateway and writes the same value to
your Discord account settings, so the dot changes on every Discord client, not
only on this connection. The activity card still shows the current song.
Streaming keeps the account Online and only changes the card label. The feature
needs one more OAuth permission, so a Discord session saved by an older build has
to log out and connect again once. Invisible is gone; an old stored value becomes
Online.

## Discord account status

- Settings → Discord Rich Presence → Activity status now offers Online, Idle,
  Do Not Disturb and Streaming. Online, Idle and Do Not Disturb show the
  matching dot in Discord. Streaming sends `online` and only changes the
  activity label; use the Activity type dropdown to label the card Listening,
  Playing, Watching or Competing. There is no Invisible option because the
  Gateway cannot hide an activity without also leaving the account online.
- A status change is applied on the next presence update: changing the status,
  play, pause, seek or a track change. Nothing is written at launch, so opening
  the app does not overwrite the status you set on another device until
  playback or a Discord setting changes.
- The account status and the activity card use two transports. The local
  `@xhayper/discord-rpc` pipe still renders the card and works when Discord is
  running; the new Gateway connection applies the account status and also
  carries the activity, so it works while the Discord desktop app is closed.
  Both run side by side and share one queue, with the existing five-second
  progress throttle and immediate play/pause/seek/track-change updates.
- `desktop-app/lib/discord-gateway.js` opens
  `wss://gateway.discord.gg/?v=9&encoding=json` with `ws`. It handles HELLO,
  starts the heartbeat, sends IDENTIFY with the user token and the Social SDK
  intents/capabilities, waits for READY, then sends one op 3 `PRESENCE_UPDATE`
  per change.
  It only sends presence: no message reads, guild joins, voice connections or
  gateway intents beyond the Social SDK presence set. The connection is opened
  lazily on the first presence sync and reused.
- The OAuth scope list is now `openid identify sdk.social_layer_presence rpc`.
  The shipped Discord application already has `sdk.social_layer_presence`
  enabled. A session saved before this build reports
  `gateway.supported: false` and the Settings card shows "Reconnect to enable
  account status updates"; log out and connect Discord again to grant it. The
  activity card keeps working in the meantime.
- Token refresh is shared with the existing session code. A Gateway close with
  code `4004` (authentication failed) triggers one refresh and reconnect; if
  that fails, or another fatal close (`4010`–`4014`) arrives, the card sets a
  reconnect notice instead of retrying forever. Recoverable closes (op 7, op 9,
  missed heartbeat, network loss) reconnect with exponential backoff from 10
  seconds up to 2 minutes, and the last requested presence is replayed.
- The Gateway frame alone only sets the status of this connection, and Discord
  aggregates presence across clients, so an Online desktop client can keep
  showing Online while the Gateway reports Do Not Disturb. Before each Gateway
  frame the app also PATCHes `/users/@me/settings` with the overall `status`.
  That is the value Discord syncs to every client. The
  `sdk.social_layer_presence` scope already implies `activities.write`, which
  the endpoint accepts, so no extra permission is requested. The value is only
  written when it changes, on a Gateway reconnect, and when Rich Presence is
  turned off or the account logs out (back to Online), so the app never leaves
  the account stuck on Do Not Disturb.
- Gateway artwork is different from the local card. Covers and artist photos are
  registered with `POST /applications/<id>/external-assets` and sent as
  `mp:<external_asset_path>` in `assets.large_image`/`assets.small_image`.
  Play and pause are uploaded application assets, and the Gateway addresses
  those by their snowflake id rather than the RPC key name, so `play` and
  `pause` are mapped to `1577723978590588938` and `1577723978582335649`. The
  app logo is not an uploaded asset, so it uses the public Just Beat icon as
  an external image. `large_url`/`small_url` are never sent on the Gateway
  payload.
- The Settings preview shows the new status dot (green Online/Streaming, yellow
  Idle, red Do Not Disturb) and the connected line reads
  `Connected · Status: <choice>` while the Gateway is ready. The footer explains
  that the status uses Discord's social presence connection and that Discord
  does not officially support third-party user-session presence, so the account
  risk is visible before connecting.
- The saved session stays encrypted in `%APPDATA%\Just Beat\discord.bin` and
  only the main process sees the access and refresh tokens. The renderer and
  IPC receive `{ loggedIn, profile, enabled, encryption, gateway }`, where
  `gateway` is `{ supported, ready, status, error, needsReconnect }`. Logout
  revokes the token best-effort, clears the RPC card, closes the Gateway and
  deletes the file; an expired refresh clears the session and the status.
- Stored `invisible` values migrate to `online` on load. `PATCH /api/settings`
  accepts only `online`, `idle`, `dnd` and `streaming`, and
  `discordPresenceStatus` still defaults to `online`. The other five activity
  choices and their defaults are unchanged.
- Implementation: `lib/discord-gateway.js` owns the WebSocket transport and the
  external asset resolver; `lib/discord.js` owns the scope list, status mapping,
  Gateway payloads, connection lifecycle, token refresh and the shared presence
  queue. `lib/store.js` migrates old statuses, `server.js` validates the new
  options, and `views.js`, `state.js`, `app.js` and `styles.css` render the
  status select, preview dot, reconnect notice and footer copy.

## Settings card fix

- Changing a Discord option, including Activity status, no longer rebuilds the
  whole Settings page. The card's connection line, its warning (reconnect or
  status rejection), the two Rich Presence switches and the activity preview
  are patched in place, so the page does not flash while the new status is
  sent.
- A login, logout or expired session still swaps the whole card, because that
  changes the card's structure.

## Notes

- If the status does not change, log out and connect Discord again to grant
  `sdk.social_layer_presence`, check that Rich Presence is on, and check the
  Settings card's connection line. A status is applied on the next presence
  update, not at launch. If Settings says Discord did not accept the account
  status change, the activity card still works; the account status needs the
  social presence scope.
- A Discord application used with this build needs the redirect
  `http://127.0.0.1:3000/callback`, the `sdk.social_layer_presence` and `rpc`
  scopes, and the `play` and `pause` Art Assets. The 512×512 sources are in the
  `discord-assets` folder in this build. The app logo is loaded from the public
  Just Beat icon and does not need to be uploaded.
- Album and artist artwork on the Gateway card are external assets registered
  through Discord's API; Discord fetches them itself. A failed registration only
  omits that image instead of falling back to a bare asset key.
