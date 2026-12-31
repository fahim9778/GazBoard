// Writing together again: one board, not another copy.
//
// Two people wrote on a board, the line ended, and each went on by themselves -
// a line here, a word rubbed out there. When they join again, the two boards
// have to become one again, with what BOTH did in the meantime.
//
// Comparing the two boards is not enough for that. A line that is on one and
// not on the other: was it written here, or rubbed out there? So each device
// keeps, with the board, a short note of how it looked the last time the two
// were known to be the same (`mates`: a fingerprint per object, no drawing).
// Against that note the question answers itself.
//
//   - written on one of them           -> it is on the board
//   - rubbed out on one of them        -> it is gone, unless the other has changed it since
//   - changed on one of them           -> changed
//   - changed on both                  -> as the inviting device has it; if the words differ, both stay
//   - no note (an older GazBoard)      -> nothing is taken away, only added
//
// Nothing here knows about networks or screens.

import { hashOf } from './ops.js';
import { pause } from '../core/gentle.js';

const DOC_PARTS = ['name', 'background', 'pages'];
/** How many other devices a board keeps such a note for. */
const MATES = 4;
const okKey = (k) => typeof k === 'string' && k.length > 0 && k.length <= 128 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';

/** An object's fingerprint. How tall a text box came out is each device's own measuring, not a change. */
export function lookOf(o) {
  if (!o || o.type !== 'text') return hashOf(o);
  const { w, h, ...rest } = o;
  return hashOf(rest);
}
const partOf = (doc, k) => hashOf({ v: doc[k] ?? null });
export const partsOf = (doc) => Object.fromEntries(DOC_PARTS.map((k) => [k, partOf(doc, k)]));

/**
 * How a board looks this instant. `known` is what has been worked out already (LiveSession.hashes).
 * Null when more than `most` would have to be worked out now: a moment the pen might be waiting for.
 */
export function seenOf(doc, known = null, most = Infinity) {
  let todo = 0;
  if (most !== Infinity) for (const id of doc.order) if (!(known && known.has(id)) && ++todo > most) return null;
  const objects = {};
  for (const id of doc.order) {
    const o = doc.objects[id];
    if (o) objects[id] = o.type !== 'text' && known && known.get(id) || lookOf(o);
  }
  return { objects, parts: partsOf(doc) };
}

/** The fingerprints of a list of objects, a few milliseconds at a time. */
export async function hashesOf(objects) {
  const out = new Map();
  let t0 = performance.now();
  for (const o of objects) {
    out.set(o.id, hashOf(o));
    if (performance.now() - t0 > 6) { await pause(); t0 = performance.now(); }
  }
  return out;
}

/** The notes kept with a board, with anything odd left out. Undefined when there are none. */
export function cleanMates(m) {
  if (!m || typeof m !== 'object' || !okKey(m.root)) return undefined;
  const out = { root: m.root, with: {} };
  const list = Object.entries(m.with && typeof m.with === 'object' ? m.with : {})
    .filter(([k, v]) => okKey(k) && v && v.objects && typeof v.objects === 'object' && v.parts && typeof v.parts === 'object');
  for (const [k, v] of list.sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MATES)) out.with[k] = v;
  return out;
}

/** What a person wrote or typed in it, apart from where it is and how it looks. */
const wordsOf = (o) => JSON.stringify([o.text || '', o.tex || '', o.cells || null]);
/** Each device's own business (see hashOf in ops.js), left alone when a change goes on. */
const OWN = new Set(['id', 'src', 'assetId', 'missing', 'thumb', 'at', 'by']);

/**
 * What has to be done to THEIR board, as it has just arrived, for it to hold what was done here too.
 *
 * @param {{order, objects}} mine    the copy here, as it was left
 * @param {{order, objects}} theirs  the board that has just arrived
 * @param {{objects, parts}|null} seen  how the two looked when they were last the same
 * @param {Function} newId
 * @returns {Promise<object>} { add: [obj], del: [id], set: [{ id, to }], parts: {…}, n }
 */
export async function planMerge(mine, theirs, seen, newId) {
  const was = seen ? seen.objects : null, plan = { add: [], del: [], set: [], parts: {}, n: 0 };
  const has = (id) => Object.prototype.hasOwnProperty.call(was || {}, id);
  let t0 = performance.now();
  const breathe = async () => { if (performance.now() - t0 > 6) { await pause(); t0 = performance.now(); } };
  for (const id of mine.order) {
    const a = mine.objects[id], b = theirs.objects[id];
    if (!a) continue;
    await breathe();
    if (!b) {
      // not there: written here since, or taken off there. Changed here since, it stays.
      if (!was || !has(id) || lookOf(a) !== was[id]) plan.add.push(a);
      continue;
    }
    if (!was || !has(id)) continue;                              // on both: theirs, nobody can say which is newer
    const now = lookOf(a);
    if (now === was[id]) continue;                               // untouched here: whatever they did stands
    const other = lookOf(b);
    if (other === now) continue;
    if (other === was[id]) plan.set.push({ id, to: a });
    else if (wordsOf(a) !== wordsOf(b)) plan.add.push({ ...a, id: newId(), x: (a.x || 0) + 24, y: (a.y || 0) + 24 });
  }
  if (was) for (const id of theirs.order) {
    if (mine.objects[id] || !has(id)) continue;                  // theirs is new
    await breathe();
    if (lookOf(theirs.objects[id]) === was[id]) plan.del.push(id);
  }
  if (seen) for (const k of DOC_PARTS) {
    const now = partOf(mine, k);
    if (now !== seen.parts[k] && partOf(theirs, k) === seen.parts[k]) plan.parts[k] = mine[k];
  }
  plan.n = plan.add.length + plan.del.length + plan.set.length + Object.keys(plan.parts).length;
  return plan;
}

/** The plan as ordinary changes to the board on screen, which may have moved on a little since it was made. */
export function mergeOps(doc, plan) {
  const ops = [];
  for (const id of plan.del) if (doc.objects[id]) ops.push({ t: 'del', id, obj: doc.objects[id], index: doc.order.indexOf(id) });
  for (const { id, to } of plan.set) {
    const o = doc.objects[id];
    if (!o) continue;
    const before = {}, after = {};
    for (const k of new Set([...Object.keys(o), ...Object.keys(to)])) {
      if (OWN.has(k) || JSON.stringify(o[k]) === JSON.stringify(to[k])) continue;
      before[k] = o[k]; after[k] = to[k];
    }
    if (Object.keys(after).length) ops.push({ t: 'set', id, before, after });
  }
  for (const obj of plan.add) if (!doc.objects[obj.id]) ops.push({ t: 'add', obj });
  if (Object.keys(plan.parts).length) ops.push({ t: 'doc', before: Object.fromEntries(Object.keys(plan.parts).map((k) => [k, doc[k]])), after: { ...plan.parts } });
  return ops;
}
