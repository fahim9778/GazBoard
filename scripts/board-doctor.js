#!/usr/bin/env node
'use strict';
/*
 * Board doctor: checks every board in a GazBoard boards folder and, when asked,
 * saves what can still be read from the damaged ones.
 *
 *   node scripts/board-doctor.js "G:\My Drive\GazBoard"
 *   node scripts/board-doctor.js "G:\My Drive\GazBoard" --rescue "%USERPROFILE%\Desktop\GazBoard rescued"
 *
 * It never changes, moves or deletes anything in the boards folder: it only
 * reads. Everything it writes (the report, the board-to-files list, rescued
 * boards) goes into the --rescue folder, or the current folder when there is
 * none.
 *
 * How a board is kept on disk:
 *   - one file per board, <board id>.json, in the boards folder;
 *   - pictures, PDF pages and other media in assets/, each file named after
 *     the SHA-256 of its own contents (so a damaged picture can be told by
 *     hashing it), and a board points at them as "asset:<that name>";
 *   - the names and thumbnails My boards shows come from a cache on this
 *     computer (board-index.json in GazBoard's app-data folder), which is why a
 *     board can still be listed after its file was damaged.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
const ri = args.indexOf('--rescue');
const rescueDir = ri >= 0 ? args[ri + 1] : null;
if (!dir || !fs.existsSync(dir)) {
  console.log('Usage: node scripts/board-doctor.js "<boards folder>" [--rescue "<folder for the report and rescued boards>"]');
  process.exit(1);
}
const outDir = path.resolve(rescueDir || '.');
fs.mkdirSync(outDir, { recursive: true });
if (path.resolve(outDir).toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep) || path.resolve(outDir).toLowerCase() === path.resolve(dir).toLowerCase()) {
  console.log('Please choose a --rescue folder OUTSIDE the boards folder (for example on the Desktop).');
  process.exit(1);
}

/* ---- the names My boards remembers, for boards whose own file can no longer say ---- */
const knownNames = {};
const appData = [];
for (const base of [process.env.APPDATA, process.env.HOME && path.join(process.env.HOME, '.config'), process.env.HOME && path.join(process.env.HOME, 'Library', 'Application Support')]) {
  if (!base) continue;
  try {
    if (fs.existsSync(path.join(base, 'GazBoard'))) appData.push(path.join(base, 'GazBoard'));
    const idx = JSON.parse(fs.readFileSync(path.join(base, 'GazBoard', 'board-index.json'), 'utf8'));
    for (const files of Object.values(idx.dirs || {})) for (const [f, v] of Object.entries(files || {})) if (v && v.meta && v.meta.name) knownNames[f] = v.meta.name;
  } catch { /* no cache here */ }
}

/* ---- assets: is each one whole? Its name is the SHA-256 of what it should contain ---- */
const assetsDir = path.join(dir, 'assets');
const assetState = new Map();   // name -> 'ok' | 'damaged' | 'empty' | 'unreadable'
function checkAsset(name) {
  if (assetState.has(name)) return assetState.get(name);
  let st;
  try {
    const buf = fs.readFileSync(path.join(assetsDir, name));
    if (!buf.length) st = 'empty';
    else st = crypto.createHash('sha256').update(buf).digest('hex') === name.split('.')[0].toLowerCase() ? 'ok' : 'damaged';
  } catch (e) { st = e.code === 'ENOENT' ? 'missing' : 'unreadable (' + e.code + ')'; }
  assetState.set(name, st);
  return st;
}
const assetRefs = (text) => [...new Set(text.match(/[0-9a-f]{64}\.[a-z0-9]{2,5}/gi) || [])];

/*
 * Cut a damaged board back to the last point where everything before it was
 * whole, then close whatever was still open. A comma (outside a string) is such
 * a point: the value before it was finished. So is a closing } or ].
 * Stops at the first NUL byte - a file whose tail never arrived is often
 * padded with zeros.
 */
function salvage(text, errAt) {
  // only what came before the first damage counts: past it, nothing can be trusted
  if (Number.isFinite(errAt)) text = text.slice(0, errAt);
  const nul = text.indexOf('\u0000');
  if (nul >= 0) text = text.slice(0, nul);
  const stack = [];
  let inStr = false, esc = false, strStart = 0;
  const cuts = [];   // every point where all before it was whole, with what was open there
  let expectKey = false, lastKey = null, inObjects = false, objectsDone = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') { inStr = false; if (stack.length === 1 && expectKey) lastKey = text.slice(strStart + 1, i); }
      continue;
    }
    if (ch === '"') { inStr = true; strStart = i; }
    else if (ch === ':' && stack.length === 1) expectKey = false;
    else if (ch === '{' || ch === '[') { if (stack.length === 1 && lastKey === 'objects' && ch === '[') inObjects = true; stack.push(ch); if (stack.length === 1) expectKey = true; }
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 1 && inObjects) { inObjects = false; objectsDone = true; }
      if (stack.length) cuts.push({ at: i + 1, stack: stack.slice(), objectsDone }); else return null; /* whole after all */
    } else if (ch === ',' && stack.length) { cuts.push({ at: i, stack: stack.slice(), objectsDone }); if (stack.length === 1) expectKey = true; }
  }
  // the latest cut that reads back as a board wins; when the damage left no position to go by,
  // the cuts just past it may still be garbled, so earlier ones are tried until one reads
  for (let k = cuts.length - 1, tries = 0; k >= 0 && tries < 3000; k--, tries++) {
    const c = cuts[k];
    // only between whole objects: a stroke cut off half-way is left out rather than kept half-drawn
    if (c.stack.length > 2) continue;
    const closers = c.stack.slice().reverse().map((x) => (x === '{' ? '}' : ']')).join('');
    try { const board = JSON.parse(text.slice(0, c.at) + closers); if (isBoard(board)) return { board, objectsDone: c.objectsDone }; } catch { /* try an earlier cut */ }
  }
  return null;
}
const countObjects = (o) => (Array.isArray(o) ? o.length : o && typeof o === 'object' ? Object.keys(o).length : 0);
const isBoard = (raw) => raw && typeof raw === 'object' && !Array.isArray(raw) && raw.objects && typeof raw.objects === 'object';
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 80).trim() || 'board';

/* ---- every board file ---- */
const lines = [], map = [['board name', 'board file', 'state', 'objects', 'asset file', 'asset state']];
const tally = { ok: 0, damaged: 0, rescued: 0, other: 0 };
const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
for (const f of files) {
  const full = path.join(dir, f);
  let buf;
  try { buf = fs.readFileSync(full); } catch (e) { lines.push(`UNREADABLE  ${f}  (${e.code}: ${e.message}) — Google Drive may not have it on this computer yet`); tally.damaged++; continue; }
  let zeros = 0; for (const b of buf) if (b === 0) zeros++;
  const text = buf.toString('utf8');
  let raw = null, err = null;
  try { raw = JSON.parse(text); } catch (e) { err = e.message; }
  if (raw && !isBoard(raw)) { tally.other++; continue; }    // some other program's .json
  const nameInText = /"name"\s*:\s*"((?:[^"\\]|\\.){1,200})"/.exec(text.slice(0, 4000));
  let name = (raw && raw.name) || knownNames[f];
  if (!name && nameInText) { try { name = JSON.parse('"' + nameInText[1] + '"'); } catch { /* left unknown */ } }
  name = name || '(name unknown)';
  const refs = assetRefs(text);
  const bad = refs.filter((a) => checkAsset(a) !== 'ok');
  for (const a of refs) map.push([name, f, raw ? 'ok' : 'damaged', raw ? countObjects(raw.objects) : '', 'assets/' + a, checkAsset(a)]);
  if (!refs.length) map.push([name, f, raw ? 'ok' : 'damaged', raw ? countObjects(raw.objects) : '', '', '']);
  if (raw) {
    tally.ok++;
    lines.push(`OK          ${f}  "${name}"  ${countObjects(raw.objects)} objects, ${refs.length} assets${bad.length ? `, ${bad.length} PICTURE(S) DAMAGED/MISSING` : ''}`);
    continue;
  }
  tally.damaged++;
  const what = !buf.length ? 'the file is EMPTY (0 bytes)'
    : zeros === buf.length ? `the whole file is zero bytes (${buf.length} bytes of nothing) — its contents never came back`
    : zeros ? `${zeros} of ${buf.length} bytes are zeros, starting at byte ${buf.indexOf(0)} — the end of the file is missing`
    : `it stops or breaks part-way (${err})`;
  lines.push(`DAMAGED     ${f}  "${name}"  ${(buf.length / 1048576).toFixed(2)} MB — ${what}`);
  for (const ad of appData) {
    const sc = path.join(ad, 'safety-copies', f);
    if (fs.existsSync(sc)) lines.push(`            → GazBoard kept a safety copy: ${sc} (${new Date(fs.statSync(sc).mtimeMs).toLocaleString()}) — clicking the board in My boards offers it`);
  }
  if (rescueDir) {
    const m = /at position (\d+)/.exec(err || '');
    const res = salvage(text, m ? +m[1] : NaN);
    const got = res && res.board;
    if (got && isBoard(got)) {
      got.id = (got.id || path.basename(f, '.json')) + 'rescued';
      got.name = (got.name || (name !== '(name unknown)' ? name : 'Board')) + ' (rescued)';
      const out = path.join(outDir, safeName(got.name) + ' ' + path.basename(f, '.json') + '.gazboard');
      fs.writeFileSync(out, JSON.stringify(got));
      tally.rescued++;
      lines.push(`            → rescued ${countObjects(got.objects)} objects into "${path.basename(out)}"`
        + (res.objectsDone ? ' — ALL of its objects were whole; only the small My boards picture after them was lost'
          : ' — the damage is among its objects, so the ones after it are missing: try Google Drive\'s Manage versions for this file'));
      if (res.objectsDone) tally.complete = (tally.complete || 0) + 1;
    } else lines.push('            → nothing whole could be read from it');
  }
}
let assetFiles = [];
try { assetFiles = fs.readdirSync(assetsDir); } catch { /* no assets folder */ }
const brokenAssets = assetFiles.filter((a) => checkAsset(a) !== 'ok');
const head = [
  `Board doctor — ${new Date().toLocaleString()}`,
  `Boards folder: ${path.resolve(dir)}`,
  `${files.length} .json files: ${tally.ok} boards OK, ${tally.damaged} damaged${rescueDir ? `, ${tally.rescued} rescued (${tally.complete || 0} of them complete)` : ''}, ${tally.other} not GazBoard's`,
  `${assetFiles.length} asset files (pictures, PDFs, media): ${assetFiles.length - brokenAssets.length} OK, ${brokenAssets.length} damaged or empty`,
  ''];
const report = head.concat(lines, brokenAssets.length ? ['', 'Damaged asset files:'].concat(brokenAssets.map((a) => `  assets/${a}  ${checkAsset(a)}`)) : []).join('\n');
fs.writeFileSync(path.join(outDir, 'board-check.txt'), report + '\n');
const csv = (v) => '"' + String(v).replace(/"/g, '""') + '"';
fs.writeFileSync(path.join(outDir, 'board-files.csv'), '\ufeff' + map.map((r) => r.map(csv).join(',')).join('\r\n') + '\r\n');
console.log(report);
console.log(`\nReport: ${path.join(outDir, 'board-check.txt')}\nWhich files belong to which board: ${path.join(outDir, 'board-files.csv')}`);
