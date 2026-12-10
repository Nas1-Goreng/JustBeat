# Just Beat — 2026-12-10 change notes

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
