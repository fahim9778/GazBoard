// The Bin: boards that were deleted, kept for a while before they go for good.
//
// Deleting a board used to remove it on the spot, and one wrong tap on a small
// bin icon could take a term of notes with it. Now Delete moves the board to
// the Bin. The board itself is not touched: it stays where boards are kept,
// exactly as it was, and is simply left out of every list until it comes back
// or its time is up. What the Bin knows is a small list kept in settings:
//
//     bin:      { boardId: { at, name, folder } }   at = when it was deleted
//     unbinned: { boardId: at }                      when it was last brought back
//
// Like the folders, the list travels beside the boards (folders.json), so a
// second computer on the same boards folder, or a phone's safe copy, sees the
// same Bin. `unbinned` is what stops an older copy from that other place
// putting a board back into the Bin after somebody here brought it back.
//
// Nothing in here deletes a board. That is done by the app, and only when
// somebody empties the Bin, deletes one for good, or a board's days are up.

import { isTemplate } from './mytemplates.js';

export const BIN_DAYS = 30;
const DAY = 24 * 3600 * 1000;

const isId = (x) => typeof x === 'string' && x.length > 0 && x.length <= 128;
const isTime = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;

function binOf(s) { return s.bin && typeof s.bin === 'object' && !Array.isArray(s.bin) ? s.bin : {}; }
function unbinnedOf(s) { return s.unbinned && typeof s.unbinned === 'object' && !Array.isArray(s.unbinned) ? s.unbinned : {}; }

/** Is this board in the Bin? */
export function isBinned(s, id) { return !!(id && Object.prototype.hasOwnProperty.call(binOf(s), id)); }

/** The boards in the Bin, the most recently deleted first: [{ id, at, name, folder }]. */
export function binList(s) {
  return Object.entries(binOf(s))
    .filter(([id, e]) => isId(id) && e && isTime(e.at))
    .map(([id, e]) => ({ id, at: e.at, name: typeof e.name === 'string' ? e.name : '', folder: isId(e.folder) ? e.folder : null }))
    .sort((a, b) => b.at - a.at);
}

/** How many boards are in the Bin. */
export function binCount(s) { return binList(s).length; }

/** A board list without the boards that are in the Bin, or kept as templates (core/mytemplates.js). */
export function shown(s, list) {
  const bin = binOf(s);
  return (Array.isArray(list) ? list : []).filter((b) => b && !Object.prototype.hasOwnProperty.call(bin, b.id) && !isTemplate(s, b.id));
}

/** Put a board in the Bin, remembering its name and the folder it was in, to go back to. */
export function binBoard(s, id, { name = '', folder = null, at = Date.now() } = {}) {
  if (!isId(id)) return false;
  s.bin = { ...binOf(s), [id]: { at, name: String(name || '').slice(0, 200), folder: isId(folder) ? folder : null } };
  return true;
}

/** Take a board out of the Bin. Returns what the Bin knew about it, or null if it was not there. */
export function unbin(s, id, at = Date.now()) {
  const bin = binOf(s);
  if (!Object.prototype.hasOwnProperty.call(bin, id)) return null;
  const e = bin[id];
  const next = { ...bin };
  delete next[id];
  s.bin = next;
  s.unbinned = trimTimes({ ...unbinnedOf(s), [id]: at });
  return { id, at: e && e.at, name: e && e.name || '', folder: e && isId(e.folder) ? e.folder : null };
}

/** Forget a board the Bin no longer needs to know about (deleted for good, or not there any more). */
export function forget(s, id) {
  const bin = binOf(s);
  if (!Object.prototype.hasOwnProperty.call(bin, id)) return false;
  const next = { ...bin };
  delete next[id];
  s.bin = next;
  return true;
}

/** The boards whose days in the Bin are up. */
export function expired(s, now = Date.now(), days = BIN_DAYS) {
  return binList(s).filter((e) => now - e.at >= days * DAY).map((e) => e.id);
}

/** Whole days left before a board in the Bin goes for good (never below 0). */
export function daysLeft(entry, now = Date.now(), days = BIN_DAYS) {
  return Math.max(0, Math.ceil((entry.at + days * DAY - now) / DAY));
}

/** Only the most recent few hundred bring-backs are worth remembering. */
function trimTimes(map) {
  const entries = Object.entries(map).filter(([id, t]) => isId(id) && isTime(t));
  if (entries.length <= 500) return Object.fromEntries(entries);
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, 500));
}

/** What the Bin adds to the catalogue written beside the boards. */
export function binCatalogue(s) { return { bin: binOf(s), unbinned: unbinnedOf(s) }; }

/**
 * Fold the Bin from elsewhere into this one. True when anything changed.
 *
 * A board deleted there is put in the Bin here too - unless it was brought back
 * here after it was deleted there. A board brought back there leaves the Bin
 * here, if it was deleted before that. A board in both Bins keeps the newer
 * deletion date, so its 30 days run from the last time it was deleted.
 * What happened most recently wins.
 */
export function mergeBin(s, inc) {
  if (!inc || typeof inc !== 'object') return false;
  let changed = false;
  const bin = { ...binOf(s) };
  const back = { ...unbinnedOf(s) };
  const incBack = inc.unbinned && typeof inc.unbinned === 'object' && !Array.isArray(inc.unbinned) ? inc.unbinned : {};
  for (const [id, t] of Object.entries(incBack)) {
    if (!isId(id) || !isTime(t)) continue;
    if (!back[id] || back[id] < t) back[id] = t;
    if (bin[id] && bin[id].at < t) { delete bin[id]; changed = true; }
  }
  const incBin = inc.bin && typeof inc.bin === 'object' && !Array.isArray(inc.bin) ? inc.bin : {};
  for (const [id, e] of Object.entries(incBin)) {
    if (!isId(id) || !e || !isTime(e.at)) continue;
    if (back[id] && back[id] >= e.at) continue;
    // already in the Bin here: keep whichever deletion is newer. A board brought back and deleted again
    // elsewhere starts a fresh 30 days, and this copy must not purge it on the old date.
    if (bin[id] && bin[id].at >= e.at) continue;
    bin[id] = { at: e.at, name: typeof e.name === 'string' ? e.name.slice(0, 200) : '', folder: isId(e.folder) ? e.folder : null };
    changed = true;
  }
  if (changed) s.bin = bin;
  if (JSON.stringify(back) !== JSON.stringify(unbinnedOf(s))) { s.unbinned = trimTimes(back); }
  return changed;
}
