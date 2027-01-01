// Document model + operation log.
//
// Every mutation goes through an op ({t:'add'|'del'|'set'|'order'|'doc'}).
// Ops are (a) applied to the doc, (b) pushed onto the undo stack as a
// transaction, and (c) broadcast on the op channel. The op channel is the
// seam a future sync/collaboration layer plugs into: replaying a remote
// peer's ops through `applyRemote()` is all that is needed - nothing else
// in the app mutates the document directly.

import { uid, unionBox } from './util.js';
import { pagesFrom, pageRects, cleanPage, DATE_RE } from './pages.js';
import { t } from '../i18n.js';
import { pickQuote, quoteId } from './quotes.js';
import { outgoing } from '../live/ops.js';
import { cleanWriters } from '../live/who.js';
import { cleanMates } from '../live/merge.js';
import { glintReach } from './glitter.js';

export const CLIENT_ID = uid('c');

/*
 * A table's rows and columns, made sane.
 *
 * Every table GazBoard makes has whole numbers from 1 to 40. A board file can
 * still say anything - a damaged file, a hand-edited one, one from somewhere
 * else - and a table claiming Infinity columns sent every loop over its cells
 * round for ever: the window froze the moment it opened. So the size is
 * mended wherever a table comes in (loading a board, pasting, a change from
 * another device): numbers are rounded and kept within 1-40, anything that is
 * not a number at all becomes 3, which is what a table with no size has always
 * been drawn as. The cells are left alone, so text in a cell that no longer
 * shows comes back if the table is made big enough again. Nothing is lost.
 */
export const TABLE_MAX = 40;
export function tableDim(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return 3;
  return Math.min(TABLE_MAX, Math.max(1, Math.round(n)));
}
/** Mend a table's size in place. True when it needed mending. */
export function repairTable(o) {
  if (!o || o.type !== 'table') return false;
  const rows = tableDim(o.rows), cols = tableDim(o.cols);
  if (rows === o.rows && cols === o.cols) return false;
  o.rows = rows; o.cols = cols;
  return true;
}

export function emptyDoc(name = t('Untitled board')) {
  return {
    id: uid('b'), name, schema: 2,
    created: Date.now(), modified: Date.now(),
    // the Stoic line its empty board shows, picked once and kept (see quotes.js)
    quote: pickQuote(),
    background: { color: '#ffffff', pattern: 'none', patternColor: '#c8c6c4' },
    pages: [],                     // [] = infinite canvas; [{w,h},…] = a strip of sheets
    camera: { x: 0, y: 0, z: 1 },
    objects: {},   // id -> object
    order: []      // z-order, back to front
  };
}

export class Store {
  constructor() {
    this.doc = emptyDoc();
    this.undoStack = [];
    this.redoStack = [];
    this.log = [];                 // append-only op log (for future sync)
    this._subs = new Set();
    this._opSubs = new Set();
    this._appliedSubs = new Set();
    this._muted = 0;
    // Bumped on every mutation. The renderer uses it to tell whether a cached
    // frame is still good, which is cheaper and safer than comparing documents.
    this.rev = 0;
    this.maxUndo = 200;
    this.maxLog = 5000;
  }

  /* ---------------- subscriptions ---------------- */
  subscribe(fn) { this._subs.add(fn); return () => this._subs.delete(fn); }
  onOp(fn) { this._opSubs.add(fn); return () => this._opSubs.delete(fn); }
  /**
   * Every op as it is applied to the board - edits, undo, redo and changes from
   * another device alike - unlike onOp, which only hears new edits. The lesson
   * recorder listens here, so a video shows an undo exactly as the room saw it.
   * Nobody listening costs one size check per change.
   */
  onApplied(fn) { this._appliedSubs.add(fn); return () => this._appliedSubs.delete(fn); }
  _told(ops) { if (this._appliedSubs.size) for (const op of ops) for (const f of this._appliedSubs) f(op); }
  emit(reason = 'change') { if (this._muted) return; for (const f of this._subs) f(reason, this.doc); }

  /* ---------------- reading ---------------- */
  get objects() { return this.doc.order.map((id) => this.doc.objects[id]).filter(Boolean); }
  get(id) { return this.doc.objects[id]; }
  has(id) { return !!this.doc.objects[id]; }
  indexOf(id) { return this.doc.order.indexOf(id); }
  get count() { return this.doc.order.length; }

  contentBounds() {
    let b = null;
    for (const o of this.objects) b = unionBox(b, boundsOf(o));
    return b;
  }

  /* ---------------- op application ---------------- */
  _apply(op) {
    const d = this.doc;
    switch (op.t) {
      case 'add': {
        repairTable(op.obj);
        d.objects[op.obj.id] = op.obj;
        if (!d.order.includes(op.obj.id)) {
          if (op.index == null || op.index >= d.order.length) d.order.push(op.obj.id);
          else d.order.splice(op.index, 0, op.obj.id);
        }
        break;
      }
      case 'del': {
        delete d.objects[op.id];
        const i = d.order.indexOf(op.id);
        if (i >= 0) d.order.splice(i, 1);
        break;
      }
      case 'set': {
        const o = d.objects[op.id];
        if (o) { Object.assign(o, op.after); repairTable(o); }
        break;
      }
      case 'order': d.order = op.after.slice(); break;
      case 'doc': Object.assign(d, op.after); break;
    }
    d.modified = Date.now();
    this.rev++;
  }

  _invert(op) {
    switch (op.t) {
      case 'add': return { t: 'del', id: op.obj.id };
      case 'del': return { t: 'add', obj: op.obj, index: op.index };
      case 'set': return { t: 'set', id: op.id, after: op.before, before: op.after };
      case 'order': return { t: 'order', after: op.before, before: op.after };
      case 'doc': return { t: 'doc', after: op.before, before: op.after };
    }
  }

  /**
   * View mode's last guard. While frozen nothing is applied: every edit comes
   * through commit(), undo() or redo(), so refusing here means a path that the
   * app forgot to close still cannot change the board. onFrozen is told, so
   * the person hears why nothing happened.
   */
  frozen = false;
  onFrozen = null;

  /** Run ops as one undoable transaction. */
  commit(label, ops) {
    ops = ops.filter(Boolean);
    if (!ops.length) return;
    if (this.frozen) { this.onFrozen?.(label); return; }
    const inverse = [];
    for (const op of ops) inverse.unshift(this._invert(op));
    this._run(ops);
    this._told(ops);
    this.undoStack.push({ label, ops, inverse });
    if (this.undoStack.length > this.maxUndo) this.undoStack.shift();
    this.redoStack.length = 0;
    for (const op of ops) {
      this.log.push({ ...op, c: CLIENT_ID, ts: Date.now() });
      for (const f of this._opSubs) f(op);
    }
    if (this.log.length > this.maxLog) this.log.splice(0, this.log.length - this.maxLog);
    this.emit(label);
  }

  /**
   * Sync seam: take a full snapshot of the document and reset the op log.
   * A future collaboration layer exchanges one checkpoint per peer, then
   * streams the ops that follow it - `peer.load(checkpoint)` followed by
   * `peer.applyRemote(ops)` reproduces this board exactly.
   */
  checkpoint() {
    const snap = this.toJSON();
    this.log.length = 0;
    return snap;
  }

  /* ---------------- live-gesture scratch ----------------
   * rawInsert / rawRemove change the document WITHOUT logging an op or
   * touching the undo stack. They exist so a gesture (partial erase) can show
   * its result while it is in progress; the caller must rewind to the pristine
   * state and issue a real commit() when the gesture ends.               */
  rawInsert(obj, index) {
    this.rev++;
    this.doc.objects[obj.id] = obj;
    if (index == null || index >= this.doc.order.length) this.doc.order.push(obj.id);
    else this.doc.order.splice(index, 0, obj.id);
    return obj;
  }

  rawRemove(id) {
    this.rev++;
    delete this.doc.objects[id];
    const i = this.doc.order.indexOf(id);
    if (i >= 0) this.doc.order.splice(i, 1);
    return i;
  }

  /**
   * Change an object's fields for a live preview - an editor showing each
   * change on the board as it is made. Like rawInsert: no op, no undo; the
   * caller puts the fields back and commits once, when the editing ends.
   */
  rawPatch(id, patch) {
    const o = this.doc.objects[id];
    if (!o) return;
    Object.assign(o, patch);
    this.rev++;
  }

  /*
   * Writing together (src/js/live). While another device shares this board, `onTx` is told of every
   * change made HERE - a commit, an undo, a redo - as it travels, with what takes it back. Null the
   * rest of the time, and then this is exactly the loop it always was.
   */
  onTx = null;
  /** Has somebody else written on this board since it was opened? Then undo has to look before it leaps. */
  shared = false;
  stillMine = null;

  _run(ops) {
    if (!this.onTx) { for (const op of ops) this._apply(op); return; }
    const out = [], back = [];
    for (const op of ops) {
      const d = this.doc, orderWas = d.order;
      const id = op.t === 'add' ? op.obj.id : op.id;
      if (op.t === 'add') back.unshift({ t: 'del', id });
      else if (op.t === 'del') { if (d.objects[id]) back.unshift({ t: 'add', obj: d.objects[id], index: d.order.indexOf(id) }); }
      else if (op.t === 'set') {
        const o = d.objects[id];
        if (o) { const was = {}; for (const k of Object.keys(op.after)) was[k] = structuredCloneSafe(o[k]); back.unshift({ t: 'set', id, after: was, before: op.after }); }
      } else if (op.t === 'order') back.unshift({ t: 'order', after: d.order.slice(), before: op.after });
      else if (op.t === 'doc') { const was = {}; for (const k of Object.keys(op.after)) was[k] = structuredCloneSafe(d[k]); back.unshift({ t: 'doc', after: was, before: op.after }); }
      this._apply(op);
      out.push(outgoing(op, d.order, orderWas));
    }
    this.onTx(out, back);
  }

  /** One op from the other device (live/ops.js): the board changes, and nobody is told yet. */
  applyQuietly(op) { this._apply(op); }
  /** ...and now they are. */
  told(ops) { this._told(ops); }

  /** Apply ops from a remote peer - no undo entry, no rebroadcast. */
  applyRemote(ops) { for (const op of ops) this._apply(op); this._told(ops); this.emit('remote'); }

  undo() {
    if (this.frozen) { this.onFrozen?.('undo'); return false; }
    const tx = this.undoStack.pop();
    if (!tx) return false;
    let ops = tx.inverse;
    if (this.shared && this.stillMine) {
      ops = this.stillMine(this.doc, ops);
      // the other person has undone the point of this one: the one before it, then
      if (!ops.length) return this.undo();
    }
    this._run(ops);
    this._told(ops);
    this.redoStack.push(tx);
    this.emit('undo');
    return true;
  }

  redo() {
    if (this.frozen) { this.onFrozen?.('redo'); return false; }
    const tx = this.redoStack.pop();
    if (!tx) return false;
    let ops = tx.ops;
    if (this.shared && this.stillMine) {
      ops = this.stillMine(this.doc, ops);
      if (!ops.length) return this.redo();
    }
    this._run(ops);
    this._told(ops);
    this.undoStack.push(tx);
    this.emit('redo');
    return true;
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  /* ---------------- convenience mutations ---------------- */
  add(obj, label = 'add') { stamp(obj); this.commit(label, [{ t: 'add', obj }]); return obj; }
  addMany(objs, label = 'add') { const now = Date.now(); for (const o of objs) stamp(o, now); this.commit(label, objs.map((obj) => ({ t: 'add', obj }))); return objs; }

  update(id, patch, label = 'update') {
    const o = this.get(id); if (!o) return;
    const before = {}; for (const k of Object.keys(patch)) before[k] = structuredCloneSafe(o[k]);
    this.commit(label, [{ t: 'set', id, before, after: structuredCloneSafe(patch) }]);
  }

  updateMany(ids, patchFn, label = 'update') {
    const ops = [];
    for (const id of ids) {
      const o = this.get(id); if (!o) continue;
      const patch = typeof patchFn === 'function' ? patchFn(o) : patchFn;
      if (!patch) continue;
      const before = {}; for (const k of Object.keys(patch)) before[k] = structuredCloneSafe(o[k]);
      ops.push({ t: 'set', id, before, after: structuredCloneSafe(patch) });
    }
    this.commit(label, ops);
  }

  remove(ids, label = 'delete') {
    const ops = [];
    // last first, as clear() does: undo puts them back in the opposite order, so each one returns to
    // the place it really had and the stacking (pencil under ink, say) comes back exactly as it was
    const list = [...new Set([].concat(ids))].filter((id) => this.get(id)).sort((a, b) => this.indexOf(b) - this.indexOf(a));
    for (const id of list) {
      const o = this.get(id); if (!o) continue;
      ops.push({ t: 'del', id, obj: structuredCloneSafe(o), index: this.indexOf(id) });
    }
    this.commit(label, ops);
  }

  /** The first sheet, or null on an infinite board. */
  get page() { return this.doc.pages[0] || null; }
  get pages() { return this.doc.pages; }
  get pageCount() { return this.doc.pages.length; }
  get pageRects() { return pageRects(this.doc.pages); }

  /**
   * The board is infinite by default. Giving it pages draws sheets stacked top
   * to bottom from the origin; ink is then clipped to the paper, the way it is
   * on a real pad. An empty array puts the infinite canvas back.
   *
   * @param {Array<{w:number,h:number}>} pages  world units
   */
  setPages(pages, label = 'page size') {
    const before = this.doc.pages.map((p) => ({ ...p }));
    const after = (pages || []).map(cleanPage);
    this.commit(label, [{ t: 'doc', before: { pages: before }, after: { pages: after } }]);
  }

  /** An op that swaps the page list - for callers batching page edits with object moves. */
  pagesOp(pages) {
    return { t: 'doc', before: { pages: this.doc.pages.map((p) => ({ ...p })) },
      after: { pages: (pages || []).map(cleanPage) } };
  }

  setBackground(patch) {
    const before = { ...this.doc.background };
    this.commit('background', [{ t: 'doc', before: { background: before }, after: { background: { ...before, ...patch } } }]);
  }

  rename(name) {
    this.commit('rename', [{ t: 'doc', before: { name: this.doc.name }, after: { name } }]);
  }

  clear() {
    const ops = this.doc.order.slice().reverse().map((id) => ({ t: 'del', id, obj: structuredCloneSafe(this.doc.objects[id]), index: this.indexOf(id) }));
    this.commit('clear canvas', ops);
  }

  /* z-order */
  reorder(ids, mode) {
    const before = this.doc.order.slice();
    const set = new Set(ids);
    const moving = before.filter((id) => set.has(id));
    const rest = before.filter((id) => !set.has(id));
    let after;
    if (mode === 'front') after = [...rest, ...moving];
    else if (mode === 'back') after = [...moving, ...rest];
    else {
      after = before.slice();
      if (mode === 'forward') {
        for (let i = after.length - 2; i >= 0; i--) if (set.has(after[i]) && !set.has(after[i + 1])) { [after[i], after[i + 1]] = [after[i + 1], after[i]]; }
      } else {
        for (let i = 1; i < after.length; i++) if (set.has(after[i]) && !set.has(after[i - 1])) { [after[i], after[i - 1]] = [after[i - 1], after[i]]; }
      }
    }
    if (after.join() === before.join()) return;
    this.commit('reorder', [{ t: 'order', before, after }]);
  }

  /* ---------------- live drag helpers ---------------- *
   * Mutate objects freely between snapshot() and commitSnapshot() so the
   * whole gesture collapses into a single undo entry.                    */
  snapshot(ids) {
    const snap = new Map();
    for (const id of ids) { const o = this.get(id); if (o) snap.set(id, structuredCloneSafe(o)); }
    return snap;
  }

  /**
   * Put everything back the way the snapshot found it, and record nothing.
   *
   * The counterpart to commitSnapshot: that one keeps the change and files it
   * as a single undo entry, this one throws the change away. Used when a drag
   * is abandoned mid-flight, where the objects have already been moved on
   * screen but nothing should be remembered - not the move, and not an undo
   * step for a move that never happened.
   */
  restoreSnapshot(snap) {
    if (!snap || !snap.size) return false;
    let touched = false;
    for (const [id, before] of snap) {
      const now = this.get(id);
      if (!now) continue;
      for (const k of Object.keys(now)) if (!(k in before)) delete now[k];
      Object.assign(now, structuredCloneSafe(before));
      touched = true;
    }
    if (touched) this.rev++;
    return touched;
  }

  commitSnapshot(label, snap) {
    // frozen: whatever a gesture moved on screen goes back where it was
    if (this.frozen) { if (this.restoreSnapshot(snap)) this.emit('restore'); this.onFrozen?.(label); return; }
    const ops = [];
    for (const [id, before] of snap) {
      const now = this.get(id);
      if (!now) continue;
      const b = {}, a = {};
      let changed = false;
      for (const k of new Set([...Object.keys(before), ...Object.keys(now)])) {
        if (JSON.stringify(before[k]) !== JSON.stringify(now[k])) { b[k] = before[k]; a[k] = structuredCloneSafe(now[k]); changed = true; }
      }
      if (changed) {
        Object.assign(now, before);          // rewind so commit() can re-apply cleanly
        ops.push({ t: 'set', id, before: b, after: a });
      }
    }
    this.commit(label, ops);
  }

  /* ---------------- serialisation ---------------- */

  toJSON(extra) {
    const d = this.doc;
    // `page` is written alongside `pages` so a board saved here still opens on
    // a build from before multi-page: it sees the first sheet and ignores the
    // rest, which beats falling back to an infinite canvas.
    // `origin` is the file this board was opened from. It belongs to THIS
    // machine and is stripped on the way out - see exportable() in export.js.
    // Left undefined when there is none, so it never appears in the JSON.
    return { id: d.id, name: d.name, schema: 2, created: d.created, modified: d.modified,
      origin: d.origin || undefined,
      quote: quoteId(d.quote),
      writers: cleanWriters(d.writers),          // the other people who wrote on it (live/who.js)
      mates: d.mates || undefined,               // how it looked when last written on together (live/merge.js)
      pageDates: d.pageDates && d.pageDates.length ? d.pageDates.slice() : undefined,
      background: d.background, pages: d.pages.map((p) => ({ ...p })), page: d.pages[0] || null,
      camera: d.camera, objects: d.order.map((id) => d.objects[id]).filter(Boolean), ...extra };
  }

  /** Start a brand new empty document. */
  reset(name) {
    this.doc = emptyDoc(name);
    this.rev++;
    this.undoStack.length = 0; this.redoStack.length = 0; this.log.length = 0;
    this.shared = false;
    this.emit('load');
    return this.doc;
  }

  load(data) {
    const d = emptyDoc(data.name || t('Untitled board'));
    d.id = data.id || d.id;
    d.created = data.created || Date.now();
    d.modified = data.modified || Date.now();
    if (data.origin) d.origin = data.origin;
    // A board from before quotes has none, and must not be handed a random one
    // here: it would change every time the board opened. Without one, quoteFor()
    // works it out from the board id, which never changes.
    d.quote = quoteId(data.quote);
    if (d.quote === undefined) delete d.quote;
    const writers = cleanWriters(data.writers);
    if (writers) d.writers = writers;
    const mates = cleanMates(data.mates);
    if (mates) d.mates = mates;
    d.background = { ...d.background, ...(data.background || {}) };
    d.pages = pagesFrom(data);
    // the days the sheets were started, kept while the board is an infinite canvas (see App.setPageSize)
    if (Array.isArray(data.pageDates)) d.pageDates = data.pageDates.map((x) => (typeof x === 'string' && DATE_RE.test(x) ? x : null));
    d.camera = data.camera || d.camera;
    const list = Array.isArray(data.objects) ? data.objects
      : Array.isArray(data.objectList) ? data.objectList
        : data.objects ? Object.values(data.objects) : [];
    // a table whose size makes no sense is mended on the way in (see repairTable); the count tells the app to say so
    let repaired = 0;
    for (const o of list) { if (repairTable(o)) repaired++; d.objects[o.id] = o; d.order.push(o.id); }
    this.repaired = repaired;
    this.doc = d;
    this.rev++;
    this.undoStack.length = 0; this.redoStack.length = 0; this.log.length = 0;
    this.shared = false;
    this.emit('load');
  }
}

/*
 * When an object was put on the board, for the replay (see replay.js). A stroke
 * says when its pen went down; anything else is stamped as it is added. Only
 * when it has no time yet: undo puts an object back with the time it had.
 */
function stamp(o, now = Date.now()) {
  if (o && typeof o === 'object' && !Number.isFinite(o.at)) o.at = now;
}

function structuredCloneSafe(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
}

/* --------------------------------------------------------------- *
 * Object geometry - shared by hit-testing, rendering and export.
 * --------------------------------------------------------------- */
/*
 * An arrow's box depends on where the things it holds on to are, which only
 * the arrow module can work out - and that module needs this one. It hands
 * its answer in here when the app starts, rather than the two importing each
 * other.
 */
let connectorBox = null;
export function setConnectorBounds(fn) { connectorBox = fn; }

/**
 * How wide a stroke is actually painted. A pencil on its side shades a band much wider than its
 * nib, and selecting, erasing and culling have to know that or they miss the edge you can see.
 */
export function strokeDrawWidth(o) {
  const w = (o && o.width) || 4;
  if (!o || o.effect !== 'pencil') return w;
  const tilt = Math.max(0, Math.min(1, o.tilt || 0));
  return w * (1 + tilt * 2.4);
}

export function boundsOf(o) {
  if (!o) return { x: 0, y: 0, w: 0, h: 0 };
  if (o.type === 'connector') return connectorBox ? connectorBox(o) : { x: o.x || 0, y: o.y || 0, w: o.w || 0, h: o.h || 0 };
  if (o.type === 'stroke') {
    const b = o.bbox || { x: 0, y: 0, w: 0, h: 0 };
    // a neon line glows about three widths past its edge (see drawNeon): the glow is part of what you see. So are glitter's glints.
    const pad = strokeDrawWidth(o) / 2 + 1 + (o.tool === 'highlighter' ? 0 : o.effect === 'neon' ? (o.width || 4) * 3 : o.effect === 'glitter' ? glintReach(o.width || 4) : 0);
    return { x: b.x - pad, y: b.y - pad, w: b.w + pad * 2, h: b.h + pad * 2 };
  }
  return { x: o.x, y: o.y, w: o.w, h: o.h };
}

/** Axis-aligned bounds after rotation. */
export function worldBounds(o) {
  const b = boundsOf(o);
  const r = o.rotation || 0;
  if (!r) return b;
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const c = Math.abs(Math.cos(r)), s = Math.abs(Math.sin(r));
  const w = b.w * c + b.h * s, h = b.w * s + b.h * c;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

export function centerOf(o) { const b = boundsOf(o); return { x: b.x + b.w / 2, y: b.y + b.h / 2 }; }

/**
 * Ids of anything drawn onto `ids` while they were locked.
 *
 * Locking a page and annotating it is the normal way to mark up an import.
 * Whiteboard treats those annotations as part of the page: unlock it, move it,
 * and the notes travel with it. `attachedTo` records that, and every transform
 * expands its selection through here so the two never come apart.
 */
/**
 * Everything that shares a group with the given ids.
 *
 * A group is not a container object. It is a name that several objects agree
 * to share, which is why grouping costs nothing at draw time, survives a save
 * without a new file format, and cannot end up holding a member that was
 * deleted out from under it. Selecting is where it becomes real: touch one
 * member and the whole group comes along, and every tool that already works
 * on a selection - move, resize, delete, order, export - then works on the
 * group without knowing groups exist.
 */
export function withGroups(store, ids, exceptGroup = null) {
  const groups = new Set();
  for (const id of ids) {
    const o = store.get(id);
    if (o?.groupId && o.groupId !== exceptGroup) groups.add(o.groupId);
  }
  if (!groups.size) return [...new Set(ids)];
  const set = new Set(ids);
  for (const o of store.objects) if (o?.groupId && groups.has(o.groupId)) set.add(o.id);
  return [...set];
}

/** The ids in one group, in board order. */
export function groupMembers(store, gid) {
  return store.objects.filter((o) => o?.groupId === gid).map((o) => o.id);
}

export function withAttached(store, ids) {
  const set = new Set(ids);
  for (const o of store.objects) if (o && o.attachedTo && set.has(o.attachedTo)) set.add(o.id);
  return [...set];
}
