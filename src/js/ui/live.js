/*
 * Writing together, as a person sees it: asking somebody, being asked, and the
 * small pill at the top of the board while it lasts.
 *
 * How the two boards stay the same is in live/session.js, and how the changes
 * cross is in live/link.js. This is the part that knows about boards being
 * opened and closed, and about people.
 *
 * It is offered only between paired devices, only while sharing is switched on,
 * and never begins without somebody on the other side pressing Join.
 */
import { t } from '../i18n.js';
import { h } from './popover.js';
import { icon } from './icons.js';
import { uid } from '../core/util.js';
import { drawObject } from '../core/render.js';
import { exportable } from '../export.js';
import { folderOf, moveBoard } from '../core/folders.js';
import * as Bin from '../core/bin.js';
import { LiveLink } from '../live/link.js';
import { LiveSession } from '../live/session.js';
import { clean } from '../live/ops.js';
import { planMerge, mergeOps, seenOf, hashesOf, cleanMates } from '../live/merge.js';
import { Store } from '../core/store.js';
import { colourOf, shortId, incomingBy, UNKNOWN } from '../live/who.js';

const ASK_MS = 300000;
/** A line that has been down this long is not coming back; the boards are both whole without it. */
const GIVE_UP_MS = 30 * 60 * 1000;
/** Enough on the line already: the next piece of the board waits its turn. */
const PLENTY_CHARS = 3 * 1024 * 1024;

/** What a hand is doing when the other person is shown where it is. Looking around is nobody's business. */
const SHOWN = new Set(['draw', 'erase', 'shapeDraw', 'textDraw', 'connectDraw', 'move', 'resize', 'rotate', 'connEnd', 'connBend', 'laser']);
const PEN_EVERY_MS = 50;
/** A pen held still is said again this often, so that it is not taken for one that has left. */
const STILL_HERE_MS = 700;
/** Ink still being written that nobody has added to for this long was given up on the other side. */
const INK_GONE_MS = 2000;
/** The most points of a stroke in the making that are sent; a longer one is thinned out until it is finished. */
const INK_POINTS = 400;
/** Leave the view alone this long after its owner last touched the board. */
const HANDS_OFF_MS = 3000;
/** The most objects looked over at once to note how the board looks; more waits for the next quiet moment. */
const LOOK_OVER = 400;
/** How long the name stays by the last thing written. */
const NAME_STAYS_MS = 3000;
/**
 * A stroke in the making, as it travels: its looks, and its points as plain whole numbers. A long one is
 * thinned out evenly - it is only a picture of what is coming, and the real stroke follows whole.
 */
export function inkOf(wet) {
  const { points, bbox, id, at, ...look } = wet;
  const n = points.length, every = Math.max(1, Math.ceil(n / INK_POINTS)), p = [];
  const put = (q) => p.push(Math.round(q.x * 10), Math.round(q.y * 10), Math.round((q.p ?? 0.5) * 100));
  for (let i = 0; i < n; i += every) put(points[i]);
  if ((n - 1) % every) put(points[n - 1]);
  return { look, p };
}
/** ...and back. Null for anything that is not a stroke. */
export function strokeOf(ink) {
  if (!ink || !Array.isArray(ink.p) || ink.p.length < 6 || ink.p.length > INK_POINTS * 3 + 6 || !ink.p.every((v) => Number.isFinite(v))) return null;
  const look = ink.look && typeof ink.look === 'object' ? ink.look : {};
  if (look.type !== 'stroke') return null;
  const points = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 2 < ink.p.length; i += 3) {
    const x = ink.p[i] / 10, y = ink.p[i + 1] / 10;
    points.push({ x, y, p: ink.p[i + 2] / 100 });
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
  }
  return { ...look, id: 'live-ink', points, bbox: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
}

export class WriteTogether {
  constructor(app) {
    this.app = app;
    this.now = null;             // { role, sid, peer, link, session, boardId, phase, box }
    this.asked = null;           // the invitation on this screen: { sid, from, close }
    this.net = window.board && window.board.sync;
    if (!this.available) return;
    this.net.onLive((q) => this.question(q));
    app.store.subscribe((why) => { if (why === 'load') this.boardOpened(); });
    window.addEventListener('beforeunload', () => this.goodbye());
  }

  get available() { return !!(this.net && this.net.live); }
  get busy() { return !!this.now; }
  with(deviceId) { return !!this.now && this.now.peer.deviceId === deviceId; }

  /* ---------------- asking ---------------- */

  async invite(peer) {
    const app = this.app;
    if (this.now) { app.toast(t('You are already writing with {name}. Stop that first.', { name: this.now.peer.name }), 'help', 5000); return false; }
    if (this.asked) return false;
    app.commitTextEdit?.();
    const doc = app.store.doc;
    const me = this.now = { role: 'host', sid: uid('live'), peer, phase: 'asking', boardId: doc.id };
    this.show();
    let r;
    try {
      r = await this.net.live(peer, { k: 'ask', sid: me.sid, board: { name: doc.name, items: doc.order.length } }, ASK_MS);
    } catch (e) { r = { ok: false, error: e && e.message }; }
    if (this.now !== me) return false;                           // taken back, or another board opened, meanwhile
    const name = peer.name;
    const no = (message, ms = 6000) => { this.now = null; this.show(); app.toast(message, 'help', ms); return false; };
    if (!r || !r.ok) {
      if (r && r.final === 'old') return no(t('{name} has an older GazBoard. Update it there, then you can write together.', { name }), 9000);
      if (r && r.final === 'unpaired') return no(t('{name} has forgotten this device. Pair again to write together.', { name }), 8000);
      return no(t('Could not reach {name}: {error}', { name, error: (r && r.error) || t('no answer') }), 8000);
    }
    if (!r.reply || !r.reply.yes) {
      return no(r.reply && r.reply.why === 'busy' ? t('{name} is already writing with somebody, or has a question open. Try again in a moment.', { name }) : t('{name} said not now', { name }));
    }
    const link = me.link = new LiveLink({
      sid: me.sid,
      request: async (q, ms) => {
        const a = await this.net.live(peer, q, ms);
        if (!a || !a.ok) throw Object.assign(new Error((a && a.error) || 'no answer'), { final: a && a.final });
        return a.reply;
      },
      onMessage: (m) => this.heard(me, m),
      onNote: (n) => this.theirPen(me, n),
      onState: (state, why) => this.lineChanged(me, state, why)
    });
    // the board is taken as it is between two strokes, never half way through one
    while (app.gestureInFlight() && this.now === me) await new Promise((res) => setTimeout(res, 30));
    if (this.now !== me) { link.end(); return false; }
    this.ownUp();
    // they start out looking at what you are looking at
    const sf = app.surface, v = sf.cam.viewport(sf.width, sf.height);
    const root = this.rootOf(app.store.doc);
    this.startSession(me).begin({ ...exportable(app.store.toJSON()), root, view: { x: v.x + v.w / 2, y: v.y + v.h / 2, w: v.w } });
    me.phase = 'on';
    me.arrive = true;
    link.start();
    this.show();
    app.toast(t('{name} joined. You are both writing on this board now.', { name }), 'check', 4500);
    return true;
  }

  startSession(me) {
    const app = this.app;
    me.penTimer = setInterval(() => this.sayWhereMyPenIs(me), PEN_EVERY_MS);
    return me.session = new LiveSession({
      role: me.role, store: app.store, them: shortId(me.peer.deviceId), surface: app.surface,
      send: (m) => me.link.send(m),
      gesture: () => (app.interaction && app.interaction.action ? app.interaction.action.type : null),
      prepare: async (ops) => {
        const pics = ops.filter((op) => op.t === 'add' && op.obj.type === 'image');
        if (!pics.length) return ops;
        const small = (await app.picturesForSending({ objects: pics.map((op) => op.obj) })).objects;
        const by = new Map(pics.map((op, i) => [op, small[i]]));
        return ops.map((op) => (by.has(op) ? { ...op, obj: by.get(op) } : op));
      },
      onSame: (hashes) => this.noteSeen(hashes),
      room: async () => { while (!me.link.done && me.link.waiting > PLENTY_CHARS) await new Promise((r) => setTimeout(r, 40)); },
      onRemote: ({ box }) => {
        this.keepName(me);
        app.pruneSelection();
        // the finished stroke is on the board: the one in the making goes once that has been painted
        if (box && me.ink) { const was = me.ink; requestAnimationFrame(() => requestAnimationFrame(() => { if (me.ink === was) this.clearTheirInk(me); })); }
        const title = document.getElementById('boardTitle');
        if (title && document.activeElement !== title && title.value !== app.store.doc.name) title.value = app.store.doc.name;
        if (box && !(me.pen && Date.now() - me.pen.at < 1200)) this.theirPen(me, { x: box.x + box.w, y: box.y + box.h / 2 });
        if (box) me.box = box;
      }
    });
  }

  /**
   * Whatever has no mark is taken to be this device's own. That is not true of a board that came
   * from another one - sent over the network, opened from a file, or written on together before
   * anything was marked: its unmarked parts may well be the other person's. Those are marked as
   * nobody knows whose, once, rather than put down to the wrong person.
   */
  ownUp() {
    const app = this.app, d = app.store.doc, s = app.settings;
    if (d.writers) return;                                        // marked from the start of its first session
    const shared = Object.values(s.liveCopies || {}).some((c) => c && c.id === d.id);
    const folder = folderOf(s, d.id), sent = !!folder && Object.values(s.deviceFolders || {}).includes(folder);
    if (!d.origin && !shared && !sent) return;
    for (const id of d.order) { const o = d.objects[id]; if (o && !o.by) o.by = UNKNOWN; }
  }

  /** Their name stays with the board, for the replay to say who wrote what. */
  keepName(me) {
    const d = this.app.store.doc, id = shortId(me.peer.deviceId);
    if (id && (!d.writers || d.writers[id] !== me.peer.name)) d.writers = { ...(d.writers || {}), [id]: String(me.peer.name || '').slice(0, 64) };
  }

  /* ---------------- being asked ---------------- */

  async question({ ticket, message: q, from }) {
    const answer = (reply) => { try { return Promise.resolve(this.net.liveAnswer(ticket, reply)).catch(() => false); } catch { return Promise.resolve(false); } };
    if (!q || typeof q !== 'object' || !from) { answer({ gone: true }); return; }
    if (q.k === 'ask') { this.beAsked(q, from, answer); return; }
    if (q.k === 'cancel') {
      if (this.asked && this.asked.sid === q.sid && this.asked.from.deviceId === from.deviceId) this.asked.close();
      answer({ ok: true });
      return;
    }
    const me = this.now;
    // the session's own number AND the device it was agreed with: nobody else paired here can speak into it
    if (!me || me.role !== 'guest' || me.sid !== q.sid || me.peer.deviceId !== from.deviceId) { answer({ gone: true }); return; }
    answer(await me.link.handle(q));
  }

  async beAsked(q, from, answer) {
    const app = this.app;
    const sid = String(q.sid || '');
    // the same device asking again has lost the last session (it was closed, or restarted): that one is over
    if (this.now && this.now.role === 'guest' && this.with(from.deviceId)) this.finish(this.now, null);
    if (!sid || this.now || this.asked) { answer({ yes: false, why: 'busy' }); return; }
    const board = q.board && typeof q.board === 'object' ? q.board : {};
    const boardName = String(board.name || t('Untitled board')).slice(0, 200);
    const yes = await this.ask({ sid, from, boardName, items: Math.max(0, Number(board.items) || 0) });
    if (yes === null) { answer({ yes: false, why: 'cancelled' }); app.toast(t('{name} is not asking any more', { name: from.name }), 'help'); return; }
    if (!yes) { answer({ yes: false, why: 'declined' }); return; }
    const me = this.now = { role: 'guest', sid, peer: from, phase: 'getting', boardId: null, got: null };
    me.link = new LiveLink({ sid, onMessage: (m) => this.heard(me, m), onNote: (n) => this.theirPen(me, n), onState: (state, why) => this.lineChanged(me, state, why) });
    this.show();
    if (!(await answer({ yes: true })) && this.now === me) {
      this.finish(me, t('{name} had already stopped waiting', { name: from.name }));
    }
  }

  /** The question itself. true, false, or null when the other side took it back. Waits its turn behind any other dialog. */
  ask({ sid, from, boardName, items }) {
    const app = this.app;
    return new Promise((resolve) => {
      const overlay = document.getElementById('overlay'), card = document.getElementById('overlayCard');
      const heading = h('h3', {}, t('{name} wants to duoWrite with you', { name: from.name }));
      let settled = false;
      const ours = () => card.contains(heading) && overlay.classList.contains('show');
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearInterval(watch);
        if (ours()) { app._overlayDismiss = null; overlay.classList.remove('show'); }
        this.asked = null;
        resolve(v);
      };
      this.asked = { sid, from, close: () => done(null) };
      const put = () => {
        card.innerHTML = '';
        card.append(heading,
          h('p', {}, items === 1 ? t('On “{board}” ({n} item).', { board: boardName, n: items }) : t('On “{board}” ({n} items).', { board: boardName, n: items }),
            ' ', t('You will both write on the same board, and see each other\'s writing as it happens. The board you have open is saved first, and this one stays on this device afterwards.')),
          h('div', { class: 'actions' },
            h('button', { class: 'btn', onclick: () => done(false) }, t('Not now')),
            h('button', { class: 'btn primary live-join', onclick: () => done(true) }, t('Join'))));
        app.showOverlay(() => done(false));
      };
      // never over another dialog, and back again if another one took its place
      const look = () => { if (!settled && !overlay.classList.contains('show') && !app.gestureInFlight()) put(); };
      const watch = setInterval(look, 300);
      look();
    });
  }

  /* ---------------- while it lasts ---------------- */

  heard(me, m) {
    if (this.now !== me || !m) return;
    if (m.t === 'bye') { this.finish(me, t('{name} stopped writing together. The board stays here, as you both left it.', { name: me.peer.name })); return; }
    if (me.role === 'host') { me.session?.receive(m); return; }
    switch (m.t) {
      case 'start': me.got = { board: m.board || {}, count: Number(m.count) || 0, objects: [] }; break;
      case 'part':
        if (!me.got) break;
        for (const op of clean((Array.isArray(m.objects) ? m.objects : []).map((obj) => ({ t: 'add', obj })))) me.got.objects.push(incomingBy(op.obj, shortId(me.peer.deviceId)));
        this.show();
        break;
      case 'go': if (me.got) this.openShared(me); break;
      default: me.session?.receive(m);
    }
  }

  /** The other person's board is here: open it as a board of our own, and join in. */
  async openShared(me) {
    const app = this.app, { board, objects } = me.got;
    me.got = null;
    this.startSession(me);                                       // what comes next waits in it until the board is open
    const root = String(board.root || board.id || 'board').slice(0, 128), old = me.peer.deviceId + '/' + (board.id || 'board');
    const { origin, camera, thumb, view, mates, root: _root, ...rest } = board;
    let was = null, plan = null;
    try {
      was = await this.copyFromLastTime(root, old);
      if (was) plan = await this.whatWasDoneHere(me, was, { ...rest, objects });
    } catch (e) { console.error('[live] could not put the copy from last time together with this one:', e); was = null; }
    const asItCame = await hashesOf(objects);
    const id = me.boardId = was ? was.id : uid('b');
    if (this.now !== me) return;
    try {
      const names = was && was.writers ? { ...(rest.writers || {}), ...was.writers } : rest.writers;
      await app.loadBoard({ ...rest, writers: names, mates: { ...(was && was.mates), root }, id, objects }, { claimed: true, silent: true, noMigrationPrompt: true });
      if (this.now !== me) return;
      if (!me.session.ready) throw new Error('not opened');
      this.noteSeen(asItCame, true);                                 // as it came: from here on, whatever is done here is ours
      const merged = plan && plan.n ? this.putBack(plan) : 0;
      app.settings.liveCopies = this.withCopy(root, id, old);
      const sf = app.surface;
      if (view && [view.x, view.y, view.w].every(Number.isFinite) && view.w > 0) {
        sf.cam.z = Math.min(4, Math.max(0.05, sf.width / view.w));
        sf.cam.centerOn(view, sf.width, sf.height);
        app.afterCamera();
      }
      if (!was && !folderOf(app.settings, id)) moveBoard(app.settings, id, app.deviceFolder(me.peer));
      this.keepName(me);
      app.saveSettings();
      app.panels?.boardsChanged?.();
      me.phase = 'on';
      me.arrive = true;
      this.show();
      app.toast(merged ? t('You joined “{board}”. What you each wrote since last time is together on it.', { board: app.store.doc.name })
        : t('You joined “{board}”. {name} sees what you write.', { board: app.store.doc.name, name: me.peer.name }), 'check', merged ? 6000 : 4500);
      app.persist({ force: true, gentle: true }).catch(() => {});
    } catch (e) {
      console.error('[live] could not open the shared board:', e);
      this.finish(me, t('The board from {name} could not be opened', { name: me.peer.name }), { bye: true });
    }
  }

  /** The name a board goes by among everybody who writes on it, whoever's copy it is. */
  rootOf(doc) {
    if (!doc.mates) doc.mates = { root: doc.id, with: {} };
    return doc.mates.root;
  }

  /**
   * The board kept here from the last time this very board was written on together - or, when it
   * was this device's board to begin with and the other one is now inviting to it, the original.
   * Then it is that same board again, and never a second one beside it. Null when there is none.
   *
   * @param {string} root  see rootOf
   * @param {string} old   the way GazBoard 8.0 and 8.1.0 noted it
   */
  async copyFromLastTime(root, old) {
    const app = this.app, s = app.settings, copies = s.liveCopies || {};
    for (const [id, how] of [[copies[root] && copies[root].id, 'copy'], [root, 'original'], [copies[old] && copies[old].id, 'old']]) {
      if (!id || Bin.isBinned(s, id)) continue;
      let d = null;
      if (app.store.doc.id === id) { await app.saveBeforeLeaving(); d = structuredClone(app.store.toJSON()); }
      else { try { d = await window.board.boards.load(id); } catch { d = null; } }
      if (!d || d.id !== id || !Array.isArray(d.objects)) continue;
      // one with the same number that was only ever SENT here is a board of its own
      if (how === 'original' && !(d.mates && d.mates.root === root)) continue;
      if (how === 'copy' && d.mates && d.mates.root !== root) continue;
      return { ...d, untouched: how === 'old' && d.modified === copies[old].modified };
    }
    return null;
  }

  /** What was done on the copy here since the two boards were last the same (live/merge.js). */
  async whatWasDoneHere(me, was, board) {
    const mine = new Store(), theirs = new Store();
    mine.load(was.untouched ? was : await this.app.resolveAssets(was));
    theirs.load(board);
    if (was.untouched) return null;
    const seen = mine.doc.mates && mine.doc.mates.with[shortId(me.peer.deviceId)] || null;
    return planMerge(mine.doc, theirs.doc, seen, () => uid('o'));
  }

  /** ...done again on the board that has just arrived. It crosses like anything else written here. */
  putBack(plan) {
    const st = this.app.store, ops = mergeOps(st.doc, plan), frozen = st.frozen;
    if (!ops.length) return 0;
    st.frozen = false;                                           // View mode keeps hands off the board; this is not a hand
    try { st.commit('together', ops); } finally { st.frozen = frozen; }
    st.undoStack.length = 0;                                     // it was all done long ago: not the first thing Undo takes back
    return ops.length;
  }

  /** Which board here is the one everybody knows as `root`. */
  withCopy(root, id, old) {
    const all = { ...(this.app.settings.liveCopies || {}) };
    delete all[root]; delete all[old];
    all[root] = { id };
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete all[k];
    return all;
  }

  /**
   * Note, with the board, how it looks now that both devices have the same one. Only when that is
   * known: nothing on its way in either direction. Otherwise the note from the last quiet moment
   * stands, and what never arrived counts as written since. Never holds up a pen: with a lot to
   * look over it waits for the next quiet moment.
   */
  noteSeen(hashes = null, whole = false, me = this.now) {
    const st = this.app.store, se = me && me.session;
    if (!se || !se.ready || (me.boardId && st.doc.id !== me.boardId)) return false;
    if (!whole && (me.phase !== 'on' || se.pending.length || se.inbox.length || se.queued || me.link.out.length)) return false;
    const seen = seenOf(st.doc, hashes || se.hashes, whole ? Infinity : LOOK_OVER);
    if (!seen) return false;
    const m = st.doc.mates || { root: st.doc.id };
    st.doc.mates = cleanMates({ root: m.root, with: { ...(m.with || {}), [shortId(me.peer.deviceId)]: { ...seen, at: Date.now() } } });
    return true;
  }

  /** A board has just been put on the screen. */
  boardOpened() {
    const me = this.now;
    if (!me) return;
    const id = this.app.store.doc.id;
    if (me.role === 'guest' && me.phase === 'getting') {
      if (me.session && !me.session.ready && id === me.boardId) me.session.attach();
      return;                                                    // still on its way: looking at another board meanwhile is fine
    }
    if (me.phase === 'asking') { this.takeBack(); return; }
    this.finish(me, t('Another board is open now, so writing with {name} has stopped.', { name: me.peer.name }), { bye: true });
  }

  lineChanged(me, state, why) {
    if (this.now !== me) return;
    clearTimeout(me.giveUp);
    if (state === 'ended') {
      if (why === 'stopped') return;
      this.finish(me, why === 'unpaired' ? t('{name} is no longer paired with this device, so writing together has stopped.', { name: me.peer.name })
        : t('Writing with {name} has ended. The board stays here, as you both left it.', { name: me.peer.name }));
      return;
    }
    if (me.lost && state === 'open') { me.arrive = true; me.saidView = null; }      // back together: find each other again
    me.lost = state === 'lost';
    if (me.lost) me.giveUp = setTimeout(() => this.finish(me, t('{name} has been out of reach for a long time, so writing together has stopped. The board stays here.', { name: me.peer.name })), GIVE_UP_MS);
    this.show();
  }

  /** The pen has just left the board. */
  penUp() { this.now?.session?.penUp(); }

  /** Take back an invitation nobody has answered yet. */
  takeBack() {
    const me = this.now;
    if (!me || me.phase !== 'asking') return;
    this.now = null;
    this.show();
    Promise.resolve(this.net.live(me.peer, { k: 'cancel', sid: me.sid }, 5000)).catch(() => {});
  }

  /** The Stop button. */
  stop() {
    const me = this.now;
    if (!me) return;
    if (me.phase === 'asking') { this.takeBack(); return; }
    this.finish(me, t('Stopped writing with {name}. The board stays on both devices.', { name: me.peer.name }), { bye: true });
  }

  finish(me, message, { bye = false } = {}) {
    if (this.now !== me) return;
    this.now = null;
    clearTimeout(me.giveUp);
    clearInterval(me.penTimer);
    me.pen = null;
    this.clearTheirInk(me);
    // how it looked at the end goes into the file too, on both devices: either may do the inviting next time
    const noted = me.session?.ready && this.noteSeen(me.session.hashes, false, me);
    me.session?.detach();
    if (me.link) { if (bye) me.link.close({ t: 'bye' }); else me.link.end('stopped'); }
    this.show();
    if (message) this.app.toast(message, 'help', 6000);
    if (noted) this.app.persist({ force: true, gentle: true }).catch(() => {});
  }

  /** The window is closing: say so if there is still time to. */
  goodbye() {
    const me = this.now;
    if (!me) return;
    if (me.phase === 'asking') { this.takeBack(); return; }
    try { me.link?.close({ t: 'bye' }); } catch { /* it will notice */ }
  }

  /** Slide to where the other person is writing - or, before they have written anything, to what they are looking at. */
  showThem() {
    const me = this.now;
    if (!me) return;
    const b = me.pen ? { x: me.pen.x, y: me.pen.y, w: 0, h: 0 } : me.box || me.view;
    if (!b) return;
    this.slideTo(b);
    if (b !== me.view) this.theirPen(me, { x: b.x + b.w, y: b.y + b.h / 2 });       // and whose it is
  }

  /** Slide the view until a place is in the middle of it, zooming out only if it would not fit. A hand on the board stops it. */
  slideTo(b) {
    const app = this.app, sf = app.surface, cam = sf.cam, pad = 80;
    const fit = Math.min((sf.width - pad * 2) / Math.max(b.w, 1), (sf.height - pad * 2) / Math.max(b.h, 1));
    const z0 = cam.z, z1 = fit > 0 && z0 > fit ? Math.max(fit, 0.05) : z0;
    const from = cam.toWorld(sf.width / 2, sf.height / 2), to = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const put = (k) => {
      cam.z = z0 + (z1 - z0) * k;
      cam.centerOn({ x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k }, sf.width, sf.height);
      app.afterCamera();
      mark = { x: cam.x, y: cam.y, z: cam.z };
    };
    let mark = null;              // where the slide left the view (painting rounds it to whole pixels)
    const token = this._slide = {};
    // a very full board takes a moment to paint: it goes there in one step rather than stumbling along
    if (app.store.count > 4000) { put(1); return; }
    const t0 = performance.now(), MS = 380;
    const step = () => {
      if (this._slide !== token || app.gestureInFlight() || (mark && (Math.abs(mark.x - cam.x) > 1.5 || Math.abs(mark.y - cam.y) > 1.5 || mark.z !== cam.z))) return;
      const k = Math.min(1, (performance.now() - t0) / MS);
      put(1 - Math.pow(1 - k, 3));
      if (k < 1) requestAnimationFrame(step);
    };
    step();
  }

  inSight(p) { const sf = this.app.surface, s = sf.cam.toScreen(p.x, p.y); return s.x > 20 && s.y > 20 && s.x < sf.width - 20 && s.y < sf.height - 20; }

  /* ---------------- who is writing where ----------------
   *
   * The other person's name follows their pen, and stays a moment by what they
   * wrote. It is a small label over the board, moved by the compositor: the
   * board itself is never repainted for it, and nothing is added to the path
   * the ink takes - the pen's place is looked up on a slow timer, not on every
   * movement.
   */
  sayWhereMyPenIs(me) {
    const app = this.app, it = app.interaction, a = it && it.action, sf = app.surface, now = Date.now();
    if (a) { me.handAt = now; if (a.type !== 'laser') me.arrive = false; }          // busy here: nobody moves this view but me
    if (!me.session?.ready || me.phase !== 'on') return;
    const n = {};
    if (a && SHOWN.has(a.type) && it.lastMotion) {
      const p = sf.cam.toWorld(it.lastMotion.sp.x, it.lastMotion.sp.y);
      const x = Math.round(p.x), y = Math.round(p.y);
      const wet = a.type === 'draw' ? sf.wet : null, len = wet && wet.points ? wet.points.length : 0;
      const same = me.said && me.said.x === x && me.said.y === y && me.said.len === len;
      if (!same || now - me.said.at > STILL_HERE_MS) {
        n.x = x; n.y = y;
        if (len > 1) n.ink = inkOf(wet);
        me.said = { x, y, len, at: now };
      }
    } else if (!a) {
      const v = sf.cam.viewport(sf.width, sf.height), key = [v.x, v.y, v.w, v.h].map(Math.round).join();
      if (key !== me.saidView) { me.saidView = key; n.v = { x: Math.round(v.x), y: Math.round(v.y), w: Math.round(v.w), h: Math.round(v.h) }; }
    }
    if (n.x !== undefined || n.v) me.link.whisper(n);
  }

  theirPen(me, n) {
    if (this.now !== me || !n) return;
    if (n.v && [n.v.x, n.v.y, n.v.w, n.v.h].every((k) => Number.isFinite(k))) me.view = { x: n.v.x, y: n.v.y, w: n.v.w, h: n.v.h };
    if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
    const fresh = !me.pen;
    me.pen = { x: n.x, y: n.y, at: Date.now() };
    if (n.ink) this.theirInk(me, n.ink);
    /*
     * Just joined, or just back after the line dropped, and they are writing somewhere out of sight:
     * slide there, once. Never while this person is doing something, and never again after they have
     * found each other - from then on it is the button's job, or writing here would be like writing on a tray
     * that somebody keeps pulling.
     */
    if (me.arrive) {
      if (this.inSight(me.pen)) me.arrive = false;
      else if (Date.now() - (me.handAt || 0) > HANDS_OFF_MS && !this.app.gestureInFlight() && !this.app.textEditor?.el) { me.arrive = false; this.slideTo({ x: n.x, y: n.y, w: 0, h: 0 }); }
    }
    if (fresh) this.followTheirPen(me);
  }

  /** Ink on its way: the stroke they are writing right now, on a small canvas of its own above the board. */
  theirInk(me, ink) {
    const o = strokeOf(ink);
    if (!o) return;
    me.ink = { o, at: Date.now() };
    this.paintTheirInk(me);
  }

  paintTheirInk(me) {
    let c = document.getElementById('liveInk');
    if (!c) { c = h('canvas', { id: 'liveInk', 'aria-hidden': 'true' }); (document.getElementById('stage') || document.body).appendChild(c); }
    const sf = this.app.surface, cam = sf.cam, b = me.ink.o.bbox, m = (me.ink.o.width || 4) * 2 + 4, d = sf.dpr || 1;
    const p = cam.toScreen(b.x - m, b.y - m), q = cam.toScreen(b.x + b.w + m, b.y + b.h + m);
    const x = Math.max(0, Math.floor(p.x)), y = Math.max(0, Math.floor(p.y)), w = Math.min(sf.width, Math.ceil(q.x)) - x, hh = Math.min(sf.height, Math.ceil(q.y)) - y;
    if (w < 1 || hh < 1) { c.style.display = 'none'; return; }
    // only ever as big as the stroke, so painting it costs next to nothing
    const cw = Math.ceil(w * d), ch = Math.ceil(hh * d);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; c.style.width = cw / d + 'px'; c.style.height = ch / d + 'px'; }
    c.style.transform = `translate(${x}px, ${y}px)`;
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, cw, ch);
    g.setTransform(d * cam.z, 0, 0, d * cam.z, d * (cam.x - x), d * (cam.y - y));
    try { drawObject(g, me.ink.o, () => {}); } catch { me.ink = null; }
    c.style.display = me.ink ? 'block' : 'none';
  }

  clearTheirInk(me) {
    me.ink = null;
    const c = document.getElementById('liveInk');
    if (c) c.style.display = 'none';
  }

  /** Keep the label where their pen is, on this screen's view of the board, until it has been still a while. */
  followTheirPen(me) {
    let el = document.getElementById('livePen');
    if (!el) {
      el = h('div', { id: 'livePen', 'aria-hidden': 'true' }, h('span', { class: 'live-tip' }), h('span', { class: 'live-name' }));
      (document.getElementById('stage') || document.body).appendChild(el);
    }
    el.lastChild.textContent = me.peer.name;
    el.style.setProperty('--who', colourOf(me.peer.deviceId));
    let was = '', view = '';
    const step = () => {
      const on = this.now === me && me.pen && Date.now() - me.pen.at < NAME_STAYS_MS;
      if (!on) { me.pen = null; el.classList.remove('show'); this.seek?.classList.remove('away'); if (this.now === me || !this.now) this.clearTheirInk(me); return; }
      if (me.ink && Date.now() - me.ink.at > INK_GONE_MS) this.clearTheirInk(me);
      const sf = this.app.surface, look = sf.cam.x + ',' + sf.cam.y + ',' + sf.cam.z;
      if (me.ink && me.inkLook && me.inkLook !== look) this.paintTheirInk(me);
      me.inkLook = look;
      const s = sf.cam.toScreen(me.pen.x, me.pen.y);
      const at = Math.round(s.x) + ',' + Math.round(s.y);
      if (at !== was) {
        // it glides after their pen, but sticks to the board when it is this board that is being moved
        const v = sf.cam.x + ',' + sf.cam.y + ',' + sf.cam.z;
        el.classList.toggle('glide', !!was && v === view);
        view = v; was = at;
        el.style.transform = `translate(${Math.round(s.x)}px, ${Math.round(s.y)}px)`;
        el.classList.toggle('left', s.x > sf.width - 180);
        const seen = s.x > -20 && s.y > -20 && s.x < sf.width + 20 && s.y < sf.height + 20;
        el.classList.toggle('show', seen);
        this.seek?.classList.toggle('away', !seen);              // they are writing out of sight: the button says so
      }
      requestAnimationFrame(step);
    };
    step();
  }

  /* ---------------- the pill ---------------- */

  show() {
    const me = this.now;
    let el = document.getElementById('livePill');
    document.body.classList.toggle('live-on', !!me);
    if (!!me !== !!this._shown || (me && me.phase) !== this._shownPhase) {
      this._shown = !!me; this._shownPhase = me && me.phase;
      this.app.panels?.syncChanged?.();                          // the Share panel's buttons say which device it is with
    }
    if (!me) { if (el) el.classList.remove('show'); return; }
    if (!el) {
      el = h('div', { id: 'livePill', role: 'status' });
      this.dot = h('span', { class: 'live-dot', 'aria-hidden': 'true' });
      this.words = h('span', { class: 'live-words' });
      this.seek = h('button', { type: 'button', class: 'live-seek', onclick: () => this.showThem() }, h('span', { html: icon('eye', 15), style: 'display:flex' }), h('span', {}, t('Show me')));
      this.stopBtn = h('button', { type: 'button', class: 'live-stop', onclick: () => this.stop() });
      el.append(this.dot, this.words, this.seek, this.stopBtn);
      (document.getElementById('stage') || document.body).appendChild(el);
    }
    const name = me.peer.name;
    let words;
    if (me.phase === 'asking') words = t('Waiting for {name} to join…', { name });
    else if (me.lost) words = t('Reconnecting to {name}…', { name });
    else if (me.phase === 'getting') {
      const pc = me.got && me.got.count ? Math.min(99, Math.round(me.got.objects.length / me.got.count * 100)) : 0;
      words = pc ? t('Getting the board from {name}… {percent}%', { name, percent: pc }) : t('Getting the board from {name}…', { name });
    } else words = t('duoWrite with {name}', { name });
    if (this.words.textContent !== words) this.words.textContent = words;
    el.dataset.state = me.lost ? 'lost' : me.phase;
    el.style.setProperty('--who', colourOf(me.peer.deviceId));
    this.seek.hidden = me.phase !== 'on';
    this.seek.title = t('Slide to where {name} is writing', { name });
    this.seek.setAttribute('aria-label', this.seek.title);
    this.stopBtn.textContent = me.phase === 'asking' ? t('Cancel') : t('Stop');
    el.classList.add('show');
  }
}
