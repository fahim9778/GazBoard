// Who wrote what.
//
// Anything that came from another device while writing together carries `by`: a
// short form of that device's id. Its name is kept once, with the board
// (`writers`), rather than on every stroke. Whatever has no `by` was made here.
//
// The two boards see this from opposite sides - what is "mine" here is "theirs"
// there - so it is turned round as things cross: made here says nothing, and
// made by the device it is going to says "you".

export const shortId = (deviceId) => String(deviceId || '').slice(0, 10);

/** All dark enough for white letters. */
const COLOURS = ['#b4009e', '#0f6cbd', '#bc4b09', '#0e700e', '#7160e8', '#03787c'];
/** The colour a device's name is shown in: always the same one. */
export function colourOf(id) {
  let n = 0;
  for (const c of shortId(id)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return COLOURS[n % COLOURS.length];
}

/** One object on its way to `them` (a short id). */
export const outgoingBy = (o, them) => (o && o.by && o.by === them ? { ...o, by: 'you' } : o);
/** One object that has just come from `them`. */
export function incomingBy(o, them) {
  if (!o || !them) return o;
  if (o.by === 'you') { const { by, ...rest } = o; return rest; }
  if (typeof o.by === 'string' && o.by) return o;
  return { ...o, by: them };
}

/** Nobody knows: from before anything was marked, on a board that did not start here. No name is ever shown for it. */
export const UNKNOWN = '?';

/** The same board without any of this: for a copy that is simply sent to somebody. */
export function withoutWriters(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const { writers, ...rest } = doc;
  if (Array.isArray(rest.objects) && rest.objects.some((o) => o && o.by)) rest.objects = rest.objects.map((o) => { if (!o || !o.by) return o; const { by, ...own } = o; return own; });
  if (Array.isArray(rest.linkedBoards)) rest.linkedBoards = rest.linkedBoards.map(withoutWriters);
  return rest;
}

/** The names kept with a board, with anything odd left out. Undefined when there are none. */
export function cleanWriters(w) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return undefined;
  const out = {};
  for (const k of Object.keys(w).slice(0, 50)) if (/^[\w-]{1,10}$/.test(k) && k !== '__proto__' && typeof w[k] === 'string' && w[k]) out[k] = w[k].slice(0, 64);
  return Object.keys(out).length ? out : undefined;
}
