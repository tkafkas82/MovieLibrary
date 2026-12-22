// Movie Library — local Express server.
// Scans configured disk roots for .mkv files, parses title/year, enriches via
// OMDb (IMDb data), caches to data/library.json, and serves a poster-grid UI.

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { scanRoots, listDrives } from './lib/scan.js';
import { parseEntry, seriesKeyOf } from './lib/parse.js';
import { fetchOmdb, fetchOmdbById, parseImdbId, createKeyPool } from './lib/omdb.js';
import {
  loadConfig, saveConfig, publicConfig,
  loadLibrary, saveLibrary, idForPath, pathForId,
} from './lib/store.js';

// Real ESM in dev; undefined inside the packaged/bundled binary (which resolves
// its paths from process.execPath instead), so keep this non-fatal.
let __dirname;
try { __dirname = path.dirname(fileURLToPath(import.meta.url)); }
catch { __dirname = path.dirname(process.execPath); }
const PORT = Number(process.env.PORT) || 4700;
const IS_PACKAGED = !!(process.pkg || process.versions.pkg);

// App version: baked in at build time (esbuild `define` in build.mjs); in dev
// (plain `node server.js`) it's read from package.json. `typeof` guard keeps
// the reference safe when __APP_VERSION__ isn't defined.
const VERSION = (typeof __APP_VERSION__ !== 'undefined') ? __APP_VERSION__ : (() => {
  try { return createRequire(import.meta.url)('./package.json').version; } catch { return 'dev'; }
})();

// A built-in OMDb key so enrichment works out of the box. It's used ONLY when
// the user hasn't added any keys of their own (theirs take precedence). Being
// a single free key shared by everyone, its 1000/day cap is easily exhausted —
// the UI nudges users to add their own for reliability.
const DEFAULT_OMDB_KEYS = ['48a56d4'];
const effectiveKeys = (cfg) => (cfg.omdbApiKeys.length ? cfg.omdbApiKeys : DEFAULT_OMDB_KEYS);

// Is `child` inside `parent`? Case-insensitive on Windows. Used to decide which
// library entries a given scan root is responsible for (so pruning of deleted
// files stays scoped to the folders actually scanned).
function isUnder(child, parent) {
  const norm = (s) => (process.platform === 'win32' ? String(s).toLowerCase() : String(s));
  const rel = path.relative(norm(parent), norm(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Locate the static UI (`public/`). In dev it sits beside this file. As a
// packaged binary the snapshot is read-only, so we look for a `public/` folder
// on the real disk next to the executable. If none exists, the binary still
// runs perfectly as an API-only helper for a remotely-hosted (Vercel) UI.
function resolvePublicDir() {
  const candidates = IS_PACKAGED
    ? [path.join(path.dirname(process.execPath), 'public'), path.join(__dirname, 'public')]
    : [path.join(__dirname, 'public')];
  return candidates.find((d) => { try { return fs.existsSync(d); } catch { return false; } }) || null;
}
const PUBLIC_DIR = resolvePublicDir();

const app = express();

// ── CORS / Private Network Access ─────────────────────────────────────────
// This process is the *local helper*: it runs on the user's PC and does the
// disk work (scan, enrich, open/reveal) that a cloud server never could. The
// UI may be served from here (http://localhost:PORT) OR from a static host
// like Vercel (https://…vercel.app). In the latter case the page makes
// cross-origin requests to this helper, so we must:
//   1. echo an allowed CORS origin, and
//   2. answer the Chrome "Private Network Access" preflight, which a public
//      (https) page needs before it may call a private address (localhost).
// ALLOW_ORIGIN can pin a single origin; default reflects the caller (fine here
// because the helper only ever exposes the user's own machine to their own
// browser tab, and no cookies/credentials are involved).
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '';
app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN || origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '2mb' }));
if (PUBLIC_DIR) app.use(express.static(PUBLIC_DIR));

// Lightweight identity/health probe so a remotely-hosted UI can confirm this
// is actually the MovieLibrary helper (and reachable) before using it.
app.get('/api/health', (_req, res) => res.json({ app: 'movielibrary-helper', ok: true, version: VERSION }));

// ── helpers ─────────────────────────────────────────────────────────────
function sse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('retry: 10000\n\n');
  return (event, data = {}) => res.write(`data: ${JSON.stringify({ event, ...data })}\n\n`);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function movieList(lib) {
  return Object.values(lib.movies);
}

// Apply a parseEntry() result onto a library entry, registering the series
// record for episodes.
function applyParsed(entry, parsed, lib) {
  entry.kind = parsed.kind;
  if (parsed.kind === 'episode') {
    const key = seriesKeyOf(parsed.series);
    entry.series = parsed.series;
    entry.seriesKey = key;
    entry.season = parsed.season;
    entry.episode = parsed.episode;
    entry.year = parsed.year || null;
    delete entry.title;
    const rec = lib.series[key] || { key, title: parsed.series, year: parsed.year || null, enriched: false, imdb: null, error: null };
    if (parsed.series && parsed.series.length > (rec.title || '').length) rec.title = parsed.series;
    if (!rec.year && parsed.year) rec.year = parsed.year;
    lib.series[key] = rec;
  } else {
    entry.title = parsed.title;
    entry.year = parsed.year;
    delete entry.series; delete entry.seriesKey; delete entry.season; delete entry.episode;
  }
}

function classificationChanged(e, p) {
  if (e.kind !== p.kind) return true;
  if (p.kind === 'episode') {
    return e.seriesKey !== seriesKeyOf(p.series) || e.season !== p.season || e.episode !== p.episode;
  }
  return false;
}

// Build the grouped view the UI renders: standalone movies + series (with their
// IMDb record and episodes nested by season).
function groupedLibrary(lib) {
  const movies = [];
  const seriesMap = new Map(); // key -> { ...record, seasons: Map }

  for (const e of Object.values(lib.movies)) {
    if (e.kind === 'episode') {
      const key = e.seriesKey;
      if (!seriesMap.has(key)) {
        const rec = lib.series[key] || { key, title: e.series, year: e.year || null, enriched: false, imdb: null, error: null };
        seriesMap.set(key, { ...rec, seasons: new Map(), episodeCount: 0, addedAt: e.addedAt || 0 });
      }
      const s = seriesMap.get(key);
      const sn = e.season ?? 0;
      if (!s.seasons.has(sn)) s.seasons.set(sn, []);
      s.seasons.get(sn).push({
        id: e.id, path: e.path, fileName: e.fileName, size: e.size,
        episode: e.episode ?? null, season: sn,
      });
      s.episodeCount += 1;
      s.addedAt = Math.max(s.addedAt, e.addedAt || 0);
    } else {
      movies.push(e);
    }
  }

  const series = [...seriesMap.values()].map((s) => ({
    key: s.key,
    kind: 'series',
    title: (s.imdb && s.imdb.title) || s.title,
    year: (s.imdb && s.imdb.year) || s.year || '',
    imdb: s.imdb || null,
    enriched: !!s.enriched,
    error: s.error || null,
    episodeCount: s.episodeCount,
    addedAt: s.addedAt,
    seasons: [...s.seasons.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([season, eps]) => ({
        season,
        episodes: eps.sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0)),
      })),
  }));

  return { movies, series };
}

// ── config ──────────────────────────────────────────────────────────────
// Public config for the UI, plus drives and default-key state. `hasApiKey` is
// true when the built-in default is available even if the user has none, so
// enrichment is enabled out of the box; `usingDefaultKey` lets the UI nudge.
function configResponse() {
  const pub = publicConfig();
  const usingDefaultKey = pub.omdbApiKeys.length === 0 && DEFAULT_OMDB_KEYS.length > 0;
  return { ...pub, drives: listDrives(), hasApiKey: pub.hasApiKey || usingDefaultKey, usingDefaultKey };
}

app.get('/api/config', (_req, res) => {
  res.json(configResponse());
});

app.post('/api/config', (req, res) => {
  const { scanRoots: roots, formats, omdbApiKey, omdbApiKeys } = req.body || {};
  const patch = {};
  if (Array.isArray(roots)) patch.scanRoots = roots.map((r) => String(r).trim()).filter(Boolean);
  if (Array.isArray(formats) && formats.length) {
    patch.formats = formats.map((f) => {
      f = String(f).trim().toLowerCase();
      return f.startsWith('.') ? f : '.' + f;
    });
  }
  // Accept a list of keys (new) or a single key (legacy). Only touch keys when
  // one of these is supplied; store.js dedups/trims.
  if (Array.isArray(omdbApiKeys)) patch.omdbApiKeys = omdbApiKeys;
  else if (typeof omdbApiKey === 'string') patch.omdbApiKeys = omdbApiKey.trim() ? [omdbApiKey.trim()] : [];
  saveConfig(patch);
  res.json(configResponse());
});

// ── library ─────────────────────────────────────────────────────────────
app.get('/api/library', (_req, res) => {
  res.json(groupedLibrary(loadLibrary()));
});

app.delete('/api/library', (_req, res) => {
  saveLibrary({ movies: {}, series: {} });
  res.json({ ok: true });
});

app.delete('/api/library/:id', (req, res) => {
  const lib = loadLibrary();
  delete lib.movies[req.params.id];
  saveLibrary(lib);
  res.json({ ok: true });
});

// ── scan (SSE) ──────────────────────────────────────────────────────────
app.get('/api/scan/stream', async (_req, res) => {
  const send = sse(res);
  const cfg = loadConfig();
  // No folders configured → scan the whole computer (every drive/volume).
  const roots = cfg.scanRoots.length ? cfg.scanRoots : listDrives();
  const wholeSystem = !cfg.scanRoots.length;
  if (!roots.length) {
    send('error', { message: 'No drives found to scan. Add a folder in Settings.' });
    return res.end();
  }
  if (wholeSystem) send('progress', { dir: 'Scanning entire computer…', found: 0 });

  let lastTick = 0;
  try {
    const files = await scanRoots(roots, cfg.formats, (dir, found) => {
      const now = Date.now();
      if (now - lastTick > 120) {
        lastTick = now;
        send('progress', { dir, found });
      }
    });

    const lib = loadLibrary();
    let added = 0;
    let reclassified = 0;
    for (const f of files) {
      const id = idForPath(f.path);
      const parsed = parseEntry(f.path);
      const existing = lib.movies[id];
      if (existing) {
        existing.size = f.size;
        existing.mtime = f.mtime;
        existing.missing = false;
        // Re-classify entries scanned under older logic (e.g. a movie that is
        // really a TV episode) so a re-scan fixes them without a full wipe.
        if (classificationChanged(existing, parsed)) {
          applyParsed(existing, parsed, lib);
          existing.enriched = false;
          existing.imdb = null;
          existing.error = null;
          reclassified += 1;
        }
        continue;
      }
      const entry = {
        id, path: f.path, fileName: f.fileName, size: f.size, mtime: f.mtime,
        enriched: false, imdb: null, error: null, missing: false, addedAt: Date.now(),
      };
      applyParsed(entry, parsed, lib);
      lib.movies[id] = entry;
      added += 1;
    }

    // Prune entries whose files were deleted from disk. Only prune under roots
    // that are accessible right now, so a disconnected/offline drive doesn't
    // wipe its (still-valid) entries.
    const accessibleRoots = roots.filter((r) => { try { return fs.existsSync(r); } catch { return false; } });
    const foundIds = new Set(files.map((f) => idForPath(f.path)));
    let removed = 0;
    for (const id of Object.keys(lib.movies)) {
      if (foundIds.has(id)) continue;
      if (accessibleRoots.some((r) => isUnder(lib.movies[id].path, r))) { delete lib.movies[id]; removed += 1; }
    }
    // Drop series records that have no episodes left after pruning.
    const liveKeys = new Set(Object.values(lib.movies).filter((e) => e.kind === 'episode').map((e) => e.seriesKey));
    for (const k of Object.keys(lib.series)) if (!liveKeys.has(k)) delete lib.series[k];

    saveLibrary(lib);
    const g = groupedLibrary(lib);
    send('done', { added, removed, reclassified, scanned: files.length, movies: g.movies.length, series: g.series.length });
  } catch (err) {
    send('error', { message: err.message || 'Scan failed' });
  }
  res.end();
});

// ── enrich (SSE) ──────────────────────────────────────────────────────────
app.get('/api/enrich/stream', async (req, res) => {
  const send = sse(res);
  const cfg = loadConfig();
  const keys = effectiveKeys(cfg);
  if (!keys.length) {
    send('error', { message: 'No OMDb API key set. Add one in Settings (free at omdbapi.com).' });
    return res.end();
  }

  const force = req.query.force === '1';
  const lib = loadLibrary();
  // One rotating pool for the whole run — once a key hits its daily cap we move
  // on to the next and never come back to it this run.
  const pool = createKeyPool(keys);

  // Build a unified task list: standalone movies + each series (one lookup per
  // show, not per episode).
  const tasks = [];
  for (const m of movieList(lib)) {
    if (m.kind !== 'episode' && (force || !m.enriched)) tasks.push({ type: 'movie', ref: m });
  }
  for (const s of Object.values(lib.series)) {
    if (force || !s.enriched) tasks.push({ type: 'series', ref: s });
  }
  send('start', { count: tasks.length });

  let done = 0;
  let ok = 0;
  let aborted = false;
  req.on('close', () => { aborted = true; });

  for (const t of tasks) {
    if (aborted) break;
    const ref = t.ref;
    try {
      // For series, ignore the parsed year — episode filenames often carry an
      // air year that mismatches the show (title-only is far more reliable).
      const r = t.type === 'series'
        ? await fetchOmdb(pool, ref.title, null, 'series')
        : await fetchOmdb(pool, ref.title, ref.year, 'movie');
      if (r.found) {
        ref.imdb = r.info;
        ref.enriched = true;
        ref.error = null;
        ok += 1;
      } else {
        ref.enriched = true;
        ref.error = r.error || 'Not found';
      }
    } catch (err) {
      // All keys used up (over quota / invalid) — stop with a clear message.
      if (err && err.exhausted) {
        saveLibrary(lib);
        send('error', { message: `All ${pool.keys.length} OMDb key(s) are over their daily limit or invalid. Add another key in Settings, or try again tomorrow.` });
        return res.end();
      }
      ref.error = err.message || 'Lookup failed';
    }
    done += 1;
    if (done % 5 === 0) saveLibrary(lib); // periodic checkpoint
    send('progress', {
      done, total: tasks.length, type: t.type,
      title: (ref.imdb && ref.imdb.title) || ref.title,
      key: pool.idx + 1, keys: pool.keys.length,
    });
    await delay(120); // be gentle on the free tier
  }

  saveLibrary(lib);
  send('done', { ok, done, total: tasks.length });
  res.end();
});

// ── manual re-match to a specific IMDb id/URL ─────────────────────────────
app.post('/api/rematch', async (req, res) => {
  const { kind, id, key, imdb } = req.body || {};
  const cfg = loadConfig();
  const keys = effectiveKeys(cfg);
  if (!keys.length) return res.status(400).json({ error: 'No OMDb API key set.' });
  const imdbId = parseImdbId(imdb);
  if (!imdbId) return res.status(400).json({ error: 'Enter a valid IMDb id or URL, e.g. tt0306414.' });

  let r;
  try { r = await fetchOmdbById(createKeyPool(keys), imdbId); }
  catch (err) { return res.status(502).json({ error: err.message }); }
  if (!r.found) return res.status(404).json({ error: r.error || 'Not found on IMDb' });

  const lib = loadLibrary();
  if (kind === 'series') {
    const rec = lib.series[key];
    if (!rec) return res.status(404).json({ error: 'Series not found' });
    rec.imdb = r.info; rec.enriched = true; rec.error = null;
  } else {
    const m = lib.movies[id];
    if (!m) return res.status(404).json({ error: 'Movie not found' });
    m.imdb = r.info; m.enriched = true; m.error = null;
  }
  saveLibrary(lib);
  res.json({ ok: true, info: r.info });
});

// ── player focus (Windows): "movielib-play:" protocol ─────────────────────
// A background process (this helper) is not allowed to hand window focus to a
// new app, so with "Bring the player to the front" enabled the UI opens a
// movielib-play:<path> link instead and the BROWSER launches play.vbs — an app
// started by the foreground window may come to the front. No focus-stealing
// P/Invoke tricks: those tripped heuristic AV (see CLAUDE.md).
//
// Historically the user had to run setup-player-focus.bat once. Since v1.0.13
// the helper does it itself at every startup: it drops play.vbs into
// %LOCALAPPDATA%\MovieLibrary and (re)registers the protocol for the current
// user via the plain `reg` utility — transparent, no PowerShell, AV-safe.
const PLAY_VBS_SOURCE = (typeof __PLAY_VBS__ !== 'undefined') ? __PLAY_VBS__ : (() => {
  try { return fs.readFileSync(path.join(__dirname, 'play.vbs'), 'utf8'); } catch { return null; }
})();

function ensurePlayerFocus() {
  if (process.platform !== 'win32' || !PLAY_VBS_SOURCE || !process.env.LOCALAPPDATA) return;
  try {
    const dir = path.join(process.env.LOCALAPPDATA, 'MovieLibrary');
    fs.mkdirSync(dir, { recursive: true });
    const vbsPath = path.join(dir, 'play.vbs');
    let current = null;
    try { current = fs.readFileSync(vbsPath, 'utf8'); } catch {}
    if (current !== PLAY_VBS_SOURCE) fs.writeFileSync(vbsPath, PLAY_VBS_SOURCE);

    const reg = (args) => spawnSync('reg.exe', ['add', ...args], { windowsHide: true });
    const base = 'HKCU\\Software\\Classes\\movielib-play';
    // The command value is REG_SZ — Windows never expands %SystemRoot% there;
    // a handler whose program path doesn't resolve fails with "Access is
    // denied" at protocol-activation time. Use the literal windir instead.
    const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const adds = [
      [base, '/ve', '/d', 'URL:Movie Library Play', '/f'],
      [base, '/v', 'URL Protocol', '/d', '', '/f'],
      [base + '\\shell\\open\\command', '/ve',
       '/d', `"${windir}\\System32\\wscript.exe" "${vbsPath}" "%1"`, '/f'],
    ];
    for (const args of adds) {
      const r = reg(args);
      if (r.status !== 0)
        console.log(`      • protocol setup: reg add ${args[0]} failed (${String(r.stderr).trim()})`);
    }
    console.log('      • movielib-play: protocol ready (Settings → "Bring the player to the front" works)');
  } catch (err) {
    console.log('      • player-focus setup skipped:', err.message);
  }
}

// ── open / reveal (cross-platform) ────────────────────────────────────────
// Open a file in the OS default app, or reveal it in the file manager.
// We deliberately keep this to plain shell "open" calls — NO PowerShell
// window-foregrounding trick. Forcing another window to the foreground needs
// SetForegroundWindow via a runtime-compiled user32 P/Invoke, launched through
// an encoded PowerShell command — which is indistinguishable from malware to
// heuristic antivirus (Kaspersky flagged exactly that). The player still opens;
// macOS/Linux `open`/`xdg-open` foreground it naturally, and on Windows explorer
// usually brings it forward too.
// If VLC is installed (Windows), play with it directly: full screen, and Greek
// subtitles auto-selected when the file has a Greek track (el/gre/ell are the
// codes MKVs use), and resume where you left off (--qt-continue=2 = always,
// using VLC's own remembered position). Plain spawn of vlc.exe, no shell.
const VLC_ARGS = ['--fullscreen', '--sub-language=el,gre,ell', '--qt-continue=2'];
function findVlc() {
  if (process.platform !== 'win32') return null;
  const dirs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'];
  for (const d of dirs) {
    if (!d) continue;
    const exe = path.join(d, 'VideoLAN', 'VLC', 'vlc.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function launch(p, { reveal }) {
  const plat = process.platform;
  if (plat === 'win32') {
    const vlc = !reveal && findVlc();
    if (vlc) return spawn(vlc, [...VLC_ARGS, p], { detached: true, stdio: 'ignore' });
    return spawn('explorer.exe', reveal ? ['/select,' + p] : [p], { detached: true, stdio: 'ignore' });
  }
  if (plat === 'darwin') {
    return spawn('open', reveal ? ['-R', p] : [p], { detached: true, stdio: 'ignore' });
  }
  // linux / other — no universal "select in manager", so reveal opens the dir.
  return spawn('xdg-open', [reveal ? path.dirname(p) : p], { detached: true, stdio: 'ignore' });
}

function openHandler(reveal) {
  return (req, res) => {
    const { path: p } = req.body || {};
    if (!p) return res.status(400).json({ error: 'path required' });
    try {
      launch(p, { reveal }).unref();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

app.post('/api/open', openHandler(false));
app.post('/api/reveal', openHandler(true));

// Clean JSON errors (e.g. malformed request body) instead of HTML stack traces.
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.message || 'Server error' });
});

// Best-effort "open my default browser at this URL", cross-platform. Uses plain
// openers (explorer/open/xdg-open) — no `cmd /c` shell spawn — to keep the
// helper's behavior unremarkable to antivirus heuristics.
function openBrowser(url) {
  try {
    const plat = process.platform;
    if (plat === 'win32') spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
    else if (plat === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* ignore — just print the URL */ }
}

const server = app.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  🎬  Movie Library helper v${VERSION} running at ${url}`);
  ensurePlayerFocus();
  if (PUBLIC_DIR) {
    console.log('      • Local app is served here — open the URL above, or');
    console.log('      • open your hosted (Vercel) UI; it will connect to this helper.\n');
    // Auto-open the local UI (skip with MOVIELIB_NO_OPEN=1).
    if (!process.env.MOVIELIB_NO_OPEN) openBrowser(url);
  } else {
    console.log('      • API-only helper (no local UI folder found).');
    console.log('      • Open your hosted (Vercel) UI; it will connect to this helper.\n');
  }
});

// If the port is taken, an OLD helper (or another app) is already running —
// make that obvious instead of failing silently, which is what left people on
// a stale version after an "update".
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\n  ⚠  Port ${PORT} is already in use — another Movie Library helper is`);
    console.error('     probably still running. Close that window first, then start this one');
    console.error(`     again. (Or use a different port: set PORT=4701 before launching.)\n`);
    process.exit(1);
  }
  throw e;
});
