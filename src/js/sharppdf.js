// Sharp PDF pages.
//
// An imported PDF, Word or PowerPoint page lands on the board as a picture,
// taken once at import. Zoom in past what that picture holds and you are
// looking at its pixels. Microsoft Whiteboard keeps the document instead, and
// draws again whatever part of it is on screen. This does the same:
//
//  - At import the PDF itself is filed in the picture store, once, and each
//    page remembers where it came from: { id, page }. A page that is only a
//    picture already (a scan) is not given one - drawing it again would only
//    enlarge the same picture.
//  - On screen, when the board is zoomed past the picture's own resolution,
//    the part of the page in view is drawn from the PDF at screen sharpness
//    and laid over the picture. Only once the zooming stops, one page at a
//    time, and within a fixed amount of memory.
//
// The picture is never replaced and never stops being saved. Anything that
// goes wrong here - no PDF, a PDF that will not open, no memory, the switch in
// Settings turned off - leaves the board exactly as it was before this
// existed. Exports, printing and thumbnails do not use it at all.

import { setSharpPainter } from './core/render.js';

const ASSET = /^[0-9a-f]{64}\.[a-z0-9]{1,8}$/;

/** A page's note of the PDF it came from, if it is one this can use. */
export function validRef(r) {
  return !!r && typeof r === 'object' && typeof r.id === 'string' && ASSET.test(r.id)
    && Number.isInteger(r.page) && r.page >= 1 && r.page <= 100000;
}

const KEEP_LIMIT = 30 * 1024 * 1024;     // bytes: a bigger PDF is not kept (its pages stay pictures) - phones pass it whole
const SEND_LIMIT = 64 * 1024 * 1024;     // characters of PDF carried inside one exported board
const TILE_BUDGET = 24e6;                // pixels of sharp drawings kept at once (about 96 MB)
const TILE_MAX = 16e6;                   // pixels in one drawing; past this it is drawn a little less sharp
const MAX_DOCS = 2;                      // PDFs held open at once
const SETTLE_MS = 160;                   // how long the view has to keep still before drawing starts
const FADE_MS = 200;                     // a new sharp drawing eases in over this, like a page coming into focus

const held = new Map();      // id -> data: URL of a PDF that came inside a board and is not filed here yet
const docs = new Map();      // id -> { promise, used }
const broken = new Set();    // PDFs that would not open: their pages stay pictures for the rest of the session
const badPages = new Set();  // id|page that could not be drawn
const tiles = new Map();     // key -> { canvas, lx, ly, lw, lh, scale, w, h, px, used }
const wanted = new Map();    // key -> request
const waiting = new Map();   // key -> Set of repaint callbacks
let timer = 0;
let running = null;          // { key, task, req, paused }
/*
 * Pointers down on the page right now: a pen writing, a finger panning. While
 * any is, nothing is drawn here at all - the pen gets the whole machine, as it
 * always has. A drawing already under way is stopped and picked up again once
 * every pointer is lifted and the board has settled.
 */
const pens = new Set();
let afterPens = [];          // repaints held back while a pointer was down
let generation = 0;          // bumped when the board changes: work for the old board is dropped

export const sharpStats = { renders: 0, drawn: 0, failed: 0, cancelled: 0, evicted: 0, paused: 0, fadeFrames: 0, fadeRepaintsWhileDown: 0 };

let isOn = () => true;
let getAsset = (id) => window.board?.assets?.get?.(id);
let repaint = () => {};
let loadPdfDocument = null;

async function pdfjs() {
  if (!loadPdfDocument) loadPdfDocument = (await import('./importers/pdf.js')).loadPdfDocument;
  return loadPdfDocument;
}

/**
 * Start drawing imported pages sharply on the board's own surface.
 * @param {{isOn?:()=>boolean, getAsset?:(id:string)=>Promise<string|null>, repaint?:()=>void}} opts
 */
export function initSharpPdf(opts = {}) {
  if (opts.isOn) isOn = opts.isOn;
  if (opts.getAsset) getAsset = opts.getAsset;
  if (opts.repaint) repaint = opts.repaint;
  setSharpPainter(paint);
  if (!listening && typeof window !== 'undefined') {
    listening = true;
    const down = (e) => { pens.add(e.pointerId); pause(); };
    const up = (e) => { pens.delete(e.pointerId); if (!pens.size) resume(); };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    // a pointer that leaves the window lifted is not still down
    window.addEventListener('blur', () => { if (pens.size) { pens.clear(); resume(); } });
  }
}
let listening = false;

/* The fade: the board is repainted each frame until the new drawing is fully in. */
let fadeFrame = 0;
const fadeCbs = new Set();
function fadeOn(onload) {
  if (onload) fadeCbs.add(onload);
  if (fadeFrame) return;
  fadeFrame = requestAnimationFrame(() => {
    fadeFrame = 0;
    const cbs = [...fadeCbs, () => repaint()];
    fadeCbs.clear();
    // a pen went down: no repainting under it - the rest of the fade is skipped, shown once it lifts
    if (pens.size) { sharpStats.fadeRepaintsWhileDown++; afterPens.push(...cbs); return; }
    sharpStats.fadeFrames++;
    for (const cb of cbs) { try { cb(); } catch { /* next frame */ } }
  });
}
function finishFade(t) {
  t.fading = false;
  if (t.prev) { t.prev.canvas.width = t.prev.canvas.height = 0; t.prev = null; }
}
/** Every fade straight to the end, for when the pen needs the machine. */
function finishFades() {
  let any = false;
  for (const t of tiles.values()) if (t.fading) { finishFade(t); any = true; }
  if (fadeFrame) { cancelAnimationFrame(fadeFrame); fadeFrame = 0; }
  if (any || fadeCbs.size) { afterPens.push(...fadeCbs, () => repaint()); fadeCbs.clear(); }
}

function pause() {
  clearTimeout(timer);
  finishFades();
  if (running && running.task && !running.paused) {
    running.paused = true;
    sharpStats.paused++;
    try { running.task.cancel(); } catch { /* it ends at its next slice either way */ }
  }
}

function resume() {
  const queued = afterPens;
  afterPens = [];
  for (const cb of queued) { try { cb(); } catch { /* next frame shows it */ } }
  if (wanted.size) { clearTimeout(timer); timer = setTimeout(run, SETTLE_MS); }
}

/* ------------------------------------------------------------------ *
 *  Drawing
 * ------------------------------------------------------------------ */

function keyOf(o) { return o.id + '|' + o.pdf.id + '|' + o.pdf.page; }

/** The sharpness to draw a region at: the screen's, unless that would be one enormous drawing. */
function targetScale(D, lw, lh) {
  const px = lw * D * lh * D;
  return px > TILE_MAX ? D * Math.sqrt(TILE_MAX / px) : D;
}

/**
 * Called by drawImage for an imported page, on the board's own canvases only,
 * right after the picture has been drawn. ctx is in the page's own space.
 */
function paint(ctx, o, img, onload) {
  if (!isOn() || !validRef(o.pdf) || broken.has(o.pdf.id)) return;
  if (!(o.w > 0 && o.h > 0) || !img || !img.naturalWidth) return;
  const key = keyOf(o);
  if (badPages.has(o.pdf.id + '|' + o.pdf.page)) return;
  const m = ctx.getTransform();
  const D = Math.hypot(m.a, m.b);                       // device pixels to one board unit
  const photo = img.naturalWidth / o.w;                 // what the picture holds, per board unit
  let t = tiles.get(key);
  if (t && (t.w !== o.w || t.h !== o.h)) { dropTile(key); t = null; }   // resized: the drawing no longer fits
  if (!(D > photo * 1.15)) return;                     // the picture is sharp enough as it is

  // the part of the page on this canvas, in the page's own units (any rotation is in the transform)
  let inv;
  try { inv = m.inverse(); } catch { return; }
  const cw = ctx.canvas.width, ch = ctx.canvas.height;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [px, py] of [[0, 0], [cw, 0], [0, ch], [cw, ch]]) {
    const p = inv.transformPoint(new DOMPoint(px, py));
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  const vx0 = Math.max(0, x0 - o.x), vy0 = Math.max(0, y0 - o.y);
  const vx1 = Math.min(o.w, x1 - o.x), vy1 = Math.min(o.h, y1 - o.y);
  if (!(vx1 > vx0 && vy1 > vy0)) return;

  if (t && t.scale > photo * 1.05) {
    const now = performance.now();
    let a = 1;
    if (t.fading) {
      a = Math.min(1, (now - t.born) / FADE_MS);
      if (a >= 1) finishFade(t);
      else fadeOn(onload);
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(o.x, o.y, o.w, o.h); ctx.clip();
    // the drawing it replaces stays underneath while the new one eases in over it
    if (t.prev && a < 1 && t.prev.scale > photo * 1.05) ctx.drawImage(t.prev.canvas, o.x + t.prev.lx, o.y + t.prev.ly, t.prev.lw, t.prev.lh);
    if (a < 1) ctx.globalAlpha *= a;
    ctx.drawImage(t.canvas, o.x + t.lx, o.y + t.ly, t.lw, t.lh);
    ctx.restore();
    t.used = now;
    sharpStats.drawn++;
  }

  const want = targetScale(D, vx1 - vx0, vy1 - vy0);
  const covers = t && t.lx <= vx0 + 0.5 && t.ly <= vy0 + 0.5 && t.lx + t.lw >= vx1 - 0.5 && t.ly + t.lh >= vy1 - 0.5;
  if (t && covers && t.scale >= want * 0.9 && t.scale <= want * 3) return;

  // a margin round what is in view, so a little panning needs no new drawing
  const mx = (vx1 - vx0) * 0.15, my = (vy1 - vy0) * 0.15;
  const lx = Math.max(0, vx0 - mx), ly = Math.max(0, vy0 - my);
  const lw = Math.min(o.w, vx1 + mx) - lx, lh = Math.min(o.h, vy1 + my) - ly;
  ask(key, { o: { id: o.id, w: o.w, h: o.h, pdf: { id: o.pdf.id, page: o.pdf.page } }, lx, ly, lw, lh, scale: targetScale(D, lw, lh) }, onload);
}

function ask(key, req, onload) {
  wanted.set(key, req);
  if (onload) { let s = waiting.get(key); if (!s) waiting.set(key, (s = new Set())); s.add(onload); }
  // the view moved on while this page was being drawn: that drawing is for a view nobody is looking at
  if (running && running.key === key && !sameReq(running.req, req) && running.task) {
    try { running.task.cancel(); } catch { /* finishes anyway; the newer request follows */ }
  }
  clearTimeout(timer);
  if (!pens.size) timer = setTimeout(run, SETTLE_MS);   // otherwise lifting the pointer starts it
}

function sameReq(a, b) {
  return a && b && Math.abs(a.scale - b.scale) < 1e-6 && a.lx === b.lx && a.ly === b.ly && a.lw === b.lw && a.lh === b.lh;
}

async function run() {
  if (running) return;                 // the loop below picks the request up when the current drawing ends
  while (wanted.size && !pens.size) {
    const [key, req] = wanted.entries().next().value;
    wanted.delete(key);
    const gen = generation;
    const job = running = { key, req, task: null, paused: false };
    let canvas = null;
    try { canvas = await draw(req, job); } catch { canvas = null; }
    running = null;
    if (gen !== generation) continue;
    // stopped for a pen: asked again, unless a newer view has asked already
    if (job.paused && !canvas) { if (!wanted.has(key)) wanted.set(key, req); continue; }
    if (!canvas || !isOn()) continue;
    putTile(key, { canvas, lx: req.lx, ly: req.ly, lw: req.lw, lh: req.lh, scale: req.scale, w: req.o.w, h: req.o.h, px: canvas.width * canvas.height, used: performance.now() });
    const cbs = [...(waiting.get(key) || []), () => repaint()];
    waiting.delete(key);
    // the board is repainted to show it - but never under a pen that has just gone down
    if (pens.size) afterPens.push(...cbs);
    else for (const cb of cbs) { try { cb(); } catch { /* one repaint failing is not this page's problem */ } }
  }
}

async function draw(req, job) {
  const { o } = req;
  const doc = await openDoc(o.pdf.id);
  if (!doc) return null;
  let page;
  try { page = await doc.getPage(o.pdf.page); } catch { badPages.add(o.pdf.id + '|' + o.pdf.page); sharpStats.failed++; return null; }
  try {
    const base = page.getViewport({ scale: 1 });
    const kx = req.scale * o.w / base.width, ky = req.scale * o.h / base.height;
    const W = Math.max(1, Math.ceil(req.lw * req.scale)), H = Math.max(1, Math.ceil(req.lh * req.scale));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, W, H);
    job.task = page.render({
      canvasContext: g,
      viewport: page.getViewport({ scale: kx }),
      // just the part in view: moved to the corner, and stretched if the page was stretched
      transform: [1, 0, 0, ky / kx, -req.lx * req.scale, -req.ly * req.scale]
    });
    await job.task.promise;
    sharpStats.renders++;
    return c;
  } catch (e) {
    if (e && e.name === 'RenderingCancelledException') sharpStats.cancelled++;
    else { sharpStats.failed++; badPages.add(o.pdf.id + '|' + o.pdf.page); }
    return null;
  } finally {
    try { page.cleanup(); } catch { /* freed with the document */ }
  }
}

function putTile(key, t) {
  // the drawing this one replaces is kept just long enough to fade over
  const old = tiles.get(key);
  tiles.delete(key);
  if (old) { if (old.prev) { old.prev.canvas.width = old.prev.canvas.height = 0; old.prev = null; } }
  t.prev = old && old.w === t.w && old.h === t.h ? old : null;
  if (old && !t.prev) old.canvas.width = old.canvas.height = 0;
  t.born = performance.now();
  t.fading = true;
  tiles.set(key, t);
  let total = 0;
  for (const x of tiles.values()) total += x.px;
  // over budget: the drawings looked at longest ago go first (never the one just made)
  while (total > TILE_BUDGET && tiles.size > 1) {
    let oldKey = null, oldT = null;
    for (const [k, x] of tiles) if (k !== key && (!oldT || x.used < oldT.used)) { oldKey = k; oldT = x; }
    if (!oldKey) break;
    total -= oldT.px;
    dropTile(oldKey);
    sharpStats.evicted++;
  }
}

function dropTile(key) {
  const t = tiles.get(key);
  if (!t) return;
  tiles.delete(key);
  if (t.prev) { t.prev.canvas.width = t.prev.canvas.height = 0; t.prev = null; }
  t.canvas.width = t.canvas.height = 0;      // hand the memory back now, not whenever
}

function dataUrlBytes(url) {
  const comma = url.indexOf(',');
  if (comma < 0 || !/;base64$/.test(url.slice(0, comma))) return null;
  const bin = atob(url.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function openDoc(id) {
  if (broken.has(id)) return null;
  let d = docs.get(id);
  if (!d) {
    d = {
      used: 0,
      promise: (async () => {
        let url = held.get(id) || null;
        if (!url) { try { url = await getAsset(id); } catch { url = null; } }
        const bytes = typeof url === 'string' ? dataUrlBytes(url) : null;
        if (!bytes || !bytes.length) throw new Error('no PDF');
        return (await pdfjs())(bytes);
      })()
    };
    docs.set(id, d);
    // more open than we keep: close the one used longest ago
    if (docs.size > MAX_DOCS) {
      let oldId = null, old = null;
      for (const [k, x] of docs) if (k !== id && (!old || x.used < old.used)) { oldId = k; old = x; }
      if (oldId) { docs.delete(oldId); old.promise.then((p) => p.destroy()).catch(() => {}); }
    }
  }
  d.used = performance.now();
  try { return await d.promise; } catch {
    docs.delete(id);
    broken.add(id);
    sharpStats.failed++;
    return null;
  }
}

/** A different board is on screen: drop the drawings and the open PDFs of the last one. */
export function forgetDrawings() {
  generation++;
  clearTimeout(timer);
  wanted.clear();
  waiting.clear();
  afterPens = [];
  if (fadeFrame) { cancelAnimationFrame(fadeFrame); fadeFrame = 0; }
  fadeCbs.clear();
  if (running && running.task) { try { running.task.cancel(); } catch { /* ends on its own */ } }
  for (const k of [...tiles.keys()]) dropTile(k);
  for (const d of docs.values()) d.promise.then((p) => p.destroy()).catch(() => {});
  docs.clear();
  badPages.clear();
  broken.clear();
}

/** For the tests: what is being held right now. */
export function sharpState() {
  let px = 0;
  for (const t of tiles.values()) px += t.px;
  let fading = 0;
  for (const t of tiles.values()) if (t.fading) fading++;
  return { fading, pens: pens.size, tiles: tiles.size, px, docs: docs.size, held: held.size, broken: [...broken], wanted: wanted.size, running: !!running,
    keys: [...tiles.keys()], scales: [...tiles.values()].map((t) => t.scale) };
}

/* ------------------------------------------------------------------ *
 *  Keeping the PDF
 * ------------------------------------------------------------------ */

function bytesToDataUrl(bytes, mime) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}

/**
 * File an imported PDF in the picture store. Returns its name there, or null
 * when it is not kept (too big, no store, the store refused) - then its pages
 * are pictures only, exactly as before.
 */
export async function keepPdf(bytes) {
  try {
    if (!bytes || !bytes.byteLength || bytes.byteLength > KEEP_LIMIT || !window.board?.assets?.put) return null;
    const url = await bytesToDataUrl(bytes, 'application/pdf');
    const r = await window.board.assets.put(url);
    return r && typeof r.id === 'string' && ASSET.test(r.id) ? r.id : null;
  } catch { return null; }
}

/* ------------------------------------------------------------------ *
 *  Carrying it with a board
 *
 *  A board saved on this machine names its PDFs; the files sit in the picture
 *  store beside it. A board leaving the machine - a .gazboard file, a backup -
 *  carries them inside, once each, under `pdfs`. An older GazBoard opening it
 *  ignores `pdfs` and shows the pictures, which travel as they always have.
 * ------------------------------------------------------------------ */

function refsIn(objects, into = new Set()) {
  if (Array.isArray(objects)) for (const o of objects) if (o && o.type === 'image' && validRef(o.pdf)) into.add(o.pdf.id);
  return into;
}

/** The board with its PDFs inside it, for a file that leaves this machine. */
export async function withPdfs(doc) {
  if (!doc || !Array.isArray(doc.objects)) return doc;
  const ids = refsIn(doc.objects);
  if (!ids.size) return doc;
  const pdfs = {};
  let size = 0;
  for (const id of ids) {
    let url = held.get(id) || null;
    if (!url) { try { url = await getAsset(id); } catch { url = null; } }
    if (typeof url !== 'string' || !url.startsWith('data:')) continue;
    // the store hands back a file it has no type for as plain bytes; say what they are
    if (url.startsWith('data:application/octet-stream;')) url = 'data:application/pdf;' + url.slice('data:application/octet-stream;'.length);
    // a board too heavy to carry goes without: its pages are still there, as pictures
    if (size + url.length > SEND_LIMIT) continue;
    size += url.length;
    pdfs[id] = url;
  }
  return Object.keys(pdfs).length ? { ...doc, pdfs } : doc;
}

/** A board that arrived with its PDFs inside: hold them until it is saved here. Returns the board without them. */
export function adoptPdfs(data) {
  if (!data || typeof data !== 'object' || !data.pdfs || typeof data.pdfs !== 'object') return data;
  const { pdfs, ...rest } = data;
  const used = refsIn(rest.objects);
  for (const [id, url] of Object.entries(pdfs)) {
    if (ASSET.test(id) && used.has(id) && typeof url === 'string' && url.startsWith('data:')) held.set(id, url);
  }
  return rest;
}

/**
 * On the way to disk: any PDF this board uses that is not in this machine's
 * store yet goes in now, and the board is written without carrying it.
 * `live` gives the object on screen, so it can learn a new name if the store
 * here files the PDF under a different one.
 */
export async function filePdfs(doc, { put = (u) => window.board.assets.put(u), live = () => null } = {}) {
  if (!doc || !Array.isArray(doc.objects)) return doc;
  let out = doc;
  if (doc.pdfs && typeof doc.pdfs === 'object') {
    out = adoptPdfs(doc);
  }
  const ids = refsIn(out.objects);
  const renamed = new Map();
  for (const id of ids) {
    const url = held.get(id);
    if (!url) continue;                  // already filed here, or never arrived: nothing to do
    let r = null;
    try { r = await put(url); } catch { r = null; }
    if (!r || typeof r.id !== 'string' || !ASSET.test(r.id)) continue;   // kept in memory; the pictures are safe either way
    held.delete(id);
    if (r.id !== id) { renamed.set(id, r.id); held.delete(r.id); }
  }
  if (!renamed.size) return out;
  const objects = out.objects.map((o) => {
    if (!o || o.type !== 'image' || !validRef(o.pdf) || !renamed.has(o.pdf.id)) return o;
    const pdf = { ...o.pdf, id: renamed.get(o.pdf.id) };
    const l = live(o.id);
    if (l && validRef(l.pdf) && l.pdf.id === o.pdf.id) l.pdf = { ...l.pdf, id: pdf.id };
    return { ...o, pdf };
  });
  return { ...out, objects };
}
