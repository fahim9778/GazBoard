// Ink -> shape recognition.
//
// Resample the stroke, decide open/closed, then lay each shape over the ink
// and keep the one it fits best. Returns null when nothing scores well enough, in which case the
// raw ink is kept - same behaviour as Whiteboard's "Ink to shape".

import { simplify, dist, bboxOfPoints } from './util.js';

function resample(pts, n = 64) {
  if (pts.length < 2) return pts.slice();
  let total = 0;
  const seg = [];
  for (let i = 1; i < pts.length; i++) { const d = dist(pts[i - 1], pts[i]); seg.push(d); total += d; }
  if (total === 0) return pts.slice();
  const step = total / (n - 1);
  const out = [pts[0]];
  let i = 1, acc = 0;
  let cur = { ...pts[0] };
  while (out.length < n && i < pts.length) {
    const d = dist(cur, pts[i]);
    if (acc + d >= step) {
      const t = (step - acc) / d;
      cur = { x: cur.x + (pts[i].x - cur.x) * t, y: cur.y + (pts[i].y - cur.y) * t };
      out.push({ ...cur });
      acc = 0;
    } else { acc += d; cur = { ...pts[i] }; i++; }
  }
  while (out.length < n) out.push({ ...pts[pts.length - 1] });
  return out;
}

function pathLength(pts) { let t = 0; for (let i = 1; i < pts.length; i++) t += dist(pts[i - 1], pts[i]); return t; }

function angleAt(a, b, c) {
  const v1 = { x: a.x - b.x, y: a.y - b.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
  const d = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
  return Math.acos(Math.max(-1, Math.min(1, d)));
}

/**
 * @returns {null | {kind, x, y, w, h, confidence}}
 */
export function recognize(points, opts = {}) {
  if (!points || points.length < 6) return null;
  const bb = bboxOfPoints(points);
  const diag = Math.hypot(bb.w, bb.h);
  if (diag < 24) return null;

  const pts = resample(points, 64);
  const len = pathLength(pts);
  const N = pts.length;

  /*
   * Closed or open? Measuring only end-to-start missed two ordinary ways of
   * drawing a box: stopping a little short of the corner you started at, and
   * running past it. So look for the nearest the end comes to the start, or
   * the start to the end, over the last and first third of the stroke. A
   * stroke that runs past its start is cut where it comes back round, so the
   * extra bit does not count as a side of its own.
   */
  let gap = dist(pts[0], pts[N - 1]);
  let lo = 0, hi = N - 1;
  for (let j = Math.floor(N * 0.65); j < N; j++) {
    const d = dist(pts[j], pts[0]);
    if (d < gap) { gap = d; hi = j; lo = 0; }
  }
  for (let i = 0; i <= Math.floor(N * 0.35); i++) {
    const d = dist(pts[i], pts[N - 1]);
    if (d < gap) { gap = d; lo = i; hi = N - 1; }
  }
  const closed = gap < Math.max(diag * 0.4, 18) && len > diag * 1.6;

  /* ---- straight line / arrow (open, low deviation) ---- */
  if (!closed) {
    const a = pts[0], b = pts[pts.length - 1];
    let maxDev = 0;
    const L = dist(a, b) || 1;
    for (const p of pts) {
      const d = Math.abs((b.y - a.y) * p.x - (b.x - a.x) * p.y + b.x * a.y - b.y * a.x) / L;
      if (d > maxDev) maxDev = d;
    }
    if (maxDev < L * 0.09 && L > 30) {
      return { kind: 'line', x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, confidence: 1 - maxDev / (L * 0.09) };
    }
    // arrow: mostly straight shaft plus a V at the end
    const shaft = pts.slice(0, Math.floor(pts.length * 0.62));
    const sa = shaft[0], sb = shaft[shaft.length - 1];
    const SL = dist(sa, sb) || 1;
    let sdev = 0;
    for (const p of shaft) {
      const d = Math.abs((sb.y - sa.y) * p.x - (sb.x - sa.x) * p.y + sb.x * sa.y - sb.y * sa.x) / SL;
      if (d > sdev) sdev = d;
    }
    const tail = pts.slice(Math.floor(pts.length * 0.62));
    const backAngle = angleAt(sa, sb, tail[tail.length - 1]);
    if (sdev < SL * 0.1 && SL > 40 && backAngle < 1.25 && dist(sb, tail[tail.length - 1]) < SL * 0.6) {
      return { kind: 'arrow', x: sa.x, y: sa.y, w: sb.x - sa.x, h: sb.y - sa.y, confidence: 0.75 };
    }
    return null;
  }

  /* ---- closed shapes ---- */
  const loop = pts.slice(lo, hi + 1);
  return classifyClosed(loop, diag);
}

/*
 * Which shape is this loop?
 *
 * This used to count corners first and only then ask whether it was round,
 * so a circle drawn with a few flat bits came out as a hexagon, and a box
 * whose corners were not sharp enough came out as nothing. Now every shape
 * is laid over the ink and the one the ink sits closest to wins. Corners only
 * decide between the many-sided shapes: a pentagon or hexagon has to show its
 * corners AND fit clearly better than a circle, because a wobbly circle fits
 * a hexagon almost as well as it fits a circle.
 */
function classifyClosed(loop, diag) {
  const box = bboxOfPoints(loop);
  if (box.w < 8 || box.h < 8) return null;
  const n = cornerCount(loop, diag);

  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const turned = (w, h, rotation) => ({ x: cx - w / 2, y: cy - h / 2, w, h, rotation });
  const cands = [
    { kind: 'ellipse', b: box, bias: 0.9 },
    { kind: 'rect', b: box, bias: 1 },
    { kind: 'diamond', b: box, bias: 1.02 },
    { kind: 'triangle', b: box, bias: 1.02 },
    { kind: 'triangle', b: { ...box, rotation: Math.PI }, bias: 1.04 },
    { kind: 'rightTriangle', b: box, bias: 1.04 },
    { kind: 'rightTriangle', b: { ...box, rotation: Math.PI }, bias: 1.04 },
    { kind: 'rightTriangle', b: turned(box.h, box.w, Math.PI / 2), bias: 1.04 },
    { kind: 'rightTriangle', b: turned(box.h, box.w, -Math.PI / 2), bias: 1.04 }
  ];
  // a box drawn on a slant
  const tilted = minAreaRect(loop);
  if (tilted && Math.abs(tilted.rotation) > 0.1) cands.push({ kind: 'rect', b: tilted, bias: 1.08 });
  // four corners: a diamond on a slant, or a parallelogram
  const quad = n === 4 ? quadReading(loop, diag) : null;
  for (const c of quad?.cands || []) cands.push({ ...c, bias: 1.04 });
  if (n >= 5) {
    // These two do not fill their box - a pentagon stands on a point-down
    // base well above the bottom edge, a hexagon's flat top and bottom sit
    // inside it - so size the box from the ink the way the board will draw it.
    const pw = box.w / Math.cos(Math.PI / 10), ph = box.h / (1 + Math.cos(Math.PI / 5)) * 2;
    cands.push({ kind: 'pentagon', b: { x: cx - pw / 2, y: box.y, w: pw, h: ph }, bias: 1.25, many: true });
    const hh = box.h / Math.sin(Math.PI / 3);
    cands.push({ kind: 'hexagon', b: { x: box.x, y: cy - hh / 2, w: box.w, h: hh }, bias: 1.25, many: true });
  }

  let best = null, ellipseFit = 1;
  for (const c of cands) {
    c.fit = fitError(loop, c.kind, c.b);
    if (c.kind === 'ellipse') ellipseFit = c.fit;
    c.score = c.fit * c.bias;
  }
  for (const c of cands) {
    if (c.many && c.fit > ellipseFit * 0.6) continue;
    if (!best || c.score < best.score) best = c;
  }
  if (!best || best.fit >= MAX_FIT_ERROR) return null;
  /*
   * A four-sided shape that none of the four-sided shapes really fits - a
   * trapezium, a kite, a box with one side drawn crooked on purpose - stays
   * as ink. Straightening it into the nearest rectangle would put a different
   * shape on the board from the one that was drawn, which is worse than
   * leaving it alone.
   */
  if (QUADS.has(best.kind) && quad?.irregular) return null;
  // four plain corners and a loose fit to a circle: that was a four-sided shape, not a circle
  if (best.kind === 'ellipse' && quad?.irregular && best.fit > 0.025) return null;
  if (QUADS.has(best.kind) && best.fit > 0.028) return null;

  let { x, y, w, h } = best.b;
  let kind = best.kind;
  const rotation = best.b.rotation || 0;
  // nearly round is meant to be round, nearly square is meant to be square
  const aspect = w / (h || 1);
  if (kind === 'ellipse' && Math.abs(aspect - 1) < 0.15) kind = 'circle';
  if ((kind === 'circle' || (kind === 'rect' && Math.abs(aspect - 1) < 0.1))) {
    const s = (w + h) / 2;
    x += (w - s) / 2; y += (h - s) / 2; w = h = s;
  }
  const out = { kind, x, y, w, h, fit: best.fit, confidence: 1 - 0.35 * best.fit / MAX_FIT_ERROR };
  if (rotation) out.rotation = rotation;
  if (kind === 'parallelogram') out.skew = best.b.skew;
  if (kind === 'rect') out.square = w === h;
  return out;
}

const QUADS = new Set(['rect', 'diamond', 'parallelogram']);

/*
 * Four corners, read straight off the ink, and what they make.
 *
 * Both pairs of opposite sides parallel: a parallelogram - unless the corners
 * are square (the rectangles above cover that) or all four sides match, which
 * makes a diamond, turned to however it was drawn. Only one pair parallel, or
 * none: a trapezium or a kite, which straightening leaves as ink.
 */
const DEG = Math.PI / 180;
function quadReading(loop, diag) {
  const c = corners(loop, diag);
  if (c.length !== 4) return null;
  const [A, B, C, D] = c;
  const sub = (p, q) => ({ x: p.x - q.x, y: p.y - q.y });
  const len = (v) => Math.hypot(v.x, v.y);
  // angle between two directions, ignoring which way along the line they point
  const apart = (v, w) => { const a = Math.abs(Math.atan2(v.y, v.x) - Math.atan2(w.y, w.x)) % Math.PI; return Math.min(a, Math.PI - a); };
  const ab = sub(B, A), dc = sub(C, D), ad = sub(D, A), bc = sub(C, B);
  const p1 = apart(ab, dc), p2 = apart(ad, bc);
  // clearly not parallel: a trapezium or a kite. In between: a box drawn
  // carelessly, which the rectangles above are welcome to
  if (p1 > 18 * DEG || p2 > 18 * DEG) return { irregular: true };
  if (p1 > 12 * DEG || p2 > 12 * DEG) return null;
  let u = { x: (ab.x + dc.x) / 2, y: (ab.y + dc.y) / 2 };
  let v = { x: (ad.x + bc.x) / 2, y: (ad.y + bc.y) / 2 };
  const corner = apart(u, v);                        // 90° for a rectangle
  if (Math.abs(corner - Math.PI / 2) < 12 * DEG) return { square: true };
  const cx = (A.x + B.x + C.x + D.x) / 4, cy = (A.y + B.y + C.y + D.y) / 4;
  const out = [];

  if (Math.abs(len(u) / len(v) - 1) < 0.1) {
    // a rhombus: its diagonals are the diamond's width and height
    let d1 = { x: u.x + v.x, y: u.y + v.y }, d2 = { x: u.x - v.x, y: u.y - v.y };
    let a = Math.atan2(d1.y, d1.x);
    // keep the turn between -45° and 45°, swapping width and height to do it
    while (a > Math.PI / 2) a -= Math.PI;
    while (a <= -Math.PI / 2) a += Math.PI;
    let w = len(d1), h = len(d2);
    if (a > Math.PI / 4) { a -= Math.PI / 2; [w, h] = [h, w]; } else if (a < -Math.PI / 4) { a += Math.PI / 2; [w, h] = [h, w]; }
    // upright, it is the diamond already tried; either way it is a diamond, not a parallelogram
    if (Math.abs(a) > 5 * DEG) out.push({ kind: 'diamond', b: { x: cx - w / 2, y: cy - h / 2, w, h, rotation: a } });
    return { cands: out };
  }

  // as a parallelogram: the side nearer level runs along the top
  if (Math.abs(Math.sin(Math.atan2(v.y, v.x))) < Math.abs(Math.sin(Math.atan2(u.y, u.x)))) [u, v] = [v, u];
  if (u.x < 0) u = { x: -u.x, y: -u.y };
  const rot = Math.atan2(u.y, u.x);
  const co = Math.cos(-rot), si = Math.sin(-rot);
  let vx = v.x * co - v.y * si, vy = v.x * si + v.y * co;
  if (vy < 0) { vx = -vx; vy = -vy; }
  const L = len(u), w = L + Math.abs(vx), h = vy;
  // the top edge starts dx to the right of the bottom one: skew = dx / w
  const rotation = Math.abs(rot) < 4 * DEG ? 0 : rot;
  out.push({ kind: 'parallelogram', b: { x: cx - w / 2, y: cy - h / 2, w, h, rotation, skew: -vx / w } });
  return { cands: out };
}

function corners(loop, diag) {
  const tol = Math.max(diag * 0.045, 3);
  let poly = simplify(loop, tol);
  if (poly.length > 2 && dist(poly[0], poly[poly.length - 1]) < tol) poly = poly.slice(0, -1);
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[(i - 1 + poly.length) % poly.length], b = poly[i], d = poly[(i + 1) % poly.length];
    if (dist(a, b) < diag * 0.06 || dist(b, d) < diag * 0.06) continue;
    if (angleAt(a, b, d) < 2.5) out.push(b);
  }
  return out;
}
const cornerCount = (loop, diag) => corners(loop, diag).length;

/** The smallest box around the loop at any angle: a slanted rectangle's own frame. */
function minAreaRect(loop) {
  let best = null;
  for (let deg = -44; deg <= 45; deg += 3) {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of loop) {
      const u = p.x * c + p.y * s, v = -p.x * s + p.y * c;
      if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v;
    }
    const area = (x1 - x0) * (y1 - y0);
    if (!best || area < best.area) best = { area, a, x0, y0, x1, y1 };
  }
  if (!best) return null;
  const { a, x0, y0, x1, y1 } = best;
  const uc = (x0 + x1) / 2, vc = (y0 + y1) / 2;
  const cx = uc * Math.cos(a) - vc * Math.sin(a), cy = uc * Math.sin(a) + vc * Math.cos(a);
  const w = x1 - x0, h = y1 - y0;
  return { x: cx - w / 2, y: cy - h / 2, w, h, rotation: a };
}

/* ------------------------------------------------------------------ *
 *  Does the guess actually match the ink?
 *
 *  Classification alone counts corners and radial variance, which a messy
 *  scribble can satisfy by accident - that is where a wrong shape comes from.
 *  Before accepting anything, the candidate outline is sampled and every ink
 *  point measured against it. A stroke that does not sit on its own supposed
 *  shape is left as ink.
 * ------------------------------------------------------------------ */

/** The four corners of a parallelogram leaning by skew (a fraction of its width; + leans right). */
export function parallelogramCorners(x, y, w, h, skew = 0.25) {
  const o = skew * w;
  return [
    { x: x + Math.max(o, 0), y }, { x: x + w + Math.min(o, 0), y },
    { x: x + w - Math.max(o, 0), y: y + h }, { x: x - Math.min(o, 0), y: y + h }
  ];
}

function outlineOf(kind, b) {
  const { x, y, w, h } = b;
  const cx = x + w / 2, cy = y + h / 2;
  const poly = (n, rot) => Array.from({ length: n }, (_, i) => {
    const a = rot + (i * Math.PI * 2) / n;
    return { x: cx + Math.cos(a) * w / 2, y: cy + Math.sin(a) * h / 2 };
  });
  const dense = (verts, closed = true) => {
    const out = [];
    const list = closed ? [...verts, verts[0]] : verts;
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], c = list[i];
      // a point every few pixels, but never more than a few hundred round a
      // huge shape: this runs once per shape candidate as the pen lifts
      const steps = Math.max(2, Math.ceil(Math.hypot(c.x - a.x, c.y - a.y) / Math.max(3, Math.hypot(w, h) / 90)));
      for (let s = 0; s < steps; s++)
        out.push({ x: a.x + (c.x - a.x) * s / steps, y: a.y + (c.y - a.y) * s / steps });
    }
    return out;
  };

  switch (kind) {
    case 'line': case 'arrow':
      return dense([{ x, y }, { x: x + w, y: y + h }], false);
    case 'circle': case 'ellipse':
      return Array.from({ length: 72 }, (_, i) => {
        const a = (i / 72) * Math.PI * 2;
        return { x: cx + Math.cos(a) * w / 2, y: cy + Math.sin(a) * h / 2 };
      });
    case 'triangle': return dense([{ x: cx, y }, { x: x + w, y: y + h }, { x, y: y + h }]);
    case 'rightTriangle': return dense([{ x, y }, { x, y: y + h }, { x: x + w, y: y + h }]);
    case 'diamond': return dense([{ x: cx, y }, { x: x + w, y: cy }, { x: cx, y: y + h }, { x, y: cy }]);
    case 'parallelogram': return dense(parallelogramCorners(x, y, w, h, b.skew));
    case 'pentagon': return dense(poly(5, -Math.PI / 2));
    case 'hexagon': return dense(poly(6, 0));
    default: return dense([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]);
  }
}

/**
 * Mean distance from the ink to the candidate outline, as a fraction of the
 * shape's diagonal. Around 0.02 for a deliberate shape; a scribble is far more.
 */
export function fitError(points, kind, box) {
  let outline = outlineOf(kind, box);
  if (!outline.length) return 1;
  if (box.rotation) {
    // the same turn the board gives the shape when it draws it
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    const c = Math.cos(box.rotation), s = Math.sin(box.rotation);
    outline = outline.map((q) => ({ x: cx + (q.x - cx) * c - (q.y - cy) * s, y: cy + (q.x - cx) * s + (q.y - cy) * c }));
  }
  const diag = Math.hypot(box.w, box.h) || 1;
  let total = 0;
  for (const p of points) {
    let best = Infinity;
    for (const q of outline) {
      const d = (p.x - q.x) ** 2 + (p.y - q.y) ** 2;
      if (d < best) best = d;
    }
    total += Math.sqrt(best);
  }
  return total / points.length / diag;
}

export const MAX_FIT_ERROR = 0.055;

/** A drawn cross/grid becomes a table (Whiteboard's "ink to table"). */
export function recognizeTable(points) {
  const r = recognize(points);
  if (!r || r.kind !== 'rect') return null;
  return { rows: 2, cols: 2, x: r.x, y: r.y, w: r.w, h: r.h };
}
