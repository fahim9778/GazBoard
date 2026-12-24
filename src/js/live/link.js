// Writing together: the line between the two devices.
//
// GazBoards on a network can only ask each other things; there is no wire that
// stays up by itself. So one side does all the asking. The device that invited
// (the CALLER) sends what it has the moment it has it ("push"), and keeps one
// question open the whole time: "anything for me?" ("pull"). The other device
// (the LISTENER) answers that question as soon as there is something, or after
// a few quiet seconds, and is asked again at once. To the two people it is a
// line that is always open - and it only needs the network to let ONE of them
// reach the other, which is all that sending a board ever needed.
//
// Nothing is lost when the Wi-Fi drops. Every message has a number, is kept
// until the other side says it has it, and is sent again until it does; one
// that arrives twice is counted once. When the line comes back, both catch up.
//
//   request(message) -> Promise<reply>   the native half: sealed, to the paired
//                                        device only (see sync/node.js, "live")

const HOLD_MS = 8000;            // how long "anything for me?" may wait for an answer
const PULL_TIMEOUT = 14000;
/** A stroke is there in a moment or not at all; a parcel of pictures gets longer. */
const pushTimeout = (items) => 8000 + Math.round(sizeOf(items) / 40);
const RETRY_MS = [250, 600, 1200, 2500, 4000];
const QUIET_MS = 3500;           // a hiccup shorter than this is nobody's business
const BATCH_CHARS = 1024 * 1024;
/** Waiting to be sent, at most. A line that has been down this long has nothing left to save. */
const MAX_WAITING_CHARS = 96 * 1024 * 1024;

const sizeOf = (m) => { try { return JSON.stringify(m).length; } catch { return Infinity; } };

export class LiveLink {
  /**
   * @param {object} o
   * @param {string} o.sid         the session's id, made by the caller
   * @param {Function} [o.request] the caller's way to ask; absent on the listener
   * @param {Function} o.onMessage called with each message, once, in order
   * @param {Function} [o.onNote]  called with the newest whisper (see whisper())
   * @param {Function} o.onState   called with 'open' | 'lost' | 'ended', and why
   */
  constructor({ sid, request = null, onMessage, onState = () => {}, onNote = () => {}, hold = HOLD_MS, quiet = QUIET_MS }) {
    Object.assign(this, { sid, request, onMessage, onState, onNote, hold, quiet });
    this.note = null;             // see whisper()
    this.out = [];                // [{ s, m, z }] not yet known to have arrived
    this.waiting = 0;             // their size
    this.sent = 0;                // the number of the last message made
    this.got = 0;                 // the number of the last message received
    this.state = 'open';
    this.done = false;
    this.held = null;             // the listener's unanswered "anything for me?"
    this.pushing = false;
    this.heardAt = Date.now();
    this.watch = setInterval(() => this.look(), 1000);
  }

  start() { if (this.request) { this.pull(); this.push(); } return this; }

  send(m) {
    if (this.done) return;
    const z = sizeOf(m);
    this.out.push({ s: ++this.sent, m, z });
    this.waiting += z;
    if (this.waiting > MAX_WAITING_CHARS && this.state !== 'open') { this.end('full'); return; }
    if (this.request) this.push(); else this.answerHeld();
  }

  /**
   * Something only worth hearing now: where the pen is this moment. The newest replaces any that has
   * not gone yet, it is never sent twice, and one that gets lost is simply lost.
   */
  whisper(m) {
    if (this.done || this.state !== 'open') return;
    this.note = m;
    if (this.request) this.push(); else this.answerHeld();
  }
  withNote(q) { if (this.note) { q.note = this.note; this.note = null; } return q; }
  hearNote(q) { if (q && q.note && !this.done) { try { this.onNote(q.note); } catch (e) { console.error('[live]', e); } } }

  /** Messages waiting, oldest first, as many as make a sensible parcel. */
  parcel() {
    const items = [];
    let z = 0;
    for (const x of this.out) { if (items.length && z + x.z > BATCH_CHARS) break; items.push({ s: x.s, m: x.m }); z += x.z; }
    return items;
  }
  arrived(upTo) {
    while (this.out.length && this.out[0].s <= upTo) this.waiting -= this.out.shift().z;
  }
  take(items) {
    for (const it of Array.isArray(items) ? items : []) {
      if (!it || it.s !== this.got + 1) continue;      // seen already, or not its turn: it will come again
      this.got = it.s;
      try { this.onMessage(it.m); } catch (e) { console.error('[live] could not take a change:', e); }
      if (this.done) return;
    }
  }

  /* ---- the caller ---- */
  async push() {
    if (this.pushing || this.done) return;
    this.pushing = true;
    let fails = 0;
    while (!this.done && (this.out.length || this.note)) {
      const items = this.parcel();
      try {
        const r = await this.request(this.withNote({ k: 'push', sid: this.sid, items }), pushTimeout(items));
        if (this.done) break;
        if (!r || r.gone) { this.end('gone'); break; }
        this.heard(); fails = 0;
        this.arrived(Number(r.got) || 0);
      } catch (e) {
        if (e && e.final) { this.end(e.final); break; }
        await this.nap(fails++);
      }
    }
    this.pushing = false;
  }
  async pull() {
    let fails = 0;
    while (!this.done) {
      try {
        const r = await this.request({ k: 'pull', sid: this.sid, got: this.got, hold: this.hold }, PULL_TIMEOUT + this.hold - HOLD_MS);
        if (this.done) break;
        if (!r || r.gone) { this.end('gone'); break; }
        this.heard(); fails = 0;
        this.take(r.items);
        this.hearNote(r);
      } catch (e) {
        if (e && e.final) { this.end(e.final); break; }
        await this.nap(fails++);
      }
    }
  }
  nap(n) {
    // refused or cut off a few times running, and nothing heard for a while: say so without waiting for the clock
    if (n >= 2 && this.state === 'open' && Date.now() - this.heardAt > this.quiet) this.change('lost');
    return new Promise((r) => { this.wake = r; setTimeout(r, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]); });
  }

  /* ---- the listener ---- */

  /** One request from the caller, answered with a promise of the reply. */
  handle(q) {
    if (this.done) return Promise.resolve({ gone: true });
    this.heard();
    if (q.k === 'push') { this.take(q.items); this.hearNote(q); return Promise.resolve(this.done ? { gone: true } : { got: this.got }); }
    if (q.k !== 'pull') return Promise.resolve({ gone: true });
    this.arrived(Number(q.got) || 0);
    if (this.held) this.letGo([]);                    // an older question whose line broke
    if (this.out.length || this.note) return Promise.resolve(this.withNote({ items: this.parcel() }));
    return new Promise((resolve) => {
      this.held = { resolve, timer: setTimeout(() => this.letGo([]), Math.min(Number(q.hold) || HOLD_MS, 20000)) };
    });
  }
  letGo(items, extra = {}) {
    const h = this.held;
    if (!h) return;
    this.held = null;
    clearTimeout(h.timer);
    this.heardAt = Date.now();                        // the next question is on its way
    h.resolve(this.withNote({ items, ...extra }));
  }
  answerHeld() { if (this.held && (this.out.length || this.note)) this.letGo(this.parcel()); }

  /* ---- both ---- */
  heard() { this.heardAt = Date.now(); if (this.state === 'lost') this.change('open'); }
  look() {
    if (this.done) return;
    // a question being held is a line that is up; past its time, it is a line that has gone quiet
    if (!this.request && this.held) return;
    const limit = this.quiet + (this.request ? this.hold : 0);
    if (this.state === 'open' && Date.now() - this.heardAt > limit) this.change('lost');
  }
  change(state, why) { this.state = state; try { this.onState(state, why); } catch (e) { console.error('[live]', e); } }

  /** Over. `why` is said to this side only; the other side is told by the session's goodbye. */
  end(why = 'stopped') {
    if (this.done) return;
    this.done = true;
    clearInterval(this.watch);
    if (this.held) this.letGo(this.parcel(), { last: true });
    if (this.wake) this.wake();
    this.change('ended', why);
  }

  /** Say goodbye: give what is waiting a moment to go out, then close. */
  async close(m, ms = 1500) {
    if (this.done) return;
    if (m) this.send(m);
    const until = Date.now() + ms;
    while (!this.done && this.out.length && Date.now() < until) await new Promise((r) => setTimeout(r, 40));
    this.end('stopped');
  }
}
