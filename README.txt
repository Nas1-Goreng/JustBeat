Just Beat for Windows
Version 1.0.5 - Windows installer

Just Beat is a desktop music client for Windows 10/11, built from scratch for
YouTube Music. Browse and search YouTube Music, play albums, artists and
playlists, follow synced lyrics, keep a local library, download tracks for
offline listening, and shape the sound with a 10-band equalizer.

This is a community desktop app, not an official YouTube or Google product. It is
not affiliated with YouTube or Google. Music is streamed from YouTube; please
support the artists and rights holders.


WHAT'S NEW IN THIS BUILD

VERSION 1.0.5 HIGHLIGHTS
- The Home page no longer shows a "JUST BEAT FOR WINDOWS" badge above the
  greeting. It opens straight to your greeting, stats and Quick picks, with a
  muted Sparkles line under the greeting that rotates splash lines by time of
  day. The lines live in renderer/data/splash-texts.json: morning, afternoon,
  evening and lateNight buckets, an allTime list available at every hour, and
  optional hourGated lists for specific hours. A new line is picked when the
  app opens and when the greeting changes, without immediate repeats, and the
  old subtitle ("Your music, your soundtrack. Pick up where you left off.") is
  kept as the fallback if the file cannot load. Settings > About and
  Acknowledgements now use platform-neutral wording ("A desktop YouTube Music
  client." and "Just Beat builds on the work of these open-source projects.");
  the Version 1.0.5 and Windows x64 platform labels are unchanged.
- The top title bar no longer repeats the app logo, "Just Beat" name or
  "Desktop" pill; it keeps only the drag area and window controls. Under the
  "Just Beat" name in the left sidebar, the version now appears instead of
  "for Windows" (Version 1.0.5).
- Press F11 to toggle full screen. In full screen the custom title bar hides so
  the app fills the whole display; press F11 again to return to the normal
  window with its previous size and position. F11 works even while typing in
  the search box.
- Settings is now a two-column folder index. The Settings page shows your
  account banner, an Essentials row (Appearance, Playback, Lyrics, Interface)
  and eleven clear cards in two columns: on the left, Player & content
  (Equalizer, Full Player Background, Sleep timer defaults) above System (About
  Just Beat); on the right, Storage (Downloads & storage, Data & Backup) above
  Listening (Listening stats), so System and Listening sit side by side on the
  same row. Each card opens its own page
  with a Back button and a Settings / Page breadcrumb; Account and Discord Rich
  Presence are one click away too. The root stays slim with a single footer
  line, while Settings > About Just Beat holds the app version, Release notes,
  Check for Updates, project and issue links, then two columns with Credits on
  the left (the open-source projects it builds on) and Legal & Source on the
  right (license, source code and release notes). Every page fits the 1100x720
  minimum window and the 1440x900 layout without sideways scrolling.
- In the Full Player, the grey "E" badge is now centered on the first line of
  the song title, so it lines up with the title instead of sitting low and
  stays beside the first line when a long title wraps.
- Settings > Equalizer combines Preamp, Preset and Bands in one clean card
  with subtle dividers, so the whole EQ lives on a single panel.
- The Artist Songs page header is cleaner: only the artist's profile picture
  and name remain beside the Back button ("All songs" and its music icon are
  gone), and the "#" column heading now lines up with the track numbers below.
- Every track list now opens with the same column-header row as Artist Songs.
  Albums, playlists, Liked songs, Library and account lists show `#`, `Title`,
  `Album` and `Time`; search results and Artist Top Songs show `#`, `Title`,
  `Plays` and `Time`; Artist Songs keeps `#`, `Title`, `Plays`, `Release` and
  `Time`. Plays and Time are right-aligned, the `#` heading is centered over
  the track numbers, and empty lists show no header. The Downloads page keeps
  its own card list without a track header.
- Home no longer flickers when you return to it. Quick picks now refresh only
  when the local calendar day changes (for example, when you open the app on
  the 26th, return to Home, or refocus the window) instead of reloading every
  time you play a song. The row mixes songs from your local listening history
  ("You play this"), discoveries related to your most-played artists ("More
  like ...") and fresh YouTube Music picks, then rotates to new choices the
  next day. Plays you make today count toward the next local day's picks;
  clearing listening history still rebuilds the row on the next Home visit.
  With no history it still refreshes daily with fresh picks.
- "Jump back in" now shows each song only once. If you play a song again, its
  card moves back to the left instead of appearing twice.
- Settings > Listening stats is now a full dashboard built from real local
  history only: 30 days / 6 months / All time ranges, a source filter (On this
  PC, Offline downloads, Cached streams, plus Unknown when old entries have no
  source), total time with comparisons, a daily chart, a 10-week timeline and
  streak, a weekday x hour listening clock, top tracks and artists, monthly
  habits, source shares and discoveries, plus Share and a "..." menu with Clear
  listening history. Plays are now tracked individually with real listening
  time; old entries without a date or timing are shown honestly instead of
  being guessed. Top tracks and On repeat rows play their full ranked list
  (next/previous and the "..." track menu work), artist and album names open
  their pages, Top artists/discoveries/album cards are clickable, and covers
  load lazily with offline covers preferred and real artist art where it can
  be found. Nothing is uploaded. Discord Rich Presence now has its own
  page with all controls visible even before you connect, and Account has an
  Integrations shortcut to it.
- Album pages now show the artist's profile picture in the artist card next to
  the album cover, using the same cached artist lookup as Listening stats. If
  the picture is still loading or cannot be found, the card shows a centered
  user icon inside its circle instead of a misaligned one.
- Listening stats rows now take their colour from the artwork. Top tracks bars
  use that track's cover and Top artists rows use the artist's picture,
  lightened just enough to stay readable on the dark card. Missing, failed or
  grey artwork keeps the usual amber accent or artist-name colour, so a row
  never loses its bar.
- Search is cleaner and keeps working when one request fails. Podcasts and
  podcast episodes are gone, very long non-music uploads (20 minutes or more
  with no music markers) are hidden while Official Audio and Full Album
  uploads stay, incidental letter matches are hidden for normal word searches,
  and the same track never appears as both a song and a video. Case, spacing
  and ranking work as before. If the general search request fails, the typed
  artist, album and playlist matches still appear; a failed or partial search
  is never cached, so searching again (including after signing in) fetches
  fresh results, and the usual error shows when nothing usable survives.
- Artist pages stay compact: a Latest release card with Play and Add buttons,
  Top Songs (five tracks with play counts when available) and the original
  artist shelves (Singles & EPs, Videos, Fans also like and so on). The Top
  Songs header has a subtle "See all" button that opens
  a dedicated Artist Songs page listing every song from the artist's albums,
  singles and EPs, sorted by most played first, with the release name,
  duration, like and "..." actions; clicking a row plays the list in that
  order and Back returns you to the artist page where you left off. Play on the
  Latest release card loads the release's tracks and queues the whole release
  in order with a loading state (and an error that plays nothing if it fails);
  Add loads the same track list and opens the add-to-playlist picker with the
  subtitle "N songs · <release title>", then adds every song to the playlist
  you pick (or a New playlist) and tells you what was added or was already
  there. Clicking the card or pressing Enter opens the release page, and the
  Play and Add buttons take priority over the card. Failed releases retry
  quietly in the background and anything loaded appears as a normal catalog;
  the Artist Songs page shows a calm "Songs unavailable" message with a small
  Retry only when nothing loads, while the main Artist page falls back to its
  own Top Songs and Latest release with no extra error UI. The custom Albums
  and Singles & EPs blocks are gone, as are the old Top songs / New
  releases / Old releases switcher and the inline Explore discography button.
- Dropdown and context menus close when the page or content scrolls, while
  scrolling inside the menu itself keeps it open.
- A downloaded track's menu now offers "Remove from download" with a trash
  icon instead of Download. It removes the local download and never starts a
  new one; tracks that are not downloaded still show Download.
- Error states centre the refresh icon and "Try again" label together as one
  pair inside the button.
- Settings fixes: reset buttons now match the section they sit in, the Full
  Player Background preview stays live, the download concurrency slider, value
  and warning always agree, and the old sample labels are gone. Everything you
  set is still saved automatically and restored from a
  backup without restarting.
- Settings validation now covers every saved setting, not only the newest
  controls. Values from a backup or the local settings API are limited to known
  settings, wrong types and malformed values fall back to their defaults,
  out-of-range numbers are clamped, and unknown fields are dropped before
  anything is saved.
- The whole interface now shares one tiered motion system. Buttons acknowledge
  in about 130 ms, controls in 160-180 ms, hover in about 260 ms, menus in
  260 ms, dialogs in 280 ms, page changes in 320 ms and the full player in
  340 ms, each with an easing curve that suits it.
- Hover effects are back: cards lift 4 px with a soft shadow, their artwork
  zooms to 1.06 and the play button fades in, while track rows, sidebar
  playlists and buttons respond again without feeling sluggish.
- Pages fade and lift in when you open them; switching a library tab or
  refreshing the same page only fades, so your scroll position and the rest of
  the window stay put. Menus, dialogs and the full player also animate closed,
  and clicks pass through immediately so a fast second action never hits a
  fading panel.
- Liking a song pops the heart once, active tab pills scale in, and the side
  panel and full player fade new content in without moving lyrics or the scroll
  position. The equalizer bars, loading placeholders and download progress ring
  are unchanged.
- The Animations switch in Settings is now the only motion control. Turning it
  off makes every transition instant, skips the animated menu, dialog and full
  player exits, stops the full player backdrop and changes the accent color
  immediately. The Windows "reduce motion" setting no longer overrides the app.
  Dragging the seek or volume slider, lyric highlighting and download progress
  never lag behind the pointer.
- Lyrics now glide instead of jumping. When the highlighted line changes it
  eases into the center over about 0.4 seconds, and if the song moves on again
  mid-glide the new line takes over from wherever the list is, without a stutter
  or a queue of old scrolls. Scrolling yourself - wheel, touch, dragging the
  scrollbar or the arrow/page keys - stops the glide at once and keeps your
  place. Pages, playlist lists, dialogs and the Queue/Related panels scroll
  smoothly too, but opening a page or switching a tab still starts at the top
  without gliding back. With Animations off, every scroll and lyric jump is
  instant.
- Home scrolling is smooth now. Quick picks and every shelf move sideways
  directly with a trackpad or horizontal wheel instead of snapping back, and
  scrolling down past below-the-fold shelves no longer stalls the page. Hovering
  cards while you scroll keeps up too: the lift, artwork zoom and soft shadows
  look the same, but the blur and shadow work no longer make the page stutter.
- The bottom player bar now matches the full player. Its seek bar has an amber
  played fill, a lighter buffered track and a visible round handle; drag or
  click to seek smoothly and the times stay lined up without shifting the row.
- The volume control in the player bar is now an always-visible inline slider
  beside the speaker button, so you can drag the level without opening
  anything. The speaker button mutes and unmutes, dragging above zero unmutes,
  and the bar stays in sync with the full player's volume control. Volume
  sliders use a flat, pill-shaped handle that is easier to grab; seek bars keep
  their round knob.
- The player bar has cleaner icons with no odd vertical dividers, active
  Lyrics/Queue buttons fill amber, and the Sleep timer moon sits beside the
  inline volume slider. Add to playlist lives in the full player action row and
  the track menu.
- The side Now Playing panel mirrors the full player's tabs: artwork, song
  info, a clean Lyrics / Queue / Related pill with no counts or source labels,
  no action row, and a thin scrollbar at the far right that appears only when
  you scroll yourself and fades about 2 seconds after you stop. The lyrics
  source now appears as a quiet line after the last synced lyric, and
  right-clicking Queue or Related rows opens the track menu.
- Long song titles in the full player wrap neatly and the cover shrinks just
  enough to keep the controls and action row visible at 1100x720 and above.
- The full player has a new balanced layout. Cover, title, artist and album,
  progress, transport and secondary actions sit in a golden-ratio column beside
  a flexible Lyrics / Queue / Related panel, with both centered in the window as
  one composition. The stage tops out at 88% of the window width (1400 px max)
  and the panel is capped at 720 px tall, so the cover is never pinned to the
  window edge. Titles are left-aligned and bold, the artist/album line is a
  single muted line, the seek bar matches the column with a visible handle, and
  the times sit below it. Prev, play and next stay centered on a large amber
  play button. At the minimum 1100x720 window the stage narrows and nothing
  clips.
- Lyrics, Queue and Related share one thin scrollbar at the panel's far right.
  It is hidden while the list fits and while lyrics follow the song, and it
  appears only when you scroll yourself: wheel, touch, arrow/page keys or
  dragging the bar. It fades out about 2 seconds after you stop, and centering a
  lyric line never flashes it. Because it draws over the panel, text never
  shifts when it appears or disappears.
- Click the album cover to focus it. The art is a button: click it to hide the
  right panel and center the cover, title, controls and actions, then click it
  again to bring the split back. A soft hover/focus wash and a "Show cover only"
  / "Show lyrics panel" tooltip make it easy to find, and Enter or Space works
  when it has focus.
- The full player now paints a soft, warped copy of the album art behind the
  controls. It drifts while music plays and reacts to the bass and overall level,
  then settles back down; changing track crossfades the new cover over about a
  second. Turning animations off, or a graphics driver without WebGL, shows a
  static blurred cover instead. The effect runs only while the full player is
  open.
- The full player now has a clean Lyrics / Queue / Related tab pill with no
  counts or badges. Pick one and it stays selected until you close the app;
  Lyrics is the default. The pill sits above the cover, right-aligned with the
  panel, so the cover and the tab content line up at the top. In centered
  cover-only mode the tab bar fades out, so it cannot be clicked or reached
  with Tab; click the cover to bring the split and the bar back. The panel keeps
  the same size on every tab, so switching no longer shifts the artwork or
  moves the controls. The lyrics source (LRCLIB or YouTube Music) is a quiet
  line after the last lyric instead of a label in the tab bar.
- Queue and Related inside the full player now match the side panel. Queue shows
  the current song and what plays next, click a row to jump, and removing a song
  no longer interrupts the one that is playing. Related offers the same
  suggestions and starts a radio the same way. Right-click any Queue or Related
  row for the same track menu as the player bar: Play now, Play next, Add to
  queue, Like, Add to playlist, Download, Go to artist/album or Copy link.
- The extra queue icon under the full player controls is gone. It looked like a
  shuffle button for the queue. Like, Download, Add to playlist, Sleep timer and
  Volume are in the action row, and the player bar's queue button still opens
  the side panel.
- The full player action row is Like, Download, Add to playlist, Sleep timer
  moon and Volume, in that order, with no divider. Add to playlist opens the
  same picker as the track menu for the song that is playing, adds the song
  right away and shows the usual confirmation without touching playback.
  The moon opens the same Sleep timer as the player bar, fills amber while a
  timer is running, and its tooltip shows the time or track count left. The
  speaker icon expands a compact volume slider in place; it uses the same output
  level as the player-bar slider and closes with Esc, an outside click, or
  another click on the icon.
- When a track has no lyrics, the full player keeps the "No lyrics found"
  message in the right panel for five seconds, then fades out the right panel
  and the Lyrics / Queue / Related bar and centers the artwork, title, artist,
  controls and action row. The centered cover stays clean with no pill or badge
  over the artwork. Clicking the cover centers it right away and clicking it
  again brings the split and the tab bar back; restoring the split starts the
  five-second rule again. A new track or new lyrics reset it, and the animations
  setting turns the fade off (the bar hides and reappears right away).
- Dynamic accent from album art now stays in place when you change volume or
  mute from the bottom bar or the full player. The sampled color is kept for
  the current song, custom accent still uses your chosen color, and a song with
  no cover falls back to amber as before.
- With the dynamic accent on, the accent color now fades smoothly between songs
  over about 0.65 seconds instead of jumping. Skipping tracks quickly restarts
  the fade from the color currently on screen. Custom accent still applies
  instantly, a song without cover fades back to amber, and turning animations
  off makes every color change instant.
- Album colors are read correctly now. The dynamic accent sampler ignores
  near-black and near-white pixels and lets the largest vibrant region pick the
  hue, so a blue cover with faces or a warm logo stays blue instead of turning
  cream. Black-and-white covers use a light neutral accent instead of black or
  amber; amber is only for a song with no cover or an image that fails to load.
- Full player lyrics now follow the song properly. The current line is centered
  the moment you open the player, change track, or switch back to Lyrics.
  Scrolling pauses following, and it resumes after 3 seconds only when the
  highlighted line is still partly on screen. A wheel, touch or scrollbar drag
  cancels any smooth centering scroll immediately, so a small manual scroll no
  longer springs back. Long wrapped lines no longer push their neighbours
  around, lyrics never create a sideways scrollbar, and the dead space under the
  last line is gone.
- Settings > Full Player Background controls the backdrop. Control
  whether the backdrop reacts to audio, its animation speed (Slow, Normal, Fast
  or a 0.2x-2x slider), blur passes, warp intensity, audio reactivity and
  saturation, then reset to defaults. The preview card is now about 360 px
  tall and shows the current song's cover as a centred square (about 16 px
  rounded corners with a soft shadow) over the animated blur; with no track or
  usable artwork it shows the centred Just Beat logo. The old brown fallback
  is gone: the gradient is derived from your current accent (about 50% accent
  fading to black) and follows accent changes live. The badge, track chip,
  live canvas and controls are unchanged, and the real Full Player is
  untouched. The live preview updates as you change values, pauses when the
  window is hidden and closes when you leave Settings. Turning animations off
  still shows the static blurred cover.
- Settings > Lyrics lets you turn auto-follow on or off,
  pick Small, Medium or Large lyrics or drag a 12-28 px custom font size, pick
  Compact, Normal or Relaxed line spacing or drag a 1.0-2.2 custom value, and
  reset the section to defaults. A live preview shows the result and both the
  side panel and full player lyrics follow it. With auto-follow off the active
  line still highlights, but the lyrics no longer scroll or resume on their own.
- Settings > Sleep timer defaults sets fade-out seconds (5-20), the
  default action (Pause, Sleep or Shut down), Finish current song and Count
  skipped tracks, with Reset to defaults. New Sleep Timer dialogs start with
  these values; a timer that is already running keeps its own settings, and
  changing values inside the dialog never overwrites your defaults.
- All 15 new settings are saved to your library and validated: out-of-range or
  wrong-type values from a backup or the local settings API fall back to
  defaults, and a backup imports them cleanly.
- Settings > Appearance has a Motion section. Pick Slow 1.5x, Normal 1.0x
  or Fast 0.65x, or drag the custom speed slider from 0.5x to 2x (above 1x is
  slower, below 1x is faster). The change applies live to page, menu, dialog,
  full player, lyric, accent and toast motion, while seek, volume, progress,
  downloads and audio timing stay untouched. Turning Animations off still makes
  everything instant.
- Settings > Downloads & storage has Download concurrency (1-10, default 2).
  Drag the Songs at once slider to pick any limit from 1 to 10.
  Raising the limit starts waiting downloads right away (about 250 ms apart);
  lowering it lets active downloads finish and only delays new ones. A note
  warns at 3-4 downloads and turns to a stronger warning at 5-10, with Reset
  concurrency. The value is also applied to the live queue after a backup import.
- Settings > Interface lets you pick a Slim, Normal or
  Wide sidebar, and toggle Show explicit badges and Show track numbers. The
  layout keeps working without sideways scrolling at the minimum 1100x720
  window too, with the wide sidebar capped on smaller windows.
- All 5 additional settings are saved, validated and sanitized on load and
  backup import just like the 15 above, keeping the shipped default for
  out-of-range or wrong-type values.
- Settings now stay consistent even when saves are slow or fail. The value you
  pick last always wins (a slow slider save can no longer overwrite a preset or
  Reset), only one settings save runs at a time, and if a save fails the
  control, label and live preview snap back to the saved value with an error
  notice you can click for details. Presets and Reset buttons cancel leftover
  slider edits first, and dragging or using arrow keys on a slider is never
  interrupted by a pending save.
- Importing a backup applies every restored setting immediately without a
  restart: motion speed, sidebar width, explicit badges and track numbers,
  download concurrency, cache limits, lyric text size and spacing, and lyric
  auto-follow (which re-centers the highlighted line right away). Turning lyric
  auto-follow off while a line is still scrolling stops the scroll immediately,
  and turning it back on centers the current line.
- If the Full Player Background preview could not start (for example after a
  graphics driver hiccup), toggling Reactive off and on again retries it in
  place without closing or rebuilding Settings.
- A smaller installer and faster startup: the setup is about 11 MB smaller and
  the unpacked app about 68 MB smaller because the packaged app now ships only
  the English (US) Chromium locale and leaves out source maps, the unused
  youtubei.js browser bundle and the two backup icon sets (those stay in the
  source tree). Startup loads Discord and update helpers only when needed,
  fetches updater and Discord status alongside your account and library, and
  gets to the Home screen sooner while using slightly less memory. On the
  measured 1.0.5 build, cold-start shell time fell about 15% and Home-ready
  time about 7.5%.

VERSION 1.0.4 HIGHLIGHTS
- Fixed YouTube download errors by updating the core engine (yt-dlp) and
  improving format compatibility. YouTube changed its backend, and the older
  engine could fail with "Requested format is not available". This build uses
  yt-dlp 2026.12.06 and tries m4a, then webm, then any best audio, and finally
  any best format before giving up.
- Security and stability fixes. The artwork proxy now rejects redirects that
  leave YouTube/Google or point at your own machine. Signing out of Discord no
  longer risks an old, slow connection coming back to life. Very fast Like or
  Save clicks keep the heart and library in sync even when a request fails, and
  a stream that stops sending data no longer hangs playback forever.
- Faster navigation no longer gets overtaken. If you open album A and then
  quickly album B, or leave Home while it is still loading, the page you chose
  last stays on screen instead of being replaced by the slower earlier response.
  The same applies to rapid searches. Imported backups with invalid settings now
  fall back to safe defaults, and a finished download shows one completion
  notice instead of two.
- The local server is locked down. It only answers requests addressed to
  127.0.0.1 or localhost on its own port, so a public page cannot reach it by
  pointing a domain at your machine. Malformed requests get a clean 400 instead
  of a server error, internal failure text is no longer shown, and the wildcard
  CORS header is gone. The folder-opening bridge opens only your download folder
  or the app's data folders and refuses executables. Health reports the real
  version, a failed download shows a simple message, and a Home refresh
  requested while Home is already loading now runs instead of being lost.
- New Sleep Timer. The moon button beside the volume control offers Time,
  Tracks and End of queue modes, an optional Fade out, Finish current song, and
  Pause / Sleep / Shut down actions. The action row and a 5m-1h preset strip sit
  in one redesigned panel, and the player bar shows the countdown or songs left.
  Sleep and Shut down need a press-and-hold and a 10-second countdown that you
  can cancel.
- Data & Backup. Settings > Data & Backup exports your playlists, likes,
  history, saved albums and artists, and settings to one JSON file, and imports
  it back after a confirmation. Logins and downloaded audio are NOT included.
  Import replaces the library and reloads it immediately.
- Dynamic update pill. The redundant Explore button in the top-right is gone.
  When a newer version is on GitHub, an amber pill fades in showing the version
  change, for example v1.0.1 -> v1.0.2. It shows download progress and then
  offers Restart to Update. Settings > About also has Check for Updates.
  Nothing downloads until you ask.
- The in-app Update Modal now formats release notes properly. Headings, lists
  and bold text from GitHub Releases are shown as readable text instead of raw
  HTML tags.

CUSTOMIZE THE HOME SPLASH LINES

The short line under the Home greeting is picked at random by time of day
and lives in one plain text file:
  renderer/data/splash-texts.json

Open it in Notepad, edit or add lines, save, and restart Just Beat.
- allTime: lines that can appear at any hour.
- morning: 05:00-11:59 (Good morning).
- afternoon: 12:00-17:59 (Good afternoon).
- evening: 18:00-23:59 (Good evening).
- lateNight: 00:00-04:59 (Still up?).
- hourGated (optional): extra lines for exact hours (24-hour time), for
  example { "hours": [2, 3], "texts": ["bro. go to sleep"] }.

Keep it valid JSON: double quotes around every line, commas between entries
and no comma after the last one. JSON has no comments. If the file is missing
or has a typo, Home quietly shows the built-in fallback line:
  "Your music, your soundtrack. Pick up where you left off."


MORE DETAILS
- Sleep timer. A new moon button sits next to the volume control and shows the
  remaining time (01:00) or song count (Tracks: 3 left) right in the player bar.
  Open it to stop playback after a set time or a number of songs, or when the
  current queue ends. The panel has Time/Tracks/End of queue tabs, presets from
  5 minutes to 1 hour, a large minutes dial, a live "Stops at" clock time, and
  big Finish current song and Fade out switches. One compact row picks Pause,
  Sleep or Shut down. The timer now waits for the current song, fades the
  volume, then pauses, so a countdown can no longer leave music playing.
- Sleep and shutdown need a short press-and-hold on Start, then show a
  full-screen 10-second countdown that you can cancel with the button or Esc.
  When the countdown reaches zero, Windows shuts down or sleeps, so save your
  work first.
- Sleep timer fixes: the fade now uses the same master output gain as the volume
  slider, so it lowers the real speaker level rather than only the on-screen
  bar. The timer also pauses half a second before the song ends and blocks every
  automatic Next while it stops, so "Finish current song" can no longer advance
  to the next track. Cancelling during the fade, pausing, or changing track
  restores your volume immediately. Starting a new timer replaces the old one
  cleanly, closing the app during the countdown cancels it, and the minimum is
  now 1 minute or 1 track.
- Settings > Data & Backup can export your library to a JSON file and import it
  again. A backup contains playlists, likes, history, saved albums and artists,
  and settings, so you can move to another PC or undo a mistake. Logins and
  downloaded audio files are NOT included. Importing replaces the current
  library after a confirmation, and the app reloads it immediately.
- Updates now happen inside the app. When a newer version is on GitHub, a small
  amber pill appears in the top-right corner showing the version change, for
  example v1.0.1 → v1.0.2. Click it to read the release notes and choose Update
  Now; the pill shows download progress and then offers Restart to Update.
  Nothing downloads until you ask. Settings > About also has a Check for Updates
  button.
- Artwork loading is safer. Cover images may redirect at most three times, only
  within YouTube/Google image hosts, and never to localhost or a private
  network address. A redirect that ends on a web page instead of an image is
  rejected, so a bad URL cannot be used to probe your network.
- Discord state is cleaner. If you sign out or reconnect while the connection is
  still starting, the old attempt is closed and ignored instead of switching
  Rich Presence back on with the previous account.
- Fast clicking is safe. Like, saved albums, followed artists and Save playlist
  send one request at a time. If you click twice quickly and a request fails,
  the screen returns to the state the server last confirmed instead of the
  opposite of what is saved.
- Playback no longer waits forever on a dead connection. If a stream stops
  sending audio for 15 seconds, the app aborts it and moves on with the usual
  error handling; background prefetch uses the same guard.
- Page loads finish in order. A slow request for a page you already navigated
  away from is ignored, so album B cannot be replaced by album A, Home cannot
  redraw over Settings, and an older search cannot overwrite a newer one.
- Backup import is checked. Settings from a backup file are rebuilt from the
  known options: unknown values are dropped, wrong types or out-of-range numbers
  use the normal defaults, and the equalizer keeps exactly ten bands. A
  hand-edited backup cannot put playback speed, volume, caches or Discord
  options into an invalid state.
- Download notices are one-time. The app skips a poll while the previous one is
  still running and only announces a download when it actually finishes after
  being queued or downloading. A track that was already complete at launch does
  not pop a toast.
- Just Beat now has a Windows installer. Run the setup .exe once; later versions
  can be downloaded from the update pill and install when you quit, or
  immediately when you click Restart to Update. The portable zip is retired.
- The app is now called Just Beat. The name, executable, window title, About
  box, install folder and every screen use the new brand, the app icon is a
  new mark, and the default accent is warm amber instead of pink.
  Windows uses the dark tile icon on the desktop, Start menu, taskbar and
  Alt-Tab, while the title bar, sidebar and About box use the transparent mark.
- This is a fresh start. Just Beat keeps its data in %APPDATA%\Just Beat and
  saves downloads to Music\Just Beat by default. Sign in to YouTube Music and
  Discord again in Settings.
- Discord album artwork now appears reliably on the Rich Presence card. The
  cover is sent in the image slot Discord actually renders, YouTube's expiring
  link parameters are removed first, and a song without a usable cover falls
  back to the Just Beat logo instead of leaving the large image empty.
- Discord Rich Presence is here. Connect your Discord account in Settings >
  Discord Rich Presence, then turn on "Enable Rich Presence" to show the song
  you are listening to on your Discord profile: title, artist, album art, a play
  or pause icon, progress while playing, and a "Listen on YouTube Music" button.
  Six dropdowns let you choose the two text lines, the large-image tooltip, the
  large image (album art or app logo), the small image (play/pause or artist
  artwork) and the account status, with a live preview above them. Choose
  whether the activity stays visible while paused and whether Discord labels it
  as Listening (the default), Playing, Watching or Competing. The Discord
  session is stored encrypted on this PC. See DISCORD RICH PRESENCE below.
- Discord Rich Presence can now change your real Discord account status too.
  Online, Idle and Do Not Disturb show the matching dot in Discord, and
  Streaming keeps you Online while the activity type labels the card. The
  status is written to your Discord account settings so it appears on every
  Discord client, not only on this connection. This needs the
  sdk.social_layer_presence permission, so if you connected Discord before this
  build, log out and connect again once. The play/pause badge on the account
  activity now uses Discord's uploaded assets by id instead of showing a
  question mark. Changing a Discord option now updates the Settings card and its
  preview in place, so the page no longer flashes while the status syncs.
  Discord does not officially support third-party user-session presence; use it
  at your own risk.
- Explicit songs now show a small grey "E" right after the title. The badge
  appears in search results, playlists, albums, the queue, the player bar, the
  now-playing panel, the full player and Downloads, and stays visible even when
  a long title is shortened with an ellipsis.
- Settings > Playback has a new "Allow age-restricted content (18+)" switch, on
  by default. When you are signed in, the app can use your YouTube Music session
  to resolve 18+ tracks and downloads. Turn it off, or sign out, and streaming
  stays anonymous as before. If an age-restricted song still cannot play, the
  message tells you whether to sign in or check this setting.
- The player bar now has a three-dot menu right next to the like heart. It opens
  the usual song menu: play now, play next, add to queue, like, add to a
  playlist, download, go to the artist, go to the album, and copy the song link.
  It is greyed out when nothing is playing.
- Right-click any song in the Queue tab to open that same menu for that song.
  Right-clicking never changes what is playing. The Related tab keeps the normal
  right-click behavior.
- Every artist name is now a link. Click an artist in a song row, the player
  bar, the now-playing panel, the full player, a card subtitle, quick picks,
  Downloads or the queue to open that artist's page. The name looks exactly the
  same until you hover it, then it highlights. Left-click, Enter and Space all
  work. If a card does not carry the artist's channel id, the app looks it up
  quietly before opening the page, and falls back to the search results if no
  match is found. Clicking an artist never stops or changes what is playing.
- Deleting the last downloaded song from a playlist now returns its sidebar
  icon to the plain cloud. A saved YouTube playlist shows the cloud-download
  icon only while at least one of its songs is downloaded or still downloading.
- Downloads, playlist pages and album pages now have a Delete downloads action.
  It asks first, then removes every offline file in that scope and cancels any
  downloads still in progress. The Downloads page action clears everything.
- Deleting a synced playlist now removes it from the sidebar immediately. A
  playlist deleted on YouTube Music can no longer come back as a ghost cloud row
  from the cached account list.
- Switching Google accounts now locks playlists linked to the previous account.
  Sync, playlist download, reorder, rename and add/remove are disabled until you
  sign back into the account that owns them, so an old playlist can never be
  changed under the wrong identity. Playback still works, and "Remove from this
  PC" stays available. Owner emails are shown masked, such as
  "previ•••@gmail.com".
- The Add to playlist picker now uses the same icons as your sidebar: a folder
  for PC-only playlists, sync arrows for synced playlists, and the cloud icons
  for YouTube playlists.
- Reordering a synced playlist now works in both directions. A drag here moves
  the song on YouTube Music too; an order changed on the YouTube Music website
  is applied here the next time you open the playlist. Songs saved only on this
  PC are kept, and duplicate songs are tracked as separate entries.
- The drag handle now stays on every song while music plays. Previously the
  playing row's equalizer bars replaced the handle, so an unlocked playlist
  could not be reordered until playback stopped. The playing song can now be
  dragged like any other, and it keeps playing.
- Playlists can be reordered from a new lock in the playlist header. It sits at
  the far right of Play, Shuffle and Download; click it once to unlock the whole
  playlist, then drag the "⋮⋮" handle on any song. It stays unlocked until you
  click it again or leave the playlist, so you can move several songs in a row.
  Move up / Move down in the song's ••• menu still works. The new order saves
  immediately. For a synced playlist or one of your own YouTube playlists, the
  new position is also sent to YouTube Music; a read-only saved playlist shows a
  greyed lock and explains why. Reordering one of your own live YouTube pages
  saves a local copy automatically, so it becomes a normal saved playlist without
  a reload.
- Removing a downloaded song from a playlist is one action now. The song is
  removed and you get a plain "Removed from <playlist>" message. Its offline
  file is deleted automatically unless another playlist or download still uses
  it, in which case it is kept. The song is removed first, so a failed YouTube
  update can never delete the file by mistake.
- Your own YouTube Music playlists are now editable as soon as you open them,
  even before you save or download them. The playlist header shows a "..." menu
  with "Delete playlist from YouTube Music", and every song row offers "Remove
  from this playlist". Ownership is read from the playlist page itself, so a
  brand-new playlist created on the YouTube Music website is recognised
  immediately.
- Playlists can be downloaded in one click. The Download button on a playlist
  queues every missing song, two at a time, with a progress banner and Cancel.
  An account-only YouTube playlist offers "Save & download": it saves a copy to
  your library first, then queues the songs.
- Playlist pages and library cards now show a download badge: "✓ Downloaded"
  when every song is saved, or "X/Y" while some are. Songs already downloaded
  are skipped, so pressing Download again never duplicates work.
- Every song row shows its download state beside the track number: a clock
  while queued, a circular progress ring while downloading, a green check when
  saved, and a red mark if it failed. The ring updates in place every few
  seconds without moving the row.
- The Downloads page shows queued tracks with their place in line. Temporary
  YouTube limits (403/429) are retried automatically after 2, 5 and 10 seconds.
- Offline, rows that are not downloaded say "Not downloaded" instead of trying
  to stream and failing.
- The playlist sidebar now combines your local playlists with your YouTube
  Music playlists in one list. Each row shows a track count and an icon that
  tells you what it is: a folder for local-only, sync arrows for a synced
  playlist, a cloud download for a saved YouTube playlist with offline songs,
  and a plain cloud for a YouTube-only playlist or a saved playlist whose
  downloads were removed. Rows with downloaded songs show a thin progress
  bar under the name, and a green check appears next to the count when every
  song is saved. Downloading an account-only playlist keeps a local copy, so its
  icon switches to the saved cloud-download icon immediately. The last account
  playlist list is kept on disk so the sidebar fills instantly at startup, even
  before the network answers.
- Explore is rebuilt around real YouTube Music data: charts with a country
  picker, plus mood and genre chips. Pick one to open its playlist shelves; the
  Top artists chart is ranked with numbered cards.
- Search ignores case and spacing, ranks exact artist and album matches first,
  merges songs, artists, albums and playlists, and shows a real top-result card
  with a count on every filter.
- Search hides podcasts and podcast episodes, plus very long uploads (20
  minutes or more) that carry no music markers; Official Audio, Full Album and
  similar music uploads stay. Incidental letter matches are hidden for normal
  word searches while substring search still works for languages without
  spaces, and a song never appears twice as a song and a video.
- Artist cards have clean artwork with round Play, Shuffle and Radio actions.
  The All tab keeps artists in one row; the Artists tab shows every match in a
  grid. The artist top result adds a labelled Follow pill.
- Settings > Playback > Hide music videos hides music videos on Home, Explore and
  Search. Videos inside your playlists or public playlists are kept.
- Search rows show play counts and fill in missing track lengths.


REQUIREMENTS
- Windows 10 or Windows 11, 64-bit
- Internet connection for browsing, search and streaming
- About 350 MB of free disk space, plus room for downloads and the caches


QUICK START
1. Run Just-Beat-Setup-1.0.5.exe.
2. Choose an install folder, or keep the default, and finish the installer.
   It installs for the current user, so no admin rights are needed.
3. Launch Just Beat from the desktop shortcut or the Start menu.

Keep the installed folder intact: the app needs resources\yt-dlp.exe to resolve
audio streams and save downloads. The installer also includes the full GPL-3.0
license text.

Just Beat checks GitHub Releases after launch. When a new version is available,
an amber pill appears in the top-right corner showing the version change. Click
it to read the release notes and update now, or choose Later. The download runs
in the background and the pill turns into Restart to Update when it is ready;
you can also let it install when you quit. Settings > About has Check for
Updates for a manual check. If you used the 1.0.0 portable build, install the
.exe once and then delete the old extracted folder. Your library, settings and
downloads are kept in %APPDATA%\Just Beat and Music\Just Beat.


FEATURES
- Home, Explore and Search with filters for songs, albums, artists and playlists
- Home's Quick picks refresh when the local calendar day changes and use your
  local listening history: songs you play, related discoveries from your
  most-played artists and fresh picks, with honest fallbacks when history or
  radio is unavailable; plays and library refreshes during the day do not
  reload or repaint Home; "Hide music videos" still filters video picks
- Explore shows YouTube Music charts with a country picker, plus mood and genre
  chips that open curated playlist shelves; the Top artists chart is ranked
- Search ignores case and spacing, ranks exact artist/album matches first, and
  shows a top-result card with the official artist or best match
- Artist results sit in one scrollable row on the All tab; the Artists tab
  shows every match in a grid, with clean artwork and Play, Shuffle and Radio
  under each card, and the artist top result keeps those icons plus a labelled
  Follow pill
- Search rows show play counts and fill in missing track lengths
- Track tables start with a column-header row matching the Artist Songs header:
  `#`, `Title`, `Album` or `Plays`, and `Time` align over each list's columns;
  Plays and Time sit right-aligned, `#` is centered, and empty lists show no
  header. Downloads keeps its own card list
- Search hides podcasts, podcast episodes and very long non-music uploads,
  keeps Official Audio and Full Album uploads, and never lists the same song as
  both a song and a video
- If the general search request fails, typed artist, album and playlist results
  still appear; failed or partial searches are never cached, so searching
  again (including after signing in) fetches fresh results, and an error shows
  when nothing usable survives
- Dropdown and context menus close when the page or content scrolls, while
  scrolling inside an open menu keeps it open
- Settings > Data & Backup exports playlists, likes, history and settings to a
  JSON file and imports it again; logins and downloaded audio are not included
- Settings > Playback > Hide music videos (off by default) hides music videos on
  Home, Explore and Search; videos inside playlists are kept
- Album, artist and playlist pages, plus related tracks and radio. The artist
  card on an album page shows the artist's circular profile picture, with a
  centered user icon if it is loading or unavailable
- Artist pages show a Latest release card with Play (loads the release's
  tracks and queues the whole release in order, with a loading state and an
  error that plays nothing if it fails) and Add (opens the add-to-playlist
  picker with "N songs · <release title>" to add every song to a playlist or a
  New playlist); clicking the card or pressing Enter opens the release page.
  The page stays compact: Top Songs shows up to five tracks with play counts
  when available, followed by the original artist shelves (Singles & EPs,
  Videos, Fans also like and so on) straight from the artist page. The custom
  Albums and Singles & EPs blocks are gone. See all in the Top Songs header
  opens a dedicated Artist Songs page with every deduped song sorted by plays
  (missing counts last), newest release year and title, showing the release
  name, duration, like and "..." actions; clicking a row plays the sorted list,
  and Back restores your place on the artist page. The Artist Songs header
  shows only the artist's picture and name, and the "#" column heading lines
  up with the track numbers below it. Failed pages or tracklists
  retry quietly and loaded results appear as a normal catalog; if nothing
  loads, the Artist Songs page shows a calm "Songs unavailable" message with a
  small Retry while the main Artist page keeps its own Top Songs and Latest
  release.
- Explicit badges ("E" after the title) on every song, plus an 18+ playback
  setting that can use your signed-in session for age-restricted tracks
- Queue with play next, add to queue, shuffle and repeat
- Synced lyrics from LRCLIB and YouTube Music, with plain-text fallback. The
  full player puts Lyrics, Queue and Related in one tab bar, centers the current
  line when you open it, change track or return to Lyrics, and balances the
  cover, title, progress and transport against the panel over a blurred,
  audio-reactive cover backdrop. Click the cover to hide the panel and center
  it; a track without lyrics does the same after five seconds. Scrolling
  yourself pauses auto-follow for 3 seconds, then it resumes when the current
  line is still on screen
- Settings > Full Player Background tunes the backdrop (reactivity, speed,
  blur passes, warp intensity, audio reactivity, saturation) with a ~360 px
  live preview card showing the current cover as a centred square or the
  centred Just Beat logo when there is no track or usable artwork, over a
  fallback gradient derived from the current accent (~50% accent fading to
  black) that follows accent changes live; the real Full Player is unchanged.
  Settings > Lyrics sets auto-follow, font size and line spacing for the side
  panel and full player with a live preview
- Settings > Sleep timer defaults sets the starting fade time,
  default action, Finish current song and Count skipped tracks for new timers
- Settings > Appearance > Motion scales interface motion live (Slow 1.5x,
  Normal 1.0x, Fast 0.65x or 0.5-2x custom), while real-time controls stay
  instant
- Settings > Downloads & storage > Download concurrency runs 1-10 downloads at
  once with a single 1-10 Songs at once slider, usage warnings and Reset
  concurrency; queued jobs start about 250 ms apart and lowering the limit
  never stops active downloads
- Settings > Interface switches the sidebar between Slim, Normal
  and Wide, and hides explicit badges or track numbers
- Settings index cards are arranged in two columns and two rows: Player &
  content, then System (About Just Beat) below it on the left; Storage
  (Downloads & storage, Data & Backup), then Listening (Listening stats) below
  it on the right, so System and Listening share a row, under an
  Essentials row. Each card opens its page with Back and breadcrumb navigation,
  an Account page with a Discord shortcut, a dedicated Discord Rich Presence
  page and a Listening stats dashboard (ranges, source filter, charts, top
  lists, habits, Share and Clear history)
- Like songs, create playlists, save albums and follow artists
- One playlist sidebar for local and YouTube Music playlists. Duplicates are
  hidden, rows sort by track count, and the account list is cached for an
  instant offline start. The icon shows the mode: folder for local-only, sync
  arrows for a synced playlist, cloud download for a saved YouTube playlist
  that still has offline songs, and a plain cloud for a YouTube-only playlist
  or a saved playlist with no downloads left.
- Optional YouTube Music account: sign in with Google to see your account
  playlists, liked songs, saved albums, followed artists and YouTube history,
  personalize Home and Search, and send the likes, follows, album saves and
  playlist edits you make in the app to YouTube Music.
  Every write is optimistic: the app updates immediately, then confirms with
  YouTube in the background. If the request fails, the change is rolled back and
  you get a clear message.
- Two playlist modes, chosen when you create a playlist and locked afterwards:
  OFF stays on this PC, while ON keeps a two-way copy with YouTube Music. ON
  playlists push adds, removes and renames immediately, then refresh from
  YouTube when you open them or return to the app. Saved YouTube playlists also
  refresh when opened; a saved copy of one of your own playlists is editable and
  sends those edits back.
- Your own YouTube playlists can be edited before you save them. "Add to
  playlist" lists every playlist you own, and adding a song from a playlist page
  quietly saves a local copy first. Owned playlist pages offer "Remove from this
  playlist" and Delete. Deleting with downloads asks first, then removes that
  playlist's downloaded songs from this PC too; a song another download still
  uses is kept.
- Listening history and the Listening stats dashboard under Settings
- Discord Rich Presence with a live preview, configurable details/state/tooltip
  lines, album art or app-logo large image, play/pause or artist-artwork small
  image, a real account status (Online, Idle, Do Not Disturb or Streaming), live
  progress, a "Listen on YouTube Music" button, a paused-visibility switch and
  four activity types. Connect or log out from Settings; the Discord session is
  encrypted on this PC.
- Download tracks for offline playback, with a folder you choose and a Refresh
  button that re-checks the files the app already knows about
- Download a whole playlist or album in one click. Downloads run two at a time,
  skip songs you already have, retry temporary YouTube limits, and show a
  progress banner you can cancel. Playlist pages and library cards show
  "✓ Downloaded" or "X/Y" so you can see what is saved.
- Delete every downloaded song from the Downloads page, a playlist page or an
  album page after one confirmation. The action cancels downloads still in
  progress in that scope and removes the offline files; the Downloads page
  action clears all of them.
- A completed download's track menu offers "Remove from download" with a trash
  icon instead of Download; it removes the local download and never starts a
  new one, while tracks that are not downloaded keep the Download action
- Drag to reorder songs in any local playlist. Click the lock at the far right of
  the playlist header to unlock the whole playlist; the "⋮⋮" handle fades in on
  every row when you hover, including the song that is playing. It stays
  unlocked until you click the lock again or leave the playlist. The song's •••
  menu also has Move up and Move down for keyboard use. Synced playlists and
  copies of your own YouTube playlists send the new position to YouTube;
  read-only saved playlists show a greyed lock and keep their order locked.
- Smart Remove Track: when you remove a downloaded song from a playlist, a file
  another playlist still uses is kept automatically; otherwise the offline file
  is deleted too. Either way the playlist edit happens before the file delete,
  and the only message is "Removed from <playlist>".
- Offline covers saved with each download, so downloaded tracks keep their art
  even when the artwork cache is cleared
- Disposable artwork cache (200 MB by default, adjustable in Settings) so covers
  and thumbnails load quickly without growing without limit
- Disposable song cache (1 GB by default, adjustable in Settings) so songs you
  have already streamed replay instantly and can play again without a network
  connection until they are evicted
- 10-band equalizer with a combined Preamp, Preset and Bands panel, presets and
  custom bands, playback speed and loudness normalization
- High-resolution player artwork with an automatic maxres-to-SD fallback, and
  the next two queue covers preloaded so track changes feel instant
- Dynamic accent color pulled from the current artwork, or a color you pick
- Windows media keys and a compact keyboard shortcut set, including F11 to
  toggle full screen (the custom title bar hides while full screen)
- Frameless window with a clean title bar (drag area and window controls) and a
  sidebar brand that shows the current version
- Clickable error notifications: click one (or focus it and press Enter/Space) to
  see the failed track, upstream status, attempt counts and media error, with a
  Copy details button. Click outside the card or press Esc to close it.
- Error states show a "Try again" button with its refresh icon and label centred
  together as one pair.


YOUTUBE MUSIC ACCOUNT
Go to Settings > Account and choose "Sign in with Google". A Google sign-in
window opens; enter your password only in that window. Just Beat never sees
your password. After you finish signing in, the window shows a short
"Signing you in..." screen while the session is saved, then closes itself.

When signed in you can:
- See your YouTube Music playlists in the left sidebar together with local
  playlists. A synced playlist or saved copy appears once, with sync arrows for
  a synced playlist and a cloud download for a saved YouTube playlist that has
  offline songs; a local-only playlist shows a folder, and a playlist that only
  exists on YouTube (or a saved playlist with no downloads left) shows a plain
  cloud and opens the normal YouTube playlist page. The sidebar
  uses the last saved account list at
  startup and refreshes quietly, so a temporary network failure does not empty
  it. Press Refresh on a YouTube Music library tab and the sidebar refreshes
  too, so a playlist created on YouTube Music shows up in both places.
- See "Your YouTube Music playlists" on Home while "More content" is on.
- Switch Library between "This PC" and "YouTube Music" at the top of the page.
  The account side has Liked songs, Playlists, Songs, Albums and Artists tabs,
  read live from your account. It is never copied into the library on this PC,
  so nothing is duplicated or left behind after you sign out. Use Refresh on a
  tab to fetch it again.
- Open the "YouTube history" tab under "This PC" in Library to see recent plays
  from your YouTube Music account. This is separate from the listening history
  stored on this PC.
- Turn "More content" on or off. When it is on, Home and Search use your account,
  which can change what appears and may include premium-only albums. When it is
  off, browsing stays anonymous and the account playlist shelf is hidden, even
  if you are signed in.

ACCOUNT WRITES
While signed in with "More content" on, actions you take are also sent to your
YouTube Music account:
- Like or unlike a song, save or remove an album, and follow or unfollow an
  artist.
- Save a YouTube Music playlist to your library, or remove it again.
- Create a playlist, rename it, add or remove songs, and delete it. When you
  delete a playlist you created, "Delete from YouTube Music too" is checked by
  default; clear it to remove only the copy on this PC.
- Edit one of your own YouTube playlists even if you never saved it: the picker
  lists all of them, and the first change saves a local copy automatically. You
  can remove a song from its page, and the playlist header's "..." menu deletes
  the playlist from YouTube Music (asking first, and cleaning up that playlist's
  downloads when it has any).
- Remove a downloaded song from a playlist without losing a file another
  playlist still needs. If the file is used elsewhere it stays; if only this
  playlist used it, the offline file is deleted too. The song is removed from the
  playlist first, then the file, so a failed YouTube update leaves the file
  alone.
- A saved copy of a YouTube playlist you do not own is read-only: its edit
  actions are hidden, and you can remove the copy without changing the original.
  A copy of one of your own YouTube playlists can be renamed, edited and deleted,
  and those changes are sent to YouTube.

The app applies your change immediately and sends it to YouTube in the
background. On success nothing else happens. If YouTube rejects the request,
the change is undone automatically and a message explains why. If the session
has expired, the app rolls the change back, signs you out and asks you to sign
in again; your local likes, playlists and history are kept.

EXPLICIT BADGES AND 18+ TRACKS
Songs YouTube marks as explicit show a small grey "E" immediately after the
title. It appears in search results, album, artist and playlist pages, the
queue, the player bar, the now-playing panel, the full player and Downloads.
Long titles are shortened, but the badge stays visible; songs without the
marker show nothing. In the Full Player the badge is vertically centered on
the first line of the title, including when a long title wraps onto more lines.

YouTube blocks some age-restricted (18+) songs unless the request is signed in.
Settings > Playback > "Allow age-restricted content (18+)" controls whether the
app may use your saved YouTube Music session for that. It is on by default.

- On and signed in: playback and downloads can resolve 18+ tracks with your
  session. The app writes a temporary cookie file for yt-dlp in a private
  temporary folder, uses it for that one job, and deletes it in every case. Its
  contents are never logged or added to your library.
- Off, or signed out: streams and downloads stay anonymous, as before, and an
  18+ song may be unavailable. The message tells you to sign in or turn the
  setting on.
- If the signed-in attempt is rejected, the app tries once without your session
  before giving up, so an expired or blocked session does not stop normal songs.
  If YouTube reports that the session expired, sign in again; your library is
  not affected.

PLAYLIST SYNC MODES
When you create a playlist, turn on "Sync to YouTube Music" if you want it on
YouTube:
- Off (the default) keeps the playlist on this PC. It never creates or changes
  anything on YouTube, even while you are signed in.
- On creates a private YouTube Music playlist and keeps it in two-way sync.
  Adding, removing and renaming songs is sent to YouTube immediately. The app
  also checks YouTube when you open the playlist or return to the window, and
  applies songs added or removed there.
- The switch description changes with its state. The mode is locked after you
  create the playlist: you cannot turn an off playlist into a synced playlist or
  the reverse. To undo, delete the playlist.
- Sync is available only while signed in with "More content" on. Otherwise you
  can still create local playlists.
- Saved YouTube Music playlists refresh when opened. A playlist you do not own
  stays a read-only copy, while a downloaded copy of one of your own playlists is
  editable: adds, removals and renames are sent to YouTube. "Save to library"
  only appears on playlists YouTube lets you save; your own playlists and system
  lists such as Liked Music do not show it.
- If a sync check fails, a small "Couldn't sync changes. Click to retry" link
  appears in the playlist header. Your local songs are never removed by a failed
  check. If the playlist belongs to a different account, the app asks you to
  sign in to that account instead of changing the wrong library.

PLAYLIST REORDERING
Open a local playlist. Reordering starts locked: the playlist header shows a
closed padlock as the far-right button, beside Play, Shuffle, Download and •••.
Click that lock once to unlock the whole playlist. It turns into an open padlock,
and the "⋮⋮" handle fades in when you hover any song, including the one that is
playing; its equalizer bars fade out to make room for the handle. Drag the handle
up or down; a floating copy follows the pointer and a line shows where the song
will land.
Release to save. Press Esc to cancel. The list scrolls when you drag near the top
or bottom. The playlist stays unlocked until you click the lock again or leave
the page, so you can reorder several songs in one go.

You can also use Move up / Move down in the song's ••• menu; this is the
keyboard-friendly way to reorder.

- A playlist with "Sync to YouTube Music" off stays on this PC.
- A synced playlist sends the new order to YouTube Music immediately. A song that
  only exists on this PC stays with the local songs around it.
- A saved copy of one of your own YouTube playlists also sends the new order. A
  saved copy of someone else's playlist is read-only, so its lock is greyed out,
  no handle appears, and a tooltip explains why.
- One of your own YouTube playlists can be reordered before you save it. The
  first drag creates a local copy automatically, sends the move, and opens that
  saved copy, so the sidebar changes from a cloud to the saved-mirror icon. A
  playlist owned by someone else never shows the lock or handle.
- Songs added while signed out can still be reordered locally. Their position is
  kept when the playlist syncs later.
- If YouTube rejects the move, the old order comes back and a message appears. If
  the session expired, the app asks you to sign in again.
- Very rapid drags are sent one at a time, in order.

YouTube identifies each playlist entry separately, so the same song can appear
twice. The app uses that identity when available, and the one playlist lock
covers both copies. If an older saved copy contains duplicate songs without it,
the lock is greyed out and dragging is disabled for that playlist until it
refreshes.

If you are signed out, or "More content" is off, every account write stays local
on this PC and nothing is sent to YouTube. Streams and downloads are anonymous
unless you are signed in and "Allow age-restricted content (18+)" is on; that
setting is the only case where playback uses your session. Private and
members-only tracks are still not supported.

Your session is stored encrypted on this PC. Sign out deletes it and clears the
sign-in cookies; Switch account does that first, then opens a fresh Google
window. During an 18+ stream or download, a temporary cookie copy exists for
that single job in a private temp folder and is deleted as soon as the job ends.
If the session expires, the app signs out and asks you to connect again.
If Windows cannot provide encrypted storage, sign-in is disabled and no session
is written in plain text. An account is optional: everything else works without
signing in.


DISCORD RICH PRESENCE
Settings > Discord Rich Presence > Connect Discord opens Discord in your
browser. Approve the request, return to Just Beat, then turn on "Enable Rich
Presence". The card shows your Discord avatar, display name and @username; Log
out disconnects the account, clears the activity and deletes the saved session.

While a song plays, your Discord profile shows:
- a details line and a state line,
- a large image with tooltip text,
- a small play/pause icon or the artist's artwork,
- elapsed and remaining time while playing, and
- a "Listen on YouTube Music" button.

The Discord card has a live preview of the activity. Six dropdowns choose the
details line (song, artist or album; song by default), the state line (artist by
default), the large-image tooltip (album by default), the large image (album
artwork by default, or the app logo), the small image (play/pause by
default, or the artist's artwork), and the account status. Every choice is
saved with your other settings and restored on the next launch.

"Activity status" sets your real Discord account status while Rich Presence is
on. Online, Idle and Do Not Disturb show the matching dot in Discord. Streaming
keeps you Online and only changes the activity label; use the Activity type
dropdown to label the card Listening, Playing, Watching or Competing. A status
change is applied on the next presence update
(when you change it, play, pause or seek), not at launch. Changing an option
updates the card and preview in place, so the page does not blink while the new
status is sent. Turning Rich Presence off or logging out clears the activity and
releases the status.

Status updates use Discord's social presence connection, which needs the
sdk.social_layer_presence permission. If you connected Discord before this
build, log out and connect again once to grant it; the Settings card shows a
reminder when the saved session is missing the permission. Discord does not
officially support third-party user-session presence, so use this at your own
risk.

Pause, resume, seek and track changes update the activity immediately. Progress
refreshes at most every five seconds. "Show when paused" keeps the activity
visible with a pause icon; turn it off to clear the activity while paused.
"Activity type" changes the label Discord uses: Listening (the default),
Playing, Watching or Competing.

Rich Presence sends the activity and account status through Discord's Gateway.
The local RPC pipe is kept as a fallback for the activity card and needs the
Discord desktop app running; the Gateway connection works while it is closed, as
long as you are online. Activity Privacy must be enabled in Discord's own
settings. The play/pause icons use the "play" and "pause" Art Assets, and the
Gateway addresses them by their uploaded asset id. The app-logo option uses the
public Just Beat icon on GitHub, so no "app_logo" asset is needed. A missing
asset only
omits that image; the rest of the activity still works. The 512x512 play and
pause sources are included in the discord-assets folder in this build. Album
and artist artwork are registered as external images through Discord's API and
Discord fetches them itself; if a song has no usable cover, the large image
falls back to the app logo.

Only the public profile (display name, username and avatar URL) is shared with
the app window. The Discord access and refresh tokens stay in the main process
and in %APPDATA%\Just Beat\discord.bin, encrypted with Windows DPAPI. Log out
revokes the token, deletes the file and clears the activity. Nothing is shown on
Discord until you enable Rich Presence.

The Discord application used by this build already has the local redirect
http://127.0.0.1:3000/callback registered and the sdk.social_layer_presence
scope enabled. If you use your own Discord application, add that exact redirect
under OAuth2 > Redirects, enable the sdk.social_layer_presence and rpc scopes,
and upload play.png and pause.png under Rich Presence > Art Assets. The app logo
is loaded from the public Just Beat icon on GitHub, so no app_logo asset is
needed. Port 3000 must be free while connecting.


SLEEP TIMER
Click the moon button next to the volume control. The player bar shows the
remaining time (01:00) or, in Tracks mode, the songs left (Tracks: 3 left). The
panel has three tabs: Time (1 to 480 minutes, with 5m to 1h preset pills), Tracks
(1 to 100 songs) and End of queue. A large dial sets the amount and the "Stops
at" line shows the clock time it will stop. Two switches sit below: Finish
current song (don't cut off mid-track) and Fade out (the last 5 to 20 seconds).
Pick Pause, Sleep or Shut down in the row marked "Then", then press Start. Sleep
and shutdown show a warning and need a short press-and-hold on the Start button.

"Finish current song" is on by default and starts the stop near the end of the
song. The fade uses the same output stage as the volume slider, so it lowers the
real speaker level, and playback pauses half a second before the song ends, so
the queue never advances to the next song. In Tracks and End of queue modes,
Fade out starts during the final counted song or the last song in the queue
and pauses before it ends; adding songs to the queue during that fade cancels
the fade and restores your volume so the timer follows the longer queue. In
Tracks mode, "Count skipped tracks" is on by default; turn it off to
count only songs you listened to at least 90% of. The active moon is filled in
the accent color and the time or song count stays visible next to it. Click the
moon again to see the active timer and stop it. Cancelling the timer, pausing,
or changing track during the fade restores your original volume right away.
Starting a second timer replaces the first one instead of stacking them.

Sleep and shutdown show a full-screen 10-second countdown with a Cancel button
(Esc also cancels). When the countdown reaches zero, Windows shuts down or
sleeps, so save your work first. Closing the app during the countdown cancels it
and sends no power command.

The first time you open the panel (and whenever no timer is running), its fade
seconds, selected action and the two switches start from Settings > Sleep timer
defaults. Edit them in the panel and press Start to use them for
that timer; changing the panel never changes your saved defaults. A timer that
is already running reopens with its own settings and a Stop button.


FULL PLAYER BACKGROUND AND LYRICS SETTINGS
Settings > Full Player Background lets you shape the warped cover
behind the full player. Choose whether it reacts to the music, animation speed
(Slow 0.6x, Normal 1x, Fast 1.5x, or drag the 0.2x-2x slider), blur passes
(4-14), warp intensity, audio reactivity (0-100%) and saturation, or press
Reset to defaults. The preview is a ~360 px card showing the current song's
cover as a centred square (about 16 px rounded corners with a soft shadow)
over the animated blur; with no track or usable artwork it shows the centred
Just Beat logo over a gradient taken from your current accent (about 50%
accent fading to black) that follows accent changes live. The badge, track
chip, live canvas and controls are unchanged, and the real Full Player is not
affected. The preview updates while you drag; it only runs while Settings is
open and pauses when the window is hidden. Turning animations off or switching
the effect off shows a static blurred cover.

Settings > Lyrics controls the synced lyrics in the side panel and
full player. Small, Medium and Large pick font sizes (or drag the 12-28 px
custom slider), Compact, Normal and Relaxed pick line spacing (or drag the
1.0-2.2 custom slider), and auto-follow decides whether lyrics scroll to the
active line. With auto-follow off, the active line still changes color, but the
list stays where you put it; turning it back on centers the current line right
away.


MOTION, DOWNLOAD CONCURRENCY AND INTERFACE SETTINGS
Settings > Appearance > Motion controls how long interface motion lasts. Slow
1.5x, Normal 1.0x and Fast 0.65x are one click away, and the custom slider goes
from 0.5x to 2x in 0.05 steps. Above 1x is slower, below 1x is faster, and the
change applies immediately to the theme fade, page changes, tabs, menus,
dialogs, the full player, lyric centering, accent crossfade and toast removal.
Seek, volume, playback progress, dragging, download progress rings, Kawarp
backdrop speed and audio timing are never scaled. Turning Animations off still
makes every transition instant regardless of the speed value. Press Reset to
defaults to return to 1.0x.

Settings > Downloads & storage > Download concurrency sets how many songs
download at the same time, from 1 to 10 (default 2). Drag the Songs at once
slider to pick any value, or press Reset concurrency. A note appears at 3-4
concurrent downloads and a stronger
warning at 5-10. Raising the limit starts waiting downloads immediately, one
every 250 ms; lowering it never cancels active downloads, it only delays new
starts until fewer than the new limit are active. The same 403/429 retry
backoff still applies, and importing a backup applies the restored limit to the
live queue.

Settings > Interface sets the sidebar width to Slim, Normal or
Wide. On windows narrower than 1120 px the sidebar is capped so nothing
overflows sideways. Show explicit badges controls the small E badge on titles,
and Show track numbers controls the row numbers in track lists and queues (the
drag handle and equalizer bars stay where they are). Press Reset to defaults to
restore Normal, both toggles on.


LISTENING STATS
Settings > Listening stats shows your own stored listening history on this PC.
Nothing is uploaded, and there is no sample data.

The range pills switch between 30 days (default), 6 months and All time. The
Source dropdown filters by On this PC, Offline downloads or Cached streams; an
Unknown source entry appears only when older history has entries with no
recorded source. The Share button copies a short plain-text summary. The "..."
button opens Clear listening history, which asks for confirmation and removes
your history while keeping the older all-time play and time counters as a
footnote.

Overview shows your total listening time, how it compares with the previous
period (30 days or 6 months), daily average, best day, current streak and a
daily chart. Rhythm shows a 10-week timeline and a weekday-by-hour clock. Top
tracks and Top artists rank the selected range; Habits this month shows songs
on repeat and top albums for the current calendar month; Sources & discoveries
shows where you listen and artists or albums new to your history.

Click a track in Top tracks and On repeat to play it: the whole ranked list
becomes the queue, so Next/Previous and the Queue panel follow it. The play
button starts the same queue, and the "..." button opens the usual track menu
(Play now, Play next, Add to queue, Like, Add to playlist, Download, Go to
artist/album). Artist and album names inside rows open their pages without
starting playback. Top artists, Discoveries and Top albums are clickable too
(and work with Enter/Space from the keyboard). Older entries that lack an
artist or album id fall back to your saved artists, local track data or a
search for the name.

Album covers in Top albums are square and fill their frame. Track rows prefer
the saved offline cover for downloaded songs, then the stored thumbnail; if
an image fails the next size is tried. Artist pictures check any saved artist
artwork first, then ask YouTube Music once per artist (results are cached for
the session), then fall back to artwork from that artist's tracks or albums,
and finally to an initial circle. The same cached artist picture appears in the
artist card on album pages. Old history entries that are missing cover
or album details are filled in quietly when you open this page, without
rewriting your library file or inventing any data.

Top tracks rows take their bar colour from each track's cover art, and Top
artists rows from the artist's picture. Colours are lightened only as far as
needed to stay readable on the dark card; missing, failed or grey artwork keeps
the amber accent for tracks or the artist-name colour for artists, and artwork
that loads later re-colours the row.

Each new play is recorded as its own history entry with a start date, the
source (this PC, offline download or cached stream), the time you actually
played and the song's track/artist/album details. Old entries that have no
date are left out of dated numbers, and old entries with no recorded listening
time are left out of time totals, so the page never invents dates or
durations. The last 5,000 plays are kept.

KEYBOARD SHORTCUTS
Space ............ Play / pause
/ ................ Focus search
M ................ Mute / unmute
L ................ Like the current song
Q ................ Open the queue
F ................ Open the full-screen player
F11 .............. Toggle full screen (hide/show the title bar)
Ctrl + Left ...... Previous track
Ctrl + Right ..... Next track
Ctrl + Up ........ Volume up
Ctrl + Down ...... Volume down
Esc .............. Close menu, dialog or full player


BACKUP AND RESTORE
Settings > Data & Backup > Export Backup writes one JSON file with your local
playlists, liked songs, history (including dates, sources and listening time),
saved albums and artists, and settings. Keep it
somewhere safe; the suggested name is JustBeat-Backup-YYYY-MM-DD.json.

Import Backup reads one of those files and replaces the current library after a
confirmation. The app reloads the restored library immediately. An invalid or
unrelated JSON file is rejected and leaves the current library untouched.

Backups do not include the YouTube Music or Discord login sessions and do not
include downloaded audio files. Sign in again and re-download songs on the new
PC. Account playlists that were saved to this PC are included as saved mirrors;
account content that was never saved stays live on YouTube Music.


WHERE THINGS ARE STORED
- Library, playlists, history and settings: %APPDATA%\Just Beat
- YouTube Music account session (only when signed in):
  %APPDATA%\Just Beat\account.bin. It is encrypted on this PC. Sign out to
  delete it; the sign-in cookies are cleared too.
- Discord session (only when connected): %APPDATA%\Just Beat\discord.bin. It
  is encrypted on this PC. Log out in Settings > Discord Rich Presence to
  delete it.
- Downloads: Music\Just Beat by default; change it in Settings
- Artwork cache: %APPDATA%\Just Beat\image-cache (safe to delete when the app
  is closed; Settings > Downloads & storage > Artwork cache also has a Clear
  button)
- Song cache: %APPDATA%\Just Beat\audio-cache (safe to delete when the app is
  closed; Settings > Downloads & storage > Song cache also has a Clear button)
- Offline covers: %APPDATA%\Just Beat\covers (kept with your downloads)
- The app keeps its own JSON library. Apart from requests to YouTube, its
  artwork/lyrics services, and Discord while you use Rich Presence, nothing is
  sent to a third-party server.

Uninstalling asks whether to delete your Just Beat data. No keeps
%APPDATA%\Just Beat and %LOCALAPPDATA%\Just Beat for a future reinstall; Yes
deletes both, including playlists, caches and login sessions. Downloads in
Music\Just Beat are never removed, and a silent /S uninstall keeps your data.


ARTWORK CACHE
Covers and thumbnails are cached on disk to make browsing faster. The default
limit is 200 MB; choose 100 MB, 200 MB, 500 MB, 1 GB or 2 GB in Settings.
Older images are removed automatically when the limit is reached.

Clearing the artwork cache only removes temporary thumbnails. It does not remove
your offline covers, downloads, likes, playlists or history. Offline covers are
stored separately and are removed only when you remove the download itself.


SONG CACHE
Songs you stream are also saved to a separate cache on disk, so playing one
again starts immediately and does not need to download it a second time. A
finished track can play back without a network connection until it is evicted or
you clear the cache. The default limit is 1 GB; choose Off, 256 MB, 512 MB, 1 GB,
2 GB or 4 GB in Settings > Downloads & storage. The oldest songs are removed
automatically when the limit is reached, and a song is never removed while it is
playing.

Turning the song cache Off (or pressing Clear) only removes temporary streamed
copies. It never deletes your downloads, offline covers, likes, playlists or
history. Downloads are still the permanent offline option and always take
priority over the cache.

Tracks are cached separately for each streaming quality, so changing the quality
setting starts a fresh cache entry instead of reusing a lower-quality file.

Just Beat prepares the next track in the background as soon as a song starts,
so pressing Next (even after only a second or two) or letting the song end can
begin almost instantly instead of waiting for a stream to load. It also looks up
the stream addresses of the next few queue tracks ahead of time; only the
immediate next track is downloaded. This only happens when the song cache is on
and the next track is not already downloaded. Shuffle chooses a random next
track on every press, so it only looks up a few likely picks without downloading
them. With "repeat one" active, the current track is kept cached so the replay
starts instantly. Preparing songs ahead of time uses a little extra data;
turning the song cache off disables it.


PLAYLIST DOWNLOADS
Open a playlist and press Download. Every song that is not already saved is
added to the download queue. Two songs download at a time; the rest wait and
show their place in line on the Downloads page.

- Press Cancel in the playlist banner to stop the whole playlist queue. Tracks
  that are already finished stay downloaded.
- Pressing Download again is safe. Songs already downloaded, queued or
  downloading are skipped.
- Temporary YouTube limits (HTTP 403 or 429) are retried after 2, 5 and 10
  seconds. A song that still fails is marked "Failed" and the queue moves on.
- A playlist page and its library card show "✓ Downloaded" when every song is
  saved, or "X/Y" while only some are.
- The playlist header's "Delete downloads" button removes every offline song in
  that playlist after a confirmation, and cancels any of its downloads still in
  progress. The Downloads page has "Delete all" for everything, and an album
  page has the same action for that album's songs.
- Playlist rows in the sidebar show a thin progress bar under the name while
  their songs download, and a small green check next to the count once every
  song is saved. The bar updates in place, so the row does not jump.
- Song rows show a small download marker next to the track number: a clock
  while queued, a circular progress ring while downloading, a green check when
  saved, and a red mark if the download failed. The ring keeps its place and
  fills in as the download advances.
- For a YouTube playlist you have not saved, the button reads "Save & download":
  it saves the playlist to your library first, then queues it. Your own YouTube
  playlists cannot be saved to the library, so they use a plain Download button;
  the local copy it keeps is editable and sends later song changes back to
  YouTube while you are signed in.
- If a synced playlist belongs to a different account, the app warns you but
  still downloads the songs locally. A download uses your account session only
  when "Allow age-restricted content (18+)" is on and you are signed in. If
  YouTube blocks the song, the app tries once anonymously before reporting it.
- A download that was still queued or running when the app closed is marked
  "Interrupted by restart" on the next start. It does not resume automatically;
  press Download again.

While offline, downloaded songs play from disk. Rows for songs that are not
downloaded show "Not downloaded", and clicking one shows a message instead of
starting a stream that cannot load.


NOTES
- YouTube Music account support is optional. Signed in with "More content" on,
  likes, follows, album saves and playlist edits are sent to your account.
  Playlists with "Sync to YouTube Music" off always stay local; synced
  playlists push your edits and refresh from YouTube when opened or when you
  return to the app. Signed out or with "More content" off, everything stays
  local and nothing is sent. The Library's YouTube Music tabs are read live from
  your account and are never copied into the local library. Playlist reordering
  is local-first; synced and owned playlists also send the new order to YouTube.
  Uploads are not supported. Account cookies are used only for age-restricted
  playback and downloads when that setting is on.
- Content availability depends on your region and on YouTube Music.
- Artist pages only queue real songs. Album, release and playlist cards always
  open their own page, so a rapid Next cannot land on a non-playable item. Stale
  entries of that kind are removed from history automatically when the app
  starts. On an artist page, the Latest release card opens its release page, and
  its Play button loads the release's tracks on demand to queue the whole
  release in order while Add loads the same tracks into the add-to-playlist
  picker. Clicking the card itself plays nothing.
- Downloads are M4A audio files. They play offline inside Just Beat. Two
  downloads run at a time and the rest wait in the queue; a completed file stays
  even if you cancel the playlist batch. The Downloads page updates in place; if
  a finished file ever looks out of date, press Refresh to re-check it.
- Updates are optional and never download before you choose Update Now. The
  update pill shows the running and new version, progress while downloading, and
  Restart to Update when the file is ready. Later only closes the dialog; the
  pill stays available. A finished download also installs when you quit the app.
  View on GitHub opens the release page in your browser. Update checks do
  nothing in a development build.
- Windows SmartScreen may warn about the unsigned executable. Choose
  "More info" then "Run anyway".
- If YouTube changes something and playback stops working, replace
  resources\yt-dlp.exe with the latest release from
  https://github.com/yt-dlp/yt-dlp/releases and keep the same file name.
- A song that fails because of a temporary YouTube or network error is retried
  against the same stream link first, so a fresh googlevideo URL can finish its
  short warm-up instead of being thrown away. If that still fails, the app
  resolves a new link before skipping the track. If playback still fails, click
  the error notification to see what went wrong.
- Spotify import, Last.fm scrobbling and Android Auto are not part of this
  desktop port.
- Discord Rich Presence updates while the app is running. The account status and
  activity use Discord's Gateway; the local RPC fallback needs the Discord
  desktop app and reconnects on the next play, pause, seek or track change after
  Discord restarts. If Discord's own Activity Privacy setting blocks activities,
  nothing appears.
- Online, Idle, Do Not Disturb and Streaming set your real Discord account
  status through the Gateway while Rich Presence is on. Streaming keeps you
  Online and only changes the activity label. If the status does not change,
  log out and connect Discord again to grant the sdk.social_layer_presence
  permission. If the play/pause image is blank, upload the play and pause Art
  Assets in the Discord Developer Portal; the app logo needs no upload.
- Discord sign-in uses your browser and a local callback on port 3000. The app
  never asks for your Discord password and never stores one. If port 3000 is
  busy, close the program using it and try again.


CREDITS
Just Beat is a desktop YouTube Music client built with Electron, youtubei.js,
yt-dlp and LRCLIB. Just Beat is licensed under GPL-3.0. See LICENSE.

Discord Rich Presence uses @xhayper/discord-rpc 1.5.1 by xhayper -
https://github.com/xhayper/discord-rpc
Discord Gateway presence uses ws 8 by Einar Otto Stangvik and contributors -
https://github.com/websockets/ws
ISC License. Copyright 2023 xhayper. Copyright 2022 devsnek.

Icons: Material Symbols Rounded 400 by Google - https://fonts.google.com/icons
Licensed under the Apache License, Version 2.0 - https://www.apache.org/licenses/LICENSE-2.0

The previous Coolicons 5.5.0 set and the original Feather-style set are kept as
backup files under renderer/js in the source tree (icons.coolicons.js and
icons.legacy.js) and remain under their original MIT licenses; the packaged app
leaves these two backup files out. The Coolicons notice follows.

Coolicons 5.5.0 by Kryston Schwarze - https://coolicons.cool
MIT License

Copyright (c) 2026 Kryston Schwarze

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
