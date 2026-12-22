# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A **local** web app that scans your disks for movie files (`.mkv` + `.mp4` by default),
parses a title + year from each filename, enriches them with IMDb details via
the **OMDb API**, caches everything to a local JSON DB, and serves a searchable
poster-grid library at `http://localhost:4700`.

The disk work always runs on the user's machine against the local filesystem.
The app is split into two deployable halves (a **hybrid**):

- **Helper** (`server.js`) — runs locally on each PC (`http://localhost:4700`).
  Does the scanning, OMDb lookups, and open/reveal. Sends CORS + Private
  Network Access headers so a remotely-hosted UI may call it.
- **UI** (`public/`) — a static, installable **PWA**. Can be served by the
  helper itself (localhost, works offline/any browser) OR hosted in the cloud
  (`vercel.json` pins a pure-static deploy of `public/`) and opened from any PC
  in Chrome/Edge, where it auto-detects the local helper.

A cloud server can never see the user's disks, so "deploy the server to Vercel"
is impossible — only the UI is hosted; the helper stays local. Google login was
considered and rejected: the library is a list of machine-specific paths, so
cross-device sync would be meaningless.

## Run

- Cross-platform launchers (install deps on first run, start helper; optional
  port arg): `start.bat` (Windows), `start.sh` (macOS/Linux), `start.command`
  (double-clickable macOS). All just wrap `node server.js`. The server itself
  opens the browser when a local UI is present (skip with `MOVIELIB_NO_OPEN=1`).
- `npm run build` (`build.mjs`) → standalone binaries in `dist/`, no Node needed
  on the target. esbuild bundles the ESM source to one CJS file, then
  `@yao-pkg/pkg` wraps it in a Node runtime per OS.
- `npm start` / `node server.js` — start without the launcher. `PORT` env overrides (default 4700).
- Node 18+ required (uses the global `fetch`; no fetch polyfill dependency).

## Architecture

- `server.js` — the helper: Express + REST/SSE endpoints; serves `public/`;
  CORS/PNA middleware + `GET /api/health` (returns
  `{app:'movielibrary-helper', version}`) so a hosted UI can detect it and warn
  when it's out of date. `VERSION` is baked in at build time via esbuild
  `define` (`__APP_VERSION__`), else read from package.json in dev. The UI
  (`checkForUpdate` in app.js) compares it to the latest GitHub release tag and
  shows an "update" chip if behind. Keep package.json `version` in sync with the
  release tag you push.
- `lib/scan.js` — recursive disk walk (`scanRoots`); skips system/junk dirs,
  swallows EACCES. Follows directory junctions/symlinks (resolves via `stat`)
  with a `visited` realpath set to prevent loops. `listDrives()` suggests roots
  per OS (Windows drive letters / macOS `/Volumes` / Linux `/media`,`/mnt` +
  home). When no `scanRoots` are set, `/api/scan/stream` scans `listDrives()`
  (the whole computer).
- `lib/parse.js` — `parseMovie(fileName)` → `{ title, year }`. Strips scene tags
  (resolution/source/codec/audio/group). Uses the **last** plausible year token
  so year-titled films (`Blade Runner 2049 (2017)`, `1917 (2019)`) parse right.
- `lib/omdb.js` — `fetchOmdb(apiKey, title, year)`. Tries title+year → title →
  search-then-fetch-by-imdbID. Returns `{ found, info }` or `{ found:false, error }`.
- `lib/store.js` — JSON persistence under `data/` (`config.json`, `library.json`,
  gitignored). Library keyed by `idForPath` (base64url of the absolute path).
- `public/` — zero-build vanilla-JS PWA (`index.html`, `style.css`, `app.js`),
  plus `manifest.webmanifest`, `sw.js` (shell cache), and `icons/*.svg`.
  `app.js` resolves a **helper base URL**: same-origin when served by the helper
  (localhost), else `localStorage.helperUrl` || `http://localhost:4700`. All
  `/api/*` calls and the `EventSource` streams route through it. When hosted and
  the helper is unreachable it shows an offline setup screen.
- `vercel.json` — pins a pure-static deploy of `public/` (empty build/install
  commands; sets `sw.js`/manifest headers).
- `public/auth.js` + `public/firebase-config.js` — OPTIONAL Google sign-in +
  settings sync (Firebase Auth + Firestore), exposed to `app.js` as
  `window.MovieSync`. Self-disables unless `firebase-config.js` sets a real
  `window.FIREBASE_CONFIG`. Syncs `{scanRoots, formats, omdbApiKey}` to
  `users/<uid>`. On sign-in the cloud config is POSTed to the helper; on Save
  it's written back. The OMDb key isn't readable client-side (helper hides it),
  so it only reaches the cloud when the user saves Settings with a key typed.

## Data flow

1. **Settings** (`POST /api/config`) — user sets `scanRoots`, `formats`, and
   `omdbApiKeys` (an ARRAY; legacy single `omdbApiKey` is migrated in store.js).
   `publicConfig()` now RETURNS `omdbApiKeys` (they're low-value and the UI needs
   them to manage the list + sync to the user's Google account) plus `hasApiKey`.
   A built-in `DEFAULT_OMDB_KEYS` in server.js is used by `effectiveKeys(cfg)`
   ONLY when the user has none, so enrichment works out of the box;
   `/api/config` reports `usingDefaultKey` so the UI can nudge users to add their
   own. (The default is a single free key shared by everyone — public in the
   repo/binary — so its 1000/day cap goes fast.)
2. **Scan** (`GET /api/scan/stream`, SSE) — walks roots, adds new files, refreshes
   existing, and **prunes entries whose files were deleted** — but only under
   scan roots that are accessible right now (`fs.existsSync` + `isUnder`), so a
   disconnected/offline drive never wipes its entries. Reports `removed`. The UI
   **auto-runs enrichment when the scan finishes** (there's no separate button).
3. **Fetch IMDb** (`GET /api/enrich/stream`, SSE) — auto-triggered after a scan;
   for each un-enriched movie
   (or all, with `?force=1`), calls OMDb via a rotating **key pool**
   (`createKeyPool` in omdb.js): when a key hits its 1000/day cap
   ("Request limit reached!") or is invalid (401), it advances to the next key.
   Once all keys are exhausted the run stops with a clear message. Rate-limited
   (~120ms/lookup).
4. **Library** (`GET /api/library`) — the whole cached list for rendering.
5. `POST /api/open` / `POST /api/reveal` — launch the file in the default player /
   reveal it in the file manager, cross-platform (`launch()` in server.js), using
   ONLY plain shell openers: Windows `explorer.exe [/select,]`, macOS
   `open [-R]`, Linux `xdg-open`. ⚠️ v1.0.5–1.0.11 added a Windows focus-stealing
   step — an `-EncodedCommand` PowerShell that runtime-`Add-Type`d user32
   P/Invokes (`SetForegroundWindow`/`AttachThreadInput`). Kaspersky's behavioral
   engine flagged the running helper as **PDM:Trojan.Win32.Generic** for exactly
   that (background process + encoded PS + foreground-window injection = malware
   pattern). REMOVED in v1.0.12. Do NOT reintroduce encoded/runtime-compiled
   PowerShell or window-injection in the helper — it trips heuristic AV.
   Player focus is instead solved UI-side (opt-in Settings checkbox, stored in
   `localStorage.playerFocus`): `playFile` opens a `movielib-play:<escape(path)>`
   link, the BROWSER (foreground) launches `play.vbs` via the protocol registered
   in HKCU, so Windows lets the player take focus. Since v1.0.13 the helper
   registers it itself at every startup (`ensurePlayerFocus()` in server.js:
   writes `play.vbs` to `%LOCALAPPDATA%\MovieLibrary\` and runs the three
   `reg add` commands via `spawnSync('reg.exe', …)` — plain, AV-safe; no bat
   needed, works on fresh installs). `setup-player-focus.bat` remains as a
   manual fallback. `play.vbs` only opens existing files with a video extension
   (any site could fire the link). JS `escape()` ↔ VBScript `Unescape()` (%uXXXX).
   Same for "Show in Explorer" (`revealFile`): `movielib-play:reveal:<escape(path)>`
   → `play.vbs` runs `explorer.exe /select,` from the foreground. `escape()`
   turns `:` into `%3A`, so the `reveal:` prefix can't clash with a drive letter.
   **VLC preference (Windows):** both `launch()` and `play.vbs` look for
   `vlc.exe` under `%ProgramFiles%` / `%ProgramFiles(x86)%\VideoLAN\VLC` and,
   if found, run it directly with `--fullscreen --sub-language=el,gre,ell
   --qt-continue=2` (Greek subs auto-selected when the MKV has a Greek track;
   auto-resume from VLC's own remembered position); otherwise they
   fall back to the default player. Plain spawn/ShellExecute only — AV-safe.
   After editing `play.vbs`, the next helper startup re-copies it to
   `%LOCALAPPDATA%\MovieLibrary` (`ensurePlayerFocus`); `setup-player-focus.bat`
   does the same on demand.

## Notes / gotchas

- SSE endpoints are **GET** so the browser `EventSource` can consume them; config
  (roots, key) lives server-side, so these need no request body.
- OMDb is the metadata source because it returns IMDb rating + director + genre +
  poster directly. A free key (1000/day) is required for enrichment; scanning and
  listing work without one. Key: https://www.omdbapi.com/apikey.aspx
- Poster images load directly from `m.media-amazon.com` (fine on a local page).
- Filename parsing is heuristic; `?force=1` re-enrichment and manual removal exist.
- `setup-movielib-helper.reg` writes its two command values as **`hex(2)`
  (REG_EXPAND_SZ)** on purpose. A plain `"..."` string in a .reg file is REG_SZ,
  which Windows never expands, so `%LOCALAPPDATA%` reached wscript.exe verbatim
  and every login popped *"Can not find script file
  C:\WINDOWS\system32\%LOCALAPPDATA%\MovieLibrary\run-hidden.vbs"*. Don't
  "simplify" the hex back to a quoted string.
- The `movielib-play:` handler command is a REG_SZ too, so `ensurePlayerFocus`
  writes a **literal** windir (`process.env.SystemRoot`) into it, never
  `%SystemRoot%`. A protocol handler whose program path can't be resolved
  makes Windows fail protocol activation with "Access is denied" (silent —
  the page's link click just does nothing).

### Packaging gotchas (`npm run build`)
- **Target Node 22, not 18.** pkg has no prebuilt node18 base binary → it tries
  to compile Node from source (needs Visual Studio) and fails.
- **`--no-bytecode --public` is required.** pkg's default bytecode step spawns the
  *target* Node binary to snapshot V8 bytecode — impossible when cross-compiling
  (and flaky on Windows: `spawn UNKNOWN`). These flags embed plain JS instead.
- **`import.meta.url` is `undefined` in the bundled binary** (esbuild ESM→CJS +
  pkg snapshot), so `fileURLToPath()` would throw at startup. `__dirname` is
  computed in a try/catch in `server.js` + `lib/store.js`.
- **Packaged paths come from `process.execPath`, not `__dirname`** (the snapshot
  is read-only). When `process.pkg`/`process.versions.pkg` is set, `data/` and
  the optional local `public/` are resolved next to the executable.
- **macOS binaries cross-built off a Mac are unsigned** → gatekeeper kills them.
  Users run `xattr -dr com.apple.quarantine` + `codesign --sign -` once.
