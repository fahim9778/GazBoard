/*
 * Where each board was last looked at, so that it opens there again: the same page, the same place,
 * the same zoom.
 *
 * A board's file also carries its camera, but the file is only written when the board changes, and
 * moving about is not a change: writing it for that would make a cloud folder send the whole board
 * again and put it at the top of My boards. So the last look is kept here, on this device, in one
 * small note for all boards.
 *
 * The note says which state of the board it was made on. When the file has been written since by
 * another computer (the same boards folder at home and at work), the file's own camera is the newer
 * look, and it is the one used.
 */
const KEY = 'gazboard.views', MOST = 300;
let views = null;

const all = () => {
  if (views) return views;
  try { views = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { views = {}; }
  if (typeof views !== 'object' || Array.isArray(views)) views = {};
  return views;
};
const sound = (v) => !!v && [v.cx, v.cy, v.z, v.w, v.h].every(Number.isFinite) && v.z > 0 && v.w > 0 && v.h > 0;

/** What a window of `w` x `h` is showing: the spot in its middle, and how close. */
export function viewNow(cam, w, h) {
  const mid = cam.toWorld(w / 2, h / 2);
  return { cx: mid.x, cy: mid.y, z: cam.z, w, h };
}

/** The same out of a board's file, or null when the file does not say how big its window was (before 8.2.2). */
export function viewOfCamera(c) {
  if (!c || !(c.z > 0) || !(c.w > 0) || !(c.h > 0)) return null;
  const v = { cx: (c.w / 2 - c.x) / c.z, cy: (c.h / 2 - c.y) / c.z, z: c.z, w: c.w, h: c.h };
  return sound(v) ? v : null;
}

/** Note the last look at a board. @returns {boolean} true when it had changed and was written down */
export function keepView(id, view, modified) {
  if (!id || !sound(view)) return false;
  const was = all()[id];
  const same = was && was.m === modified && ['cx', 'cy', 'z', 'w', 'h'].every((k) => Math.abs(was[k] - view[k]) < 1e-6);
  if (same) return false;
  delete views[id];                                    // put back at the end: the oldest looks are first, and go first
  views[id] = { ...view, m: modified };
  const ids = Object.keys(views);
  for (const old of ids.slice(0, Math.max(0, ids.length - MOST))) delete views[old];
  try { localStorage.setItem(KEY, JSON.stringify(views)); } catch { /* storage refused: the board's own camera is still there */ }
  return true;
}

/** The last look at a board on this device, or null: never seen here, or written by another computer since. */
export function keptView(id, modified) {
  const v = all()[id];
  return sound(v) && !(modified > v.m) ? v : null;
}

/**
 * Put a camera back on a view. The middle stays the middle whatever the window's size is now. The zoom
 * stays too, except for a look from `elsewhere` on a much smaller screen (a board from the laptop on a
 * phone), where it is taken back so that the same part of the board is in sight.
 */
export function showView(cam, v, w, h, elsewhere = false) {
  const room = elsewhere ? Math.min(w / v.w, h / v.h) : 1;
  cam.load({ x: 0, y: 0, z: room < 0.7 ? v.z * room : v.z });
  cam.centerOn({ x: v.cx, y: v.cy }, w, h);
}
