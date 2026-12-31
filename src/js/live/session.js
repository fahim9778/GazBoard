// Writing together: keeping two boards the same.
//
// One of the two devices is the HOST - the one whose board it is. Every change
// becomes official in the order the host sees it: the host's own at once, the
// guest's when it reaches the host. The guest never waits for that. What the
// guest does shows on the guest's board immediately and is remembered as
// "pending" until the host has answered.
//
// When something arrives from the host while the guest has pending changes, the
// guest takes its pending changes off, applies what arrived, and puts its own
// back on top - all before the next frame, so nobody sees it happen. That is
// the order the host will have them in too, so when everything has been
// answered the two boards are the same board. No case-by-case rules, and
// nothing for the two people to agree on.
//
// Two promises to the pen:
//   - Nothing that arrives is allowed to repaint a board somebody is writing
//     on. New ink from the other side is painted into the picture of the board
//     the pen is writing over; anything more than that waits for the pen to lift.
//   - Nothing that arrives touches the board while a drag, a resize or an
//     eraser has it half changed.
//
// And a safety net: when both sides have gone quiet they compare a fingerprint
// of the board, and anything that differs is sent again.

import { outgoing, apply, clean, onTopOnly, moves, copy, hashOf, hashText, docHash, stillMine } from './ops.js';
import { outgoingBy, incomingBy } from './who.js';
import { worldBounds } from '../core/store.js';
import { pause as gentlePause } from '../core/gentle.js';

/** Gestures that change the board as they go and file the change at the end. */
const HALF_DONE = new Set(['move', 'resize', 'rotate', 'erase', 'connEnd', 'connBend']);
/** What can be painted straight into the picture of the board: plain things that need nothing else on it. */
const PLAIN = new Set(['stroke', 'shape', 'text', 'note']);
const CHECK_AFTER_MS = 2500;
/**
 * Something that repaints the board waits until the pen has been up this long - the gaps between
 * the letters of a word are shorter - but never longer than PATIENCE_MS in all.
 */
const PEN_REST_MS = 450;
const PATIENCE_MS = 3000;
/** The board crosses in pieces of about this many characters, so that no piece holds anything up. */
const PIECE_CHARS = 256 * 1024;

export class LiveSession {
  /**
   * @param {object} o
   * @param {'host'|'guest'} o.role
   * @param {Store} o.store
   * @param {string} [o.them]           the other device, in short: what comes from it is marked as its own (who.js)
   * @param {Function} o.send           puts one message on the line
   * @param {object} [o.surface]        the board on screen, when there is one
   * @param {Function} [o.gesture]      () => the kind of gesture in flight, or null
   * @param {Function} [o.room]         async () => void: waits while the line has plenty to carry already
   * @param {Function} [o.onRemote]     ({ box }) after something from the other side went on
   * @param {Function} [o.onSame]       (hashes) the two boards are known to be the same at this moment
   * @param {Function} [o.prepare]      async (ops) => ops: pictures made ready to travel
   */
  constructor({ role, store, send, them = '', surface = null, gesture = () => null, onRemote = () => {}, prepare = null, onSame = () => {}, room = async () => {}, checkAfter = CHECK_AFTER_MS }) {
    Object.assign(this, { role, store, them, surface, gesture, onRemote, prepare, onSame, room, checkAfter });
    this._send = send;
    this.n = 0;                 // official changes so far
    this.made = 0;              // the guest's own, numbered
    this.pending = [];          // the guest's, not answered yet: { id, ops, undo }
    this.inbox = [];
    this.ready = false;
    this.over = false;
    this.line = Promise.resolve();
    this.hashes = new Map();
    this.mended = new Map();
    this.stats = { applied: 0, painted: 0, rewound: 0, checks: 0, repairs: 0, waited: 0 };
  }

  /* ---------------- starting and stopping ---------------- */

  /** From here on, everything done on this board is noticed. */
  attach() {
    const st = this.store;
    st.shared = true;
    st.stillMine = stillMine;
    st.onTx = (ops, undo) => this.mine(ops, undo);
    this.off = st.onApplied((op) => { this.hashes.delete(op.t === 'add' ? op.obj.id : op.id); });
    this.ready = true;
    this.tick = setInterval(() => { if (this.inbox.length) this.drain(); }, 120);
    return this;
  }

  /**
   * The host's first word: the whole board, as it is this instant. What is done to it from now on
   * follows behind. It crosses in pieces, with the pen let in between; the objects are copied one
   * level deep here and now, which takes a moment even on a full board.
   */
  begin(board) {
    this.attach();
    const { objects, ...rest } = board;
    const all = objects.map((o) => ({ ...o }));
    this.queued = (this.queued || 0) + 1;
    this.line = this.line.then(async () => {
      this._send({ t: 'start', board: copy(rest), count: all.length });
      for (let i = 0; i < all.length && !this.over;) {
        let ops = [], z = 0;
        while (i < all.length && z < PIECE_CHARS && ops.length < 400) {
          const o = all[i++];
          z += typeof o.src === 'string' ? o.src.length : 200 + (o.points ? o.points.length * 40 : 0) + (o.text ? o.text.length : 0);
          ops.push({ t: 'add', obj: o });
        }
        if (this.prepare) { try { ops = await this.prepare(ops); } catch { /* they go as they are */ } }
        await this.room();
        while (this.gesture() && !this.over) await new Promise((r) => setTimeout(r, 60));
        if (!this.over) this._send({ t: 'part', objects: ops.map((op) => outgoingBy(op.obj, this.them)) });
        await gentlePause();
      }
      this.queued--;
      if (!this.over) this._send({ t: 'go' });
    });
    this.checkSoon();
  }

  detach() {
    this.over = true;
    clearInterval(this.tick); clearTimeout(this.checkTimer);
    if (this.off) this.off();
    if (this.store.onTx && this.ready) this.store.onTx = null;
  }

  /** In order, always: a picture still being made ready holds up what was done after it. */
  post(m, prepared = false) {
    if (this.over) return;
    if (this.them && m.ops) m = { ...m, ops: m.ops.map((op) => (op.t === 'add' ? { ...op, obj: outgoingBy(op.obj, this.them) } : op)) };
    if (!this.prepare || prepared || !m.ops || !m.ops.some((op) => op.t === 'add' && op.obj.type === 'image')) {
      if (!this.queued) { this._send(m); return; }
    }
    this.queued = (this.queued || 0) + 1;
    this.line = this.line.then(async () => {
      try { if (this.prepare && m.ops) m = { ...m, ops: await this.prepare(m.ops) }; } catch { /* it goes as it is */ }
      this.queued--;
      if (!this.over) this._send(m);
    });
  }

  /* ---------------- done here ---------------- */

  /** Something was just done (or undone) on this board. */
  mine(ops, undo) {
    ops = ops.filter(Boolean);
    if (!ops.length || this.over) return;
    if (this.role === 'host') this.post({ t: 'tx', n: ++this.n, ops });
    else {
      const id = ++this.made;
      this.pending.push({ id, ops, undo, top: onTopOnly(ops) });
      this.post({ t: 'tx', id, ops });
    }
    this.checkSoon();
  }

  /* ---------------- done there ---------------- */

  receive(m) {
    if (this.over || !m || typeof m !== 'object') return;
    this.inbox.push(m);
    this.drain();
  }

  /** Is this a moment to leave the board alone? 'all': whatever it is. 'pen': unless it can be painted in. */
  handsOn() {
    const g = this.gesture();
    if (!g) {
      if (!this.penUpAt) return null;
      const now = Date.now();
      if (now - this.penUpAt >= PEN_REST_MS || (this.waitingSince && now - this.waitingSince > PATIENCE_MS)) return null;
      return 'pen';                                              // between two letters: still writing
    }
    this.penUpAt = g === 'draw' ? Date.now() : 0;
    if (HALF_DONE.has(g)) return 'all';
    return g === 'draw' ? 'pen' : null;
  }

  /** A gesture has just ended. */
  penUp() { if (this.gesture() === null && this.penUpAt) this.penUpAt = Date.now(); if (this.inbox.length) this.drain(); }

  drain() {
    if (!this.ready || this.over || this.draining) return;
    this.draining = true;
    let box = null, changed = false;
    try {
      while (this.inbox.length && !this.over) {
        const hands = this.handsOn();
        if (hands === 'all') { this.stats.waited++; break; }
        const m = this.inbox[0];
        if (m.t === 'ack') {                                     // ours is official now, just as it is
          this.inbox.shift();
          if (this.pending.length && this.pending[0].id === m.id) this.pending.shift();
          this.n = m.n;
          continue;
        }
        if (m.t === 'check') { this.inbox.shift(); this.compare(m); continue; }
        if (m.t === 'compare') { this.inbox.shift(); this.repair(m); continue; }
        if (m.t !== 'tx' && m.t !== 'repair') { this.inbox.shift(); continue; }
        const ops = m.t === 'repair' ? this.repairOps(m) : (m.clean || (m.clean = this.theirs(clean(m.ops))));
        const paint = this.canPaint(ops);
        if (hands === 'pen' && !paint) { this.stats.waited++; this.waitingSince = this.waitingSince || Date.now(); break; }
        this.inbox.shift();
        this.waitingSince = 0;
        const done = this.put(ops, paint);
        this.n = this.role === 'host' ? this.n + 1 : m.n;
        if (this.role === 'host') this.post({ t: 'ack', id: m.id, n: this.n });
        if (done.length) { changed = true; if (m.t === 'tx') box = this.boxOf(done) || box; }
      }
    } catch (e) {
      console.error('[live] could not apply a change:', e);
      this.inbox.shift();
    } finally { this.draining = false; }
    if (changed) { this.store.emit('remote'); this.onRemote({ box }); this.checkSoon(); }
  }

  /** New ink only, and the picture of the board is current: it can be painted in, without repainting the rest. */
  canPaint(ops) {
    const s = this.surface;
    return !!(s && s._ink && ops.length && onTopOnly(ops) && ops.every((op) => PLAIN.has(op.obj.type) && !this.store.has(op.obj.id))
      && this.pending.every((p) => p.top) && s._ink.key === s.freezeKey());
  }

  /** Put changes from the other side on this board, under whatever the guest has pending. */
  put(ops, paint) {
    const st = this.store;
    let done;
    if (!this.pending.length) done = apply(st, ops).done;
    else if (onTopOnly(ops) && this.pending.every((p) => p.top) && !ops.some((op) => st.has(op.obj.id))) {
      // the ordinary case - both writing at once: theirs goes in just below ours, nothing has to come off
      let own = 0;
      for (const p of this.pending) own += p.ops.length;
      const floor = st.doc.order.length - own;
      done = [];
      ops.forEach((op, i) => {
        const o = { t: 'add', obj: copy(op.obj), index: floor + i };
        st.applyQuietly(o); done.push(o);
      });
    } else {
      this.stats.rewound++;
      const refs = new Map();
      for (let i = this.pending.length - 1; i >= 0; i--) {
        for (const op of this.pending[i].undo) {
          if (op.t === 'del') { const o = st.get(op.id); if (o) refs.set(op.id, o); }
          st.applyQuietly(op);
        }
      }
      done = apply(st, ops).done;
      for (const p of this.pending) {
        const again = apply(st, p.ops, refs);
        p.undo = again.undo;
        for (const op of again.done) this.hashes.delete(op.t === 'add' ? op.obj.id : op.id);
      }
      // anyone following along (a lesson being recorded) is told where everything ended up
      if (done.length && st._appliedSubs.size) done.push({ t: 'order', before: st.doc.order.slice(), after: st.doc.order.slice() });
    }
    st.told(done);
    this.stats.applied++;
    if (paint) { this.stats.painted++; for (const op of done) if (op.t === 'add') this.surface.extendFreeze(op.obj); }
    return done;
  }

  theirs(ops) { return this.them ? ops.map((op) => (op.t === 'add' ? { ...op, obj: incomingBy(op.obj, this.them) } : op)) : ops; }

  boxOf(done) {
    let b = null;
    for (const op of done) {
      const o = op.t === 'add' ? op.obj : op.t === 'set' ? this.store.get(op.id) : null;
      if (!o) continue;
      let w; try { w = worldBounds(o); } catch { continue; }
      if (!w || !Number.isFinite(w.x + w.y + w.w + w.h)) continue;
      if (!b) b = { x: w.x, y: w.y, w: w.w, h: w.h };
      else { const x = Math.min(b.x, w.x), y = Math.min(b.y, w.y); b = { x, y, w: Math.max(b.x + b.w, w.x + w.w) - x, h: Math.max(b.y + b.h, w.y + w.h) - y }; }
    }
    return b;
  }

  /* ---------------- the safety net ---------------- */

  checkSoon() {
    clearTimeout(this.checkTimer);
    if (this.role !== 'host' || this.over) return;
    this.checkTimer = setTimeout(async () => {
      const f = await this.fingerprint();
      if (!f || this.over) { if (!this.over) this.checkSoon(); return; }
      this.stats.checks++;
      this.onSame(this.hashes);
      this.post({ t: 'check', n: this.n, h: f.h });
    }, this.checkAfter);
  }

  /** The fingerprint of the board as it is now, worked out a little at a time. Null when it would not hold still. */
  async fingerprint() {
    const st = this.store, rev = st.rev, order = st.doc.order.slice();
    let t0 = performance.now();
    for (const id of order) {
      if (this.hashes.has(id)) continue;
      const o = st.get(id);
      if (o) this.hashes.set(id, hashOf(o));
      if (performance.now() - t0 > 5) {
        await gentlePause();
        if (this.over || st.rev !== rev || this.gesture()) return null;
        t0 = performance.now();
      }
    }
    if (st.rev !== rev || this.gesture()) return null;
    const list = order.map((id) => this.hashes.get(id) || '');
    const doc = docHash(st.doc);
    return { order, list, doc, h: hashText(order.join() + '|' + list.join() + '|' + doc) };
  }

  settled() { return !this.pending.length && !this.inbox.length && !this.queued && !this.gesture(); }

  /** Guest: the host says what its board looks like. */
  async compare(m) {
    if (m.n !== this.n || !this.settled()) return;               // still moving: there will be another
    const f = await this.fingerprint();
    if (!f || this.over || m.n !== this.n || !this.settled()) return;
    this.stats.checks++;
    if (f.h === m.h || this.accepted === f.h + m.h) { this.onSame(this.hashes); return; }
    this.accepted = f.h + m.h;                                   // asked once about this very difference, not for ever
    this.post({ t: 'compare', order: f.order, list: f.list, doc: f.doc });
  }

  /** Host: the guest's board differs. Send what does. */
  async repair(m) {
    const f = await this.fingerprint();
    if (!f) { if (!this.over) setTimeout(() => this.repair(m), 400); return; }
    if (this.over) return;
    const theirs = new Map((Array.isArray(m.order) ? m.order : []).map((id, i) => [id, (m.list || [])[i]]));
    const objs = [];
    f.order.forEach((id, i) => {
      if (theirs.get(id) === f.list[i]) return;
      // something each device works out for itself (a text box measured in its own fonts) will always differ
      const times = (this.mended.get(id) || 0) + 1;
      this.mended.set(id, times);
      if (times <= 2) objs.push(copy(this.store.get(id)));
    });
    const doc = m.doc === f.doc ? null : { name: this.store.doc.name, background: copy(this.store.doc.background), pages: copy(this.store.doc.pages) };
    this.stats.repairs++;
    this.post({ t: 'repair', n: this.n, order: f.order, ops: objs.map((obj) => ({ t: 'add', obj })), doc });
  }

  /** Guest: what has to happen here to match. Worked out against the host's board, so ours comes off first (see put). */
  repairOps(m) {
    const want = new Set(m.order), own = new Set();
    for (const p of this.pending) for (const op of p.ops) if (op.t === 'add') own.add(op.obj.id);
    const have = this.store.doc.order.filter((id) => !own.has(id));
    const ops = this.theirs(clean(m.ops));
    for (const id of have) if (!want.has(id)) ops.push({ t: 'del', id });
    const known = new Set(have);
    const now = [...have.filter((id) => want.has(id)), ...ops.filter((op) => op.t === 'add' && !known.has(op.obj.id)).map((op) => op.obj.id)];
    const list = moves(now, m.order.filter((id) => now.includes(id)));
    if (list.length) ops.push({ t: 'move', list });
    if (m.doc) ops.push(...clean([{ t: 'doc', after: m.doc }]));
    this.stats.repairs++;
    return ops;
  }
}
