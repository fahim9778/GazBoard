/*
 * Glitter: ink full of tiny metal flakes, like a gold gel pen.
 *
 * Three things make it read as glitter rather than as a speckled line: a body of
 * the ink's own colour, flakes packed all over it that each catch the light
 * differently (most near the colour, some deep in shadow, a few almost white),
 * and every now and then a glint, a little four-pointed star that stands just
 * proud of the line.
 *
 * The flakes are a tile made once per colour, so a board full of glitter costs
 * about what a board full of pencil does. Nothing moves: a board that twinkled
 * by itself would repaint itself all day, and would be tiring to write on.
 *
 * What is stored is an ordinary stroke with effect 'glitter'.
 */

/** The side of the tile, in board units, before it repeats. */
export const CELL = 128;
/** Smaller on the glass than this, flakes are finer than a pixel: the line is painted in its plain colour. */
const FAR = 0.3;

/** A repeatable stream of numbers, 0 to 1. */
const dice = (seed) => () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 4294967296; };
const rgbOf = (c) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(c || ''));
  const n = m ? parseInt(m[1], 16) : 0xe3a81a;
  return [n >> 16, (n >> 8) & 255, n & 255];
};
const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
const css = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;

/** Where the flakes lie, the same in every colour: [x, y, size, turn, light -1..1, sides]. */
let flakes = null;
function scatter() {
  if (flakes) return flakes;
  const r = dice(0x2f6e2b1);
  flakes = [];
  for (let i = 0; i < 5200; i++) {
    const k = r();
    // most sit near the ink's own colour; the dark ones give the bright ones something to shine against
    const light = k < 0.24 ? -(0.3 + r() * 0.5) : k < 0.74 ? (r() - 0.35) * 0.55 : k < 0.94 ? 0.45 + r() * 0.35 : 0.9 + r() * 0.1;
    flakes.push([r() * CELL, r() * CELL, 0.5 + r() * r() * 1.05, r() * Math.PI, light, r() < 0.6 ? 6 : 4]);
  }
  return flakes;
}

const newCanvas = (n) => {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(n, n);
  const c = document.createElement('canvas'); c.width = c.height = n; return c;
};
const tiles = new Map();
/** Tiles begun and not finished: key -> { c, g, i, shade } */
const begun = new Map();
const sizeFor = (scale) => (scale <= 2 ? 2 : scale <= 4 ? 4 : 8);

/**
 * Lay flakes on a tile until it is done, or for about `ms`. A canvas only notes down what is drawn on it
 * and does the work when it is first looked at, so a pixel is read now and then: the work is done here,
 * where it is counted, and not under the first line of the pen.
 */
function lay(color, k, ms = Infinity) {
  const key = color + '@' + k;
  let job = begun.get(key);
  if (!job) {
    const c = newCanvas(CELL * k), g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    const ink = rgbOf(color), deep = mix(ink, [20, 12, 0], 0.72), pale = mix(ink, [255, 255, 255], 0.86);
    g.scale(k, k);
    g.fillStyle = css(mix(ink, deep, 0.06)); g.fillRect(0, 0, CELL, CELL);
    job = { c, g, i: 0, shade: (light) => css(light < 0 ? mix(ink, deep, -light) : mix(ink, pale, Math.min(1, light))) };
    begun.set(key, job);
  }
  const { g, shade } = job, all = scatter(), t0 = performance.now();
  while (job.i < all.length) {
    for (const end = Math.min(all.length, job.i + 80); job.i < end; job.i++) {
      const [x, y, size, turn, light, sides] = all[job.i];
      g.fillStyle = shade(light);
      // a flake over the edge comes back in on the other side, so the tile has no seam
      for (const dx of x < 2 ? [0, CELL] : x > CELL - 2 ? [0, -CELL] : [0]) for (const dy of y < 2 ? [0, CELL] : y > CELL - 2 ? [0, -CELL] : [0]) {
        g.beginPath();
        for (let q = 0; q < sides; q++) { const a = turn + q / sides * Math.PI * 2; g.lineTo(x + dx + Math.cos(a) * size, y + dy + Math.sin(a) * size); }
        g.fill();
      }
    }
    try { g.getImageData(0, 0, 1, 1); } catch { /* it is done later, then */ }
    if (job.i < all.length && performance.now() - t0 > ms) return null;
  }
  begun.delete(key);
  if (tiles.size >= 16) tiles.delete(tiles.keys().next().value);
  tiles.set(key, job.c);
  return job.c;
}

/** The flakes in one colour, `k` pixels to the board unit. Null where there is no canvas to make it on. */
export function glitterTile(color, k = 2) {
  const have = tiles.get(color + '@' + k);
  if (have) return have;
  try { return lay(color, k); } catch { return null; }
}

/**
 * Make the flakes for a colour before they are wanted: the pen has just been picked up, and its first line
 * must not be the one that waits for them. On a slow computer that is most of a tenth of a second for each
 * size, so it is done a few thousandths at a time with everything else let in between - the size for how far
 * the board is zoomed in now comes first.
 * @returns {Promise<void>} once all of them are there
 */
const warming = new Map();
/** What the last warming took: how many pieces, the longest of them, and all together, in ms. */
export const warmed = { pieces: 0, longest: 0, total: 0 };
export function warmGlitter(color, scale = 1) {
  if (warming.has(color)) return warming.get(color);
  const first = sizeFor(scale), todo = [first, 2, 4, 8].filter((k, i) => (i === 0 || k !== first) && !tiles.has(color + '@' + k));
  if (!todo.length) return Promise.resolve();
  const work = (async () => {
    Object.assign(warmed, { pieces: 0, longest: 0, total: 0 });
    for (const k of todo) while (!tiles.has(color + '@' + k)) {
      await new Promise((r) => setTimeout(r, 4));
      if (tiles.has(color + '@' + k)) break;                       // a line came first and finished it
      const t = performance.now();
      try { lay(color, k, 4); } catch { return; }
      const ms = performance.now() - t;
      warmed.pieces++; warmed.total += ms; warmed.longest = Math.max(warmed.longest, ms);
    }
  })().finally(() => warming.delete(color));
  warming.set(color, work);
  return work;
}

/** The ink itself, as something to stroke with. */
export function glitterStyle(ctx, color, scale) {
  if (scale < FAR || typeof ctx.createPattern !== 'function') return color;
  const k = sizeFor(scale), tile = glitterTile(color, k);
  if (!tile) return color;
  try {
    const p = ctx.createPattern(tile, 'repeat');
    p.setTransform(new DOMMatrix([1 / k, 0, 0, 1 / k, 0, 0]));
    return p;
  } catch { return color; }
}

/** How far past the edge of the line a glint can reach, for a line this wide. */
export const glintReach = (w) => Math.max(2, Math.min(9, w * 0.9));

/**
 * Where the glints are: every so often along the line, as measured from where it was begun - so they stay
 * where they are while the line is still growing, and go along with it when it is moved.
 * @returns {number[][]} [x, y, size]
 */
export function glintsOf(points, w) {
  const out = [];
  if (!points || points.length < 2) return out;
  const gap = Math.max(34, w * 8), reach = w / 2 + glintReach(w);
  const r = dice((Math.round((points[1].x - points[0].x) * 64) * 73856093 ^ Math.round((points[1].y - points[0].y) * 64) * 19349663 ^ 0x5bd1e995) | 1);
  for (let i = 0; i < 4; i++) r();
  let next = gap * (0.3 + r() * 0.9), at = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    while (d > 0 && next <= at + d) {
      const t = (next - at) / d, off = (r() - 0.5) * w * 0.7, size = reach * (0.55 + r() * 0.45);
      // a glint never reaches further than glintReach() past the edge: the box of the line counts on it
      out.push([a.x + dx * t - dy / d * off, a.y + dy * t + dx / d * off, Math.min(size, reach - Math.abs(off))]);
      next += gap * (0.5 + r());
    }
    at += d;
  }
  return out;
}

/** One glint: a slim four-pointed star. `to` is anything with moveTo/quadraticCurveTo. */
export function starPath(to, x, y, s) {
  to.moveTo(x, y - s);
  to.quadraticCurveTo(x, y, x + s * 0.72, y);
  to.quadraticCurveTo(x, y, x, y + s);
  to.quadraticCurveTo(x, y, x - s * 0.72, y);
  to.quadraticCurveTo(x, y, x, y - s);
}

/** The glints over a line just painted. */
export function paintGlints(ctx, points, w, color, scale, dark) {
  if (scale < FAR * 1.6) return;
  const list = glintsOf(points, w);
  if (!list.length) return;
  const ink = rgbOf(color);
  ctx.beginPath();
  // on white paper a white star reaching past the line would look like a bite out of it: there it is smaller, and keeps a tint
  for (const [x, y, s] of list) starPath(ctx, x, y, dark ? s : Math.min(s, w * 0.55));
  ctx.fillStyle = css(mix(ink, [255, 255, 255], dark ? 0.93 : 0.8));
  ctx.fill();
}
