// Writing together: the changes themselves.
//
// The board already keeps itself as a list of small changes ("ops"): add this,
// remove that, set these fields. Two devices writing on one board hand each
// other those changes. Three things about them have to be different on the way
// across, and this file is where that happens:
//
//   - An op on this board says WHERE by number ("put it back at place 412").
//     On the other board place 412 may be somebody else's line by now, so what
//     travels names a neighbour instead: "just above this one".
//   - A field set to nothing disappears when it is written as JSON, so those
//     travel by name.
//   - Applying one never fails. A change to something the other person has just
//     deleted is simply nothing to do. The same changes, applied in the same
//     order to the same board, always give the same board - that is the whole
//     promise the rest rests on (see session.js).
//
// Nothing in here knows about networks or screens.

/** What a shared board is besides its objects. The camera and the id stay each device's own. */
const DOC_KEYS = ['name', 'background', 'pages', 'pageDates'];
const BAD_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const okId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !BAD_IDS.has(id);

/** A copy of plain board data. Long strings (pictures) are shared rather than copied: they never change. */
export function copy(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(copy);
  const out = {};
  for (const k of Object.keys(v)) if (v[k] !== undefined) out[k] = copy(v[k]);
  return out;
}

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

/* ---------------- what travels ---------------- */

/**
 * The ids that have to move, and what each goes above, to turn one stacking order into another.
 * Everything already in the right relative place is left alone (the longest run that is), so
 * bringing one line to the front of a board of thousands sends one line, not thousands of ids.
 */
export function moves(before, after) {
  const at = new Map(before.map((id, i) => [id, i]));
  const seq = after.map((id) => (at.has(id) ? at.get(id) : -1));
  // longest increasing run of old places, by patience sorting
  const tails = [], prev = new Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (seq[tails[m]] < seq[i]) lo = m + 1; else hi = m; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const still = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) still.add(i);
  const out = [];
  for (let i = 0; i < after.length; i++) if (!still.has(i)) out.push([after[i], i ? after[i - 1] : null]);
  return out;
}

/**
 * One change just made to this board, as it travels. Called straight after it was applied:
 * `order` is the stacking order now, `orderWas` the one before (only looked at for a reorder).
 * Null for a change the other device has no use for.
 */
export function outgoing(op, order, orderWas) {
  switch (op.t) {
    case 'add': {
      const id = op.obj.id;
      if (order[order.length - 1] === id) return { t: 'add', obj: copy(op.obj) };
      const i = order.indexOf(id);
      return { t: 'add', obj: copy(op.obj), above: i > 0 ? order[i - 1] : null };
    }
    case 'del': return { t: 'del', id: op.id };
    case 'set': {
      const after = {}, unset = [];
      for (const k of Object.keys(op.after)) { if (op.after[k] === undefined) unset.push(k); else after[k] = copy(op.after[k]); }
      return unset.length ? { t: 'set', id: op.id, after, unset } : { t: 'set', id: op.id, after };
    }
    case 'order': { const list = moves(orderWas, op.after); return list.length ? { t: 'move', list } : null; }
    case 'doc': {
      const after = {};
      for (const k of DOC_KEYS) if (op.after && op.after[k] !== undefined) after[k] = copy(op.after[k]);
      return Object.keys(after).length ? { t: 'doc', after } : null;
    }
  }
  return null;
}

/** Only ever puts new things on top: the ordinary case, a stroke just written. */
export const onTopOnly = (ops) => ops.every((op) => op.t === 'add' && op.above === undefined);

/** What arrived, with anything malformed left out. Never throws. */
export function clean(ops) {
  if (!Array.isArray(ops)) return [];
  const out = [];
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.t === 'add') {
      const o = op.obj;
      if (!o || typeof o !== 'object' || !okId(o.id) || typeof o.type !== 'string') continue;
      // a picture travels inside the change; one that points at a file on the other device is a gap here
      if (o.type === 'image' && typeof o.src === 'string' && o.src && !o.src.startsWith('data:')) { o.src = ''; o.missing = true; }
      out.push(op);
    } else if (op.t === 'del') { if (okId(op.id)) out.push(op); }
    else if (op.t === 'set') { if (okId(op.id) && op.after && typeof op.after === 'object' && !Array.isArray(op.after)) {
      delete op.after.id;
      if (typeof op.after.src === 'string' && op.after.src && !op.after.src.startsWith('data:')) delete op.after.src;
      out.push(op);
    } }
    else if (op.t === 'move') { if (Array.isArray(op.list)) out.push({ t: 'move', list: op.list.filter((m) => Array.isArray(m) && okId(m[0]) && (m[1] === null || okId(m[1]))) }); }
    else if (op.t === 'doc') {
      const after = {};
      const a = op.after && typeof op.after === 'object' ? op.after : {};
      if (typeof a.name === 'string') after.name = a.name.slice(0, 200);
      if (a.background && typeof a.background === 'object') after.background = a.background;
      if (Array.isArray(a.pages)) after.pages = a.pages;
      if (Array.isArray(a.pageDates)) after.pageDates = a.pageDates;
      if (Object.keys(after).length) out.push({ t: 'doc', after });
    }
  }
  return out;
}

/* ---------------- applying what travelled ---------------- */

/**
 * Apply changes from the other device, or our own again. Goes through the store one at a time,
 * so each is worked out against the board as the one before it left it.
 *
 * @param store
 * @param ops      as they travel
 * @param refs     Map id -> object: objects taken off a moment ago to be put back. The very same
 *                 object is reused, so an editor or a selection holding it is not left with a ghost.
 * @returns {{done: object[], undo: object[]}}  the board's own ops, and what takes them back
 */
export function apply(store, ops, refs = null) {
  const done = [], undo = [];
  const run = (op, back) => { store.applyQuietly(op); done.push(op); undo.unshift(back); };
  for (const op of ops) {
    const d = store.doc;
    switch (op.t) {
      case 'add': {
        const id = op.obj.id, here = d.objects[id];
        if (here) {                                   // already here: it becomes this one, where it is
          const next = copy(op.obj), before = {};
          for (const k of new Set([...Object.keys(here), ...Object.keys(next)])) if (!same(here[k], next[k])) before[k] = copy(here[k]);
          const after = {};
          for (const k of Object.keys(before)) after[k] = next[k];
          if (Object.keys(after).length) run({ t: 'set', id, before, after }, { t: 'set', id, before: after, after: before });
          break;
        }
        let obj = copy(op.obj);
        const ref = refs && refs.get(id);
        if (ref) { for (const k of Object.keys(ref)) delete ref[k]; obj = Object.assign(ref, obj); }
        let index;
        if (op.above !== undefined) {
          const i = op.above === null ? -1 : d.order.indexOf(op.above);
          if (op.above === null || i >= 0) index = i + 1;
        }
        run(index === undefined ? { t: 'add', obj } : { t: 'add', obj, index }, { t: 'del', id });
        break;
      }
      case 'del': {
        const obj = d.objects[op.id];
        if (!obj) break;
        const index = d.order.indexOf(op.id);
        run({ t: 'del', id: op.id, obj, index }, { t: 'add', obj, index });
        break;
      }
      case 'set': {
        const o = d.objects[op.id];
        if (!o) break;
        const after = copy(op.after), before = {};
        for (const k of op.unset || []) if (typeof k === 'string' && k !== 'id') after[k] = undefined;
        for (const k of Object.keys(after)) before[k] = copy(o[k]);
        run({ t: 'set', id: op.id, before, after }, { t: 'set', id: op.id, before: after, after: before });
        break;
      }
      case 'move': {
        const before = d.order.slice(), after = d.order.slice();
        for (const [id, above] of op.list) {
          const i = after.indexOf(id);
          if (i < 0) continue;
          after.splice(i, 1);
          const j = above === null ? -1 : after.indexOf(above);
          if (above === null || j >= 0) after.splice(j + 1, 0, id); else after.push(id);
        }
        if (after.some((id, i) => id !== before[i])) run({ t: 'order', before, after }, { t: 'order', before: after, after: before });
        break;
      }
      case 'doc': {
        const after = copy(op.after), before = {};
        for (const k of Object.keys(after)) before[k] = copy(d[k]);
        run({ t: 'doc', before, after }, { t: 'doc', before: after, after: before });
        break;
      }
    }
  }
  return { done, undo };
}

/* ---------------- undo, with somebody else on the board ---------------- */

/**
 * What an undo (or a redo) should really do on a board somebody else writes on too.
 *
 * Undo takes back what YOU did. If the other person has since recoloured the box you moved,
 * your undo moves it back and leaves their colour; if they deleted it, there is nothing to take
 * back. So each step is compared with the board as it is now, and only the parts that are still
 * as you left them are changed.
 */
export function stillMine(doc, ops) {
  const out = [];
  const gone = new Set(), back = new Set();           // what earlier steps of this same undo have removed or put back
  const has = (id) => (doc.objects[id] && !gone.has(id)) || back.has(id);
  for (const op of ops) {
    if (op.t === 'add') { if (!has(op.obj.id)) { out.push(op); back.add(op.obj.id); gone.delete(op.obj.id); } }
    else if (op.t === 'del') { if (has(op.id)) { out.push(op); gone.add(op.id); back.delete(op.id); } }
    else if (op.t === 'set') {
      if (!has(op.id)) continue;
      const o = doc.objects[op.id];
      if (back.has(op.id) || !o) { out.push(op); continue; }
      const after = {}, before = {};
      for (const k of Object.keys(op.after)) if (same(o[k], (op.before || {})[k])) { after[k] = op.after[k]; before[k] = op.before[k]; }
      if (Object.keys(after).length) out.push({ ...op, after, before });
    } else if (op.t === 'order') {
      // the order as it was, with whatever has appeared since left above the neighbour it is above now
      const now = doc.order.filter((id) => !gone.has(id)), known = new Set(op.after), here = new Set([...now, ...back]);
      const after = op.after.filter((id) => here.has(id));
      now.forEach((id, i) => {
        if (known.has(id)) return;
        const j = i ? after.indexOf(now[i - 1]) : -1;
        after.splice(i && j < 0 ? after.length : j + 1, 0, id);
      });
      out.push({ t: 'order', before: now, after });
    } else if (op.t === 'doc') {
      const after = {}, before = {};
      for (const k of Object.keys(op.after)) if (same(doc[k], (op.before || {})[k])) { after[k] = op.after[k]; before[k] = op.before[k]; }
      if (Object.keys(after).length) out.push({ t: 'doc', after, before });
    }
  }
  return out;
}

/* ---------------- are the two boards the same? ---------------- */

// how a picture is stored is each device's own business, and so are when an object was made and whose it is
const OWN = new Set(['src', 'assetId', 'missing', 'thumb', 'at', 'by']);

/** A short number for one object: the same on both devices when the object is the same. */
export function hashOf(o) {
  const s = JSON.stringify(o, (k, v) => {
    if (OWN.has(k)) return undefined;
    if (v && typeof v === 'object' && !Array.isArray(v)) { const n = {}; for (const x of Object.keys(v).sort()) n[x] = v[x]; return n; }
    return v;
  }) || '';
  return hashText(s);
}
export function hashText(s) {
  let a = 0x811c9dc5, b = 0x9dc5811c;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ (c + i), 0x85ebca6b); }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}
export function docHash(doc) {
  const d = {};
  for (const k of DOC_KEYS) if (k !== 'pageDates' && doc[k] !== undefined) d[k] = doc[k];
  return hashOf(d);
}
