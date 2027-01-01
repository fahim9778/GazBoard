'use strict';
const codeAt = Date.now();      // for startup-time.txt: everything before this is Windows loading the program
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, Menu, screen, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const crypto = require('node:crypto');
const StorageLocation = require('./storage-location.js');
const Instance = require('./instance.js');

const SRC = path.join(__dirname, 'src');
const isDev = process.argv.includes('--dev');

/*
 * Keep drawing at full speed while a screen recorder is running.
 *
 * Windows tells Chromium when a window is covered up, so it can stop drawing
 * one nobody is looking at and save the battery. Sound in principle; wrong in
 * practice the moment Zoom, Teams or OBS puts a floating sharing bar on screen.
 * Those bars are see-through windows that sit above everything, and they are
 * routinely mistaken for something covering the board. The board is right in
 * front of the person teaching, and the app has quietly throttled itself: ink
 * lags the pen, and the drawn nib stutters where the system cursor does not.
 *
 * These two switches turn that guess off. The cost is a window genuinely buried
 * behind others still drawing at full rate - a little more battery in a case
 * that barely happens to a whiteboard, which is open because it is being used.
 *
 * Both must be set before the app is ready; Chromium reads them once at startup.
 */
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// The one place the app knows about the internet, and it only looks.
const RELEASES_URL = 'https://github.com/fahim9778/GazBoard/releases';
// Overridable so the suite can serve a known reply from localhost and test the
// whole chain - fetch, parse, compare, decide - without depending on the
// network or on what happens to be released today.
const UPDATE_API = process.env.GAZBOARD_UPDATE_API
  || 'https://api.github.com/repos/fahim9778/GazBoard/releases?per_page=30';
/*
 * The second way to ask, for when the first is refused.
 *
 * GitHub answers questions to its API only 60 times an hour for each internet
 * address, and on a university, office or mobile network hundreds of people
 * share one - so "Check for updates" can be turned away with a 403 though this
 * computer has asked once. The newest desktop release also carries a small
 * file, latest.yml, saying its version (it is what the Windows updater reads);
 * fetching it is an ordinary download, not an API question, so that limit does
 * not apply. /releases/latest is always the desktop release (the release
 * channel guard keeps the Latest badge on it).
 */
const UPDATE_FILE = process.env.GAZBOARD_UPDATE_FILE
  || 'https://github.com/fahim9778/GazBoard/releases/latest/download/latest.yml';

/** The version in a latest.yml, or null. */
function versionFromLatestYml(text) {
  const m = /^version:\s*['"]?([0-9][0-9A-Za-z.+-]*)['"]?\s*$/m.exec(String(text || ''));
  return m && desktopRelease('v' + m[1]) ? m[1] : null;
}
module.exports.versionFromLatestYml = versionFromLatestYml;

/*
 * Read a desktop version out of a release tag, or answer null.
 *
 * One repository publishes two kinds of release: v2.6.6 for the desktop and
 * android-2.6.6-v1 for the phone. GitHub's "latest release" is simply whichever
 * was published most recently, so an Android build put out after a desktop one
 * wears the Latest badge - and an updater that trusted it was handed the tag
 * "android-2.6.6-v1", failed to read a version out of it, and told everyone
 * they were current on a version that was two releases old.
 *
 * So the tags this build cares about are named here, and everything else is
 * ignored rather than guessed at.
 */
function desktopRelease(tag) {
  if (typeof tag !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(tag.trim());
  if (!m) return null;
  return { nums: [+m[1], +m[2], +m[3]], pre: m[4] || null };
}

/** Positive when a is the later version. Mirrors src/js/core/version.js. */
function compareReleases(a, b) {
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] - b.nums[i];
  if (a.pre && !b.pre) return -1;          // a release beats its own prerelease
  if (!a.pre && b.pre) return 1;
  return 0;
}

/*
 * Pick the newest desktop release out of whatever GitHub sent.
 *
 * A list is walked and the highest version wins - not the most recently
 * published, which is the mistake that started all this. A single release
 * object is still accepted, because that is what the older endpoint returns
 * and what the test suite serves.
 */
function newestRelease(payload) {
  const list = Array.isArray(payload) ? payload : [payload];
  let best = null, bestV = null;
  for (const r of list) {
    if (!r || r.draft) continue;
    const v = desktopRelease(r.tag_name);
    if (!v) continue;
    if (!bestV || compareReleases(v, bestV) > 0) { best = r; bestV = v; }
  }
  return best;
}
module.exports.newestRelease = newestRelease;

/*
 * Reading handwriting on Windows ("Convert to text").
 *
 * Windows has a handwriting recognizer of its own - the one behind the pen
 * keyboard - and PowerShell can reach it through the Windows Runtime, so
 * nothing is installed and nothing is bundled. The ink goes in as a small JSON
 * file of points, one list per line of writing; the words come back the same
 * way. It never leaves the computer.
 *
 * Answers: { ok: true, lines: [...], recognizer } or { ok: false, code }, where
 * code is 'no-recognizer' (none for that language - the list of those that are
 * installed comes along), 'unsupported' (not Windows, or a Windows without the
 * inking runtime), 'timeout' or 'failed'.
 */
const INK_SCRIPT = String.raw`
param([string]$In, [string]$Out)
$ErrorActionPreference = 'Stop'
function Done($o) { [IO.File]::WriteAllText($Out, ($o | ConvertTo-Json -Depth 6 -Compress), (New-Object Text.UTF8Encoding $false)) }
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  try { Add-Type -AssemblyName System.Numerics.Vectors } catch {}
  $null = [Windows.UI.Input.Inking.InkRecognizerContainer, Windows.UI.Input.Inking, ContentType = WindowsRuntime]
  $null = [Windows.UI.Input.Inking.InkStrokeContainer, Windows.UI.Input.Inking, ContentType = WindowsRuntime]
  $null = [Windows.UI.Input.Inking.InkStrokeBuilder, Windows.UI.Input.Inking, ContentType = WindowsRuntime]
  $null = [Windows.UI.Input.Inking.InkPoint, Windows.UI.Input.Inking, ContentType = WindowsRuntime]
} catch { Done @{ ok = $false; code = 'unsupported'; error = $_.Exception.Message }; exit 0 }
try {
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1' } | Select-Object -First 1
  function Await($op, [Type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    if (-not $task.Wait(30000)) { throw 'timeout' }
    $task.Result
  }
  $req = [IO.File]::ReadAllText($In, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $rc = New-Object Windows.UI.Input.Inking.InkRecognizerContainer
  $all = @($rc.GetRecognizers())
  $names = @($all | ForEach-Object { $_.Name })
  $pick = $null
  foreach ($m in @($req.match)) {
    foreach ($r in $all) { if ($r.Name -like ('*' + $m + '*')) { $pick = $r; break } }
    if ($pick) { break }
  }
  if (-not $pick) { Done @{ ok = $false; code = 'no-recognizer'; installed = $names }; exit 0 }
  $rc.SetDefaultRecognizer($pick)
  $builder = New-Object Windows.UI.Input.Inking.InkStrokeBuilder
  $identity = [System.Numerics.Matrix3x2]::Identity
  $listType = [System.Collections.Generic.IReadOnlyList[Windows.UI.Input.Inking.InkRecognitionResult]]
  $lines = New-Object System.Collections.Generic.List[string]
  foreach ($line in @($req.lines)) {
    $sc = New-Object Windows.UI.Input.Inking.InkStrokeContainer
    foreach ($s in @($line)) {
      $pts = New-Object 'System.Collections.Generic.List[Windows.UI.Input.Inking.InkPoint]'
      foreach ($p in @($s)) {
        $pt = New-Object Windows.Foundation.Point([double]$p[0], [double]$p[1])
        $pts.Add((New-Object Windows.UI.Input.Inking.InkPoint($pt, [single]0.5)))
      }
      if ($pts.Count -eq 1) { $pts.Add((New-Object Windows.UI.Input.Inking.InkPoint((New-Object Windows.Foundation.Point(([double]$s[0][0] + 1), [double]$s[0][1])), [single]0.5))) }
      $sc.AddStroke($builder.CreateStrokeFromInkPoints($pts, $identity))
    }
    $res = Await ($rc.RecognizeAsync($sc, [Windows.UI.Input.Inking.InkRecognitionTarget]::All)) $listType
    $words = New-Object System.Collections.Generic.List[string]
    # The candidates come back as a read-only list, which PowerShell cannot index: [0] on it hands back the
    # WHOLE list, and adding that as text joins every guess with spaces ("ov on our ou or"). Walking it and
    # stopping at the first gives the best guess alone.
    foreach ($r in $res) { foreach ($cand in $r.GetTextCandidates()) { $words.Add([string]$cand); break } }
    $lines.Add(($words -join ' '))
  }
  Done @{ ok = $true; recognizer = $pick.Name; lines = $lines.ToArray() }
} catch {
  Done @{ ok = $false; code = 'failed'; error = $_.Exception.Message }
}
`;
module.exports.INK_SCRIPT = INK_SCRIPT;

async function readHandwriting(request, { platform = process.platform, run = spawn, timeoutMs = 45000 } = {}) {
  if (platform !== 'win32') return { ok: false, code: 'unsupported', error: 'Handwriting is read on Windows only' };
  const lines = Array.isArray(request && request.lines) ? request.lines : [];
  if (!lines.length) return { ok: false, code: 'failed', error: 'No ink' };
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gazboard-ink-'));
  const script = path.join(dir, 'read.ps1'), input = path.join(dir, 'in.json'), output = path.join(dir, 'out.json');
  try {
    // the BOM tells Windows PowerShell 5 the script is UTF-8
    await fsp.writeFile(script, '﻿' + INK_SCRIPT, 'utf8');
    await fsp.writeFile(input, JSON.stringify({ match: [].concat(request.match || ['English']).map(String), lines }), 'utf8');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-In', input, '-Out', output];
    const exit = await new Promise((resolve) => {
      let child;
      try { child = run('powershell.exe', args, { windowsHide: true }); } catch (e) { resolve({ error: e.message }); return; }
      let err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} resolve({ timeout: true }); }, timeoutMs);
      child.stderr?.on('data', (d) => { err += d.toString(); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
      child.on('close', (c) => { clearTimeout(timer); resolve({ code: c, err }); });
    });
    if (exit.timeout) return { ok: false, code: 'timeout', error: 'Reading the handwriting took too long' };
    let answer = null;
    try { answer = JSON.parse((await fsp.readFile(output, 'utf8')).replace(/^﻿/, '')); } catch {}
    if (!answer) return { ok: false, code: 'failed', error: (exit.err || exit.error || 'no answer from Windows').trim().slice(0, 300) };
    if (answer.ok && !Array.isArray(answer.lines)) answer.lines = answer.lines == null ? [] : [answer.lines];
    return answer;
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
module.exports.readHandwriting = readHandwriting;

// Smoke runs use a throwaway profile so tests never see (or clobber) real boards.
// GAZBOARD_USER_DATA points the whole profile somewhere else and is kept between
// runs - the restart tests need two launches to share one profile, and it doubles
// as an explicit override for anyone who wants one.
/**
 * Where a portable build keeps its boards: a folder beside the .exe.
 *
 * electron-builder's portable target unpacks itself into a temp directory and
 * runs from there, so left alone it would write to the same per-user AppData
 * folder the installer uses - the stick would carry the program and leave the
 * work behind, and a portable copy would quietly share (and an uninstall could
 * delete) an installed copy's boards. PORTABLE_EXECUTABLE_DIR is the one thing
 * that survives the unpack: it is where the .exe the user double-clicked
 * actually lives.
 *
 * The folder is not merely checked for permission but written to, because a
 * write-protected stick, a CD, or a network share can all claim to be writable
 * and then refuse. If it cannot be written, this returns null and the app falls
 * back to the normal per-user folder rather than refusing to start.
 *
 * Exported for the test suite; there is no other reason for it to be public.
 */
function portableUserData(env = process.env) {
  const exeDir = env.PORTABLE_EXECUTABLE_DIR;
  if (!exeDir) return null;
  const beside = path.join(exeDir, 'GazBoard-Data');
  try {
    fs.mkdirSync(beside, { recursive: true });
    const probe = path.join(beside, '.write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return beside;
  } catch {
    return null;                 // read-only stick, or unpacked into Program Files
  }
}
module.exports.portableUserData = portableUserData;

if (process.env.GAZBOARD_USER_DATA) {
  fs.mkdirSync(process.env.GAZBOARD_USER_DATA, { recursive: true });
  app.setPath('userData', process.env.GAZBOARD_USER_DATA);
} else if (portableUserData()) {
  // ahead of --smoke on purpose: it is the only way the suite can watch a real
  // launch pick the folder beside the .exe, and a smoke run is never portable
  // unless a test deliberately makes it one
  app.setPath('userData', portableUserData());
} else if (process.argv.includes('--smoke')) {
  const tmp = path.join(os.tmpdir(), 'gazboard-smoke');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  app.setPath('userData', tmp);
}

/* ------------------------------------------------------------------ *
 *  app:// protocol  (lets the renderer use real ES modules + workers)
 * ------------------------------------------------------------------ */
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false } }
]);

/*
 * The page is about 90 small files, and each one only names the next ones once it has been read. Asked
 * for one by one on a slow or cold disk, that is a long queue. So they are all read together, in the
 * order they lie on the disk, just before the page asks; each is handed over once, and everything else
 * (pictures, fonts, a page loaded again) is read as always.
 */
const pageFiles = new Map();
const PAGE_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function readPageEarly() {
  const add = (file) => { const got = fsp.readFile(file); got.catch(() => {}); pageFiles.set(file, got); };
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) add(p);
    }
  };
  try { add(path.join(SRC, 'css', 'app.css')); add(path.join(SRC, 'index.html')); walk(path.join(SRC, 'js')); } catch { /* read one by one, then */ }
}

function registerProtocol() {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const target = path.normalize(path.join(SRC, rel));
    if (!target.startsWith(SRC)) return new Response('Forbidden', { status: 403 });
    const usual = () => net.fetch(pathToFileURL(target).toString());
    const early = pageFiles.get(target);
    if (!early) return usual();
    pageFiles.delete(target);
    return early.then((body) => new Response(body, { headers: { 'content-type': PAGE_TYPES[path.extname(target)] } }), usual);
  });
}

/* ------------------------------------------------------------------ *
 *  Board storage (local only - no accounts, no cloud)
 * ------------------------------------------------------------------ */
const defaultDataDir = () => StorageLocation.defaultBoardsDir(app.getPath('userData'));
let storedStorageLocation = StorageLocation.readConfig(app.getPath('userData'));
let activeDataDir = storedStorageLocation?.boardsDir || null;
let storageFallback = false;
let storageSwitching = false;
let storageWriteGate = null;
let storageWriteCount = 0;
let storageWriteIdle = [];
const storageFlushes = new Map();
const deletableStorageCopies = new Map();
const dataDir = () => activeDataDir || defaultDataDir();
async function ensureDataDir() { await fsp.mkdir(dataDir(), { recursive: true }); }

/*
 * The board index (see boards:list): kept on this computer in the app's own folder, never in the
 * boards folder, so a shared or synced boards folder gets no extra file and two computers never
 * fight over it. One index per boards folder. Losing it costs nothing but one slower listing.
 */
const boardIndexes = new Map();
const boardIndexFile = () => path.join(app.getPath('userData'), 'board-index.json');
let boardIndexDisk = null;
async function boardIndex(dir) {
  if (boardIndexes.has(dir)) return boardIndexes.get(dir);
  if (boardIndexDisk === null) {
    try { boardIndexDisk = JSON.parse(await fsp.readFile(boardIndexFile(), 'utf8')); } catch { boardIndexDisk = {}; }
    if (!boardIndexDisk || typeof boardIndexDisk !== 'object' || boardIndexDisk.version !== 1) boardIndexDisk = { version: 1, dirs: {} };
  }
  const idx = (boardIndexDisk.dirs[dir] && typeof boardIndexDisk.dirs[dir] === 'object') ? boardIndexDisk.dirs[dir] : {};
  boardIndexes.set(dir, idx);
  return idx;
}
/** Could this board file (its text or its bytes) hold a link to another board: a link card, or "@[name](b:id)" in some words? */
const mayLink = (raw) => raw.includes('](b:') || raw.includes('"boardlink"');
const LINK_BREATH_MS = 25;
let boardIndexTimer = null;
function saveBoardIndex(dir, idx) {
  boardIndexDisk.dirs[dir] = idx;
  const keep = Object.keys(boardIndexDisk.dirs);
  if (keep.length > 6) for (const d of keep.slice(0, keep.length - 6)) { if (d !== dir) delete boardIndexDisk.dirs[d]; }
  clearTimeout(boardIndexTimer);
  boardIndexTimer = setTimeout(() => {
    writeAtomic(boardIndexFile(), JSON.stringify(boardIndexDisk)).catch(() => { /* next time */ });
  }, 1500);
}

async function withStorageWrite(write) {
  while (storageWriteGate) await storageWriteGate;
  storageWriteCount++;
  try { return await write(); }
  finally {
    if (--storageWriteCount === 0) {
      for (const resolve of storageWriteIdle) resolve();
      storageWriteIdle = [];
    }
  }
}

async function pauseStorageWrites() {
  let resume;
  storageWriteGate = new Promise((resolve) => { resume = resolve; });
  if (storageWriteCount) await new Promise((resolve) => storageWriteIdle.push(resolve));
  return () => { storageWriteGate = null; resume(); };
}

// Which board was open last. This used to live in the renderer's localStorage,
// which Chromium flushes to disk lazily - so a machine that was restarted rather
// than shut down cleanly lost the pointer, the app opened a blank canvas, and
// every launch left another empty "Untitled board" behind. It looked exactly
// like the boards had been deleted. It is a plain file written by the main
// process now, so it is on disk the moment it is set.
const lastBoardFile = () => path.join(app.getPath('userData'), 'last-board.json');

/**
 * Write via a temp file and rename. Rename is atomic on Windows and POSIX, so a
 * power cut can leave the old file or the new one - never a half-written one.
 */
/* =================================================================== *
 *  The asset store
 *
 *  Pictures and imported pages used to be written inside the board file, as
 *  base64 text. A board carrying a few slides came to tens of megabytes, and
 *  every save rewrote all of it to record one new stroke - which is time spent
 *  on the thread that watches the pen.
 *
 *  They live in their own files now, named for a SHA-256 of their contents, and
 *  the board keeps only "asset:<name>". Identical pictures are stored once
 *  however many boards or pages use them, and a picture is only ever written
 *  the first time it is seen.
 *
 *  Nothing is ever deleted here. An orphaned file costs disk; a file deleted
 *  while a board still wanted it costs someone their work.
 * =================================================================== */
const assetsDir = () => activeDataDir ? path.join(dataDir(), 'assets') : path.join(app.getPath('userData'), 'assets');
const ASSET_NAME = /^[0-9a-f]{64}\.[a-z0-9]{1,8}$/;   // nothing else is opened
const ASSET_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg'
};
const ASSET_MIME = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml'
};

/** Split a data: URL into its media type and its bytes. Null if it is not one. */
function decodeDataUrl(url) {
  const m = /^data:([^;,]*)(;base64)?,/.exec(String(url || ''));
  if (!m) return null;
  const body = String(url).slice(m[0].length);
  try {
    return {
      mime: m[1] || 'application/octet-stream',
      buf: m[2] ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8')
    };
  } catch { return null; }
}

/**
 * writeAtomic() for a board handed over in pieces (boards:savePart / boards:saveParts). The pieces
 * are written one after another into the same temporary file, so they are never joined into one
 * big string here: the main process stays free to pass the pen's events on to the page.
 */
async function writeAtomicParts(file, parts) {
  const tmp = file + '.' + process.pid + '.tmp';
  const writeAll = async (target) => {
    const fh = await fsp.open(target, 'w');
    try { for (const p of parts) await fh.writeFile(p); }
    finally { await fh.close(); }
  };
  await writeAll(tmp);
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    // rename across a lock (Windows AV, a synced folder) - fall back to a plain write
    await writeAll(file);
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/*
 * Safety copies. A boards folder on Google Drive, OneDrive or Dropbox is only
 * as good as the sync program under it: clear its cache at the wrong moment and
 * a board can come back cut short or filled with zeros. So the first time a
 * board is saved in each run of the app, the copy already on disk - if it is
 * whole - is copied to this computer's own app-data folder, outside any synced
 * folder. One copy per board, replaced at most once a run, so it costs one file
 * copy per board per day of work, never a copy per save.
 */
/*
 * Where they go can be chosen in Settings (a second drive when C: is short of
 * room). The choice is kept in safety-location.json beside the settings; a
 * chosen folder that has gone missing (a drive unplugged) falls back to the
 * usual place rather than losing copies.
 */
const defaultSafetyDir = () => path.join(app.getPath('userData'), 'safety-copies');
const safetyConfigFile = () => path.join(app.getPath('userData'), 'safety-location.json');
let safetyCfg;   // what safety-location.json says: { dir?, off? }; undefined = not read yet
function readSafetyCfg() {
  if (safetyCfg === undefined) {
    safetyCfg = {};
    try {
      const cfg = JSON.parse(fs.readFileSync(safetyConfigFile(), 'utf8'));
      if (cfg && typeof cfg === 'object') {
        if (typeof cfg.dir === 'string' && path.isAbsolute(cfg.dir)) safetyCfg.dir = path.resolve(cfg.dir);
        if (cfg.off === true) safetyCfg.off = true;
      }
    } catch { /* never chosen: on, in the usual place */ }
  }
  return safetyCfg;
}
async function writeSafetyCfg(next) {
  safetyCfg = { ...(next.dir ? { dir: next.dir } : {}), ...(next.off ? { off: true } : {}) };
  if (!safetyCfg.dir && !safetyCfg.off) await fsp.rm(safetyConfigFile(), { force: true });
  else await writeAtomic(safetyConfigFile(), JSON.stringify({ version: 1, ...safetyCfg }, null, 2));
}
const chosenSafetyDir = () => readSafetyCfg().dir || null;
const safetyOff = () => readSafetyCfg().off === true;
let safetyDirSeen = { dir: null, at: 0 };
function safetyDir() {
  const chosen = chosenSafetyDir();
  if (!chosen) return defaultSafetyDir();
  // looked at no more than twice a minute: a save never waits on a drive being asked if it is there
  if (safetyDirSeen.dir === chosen && Date.now() - safetyDirSeen.at < 30000) return safetyDirSeen.ok ? chosen : defaultSafetyDir();
  let ok = false;
  try { ok = fs.statSync(chosen).isDirectory(); } catch { /* gone: the usual place for now */ }
  safetyDirSeen = { dir: chosen, at: Date.now(), ok };
  return ok ? chosen : defaultSafetyDir();
}
const SAFETY_FOLDER_NAME = 'GazBoard safety copies';
/** A picked folder gets a folder of its own inside it, so picking E:\ does not scatter copies across E:\. */
const safetyFolderFor = (picked) => (path.basename(path.resolve(picked)).toLowerCase() === SAFETY_FOLDER_NAME.toLowerCase()
  ? path.resolve(picked) : path.join(path.resolve(picked), SAFETY_FOLDER_NAME));
async function safetyInfo() {
  const dir = safetyDir();
  let count = 0, bytes = 0;
  try {
    for (const f of await fsp.readdir(dir)) {
      if (!f.endsWith('.json')) continue;
      try { bytes += (await fsp.stat(path.join(dir, f))).size; count++; } catch { /* gone meanwhile */ }
    }
  } catch { /* none kept yet */ }
  const sizeOf = async (folder, keep) => {
    let n = 0, b = 0;
    try {
      for (const f of await fsp.readdir(folder)) {
        if (!keep(f)) continue;
        try { b += (await fsp.stat(path.join(folder, f))).size; n++; } catch { /* gone meanwhile */ }
      }
    } catch { /* not there yet */ }
    return { n, b };
  };
  const spareMedia = await sizeOf(path.join(dir, 'assets'), (f) => ASSET_NAME.test(f));
  const boardFiles = await sizeOf(dataDir(), (f) => f.endsWith('.json') && f !== 'folders.json');
  const media = await sizeOf(assetsDir(), (f) => ASSET_NAME.test(f));
  const chosen = chosenSafetyDir();
  return { dir, custom: !!chosen, missing: !!chosen && path.resolve(dir) !== chosen, off: safetyOff(),
    count, bytes: bytes + spareMedia.b, media: spareMedia.n,
    boards: boardFiles.n, boardsBytes: boardFiles.b + media.b, boardMedia: media.n };
}
/**
 * Keep the safety copies in another folder: they are moved there (copied, then the old ones
 * removed), and only once every one has arrived is the new place remembered. Never inside the
 * boards folder - spares in the same place as the boards would break together with them.
 */
async function moveSafetyCopies(target, reset = false) {
  const to = reset ? defaultSafetyDir() : safetyFolderFor(target);
  const within = (parent, child) => { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  if (!reset) {
    if (typeof target !== 'string' || !path.isAbsolute(target)) return { ok: false, error: 'Choose a folder.' };
    if (within(path.resolve(dataDir()), to) || within(to, path.resolve(dataDir())))
      return { ok: false, error: 'Choose a folder outside the boards folder: the safety copies are there for when the boards folder breaks.' };
    if (within(path.resolve(app.getAppPath()), to)) return { ok: false, error: 'Choose a folder outside the GazBoard application.' };
  }
  const from = safetyDir();
  try {
    await fsp.mkdir(to, { recursive: true });
    const probe = path.join(to, '.gazboard-write-test');
    await fsp.writeFile(probe, ''); await fsp.rm(probe, { force: true });
  } catch (e) { return { ok: false, error: 'That folder cannot be written to (' + (e.code || e.message) + ').' }; }
  let moved = 0;
  if (path.resolve(from) !== path.resolve(to)) {
    let files = [];
    try { files = (await fsp.readdir(from)).filter((f) => f.endsWith('.json')); } catch { /* nothing kept yet */ }
    let media = [];
    try { media = (await fsp.readdir(path.join(from, 'assets'))).filter((f) => ASSET_NAME.test(f)); } catch { /* no media kept yet */ }
    try {
      for (const f of files) { await fsp.copyFile(path.join(from, f), path.join(to, f)); moved++; }
      if (media.length) await fsp.mkdir(path.join(to, 'assets'), { recursive: true });
      for (const f of media) { await fsp.copyFile(path.join(from, 'assets', f), path.join(to, 'assets', f)); await new Promise((r) => setImmediate(r)); }
    } catch (e) { return { ok: false, error: 'Could not copy the safety copies there (' + (e.code || e.message) + '). Nothing was changed.' }; }
    for (const f of files) await fsp.rm(path.join(from, f), { force: true }).catch(() => {});
    for (const f of media) await fsp.rm(path.join(from, 'assets', f), { force: true }).catch(() => {});
    await fsp.rmdir(path.join(from, 'assets')).catch(() => {});
  }
  try { await writeSafetyCfg({ ...readSafetyCfg(), dir: reset ? null : to }); } catch (e) { return { ok: false, error: e.message }; }
  safetyDirSeen = { dir: null, at: 0 };
  return { ok: true, dir: to, moved };
}
/*
 * Turning safety copies off stops new ones and removes the ones kept (they are spares, nothing
 * else); turning them on again starts them afresh.
 */
async function setSafetyOff(off) {
  await writeSafetyCfg({ ...readSafetyCfg(), off: !!off });
  if (off) {
    const dir = safetyDir();
    try { for (const f of await fsp.readdir(dir)) if (f.endsWith('.json')) await fsp.rm(path.join(dir, f), { force: true }).catch(() => {}); } catch { /* none kept */ }
    await fsp.rm(path.join(dir, 'assets'), { recursive: true, force: true }).catch(() => {});
    safetyTaken.clear(); mediaSpared.clear();
  }
  return { ok: true, off: !!off };
}
/*
 * A spare of every board at once, for someone who has just said yes: one board at a time, with a
 * pause between them, the copying done by the system (never read into the app), so drawing and
 * saving carry on exactly as before while it runs. A board whose spare is already as new as it is
 * skipped, and a board that does not look whole is never copied.
 */
let safetyBackfilling = false;
async function backfillSafetyCopies() {
  if (safetyBackfilling || safetyOff()) return;
  safetyBackfilling = true;
  try {
    const dir = dataDir();
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json') && f !== 'folders.json'); } catch { return; }
    for (const f of files) {
      if (safetyOff() || dir !== dataDir()) return;
      while (storageSwitching) await new Promise((r) => setTimeout(r, 1000));
      try {
        const file = path.join(dir, f), dest = path.join(safetyDir(), f);
        const st = await fsp.stat(file);
        const have = await fsp.stat(dest).catch(() => null);
        if (have && have.mtimeMs >= st.mtimeMs) continue;
        if (!(await looksWhole(file))) continue;
        await fsp.mkdir(safetyDir(), { recursive: true });
        await fsp.copyFile(file, dest + '.tmp');
        await fsp.rename(dest + '.tmp', dest);
        safetyTaken.add(dir + '|' + path.basename(f, '.json'));
      } catch { /* that one is left for its next save */ }
      await new Promise((r) => setTimeout(r, SAFETY_PAUSE_MS));
    }
    // then the pictures, PDF pages and voice notes, each one only once
    let media = [];
    try { media = (await fsp.readdir(assetsDir())).filter((f) => ASSET_NAME.test(f)); } catch { /* none yet */ }
    for (const f of media) {
      if (safetyOff() || dir !== dataDir()) return;
      while (storageSwitching) await new Promise((r) => setTimeout(r, 1000));
      if (await spareMedia(f)) await new Promise((r) => setTimeout(r, SAFETY_PAUSE_MS));
    }
  } finally { safetyBackfilling = false; }
}
/*
 * Spares of the media. A picture, PDF or voice note never changes once stored - its file is named
 * after the SHA-256 of its contents - so each is copied once and never again, and whether a copy is
 * whole can always be told by hashing it. The hashing reads the file a slice at a time and lets
 * everything else run between slices, so it never holds anything up.
 */
const mediaSpared = new Set();
const spareMediaDir = () => path.join(safetyDir(), 'assets');
async function fileMatchesName(file, name) {
  const want = name.split('.')[0].toLowerCase();
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', () => resolve(false));
    rs.on('end', () => resolve(h.digest('hex') === want));
  });
}
/** The same check for bytes already read: hashed a slice at a time, with a pause for everything else between slices. */
async function bytesMatchName(buf, name) {
  const h = crypto.createHash('sha256'), step = 1024 * 1024;
  for (let i = 0; i < buf.length; i += step) {
    h.update(buf.subarray(i, i + step));
    if (i + step < buf.length) await new Promise((r) => setImmediate(r));
  }
  return h.digest('hex') === name.split('.')[0].toLowerCase();
}
/** A spare of one stored media file, unless there is one already. True when one was made. */
async function spareMedia(name) {
  if (safetyOff() || !ASSET_NAME.test(name) || mediaSpared.has(name)) return false;
  const dest = path.join(spareMediaDir(), name);
  try { await fsp.access(dest); mediaSpared.add(name); return false; } catch { /* not yet */ }
  const src = path.join(assetsDir(), name);
  // a damaged picture is never kept as its own spare
  if (!(await fileMatchesName(src, name))) return false;
  try {
    await fsp.mkdir(spareMediaDir(), { recursive: true });
    await fsp.copyFile(src, dest + '.tmp');
    await fsp.rename(dest + '.tmp', dest);
    mediaSpared.add(name);
    return true;
  } catch { return false; }
}
/** A picture that is missing or damaged in the boards folder, read from its spare - and put back. */
async function mediaFromSpare(name) {
  const spare = path.join(spareMediaDir(), name);
  if (!(await fileMatchesName(spare, name))) return null;
  const buf = await fsp.readFile(spare).catch(() => null);
  if (!buf) return null;
  // mend the boards folder too, quietly: the spare is known to be whole
  fsp.mkdir(assetsDir(), { recursive: true }).then(() => fsp.copyFile(spare, path.join(assetsDir(), name) + '.tmp'))
    .then(() => fsp.rename(path.join(assetsDir(), name) + '.tmp', path.join(assetsDir(), name))).catch(() => {});
  return buf;
}
const SAFETY_PAUSE_MS = process.argv.includes('--smoke') ? 5 : 250;
/** Once a launch, a minute in: whatever has no spare yet gets one, in the background. */
function scheduleSafetyCatchUp() {
  if (process.argv.includes('--smoke')) return;
  setTimeout(() => { if (!safetyOff() && fs.existsSync(safetyDir())) backfillSafetyCopies().catch(() => {}); }, 60000);
}
/*
 * A board that has just opened was read whole, so it is a good spare: a little later - never while
 * the board is still opening - the system copies the file over. Nothing is read or written by the
 * app itself, so there is nothing for the pen to wait on.
 */
function keepOpenedBoard(dir, id) {
  const key = dir + '|' + id;
  if (safetyOff() || safetyTaken.has(key)) return;
  setTimeout(() => { takeSafetyCopy(dir, id).catch(() => {}); }, process.argv.includes('--smoke') ? 200 : 8000);
}
const safetyTaken = new Set();
/** Does this file look whole: starts with {, ends with }, no run of zeros at its end? Reads only its two ends. */
async function looksWhole(file) {
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const { size } = await fh.stat();
    if (size < 2) return false;
    const n = Math.min(256, size);
    const head = Buffer.alloc(n), tail = Buffer.alloc(n);
    await fh.read(head, 0, n, 0);
    await fh.read(tail, 0, n, size - n);
    if (tail.includes(0)) return false;
    return head.toString('utf8').trimStart().startsWith('{') && tail.toString('utf8').trimEnd().endsWith('}');
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
}
async function takeSafetyCopy(dir, id) {
  const key = dir + '|' + id;
  if (safetyOff() || safetyTaken.has(key)) return;
  try {
    const file = path.join(dir, id + '.json');
    // a brand-new board has nothing on disk yet, and a damaged one is never copied over the good
    // copy kept from before: either way it is looked at again at the next save
    if (!(await looksWhole(file))) return;
    await fsp.mkdir(safetyDir(), { recursive: true });
    const dest = path.join(safetyDir(), id + '.json'), tmp = dest + '.' + process.pid + '.tmp';
    await fsp.copyFile(file, tmp);
    await fsp.rename(tmp, dest);
    safetyTaken.add(key);
  } catch (e) { console.warn('[safety] no copy of', id, e?.message || e); }
}

async function writeAtomic(file, text) {
  const tmp = file + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, text);
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    // rename across a lock (Windows AV, a synced folder) - fall back to a plain write
    await fsp.writeFile(file, text);
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/*
 * Where the boards are, for Settings and the page. `count` (how many boards the
 * usual folder already holds, for the reset question) reads every board file,
 * so only the Storage controls ask for it, and it is read without holding up
 * anything else; app:info, asked for on every My boards, never counts.
 */
/*
 * Where a folder picker should open for a boards folder: the folder the person
 * picked (the one holding GazBoard), or the nearest folder above it that still
 * exists when a drive was unplugged. Undefined leaves the system's own start.
 */
function pickerStart(boardsDir) {
  if (!boardsDir) return undefined;
  let dir = path.resolve(boardsDir);
  if (path.basename(dir).toLowerCase() === StorageLocation.FOLDER_NAME.toLowerCase()) dir = path.dirname(dir);
  for (;;) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* not there: try the folder above */ }
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}
module.exports.pickerStart = pickerStart;

async function storageInfo({ count = false } = {}) {
  let defaultExistingBoards = 0;
  if (count) {
    try {
      for (const name of await fsp.readdir(defaultDataDir())) {
        if (!name.toLowerCase().endsWith('.json')) continue;
        try { if (StorageLocation.isBoardFile(JSON.parse(await fsp.readFile(path.join(defaultDataDir(), name), 'utf8')))) defaultExistingBoards++; } catch {}
      }
    } catch {}
  }
  return {
    current: dataDir(), default: defaultDataDir(), isCustom: !!storedStorageLocation,
    status: storageFallback ? 'fallback' : 'ok',
    defaultExistingBoards, defaultIsEmpty: defaultExistingBoards === 0
  };
}

function remapImportedBoard(doc, ids) {
  const rewrite = (s) => typeof s === 'string' && s.includes('](b:')
    ? s.replace(/@\[([^\]\n]{1,200})\]\(b:([A-Za-z0-9_-]{1,128})(#\d{1,4})?\)/g,
      (all, name, id, page) => ids.has(id) ? `@[${name}](b:${ids.get(id)}${page || ''})` : all)
    : s;
  const visit = (value) => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return rewrite(value);
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = visit(item);
    if (out.type === 'boardlink' && out.board && ids.has(out.board.id)) out.board.id = ids.get(out.board.id);
    if (out.runs && Array.isArray(out.runs)) {
      const joined = out.runs.map((r) => r.t || '').join('');
      if (joined !== out.text) delete out.runs;
    }
    return out;
  };
  return visit(doc);
}

async function copyStorageContents(fromBoards, toBoards, { merge = false } = {}) {
  const sourceFiles = (await fsp.readdir(fromBoards, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'));
  const occupied = new Set((await fsp.readdir(toBoards).catch(() => [])));
  const remap = new Map();
  const sources = [];
  for (const entry of sourceFiles) {
    const raw = await fsp.readFile(path.join(fromBoards, entry.name));
    let original = null;
    try {
      const parsed = JSON.parse(raw.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) original = parsed;
    } catch {}
    const fileId = path.basename(entry.name, path.extname(entry.name));
    // somebody else's .json that found its way in: not ours to carry
    if (original && !StorageLocation.isBoardFile(original)) continue;
    const oldId = typeof original?.id === 'string' ? original.id : fileId;
    const safeId = /^[A-Za-z0-9_-]{1,128}$/.test(oldId) ? oldId
      : (/^[A-Za-z0-9_-]{1,128}$/.test(fileId) ? fileId : crypto.randomUUID());
    sources.push({ entry, raw, original, oldId, safeId });
    if (original && occupied.has(safeId + '.json') && merge) remap.set(oldId, crypto.randomUUID());
  }
  let copied = 0, skipped = 0;
  const verify = [];
  const sourceBoards = [];
  const createdFiles = [];
  try {
  for (const { entry, raw, original, oldId, safeId } of sources) {
    sourceBoards.push({ name: entry.name, size: raw.length, hash: crypto.createHash('sha256').update(raw).digest('hex') });
    let id = original ? (remap.get(oldId) || safeId) : path.basename(entry.name, path.extname(entry.name));
    let dest = path.join(toBoards, id + '.json');
    if (occupied.has(path.basename(dest))) {
      if (!merge) throw new Error('This folder now contains a board with the same name. Choose “also copy, keeping both” to continue.');
      id = crypto.randomUUID();
      dest = path.join(toBoards, id + '.json');
    }
    const content = original ? (remap.size || id !== oldId
      ? remapImportedBoard({ ...original, id }, remap) : original) : null;
    if (content) content.id = id;
    const bytes = original && id === oldId && !remap.size ? raw
      : (content ? Buffer.from(JSON.stringify(content)) : raw);
    await fsp.writeFile(dest, bytes, { flag: 'wx' });
    createdFiles.push(dest);
    occupied.add(path.basename(dest));
    verify.push({ file: dest, size: bytes.length });
    copied++;
  }
  const sourceAssets = activeDataDir ? assetsDir() : path.join(app.getPath('userData'), 'assets');
  const destAssets = path.resolve(toBoards) === path.resolve(defaultDataDir())
    ? path.join(app.getPath('userData'), 'assets') : path.join(toBoards, 'assets');
  let assetsCopied = 0;
  let assetsSeen = 0;
  const verifyAssets = [];
  const sourceAssetFiles = [];
  try {
    for (const entry of await fsp.readdir(sourceAssets, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      assetsSeen++;
      await fsp.mkdir(destAssets, { recursive: true });
      const src = path.join(sourceAssets, entry.name), dest = path.join(destAssets, entry.name);
      const sourceBytes = await fsp.readFile(src);
      sourceAssetFiles.push({ name: entry.name, size: sourceBytes.length, hash: crypto.createHash('sha256').update(sourceBytes).digest('hex') });
      try {
        await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        createdFiles.push(dest);
        verifyAssets.push({ file: dest, size: sourceBytes.length });
        assetsCopied++;
      }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const existing = await fsp.readFile(dest);
        if (!sourceBytes.equals(existing)) throw new Error(`An asset named ${entry.name} already exists with different contents.`);
        verifyAssets.push({ file: dest, size: sourceBytes.length });
      }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  for (const item of verify) {
    const st = await fsp.stat(item.file);
    if (st.size !== item.size) throw new Error(`Could not verify copied board ${path.basename(item.file)}.`);
  }
  if (verify.length !== sources.length) throw new Error('Could not verify every copied board.');
  if (verifyAssets.length !== assetsSeen) throw new Error('Could not verify every copied asset.');
  for (const item of verifyAssets) {
    const st = await fsp.stat(item.file);
    if (st.size !== item.size) throw new Error(`Could not verify copied asset ${path.basename(item.file)}.`);
  }
  return { copied, skipped, assetsCopied, sourceBoards, sourceAssetFiles, sourceAssets };
  } catch (e) {
    await Promise.all(createdFiles.map((file) => fsp.unlink(file).catch(() => {})));
    throw e;
  }
}

async function trashOldStorageCopies(token) {
  const old = deletableStorageCopies.get(token);
  if (!old) return { ok: false, error: 'These old copies are no longer available to remove.' };
  if (path.resolve(old.boardsDir) === path.resolve(dataDir()))
    return { ok: false, error: 'The old folder is now active. Its boards were kept.' };
  const choice = await dialog.showMessageBox(mainWindow, {
    type: 'warning', title: 'Remove the old board copies?',
    message: 'The new folder has been verified. Move the old board copies and assets to the Trash?',
    detail: old.boardsDir,
    buttons: ['Keep old copies', 'Move old copies to Trash'], defaultId: 0, cancelId: 0, noLink: true
  });
  if (choice.response !== 1) return { ok: false, canceled: true };
  const files = [
    ...old.sourceBoards.map((f) => ({ ...f, path: path.join(old.boardsDir, f.name) })),
    ...old.sourceAssetFiles.map((f) => ({ ...f, path: path.join(old.sourceAssets, f.name) }))
  ];
  const existing = [];
  for (const file of files) {
    let bytes;
    try { bytes = await fsp.readFile(file.path); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (bytes.length !== file.size || crypto.createHash('sha256').update(bytes).digest('hex') !== file.hash)
      return { ok: false, error: 'An old board or asset changed after the copy. Nothing was moved to the Trash.' };
    existing.push(file.path);
  }
  for (const file of existing) await shell.trashItem(file);
  deletableStorageCopies.delete(token);
  return { ok: true, deleted: existing.length };
}

/**
 * What picking this folder would mean, without touching it yet: the GazBoard
 * folder inside it, and whether that already has boards (a second computer
 * pointing at the same synced folder) or will start empty. Nothing is created
 * until the person has said what to do - backing out of the question leaves
 * no stray folder behind.
 */
function checkPickedFolder(selected) {
  const target = StorageLocation.boardsFolderFor(selected);
  if (path.resolve(target) === path.resolve(dataDir()))
    return { ok: true, path: dataDir(), isEmpty: false, existingBoards: 0, unchanged: true };
  const rules = { currentDir: dataDir(), protectedDir: defaultDataDir(), appPath: app.getAppPath(), create: false };
  if (fs.existsSync(target)) return StorageLocation.validateBoardsDir(target, rules);
  // only the folder it goes in exists so far: that one must be a writable folder outside the app
  const parent = StorageLocation.validateBoardsDir(path.dirname(target), { appPath: app.getAppPath(), create: false });
  if (!parent.ok) return parent;
  return { ok: true, path: target, isEmpty: true, existingBoards: 0 };
}

async function applyStorageLocation(target, mode, reset = false) {
  if (storageSwitching) return { ok: false, error: 'A storage change is already in progress.' };
  if (!reset && typeof target === 'string' && path.resolve(target) === path.resolve(dataDir()))
    return { ok: true, unchanged: true };
  const checked = StorageLocation.validateBoardsDir(target, {
    currentDir: reset ? null : dataDir(), protectedDir: defaultDataDir(), appPath: app.getAppPath()
  });
  if (!checked.ok) return { ok: false, error: checked.reason };
  if (!reset && path.resolve(checked.path) === path.resolve(dataDir())) return { ok: true, unchanged: true };
  if (!['copy', 'use-as-is', 'copy-merge', 'empty'].includes(mode)) return { ok: false, error: 'Choose how to use the folder.' };
  storageSwitching = true;
  let switched = false;
  let resumeWrites = null;
  try {
    // while starting, the page has read nothing and has nothing to finish saving
    if (storageIsReady && mainWindow && !mainWindow.isDestroyed()) {
      const ticket = `storage-flush:${Date.now()}:${Math.random()}`;
      const flushed = new Promise((resolve) => {
        const timer = setTimeout(() => { storageFlushes.delete(ticket); resolve(false); }, 10000);
        storageFlushes.set(ticket, (ok) => { clearTimeout(timer); resolve(ok); });
        mainWindow.webContents.send('storage:flush', ticket);
      });
      if (!await flushed) throw new Error('GazBoard could not finish saving the open board. Try again.');
    }
    resumeWrites = await pauseStorageWrites();
    let result = { copied: 0, skipped: 0, assetsCopied: 0 };
    const originalDir = dataDir();
    if ((mode === 'copy' || mode === 'copy-merge') && path.resolve(dataDir()) !== path.resolve(checked.path)) {
      await fsp.mkdir(checked.path, { recursive: true });
      result = await copyStorageContents(dataDir(), checked.path, { merge: mode === 'copy-merge' });
    }
    if (reset) {
      try { fs.unlinkSync(StorageLocation.configFile(app.getPath('userData'))); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      storedStorageLocation = null;
      activeDataDir = null;
    } else {
      StorageLocation.writeConfig(app.getPath('userData'), checked.path);
      storedStorageLocation = { version: 1, boardsDir: checked.path };
      activeDataDir = checked.path;
    }
    storageFallback = false;
    switched = true;
    if (storageIsReady && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('storage:changed');
    let deleteToken;
    if (result.sourceBoards?.length || result.sourceAssetFiles?.length) {
      deleteToken = crypto.randomUUID();
      deletableStorageCopies.set(deleteToken, {
        boardsDir: originalDir, sourceBoards: result.sourceBoards,
        sourceAssets: result.sourceAssets, sourceAssetFiles: result.sourceAssetFiles
      });
    }
    const { sourceBoards, sourceAssetFiles, sourceAssets, ...summary } = result;
    return { ok: true, ...summary, deleteToken };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  } finally {
    resumeWrites?.();
    storageSwitching = false;
    if (storageIsReady && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('storage:resume', { ok: switched });
  }
}

/*
 * The board to reopen. It is remembered for each boards folder as well
 * (byFolder), so switching to another folder and back reopens the board that
 * was left open here - not whatever was opened over there. `id` is still the
 * last one overall, the way it always was, for a file written by an older
 * GazBoard and for the first look at a folder.
 */
async function readLastBoard() {
  try { const raw = JSON.parse(await fsp.readFile(lastBoardFile(), 'utf8')); return raw && typeof raw === 'object' ? raw : {}; } catch { return {}; }
}
/*
 * The pointer file is read, changed and written back, so two saves at once
 * could each read the old file and the second write would undo the first -
 * and a save made just as the boards folder changes would be filed under the
 * new folder. So the folder is taken at the moment of the call, and updates
 * go through one at a time.
 */
let lastBoardQueue = Promise.resolve();
function setLastBoard(id, dir = dataDir()) {
  const run = lastBoardQueue.then(async () => {
    try {
      const was = await readLastBoard();
      const byFolder = was.byFolder && typeof was.byFolder === 'object' ? { ...was.byFolder } : {};
      if (id) byFolder[dir] = id; else delete byFolder[dir];
      // a handful of folders is plenty; the oldest entries go first
      const keys = Object.keys(byFolder); for (const k of keys.slice(0, Math.max(0, keys.length - 20))) delete byFolder[k];
      await writeAtomic(lastBoardFile(), JSON.stringify({ id, at: Date.now(), byFolder }));
    } catch {}
  });
  lastBoardQueue = run;
  return run;
}
/*
 * The board to reopen is read while the window is still loading, not after. Opening a big board kept
 * in Google Drive or OneDrive can take a second or more, and the page takes about as long to be ready
 * to ask for it - so the two now happen side by side and the page finds the board already read.
 * Only the text is fetched early; it is checked exactly as before when the page asks for it, and if
 * anything changed in between (another boards folder, another last board) it is simply read again.
 */
let startupRead = null;
function readLastBoardEarly() {
  const dir = dataDir();
  startupRead = { dir, done: (async () => {
    try {
      const id = await getLastBoard();
      if (!id || /[\\/:*?"<>|\u0000-\u001f]/.test(id) || id.startsWith('.')) return null;
      const text = await fsp.readFile(path.join(dir, id + '.json'), 'utf8');
      startupMark(`last board read ahead (${Math.round(text.length / 1024)} KB)`);
      return { id, text };
    } catch { return null; }
  })() };
}
async function takeEarlyRead(dir, id) {
  const s = startupRead;
  startupRead = null;                       // used once: later asks always read the disk
  if (!s || s.dir !== dir) return null;
  const got = await s.done;
  return got && got.id === id ? got.text : null;
}

async function getLastBoard() {
  const raw = await readLastBoard();
  const here = raw.byFolder && typeof raw.byFolder === 'object' ? raw.byFolder[dataDir()] : undefined;
  if (typeof here === 'string' && here) return here;
  return typeof raw.id === 'string' && raw.id ? raw.id : null;
}

// The app was called OpenBoard up to 1.12. Electron derives userData from the
// package name, so the rename would have stranded every board saved before it.
// On first run under the new name we copy the old folder across; the original is
// left untouched, so an older build still opens its own boards.
// Folders this app has used before, lower-cased. Electron derives the folder
// from productName, so every rename strands the previous one; this is the list
// of names to look for beside the current folder.
const LEGACY_PROFILE_NAMES = ['openboard'];

/**
 * Bring boards across from an earlier name of this app.
 *
 * Matching is done by listing the parent folder and comparing lower-cased, not
 * by guessing the exact spelling: the old folder was "OpenBoard" with capitals,
 * and a literal path only happened to match because Windows filesystems ignore
 * case. On Linux and macOS it would have missed silently, and the user's boards
 * would still be sitting there.
 *
 * Nothing is ever overwritten and the originals are left alone, so this is safe
 * to run on every launch - which it does, in case someone reinstalls the old
 * version, makes more boards, and comes back.
 */
async function migrateLegacyData() {
  try {
    const here = app.getPath('userData');
    const parent = path.dirname(here);
    const mine = path.basename(here).toLowerCase();

    let siblings = [];
    try { siblings = await fsp.readdir(parent, { withFileTypes: true }); } catch { return; }

    let moved = 0, from = [];
    for (const entry of siblings) {
      if (!entry.isDirectory()) continue;
      const name = entry.name.toLowerCase();
      if (name === mine || !LEGACY_PROFILE_NAMES.includes(name)) continue;

      const src = path.join(parent, entry.name, 'boards');
      if (!fs.existsSync(src)) continue;
      const to = dataDir();
      await fsp.mkdir(to, { recursive: true });
      for (const f of await fsp.readdir(src)) {
        if (!f.endsWith('.json')) continue;
        const dest = path.join(to, f);
        if (fs.existsSync(dest)) continue;              // never overwrite newer work
        await fsp.copyFile(path.join(src, f), dest);
        moved++;
      }
      if (moved) from.push(entry.name);
    }
    if (moved) console.log(`carried ${moved} board(s) over from ${from.join(', ')}`);
    return { moved, from };
  } catch (e) {
    console.warn('legacy board migration skipped:', e.message);
    return { moved: 0, from: [] };
  }
}

/* ------------------------------------------------------------------ *
 *  Windows
 * ------------------------------------------------------------------ */
let mainWindow = null;
let revealMainWindow = null;      // shows the main window and closes the starting-up one (createWindow sets it)
let pendingOpen = null;
/*
 * Sticky, unlike pendingOpen, which is cleared the moment the file is handed to
 * the window. The renderer asks whether a file was double-clicked so it knows
 * not to reopen its own last board on top - and it may ask before or after the
 * hand-off. A flag that goes false halfway through would just move the race
 * rather than settle it.
 */
let openedFromFile = false;
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const area = screen.getDisplayMatching(s).workArea;      // ignore a monitor that is gone
    const visible = s.x + s.width > area.x && s.x < area.x + area.width &&
                    s.y + s.height > area.y && s.y < area.y + area.height;
    return visible ? s : { width: s.width, height: s.height, maximized: s.maximized };
  } catch { return null; }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const b = mainWindow.isMaximized() || mainWindow.isFullScreen() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({ ...b, maximized: mainWindow.isMaximized() }));
  } catch { /* not worth bothering the user about */ }
}          // .gazboard file passed on the command line

function boardFileFromArgv(argv) {
  return argv.slice(1).find((a) => /\.(gazboard|openboard|json)$/i.test(a) && fs.existsSync(a)) || null;
}

async function openBoardPath(filePath) {
  if (!filePath) return;
  try {
    const data = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    // Which file this is, not just what is in it. An exported board keeps the
    // id of the board it came from, so two different files can carry the same
    // id; the renderer needs the path to tell them apart. See claimLocalBoard().
    data.origin = filePath;
    openedFromFile = true;
    // a page still loading could not hear it: it is handed over the moment the page is in
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame()) send('board:open', data);
    else pendingOpen = data;
  } catch (e) {
    dialog.showErrorBox('Could not open board', `${filePath}\n\n${e.message}`);
  }
}

/*
 * The page starts loading before the boards folder has been checked - in Google Drive, right after the
 * computer starts, that check alone can take many seconds. So every question the page asks waits here
 * until the folder is known to be good: nothing is read or saved before that, exactly as before.
 */
let storageIsReady = false, storageNowReady = () => {};
const storageReady = new Promise((resolve) => { storageNowReady = () => { storageIsReady = true; resolve(); }; });
const answer = (channel, fn) => ipcMain.handle(channel, async (...args) => {
  if (!storageIsReady) await storageReady;
  return fn(...args);
});

/*
 * One main window, always. Windows can deliver a second double-click while the first window is still
 * being made; answering it with another window left one of the two never shown - and GazBoard running
 * unseen after the other was closed.
 */
let makingWindow = false;
function createWindow() {
  if (makingWindow || (mainWindow && !mainWindow.isDestroyed())) return;
  makingWindow = true;
  try { makeMainWindow(); } finally { makingWindow = false; }
}
function makeMainWindow() {
  const saved = loadWindowState();
  mainWindow = new BrowserWindow({
    width: saved?.width ?? 1440, height: saved?.height ?? 900,
    x: saved?.x, y: saved?.y,
    // Small enough to snap beside another window. Windows Snap works in
    // LOGICAL pixels, so on a 1920-wide screen at 150% scaling half the desktop
    // is only 640 logical px - a 900px minimum silently refuses to fit there and
    // the window ends up overlapping whatever it was meant to sit next to.
    minWidth: 460, minHeight: 480,
    backgroundColor: '#f3f2f1',
    title: 'GazBoard',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(SRC, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
      /*
       * The preload script cannot see the flags this app was started with -
       * process.argv over there belongs to the renderer, and Chromium fills it
       * with its own switches. Anything the page side needs to know about how
       * the app was launched has to be handed across deliberately, and this is
       * the door for it. Today that is one flag: --smoke, which is how preload
       * knows to hand the suite a way to put something on the machine's
       * clipboard. A normal launch passes nothing and the page gets nothing.
       */
      additionalArguments: process.argv.includes('--smoke') ? ['--smoke'] : [],
      // The renderer's half of the switches above: never slow the board's
      // drawing down because something appears to be covering it.
      backgroundThrottling: false
    }
  });
  Menu.setApplicationMenu(buildMenu());
  mainWindow.loadURL('app://board/index.html');
  /*
   * With the starting-up window up, the main window waits until its board is drawn (the page says
   * so), so it opens on the board rather than on an empty frame - but never longer than a few
   * seconds past being ready, whatever the page is doing. Without it, it shows when ready, as always.
   */
  let shown = false;
  const reveal = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    if (saved?.maximized) mainWindow.maximize();
    mainWindow.show();
    send('window:resized');
    closeSplash();
    startupMark('window shown');
    // the LibreOffice question, answered once the board is up and nobody is waiting on it
    setTimeout(() => { try { findSoffice(); } catch { /* not found is an answer too */ } }, 4000);
    if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  };
  revealMainWindow = reveal;
  mainWindow.once('ready-to-show', () => {
    startupMark('page ready');
    if (!splash) { reveal(); return; }
    storageReady.then(() => setTimeout(reveal, 6000));
  });
  mainWindow.webContents.once('did-finish-load', () => {
    if (pendingOpen) { send('board:open', pendingOpen); pendingOpen = null; }
    send('window:resized');
  });

  // Belt and braces for the canvas: tell the renderer to re-measure on every
  // window geometry change, including the ones that fire no DOM resize event.
  for (const ev of ['resize', 'maximize', 'unmaximize', 'restore', 'enter-full-screen', 'leave-full-screen', 'move'])
    mainWindow.on(ev, () => send('window:resized'));
  screen.on('display-metrics-changed', () => send('window:resized'));

  mainWindow.on('close', saveWindowState);
  mainWindow.on('closed', () => { mainWindow = null; });

  if (process.argv.includes('--smoke')) {
    mainWindow.webContents.on('console-message', (_e, level, message, line, src) => {
      if (/cert_verify|ssl_client/.test(message)) return;
      console.log(`[renderer] ${message}${src ? ' (' + String(src).split('/').pop() + ':' + line + ')' : ''}`);
    });
    mainWindow.webContents.once('did-finish-load', async () => {
      try { await require(process.env.GAZBOARD_TEST || './test/smoke.js').run(mainWindow, app); }
      catch (e) { console.error('SMOKE FAILED:', e); app.exit(1); }
    });
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => { if (/^(https?|mailto):/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}

function send(channel, payload) { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload); }

/*
 * The menu bar in the app's language. The words come from the same language
 * files the window uses (src/locales), keyed by the English, so there is one
 * translation to keep and not two.
 */
let menuWords = {};
function T(s) { return menuWords[s] || s; }

// Registered once, at load: a window opened again on macOS must not add a
// second listener every time.
ipcMain.on('app:language', (_e, code) => {
  // A language code and nothing else: it is joined into a path below
  if (typeof code !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$/.test(code)) return;
  menuWords = {};
  if (code !== 'en') {
    try { menuWords = JSON.parse(fs.readFileSync(path.join(__dirname, 'src', 'locales', code + '.json'), 'utf8')); }
    catch { menuWords = {}; }
  }
  Menu.setApplicationMenu(buildMenu());
});

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const cmd = (id) => () => send('menu:command', id);
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: T('File'),
      submenu: [
        { label: T('New board'), accelerator: 'CmdOrCtrl+N', click: cmd('board.new') },
        { label: T('Open board…'), accelerator: 'CmdOrCtrl+O', click: cmd('board.open') },
        { label: T('Save a copy…'), accelerator: 'CmdOrCtrl+S', click: cmd('board.save') },
        { type: 'separator' },
        { label: T('Insert image…'), click: cmd('insert.image') },
        { label: T('Insert document (Word / PowerPoint / PDF)…'), click: cmd('insert.document') },
        { label: T('Insert answer cover'), click: cmd('insert.curtain') },
        { label: T('Insert link to a board…'), click: cmd('insert.boardlink') },
        { type: 'separator' },
        { label: T('Export as PNG…'), click: cmd('export.png') },
        { label: T('Export as PDF…'), click: cmd('export.pdf') },
        { label: T('Export as SVG…'), click: cmd('export.svg') },
        { type: 'separator' },
        isMac ? { role: 'close', label: T('Close window') } : { role: 'quit', label: T('Quit') }
      ]
    },
    {
      label: T('Edit'),
      submenu: [
        { label: T('Undo'), accelerator: 'CmdOrCtrl+Z', click: cmd('edit.undo') },
        { label: T('Redo'), accelerator: 'CmdOrCtrl+Shift+Z', click: cmd('edit.redo') },
        { type: 'separator' },
        { label: T('Cut'), accelerator: 'CmdOrCtrl+X', click: cmd('edit.cut') },
        { label: T('Copy'), accelerator: 'CmdOrCtrl+C', click: cmd('edit.copy') },
        // registerAccelerator: false shows the shortcut in the menu without
        // claiming the key. The page therefore sees Ctrl+V itself and raises
        // one ordinary paste event, so there is a single path that decides
        // what to paste rather than two racing to answer first.
        { label: T('Paste'), accelerator: 'CmdOrCtrl+V', registerAccelerator: false, click: cmd('edit.paste') },
        { label: T('Duplicate'), accelerator: 'CmdOrCtrl+D', click: cmd('edit.duplicate') },
        { label: T('Delete'), click: cmd('edit.delete') },
        { type: 'separator' },
        { label: T('Select all'), accelerator: 'CmdOrCtrl+A', click: cmd('edit.selectAll') },
        { label: T('Clear canvas'), click: cmd('edit.clear') }
      ]
    },
    {
      label: T('View'),
      submenu: [
        { label: T('Zoom in'), accelerator: 'CmdOrCtrl+=', click: cmd('view.zoomIn') },
        { label: T('Zoom out'), accelerator: 'CmdOrCtrl+-', click: cmd('view.zoomOut') },
        { label: T('Reset zoom'), accelerator: 'CmdOrCtrl+0', click: cmd('view.zoomReset') },
        { label: T('Fit to board'), accelerator: 'CmdOrCtrl+Shift+F', click: cmd('view.fit') },
        { type: 'separator' },
        { label: T('Format background…'), click: cmd('view.background') },
        { label: T('Toggle ruler'), accelerator: 'CmdOrCtrl+R', click: cmd('view.ruler') },
        { type: 'separator' },
        // F5 is shown here but handled by the page, the same way Paste is: the
        // page also has to hear it while presenting, and a menu that claimed
        // the key would stop it getting there.
        { label: T('Present'), accelerator: 'F5', registerAccelerator: false, click: cmd('view.present') },
        { label: T('View mode'), accelerator: 'CmdOrCtrl+Alt+V', registerAccelerator: false, click: cmd('view.viewMode') },
        { label: T('Class timer'), click: cmd('timer.open') },
        { label: T('Cover answers again'), click: cmd('curtain.coverAll') },
        { type: 'separator' },
        { label: T('Full screen'), accelerator: process.platform === 'darwin' ? 'Ctrl+Cmd+F' : 'F11', role: 'togglefullscreen' },
        { label: T('Maximise window'), click: () => { if (mainWindow) mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize(); } },
        { role: 'toggleDevTools', label: T('Developer tools') }
      ]
    },
    { label: T('Help'), submenu: [ { label: T('Keyboard shortcuts'), click: cmd('help.shortcuts') }, { label: T('About GazBoard'), click: cmd('help.about') } ] }
  ];
  return Menu.buildFromTemplate(template);
}

/* ------------------------------------------------------------------ *
 *  LibreOffice discovery (best-fidelity Office conversion path)
 * ------------------------------------------------------------------ */
/*
 * The updater, loaded the first time it is needed. A build that somehow went
 * out without it (or without electron-updater) falls back to the download
 * page rather than failing to start.
 */
let updaterInstance;
function updater() {
  if (updaterInstance !== undefined) return updaterInstance;
  // A Microsoft Store copy is updated by the Store and nothing else.
  if (process.windowsStore) { updaterInstance = null; return null; }
  try {
    const { createUpdater } = require('./updater.js');
    updaterInstance = createUpdater({ app, net, notePath: path.join(app.getPath('userData'), 'update-note.json') });
  } catch (e) {
    console.warn('updater unavailable:', e && e.message);
    updaterInstance = null;
  }
  return updaterInstance;
}

const { resolveSoffice } = require('./soffice.js');
const { convertWithMsOffice } = require('./msoffice.js');
/*
 * Probed once and remembered: the search touches the filesystem a few dozen
 * times and the answer cannot change while the app is open. Installing
 * LibreOffice under a running GazBoard therefore needs a restart before the
 * app sees it, which is why About reports what was found.
 */
let _soffice; // undefined = not probed, null = absent
function findSoffice() {
  if (_soffice !== undefined) return _soffice;
  _soffice = resolveSoffice();
  if (_soffice) console.log('[import] LibreOffice:', _soffice);
  return _soffice;
}

function runSoffice(bin, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, windowsHide: true });
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('LibreOffice timed out')); }, 120000);
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(err || ('exit ' + code))); });
  });
}

async function convertWithSoffice(filePath) {
  const bin = findSoffice();
  if (!bin) return null;
  const out = await fsp.mkdtemp(path.join(os.tmpdir(), 'gazboard-'));
  const profile = pathToFileURL(path.join(out, 'profile')).toString();
  try {
    await runSoffice(bin, ['--headless', '--norestore', '--invisible', `-env:UserInstallation=${profile}`,
      '--convert-to', 'pdf:writer_pdf_Export', '--outdir', out, filePath], out);
    const pdf = (await fsp.readdir(out)).find((f) => f.toLowerCase().endsWith('.pdf'));
    if (!pdf) return null;
    const buf = await fsp.readFile(path.join(out, pdf));
    return buf;
  } catch (e) {
    console.warn('[import] LibreOffice conversion failed:', e.message);
    return null;
  } finally {
    fsp.rm(out, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 *  Fallback conversion: hidden window renders the file to HTML
 *  (mammoth for .docx, built-in OOXML reader for .pptx) then printToPDF
 * ------------------------------------------------------------------ */
function convertWithHiddenWindow(filePath, kind, { finalLook = true } = {}) {
  return new Promise((resolve, reject) => {
    const token = 'cv' + Date.now() + Math.random().toString(36).slice(2);
    const win = new BrowserWindow({
      show: false, width: 1280, height: 900,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false, offscreen: false }
    });
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; ipcMain.removeListener('convert:ready', onReady); ipcMain.removeListener('convert:error', onError); try { win.destroy(); } catch {} fn(v); };
    const onReady = async (_e, msg) => {
      if (msg.token !== token) return;
      try {
        const pdf = await win.webContents.printToPDF({
          printBackground: true, margins: { marginType: 'none' },
          // Electron's printToPDF takes a custom page size in INCHES
          pageSize: { width: msg.widthMm / 25.4, height: msg.heightMm / 25.4 }
        });
        done(resolve, pdf);
      } catch (e) { done(reject, e); }
    };
    const onError = (_e, msg) => { if (msg.token === token) done(reject, new Error(msg.message)); };
    ipcMain.on('convert:ready', onReady);
    ipcMain.on('convert:error', onError);
    setTimeout(() => done(reject, new Error('Conversion timed out')), 120000);
    const q = new URLSearchParams({ token, kind, file: filePath, finalLook: finalLook ? '1' : '0' });
    win.loadURL('app://board/convert.html?' + q.toString());
  });
}

/* ------------------------------------------------------------------ *
 *  Exporting the board to PDF
 *
 *  The renderer builds one HTML page per sheet (each holding a bitmap of
 *  that sheet, rendered by the same canvas renderer that draws the board,
 *  so what you print is exactly what you saw). We load it in a hidden
 *  window and let Chromium print it at the requested paper size.
 * ------------------------------------------------------------------ */
function printHtmlToPdf(html, { widthIn, heightIn, landscape = false }) {
  return new Promise(async (resolve, reject) => {
    let dir = null, win = null;
    const cleanup = () => {
      try { if (win && !win.isDestroyed()) win.destroy(); } catch {}
      if (dir) fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('PDF export timed out')); }, 180000);
    try {
      dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gazboard-pdf-'));
      const file = path.join(dir, 'sheet.html');
      await fsp.writeFile(file, html, 'utf8');
      win = new BrowserWindow({
        show: false, width: 1200, height: 900,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false, offscreen: false }
      });
      await win.loadURL(pathToFileURL(file).toString());
      // give the embedded bitmaps a moment to decode before printing
      await win.webContents.executeJavaScript(
        'new Promise(r => { const go = () => requestAnimationFrame(() => requestAnimationFrame(r));' +
        ' if (document.fonts && document.fonts.ready) document.fonts.ready.then(go); else go(); })', true);
      const pdf = await win.webContents.printToPDF({
        printBackground: true,
        margins: { marginType: 'none' },
        landscape: false,          // the page size below is already oriented
        pageSize: { width: widthIn, height: heightIn }   // Electron wants INCHES
      });
      clearTimeout(timer);
      cleanup();
      resolve(pdf);
    } catch (e) {
      clearTimeout(timer);
      cleanup();
      reject(e);
    }
  });
}

/* ------------------------------------------------------------------ *
 *  LAN sync
 *
 *  Off unless switched on. Nothing below runs, binds a port or sends a packet
 *  until the renderer asks it to, so an installed copy whose owner never visits
 *  Settings behaves exactly as it did before any of this existed.
 * ------------------------------------------------------------------ */
let syncService = null;
let phoneService = null;

/** The picture-from-phone receiver, made the first time somebody opens its card. */
function phoneReceiver() {
  if (phoneService) return phoneService;
  const { createPhoneReceiver } = require('./sync/phone.js');
  phoneService = createPhoneReceiver({
    // the bytes go to the window as they are; it checks them again and builds the picture
    onPhoto: ({ bytes, mime }) => send('phone:photo', { bytes: new Uint8Array(bytes), mime }),
    onVisit: (v) => send('phone:visit', v)
  });
  return phoneService;
}

/**
 * Boards waiting on an answer from the window, by ticket.
 *
 * This used to register an ipcMain handler per ticket and remove it when the
 * question was settled, which had one bad edge. A question that timed out took
 * its channel away with it - so answering a dialog somebody had left on screen
 * for five minutes invoked a channel that no longer existed, which Electron
 * logs as an error and the renderer sees as a rejection. Nobody was at fault
 * there; a person took their time, which is allowed.
 *
 * One permanent handler and a map has no such edge: a ticket nobody is waiting
 * for is answered with `false` and forgotten, quietly, and the caller can tell
 * the person that the sender has already given up.
 */
const asking = new Map();

/**
 * Answer a pending question, once.
 * @returns {boolean} false when nothing was waiting - already answered, timed
 *   out, or from a build that never asked. Never an error.
 */
function settleAsk(ticket, outcome) {
  const entry = asking.get(ticket);
  if (!entry) return false;
  asking.delete(ticket);
  clearTimeout(entry.timer);
  entry.resolve(outcome);
  return true;
}

/** Everyone still waiting is declined. What stopping and quitting both mean. */
function declineAllPending() {
  for (const ticket of [...liveAsking.keys()]) settleLive(ticket, null);
  for (const ticket of [...asking.keys()]) settleAsk(ticket, null);
}

/*
 * Writing together: questions from the other device, answered by the page (src/js/live).
 * Kept apart from the questions above, because these come several times a second and
 * most of them are held open on purpose until there is something to say.
 */
const liveAsking = new Map();
function settleLive(ticket, reply) {
  const entry = liveAsking.get(ticket);
  if (!entry) return false;
  liveAsking.delete(ticket);
  clearTimeout(entry.timer);
  entry.resolve(reply);
  return true;
}

function sync() {
  if (syncService) return syncService;
  const { createSyncService } = require('./sync/desktop.js');
  syncService = createSyncService({
    userDataDir: app.getPath('userData'),
    onPeers: (peers) => send('sync:peers', peers),
    onReceiving: (info) => send('sync:receiving', info),
    onLive: ({ message, from }) => new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) { resolve(null); return; }
      const ticket = 'live' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      // an invitation waits for a person; anything else that is not answered in a while never will be
      const timer = setTimeout(() => settleLive(ticket, null), message && message.k === 'ask' ? 5 * 60 * 1000 : 40000);
      liveAsking.set(ticket, { resolve, timer });
      try { send('sync:live', { ticket, message, from }); } catch { settleLive(ticket, null); }
    }),
    // A board that has arrived is a question for the person, not a decision for
    // the main process. This hands it to the window and waits for an answer;
    // no window, no answer, and the transfer is declined.
    askAboutBoard: ({ board, from }) => new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) { resolve(null); return; }
      const ticket = 'ask' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      // A dialog nobody answers must not hold the sending machine for ever.
      const timer = setTimeout(() => settleAsk(ticket, null), 5 * 60 * 1000);
      asking.set(ticket, { resolve, timer });
      try { send('sync:incoming', { ticket, board, from }); }
      catch { settleAsk(ticket, null); }
    })
  });
  return syncService;
}

/* ------------------------------------------------------------------ *
 *  IPC
 * ------------------------------------------------------------------ */
function ipc() {
  // the page, as it starts: what it is opening (shown in the starting-up window), then that it is done
  ipcMain.on('app:startupStep', (_e, text) => { startupMark('page: ' + String(text || '').slice(0, 120)); splashStatus(text); });
  ipcMain.on('app:startupDone', (_e, info) => {
    startupMark('board on screen');
    if (revealMainWindow) revealMainWindow();
    pageFiles.clear();        // whatever the page never asked for
    const o = info && typeof info === 'object' ? info : {};
    writeStartupTimes({ 'page timings (ms since the page began)': JSON.stringify(o.page || {}) });
  });
  answer('app:info', async () => ({
    version: app.getVersion(), platform: process.platform,
    electron: process.versions.electron, chrome: process.versions.chrome, boardsDir: dataDir(),
    storage: await storageInfo(),
    // Looking for LibreOffice means checking folders on every drive, and on a cloud or network drive each
    // check can take a while - so the answer is only given once it is known, never looked for here, on the
    // way to opening the first board. It is looked for a few seconds after start (see reveal).
    libreoffice: _soffice === undefined ? null : !!_soffice, sofficePath: _soffice || null, libreofficeKnown: _soffice !== undefined,
    userData: app.getPath('userData'),
    // the suite drives the app headlessly; it must never be stopped by a
    // consent dialog, and it must never reach the network
    smoke: process.argv.includes('--smoke'),
    // A .gazboard was double-clicked: the renderer must not open anything of
    // its own choosing, or its guess will land on top of what was asked for.
    // Answered from the main process because it knows before the window exists,
    // which is the only way to settle this without a race.
    pendingBoardFile: openedFromFile,
    // installed from the Microsoft Store (an MSIX package): the Store updates it, GitHub is never asked
    store: process.windowsStore ? 'msstore' : null
  }));

  answer('storage:get', () => storageInfo({ count: true }));
  answer('storage:choose', async () => {
    // open where the boards are now (or were, when that folder has gone missing), as other apps do;
    // the usual place inside the app's own data is no help to anyone, so that one keeps the system's start
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where GazBoard saves boards', properties: ['openDirectory', 'createDirectory'],
      defaultPath: pickerStart(activeDataDir || (storageFallback ? storedStorageLocation?.boardsDir : null))
    });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    return checkPickedFolder(r.filePaths[0]);
  });
  answer('safety:get', () => safetyInfo());
  answer('safety:choose', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where GazBoard keeps safety copies', properties: ['openDirectory', 'createDirectory'], defaultPath: safetyDir()
    });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    return moveSafetyCopies(r.filePaths[0]);
  });
  answer('safety:apply', (_e, dir) => moveSafetyCopies(dir));
  answer('safety:reset', () => moveSafetyCopies(null, true));
  answer('safety:setOff', (_e, off) => setSafetyOff(off));
  answer('safety:backfill', () => { backfillSafetyCopies().catch(() => {}); return { started: true }; });
  answer('safety:busy', () => safetyBackfilling);
  answer('safety:open', async () => { const d = safetyDir(); await fsp.mkdir(d, { recursive: true }).catch(() => {}); return shell.openPath(d); });
  answer('storage:apply', async (_e, opts = {}) =>
    applyStorageLocation(opts.path, opts.mode));
  answer('storage:reset', async (_e, opts = {}) =>
    applyStorageLocation(defaultDataDir(), opts.mode, true));
  answer('storage:delete-old', async (_e, token) => trashOldStorageCopies(token));
  /*
   * The My boards folders, kept beside the boards in a chosen folder so they
   * travel with them (see catalogueOf in src/js/core/folders.js). Only ever
   * the one file, only in a chosen folder - the usual place keeps them in
   * settings exactly as before - and only when it reads as a catalogue.
   */
  const catalogueFile = () => (activeDataDir ? path.join(dataDir(), 'folders.json') : null);
  answer('storage:catalogue:read', async () => {
    const file = catalogueFile();
    if (!file) return null;
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.folders) ? raw : null;
    } catch { return null; }
  });
  answer('storage:catalogue:write', async (_e, json) => {
    const file = catalogueFile();
    if (!file || typeof json !== 'string' || json.length > 4 * 1024 * 1024) return false;
    try {
      const raw = JSON.parse(json);
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.folders)) return false;
      await withStorageWrite(async () => { await ensureDataDir(); await writeAtomic(file, json); });
      return true;
    } catch { return false; }
  });
  answer('storage:flush-ack', (_e, ticket, ok = true) => {
    const finish = storageFlushes.get(ticket);
    if (!finish) return false;
    storageFlushes.delete(ticket);
    finish(ok !== false);
    return true;
  });

  answer('fs:readFile', async (_e, p) => { const b = await fsp.readFile(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); });

  answer('dialog:open', async (_e, opts) => {
    const r = await dialog.showOpenDialog(mainWindow, opts || {});
    return r.canceled ? [] : r.filePaths;
  });

  answer('dialog:save', async (_e, opts) => {
    const o = { ...(opts || {}) };
    /*
     * startIn 'videos': a lesson video. The box opens in the folder the last one was saved to (the page
     * passes it along as part of defaultPath) or, the first time - or when that folder has gone - in the
     * system's Videos folder, rather than wherever the system happens to start.
     */
    if (o.startIn === 'videos') {
      const want = typeof o.defaultPath === 'string' ? o.defaultPath : '';
      const dir = path.isAbsolute(want) ? path.dirname(want) : '';
      let ok = false;
      if (dir) { try { ok = fs.statSync(dir).isDirectory(); } catch { ok = false; } }
      if (!ok) {
        let videos = '';
        try { videos = app.getPath('videos'); } catch { videos = ''; }
        if (videos) o.defaultPath = path.join(videos, path.basename(want || 'lesson'));
      }
    }
    delete o.startIn;
    const r = await dialog.showSaveDialog(mainWindow, o);
    return r.canceled ? null : r.filePath;
  });

  answer('fs:writeFile', async (_e, { filePath, data }) => {
    await fsp.writeFile(filePath, Buffer.from(data));
    return true;
  });

  answer('shell:showItem', (_e, p) => { shell.showItemInFolder(p); });

  /*
   * Open the boards folder itself, with the boards in it.
   *
   * showItemInFolder was the wrong call here. It opens the folder CONTAINING
   * what you name and highlights it, so asking for the boards folder opened
   * its parent with the boards folder sitting there selected - one click short
   * of what the button says, and confusing enough that people assumed their
   * boards were missing.
   *
   * The path is built here rather than sent in from the window, so it is the
   * same one the app actually saves to, joined the way this operating system
   * joins paths - a renderer gluing on '/boards' was near enough on Windows
   * and not something to keep relying on.
   */
  answer('shell:openBoards', async () => {
    const dir = dataDir();
    try { await fsp.mkdir(dir, { recursive: true }); } catch { /* it is there, or it cannot be */ }
    const err = await shell.openPath(dir);
    // openPath answers with an empty string on success and a reason on failure.
    if (err) { shell.showItemInFolder(dir); return false; }
    return true;
  });
  answer('shell:openExternal', async (_e, url) => {
    // only ever our own releases page - never an arbitrary URL from the board
    if (typeof url !== 'string' || !url.startsWith(RELEASES_URL)) return false;
    await shell.openExternal(url);
    return true;
  });

  /**
   * Ask GitHub what the newest release is.
   *
   * The only network call the app ever makes, and it happens solely because
   * the user said yes to it. Nothing is sent: no board data, no identifier,
   * not even a query string - it is a plain GET of a public endpoint, and
   * GitHub sees what any web request shows it. The answer is a version string
   * and a URL; deciding what to do with them belongs to the renderer.
   */
  answer('updates:check', async () => {
    if (process.windowsStore) return { ok: false, error: 'The Microsoft Store keeps this copy up to date' };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const endpoint = process.env.GAZBOARD_UPDATE_API || UPDATE_API;
      const res = await net.fetch(endpoint, {
        signal: ctl.signal,
        headers: { 'User-Agent': `GazBoard/${app.getVersion()}`, Accept: 'application/vnd.github+json' }
      });
      if (!res.ok) {
        // turned away (most often the hourly limit, shared with everyone on this network): ask the other way
        try {
          const f = await net.fetch(process.env.GAZBOARD_UPDATE_FILE || UPDATE_FILE, {
            signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': `GazBoard/${app.getVersion()}` }
          });
          const version = f.ok ? versionFromLatestYml(await f.text()) : null;
          if (version) {
            return { ok: true, version, name: 'GazBoard v' + version, url: RELEASES_URL + '/tag/v' + encodeURIComponent(version), prerelease: false, via: 'file' };
          }
        } catch { /* reported below, as the first refusal */ }
        return { ok: false, error: res.status === 403 || res.status === 429
          ? 'GitHub is busy answering this network right now - try again in an hour'
          : `GitHub replied ${res.status}` };
      }
      const j = newestRelease(await res.json());
      if (!j || typeof j.tag_name !== 'string') return { ok: false, error: 'Unexpected reply from GitHub' };
      return {
        ok: true,
        version: j.tag_name.replace(/^v/i, ''),
        name: typeof j.name === 'string' ? j.name : j.tag_name,
        url: RELEASES_URL + '/tag/' + encodeURIComponent(j.tag_name),
        prerelease: !!j.prerelease
      };
    } catch (e) {
      // offline, blocked, rate-limited or timed out - all the same to the caller
      return { ok: false, error: e.name === 'AbortError' ? 'The check timed out' : 'No connection' };
    } finally {
      clearTimeout(timer);
    }
  });

  /*
   * Download-and-install (updater.js). Like the check above, nothing here
   * runs unless the person presses the button: download fetches the version
   * the check found, install puts it in place on a restart.
   */
  answer('updates:mode', async () => {
    const u = updater();
    return u ? u.mode() : { mode: 'page', reason: 'unavailable' };
  });
  answer('updates:download', async (e, version) => {
    const u = updater();
    if (!u) return { ok: false, error: 'The updater is not part of this build' };
    let last = 0;
    return u.download(String(version || ''), (frac, got, total) => {
      const now = Date.now();
      if (now - last < 120 && frac < 1) return;      // a few updates a second is plenty for a bar
      last = now;
      try { e.sender.send('updates:progress', { frac, got, total }); } catch { /* window gone */ }
    });
  });
  answer('updates:install', async (_e, opts) => {
    const u = updater();
    return u ? u.install({ now: !(opts && opts.now === false) }) : { ok: false, error: 'The updater is not part of this build' };
  });
  answer('updates:note', async () => {
    const u = updater();
    return u ? u.takeNote() : null;
  });

  /* --- board persistence --- */
  /*
   * The list of boards, for My boards, Recent, links and the rest.
   *
   * It used to open and read every board file every time it was asked - several times while the app
   * starts. On a boards folder in Google Drive or OneDrive that can mean fetching every board from the
   * internet before the first one shows. So what each file says (its name, picture, size) is kept in
   * a small index on this computer, and a file is read again only when its size or time has changed.
   * Looking at a file's size and time is quick even on a cloud drive; reading it is not.
   */
  answer('boards:list', async () => {
    await ensureDataDir();
    const dir = dataDir();
    const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json'));
    const index = await boardIndex(dir);
    const seen = new Set(files);
    let changed = false;
    const out = [];
    const one = async (f) => {
      let st = null, was = null;
      try {
        st = await fsp.stat(path.join(dir, f));
        was = index[f];
        if (was && was.mtime === st.mtimeMs && was.size === st.size) { if (was.meta) out.push({ ...was.meta, modified: st.mtimeMs }); return; }
        const text = await fsp.readFile(path.join(dir, f), 'utf8');
        const raw = JSON.parse(text);
        changed = true;
        if (!StorageLocation.isBoardFile(raw)) { index[f] = { mtime: st.mtimeMs, size: st.size, meta: null }; return; }   // some other program's .json: not a board
        const meta = { id: raw.id || path.basename(f, '.json'), name: raw.name || 'Untitled board', objects: (raw.objects || []).length, thumb: raw.thumb || null, origin: raw.origin || null };
        index[f] = { mtime: st.mtimeMs, size: st.size, meta, links: mayLink(text) };
        out.push({ ...meta, modified: st.mtimeMs });
      } catch {
        /*
         * Half-written, not downloaded yet, or damaged. A file this computer has known as a board
         * stays listed under the name it had, so it can still be clicked - and clicking it says what
         * is wrong (boards:check) - instead of quietly vanishing from My boards. Anything never seen
         * as a board is left out, and looked at again next time.
         */
        if (st && was && was.meta) out.push({ ...was.meta, modified: st.mtimeMs, damaged: true });
      }
    };
    // a few at a time: a cloud drive answers several requests at once much faster than one by one
    for (let i = 0; i < files.length; i += 6) await Promise.all(files.slice(i, i + 6).map(one));
    for (const f of Object.keys(index)) if (!seen.has(f)) { delete index[f]; changed = true; }
    if (changed) saveBoardIndex(dir, index);
    return out.sort((a, b) => b.modified - a.modified);
  });
  /*
   * Which boards have a link to another board in them? ("Linked from" beside the board's name.)
   *
   * Finding out used to mean opening every board in full, one after another, a couple of seconds
   * after GazBoard opened - and the pen's signals come through this same process, so on a folder
   * full of boards, or one on Google Drive, even the hovering pen stuttered. Whether a file has a
   * link in it is now noted in the index, and only those few are ever opened. A board not noted yet
   * (an index from an older GazBoard) is looked through once, its raw bytes only, one at a time
   * with a breath in between.
   */
  answer('boards:linkers', async () => {
    await ensureDataDir();
    const dir = dataDir(), index = await boardIndex(dir), out = [];
    let looked = false;
    for (const f of Object.keys(index)) {
      const e = index[f];
      if (!e || !e.meta) continue;
      if (typeof e.links !== 'boolean') {
        try { const links = mayLink(await fsp.readFile(path.join(dir, f))); if (index[f] === e) { e.links = links; looked = true; } if (links) out.push(e.meta.id); }
        catch { /* not to be read just now: asked again next time */ }
        await new Promise((r) => setTimeout(r, LINK_BREATH_MS));
      } else if (e.links) out.push(e.meta.id);
    }
    if (looked) saveBoardIndex(dir, index);
    return out;
  });
  /*
   * A board's id is the name of its file in the boards folder, so it must never be able to name a
   * file anywhere else: no slashes, no drive letters, nothing starting with a dot. GazBoard makes
   * plain letters-and-digits ids itself and replaces any other arriving from a file or the network;
   * this is the backstop. It is a little looser than that, so a board already saved under an
   * unusual (but harmless) name still opens, saves and deletes.
   */
  const safeBoardId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 200
    && !/[\\/:*?"<>|\u0000-\u001f]/.test(id) && !id.startsWith('.') && id.trim() === id;
  /*
   * Why a board would not open, for the message My boards shows instead of
   * doing nothing: not there, not readable (a cloud drive that has not brought
   * it down), or there but damaged - and whether a safety copy can stand in.
   */
  answer('boards:check', async (_e, id) => {
    if (!safeBoardId(id)) return { state: 'missing', safety: null };
    let state = 'ok';
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(dataDir(), id + '.json'), 'utf8'));
      if (!StorageLocation.isBoardFile(raw)) state = 'damaged';
    } catch (e) { state = e.code === 'ENOENT' ? 'missing' : e.code ? 'unreadable' : 'damaged'; }
    let safety = null;
    try { safety = (await fsp.stat(path.join(safetyDir(), id + '.json'))).mtimeMs; } catch { /* none kept */ }
    return { state, safety };
  });
  answer('boards:loadSafety', async (_e, id) => {
    if (!safeBoardId(id)) return null;
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(safetyDir(), id + '.json'), 'utf8'));
      return StorageLocation.isBoardFile(raw) ? raw : null;
    } catch { return null; }
  });
  answer('boards:load', async (_e, id) => {
    await ensureDataDir();
    if (!safeBoardId(id)) return null;
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(dataDir(), id + '.json'), 'utf8'));
      if (!StorageLocation.isBoardFile(raw)) return null;
      keepOpenedBoard(dataDir(), id);
      return raw;
    } catch { return null; }
  });
  /*
   * Writing a board out. The renderer sends { id, json } (boards:save), or - for a big board saved
   * while somebody is drawing - the same text in pieces (boards:savePart, then boards:saveParts),
   * so handing it over never holds up the pen. Either way the file written is the same.
   */
  async function saveBoardFile(id, write, moveLast) {
    await ensureDataDir();
    // a board's id is its file name: one that could reach outside the boards folder is never written
    if (!safeBoardId(id)) return false;
    await takeSafetyCopy(dataDir(), id);
    // the board and the "last open" pointer are two separate files; there is no
    // ordering between them, so they go out together rather than one after the
    // other
    const dir = dataDir();
    // what the index knew about this board is out of date the moment it is written
    if (boardIndexes.has(dir)) delete boardIndexes.get(dir)[id + '.json'];
    await Promise.all([
      write(path.join(dir, id + '.json')),
      moveLast ? setLastBoard(id, dir) : Promise.resolve()
    ]);
    return true;
  }
  answer('boards:save', async (_e, payload) => withStorageWrite(async () => {
    // The renderer sends { id, json }. An older shape - the board object itself -
    // is still accepted so nothing breaks if the two sides are ever out of step.
    const board = (payload && typeof payload.json === 'string')
      ? { id: payload.id, json: payload.json }
      : { id: payload.id, json: JSON.stringify(payload) };
    /*
     * Saving normally means "this is what I am working on", so it also moves
     * the pointer that decides what reopens next time.
     *
     * setLast:false is for a board written on somebody else's behalf - one
     * that arrived over the network and was filed without being opened. That
     * must not become the board GazBoard shows on the next launch, or
     * accepting a student's doodle in the background would quietly replace
     * what the teacher was working on.
     */
    const moveLast = !(payload && payload.setLast === false);
    return saveBoardFile(board.id, (file) => writeAtomic(file, board.json), moveLast);
  }));
  /*
   * The pieces of a board on their way in. Kept only until the last one arrives, and thrown away if
   * the rest never come (the page was closed half way): nothing is written until the board is whole,
   * so a save cut short leaves the board file exactly as it was.
   */
  const partSaves = new Map();   // token -> { parts, chars, at }
  const PART_LIMIT = 1 << 29;    // characters; a board bigger than this goes the ordinary way
  const dropStaleParts = () => { const now = Date.now(); for (const [k, v] of partSaves) if (now - v.at > 120000) partSaves.delete(k); };
  answer('boards:savePart', (_e, token, text) => {
    if (typeof token !== 'string' || !token || token.length > 80 || typeof text !== 'string') return false;
    dropStaleParts();
    let job = partSaves.get(token);
    if (!job) {
      if (partSaves.size >= 8) return false;
      job = { parts: [], chars: 0, at: Date.now() };
      partSaves.set(token, job);
    }
    if (job.chars + text.length > PART_LIMIT) { partSaves.delete(token); return false; }
    job.parts.push(text); job.chars += text.length; job.at = Date.now();
    return true;
  });
  answer('boards:saveParts', async (_e, payload) => {
    const token = payload && payload.token;
    const job = typeof token === 'string' ? partSaves.get(token) : null;
    partSaves.delete(token);
    // every piece must have arrived, in order, or nothing is written
    if (!job || !payload || job.parts.length !== payload.count || !payload.id) return false;
    const moveLast = payload.setLast !== false;
    return withStorageWrite(() => saveBoardFile(payload.id, (file) => writeAtomicParts(file, job.parts), moveLast));
  });
  /**
   * Store one picture and return the name the board should remember. Returns
   * null if it cannot - the caller then keeps the picture inline, exactly as
   * before, so a failure here can never lose an image.
   */
  answer('assets:put', async (_e, dataUrl) => withStorageWrite(async () => {
    try {
      const d = decodeDataUrl(dataUrl);
      if (!d || !d.buf.length) return null;
      const ext = ASSET_EXT[d.mime] || 'bin';
      const id = crypto.createHash('sha256').update(d.buf).digest('hex') + '.' + ext;
      await fsp.mkdir(assetsDir(), { recursive: true });
      const file = path.join(assetsDir(), id);
      // already stored: the name IS the contents, so there is nothing to do
      try { await fsp.access(file); return { id }; } catch { /* first time */ }
      await writeAtomic(file, d.buf);
      // its spare, a little later, out of the way of whatever brought the picture in
      if (!safetyOff()) setTimeout(() => { spareMedia(id).catch(() => {}); }, process.argv.includes('--smoke') ? 50 : 5000);
      return { id };
    } catch { return null; }
  }));

  /** Read one picture back as a data: URL. Null when it is not there. */
  answer('assets:get', async (_e, id) => {
    if (!ASSET_NAME.test(String(id || ''))) return null;
    const mime = ASSET_MIME[String(id).split('.').pop()] || 'application/octet-stream';
    const file = path.join(assetsDir(), id);
    let buf = await fsp.readFile(file).catch(() => null);
    // missing, or not what its name says it is: the spare stands in (and mends the folder) when there is one
    if (!safetyOff() && (!buf || !(await bytesMatchName(buf, id)))) {
      const spare = await mediaFromSpare(id).catch(() => null);
      if (spare) buf = spare;
    }
    return buf ? 'data:' + mime + ';base64,' + buf.toString('base64') : null;
  });

  /** Which of these are already stored. Used to avoid sending bytes needlessly. */
  answer('assets:have', async (_e, ids) => {
    const out = {};
    for (const id of Array.isArray(ids) ? ids : []) {
      if (!ASSET_NAME.test(String(id || ''))) { out[id] = false; continue; }
      try { await fsp.access(path.join(assetsDir(), id)); out[id] = true; } catch { out[id] = false; }
    }
    return out;
  });

  /* --- LAN sync. Every one of these is inert until sync:start is called. --- */
  answer('sync:state', () => (syncService ? syncService.state() : {
    running: false, deviceName: '', deviceId: '', port: 0, unusualPort: false,
    expectedPort: 0, error: null, peers: [], paired: []
  }));
  answer('sync:start', () => sync().start());
  answer('sync:stop', async () => {
    // Switching sharing off with a question still on screen would leave the
    // sender holding a socket open on an answer that can no longer come.
    declineAllPending();
    return syncService ? syncService.stop() : null;
  });
  /**
   * The renderer's answer to "somebody is sending you a board".
   *
   * One channel for every question, rather than one per question - see the
   * note on `asking`. Returns false when nothing was waiting, which is a
   * normal outcome rather than a fault, so it is reported rather than thrown.
   */
  answer('sync:answer', (_e, msg) => {
    const { ticket, outcome } = msg || {};
    return settleAsk(ticket, outcome || null);
  });
  answer('sync:setName', (_e, name) => sync().setDeviceName(name));
  answer('sync:beginPairing', (_e, opts) => sync().beginPairing(opts || {}));
  answer('sync:cancelPairing', () => { sync().cancelPairing(); return true; });
  answer('sync:pairWith', async (_e, { peer, code }) => {
    try { return { ok: true, device: await sync().pairWith(peer, code) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  answer('sync:send', async (_e, { peer, board }) => {
    /*
     * A board of imported pages is tens of megabytes on the wire, and on
     * classroom wifi that is a real wait. Reporting bytes as they go is the
     * difference between "it is working" and "it has hung" - and the two look
     * identical without it.
     */
    let last = 0;
    const onProgress = (sent, total) => {
      // Throttled: a 40 MB board is 160 chunks, and the window does not need
      // every one of them.
      const now = Date.now();
      if (sent < total && now - last < 120) return;
      last = now;
      try { send('sync:sendProgress', { sent, total }); } catch {}
    };
    try { return { ok: true, result: await sync().send(peer, board, onProgress) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  answer('sync:live', async (_e, { peer, message, timeoutMs }) => {
    try { return { ok: true, reply: await sync().live(peer, message, timeoutMs) }; }
    catch (e) { return { ok: false, error: e.message, final: e.final || null }; }
  });
  answer('sync:liveAnswer', (_e, msg) => settleLive((msg || {}).ticket, (msg || {}).reply || null));
  answer('sync:addByAddress', async (_e, address) => {
    try { return { ok: true, peer: await sync().addByAddress(address) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  // Resolves to whether the other machine was actually told. Forgetting here
  // has happened either way by the time this returns.
  answer('sync:stillPaired', async (_e, peer) => {
    try { return await sync().stillPaired(peer); } catch { return null; }
  });
  answer('sync:unpair', async (_e, deviceId) => {
    try { return { ok: true, told: await sync().unpair(deviceId) }; }
    catch (e) { return { ok: true, told: false, error: e.message }; }
  });
  answer('sync:endSession', () => sync().endSession());

  /*
   * The firewall. Reading is free and quiet; the other two raise a UAC prompt
   * and therefore only ever run because somebody pressed a button. Loaded on
   * demand so a machine that never shares a board never loads it at all.
   */
  const firewall = () => require('./sync/firewall.js');
  answer('sync:firewall:check', async () => {
    try { return await firewall().inspect(); }
    catch (e) { return { supported: false, state: 'unknown', detail: e.message }; }
  });
  answer('sync:firewall:repair', async () => {
    try { return await firewall().repair(); }
    catch (e) { return { ok: false, reason: 'failed', detail: e.message }; }
  });
  answer('sync:firewall:remove', async () => {
    try { return await firewall().remove(); }
    catch (e) { return { ok: false, reason: 'failed', detail: e.message }; }
  });
  /*
   * The commands for THIS machine: PowerShell on Windows, socketfilterfw on
   * macOS, ufw or firewall-cmd on Linux depending on which one is actually in
   * charge there. Handing somebody the wrong platform's commands would be
   * worse than handing them none, so which firewall is running is looked up
   * first rather than assumed.
   */
  answer('sync:firewall:commands', async () => {
    try {
      const fw = firewall();
      if (!fw.supported()) return [];
      const info = await fw.inspect();
      return fw.manualCommands(process.execPath, process.platform, info && info.tool);
    } catch { return []; }
  });

  /*
   * Picture from phone (sync/phone.js). A small web server that only exists
   * while its card is open on the board: the card's ✕ stops it, and so does
   * quitting. Loaded on demand, so a machine that never uses it never binds.
   */
  answer('phone:start', async (_e, opts) => {
    try { return { ok: true, ...(await phoneReceiver().start(opts || {})) }; }
    catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
  answer('phone:stop', async () => { if (phoneService) await phoneService.stop(); return true; });

  /*
   * Record a lesson: the microphone. macOS asks the person once and remembers -
   * but only for an app that says what it wants the microphone for (the
   * NSMicrophoneUsageDescription line in its Info.plist). An app without that
   * line that touches the microphone is closed by macOS on the spot, so this
   * checks first and says no rather than let that happen. Windows and Linux
   * ask in their own settings; the window finds out when it tries.
   */
  answer('lesson:mic', async () => {
    if (process.platform !== 'darwin') return true;
    try {
      if (app.isPackaged) {
        const plist = fs.readFileSync(path.join(process.resourcesPath, '..', 'Info.plist'), 'utf8');
        if (!plist.includes('NSMicrophoneUsageDescription')) return false;
      }
      const { systemPreferences } = require('electron');
      const now = systemPreferences.getMediaAccessStatus('microphone');
      if (now === 'granted') return true;
      if (now === 'denied' || now === 'restricted') return false;
      return await systemPreferences.askForMediaAccess('microphone');
    } catch { return false; }
  });

  answer('boards:last', () => getLastBoard());
  // idempotent, and safe to call any time: it only ever copies files that are missing
  answer('boards:migrate', () => migrateLegacyData());
  answer('boards:setLast', (_e, id) => setLastBoard(id));

  /**
   * The board to open on launch: the one that was last open, or failing that
   * the most recently touched one. Falling back to a blank canvas while the
   * user's work sits on disk is the one thing this must never do.
   */
  /*
   * { asText: true } hands the board over as the text of its file rather than as an object. Handing a
   * big board over as an object means copying every point of every stroke one by one between the two
   * halves of the app - most of a second on a slower laptop for a board full of handwriting; the same
   * board as text is copied in one go and read on the page side. The board is still checked here first.
   */
  answer('boards:resume', async (_e, opts) => {
    const asText = !!(opts && opts.asText);
    await ensureDataDir();
    const read = async (id) => {
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(dataDir(), id + '.json'), 'utf8'));
        return StorageLocation.isBoardFile(raw) ? raw : null;
      } catch { return null; }
    };
    const wanted = await getLastBoard();
    if (wanted) {
      let doc = null, text = null;
      const asked = startupSteps.length && !startupSteps.some(([w]) => w === 'page asked for the last board');
      if (asked) startupMark('page asked for the last board');
      text = await takeEarlyRead(dataDir(), wanted);
      if (text === null && /^[^\\/:*?"<>|\u0000-\u001f.][^\\/:*?"<>|\u0000-\u001f]*$/.test(wanted)) {
        try { text = await fsp.readFile(path.join(dataDir(), wanted + '.json'), 'utf8'); } catch { text = null; }
      }
      if (text !== null) { try { const raw = JSON.parse(text); if (StorageLocation.isBoardFile(raw)) doc = raw; } catch { doc = null; } }
      if (asked) startupMark('last board ready to hand over');
      if (doc) { keepOpenedBoard(dataDir(), wanted); return asText ? { json: text, reason: 'pointer' } : { board: doc, reason: 'pointer' }; }
    }
    // pointer missing or stale - fall back to the newest board that has anything in it
    const files = (await fsp.readdir(dataDir())).filter((f) => f.endsWith('.json'));
    const stats = [];
    for (const f of files) {
      try {
        const st = await fsp.stat(path.join(dataDir(), f));
        stats.push({ id: path.basename(f, '.json'), mtime: st.mtimeMs });
      } catch {}
    }
    stats.sort((a, b) => b.mtime - a.mtime);
    for (const c of stats) {
      const doc = await read(c.id);
      if (doc && (doc.objects || []).length) return { board: doc, reason: 'newest' };
    }
    for (const c of stats) {                     // nothing with content: take the newest empty one
      const doc = await read(c.id);
      if (doc) return { board: doc, reason: 'empty' };
    }
    return { board: null, reason: 'none' };
  });
  answer('boards:delete', (_e, id) => withStorageWrite(async () => {
    let ok = false;
    const file = path.join(dataDir(), String(id) + '.json');
    /*
     * Only ever a board. The folder may be one the person also uses for other
     * things, and a file that is not a board - or an id that would reach
     * outside the folder - is never removed, whatever the page asked for.
     */
    let isBoard = false;
    try { isBoard = safeBoardId(id) && StorageLocation.isBoardFile(JSON.parse(await fsp.readFile(file, 'utf8'))); } catch {}
    if (isBoard) { try { await fsp.unlink(file); ok = true; } catch { ok = false; } }
    // a board deleted for good leaves no safety copy behind on this computer
    if (ok) await fsp.rm(path.join(safetyDir(), String(id) + '.json'), { force: true }).catch(() => {});
    // The "last open" pointer must not go on naming a board that no longer
    // exists, or the next launch spends its first moments trying to open a
    // deleted file before falling back.
    try { if (await getLastBoard() === id) await setLastBoard(null); } catch {}
    return ok;
  }));

  /* --- document import: anything -> PDF bytes --- */
  answer('export:pdf', async (_e, { html, widthIn, heightIn }) => {
    try {
      const pdf = await printHtmlToPdf(html, { widthIn, heightIn });
      return { ok: true, data: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) };
    } catch (e) {
      console.warn('[export] PDF failed:', e.message);
      return { ok: false, error: e.message };
    }
  });

  // "Convert to text": the ink is read by Windows' own handwriting recognizer (see readHandwriting)
  answer('ink:recognize', async (_e, request) => {
    try { return await readHandwriting(request || {}); }
    catch (e) { return { ok: false, code: 'failed', error: e.message }; }
  });

  answer('import:toPdf', async (_e, filePath, opts = {}) => {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.pdf') {
      const b = await fsp.readFile(filePath);
      return { ok: true, engine: 'native', data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), name: path.basename(filePath) };
    }
    const office = ['.doc', '.docx', '.rtf', '.odt', '.ppt', '.pptx', '.odp', '.xls', '.xlsx', '.ods', '.txt'];
    if (!office.includes(ext)) return { ok: false, error: 'Unsupported file type: ' + ext };

    /*
     * A deck whose blank video stills or empty GIF frames were fixed up by the
     * page arrives as bytes: it is written next to nothing of the person's,
     * under the same name (converters title the pages after it), converted,
     * and thrown away. The original file is never touched.
     */
    let source = filePath, scratch = null;
    if (opts.bytes && opts.bytes.byteLength) {
      scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'gazboard-src-'));
      source = path.join(scratch, path.basename(filePath));
      await fsp.writeFile(source, Buffer.from(opts.bytes.buffer || opts.bytes, opts.bytes.byteOffset || 0, opts.bytes.byteLength));
    }
    const pack = (buf, engine, extra = {}) => ({ ok: true, engine, data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), name: path.basename(filePath), ...extra });
    try {
      // Microsoft Office first, when it was asked for (Settings, Windows only)
      let officeNote = null;
      if (opts.office && process.platform === 'win32') {
        try {
          const pdf = await convertWithMsOffice(source, { fitWide: opts.fitWide !== false });
          return pack(pdf, 'msoffice');
        } catch (e) {
          console.warn('[import] Microsoft Office conversion failed:', e.code, e.message);
          officeNote = e.code === 'absent' ? 'absent' : 'failed';
        }
      }

      const viaOffice = await convertWithSoffice(source);
      if (viaOffice) return pack(viaOffice, 'libreoffice', { officeNote });

      const kind = ['.docx', '.doc', '.odt', '.rtf', '.txt'].includes(ext) ? 'word'
        : ['.pptx', '.ppt', '.odp'].includes(ext) ? 'slides' : null;
      if (!kind) return { ok: false, error: 'Install LibreOffice to import ' + ext + ' files.', officeNote };
      if (ext === '.doc' || ext === '.ppt' || ext === '.odt' || ext === '.odp')
        return { ok: false, error: 'Legacy/ODF formats need LibreOffice installed. Save as .docx / .pptx and try again.', officeNote };
      try {
        const pdf = await convertWithHiddenWindow(source, kind, { finalLook: opts.finalLook !== false });
        return pack(pdf, 'builtin', { officeNote });
      } catch (e) {
        return { ok: false, error: e.message, officeNote };
      }
    } finally {
      if (scratch) fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/* ------------------------------------------------------------------ */
// One window owns the app; a second launch (or a double-clicked .gazboard
// file) hands its argument to the running instance instead.
// the token lets the copy already running answer this one (instance.js): no answer means it is stuck
const handoverToken = Instance.newToken();
const singleInstance = process.argv.includes('--smoke') ? true : app.requestSingleInstanceLock({ token: handoverToken });

async function prepareConfiguredStorage() {
  if (!storedStorageLocation) return;
  for (;;) {
    const check = await StorageLocation.validateBoardsDirAsync(activeDataDir, {
      currentDir: null, protectedDir: defaultDataDir(), appPath: app.getAppPath(), create: false, count: false
    });
    if (check.ok) return;
    const choice = process.argv.includes('--smoke') && process.env.GAZBOARD_TEST_STORAGE_FALLBACK === 'default'
      ? { response: 1 } : await dialog.showMessageBox({
      type: 'warning', title: 'GazBoard storage folder unavailable',
      message: 'GazBoard could not use your saved boards folder.',
      detail: `${activeDataDir}\n\n${check.reason}\n\nYour saved folder setting has not been changed.`,
      buttons: ['Retry', 'Use the default folder for this session', 'Choose a different folder'],
      defaultId: 0, cancelId: 0, noLink: true
    });
    if (choice.response === 0) continue;
    if (choice.response === 1) { activeDataDir = null; storageFallback = true; return; }
    const picked = await dialog.showOpenDialog({
      title: 'Choose another boards folder', properties: ['openDirectory', 'createDirectory'],
      defaultPath: pickerStart(activeDataDir)
    });
    if (picked.canceled || !picked.filePaths[0]) continue;
    const valid = StorageLocation.validateBoardsDir(StorageLocation.boardsFolderFor(picked.filePaths[0]), {
      currentDir: activeDataDir, protectedDir: defaultDataDir(), appPath: app.getAppPath()
    });
    if (!valid.ok) {
      await dialog.showMessageBox({ type: 'error', title: 'Cannot use this folder', message: valid.reason, buttons: ['OK'] });
      continue;
    }
    const mode = valid.existingBoards ? 'use-as-is' : 'empty';
    const applied = await applyStorageLocation(valid.path, mode);
    if (applied.ok) return;
    await dialog.showMessageBox({ type: 'error', title: 'Could not change boards folder', message: applied.error, buttons: ['OK'] });
  }
}

/*
 * Starting up, made visible.
 *
 * On a slow laptop (a spinning disk, antivirus checking every file, a boards folder in Google Drive)
 * GazBoard can take a while before its window appears, and a long wait with nothing on screen looks
 * like the click did not work. So a small window with the logo comes up first, says what it is
 * opening, and goes the moment the board is on screen.
 *
 * Every launch also writes how long each step took to startup-time.txt in the app's own folder
 * (%APPDATA%\GazBoard on Windows), so "it starts slowly" can be answered with numbers, not guesses.
 * It counts from the moment the system made the program, so the time it took to load it (a cold disk,
 * antivirus reading it) shows too; and it keeps the last few launches, as the first one after turning
 * the computer on is the slow one.
 */
const bootAt = (() => {
  const own = codeAt - Math.round(process.uptime() * 1000);
  try { const made = process.getCreationTime(); if (made > 0 && made <= codeAt && codeAt - made < 600000) return Math.round(made); } catch { /* not on this system */ }
  return own;
})();
const STARTUPS_KEPT = 6;
const startupSteps = [["GazBoard's own code begins", codeAt - bootAt]];
const startupMark = (what) => { startupSteps.push([what, Date.now() - bootAt]); };
let splash = null;
/*
 * Resolves once the starting-up window can be seen (or cannot be, or is taking too long). The board's
 * own window waits for it: loading both at once on a slow disk made the small one as late as the big one.
 */
let splashSeen = Promise.resolve();
function showSplash() {
  if (process.argv.includes('--smoke') || process.env.GAZBOARD_TEST || process.env.GAZBOARD_NO_SPLASH) return;
  try {
    splash = new BrowserWindow({
      width: 420, height: 300, frame: false, resizable: false, movable: true, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, show: false, center: true, alwaysOnTop: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f1f1f' : '#ffffff',
      icon: path.join(SRC, 'assets', 'icon.png'),
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
    splash.loadURL('app://board/splash.html?v=' + encodeURIComponent(app.getVersion()));
    let splashDrawn = () => {};
    splashSeen = new Promise((resolve) => {
      splashDrawn = resolve;
      splash.once('closed', resolve);
      splash.webContents.once('did-fail-load', resolve);
      setTimeout(resolve, 12000);
    });
    /*
     * Seen the moment its picture is really there. A window opened by a busy computer is a blank card
     * until its first picture reaches it, so it is opened see-through and turned solid once the page has
     * drawn into it. (Linux has no see-through windows to count on: there the page is waited for first.)
     * Never longer than a second and a half - a blank card beats none at all.
     */
    const w = splash, clear = process.platform !== 'linux';
    const drawn = () => Promise.race([
      (clear ? w.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))') : Promise.resolve())
        .then(() => w.webContents.capturePage()).catch(() => {}),
      new Promise((r) => setTimeout(r, 1500))
    ]);
    w.once('ready-to-show', async () => {
      if (clear) { w.setOpacity(0); w.showInactive(); }
      await drawn();
      if (w.isDestroyed() || splash !== w) return;
      if (clear) w.setOpacity(1);
      w.show();
      splashDrawn();
      startupMark('starting-up window shown');
    });
    splash.on('closed', () => { splash = null; });
  } catch { splash = null; }
}
function splashStatus(text) {
  if (!splash || splash.isDestroyed()) return;
  splash.webContents.executeJavaScript(`window.setStatus && window.setStatus(${JSON.stringify(String(text || ''))})`).catch(() => {});
}
function closeSplash() {
  if (splash && !splash.isDestroyed()) { try { splash.close(); } catch { /* already going */ } }
  splash = null;
}
function writeStartupTimes(extra = {}) {
  const lines = [`GazBoard ${app.getVersion()} on ${process.platform} ${process.arch}, ${new Date().toISOString()}`,
    `boards folder: ${activeDataDir || 'the usual place'}`];
  for (const [what, ms] of startupSteps) lines.push(`${String(ms).padStart(6)} ms  ${what}`);
  for (const [k, v] of Object.entries(extra)) lines.push(`${k}: ${v}`);
  const file = path.join(app.getPath('userData'), 'startup-time.txt');
  fsp.readFile(file, 'utf8').catch(() => '').then((before) => {
    const kept = before.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean).slice(0, STARTUPS_KEPT - 1);
    return fsp.writeFile(file, [lines.join('\n'), ...kept].join('\n\n') + '\n');
  }).catch(() => {});
}

/*
 * Another GazBoard holds the lock. Normally it answers at once and brings its own window forward, and
 * this one simply closes. If it does not answer, it is stuck (frozen, half-way through closing, left
 * behind by a laptop that slept on it): say so, and offer to close it and open GazBoard properly,
 * instead of closing silently and leaving the person with nothing on screen.
 */
async function whenAnotherIsRunning() {
  const dir = app.getPath('userData');
  if (await Instance.waitForAck(dir, handoverToken, 4000)) { app.quit(); return; }
  const id = Instance.readIdentity(dir);
  if (process.argv.includes('--after-stuck') || !id || !Instance.isAlive(id.pid)) {
    // the lock is held by something that is not a GazBoard we can see: nothing safe to close
    await dialog.showMessageBox({ type: 'warning', title: 'GazBoard', message: 'GazBoard is already running but is not answering.',
      detail: 'Restart the computer, or close GazBoard in Task Manager, then open it again.', buttons: ['OK'] });
    app.quit(); return;
  }
  const r = await dialog.showMessageBox({
    type: 'warning', title: 'GazBoard', message: 'An earlier GazBoard is stuck and not responding.',
    detail: 'It may have been left running when the computer went to sleep. Close it and open GazBoard again? Anything it had not saved yet may be lost.',
    buttons: ['Close it and open GazBoard', 'Cancel'], defaultId: 0, cancelId: 1
  });
  if (r.response !== 0) { app.quit(); return; }
  await Instance.endStuck(id.pid);
  app.relaunch({ args: process.argv.slice(1).concat('--after-stuck') });
  app.exit(0);
}

let quitting = false, relaunchAsked = false;
let starting = false;          // between Electron being ready and the main window being made
/** A second start was handed to this copy: answer it, then show a window - or a fresh GazBoard if this one is closing. */
function onSecondInstance(argv, additionalData) {
  Instance.acknowledge(app.getPath('userData'), additionalData && additionalData.token);
  if (splash && !splash.isDestroyed()) {
    splash.focus();                            // still starting: the board's window comes by itself
  } else if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else if (quitting) {
    // closing already: start again once this copy has gone, rather than leave the double-click unanswered
    if (!relaunchAsked) { relaunchAsked = true; app.relaunch(); }
    return;
  } else if (app.isReady() && !starting) {     // still starting: its window is on the way already
    createWindow();
  }
  openBoardPath(boardFileFromArgv(argv));
}

if (!singleInstance) {
  app.whenReady().then(() => whenAnotherIsRunning()).catch(() => app.quit());
} else {
  app.on('second-instance', (_e, argv, _cwd, additionalData) => onSecondInstance(argv, additionalData));

  app.on('open-file', (e, filePath) => { e.preventDefault(); openBoardPath(filePath); });   // macOS

  app.whenReady().then(async () => {
    starting = true;
    Instance.writeIdentity(app.getPath('userData'));
    scheduleSafetyCatchUp();
    startupMark('Electron ready');
    registerProtocol();
    showSplash();
    ipc();
    if (storedStorageLocation && activeDataDir) splashStatus(activeDataDir);
    await openBoardPath(boardFileFromArgv(process.argv));
    const checked = prepareConfiguredStorage();
    await splashSeen;
    createWindow();
    starting = false;
    readPageEarly();                            // the window has only just been made: it has asked for nothing yet
    startupMark('window created');
    await checked;
    if (!storedStorageLocation) await migrateLegacyData();
    startupMark('boards folder checked');
    if (!openedFromFile) readLastBoardEarly();  // a double-clicked file opens instead: nothing to read ahead
    storageNowReady();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
/**
 * Give the renderer a moment to write out anything the autosave debounce is
 * still holding, before the process goes away. Bounded, because a quit that
 * hangs is worse than losing the last half-second.
 */
let flushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  if (flushed || !mainWindow || mainWindow.isDestroyed()) return;
  e.preventDefault();
  const finish = () => { if (flushed) return; flushed = true; app.quit(); };
  const timer = setTimeout(finish, 2000);
  ipcMain.once('app:flushed', () => { clearTimeout(timer); finish(); });
  try { mainWindow.webContents.send('app:flush'); } catch { clearTimeout(timer); finish(); }
});

// A listening socket must not outlive the window that opened it, and pairings
// made "just for now" are forgotten here rather than lingering until a crash.
app.on('will-quit', () => {
  quitting = true;
  /*
   * Closing always finishes. If something keeps the app from ending - a file a cloud drive will not
   * hand over, a stuck helper - it is ended anyway a few seconds later, so no invisible GazBoard is
   * left behind to swallow the next double-click.
   */
  if (!process.argv.includes('--smoke')) setTimeout(() => app.exit(0), 6000);
  // an update the person chose to install "when I close GazBoard" goes in now
  if (updaterInstance) { try { updaterInstance.onQuit(); } catch { /* the old version stays */ } }
  declineAllPending();
  if (syncService) { try { syncService.stop(); } catch {} }
  if (phoneService) { try { phoneService.stop(); } catch {} }
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
