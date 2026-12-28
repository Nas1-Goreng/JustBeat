<p align="center">
  <img src="renderer/assets/icon.png" width="88" height="88" alt="Just Beat app icon">
</p>

<h1 align="center">Just Beat</h1>

<p align="center">
  A Windows desktop client for YouTube Music: stream, download and organize<br>
  your music, with synced lyrics, a 10-band equalizer and offline playback.
</p>

<p align="center">
  <a href="https://github.com/Nas1-Goreng/JustBeat/releases/latest">
    <img src="https://img.shields.io/badge/Download-Windows%20installer-2ea44f?style=for-the-badge&logo=windows&logoColor=white" alt="Download the Windows installer">
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows 10/11, 64-bit">
  <img src="https://img.shields.io/badge/Version-1.0.5-blue?style=flat-square" alt="Version 1.0.5">
  <img src="https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square" alt="GPL-3.0">
</p>

![Just Beat Home screen with Quick picks, Speed dial and the Now Playing panel showing synced lyrics](docs/screenshots/home.jpg)

## Quick start

1. **Download** `Just-Beat-Setup-1.0.5.exe` from the [latest GitHub release](https://github.com/Nas1-Goreng/JustBeat/releases/latest).
2. **Install.** Run the file, choose an install folder or keep the default, and finish. It installs for the current user, so no admin rights are needed, and adds desktop and Start menu shortcuts.
3. **Launch** Just Beat from the desktop shortcut or the Start menu.
4. **SmartScreen warning?** The build is unsigned, so Windows may show "Windows protected your PC". Click **More info → Run anyway**. Only download the installer from the releases page linked above.

**Requirements:** Windows 10 or 11 (64-bit), an internet connection for browsing, streaming and downloads, and about 350 MB of free disk space, plus room for downloads and caches. Keep the installed folder intact: the app needs `resources\yt-dlp.exe` in it to resolve streams and save downloads.

The installer is the maintained build. For reference, the old portable `Just-Beat-Desktop-Windows.zip` is still on the [v1.0.0 release](https://github.com/Nas1-Goreng/JustBeat/releases/tag/v1.0.0), but it is unmaintained and gets no updates. If you used it, install the `.exe` and delete the extracted folder; your library, settings and downloads are kept.

## Features

### Find music

- **Home.** Opens with a greeting that follows the clock, your library counts, **Quick picks** built from your own plays and refreshed each local day, **Speed dial** with up to six shortcuts, and **Jump back in** with one card per recent song, newest first.
- **Search.** Click the search bar or press `/`; search ignores case and spacing, ranks exact artist and album matches first, and shows a top-result card above filterable songs, albums, artists and playlists. Podcasts, episodes and long non-music uploads are filtered out, and **Hide music videos** (Settings → Playback) keeps video results out of Home, Explore and Search without touching playlists.
- **Explore.** Browse YouTube Music charts for 70 countries, ranked Top artists, and moods & moments and genres that open curated shelves.
- **Artist and album pages.** Artist pages have Play, Shuffle and Radio buttons, a Latest release card with Play and Add, the top five songs with play counts, a **See all** link to the full song catalog, and shelves such as Singles & EPs and Fans also like. Album and release cards open their own pages rather than playing.

### Play

- **Player bar.** The bar along the bottom has the seek bar, shuffle, repeat, like, the track menu, mute and an inline volume slider, the Sleep timer button and Expand. The Now Playing side panel opens lyrics, queue and related tracks in tabs, and the Windows media keys work too.
- **Full Player.** Click Expand or press `F` to open the Full Player: cover, title, seek bar, controls and actions beside a `Lyrics | Queue | Related` panel, over a blurred, warped copy of the album art. Click the cover to hide the panel and center it; a track with no lyrics does the same after five seconds.
- **Lyrics.** Synced lyrics come from LRCLIB when available, with a plain-text YouTube Music fallback when LRCLIB has no match. The active line is highlighted and followed automatically; scrolling manually pauses follow, and Settings → Lyrics controls auto-follow, font size and line spacing.
- **Queue and related.** The Queue tab holds what plays next (use Play next or Add to queue from any track menu); the Related tab lists related tracks from YouTube Music. Right-click a row or use `...` for Play now, Play next, Add to queue, Like, Add to playlist, Download (or Remove from download), Go to artist/album and Copy link.
- **Equalizer, speed and normalization.** Settings → Equalizer has a 10-band EQ with preamp, presets and custom bands. Settings → Playback sets playback speed (0.75×–2×), loudness normalization and audio quality (High, Normal up to 128 kbps, Data saver up to 96 kbps).

### Keep and organize

- **Library.** Like songs, create playlists, save albums and follow artists without signing in; Library keeps liked songs, playlists, saved albums, artists and history on this PC. Signed in with **More content** on, Library → YouTube Music shows your account's own library live without copying it locally.
- **Playlists.** Create local-only playlists, or turn on **Sync to YouTube Music** when creating one to keep it in two-way sync (the mode is locked after creation). Click the padlock in a playlist header to unlock drag reordering (or use Move up / Move down in the track menu); badges show Local only, Synced, Downloaded or `X/Y`.
- **Downloads.** Download a song, album or whole playlist; the queue skips songs you already have, retries temporary YouTube limits and shows per-track progress. Settings → Downloads & storage changes the download folder (default `Music\Just Beat`) and concurrency from 1 to 10 songs at once (default 2; lowering it lets active downloads finish). Downloaded songs play from disk with covers saved offline; files are audio, usually `.m4a` and sometimes `.webm` depending on the source.
- **Caches.** Settings → Downloads & storage also sets the artwork cache (default 200 MB) and song cache (default 1 GB), or turns either off. Songs you have streamed can replay without a connection until the cache evicts them, and clearing a cache never touches downloads, offline covers, likes, playlists or history.
- **Listening stats.** Settings → Listening stats turns plays recorded on this PC into a dashboard for 30 days, 6 months or all time, with hours, streaks, top tracks and artists, habits, sources and discoveries, filterable by source. **Share** copies a text summary, the `...` menu clears history after confirmation, history keeps the latest 5,000 plays, and old entries without dates or timing are left out of those totals; nothing is uploaded.
- **Backup.** Settings → Data & Backup exports playlists, liked songs, history, saved albums and artists, and settings to one JSON file, and imports it back after confirmation (import replaces the library and reloads). Logins, downloaded audio and caches are not included.

### Account and integrations

- **Optional YouTube Music sign-in.** Sign in from Settings → Account in a separate Google window; enter your password only there, as Just Beat never sees it. With **More content** on, Home and Search use your account, your playlists appear in the sidebar and Library → YouTube Music reads your account library live; signed out, everything stays local.
- **Writes happen only when you act.** Signed in with **More content** on, likes, album saves, follows and playlist edits (including synced playlist order) update the screen first and are sent to YouTube Music; if YouTube rejects a change, the app rolls it back and tells you why. There is no background sync or polling while minimized.
- **Age-restricted (18+) songs.** With Settings → Playback → **Allow age-restricted content (18+)** on (the default) and an account signed in, 18+ tracks can play and download using your session; otherwise YouTube blocks them for anonymous requests. The session is encrypted with Windows DPAPI in `account.bin`.
- **Discord Rich Presence.** Connect in Settings → Discord Rich Presence (OAuth in your browser; the local callback uses port 3000), then turn on **Enable Rich Presence**, to show the current track with album art, live progress, play/pause icons and a Listen on YouTube Music button. Dropdowns pick the details and state lines, the large-image tooltip, the large image (album art or app logo), the small image (play/pause icon or artist photo), the activity type and your real account status (Online, Idle, Do Not Disturb or Streaming); **Show when paused** is optional.
- **Discord limits.** Discord does not officially support third-party user-session presence, so use it at your own risk; logging out revokes the session and deletes `discord.bin`. If port 3000 is busy or Discord's Activity Privacy setting blocks activities, nothing appears.

### Personalize

- **Accent color.** Settings → Appearance → Accent follows the current cover (Dynamic) or uses a swatch or custom color you pick; black-and-white covers get a light neutral accent instead of a random hue.
- **Full Player background.** Settings → Full Player Background controls the reactive album-art backdrop: on/off, speed (0.2×–2×), blur passes, warp intensity, audio reactivity and saturation, with a live preview.
- **Motion.** Settings → Appearance → Motion sets the motion speed (Slow, Normal, Fast or a 0.5–2× multiplier, where below 1× runs faster) and has a single Animations switch. With Animations off, transitions are instant and the Full Player backdrop becomes a static blurred cover.
- **Interface.** Settings → Interface switches the sidebar between Slim, Normal and Wide and toggles explicit `E` badges and track numbers; the window remembers its size and position between launches.
- **Sleep timer.** Click the moon button beside the volume (or in the Full Player) to stop after a set time (1–480 minutes, presets 5m–1h), a number of songs (1–100, optionally counting only songs you heard at least 90% of), or the end of the queue. Timers can wait for the current song to finish, fade out over 5–20 seconds and then **Pause**, **Sleep** or **Shut down**; the player bar shows the countdown or songs left, and defaults for new timers are in Settings → Playback → Sleep timer defaults.

> **Sleep and Shut down really affect Windows.** They require a press-and-hold on Start, then show a full-screen 10-second countdown that Esc or closing the app cancels. Save your work first.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Play / pause |
| `/` | Focus search |
| `M` | Mute / unmute |
| `L` | Like the current song |
| `Q` | Open the Queue tab in the Now Playing panel |
| `F` | Open the Full Player (while a song is loaded) |
| `F11` | Toggle full screen |
| `Ctrl + ←` / `Ctrl + →` | Previous / next track |
| `Ctrl + ↑` / `Ctrl + ↓` | Volume up / down |
| `Esc` | Close a menu, dialog, volume popover or the Full Player |
| Media keys | Play / pause, next, previous, stop |

Shortcuts other than `Esc`, `F11` and the Windows media keys are ignored while typing in a text box. `L` and `F` do nothing when no song is loaded.

## Screenshots

The Home screen is at the top of this page. A few more views:

| | |
| --- | --- |
| <img src="docs/screenshots/library.jpg" width="100%" alt="Library page with liked songs, playlists, albums and artists"> | <img src="docs/screenshots/playlist.jpg" width="100%" alt="Midnight Drive playlist with Local only and Downloaded badges"> |
| Library keeps liked songs, playlists, albums, artists and history together. | A local playlist with Local only and Downloaded badges. |
| <img src="docs/screenshots/artist.jpg" width="100%" alt="Radiohead artist page with Latest release and Top Songs"> | <img src="docs/screenshots/stats.jpg" width="100%" alt="Listening stats dashboard for the last 30 days"> |
| Artist pages show Latest release, Top Songs and the full catalog behind See all. | Listening stats built from plays recorded on this PC. |
| <img src="docs/screenshots/player.jpg" width="100%" alt="Full Player with synced lyrics beside the album cover"> | <img src="docs/screenshots/player-cover.jpg" width="100%" alt="Full Player with the panel hidden and the cover centered over the warped backdrop"> |
| Full Player with synced lyrics beside the cover. | The same Full Player with the panel hidden and the cover centered over the backdrop. |

## Privacy and your files

- **On this PC.** Library, playlists, history and settings are in `%APPDATA%\Just Beat\library.json`; downloads go to `%USERPROFILE%\Music\Just Beat` by default (changeable in Settings → Downloads & storage). Artwork and song caches and offline covers live under `%APPDATA%\Just Beat`, and the app's local server listens only on `127.0.0.1` on a random port.
- **YouTube and Google.** Browsing, search, streams, downloads and artwork contact YouTube Music and Google; artwork goes through a proxy that only fetches from allowlisted YouTube and Google image hosts. Streams and downloads are resolved by the bundled `yt-dlp.exe`.
- **Lyrics.** Lyrics are requested from LRCLIB (`lrclib.net`), falling back to YouTube Music when LRCLIB has no match.
- **GitHub.** Packaged builds check GitHub Releases for updates shortly after launch and when you click **Check for Updates** in Settings → About; an update is downloaded only after you choose to, and then installs when you restart from the update pill or quit the app. Update checks do nothing in a development build.
- **Discord.** Only contacted when you connect it in Settings (OAuth, API, gateway and image CDN). If you pick the app logo as a Discord image or a track has no cover, the app asks Discord to show the Just Beat logo hosted on `raw.githubusercontent.com`.
- **Sessions and uninstalling.** A YouTube Music session (`account.bin`) or Discord session (`discord.bin`) is stored encrypted with Windows DPAPI and deleted when you sign out or log out. The uninstaller asks whether to delete `%APPDATA%\Just Beat` and `%LOCALAPPDATA%\Just Beat`; **No** keeps them for a reinstall, while downloads in `Music\Just Beat` are never removed.
- **No telemetry.** The app has no analytics and sends nothing to the developer. There is no background account sync; writes reach YouTube Music only when you make them.

## Limitations and troubleshooting

- **Not affiliated with YouTube or Google.** Content availability depends on your region and on YouTube Music. Uploads, podcasts, private or members-only playback, Spotify import, Last.fm scrobbling, casting and Android Auto are not included.
- **"Could not resolve stream" or playback stops working.** The bundled yt-dlp may be out of date after a YouTube change; replace `resources\yt-dlp.exe` in the install folder with the latest `yt-dlp.exe` from the [yt-dlp releases](https://github.com/yt-dlp/yt-dlp/releases) and keep the file name. Reinstalling the app is not needed.
- **No lyrics or plain lyrics only.** Lyrics need a match on LRCLIB or YouTube Music; unsynced lyrics are shown as plain text and never auto-scroll.
- **18+ songs do not play.** They need an account signed in and **Allow age-restricted content (18+)** on in Settings → Playback; without both, YouTube blocks them for anonymous requests.
- **Backups do not cover everything.** YouTube Music and Discord logins, downloaded audio and caches are not in a backup; sign in again and re-download songs on a new PC.
- **Discord issues.** Presence uses an unofficial user session at your own risk; sign-in needs local port 3000 free, and Discord's Activity Privacy setting must allow activities. If your account status does not change, log out and connect again.
- **Other playback errors.** Click an error notification to open stream diagnostics; a failed track is retried before it is skipped. Downloads that fail because of temporary YouTube limits are retried automatically.

## Build from source

You need Windows 10 or 11 (64-bit), npm and Node.js 22.12 or newer (Node 22 is required for packaging; newer Node versions work for development).

```powershell
git clone https://github.com/Nas1-Goreng/JustBeat.git
cd JustBeat
npm install
npm start
```

`npm run build:win` builds the NSIS installer into `dist/` using the bundled `tools/yt-dlp.exe`. `npm run release:win` publishes it to GitHub Releases and needs a `GH_TOKEN` with write access to the repository. The [development guide](DEVELOPMENT.md) covers the project layout, API, probes and release steps; shipped user help is in [README.txt](README.txt).

## What's new

**v1.0.5** added the redesigned Full Player with synced lyrics beside the cover and a reactive warped backdrop, new Settings pages (Full Player Background, Lyrics, Interface and Sleep timer defaults) plus Motion controls in Appearance, download concurrency from 1 to 10, and a slimmer package (about 11 MB smaller installer, about 68 MB smaller installed app) with faster startup. Full notes for every 1.0.5 change are in [CHANGELOG.md](CHANGELOG.md).

## Credits and license

Built with [Electron](https://www.electronjs.org/), [youtubei.js](https://github.com/LuanRT/YouTube.js), [yt-dlp](https://github.com/yt-dlp/yt-dlp), [LRCLIB](https://lrclib.net/), Kawarp (`@kawarp/core`, Full Player background), [@xhayper/discord-rpc](https://github.com/xhayper/discord-rpc) and [ws](https://github.com/websockets/ws). Icons are Material Symbols Rounded (Apache-2.0), with the Coolicons 5.5.0 set (MIT) kept as a backup. Full credits are in [README.txt](README.txt).

Just Beat is free software under the [GPL-3.0 license](LICENSE); you can redistribute it and/or modify it under those terms. Not affiliated with YouTube or Google.
