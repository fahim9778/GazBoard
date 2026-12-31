// My templates: boards kept as starting points.
//
// A template of yours is an ordinary board, saved the ordinary way, so its
// pictures, its paper and its safety copy are looked after like any other
// board's. The only difference is a note in settings that says "this one is a
// template":
//
//     templates: { boardId: savedAt }
//
// With that note it is left out of My boards, Recent and search, and shows up
// under Templates instead. Choosing it never opens the template itself: a new
// board is made from it, so the starting point stays as it was saved.
//
// Like the Bin, the note travels beside the boards (folders.json) and in a
// backup, so another computer on the same boards folder has the same templates.
// A GazBoard too old to know about them simply shows them as boards.

const isId = (x) => typeof x === 'string' && x.length > 0 && x.length <= 128;
const isTime = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;

function mapOf(s) { return s && s.templates && typeof s.templates === 'object' && !Array.isArray(s.templates) ? s.templates : {}; }

/** Is this board one of my templates? */
export function isTemplate(s, id) { return !!(id && Object.prototype.hasOwnProperty.call(mapOf(s), id)); }

/** Note that this board is a template. */
export function mark(s, id, at = Date.now()) {
  if (!isId(id)) return false;
  s.templates = { ...mapOf(s), [id]: at };
  return true;
}

/** Forget it: the board is gone, or never got saved. */
export function forget(s, id) {
  if (!isTemplate(s, id)) return false;
  const next = { ...mapOf(s) };
  delete next[id];
  s.templates = next;
  return true;
}

/** The templates among these boards, the newest first. */
export function mine(s, list) {
  const map = mapOf(s);
  return (Array.isArray(list) ? list : []).filter((b) => b && isTemplate(s, b.id))
    .sort((a, b) => (map[b.id] || 0) - (map[a.id] || 0));
}

/** What My templates adds to the catalogue written beside the boards. */
export function templateCatalogue(s) { return { templates: mapOf(s) }; }

/** Templates noted elsewhere join the ones here. True when anything changed. */
export function mergeTemplates(s, inc) {
  const from = inc && inc.templates;
  if (!from || typeof from !== 'object' || Array.isArray(from)) return false;
  const next = { ...mapOf(s) };
  let changed = false;
  for (const [id, at] of Object.entries(from)) {
    if (!isId(id) || !isTime(at) || Object.prototype.hasOwnProperty.call(next, id)) continue;
    next[id] = at; changed = true;
  }
  if (changed) s.templates = next;
  return changed;
}

/**
 * A new board made from a saved one: everything on it, under a new id and name.
 * It is not the file the first one came from, so it does not say it is, and a
 * dated sheet carries today's date rather than the day the template was made.
 */
export function boardFromTemplate(data, { id, name, today, now = Date.now() }) {
  const doc = JSON.parse(JSON.stringify(data));
  doc.id = id;
  doc.name = name;
  doc.created = now;
  doc.modified = now;
  delete doc.origin;
  delete doc.mates;
  delete doc.quote;
  const dated = (p) => (p && p.date ? { ...p, date: today } : p);
  if (Array.isArray(doc.pages)) doc.pages = doc.pages.map(dated);
  if (doc.page) doc.page = dated(doc.page);
  if (Array.isArray(doc.pageDates)) doc.pageDates = doc.pageDates.map((d) => (d ? today : d));
  return doc;
}
