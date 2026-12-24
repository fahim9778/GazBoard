// LAN sync: finding other GazBoards, pairing with them, and moving a board.
//
// Deliberately has no Electron in it. It takes plain callbacks and returns
// plain promises, so two of these can be stood up inside one test process and
// talk to each other over loopback - which is how the transfer path gets tested
// without a second machine.
//
// Nothing here runs unless start() is called. An installed copy that never
// turns sync on binds no port and sends no packet.

'use strict';

const http = require('node:http');
const dgram = require('node:dgram');
const os = require('node:os');
const crypto = require('node:crypto');
const P = require('./protocol.js');

/* Discovery. A port nobody else is using, and a broadcast address rather than
 * multicast: broadcast survives more consumer routers, which is the case that
 * actually matters here. */
const DISCOVERY_PORT = 53319;

/**
 * An address a computer gave ITSELF because nothing answered.
 *
 * When a Windows adapter asks the network for an address and gets no reply, it
 * stops waiting and makes one up in the 169.254.x.x range.
 *
 * This is NOT a broken address, and it must never simply be thrown away. Two
 * laptops joined by one ethernet cable with no router between them both end up
 * here, and they can reach each other perfectly well: it is the only address
 * either of them has, and it is the whole reason the range exists.
 *
 * What it must never do is WIN. A desktop with wifi plus an unplugged network
 * port, or an idle Hyper-V or VPN adapter, has one of these sitting alongside
 * a real address that works for everybody. If the invented one is announced
 * and written down in preference to the real one, every send fails with
 * "cannot reach" while a plain ping to the real address works - which is
 * exactly the afternoon this rule was written to end.
 *
 * So: ranked last, never discarded. A real address beats it every time; when
 * it is all there is, it is used without comment.
 */
function isSelfAssigned(address) {
  return typeof address === 'string' && address.startsWith('169.254.');
}

/* The transfer port is FIXED, not ephemeral.
 *
 * Typing an address is the fallback for when discovery cannot see a device, and
 * it is only a fallback if the address is all you type. An ephemeral port would
 * mean reading a random five-digit number off the other machine's screen and
 * typing that too, which nobody would do. If the port is already taken the app
 * still starts on a random one - discovery will find it, only manual entry
 * cannot. */
const TRANSFER_PORT = 53318;
const ANNOUNCE_EVERY_MS = 3000;
const PEER_FORGOTTEN_AFTER_MS = 12000;

/* A board with a few imported pages is large; a board that claims to be 200 MB
 * is either a mistake or someone filling your disk. */
const MAX_BOARD_BYTES = 64 * 1024 * 1024;

/* An unauthenticated request gets very little room and very little patience. */
const MAX_PAIR_BYTES = 8 * 1024;
const REQUEST_TIMEOUT_MS = 30000;
/**
 * How long a send may sit waiting for an answer.
 *
 * Deliberately longer than the five minutes the receiving app gives the person
 * at the dialog, so that end times out first and replies "declined" properly,
 * rather than this end guessing from a dead socket.
 */
const SEND_TIMEOUT_MS = 5.5 * 60 * 1000;

/* Writing together (see src/js/live). An invitation waits on a person; everything after it is quick. */
const LIVE_TIMEOUT_MS = 60000;
/** Requests remembered, so that one recorded off the network cannot be played back at us. */
const LIVE_SEEN_MAX = 4096;

const json = (res, code, body) => {
  const s = Buffer.from(JSON.stringify(body));
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': s.length });
  res.end(s);
};

/** Read a request body, refusing anything over the cap without buffering it. */
function readBody(req, limit, onProgress = null) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    // How big the whole thing will be, if the sender said. Everything GazBoard
    // sends does; anything that does not simply gets no percentage.
    const total = Number(req.headers['content-length']) || 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
      if (onProgress) onProgress(size, total);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {object} opts
 * @param {string} opts.deviceId     stable across restarts
 * @param {string} opts.deviceName   what the other side shows a person
 * @param {object} opts.paired       { get(id), set(id, rec), remove(id), all() } - persistence
 * @param {Function} opts.onBoard    async ({ board, from }) => outcome string; the
 *                                   receiving side's decision. Throwing, or
 *                                   returning null, declines the transfer.
 * @param {Function} [opts.onPeers]  called when the visible device list changes
 * @param {Function} [opts.onReceiving] called as a board arrives, so the person
 *                                   on this machine can see it coming without
 *                                   anything interrupting what they are doing
 * @param {Function} [opts.onLive]   async ({ message, from }) => reply. One question from a paired
 *                                   device writing on the same board, or asking to. Its reply goes
 *                                   back sealed. Absent: this copy cannot write together.
 */
function createSyncNode(opts) {
  const {
    deviceId, deviceName, paired, onBoard, onPeers = () => {}, onReceiving = () => {}, onLive = null,
    host = '0.0.0.0', broadcast = '255.255.255.255', discoveryPort = DISCOVERY_PORT
  } = opts;

  let server = null;
  let udp = null;
  let announceTimer = null;
  let port = 0;
  let running = false;
  let discovery = false;          // did the announcement socket come up?

  const peers = new Map();          // deviceId -> { deviceId, name, address, port, seen }
  let pending = null;               // the pairing code currently on screen, if any

  /* ---------------- discovery ---------------- */

  /**
   * The addresses to put IN an announcement, best first.
   *
   * Capped, because this has to stay inside one UDP packet, and a machine with
   * a stack of virtual adapters can have a surprising number of them.
   */
  let advertCache = { at: 0, list: [] };
  function advertisedAddresses() {
    // Announcements go out every few seconds and this reads the network
    // interfaces, which is a system call. Nothing about a machine's addresses
    // changes faster than a person can plug in a cable, so a short cache costs
    // nothing and saves waking the OS twenty times a minute for the same
    // answer. Short enough that moving from wifi to a cable is still picked up
    // within a couple of announcements.
    const now = Date.now();
    if (advertCache.at && now - advertCache.at < 10000) return advertCache.list;
    let list = [];
    try {
      list = localAddresses().map((a) => a.address)
        .filter((a) => !isSelfAssigned(a))
        .slice(0, 6);
    } catch { list = []; }
    advertCache = { at: now, list };
    return list;
  }

  /*
   * An announcement says where to find this machine, not merely that it exists.
   *
   * It used to say only "I am here", leaving the listener to use the address
   * the packet ARRIVED from. That is right on a simple network and wrong on a
   * building one. A PC with a wired port that gets no address and wifi that
   * does will announce out of both; the wired broadcast reaches everything on
   * that floor's cabling carrying a useless 169.254 source, while the wifi
   * broadcast never crosses to the wired side at all. The listener therefore
   * sees exactly one announcement, from the address that cannot be dialled -
   * and there is no second, better one coming to correct it.
   *
   * Saying the addresses outright fixes that: the packet can arrive by any
   * route it likes, and what it CARRIES is what gets dialled. Older versions
   * do not send the field and are not harmed by it; a listener that finds it
   * missing falls back to the arrival address exactly as before.
   */
  function announcement() {
    return Buffer.from(JSON.stringify({
      t: 'gazboard', v: P.PROTOCOL, id: deviceId, name: deviceName, port,
      a: advertisedAddresses()
    }));
  }

  /**
   * Every address a peer might be reachable on, best first.
   *
   * The ones it named itself come before the one its packet happened to arrive
   * from, and anything a computer invented for itself comes last. Duplicates
   * are dropped so the list stays short enough to try one by one.
   */
  function candidateAddresses(msg, arrivedFrom) {
    const ok = (a) => typeof a === 'string' && /^[0-9.]{7,15}$/.test(a);
    const named = (Array.isArray(msg && msg.a) ? msg.a : []).filter(ok);
    const from = ok(arrivedFrom) ? arrivedFrom : null;

    /*
     * The address the packet CAME FROM goes first, unless it is invented.
     *
     * This ordering is the whole safety of the change. An arrival address is
     * not a guess: a packet travelled from it to here a moment ago, so it is
     * the one address we have actual evidence about. Everything that works
     * today works because of it, and it has to keep winning.
     *
     * The addresses a machine names itself are a different kind of thing -
     * useful, and unverified. A desktop with Hyper-V or WSL will happily name
     * a 172.x or 192.x switch address that looks perfect and reaches nowhere,
     * and the order os.networkInterfaces() hands them over is not meaningful.
     * Putting those ahead of the proven one would break working setups to fix
     * a broken one, which is a bad trade in any release.
     *
     * So they are the fallback, and they matter in exactly the case that
     * needed fixing: when the packet arrived from a 169.254 that nobody can
     * dial back, there is no evidence to prefer and a named address is the
     * only thing to go on.
     */
    const provenFirst = from && !isSelfAssigned(from) ? [from] : [];
    const namedReal = named.filter((a) => !isSelfAssigned(a));
    const invented = [...named, ...(from ? [from] : [])].filter(isSelfAssigned);
    return [...new Set([...provenFirst, ...namedReal, ...invented])].slice(0, 8);
  }

  function notePeer(msg, address, opts = {}) {
    if (!msg || msg.t !== 'gazboard' || msg.id === deviceId) return;
    if (msg.v !== P.PROTOCOL) return;         // a version we cannot speak to
    const before = peers.get(msg.id);
    /*
     * An address somebody TYPED outranks one that arrived by itself.
     *
     * Announcements keep coming, and a machine with two adapters sends one out
     * of each. Without this, a person types the address that works, watches it
     * connect, and a few seconds later the next broadcast quietly replaces it
     * with the other one - so the thing they fixed by hand breaks again on its
     * own, which is impossible to explain to anybody.
     */
    const pinned = opts.pinned === true;
    /*
     * Two ways an address we already have can outrank the one just arriving.
     *
     * Pinned: somebody TYPED it. Announcements keep coming, and a machine with
     * two adapters sends one out of each, so without this a person types the
     * address that works, watches it connect, and a few seconds later the next
     * broadcast quietly puts the other one back - the thing they fixed by hand
     * breaking again on its own, which is impossible to explain to anybody.
     *
     * Real over invented: a 169.254 address never displaces one that is not.
     * It is still accepted when it is the first or only thing we have heard,
     * because two laptops on one cable have nothing else to offer each other.
     */
    const candidates = pinned ? [address] : candidateAddresses(msg, address);
    const best = candidates[0] || address;
    const keepPinned = before && before.pinned && !pinned;
    const keepReal = before && before.address && !isSelfAssigned(before.address)
      && isSelfAssigned(best) && !pinned;
    const keep = keepPinned || keepReal;
    const useAddress = keep ? before.address : best;
    const usePort = keep ? before.port : msg.port;
    // Keep the rest as fallbacks, with whatever we are using at the head of
    // the queue: send() walks this list when the first one will not answer.
    const useList = [...new Set([useAddress, ...candidates])];
    peers.set(msg.id, {
      deviceId: msg.id, name: String(msg.name || 'Unknown device').slice(0, 64),
      address: useAddress, port: usePort, seen: Date.now(),
      addresses: useList,
      pinned: pinned || (before ? before.pinned === true : false)
    });
    if (!before || before.address !== useAddress || before.name !== msg.name) onPeers(list());
  }

  /**
   * Remember the address a paired computer actually reached us from.
   *
   * Discovery is one-directional in practice. A broadcast that gets through in
   * one direction does not have to get through in the other: a firewall on one
   * machine, a wifi that keeps its clients apart, two different subnets - any
   * of these leaves one computer seeing the other in its list while the other
   * sees nothing, and the one that sees nothing has no address to send to and
   * so no Send button at all.
   *
   * But a computer that just PAIRED with us, or just sent us a board, made a
   * connection to get here - and the address it came from is reachable by
   * definition, because a packet from it is what we are holding. So that gets
   * written down on the paired record, which outlives the twelve seconds a
   * discovered peer is remembered for and survives a restart for the machines
   * marked "remembered".
   *
   * Only ever called after the other end has PROVED who it is - a completed
   * pairing, or an envelope that opened with the shared key. An address on a
   * trusted record is a thing a stranger must not be able to write to.
   */
  function noteCallerAddress(req, id, theirPort) {
    const raw = req && req.socket && req.socket.remoteAddress;
    if (!raw || !id) return;
    // A dual-stack socket reports an IPv4 caller as ::ffff:192.168.0.4, which
    // nothing else in the app would know what to do with. Loopback is kept
    // rather than dropped: two copies on one machine is a real arrangement,
    // and 127.0.0.1 is the correct answer for it.
    const address = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
    const rec = paired.get(id);
    if (!rec) return;
    // They reached us from an invented address while we already hold a real
    // one for them. The real one is the better bet; theirs still works for
    // whichever cable they are on, but only for that cable.
    if (isSelfAssigned(address) && rec.lastAddress && !isSelfAssigned(rec.lastAddress)) return;
    // Their listening port, not the one they happen to be calling from - that
    // is an ephemeral number that will not be there a second later. Older
    // versions do not send it; the usual port is the right guess for them.
    const listenPort = Number(theirPort) || rec.lastPort || TRANSFER_PORT;
    if (rec.lastAddress === address && rec.lastPort === listenPort) return;
    paired.set(id, { ...rec, lastAddress: address, lastPort: listenPort });
    onPeers(list());
  }

  function forgetStalePeers() {
    const cutoff = Date.now() - PEER_FORGOTTEN_AFTER_MS;
    let dropped = false;
    for (const [id, p] of peers) if (p.seen < cutoff) { peers.delete(id); dropped = true; }
    if (dropped) onPeers(list());
  }

  /**
   * Where to shout.
   *
   * 255.255.255.255 is the "limited broadcast" address, and on a machine with
   * more than one network interface - a laptop with wifi and a docked ethernet
   * port, a PC with a VM adapter, anything with a VPN installed - the operating
   * system picks ONE interface for it, and often the wrong one. The announcement
   * then goes out somewhere nobody is listening and discovery silently finds
   * nothing, with no error to explain it.
   *
   * The reliable form is each interface's own subnet broadcast: 192.168.0.255
   * for 192.168.0.x. That is computed per interface from its address and mask,
   * and every one of them is used. The limited broadcast is kept as well, for
   * the case where a subnet one is refused.
   */
  function broadcastTargets() {
    if (broadcast !== '255.255.255.255') return [broadcast];   // a test pinning it
    const out = new Set(['255.255.255.255']);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
        const ip = a.address.split('.').map(Number);
        const mask = a.netmask.split('.').map(Number);
        if (ip.length !== 4 || mask.length !== 4) continue;
        out.add(ip.map((n, i) => (n & mask[i]) | (~mask[i] & 255)).join('.'));
      }
    }
    return [...out];
  }

  function announce() {
    if (!udp || !running) return;
    forgetStalePeers();
    const msg = announcement();
    for (const target of broadcastTargets()) {
      try { udp.send(msg, discoveryPort, target); } catch { /* that route is not up */ }
    }
  }

  /* ---------------- the server side of pairing ---------------- */

  /**
   * Open pairing and put a code on screen.
   *
   * This is a SESSION, not a single handshake. The code works for as long as
   * the window is open, and any number of devices may use it — because the
   * case that matters is a code on a projector and a room full of people, and
   * one code per student is not a feature, it is a punishment.
   *
   * `remember` is the difference between the two ways people pair:
   *   false  a class or a meeting. Paired for now, forgotten when the app
   *          closes. This is the default, because most pairings are once.
   *   true   your own devices. Kept until you remove them.
   *
   * The person who shows the code is the one whose disk is at stake, so the
   * person who shows the code is the one who chooses.
   */
  function beginPairing({ remember = false, ttlMs = P.CODE_TTL_MS } = {}) {
    pending = {
      code: P.generateCode(),
      expires: Date.now() + ttlMs,
      remember: !!remember,
      attemptsBy: new Map(),        // device id -> wrong guesses
      recentFailures: []            // timestamps, for the room-wide rate limit
    };
    return { code: pending.code, expiresAt: pending.expires, remember: pending.remember };
  }

  function cancelPairing() { pending = null; halfPaired.clear(); }

  function livePairing() {
    if (!pending) return null;
    if (Date.now() > pending.expires) { pending = null; return null; }
    return pending;
  }

  /**
   * Has this device used up its guesses, or is the room being ground through?
   *
   * Counting per device rather than in total matters in a classroom: one
   * student fumbling the code must not lock everybody else out. The room-wide
   * limit is a rate, not a total, for the same reason — it slows a machine down
   * without ever closing the door on people.
   */
  function guessingRefused(active, who) {
    if ((active.attemptsBy.get(who) || 0) >= P.CODE_MAX_ATTEMPTS) return 'too many attempts from that device';
    const minuteAgo = Date.now() - 60000;
    active.recentFailures = active.recentFailures.filter((t) => t > minuteAgo);
    if (active.recentFailures.length >= P.ROOM_FAILURES_PER_MINUTE) return 'too many wrong codes just now - wait a moment';
    return null;
  }

  function noteWrongGuess(active, who) {
    active.attemptsBy.set(who, (active.attemptsBy.get(who) || 0) + 1);
    active.recentFailures.push(Date.now());
  }

  /*
   * Pairing is two round trips, and the order is the security.
   *
   *   hello    initiator sends its half; responder answers with its half.
   *            Nothing is proved and nothing is stored yet.
   *   confirm  initiator proves it knows the code; ONLY THEN does the
   *            responder prove it too, and only then does either side keep a key.
   *
   * The initiator proving first is what stops an attacker harvesting a MAC over
   * the code and grinding it offline: without the code, it never sees one. The
   * code's whole value is during the five minutes it is on screen, and an
   * attacker gets CODE_MAX_ATTEMPTS online guesses inside that window.
   */
  const halfPaired = new Map();      // initiator deviceId -> { keys, them, at }

  function sweepHalfPaired() {
    const cutoff = Date.now() - P.CODE_TTL_MS;
    for (const [id, h] of halfPaired) if (h.at < cutoff) halfPaired.delete(id);
  }

  async function handleHello(req, res) {
    if (!livePairing()) return json(res, 409, { error: 'no pairing in progress' });
    sweepHalfPaired();

    let body;
    try { body = JSON.parse((await readBody(req, MAX_PAIR_BYTES)).toString()); }
    catch { return json(res, 400, { error: 'bad request' }); }
    if (body.v !== P.PROTOCOL) return json(res, 400, { error: 'version mismatch' });
    if (!body.deviceId || !body.publicKey) return json(res, 400, { error: 'bad request' });

    const keys = P.createPairingKeys();
    halfPaired.set(String(body.deviceId), {
      keys,
      them: { deviceId: String(body.deviceId), publicKey: String(body.publicKey) },
      name: String(body.name || 'Unknown device').slice(0, 64),
      // What they listen on, so we can call them back later even if their
      // announcements never reach us. Absent from older versions, and the
      // usual port is the right guess for those.
      port: Number(body.port) || 0,
      at: Date.now()
    });
    return json(res, 200, { v: P.PROTOCOL, deviceId, name: deviceName, publicKey: keys.publicKey });
  }

  async function handleConfirm(req, res) {
    const active = livePairing();
    if (!active) return json(res, 409, { error: 'no pairing in progress' });

    let body;
    try { body = JSON.parse((await readBody(req, MAX_PAIR_BYTES)).toString()); }
    catch { return json(res, 400, { error: 'bad request' }); }

    const half = body.deviceId && halfPaired.get(String(body.deviceId));
    if (!half) return json(res, 409, { error: 'start again' });

    const us = { deviceId, publicKey: half.keys.publicKey };
    const who = half.them.deviceId;

    const barred = guessingRefused(active, who);
    if (barred) return json(res, 429, { error: barred, attemptsLeft: 0 });

    if (!P.confirmationMatches(P.confirmation(active.code, half.them, us, 'initiator'), body.confirm)) {
      noteWrongGuess(active, who);
      const left = Math.max(0, P.CODE_MAX_ATTEMPTS - (active.attemptsBy.get(who) || 0));
      return json(res, 403, { error: 'wrong code', attemptsLeft: left });
    }

    const key = P.deriveDeviceKey(half.keys.privateKey, half.them.publicKey, half.them, us);
    paired.set(who, {
      deviceId: who, name: half.name,
      key: key.toString('base64'), pairedAt: Date.now(),
      // The store keeps remembered devices on disk and session ones only in
      // memory, so closing the app is what forgets a classroom.
      remember: active.remember
    });
    // They proved they knew the code, so where they called from is worth
    // keeping - it may be the only address this machine ever learns for them.
    noteCallerAddress(req, who, half.port);
    halfPaired.delete(who);
    // The session stays open. Others in the room still have to pair.

    return json(res, 200, {
      v: P.PROTOCOL, deviceId, name: deviceName,
      confirm: P.confirmation(active.code, half.them, us, 'responder'),
      fingerprint: P.fingerprint(key),
      remembered: active.remember
    });
  }

  /* ---------------- the server side of a transfer ---------------- */

  async function handleSend(req, res) {
    /*
     * Who is sending, before a byte of the board has been read.
     *
     * The board itself is sealed - its name lives inside the encrypted part and
     * cannot be known until the whole thing has arrived and opened. The SENDER
     * can be named at once, because the pairing record is already here and the
     * device id rides on the outside of the envelope. So the person watching
     * sees "Rahim's PC is sending you a board" straight away, and which board
     * it is a moment later.
     *
     * The name is deliberately NOT put on the wire alongside the envelope: the
     * outside of an envelope is readable by anything on the network, and the
     * title of a board is nobody else's business.
     */
    /*
     * Naming the sender before the envelope has opened.
     *
     * Three goes at it, best first, because "Another computer" on the badge is
     * barely better than no badge - the whole point is knowing who is about to
     * drop a board on you mid-lesson.
     *
     * 1. The id in the header. Only versions from this release send it.
     * 2. The address the connection came from, matched against the paired
     *    records. This is what saves a mixed staffroom: a colleague still on
     *    an older build sends no header at all, and their machine is still
     *    named here because it was named when it paired.
     * 3. Give up and say so.
     *
     * Whichever way it goes, the name is read from OUR pairing record - never
     * from anything the sender put on the wire. A stranger cannot make the
     * badge say whatever they like.
     */
    const claimed = String(req.headers['x-gazboard-from'] || '').slice(0, 64);
    const callerIp = (() => {
      const raw = req && req.socket && req.socket.remoteAddress;
      if (!raw) return null;
      return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
    })();
    const known = (claimed && paired.get(claimed))
      || (callerIp && paired.all().find((r) => r.lastAddress === callerIp))
      || null;
    // A machine announcing itself right now is telling us its CURRENT name;
    // the pairing record only knows the name it had when it paired. Prefer the
    // live one for the badge - it is only a label, and the authenticated name
    // in the envelope corrects it a moment later either way.
    const live = known && peers.get(known.deviceId);
    let senderName = (live && live.name) || (known && known.name) || 'Another computer';
    const transferId = 'rx-' + Math.random().toString(36).slice(2, 9);
    let lastAt = 0, lastPct = -1;
    const report = (got, total) => {
      if (!total) return;
      const pct = Math.min(99, Math.round((got / total) * 100));
      const now = Date.now();
      // Throttled hard. This fires per network chunk - hundreds of times for a
      // board carrying slides - and somebody may be mid-sentence on the board
      // while it arrives. Four times a second, and only when the number moved.
      if (pct === lastPct || now - lastAt < 250) return;
      // Nobody we recognise: stay quiet. Otherwise anything that can reach
      // this port could make somebody's board chime and flash mid-lesson,
      // which is a doorbell for strangers.
      if (!known) return;
      lastAt = now; lastPct = pct;
      onReceiving({ id: transferId, deviceId: (known && known.deviceId) || claimed || null,
        name: senderName, percent: pct, bytes: total });
    };
    const done = (state, extra = {}) => {
      // Same rule as report(): a caller we cannot place gets no badge at all,
      // not even to say it failed. `rec` below is the proof of who they are,
      // and by then `known` has been settled.
      if (!known && state !== 'arrived') return;
      onReceiving({ id: transferId, deviceId: (known && known.deviceId) || claimed || null,
        name: senderName, percent: 100, state, ...extra });
    };

    /*
     * Turned away at the door, rather than after the board has been read.
     *
     * A sender that names itself and is NOT on this machine's paired list gets
     * nothing: no board read into memory, no ring on screen, no chime. This is
     * what a device that was forgotten while it was switched off looks like -
     * it never got the message, so it still shows a Send button and finds out
     * by trying - and it is also what a stranger on the network looks like.
     *
     * Both were previously allowed to push a whole board up before being told
     * no, which is tens of megabytes of somebody else's memory for the asking.
     * A sender that names nobody is still read, because a version from before
     * this release names nobody and is perfectly welcome.
     */
    if (claimed && !known) {
      return json(res, 401, { error: 'not paired' });
    }

    let envelope;
    try {
      envelope = JSON.parse((await readBody(req, MAX_BOARD_BYTES, report)).toString());
    } catch (e) {
      done('failed');
      return json(res, e.message === 'too large' ? 413 : 400, { error: e.message || 'bad request' });
    }

    const from = envelope?.aad?.from;
    const rec = from && paired.get(from);
    // An unpaired sender is told nothing beyond "no". Whether a given device id
    // is known here is not something a stranger gets to probe for.
    if (!rec) { done('failed'); return json(res, 401, { error: 'not paired' }); }

    const plain = P.open(Buffer.from(rec.key, 'base64'), envelope);
    if (!plain) { done('failed'); return json(res, 401, { error: 'not paired' }); }
    // The envelope opened, so this really is them: keep their address current.
    noteCallerAddress(req, from, envelope?.aad?.port);

    /*
     * ...and their name, which may have changed since the day they paired.
     * Only now, because only now is it proven: the aad is signed with the
     * board, so a name that arrives here cannot have been put there by anyone
     * without the shared key.
     */
    const sentName = String(envelope?.aad?.name || '').slice(0, 64).trim();
    if (sentName && sentName !== rec.name) {
      paired.set(from, { ...paired.get(from), name: sentName });
      rec.name = sentName;
      onPeers(list());
    }

    let board;
    try { board = JSON.parse(plain.toString()); } catch { done('failed'); return json(res, 400, { error: 'bad board' }); }

    /*
     * The envelope opened, so now we know exactly who this is - no guessing.
     * If the guess above was wrong, or was the "Another computer" shrug, this
     * is where it gets put right, alongside the board's own name.
     */
    senderName = sentName || rec.name || senderName;
    done('arrived', { board: String(board && board.name || '').slice(0, 80) });
    try {
      const outcome = await onBoard({ board, from: { deviceId: from, name: rec.name } });
      if (!outcome) return json(res, 200, { accepted: false, outcome: 'declined' });
      return json(res, 200, { accepted: true, outcome });
    } catch {
      return json(res, 200, { accepted: false, outcome: 'declined' });
    }
  }

  /* ---------------- writing together ----------------
   *
   * One sealed question, one sealed answer. What they say is the page's
   * business (src/js/live/link.js); this only makes sure that both really come
   * from the paired device, that nobody on the network can read them, and that
   * a recording of one cannot be used again.
   */
  const liveSeen = new Set();
  const liveRoute = new Map();       // deviceId -> the address that answered last

  async function handleLive(req, res) {
    if (!onLive) return json(res, 404, { error: 'not found' });
    const claimed = String(req.headers['x-gazboard-from'] || '').slice(0, 64);
    // turned away at the door, before anything of any size has been read (see handleSend)
    if (!claimed || !paired.get(claimed)) return json(res, 401, { error: 'not paired' });
    let envelope;
    try { envelope = JSON.parse((await readBody(req, MAX_BOARD_BYTES)).toString()); }
    catch (e) { return json(res, e.message === 'too large' ? 413 : 400, { error: 'bad request' }); }
    const from = envelope?.aad?.from, rec = from === claimed && paired.get(from);
    const key = rec && Buffer.from(rec.key, 'base64');
    const plain = key && envelope.aad.kind === 'live' ? P.open(key, envelope) : null;
    if (!plain) return json(res, 401, { error: 'not paired' });
    const token = `${from}:${envelope.iv}`;
    if (liveSeen.has(token)) return json(res, 409, { error: 'already answered' });
    liveSeen.add(token);
    if (liveSeen.size > LIVE_SEEN_MAX) liveSeen.delete(liveSeen.values().next().value);
    noteCallerAddress(req, from, envelope.aad.port);
    let message;
    try { message = JSON.parse(plain.toString()); } catch { return json(res, 400, { error: 'bad request' }); }
    let gone = false;
    res.on('close', () => { gone = true; });
    let reply = null;
    try { reply = await onLive({ message, from: { deviceId: from, name: String(envelope.aad.name || rec.name || '').slice(0, 64) || rec.name } }); }
    catch { reply = null; }
    if (gone) return undefined;
    // Nobody on this screen to answer (a page still loading, a phone in a pocket): that is "not now", and
    // the other side asks again. "There is no such session" is a real answer, and only the page gives it.
    if (!reply) return json(res, 503, { error: 'not answering just now' });
    // which question this answers is part of the seal, so an old answer cannot be passed off as a new one
    return json(res, 200, P.seal(key, { from: deviceId, kind: 'live-reply', v: P.PROTOCOL, re: envelope.iv },
      Buffer.from(JSON.stringify(reply))));
  }

  /**
   * Ask a paired device one question and get its answer. Throws when it could not be asked;
   * `final` on the error says asking again is pointless ('unpaired' or 'old').
   */
  async function live(peer, message, timeoutMs = LIVE_TIMEOUT_MS) {
    const rec = paired.get(peer.deviceId);
    if (!rec) throw Object.assign(new Error('not paired with that device'), { final: 'unpaired' });
    let route = liveRoute.get(peer.deviceId);
    if (!route) {
      const known = peers.get(peer.deviceId) || peer;
      route = await bestAddress({ ...peer, address: known.address || peer.address || rec.lastAddress, addresses: known.addresses || peer.addresses,
        port: known.port || peer.port || rec.lastPort || TRANSFER_PORT }, rec.lastAddress ? [rec.lastAddress] : []);
      if (!route.address) throw new Error('there is no address for that computer yet');
      liveRoute.set(peer.deviceId, route);
    }
    const key = Buffer.from(rec.key, 'base64');
    const envelope = P.seal(key, { from: deviceId, kind: 'live', v: P.PROTOCOL, port, name: deviceName }, Buffer.from(JSON.stringify(message)));
    let reply;
    try { reply = await post(route, '/live', envelope, { timeoutMs }); }
    catch (e) { liveRoute.delete(peer.deviceId); throw e; }        // it may be somewhere else by now
    if (reply.status === 401) throw Object.assign(new Error('that computer has forgotten this one'), { final: 'unpaired' });
    if (reply.status === 404) throw Object.assign(new Error('that computer has an older GazBoard'), { final: 'old' });
    if (!reply.ok) throw new Error(reply.body?.error || 'the other device could not answer');
    const aad = reply.body && reply.body.aad;
    const plain = aad && aad.from === peer.deviceId && aad.kind === 'live-reply' && aad.re === envelope.iv ? P.open(key, reply.body) : null;
    if (!plain) throw new Error('the answer did not come from that computer');
    return JSON.parse(plain.toString());
  }

  /* ---------------- the client side ---------------- */

  /** Pair with a peer using the code it is showing. Resolves to the paired record. */
  async function pairWith(peer, code) {
    // Same reason as in send(): the address it announced may not be the one
    // that answers, and pairing is where somebody first finds that out.
    peer = await bestAddress(peer);
    const keys = P.createPairingKeys();
    const us = { deviceId, publicKey: keys.publicKey };

    const hello = await post(peer, '/pair/hello',
      { v: P.PROTOCOL, deviceId, name: deviceName, publicKey: keys.publicKey, port });
    if (!hello.ok) throw new Error(hello.body?.error || 'the other device is not expecting a pairing');

    const them = { deviceId: String(hello.body.deviceId), publicKey: String(hello.body.publicKey) };
    if (!them.deviceId || !them.publicKey) throw new Error('the other device answered oddly');

    // Prove first. Only after this does the other end prove anything back, so a
    // wrong code never earns a MAC that could be attacked at leisure.
    const done = await post(peer, '/pair/confirm', {
      v: P.PROTOCOL, deviceId,
      confirm: P.confirmation(code, us, them, 'initiator')
    });
    if (!done.ok) {
      const left = done.body?.attemptsLeft;
      throw new Error(done.body?.error === 'wrong code'
        ? `that code did not match${typeof left === 'number' ? ` - ${left} attempt${left === 1 ? '' : 's'} left` : ''}`
        : (done.body?.error || 'pairing failed'));
    }

    if (!P.confirmationMatches(P.confirmation(code, us, them, 'responder'), done.body.confirm)) {
      throw new Error('the other device did not prove it knew the code');
    }

    const key = P.deriveDeviceKey(keys.privateKey, them.publicKey, us, them);
    const rec = {
      deviceId: them.deviceId,
      name: String(done.body.name || hello.body.name || peer.name || 'Unknown device').slice(0, 64),
      key: key.toString('base64'),
      pairedAt: Date.now(),
      // Mirror what the far end decided, so both machines forget at the same time.
      remember: !!done.body.remembered
    };
    // We reached them at this address a moment ago, so it is worth keeping for
    // the next time - discovery may never show them to us at all.
    if (peer.address) { rec.lastAddress = peer.address; rec.lastPort = peer.port || TRANSFER_PORT; }
    paired.set(rec.deviceId, rec);
    return { ...rec, fingerprint: P.fingerprint(key) };
  }

  /** A quiet knock on one address. True if a GazBoard answered. */
  function knock(address, addrPort, timeoutMs = 1500) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      let req;
      try {
        req = http.request({ host: address, port: addrPort, path: '/ping', method: 'GET',
          timeout: timeoutMs }, (res) => {
          res.resume();                       // drain, we only wanted the answer
          finish(res.statusCode >= 200 && res.statusCode < 300);
        });
      } catch { finish(false); return; }
      req.on('timeout', () => { try { req.destroy(); } catch {} finish(false); });
      req.on('error', () => finish(false));
      req.end();
    });
  }

  /**
   * Of everything we know about a peer, the address that actually answers.
   *
   * Ranking an address list is a guess, and some of the guesses look perfect
   * and are hopeless. A Hyper-V or WSL switch gives its host a 172.x or 192.x
   * address that passes every test for a real one and is reachable from
   * precisely nowhere; a wired port with no DHCP gives out a 169.254 that at
   * least announces what it is. Rather than reason harder about which is
   * which, this asks all of them at once and believes whichever replies.
   *
   * One round trip on a local network, run only when a person has actually
   * asked to pair or to send, and only when there is more than one to choose
   * between. When nothing answers the original choice is returned untouched,
   * so the attempt that follows produces the real error rather than a vaguer
   * one invented here.
   */
  async function bestAddress(peer, extra = []) {
    const addrPort = peer.port || TRANSFER_PORT;
    const known = [peer.address, ...(peer.addresses || []), ...extra]
      .filter((a) => typeof a === 'string' && a);
    const list = [...new Set(known)];
    if (list.length < 2) return peer.address ? peer : { ...peer, address: list[0] || peer.address };
    const answered = await Promise.all(list.map((a) => knock(a, addrPort)));
    const winner = list.find((_, i) => answered[i]);
    return winner ? { ...peer, address: winner, port: addrPort } : peer;
  }

  /** Send one board to a paired peer. Resolves to what the other end decided. */
  async function send(peer, board, onProgress = null) {
    const rec = paired.get(peer.deviceId);
    if (!rec) throw new Error('not paired with that device');
    /*
     * A peer that is not announcing itself right now still has an address, if
     * it ever reached this machine: the one written down when it paired or
     * last sent something. Using it is how "Send" works at all on a network
     * where the announcements only travel one way.
     */
    if (!peer.address && rec.lastAddress) {
      peer = { ...peer, address: rec.lastAddress, port: rec.lastPort || TRANSFER_PORT };
    }
    if (!peer.address) {
      throw new Error(`${rec.name || 'that computer'} has not been seen on this network yet, so there `
        + 'is no address to send to. Open sharing there, or add it by address.');
    }
    // The address it announced may not be the one that answers. Ask first,
    // before a whole board goes down a route that was never going to work.
    peer = await bestAddress(peer, rec.lastAddress ? [rec.lastAddress] : []);
    const payload = Buffer.from(JSON.stringify(board));
    if (payload.length > MAX_BOARD_BYTES) throw new Error('board is too large to send');

    /*
     * The sender's name travels with the board, inside the envelope.
     *
     * A pairing record keeps the name the other machine had ON THE DAY IT
     * PAIRED. Rename that computer six months later and every machine that
     * knows it carries on calling it DESKTOP-27V8MQP forever - which is what
     * ended up on the arrival badge while the device list showed the new name
     * beside it, because the list reads live announcements and the record does
     * not.
     *
     * This goes in the envelope's aad rather than a header. The aad is signed
     * along with the board - change one byte of it and the whole thing fails
     * to open - so a name arriving this way is as trustworthy as the board
     * itself, and nobody on the network can rename somebody else's computer on
     * your screen. It is not secret either way: names go out in announcements
     * several times a minute already.
     */
    const envelope = P.seal(Buffer.from(rec.key, 'base64'),
      { from: deviceId, kind: 'board', v: P.PROTOCOL, port, name: deviceName }, payload);

    /*
     * This one waits on a PERSON, so it cannot share the ordinary timeout.
     *
     * Node's socket timeout is an idle timer, and once the body is sent the
     * socket goes quiet while somebody on the other machine looks at the
     * "do you want this board?" dialog. At 30 seconds that meant anyone who
     * paused to think was told the transfer had failed - while the receiving
     * end went right on accepting it and saving the board. Two machines, two
     * different stories about the same transfer, and the one that lost was
     * the one holding the original.
     *
     * The far end gives up after five minutes and answers "declined", so this
     * waits slightly longer and lets that be the thing that decides.
     */
    const reply = await post(peer, '/send', envelope,
      { timeoutMs: SEND_TIMEOUT_MS, onProgress });

    /*
     * "Not paired" from a device we think we ARE paired with means they
     * forgot us while we were away - unpaired on their side with this machine
     * off or on another network, so the message never arrived.
     *
     * Believing them is the only sensible move. Keeping the record would leave
     * a device listed as paired that can never be sent to again, and every
     * later attempt would fail the same way with the same confusing words.
     */
    if (reply.status === 401) {
      paired.remove(peer.deviceId);
      onPeers(list());
      throw new Error(`${rec.name || 'that computer'} has forgotten this one - pair again to send to it`);
    }
    if (!reply.ok) throw new Error(reply.body?.error || 'the other device refused it');
    return reply.body;                          // { accepted, outcome }
  }

  /* ---------------- plumbing ---------------- */

  /**
   * @param {object} opts
   * @param {number} opts.timeoutMs  how long the socket may sit idle
   * @param {Function} opts.onProgress  (sent, total) while the body goes out
   */
  /**
   * Turn a network error code into something a person can act on.
   *
   * Node's own words are for programmers: "connect ENETUNREACH 10.0.5.12:53318"
   * told a teacher standing in a classroom precisely nothing. Each of these
   * codes means something specific and different about what to try next, so
   * each gets its own sentence rather than one shrug for all of them.
   */
  function plainNetworkError(e, address, addrPort) {
    const where = address ? `${address}${addrPort ? ':' + addrPort : ''}` : 'that computer';
    switch (e && e.code) {
      case 'ENETUNREACH':
      case 'EHOSTUNREACH':
      case 'EHOSTDOWN':
        // The operating system did not even try: it has no route there. Almost
        // always two different networks - a guest wifi and a cabled one, or a
        // VPN - rather than anything wrong with either GazBoard.
        return `cannot reach ${where} from this computer. That address is on a `
          + 'different network from this one, or something in between is blocking the way. '
          + 'Check that both computers show addresses starting with the same numbers.';
      case 'ECONNREFUSED':
        // Something answered, and said no. The machine is up; GazBoard is not.
        return `nothing is listening at ${where}. GazBoard is probably closed on that `
          + 'computer, or sharing is switched off there.';
      case 'ETIMEDOUT':
        // Packets went out and nothing came back. Silence is what a firewall
        // does; a refusal is what a computer does.
        return `no answer from ${where}. That computer's firewall is most likely dropping `
          + 'the connection - open GazBoard there and check the sharing section for a firewall warning.';
      case 'ECONNRESET':
        return `${where} cut the connection off part way through.`;
      case 'EAI_AGAIN':
      case 'ENOTFOUND':
        return `cannot find ${where}.`;
      default:
        return (e && e.message) || 'could not reach that computer';
    }
  }

  function post(peer, path, body, { timeoutMs = REQUEST_TIMEOUT_MS, onProgress = null } = {}) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body));
      const req = http.request({
        host: peer.address, port: peer.port, path, method: 'POST',
        // Our device id, so the far end can name us on its progress indicator
        // before it has read enough of the board to open the envelope. Only an
        // id - the pairing record on that machine turns it into a name, and a
        // stranger's id matches nothing there.
        headers: { 'content-type': 'application/json', 'content-length': data.length,
          'x-gazboard-from': deviceId },
        timeout: timeoutMs
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not json */ }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: parsed });
        });
      });
      req.on('timeout', () => { req.destroy(new Error('the other device did not answer')); });
      // Everything above this line knows about addresses and ports. Nothing
      // above the caller does, so the translation belongs here.
      req.on('error', (e) => reject(
        e && e.code ? Object.assign(new Error(plainNetworkError(e, peer.address, peer.port)), { code: e.code }) : e));

      if (!onProgress) { req.end(data); return; }

      /*
       * Written in pieces so there is something honest to report.
       *
       * A board carrying imported pages goes on the wire at roughly 1.8x the
       * size of the pictures on it - the data: URLs are base64 once, and the
       * sealed envelope is base64 again - so tens of megabytes is ordinary and
       * a slow wifi makes it a real wait. Sending it as one buffer gives the
       * person nothing to look at but a toast that has already faded.
       */
      const CHUNK = 256 * 1024;
      let sent = 0;
      const pump = () => {
        while (sent < data.length) {
          const end = Math.min(sent + CHUNK, data.length);
          const more = req.write(data.subarray(sent, end));
          sent = end;
          try { onProgress(sent, data.length); } catch { /* never the caller's fault */ }
          if (!more) { req.once('drain', pump); return; }   // let the socket catch up
        }
        req.end();
      };
      pump();
    });
  }

  /* ---------------- lifecycle ---------------- */

  function list() {
    return [...peers.values()]
      .map((p) => {
        const rec = paired.get(p.deviceId);
        return {
          deviceId: p.deviceId, name: p.name, address: p.address, port: p.port,
          addresses: p.addresses || (p.address ? [p.address] : []),
          paired: !!rec,
          fingerprint: rec ? P.fingerprint(Buffer.from(rec.key, 'base64')) : null
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async function start() {
    if (running) return { port };
    running = true;

    server = http.createServer((req, res) => {
      res.setHeader('cache-control', 'no-store');
      if (req.method === 'GET' && req.url === '/ping') {
        return json(res, 200, { v: P.PROTOCOL, deviceId, name: deviceName });
      }
      if (req.method === 'POST' && req.url === '/pair/hello') return handleHello(req, res).catch(() => json(res, 400, { error: 'bad request' }));
      if (req.method === 'POST' && req.url === '/pair/confirm') return handleConfirm(req, res).catch(() => json(res, 400, { error: 'bad request' }));
      if (req.method === 'POST' && req.url === '/send') return handleSend(req, res).catch(() => json(res, 400, { error: 'bad request' }));
      if (req.method === 'POST' && req.url === '/live') return handleLive(req, res).catch(() => { try { json(res, 400, { error: 'bad request' }); } catch { /* already gone */ } });
      if (req.method === 'POST' && req.url === '/paired') return handleStillPaired(req, res).catch(() => json(res, 200, { paired: false }));
      if (req.method === 'POST' && req.url === '/unpair') return handleUnpair(req, res).catch(() => json(res, 400, { error: 'bad request' }));
      return json(res, 404, { error: 'not found' });
    });
    server.on('error', () => { /* a port that will not bind is not a crash */ });

    // Preferred port first; anything already using it means we take what we can
    // get and rely on discovery, rather than refusing to start.
    await new Promise((resolve) => {
      const fallback = () => {
        server.removeAllListeners('error');
        server.on('error', () => {});
        server.listen(0, host, resolve);
      };
      server.once('error', fallback);
      server.listen(TRANSFER_PORT, host, () => { server.removeAllListeners('error'); server.on('error', () => {}); resolve(); });
    });
    port = server.address().port;

    udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('message', (buf, rinfo) => {
      let msg = null;
      try { msg = JSON.parse(buf.toString()); } catch { return; }
      notePeer(msg, rinfo.address);
    });
    /*
     * Discovery is a convenience; the transfer port is the feature.
     *
     * 53319 sits in the range operating systems hand out for short-lived
     * outgoing sockets, so another program CAN be holding it - rarely, but it
     * is not ours by right and nothing guarantees it is free. reuseAddr covers
     * most of that, and when it does not, the only correct outcome is to carry
     * on without discovery: boards travel over TCP, and "add a computer by
     * address" needs no announcements at all.
     *
     * What must never happen is what used to: bind() only calls back on
     * SUCCESS, so a refused bind left this promise pending for ever and
     * start() simply never returned. The window then sat on "Starting…"
     * with no error anywhere, which is the worst failure in the file - the
     * app was not broken, it was waiting, and nothing said so.
     */
    discovery = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      udp.once('error', () => done(false));
      // A bind that neither succeeds nor errors is not a state anyone should
      // have to sit through either.
      const guard = setTimeout(() => done(false), 4000);
      if (guard.unref) guard.unref();
      try {
        udp.bind(discoveryPort, () => {
          clearTimeout(guard);
          try { udp.setBroadcast(true); } catch { /* not permitted here */ }
          done(true);
        });
      } catch { clearTimeout(guard); done(false); }
    });
    // From here on a UDP error is just a packet that did not go anywhere.
    udp.on('error', () => { /* no route for a broadcast; by address still works */ });

    if (discovery) {
      announce();
      announceTimer = setInterval(announce, ANNOUNCE_EVERY_MS);
      if (announceTimer.unref) announceTimer.unref();
    } else {
      try { udp.close(); } catch {}
      udp = null;
    }
    return { port, discovery };
  }

  async function stop() {
    endSession();                 // a pairing "just for now" does not survive a close
    running = false;
    if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
    if (udp) { try { udp.close(); } catch {} udp = null; }
    if (server) {
      // a question from somebody writing together may be held open for seconds: it gets a moment, not a veto
      const cut = setTimeout(() => { try { server.closeAllConnections(); } catch { /* an older Node */ } }, 700);
      await new Promise((resolve) => server.close(resolve));
      clearTimeout(cut);
      liveRoute.clear();
      server = null;
    }
    discovery = false;
    peers.clear();
    pending = null;
    halfPaired.clear();
    port = 0;
  }

  /** Add a device by address when discovery cannot see it. */
  async function addByAddress(address, addrPort = TRANSFER_PORT) {
    const reply = await new Promise((resolve, reject) => {
      const req = http.request({ host: address, port: addrPort, path: '/ping', method: 'GET', timeout: 5000 },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(new Error('not a GazBoard')); } });
        });
      req.on('timeout', () => req.destroy(new Error('no answer from that address')));
      // Node's own wording here is for programmers, not for someone standing at
      // a laptop wondering why nothing happened.
      req.on('error', (e) => reject(new Error(plainNetworkError(e, address, addrPort))));
      req.end();
    });
    if (reply.v !== P.PROTOCOL || !reply.deviceId) throw new Error('not a GazBoard');
    notePeer({ t: 'gazboard', v: reply.v, id: reply.deviceId, name: reply.name, port: addrPort },
      address, { pinned: true });
    return list().find((p) => p.deviceId === reply.deviceId);
  }

  /**
   * Forget one device, and tell it so.
   *
   * Pairing is a fact two machines hold between them, so forgetting has to
   * travel. Dropping it on one side only left the other still showing "paired"
   * with a Send button that could only ever fail - and the failure would say
   * "not paired" about a device its own screen insisted was paired.
   *
   * The order matters. This end forgets FIRST and unconditionally: a machine
   * that is switched off, or on another network, must never be able to keep
   * itself in somebody's trusted list by being unreachable. Telling them is
   * best effort on top of that, and its failure changes nothing here.
   *
   * The message is sealed with the key the two of them share, which is what
   * stops a stranger on the wifi from unpairing people for sport.
   */
  async function unpair(id) {
    const rec = paired.get(id);
    paired.remove(id);
    if (!rec) return false;

    const peer = peers.get(id);
    if (!peer) return false;                 // not on the network right now
    try {
      const envelope = P.seal(Buffer.from(rec.key, 'base64'),
        { from: deviceId, kind: 'unpair', v: P.PROTOCOL }, Buffer.from(deviceId));
      await post(peer, '/unpair', envelope, { timeoutMs: 5000 });
      onPeers(list());
      return true;
    } catch {
      // They find out the next time they try to send: see send().
      return false;
    }
  }

  /**
   * "Are we still paired?" - asked by somebody who can prove they were.
   *
   * Forgetting only travels to a machine that is listening. Forget a desktop
   * while it is switched off and it never hears; it opens the next morning
   * still showing a Send button, and the only way it found out was to send a
   * whole board and be turned away. Twice, in front of somebody trying to
   * teach.
   *
   * This lets it ask instead. The question has to be answered carefully: "do
   * you know device X" is not something a stranger gets to ask about anybody,
   * so the only way to get `true` is to send an envelope sealed with the key
   * the two machines share. Everyone else - wrong key, no key, an id nobody
   * has heard of - gets the same `false`, which tells them nothing they did
   * not already know about themselves.
   */
  async function handleStillPaired(req, res) {
    let envelope;
    try { envelope = JSON.parse((await readBody(req, MAX_PAIR_BYTES)).toString()); }
    catch { return json(res, 200, { paired: false }); }
    const from = envelope?.aad?.from;
    const rec = from && paired.get(from);
    if (!rec) return json(res, 200, { paired: false });
    const plain = P.open(Buffer.from(rec.key, 'base64'), envelope);
    // The envelope opened, so this is them and the pairing is real on this side.
    if (!plain || plain.toString() !== from) return json(res, 200, { paired: false });
    noteCallerAddress(req, from, envelope?.aad?.port);
    return json(res, 200, { paired: true });
  }

  /**
   * Ask a peer whether they still have us.
   *
   * Three answers, and the difference matters. `true` and `false` are them
   * speaking. `null` is "could not ask" - they are off, or they are an older
   * version with no such endpoint - and must never be read as a no, or every
   * older machine on the network would look unpaired.
   */
  async function stillPaired(peer) {
    const rec = paired.get(peer.deviceId);
    if (!rec) return false;
    try {
      const envelope = P.seal(Buffer.from(rec.key, 'base64'),
        { from: deviceId, kind: 'still-paired', v: P.PROTOCOL, port }, Buffer.from(deviceId));
      const reply = await post(await bestAddress(peer), '/paired', envelope, { timeoutMs: 4000 });
      if (!reply.ok || !reply.body || typeof reply.body.paired !== 'boolean') return null;
      if (reply.body.paired === false) {
        // They have forgotten us. Believing them now saves somebody finding
        // out by sending a lesson's worth of board at a machine that will
        // refuse it.
        paired.remove(peer.deviceId);
        onPeers(list());
        return false;
      }
      return true;
    } catch { return null; }
  }

  /**
   * The other end has forgotten us.
   *
   * Authenticated by the shared key - an envelope that will not open is simply
   * ignored, and the reply is the same either way so nothing about who is or is
   * not paired here leaks to whoever asked.
   */
  async function handleUnpair(req, res) {
    let envelope;
    try { envelope = JSON.parse((await readBody(req, 64 * 1024)).toString()); }
    catch { return json(res, 400, { error: 'bad request' }); }

    const from = envelope?.aad?.from;
    const rec = from && paired.get(from);
    if (rec) {
      const plain = P.open(Buffer.from(rec.key, 'base64'), envelope);
      if (plain && plain.toString() === from) {
        paired.remove(from);
        onPeers(list());                     // the list now says "not paired"
      }
    }
    return json(res, 200, { ok: true });
  }

  /**
   * Drop everyone who was only paired for now.
   *
   * What a teacher presses at the end of a class, and what closing the app
   * should do by itself.
   */
  function endSession() {
    let dropped = 0;
    for (const rec of paired.all()) {
      if (!rec.remember) { paired.remove(rec.deviceId); dropped++; }
    }
    pending = null;
    halfPaired.clear();
    return dropped;
  }

  return {
    start, stop, peers: list, addByAddress, stillPaired,
    // For the tests: hand this node an announcement as though it had arrived
    // over the network, without needing a second machine to send one.
    _notePeer: notePeer, _list: list,
    beginPairing, cancelPairing, pairWith, send, live, unpair, endSession,
    pairedDevices: () => paired.all().map((r) => ({
      deviceId: r.deviceId, name: r.name, remember: !!r.remember, pairedAt: r.pairedAt,
      // Where they were last reached. The panel offers Send on the strength of
      // this, for a computer that is paired but not currently announcing.
      lastAddress: r.lastAddress || null, lastPort: r.lastPort || null,
      fingerprint: P.fingerprint(Buffer.from(r.key, 'base64'))
    })),
    get port() { return port; },
    get running() { return running; },
    // False when the announcement socket could not bind: everything still
    // works, but only by address - nobody appears in anybody's list.
    get discovery() { return discovery; }
  };
}

/**
 * The addresses this computer can be reached on, for showing to a person.
 *
 * IPv4 only and loopback dropped, because this is read off a screen and typed
 * into another machine by someone who has never typed an address before. The
 * interface's own name comes along because a laptop on wifi and a cable has
 * two of these and only its owner can say which one the other machine shares a
 * network with.
 */
function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.address) continue;
      out.push({ name, address: a.address });
    }
  }
  /*
   * Best first, and none of them hidden.
   *
   * A desktop with wifi and an unplugged network cable shows two: the one
   * everybody can reach, and a 169.254 one the idle adapter invented for
   * itself. Reading the wrong one off the screen is a guaranteed twenty
   * minutes of "it says it cannot reach me", so the useful one goes at the
   * top and the other is marked.
   *
   * Marked, not removed. Two laptops joined by one cable with no router have
   * nothing BUT these addresses, and they reach each other perfectly well - so
   * hiding it would break the one arrangement where it is the right answer.
   */
  return out
    .map((a) => (isSelfAssigned(a.address) ? { ...a, selfAssigned: true } : a))
    .sort((x, y) => (x.selfAssigned ? 1 : 0) - (y.selfAssigned ? 1 : 0));
}

module.exports = { createSyncNode, localAddresses, DISCOVERY_PORT, TRANSFER_PORT, MAX_BOARD_BYTES };
