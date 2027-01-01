// The canvas view: sizing, the draw loop, culling, overlays.

import { Camera } from './camera.js';
import { onPage, drawLineArtOver, isLineArt, getImage, drawBackground, drawRuling, drawObject, drawSelection, drawMemberOutline, drawLockBadge, drawGroupHint, drawLockedOutline, FONT, setDarkBoard, isDarkBoard, faceOf, inkPaint, setPageColor, setPaintBand, sharpCanvases } from './render.js';
import { worldBounds, boundsOf } from './store.js';
import { pageRects, pageIndexForBox, pageIndexForBoxIn, stripBounds } from './pages.js';
import { boxesIntersect, wrapText } from './util.js';
import { quoteFor } from './quotes.js';
import { currentLanguage } from '../i18n.js';
import { route as connectorRoute, midPoint, boxNow } from './connectors.js';

/*
 * A canvas the board on screen is painted into - the only kind an imported PDF
 * page is drawn sharply on (see sharppdf.js). Off unless the app asks for it,
 * so a surface made for an export or a thumbnail - or a recording borrowing
 * these methods on an object of its own - paints as it always has.
 */
function sharpen(owner, c) { if (owner && owner.sharp === true && c) sharpCanvases.add(c); return c; }

export class Surface {
  /**
   * @param {object} opts
   * @param {boolean} opts.lowLatency  ask for a desynchronized ("low latency")
   *   canvas. It shaves a little lag off the pen, but it hands the canvas to
   *   the compositor without the usual double buffering, and on some Windows
   *   graphics drivers - notably since the Chromium that came with Electron 43
   *   - a board carrying several large page bitmaps blinks on every repaint.
   *   A steady picture beats a few milliseconds, so this is off unless asked
   *   for. It can only be set when the canvas is created, so changing it takes
   *   effect the next time the app opens.
   */
  constructor(canvas, store, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: !!opts.lowLatency });
    this.store = store;
    // the board on screen: imported PDF pages may be drawn sharply on its canvases (see _sharp)
    this.sharp = !!opts.sharp;
    if (this.sharp) sharpCanvases.add(canvas);
    this.cam = new Camera();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.width = 0; this.height = 0;
    this.dirty = true;
    this.overlays = [];        // fn(ctx, surface) drawn in screen space
    this.underlays = [];       // fn(ctx, surface) drawn in board space, over the board but under the selection box (a voice note playing)
    this.wet = null;           // in-progress stroke object
    this.laser = [];           // pointer trail: {x,y,t} world points, never saved
    this.ghosts = [];          // View mode highlighter marks: {obj,t}, fade by themselves, never saved
    /*
     * What an empty board says before anything is on it. Drawn over the board
     * rather than placed on it, the way the laser is: it is not an object, so
     * it cannot be selected, erased, saved, synced, undone or exported, and a
     * board with nothing on it stays a board with nothing on it. Null turns it
     * off. See drawGreeting().
     */
    this.greeting = 'Happy Inking !!';
    this._greetingDrawn = null;   // what the last frame drew, for the suite
    // A Stoic line under the greeting, the board's own (see quotes.js). Drawn
    // the same way and gone at the same moment. Settings turns it off.
    this.showQuote = true;
    this._quoteDrawn = null;
    // Answer covers on their way out: id -> { obj, t0 }. See fadeOut().
    this._fades = new Map();
    this._lockedRev = -1;      // revision the locked-object list was built for
    this._locked = [];
    this._groupRev = -1;       // and the same for the group outlines
    this._groupBoxes = null;
    // Outline every group, or only the one being touched. The app keeps this
    // in step with its settings; the surface does not reach back for it.
    this.showGroupOutlines = true;
    this.selection = new Set();
    this.hoverId = null;
    this._raf = null;
    this._warming = null;      // handle of a queued idle rebuild, see warmFreeze()
    this.wetShape = null;      // { of: stroke, shape } - the clean shape a held stroke has snapped to
    this.wetTail = null;       // where the pen is about to be, drawn ahead of the live stroke - see Interaction.predictTail
    this._onFrame = this._onFrame.bind(this);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(canvas);
    if (canvas.parentElement) ro.observe(canvas.parentElement);
    window.addEventListener('resize', () => this.resize());
    // a move between monitors changes devicePixelRatio without a resize event
    this._watchPixelRatio();
    this.resize(true);
    this.start();
  }

  start() { if (!this._raf) this._raf = requestAnimationFrame(this._onFrame); }

  _watchPixelRatio() {
    const arm = () => {
      const mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener('change', () => { this.resize(); arm(); }, { once: true });
    };
    try { arm(); } catch { /* older engines: the per-frame check still covers it */ }
  }
  /**
   * The object whose text is being typed into right now, as { id, cell }.
   * Set by the text editor. Its text is left off the canvas while the textarea
   * is showing the same words in the same place - see drawObject().
   */
  editing = null;

  invalidate() { this.dirty = true; this._band = null; this._bandOnly = false; this._fullAsked = true; }

  /**
   * Repaint from scratch, frozen copy and all.
   *
   * invalidate() asks for a new frame, but a frame is allowed to reuse the
   * frozen copy of the board when nothing in the document has moved. That is
   * the wrong answer when the change is in HOW things are drawn rather than
   * what they are - a late-arriving font, a picture that finished loading -
   * because the document revision never moves and the copy stays convincingly
   * stale. Throwing the copy away first means the next frame really is drawn
   * again.
   */
  repaintAll() { this._ink = null; this._paper = null; this.invalidate(); }

  /*
   * Repaint only this world-space box on the next frame.
   *
   * Anything that calls plain invalidate() before the frame lands wins - a
   * band and a whole board asked for in the same breath is a whole board, and
   * that is the safe way round. Several bands in one frame are merged, so a
   * fast scrub that reports six times between frames still costs one repaint
   * of the area it covered.
   */
  invalidateBand(box) {
    this.dirty = true;
    // Somebody has already asked for the whole board this frame. A band cannot
    // undo that - the safe direction is always towards painting more.
    if (this._fullAsked) return;
    if (!this._band) { this._band = { ...box }; this._bandOnly = true; return; }
    const b = this._band;
    const x = Math.min(b.x, box.x), y = Math.min(b.y, box.y);
    const r = Math.max(b.x + b.w, box.x + box.w), t = Math.max(b.y + b.h, box.y + box.h);
    this._band = { x, y, w: r - x, h: t - y };
  }

  /**
   * What the frozen copy is a picture OF.
   *
   * Everything that could change the picture is in here: the document
   * revision, where the camera is, how big the buffer is, and which object is
   * being typed into - a cell being edited is deliberately left off the canvas
   * while the textarea shows the same words in the same place. If any of it
   * moves, the copy is a picture of a board that no longer exists, and the
   * board is repainted rather than blitted.
   */
  freezeKey() {
    const cam = this.cam;
    return `${this.freezeRest()}|${cam.x}|${cam.y}`;
  }

  /** Everything in freezeKey() except where the camera has slid to: what a pan leaves the same. */
  freezeRest() {
    const cam = this.cam;
    const ed = this.editing ? `${this.editing.id}:${this.editing.cell || ''}` : '';
    const page = (this.store.doc.background && this.store.doc.background.color) || '';
    return `${this.store.rev}.${this._liveRev || 0}|${cam.z}|${this.width}|${this.height}|${this.dpr}|${ed}|${page}`;
  }

  /**
   * Panning without repainting the board.
   *
   * A pan moves the camera, so the frozen copy no longer matches and the whole board was painted
   * again on every frame of the drag - every stroke in view, and at 50% zoom four times as many are
   * in view as at 100%. On a slower laptop that is more than a frame's worth, and the board lags
   * behind the hand. But a pan changes nothing ON the board: the picture is the same picture, moved.
   * So the copy is slid across by the distance the camera moved, and only the strip that has just
   * come into view is painted. A pan then costs one copy and a thin strip, however full the board.
   *
   * Only for a move of whole device pixels, so the slid pixels are exactly the ones a full paint
   * would make; anything else (a zoom, a fractional step, a big jump) paints in full as before. When
   * the hand stops, the board is painted once in full anyway, so nothing a slide could leave behind
   * outlives the pan.
   */
  _slideFrozen() {
    const ink = this._ink;
    if (this.noSlide || !ink || !ink.cam || ink.rest !== this.freezeRest()) return false;
    if (this.showsGreeting() || this._fades.size) return false;
    const d = this.dpr || 1, cam = this.cam;
    /*
     * At 125% or 150% display scaling a move of whole CSS pixels is not a move of whole device pixels,
     * and only whole device pixels can be slid exactly. So while panning the camera settles on the
     * nearest device pixel - a fraction of a pixel nobody can see - and so does the copy it slides.
     */
    const snap = (v) => Math.round(v * d) / d;
    cam.x = snap(cam.x); cam.y = snap(cam.y);
    if (snap(ink.cam.x) !== ink.cam.x || snap(ink.cam.y) !== ink.cam.y) {
      // a copy taken off the grid: take it again, on the grid, and slide from there next time
      this._ink = this._freezeScene(this.freezeKey());
      return true;
    }
    const fx = (cam.x - ink.cam.x) * d, fy = (cam.y - ink.cam.y) * d;
    const dx = Math.round(fx), dy = Math.round(fy);
    if (Math.abs(fx - dx) > 0.001 || Math.abs(fy - dy) > 0.001) return false;
    const src = ink.canvas, bw = src.width, bh = src.height;
    if (Math.abs(dx) > bw * 0.5 || Math.abs(dy) > bh * 0.5) return false;   // most of it is new: paint it all
    let c = this._inkSpare;
    if (!c || c === src || c.width !== bw || c.height !== bh) {
      c = sharpen(this, document.createElement('canvas'));
      c.width = bw; c.height = bh;
    }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, bw, bh);
    g.drawImage(src, dx, dy);
    // the strips that came into view, in CSS pixels, painted from the board itself
    const w = this.width, h = this.height, sx = dx / d, sy = dy / d;
    const strips = [];
    if (sx > 0) strips.push([0, 0, sx, h]); else if (sx < 0) strips.push([w + sx, 0, -sx, h]);
    if (sy > 0) strips.push([0, 0, w, sy]); else if (sy < 0) strips.push([0, h + sy, w, -sy]);
    const onload = () => { this._ink = null; this.invalidate(); };
    for (const [x, y, sw, sh] of strips) {
      const a = cam.toWorld(x, y), b = cam.toWorld(x + sw, y + sh);
      this.drawScene(g, w, h, onload, { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
    }
    this._inkSpare = src;
    this._inkCanvas = c;
    this._ink = { canvas: c, key: this.freezeKey(), rest: ink.rest, cam: { x: cam.x, y: cam.y }, slid: true };
    return true;
  }

  /**
   * Objects were changed in place, mid-gesture.
   *
   * A drag, a resize or a rotation moves objects on every pointer move but
   * only files the change with the store when the gesture ends, so the
   * document revision does not move while it is going on. The frozen copy is
   * keyed on that revision - and the idle rebuild takes a fresh copy the
   * moment the board settles - so a resize began by blitting the board as it
   * was before the drag: the handles followed the pointer while the object
   * itself sat still, and a text box being narrowed showed its words still
   * laid out at the old width until the drag ended. This moves the key on
   * every such change, so the copy is only ever used for the board it shows.
   */
  touch() {
    this._liveRev = (this._liveRev || 0) + 1;
    this._liveAt = performance.now();
    this.invalidate();
  }

  /**
   * Paint one finished stroke INTO the frozen copy instead of voiding it.
   *
   * Lifting the pen commits the stroke to the document, which moves the
   * revision, which made the frozen copy stale - so the NEXT stroke had to
   * repaint every object on the board before it could draw anything. Writing a
   * word is a dozen short strokes, not one long one, so a crowded board paid
   * that price a dozen times over and the pen visibly stuttered between
   * letters. On 2688 objects pulled right back that was about 48ms a stroke.
   *
   * The stroke just finished is the only thing that changed, so painting only
   * it into the copy leaves the copy correct, and the next stroke starts by
   * blitting a board that is already right. Called by finishStroke(); anything
   * else that changes the document still moves the key and gets a real
   * repaint, which is the safe direction.
   */
  extendFreeze(obj) {
    if (!this._ink || !obj) return false;
    const cam = this.cam;
    const g = this._ink.canvas.getContext('2d');
    g.setTransform(this.dpr * cam.z, 0, 0, this.dpr * cam.z, this.dpr * cam.x, this.dpr * cam.y);
    const onload = () => { this._ink = null; this.invalidate(); };
    const pages = this.store.doc.pages;
    const i = pages.length ? pageIndexForBox(pages, boundsOf(obj)) : -1;
    if (i >= 0) {
      // ink has to be clipped to its own sheet here exactly as it is on screen,
      // or a stroke that ran off the paper would be baked into the copy
      const r = pageRects(pages)[i];
      g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
      drawObject(g, obj, onload, this.editing);
      g.restore();
    } else drawObject(g, obj, onload, this.editing);
    this._ink.key = this.freezeKey();
    return true;
  }

  /**
   * Sync the drawing buffer to the element's real layout box.
   *
   * The element's SIZE is left entirely to CSS (`inset: 0`), so it can never
   * drift from the stage; only the backing store is set here. This is called
   * from resize events and again every frame, where it costs two cached layout
   * reads and returns immediately unless something actually changed - which is
   * what makes it self-correcting after a maximize, a monitor change, or a
   * display-scaling change that fires no event we happened to listen for.
   */
  resize(force = false) {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (!force && w === this.width && h === this.height && dpr === this.dpr) return false;

    this.width = w; this.height = h; this.dpr = dpr;
    this._painted = false;         // the buffer was thrown away with the old size
    const bw = Math.max(1, Math.round(w * dpr)), bh = Math.max(1, Math.round(h * dpr));
    if (this.canvas.width !== bw) this.canvas.width = bw;
    if (this.canvas.height !== bh) this.canvas.height = bh;
    // A window that just changed shape changes where the paper belongs in it:
    // a page centred a moment ago is off to one side now, and nothing else
    // asks for it until the next pan. Cheap, and a no-op on a board with no
    // pages at all.
    this.clampCamera();
    this.invalidate();
    this.onResize?.(w, h);
    return true;
  }

  toWorld(e) {
    const r = this.canvas.getBoundingClientRect();
    return this.cam.toWorld(e.clientX - r.left, e.clientY - r.top);
  }
  toScreenPt(w) { return this.cam.toScreen(w.x, w.y); }
  screenPoint(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  selectionBounds(onScreen = false) {
    let b = null;
    for (const id of this.selection) {
      const o = this.store.get(id);
      if (!o) continue;
      const ob = onScreen ? boxNow(o) : worldBounds(o);
      b = b ? {
        x: Math.min(b.x, ob.x), y: Math.min(b.y, ob.y),
        w: Math.max(b.x + b.w, ob.x + ob.w) - Math.min(b.x, ob.x),
        h: Math.max(b.y + b.h, ob.y + ob.h) - Math.min(b.y, ob.y)
      } : ob;
    }
    return b;
  }

  /** True when every selected object is locked - no transform handles then. */
  selectionIsLocked() {
    if (!this.selection.size) return false;
    for (const id of this.selection) { const o = this.store.get(id); if (o && !o.locked) return false; }
    return true;
  }

  selectionScreenBox(pad = 6) {
    // as it looks on screen: a voice note opened into its player is that wide (moves and resizes use selectionBounds)
    const b = this.selectionBounds(true);
    if (!b) return null;
    const p = this.cam.toScreen(b.x, b.y);
    return { x: p.x - pad, y: p.y - pad, w: b.w * this.cam.z + pad * 2, h: b.h * this.cam.z + pad * 2 };
  }

  static LASER_LIFE = 520;       // ms a point stays visible
  static FADE_MS = 260;          // ms a lifted answer cover takes to melt away

  static GHOST_HOLD = 2600;      // ms a View mode highlight stays at full strength
  static GHOST_FADE = 900;       // ms it then takes to fade away

  /** A highlighter mark made in View mode: shown, then faded, never put on the board. */
  addGhost(obj) {
    this.ghosts.push({ obj, t: performance.now() });
    this.dirty = true;
  }

  pruneGhosts() {
    if (!this.ghosts.length) return;
    const cut = performance.now() - Surface.GHOST_HOLD - Surface.GHOST_FADE;
    this.ghosts = this.ghosts.filter((g) => g.t > cut);
  }

  /** Drop trail points that have faded out. */
  pruneLaser() {
    if (!this.laser.length) return;
    const cut = performance.now() - Surface.LASER_LIFE;
    let i = 0;
    while (i < this.laser.length && this.laser[i].t < cut) i++;
    if (i) this.laser.splice(0, i);
  }

  _onFrame() {
    this._raf = requestAnimationFrame(this._onFrame);
    this.resize();                 // cheap no-op unless the box or DPR moved
    // a fading trail has to keep repainting even when nothing else changed
    if (this.laser.length) { this.pruneLaser(); this.dirty = true; }
    if (this.ghosts.length) { this.pruneGhosts(); this.dirty = true; }
    if (this._fades.size) this.dirty = true;
    if (!this.dirty) return;
    this.dirty = false;
    this.draw();
  }

  /** CSS-pixel coordinates map 1:1 to the canvas after this. */
  screenTransform(ctx = this.ctx) { ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); }

  /**
   * The paper - desk, sheets, ruling, the date - painted ONCE per view and
   * then copied, never re-drawn piecemeal.
   *
   * Erasing repaints only the strip under the eraser. Re-drawing the ruling
   * inside that strip gave pixels that were very nearly, but not exactly, the
   * ones the full paint had made: a graphics card smooths a line a hair
   * differently when it is cut by a clip, and at 125% or 150% display scaling
   * that showed as faint boxes along the eraser's path on dark boards and
   * notebook paper. A straight copy of pixels from one picture of the paper
   * cannot differ from itself, whatever the card does - so the strip and the
   * whole board now both take their paper from the same picture. It is
   * redrawn only when something about the paper changes: the view, the size,
   * the board's colour or pattern, its pages, the theme or the language.
   */
  _paintPaper(ctx, w, h, pages) {
    const bg = this.store.doc.background;
    const d = this.dpr || 1;
    const bw = ctx.canvas.width, bh = ctx.canvas.height;
    // a canvas of another size (an export, a test probe) just paints directly
    if (bw !== Math.round(w * d) || bh !== Math.round(h * d) || typeof document === 'undefined') {
      drawBackground(ctx, bg, this.cam, Math.max(w, bw / d), Math.max(h, bh / d), pages);
      return;
    }
    const cam = this.cam;
    const key = [bw, bh, d, cam.x, cam.y, cam.z, isDarkBoard(), currentLanguage(),
      JSON.stringify(bg), JSON.stringify(pages)].join('|');
    let p = this._paper;
    if (!p || p.key !== key) {
      const c = (p && p.canvas) || sharpen(this, document.createElement('canvas'));
      if (c.width !== bw || c.height !== bh) { c.width = bw; c.height = bh; }
      const g = c.getContext('2d', { alpha: false });
      g.setTransform(d, 0, 0, d, 0, 0);
      /*
       * Paint the whole buffer, not just w x h CSS pixels. At 125% a window
       * 1426.4 CSS pixels wide has a buffer 1783 device pixels wide, but
       * 1426 x 1.25 only reaches 1782.5 - the last column was half painted,
       * half left black, and came out grey. Repainting every frame used to
       * hide that (the half-coverage piled up towards the right colour); a
       * picture painted once does not get that second chance.
       */
      drawBackground(g, bg, cam, bw / d, bh / d, pages);
      p = this._paper = { key, canvas: c };
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(p.canvas, 0, 0);
    ctx.restore();
  }

  /** Background and every object, in world space. No selection chrome. */
  /**
   * Paint the board, or only the band `clip` of it. While a band is painted, render.js is told which
   * part of the board that is (setPaintBand), so an imported page skips its blurred drop shadow when
   * the band is nowhere near its edge - rubbing out notes on a PDF page no longer repaints the
   * shadow of the whole page on every move.
   */
  drawScene(ctx, w = this.width, h = this.height, onload = () => this.invalidate(), clip = null) {
    if (!clip) return this._drawScene(ctx, w, h, onload, null);
    setPaintBand(clip);
    try { return this._drawScene(ctx, w, h, onload, clip); } finally { setPaintBand(null); }
  }

  _drawScene(ctx, w = this.width, h = this.height, onload = () => this.invalidate(), clip = null) {
    const cam = this.cam;
    this.screenTransform(ctx);
    const pages = this.store.doc.pages;
    /*
     * `clip` is a world-space box: paint ONLY that, and leave the rest of the
     * canvas holding the pixels it already had.
     *
     * An eraser changes the document on every move, so the frozen copy a pen
     * stroke leans on is void and the whole board was being repainted - on
     * 2688 objects pulled right back, far more than a frame's worth, every
     * move. But an eraser only ever changes the ink it is passing over. The
     * band under it is a few hundred pixels; the other several million have
     * not changed and do not need touching.
     */
    if (clip) {
      const a = cam.toScreen(clip.x, clip.y);
      const b = cam.toScreen(clip.x + clip.w, clip.y + clip.h);
      /*
       * The band's edges must fall on whole DEVICE pixels, not whole CSS
       * pixels. At 125% or 150% display scaling a CSS-pixel edge lands part of
       * the way through a device pixel, so the clip only half-covers that row
       * of pixels - and the desk colour, the sheet and the ruling are each
       * blended into it a second time over what was already there. On a white
       * page that is invisible; on a dark board or notebook paper it left a
       * faint box outline behind every move of the eraser.
       */
      const d = this.dpr || 1;
      const x0 = Math.floor(a.x * d - 1) / d, y0 = Math.floor(a.y * d - 1) / d;
      const x1 = Math.ceil(b.x * d + 1) / d, y1 = Math.ceil(b.y * d + 1) / d;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
      ctx.clip();
    }
    this._paintPaper(ctx, w, h, pages);

    ctx.setTransform(this.dpr * cam.z, 0, 0, this.dpr * cam.z, this.dpr * cam.x, this.dpr * cam.y);

    const view = cam.viewport(w, h);
    const pad = 64 / cam.z;
    const vbox = { x: view.x - pad, y: view.y - pad, w: view.w + pad * 2, h: view.h + pad * 2 };

    /*
     * Walk the document in place rather than building a copy of it.
     *
     * `store.objects` is a getter that maps and filters the whole order array
     * into a NEW array every time it is read - 2688 objects allocated, on
     * every frame, only to be thrown away. Reading the same two fields
     * directly costs nothing and allocates nothing, which matters most on
     * exactly the boards where the frame was already tight.
     */
    const visible = [];
    const objs = this.store.doc.objects;
    const grow = clip ? 3 / ((this.dpr || 1) * cam.z) : 0;
    const clipHit = clip ? { x: clip.x - grow, y: clip.y - grow, w: clip.w + grow * 2, h: clip.h + grow * 2 } : null;
    for (const id of this.store.doc.order) {
      const o = objs[id];
      if (!o) continue;
      const wb = worldBounds(o);
      if (!boxesIntersect(vbox, wb)) continue;
      // Outside the band being repainted: its pixels are already right. The band is painted a device
      // pixel wider than asked (see above), so anything reaching into that extra pixel is drawn too, or
      // the paper laid down there would leave a nick in its edge.
      if (clipHit && !boxesIntersect(clipHit, wb)) continue;
      visible.push(o);
    }

    // colouring pages: their lines over everything (see drawLineArtOver). The screen frame does this once
    // itself, after the ink being written is on too; everything else drawn from here gets it here.
    const lines = this._screenFrame ? null : visible.filter(isLineArt);
    if (!pages.length) {
      for (const o of visible) drawObject(ctx, o, onload, this.editing);
      if (lines && lines.length) drawLineArtOver(ctx, lines, onload);
      if (clip) ctx.restore();
      return;
    }

    // Each sheet clips its own contents, so ink can never spill into the
    // gutter or onto a neighbouring page. Objects that belong to no sheet are
    // content from a board saved before clipping existed that the user chose
    // to keep - they stay visible on the desk rather than vanishing, which is
    // the whole point of having asked.
    const rects = pageRects(pages);
    const buckets = rects.map(() => []);
    const loose = [];
    for (const o of visible) {
      const i = pageIndexForBoxIn(rects, boundsOf(o));
      if (i >= 0) buckets[i].push(o); else loose.push(o);
    }
    for (const o of loose) drawObject(ctx, o, onload, this.editing);
    for (let i = 0; i < rects.length; i++) {
      if (!buckets[i].length) continue;
      const r = rects[i];
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      for (const o of buckets[i]) drawObject(ctx, o, onload, this.editing);
      ctx.restore();
    }
    if (lines && lines.length) drawLineArtOver(ctx, lines, onload, rects);
    if (clip) ctx.restore();
  }

  /**
   * The colouring pages on this board (pictures marked lineArt), worked out once per change. The same
   * list comes back for as long as the pages themselves are unchanged - colouring on them moves the
   * board's revision with every stroke, and that alone must not make the screen lay them out again.
   */
  lineArt() {
    const doc = this.store.doc, rev = this.store.rev;
    const c = this._lineArtCache;
    if (c && c.rev === rev && c.doc === doc) return c.list;
    const list = [];
    for (const id of doc.order) { const o = doc.objects[id]; if (isLineArt(o)) list.push(o); }
    const sig = list.map((o) => [o.id, o.x, o.y, o.w, o.h, o.rotation || 0, o.flipX ? 1 : 0, o.flipY ? 1 : 0, o.crop ? JSON.stringify(o.crop) : '', (o.src || '').length, (o.src || '').slice(-32)].join(',')).join('|')
      + '#' + JSON.stringify(doc.pages || []);
    const same = c && c.doc === doc && c.sig === sig;
    this._lineArtCache = { rev, doc, sig, list: same ? c.list : list };
    return this._lineArtCache.list;
  }

  /**
   * Lay the colouring pages' lines over the frame just painted on screen - after the ink being
   * written, so even a line in progress goes under them. `band`: only that part of the screen was
   * repainted this frame, and only that part may be laid over again (twice over would darken the
   * soft edges of the lines a little more with every eraser move).
   *
   * The pages are big pictures, and scaling one down to the screen every frame is real work - several
   * milliseconds on a good PC, on every frame of the pen. So they are scaled once into a screen-sized
   * layer (white wherever there is no page), kept until the view or the pages change, and each frame
   * only lays that layer over with multiply, pixel for pixel - white leaves the colour as it is, black
   * stays black. Same picture, a fraction of the cost.
   */
  _lineArtOverScreen(ctx, band) {
    const list = this.lineArt();
    if (!list.length) { this._lineLayer = null; return; }
    const cam = this.cam, d = this.dpr || 1;
    const view = cam.viewport(this.width, this.height);
    const shown = list.filter((o) => boxesIntersect(view, worldBounds(o)));
    if (!shown.length) return;
    const bw = Math.max(1, Math.round(this.width * d)), bh = Math.max(1, Math.round(this.height * d));
    let L = this._lineLayer;
    if (!L || L.list !== list || L.x !== cam.x || L.y !== cam.y || L.z !== cam.z || L.w !== bw || L.h !== bh || L.d !== d || L.stale) {
      const c = this._ownCanvas('_lineCanvas');
      const g = c.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalCompositeOperation = 'source-over';
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, c.width, c.height);
      g.setTransform(d * cam.z, 0, 0, d * cam.z, d * cam.x, d * cam.y);
      const rects = pageRects(this.store.doc.pages);
      // drawn plainly onto white: a page laid on white is the page
      const lost = () => { if (this._lineLayer) this._lineLayer.stale = true; this._ink = null; this.invalidate(); };
      for (const o of shown) {
        if (!getImage(o.src, lost)) continue;        // not decoded yet: no grey stand-in over the colour
        g.save();
        if (rects.length) { let k = -1; try { k = pageIndexForBoxIn(rects, boundsOf(o)); } catch { k = -1; }
          if (k >= 0) { const r = rects[k]; g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip(); } }
        try { drawObject(g, o.kind === 'page' ? { ...o, kind: undefined, label: undefined } : o, () => { if (this._lineLayer) this._lineLayer.stale = true; this._ink = null; this.invalidate(); }); } catch {}
        g.restore();
      }
      // the part of the screen the pages cover: the only part that needs laying over
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const o of shown) {
        const wb = worldBounds(o);
        const p = cam.toScreen(wb.x, wb.y), q = cam.toScreen(wb.x + wb.w, wb.y + wb.h);
        x0 = Math.min(x0, p.x, q.x); y0 = Math.min(y0, p.y, q.y); x1 = Math.max(x1, p.x, q.x); y1 = Math.max(y1, p.y, q.y);
      }
      const area = { x: Math.max(0, Math.floor(x0 * d) - 1), y: Math.max(0, Math.floor(y0 * d) - 1) };
      area.w = Math.min(bw, Math.ceil(x1 * d) + 1) - area.x; area.h = Math.min(bh, Math.ceil(y1 * d) + 1) - area.y;
      L = this._lineLayer = { list, x: cam.x, y: cam.y, z: cam.z, w: bw, h: bh, d, canvas: c, area, stale: false };
      this.lineLayerBuilds = (this.lineLayerBuilds || 0) + 1;
    }
    let { x, y, w, h } = L.area;
    if (band) {
      // the same device-pixel-aligned box drawScene painted (see _drawScene)
      const a = cam.toScreen(band.x, band.y), b = cam.toScreen(band.x + band.w, band.y + band.h);
      const bx0 = Math.floor(a.x * d - 1), by0 = Math.floor(a.y * d - 1), bx1 = Math.ceil(b.x * d + 1), by1 = Math.ceil(b.y * d + 1);
      const nx = Math.max(x, bx0), ny = Math.max(y, by0);
      w = Math.min(x + w, bx1) - nx; h = Math.min(y + h, by1) - ny; x = nx; y = ny;
    }
    if (w <= 0 || h <= 0) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'multiply';
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(L.canvas, x, y, w, h, x, y, w, h);
    ctx.restore();
  }

  _blitFrozen(ctx) {
    // Both canvases already have the same rounded device-pixel dimensions.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this._ink.canvas, 0, 0);
  }

  /** Paint the scene into an offscreen buffer we can blit while inking. */
  _freezeScene(key) {
    const bw = Math.max(1, Math.round(this.width * this.dpr));
    const bh = Math.max(1, Math.round(this.height * this.dpr));
    /*
     * The buffer is reused between strokes.
     *
     * Allocating a fresh full-screen canvas for every stroke is real work at
     * the exact moment somebody is putting pen to board - on a big display,
     * several megabytes a stroke, cleared and thrown away, all day. The frame
     * inside it is never trusted on age: freezeKey() decides whether it is
     * still a picture of the board as it is now, and it is repainted the
     * moment it is not.
     */
    let c = this._inkCanvas;
    if (!c || c.width !== bw || c.height !== bh) {
      c = sharpen(this, document.createElement('canvas'));
      c.width = bw; c.height = bh;
      this._inkCanvas = c;
    }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, bw, bh);
    // an image that finishes decoding mid-stroke has to invalidate the freeze,
    // or it would not appear until the pen lifted
    // the frozen copy is the board WITHOUT the colouring pages' lines laid over: the screen frame lays them
    // over once on top of it (and of the ink being written); in the copy as well, they would go over twice
    const was = this._screenFrame;
    this._screenFrame = true;
    try { this.drawScene(g, this.width, this.height, () => { this._ink = null; this.invalidate(); }); }
    finally { this._screenFrame = was; }
    return { canvas: c, key, rest: this.freezeRest(), cam: { x: this.cam.x, y: this.cam.y } };
  }

  /*
   * Very full boards.
   *
   * Painting a board means handing every object on it to the graphics card, and the card then
   * draws them all before the screen can show anything else. On a few thousand strokes that is a
   * blink. On fifteen thousand - an ink-wash painting made of washes laid over washes - it was
   * seconds on a phone, all of it in one piece: the app could not take a single touch meanwhile,
   * and Android offered to close it. Opening the board, every zoom and the settle after every pan
   * each paid that, and the idle rebuild of the frozen copy paid it a second time straight after.
   *
   * So a board this full is painted a slice at a time: a few hundred objects a frame into a
   * picture of its own, while the screen keeps showing the last finished picture moved and scaled
   * to where the camera now is (or, on a board just opened, the part painted so far). When the
   * last slice is in, that picture becomes the frozen copy and the screen blits it. Every frame in
   * between is short, so touches, pinches and the back button are answered all the way through.
   *
   * Only the camera and content changing go this way. Something being dragged, resized or rotated
   * changes on every pointer move and has to be seen moving, so those frames paint at once as they
   * always have - and that one paint is then kept as the frozen copy rather than painted again.
   * Boards below HEAVY objects never reach any of this.
   */
  static HEAVY = 3000;           // objects on the board before any of this applies
  static HEAVY_VISIBLE = 1500;   // and in view: zoomed into a corner, a full board is a light one
  static HEAVY_SLICE = 300;      // most objects painted in one frame
  static HEAVY_MS = 8;           // and no more than this long spent handing them over

  _isHeavy() { return !this.noProgressive && this.store.doc.order.length >= Surface.HEAVY; }

  /** Everything in view, in the order drawScene() paints it, with the sheet each belongs to (-1 for none). */
  _paintOrder(w, h) {
    const cam = this.cam;
    const view = cam.viewport(w, h);
    const pad = 64 / cam.z;
    const vbox = { x: view.x - pad, y: view.y - pad, w: view.w + pad * 2, h: view.h + pad * 2 };
    const objs = this.store.doc.objects, pages = this.store.doc.pages;
    const visible = [];
    for (const id of this.store.doc.order) {
      const o = objs[id];
      if (o && boxesIntersect(vbox, worldBounds(o))) visible.push(o);
    }
    if (!pages.length) return { items: visible.map((o) => [o, -1]), rects: [] };
    const rects = pageRects(pages);
    const buckets = rects.map(() => []);
    const loose = [];
    for (const o of visible) {
      const i = pageIndexForBoxIn(rects, boundsOf(o));
      if (i >= 0) buckets[i].push(o); else loose.push(o);
    }
    const items = loose.map((o) => [o, -1]);
    buckets.forEach((b, i) => { for (const o of b) items.push([o, i]); });
    return { items, rects };
  }

  /** Paint items[from..to) of a _paintOrder() list, each sheet's ink clipped to its sheet. */
  _paintRun(g, order, from, to, onload) {
    let i = from;
    while (i < to) {
      const page = order.items[i][1];
      let j = i;
      while (j < to && order.items[j][1] === page) j++;
      if (page >= 0) {
        const r = order.rects[page];
        g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
      }
      for (let k = i; k < j; k++) drawObject(g, order.items[k][0], onload, this.editing);
      if (page >= 0) g.restore();
      i = j;
    }
  }

  /** A full-size canvas kept for one purpose, made again only when the screen changes size. */
  _ownCanvas(name) {
    const bw = Math.max(1, Math.round(this.width * this.dpr)), bh = Math.max(1, Math.round(this.height * this.dpr));
    let c = this[name];
    if (!c || c.width !== bw || c.height !== bh) {
      c = sharpen(this, document.createElement('canvas'));
      c.width = bw; c.height = bh;
      this[name] = c;
    }
    return c;
  }

  /** Copy one picture over another, pixel for pixel. */
  _blit(from, to) {
    const g = to.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, to.width, to.height);
    g.drawImage(from, 0, 0);
  }

  /**
   * Remember a finished picture of a very full board, and where the camera was for it, so it can
   * stand in - moved and scaled - while the next one is painted. A copy of its own: the frozen
   * copy's canvases are reused and repainted as the board moves.
   */
  _keepShown(ink) {
    if (!ink || !ink.cam || !this._isHeavy()) return;
    const c = this._ownCanvas('_shownCanvas');
    if (ink.canvas.width !== c.width || ink.canvas.height !== c.height) return;
    this._blit(ink.canvas, c);
    this._shown = { canvas: c, cam: { x: ink.cam.x, y: ink.cam.y, z: this.cam.z }, doc: this.store.doc.id, dpr: this.dpr };
  }

  /** The remembered picture, if it is of this board at this screen size. */
  _shownFor(ctx) {
    const s = this._shown;
    return s && s.doc === this.store.doc.id && s.dpr === (this.dpr || 1)
      && s.canvas.width === ctx.canvas.width && s.canvas.height === ctx.canvas.height ? s : null;
  }

  /** The board was just painted on screen in full (overlays not yet on top): that is the frozen copy. */
  _snapshotScreen() {
    const c = this._ownCanvas('_inkCanvas');
    if (this.canvas.width !== c.width || this.canvas.height !== c.height) return;
    this._blit(this.canvas, c);
    this._ink = { canvas: c, key: this.freezeKey(), rest: this.freezeRest(), cam: { x: this.cam.x, y: this.cam.y } };
    this._keepShown(this._ink);
  }

  /**
   * Paint a very full board a slice at a time. Returns false when the board is not that full, or
   * the frame has to be painted at once (something is being dragged), and the caller paints
   * normally. See the note above HEAVY.
   */
  _paintHeavy(ctx, w, h) {
    if (!this._isHeavy() || this._fades.size || this.showsGreeting()) { this._build = null; return false; }
    if (performance.now() - (this._liveAt ?? -1e9) < 250) { this._build = null; return false; }
    const cam = this.cam, d = this.dpr || 1, key = this.freezeKey();
    let b = this._build;
    const fresh = !b || b.key !== key;
    if (b && b.key !== key) {
      // The camera moved before the picture was finished. On a board just opened there is no older
      // picture to stand in, so the part painted so far does, moved along with the camera.
      if (!this._shownFor(ctx) && b.i > 0) {
        const c = this._ownCanvas('_shownCanvas');
        this._blit(b.canvas, c);
        this._shown = { canvas: c, cam: { ...b.cam }, doc: this.store.doc.id, dpr: d };
      }
      b = this._build = null;
    }
    if (!b) {
      const order = this._paintOrder(w, h);
      if (order.items.length < Surface.HEAVY_VISIBLE) return false;
      const canvas = this._ownCanvas('_buildCanvas');
      const g = canvas.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      this.screenTransform(g);
      this._paintPaper(g, w, h, this.store.doc.pages);
      b = this._build = { key, rest: this.freezeRest(), cam: { x: cam.x, y: cam.y, z: cam.z }, order, i: 0, canvas, g, frames: 0 };
    }
    // a picture that finishes decoding while this is under way: start again, so it is in it
    const onload = () => { this._build = null; this._ink = null; this.invalidate(); };
    const t0 = performance.now();
    let n = 0;
    b.g.setTransform(d * cam.z, 0, 0, d * cam.z, d * cam.x, d * cam.y);
    // A frame that has just moved the camera paints nothing yet: in a pinch or a fling that is every
    // frame, and each would be thrown away by the next. The picture standing in is enough meanwhile.
    while (!fresh && b.i < b.order.items.length && n < Surface.HEAVY_SLICE && performance.now() - t0 < Surface.HEAVY_MS) {
      const end = Math.min(b.order.items.length, b.i + 50);
      this._paintRun(b.g, b.order, b.i, end, onload);
      n += end - b.i; b.i = end;
    }
    b.frames++;
    if (this._build !== b) return false;            // an image arrived mid-slice; paint normally this frame
    if (b.i >= b.order.items.length) {
      // done: this picture is the frozen copy now, and the screen shows it
      const c = this._ownCanvas('_inkCanvas');
      this._blit(b.canvas, c);
      this._ink = { canvas: c, key, rest: b.rest, cam: { x: b.cam.x, y: b.cam.y } };
      this._keepShown(this._ink);
      this._build = null;
      this.heavyBuilds = (this.heavyBuilds || 0) + 1;
      this.lastHeavyFrames = b.frames;
      // pixel for pixel: at 125% scaling w x dpr is not a whole number, and a scaled copy would soften every edge
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(c, 0, 0);
      ctx.restore();
      return true;
    }
    this.dirty = true;                               // keep the frames coming until it is finished
    const shown = this._shownFor(ctx);
    if (shown) {
      // the last finished picture, moved and scaled to where the camera is now, on fresh paper
      this._paintPaper(ctx, w, h, this.store.doc.pages);
      const k = cam.z / shown.cam.z;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(shown.canvas, d * (cam.x - shown.cam.x * k), d * (cam.y - shown.cam.y * k), shown.canvas.width * k, shown.canvas.height * k);
      ctx.restore();
    } else {
      // a board just opened: what has been painted so far
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(b.canvas, 0, 0);
      ctx.restore();
    }
    return true;
  }

  /**
   * Take the photograph before it is needed.
   *
   * The board keeps a frozen copy of itself and blits that instead of drawing
   * every object again - which is what makes a crowded board usable at all.
   * Pan, zoom or open a board and that copy is a picture of somewhere else, so
   * it is thrown away. Nothing then takes a new one until something asks, and
   * the thing that asks is a pen touching down: the first stroke after moving
   * around paid for repainting the entire board before any ink could appear.
   * Around 80ms on five thousand strokes, all of it in the worst possible
   * place.
   *
   * The time was already there, unused. Between the hand stopping and the pen
   * landing there is always a gap - reaction time, deciding where to draw -
   * and it is far longer than the repaint. So the copy is taken during that
   * gap instead, and the pen finds it waiting.
   *
   * Nothing on the drawing path waits for this. A stroke that starts first
   * takes the old route and pays what it pays today; the copy is simply not
   * ready yet, which is exactly the situation before any of this existed. The
   * key is read when the work RUNS rather than when it is scheduled, so a
   * second pan mid-wait produces a copy of where the board ended up rather
   * than a stale one nobody wants.
   */
  /** Is a pointer gesture under way? The interaction layer answers (see Interaction); alone, nothing is. */
  busy() { return typeof this.isBusy === 'function' ? !!this.isBusy() : false; }

  warmFreeze() {
    // A timer handle of 0 is a real handle. `!= null` so a queued rebuild is
    // never mistaken for "nothing queued" and scheduled a second time.
    if (this._warming != null) return;
    const run = () => {
      this._warming = null;
      // Something is being drawn: the live path owns the copy and builds its
      // own. Stepping in here would repaint the board underneath a moving pen.
      if (this.wet || this.laser.length || this.ghosts.length) return;
      /*
       * A hand is still at work - an eraser rubbing, something being dragged. Each move changes the
       * board, so a copy taken now is stale a frame later, and taking it means painting the WHOLE
       * board: on a board with a PDF page in view that was a full page repaint in nearly every gap
       * between eraser moves (78 in a two-second rub), which is what made the eraser drag there.
       * The copy is taken once, when the hand lifts.
       */
      if (this.busy()) return;
      // A very full board builds its copy a slice a frame; a rebuild here would do it all in one go.
      if (this._build) return;
      const key = this.freezeKey();
      if (this._ink && this._ink.key === key) return;
      this._ink = this._freezeScene(key);
    };
    this._warming = (typeof requestIdleCallback === 'function')
      ? requestIdleCallback(run, { timeout: 300 })
      : setTimeout(run, 120);
  }

  /**
   * View mode highlights. Each is painted onto a layer of its own and laid
   * over the board at its own strength, because a highlighter already sets
   * its own see-through-ness when it draws - fading it has to happen on top.
   */
  _drawGhosts(ctx) {
    const now = performance.now();
    const W = ctx.canvas.width, H = ctx.canvas.height;
    let layer = this._ghostLayer;
    if (!layer || layer.width !== W || layer.height !== H) {
      layer = this._ghostLayer = sharpen(this, document.createElement('canvas'));
      layer.width = W; layer.height = H;
    }
    const g = layer.getContext('2d');
    // every mark still at full strength shares one pass; only the fading ones need one each
    const groups = [];
    for (const ghost of this.ghosts) {
      const age = now - ghost.t;
      const strength = age < Surface.GHOST_HOLD ? 1 : 1 - (age - Surface.GHOST_HOLD) / Surface.GHOST_FADE;
      if (strength <= 0) continue;
      if (strength === 1 && groups.length && groups[0].strength === 1) groups[0].objs.push(ghost.obj);
      else if (strength === 1) groups.unshift({ strength, objs: [ghost.obj] });
      else groups.push({ strength, objs: [ghost.obj] });
    }
    for (const { strength, objs } of groups) {
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, W, H);
      for (const obj of objs) this._drawWet(g, obj);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = strength;
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    }
  }

  /** The stroke under the pen, clipped to its own sheet. */
  _drawWet(ctx, only = undefined) {
    const cam = this.cam, pages = this.store.doc.pages;
    ctx.setTransform(this.dpr * cam.z, 0, 0, this.dpr * cam.z, this.dpr * cam.x, this.dpr * cam.y);
    const onload = () => this.invalidate();
    const one = (obj, shape = false) => {
      if (!obj || (!shape && (!obj.points || obj.points.length < 2))) return;
      const wi = pages.length ? pageIndexForBox(pages, boundsOf(obj)) : -1;
      if (wi >= 0) {
        const r = pageRects(pages)[wi];
        ctx.save(); ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();
        drawObject(ctx, obj, onload);
        ctx.restore();
      } else drawObject(ctx, obj, onload);
    };
    /*
     * A stroke the ruler cut in two is still one gesture in flight. The pieces
     * already drawn are not on the board yet - they are committed together on
     * lift - so they are painted here alongside the live one, or the first half
     * of the line would vanish the moment the pen came out the other side.
     */
    if (only !== undefined) { one(only); return; }
    if (this.wetPieces) for (const piece of this.wetPieces) one(piece);
    // held still and straightened: the clean shape stands in for the ink until the pen lifts
    // (see Interaction.snapToShape). Tied to that very stroke, so it can never outlive it.
    if (this.wet && this.wetShape && this.wetShape.of === this.wet) { one(this.wetShape.shape, true); return; }
    // the predicted tail (see Interaction.predictTail): only while it still belongs to these very points
    const tail = this.wetTail;
    if (this.wet && tail && tail.forPts === this.wet.points && tail.len === this.wet.points.length && tail.points.length) {
      one({ ...this.wet, points: this.wet.points.concat(tail.points) });
    } else one(this.wet);
  }

  /**
   * Paint the board.
   *
   * While a stroke is in flight the rest of the board cannot change, so it is
   * painted once into an offscreen canvas and blitted after that. Handwriting
   * on an imported page used to repaint every page bitmap under the nib on
   * every pointer move; now a stroke costs one blit and one polyline no matter
   * how heavy the page beneath it is. The cache is keyed on the document
   * revision, the camera and the buffer size, so anything that could change
   * the picture drops it automatically.
   */
  draw() {
    const w = this.width, h = this.height;
    if (!w || !h) return;
    this._screenFrame = true;
    try { this._drawFrame(); } finally { this._screenFrame = false; }
  }

  _drawFrame() {
    const { ctx, cam } = this;
    const w = this.width, h = this.height;
    let bandPainted = null;
    // default ink asks the page whether it is dark, so the page has to be this board's
    setPageColor(this.store.doc.background && this.store.doc.background.color);

    /*
     * The laser repaints on every single frame while it fades, and nothing
     * underneath it can change while it does - it is a pointing device, it
     * writes nothing into the document. Redrawing the whole board 60 times a
     * second for a trail that is a dozen points long is what made the laser
     * crawl on a heavy board; it now blits the same frozen copy a stroke uses.
     */
    if (this.wet || this.laser.length || this.ghosts.length) {
      const key = this.freezeKey();
      // View mode highlights while the hand moves the board: slide the copy along, as an ordinary pan does
      const sliding = this.ghosts.length && !this.wet && !this.laser.length && this._ink && this._ink.key !== key && this._slideFrozen();
      if (!sliding && (!this._ink || this._ink.key !== key)) this._ink = this._freezeScene(key);
      if (sliding) {
        // and painted in full once the hand stops, exactly as after an ordinary pan
        clearTimeout(this._slideSettle);
        this._slideSettle = setTimeout(() => {
          this.slideSettles = (this.slideSettles || 0) + 1;
          if (this._ink && this._ink.slid && this._ink.key === this.freezeKey()) { this._keepShown(this._ink); this._ink = null; this.invalidate(); }
        }, 300);
      }
      this._blitFrozen(ctx);
      if (this.ghosts.length) this._drawGhosts(ctx);
      if (this.wet) this._drawWet(ctx);
    } else if (this._bandOnly && this._band && this._painted && !this.showsGreeting() && !this._fades.size) {
      /*
       * Only the band that changed. The rest of the canvas keeps the pixels it
       * already has, which is the whole point: on a big board an eraser move
       * costs the area under the eraser rather than the entire document.
       *
       * `_painted` is the guard. A band is only meaningful on top of a frame
       * that is already correct, so the very first paint after a resize, a
       * board load or a camera move is always the full one.
       */
      this.drawScene(ctx, w, h, () => this.invalidate(), this._band);
      bandPainted = this._band;
    } else if (this._ink && this._ink.key === this.freezeKey()) {
      /*
       * Nothing has changed since the copy was taken, so blit it.
       *
       * This is the frame AFTER a pen lift, and on a crowded board it was the
       * whole remaining cost of handwriting. Printing rather than joining
       * letters means a lift after every letter, and each lift landed here and
       * repainted all 2688 objects - measured at 32ms a letter, worst case
       * over 100ms, while the strokes themselves cost 0.02ms a move.
       *
       * The key is what makes this safe rather than a stale-picture bug: it
       * carries the document revision, the camera, the buffer size and the
       * cell being typed into, and every document change goes through the
       * store and moves the revision. If the key still matches, the copy is
       * this board, and blitting it is the same picture as painting it.
       */
      this._blitFrozen(ctx);
      this._painted = true;
    } else if (this._slideFrozen()) {
      // a pan: the copy slid along and the new strip painted - see _slideFrozen()
      this._blitFrozen(ctx);
      this._painted = true;
      clearTimeout(this._slideSettle);
      this._slideSettle = setTimeout(() => {
        this.slideSettles = (this.slideSettles || 0) + 1;
        if (this._ink && this._ink.slid && this._ink.key === this.freezeKey()) { this._keepShown(this._ink); this._ink = null; this.invalidate(); }
      }, 300);
    } else if (this._paintHeavy(ctx, w, h)) {
      // a very full board, painted a slice a frame - see _paintHeavy()
      this._painted = true;
    } else {
      /*
       * A late-decoding image has to drop the frozen copy as well as ask for a
       * repaint. Asking for a repaint alone would find the key unchanged - an
       * image arriving is not a document change - and blit the copy that was
       * taken before the picture existed, so it would never appear.
       */
      this.drawScene(ctx, w, h, () => { this._ink = null; this.invalidate(); });
      this._painted = true;
      // On a very full board the picture just painted IS the frozen copy: keep it, rather than have the
      // idle rebuild paint every object a second time a moment later.
      if (this._isHeavy()) this._snapshotScreen();
    }

    // colouring pages: the lines go over whatever was just painted, the ink being written included
    this._lineArtOverScreen(ctx, bandPainted);

    /*
     * "How much needs painting" is a question about ONE frame.
     *
     * Cleared here rather than in the frame loop, because draw() is reached by
     * other routes - an export, a test, a forced repaint - and a flag left
     * standing from a previous frame quietly turns every later band request
     * into a whole-board repaint. Which is exactly what it did.
     */
    this._fullAsked = false;
    this._band = null;
    this._bandOnly = false;

    // The board is drawn and nothing is in flight: a good moment to have the
    // frozen copy ready for whatever comes next. See warmFreeze().
    if (!this.wet && !this.laser.length && !this.ghosts.length && !this._build && !this.busy()
        && (!this._ink || this._ink.key !== this.freezeKey())) this.warmFreeze();

    // ---- screen-space overlays (CSS pixels) ----
    // Never cached: selection handles, hover and lock badges have to track the
    // pointer, and they are cheap.
    this.screenTransform();
    const view = cam.viewport(w, h);
    const pad = 64 / cam.z;
    const vbox = { x: view.x - pad, y: view.y - pad, w: view.w + pad * 2, h: view.h + pad * 2 };

    if (this.hoverId && !this.selection.has(this.hoverId)) {
      const o = this.store.get(this.hoverId);
      if (o) {
        const b = worldBounds(o);
        const p = cam.toScreen(b.x, b.y);
        ctx.save();
        ctx.strokeStyle = 'rgba(0,120,212,0.35)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(p.x - 3, p.y - 3, b.w * cam.z + 6, b.h * cam.z + 6);
        ctx.restore();
      }
    }

    /*
     * Locked objects wear a badge. Finding them used to mean walking the whole
     * document on every single frame - on a board with a thousand strokes that
     * is a thousand checks per frame, for a handful of badges, while the pen is
     * moving. Which objects are locked can only change when the document does,
     * so the list is kept and rebuilt on the revision instead.
     */
    if (this._lockedRev !== this.store.rev) {
      this._lockedRev = this.store.rev;
      this._locked = this.store.objects.filter((o) => o && o.locked);
    }
    for (const o of this._locked) {
      if (!boxesIntersect(vbox, worldBounds(o))) continue;
      drawLockedOutline(ctx, cam, o);
      drawLockBadge(ctx, cam, o);
    }

    /*
     * Groups worth pointing out: the one being touched, and the one under the
     * cursor. Their outlines are measured when the document changes rather
     * than every frame, for the same reason the locked list is.
     */
    const active = new Set();
    for (const id of this.selection) {
      const o = this.store.get(id);
      if (o?.groupId) active.add(o.groupId);
    }
    const hovered = this.hoverId ? this.store.get(this.hoverId) : null;
    if (hovered?.groupId) active.add(hovered.groupId);
    // Every group on the board is outlined, faintly, so that a finished poster
    // says which of its parts are tied together without being prodded first.
    // Anyone who finds that busy can switch it off in Settings.
    const showAll = this.showGroupOutlines !== false;
    const gids = showAll ? null : active;
    if (showAll || gids.size) {
      if (this._groupRev !== this.store.rev || !this._groupBoxes) {
        this._groupRev = this.store.rev;
        this._groupBoxes = new Map();
        for (const o of this.store.objects) {
          if (!o?.groupId) continue;
          const b = worldBounds(o);
          const cur = this._groupBoxes.get(o.groupId);
          if (!cur) {
            this._groupBoxes.set(o.groupId, { x: b.x, y: b.y, r: b.x + b.w, d: b.y + b.h, name: o.groupName || '' });
            continue;
          }
          /*
           * Every member has to agree on the name for it to be shown.
           *
           * The name is stored on the pieces, so one piece carrying a name the
           * others do not is not a group called that - it is a leftover from
           * some earlier grouping. Taking the first one found would let an old
           * name reappear on a group nobody gave it to, which is worse than
           * showing no name at all.
           */
          if ((o.groupName || '') !== cur.name) cur.name = '';
          cur.x = Math.min(cur.x, b.x); cur.y = Math.min(cur.y, b.y);
          cur.r = Math.max(cur.r, b.x + b.w); cur.d = Math.max(cur.d, b.y + b.h);
        }
      }
      for (const gid of (gids || this._groupBoxes?.keys() || [])) {
        const c = this._groupBoxes?.get(gid);
        if (!c) continue;
        const box = { x: c.x, y: c.y, w: c.r - c.x, h: c.d - c.y };
        if (!boxesIntersect(vbox, box)) continue;
        drawGroupHint(ctx, cam, box, active.has(gid), c.name);
      }
    }

    if (this.underlays.length) {
      ctx.save();
      ctx.setTransform(this.dpr * cam.z, 0, 0, this.dpr * cam.z, this.dpr * cam.x, this.dpr * cam.y);
      for (const fn of this.underlays) fn(ctx, this);
      ctx.restore();
    }

    const lone = this.selection.size === 1 ? this.store.get([...this.selection][0]) : null;
    if (lone && lone.type === 'connector') {
      // an arrow on its own is handled by its ends and its middle, not by a box
      this.drawArrowChrome(ctx, lone);
    } else if (lone && this.selectionBoxFor && this.selectionBoxFor(lone.id)) {
      // a voice note opened up into its player: the box goes round the whole player, without handles
      // (they would stretch the folded pill, which is what the note really is)
      const box = this.selectionScreenBox();
      if (box) drawSelection(ctx, box, { handles: false });
    } else if (this.selection.size) {
      const locked = this.selectionIsLocked();
      if (this.selection.size > 1) for (const id of this.selection) { const o = this.store.get(id); if (o) drawMemberOutline(ctx, cam, o); }
      const box = this.selectionScreenBox();
      if (box) drawSelection(ctx, box, locked ? { handles: false, dashed: true } : { rotate: true });
    }

    this.drawFades(ctx);

    // under everything else that floats, the laser included
    this.drawGreeting(ctx);

    for (const fn of this.overlays) fn(ctx, this);

    // The laser goes on last: it is a pointing device, so it belongs above
    // everything, selection handles included.
    this.drawLaser(ctx);
  }

  /** A selected arrow: a ring at each end (filled when it holds on to something) and a diamond in the middle. */
  drawArrowChrome(ctx, o) {
    const cam = this.cam;
    const r = connectorRoute(o);
    ctx.save();
    // a faint highlight along the arrow, so it reads as selected
    ctx.strokeStyle = 'rgba(0,120,212,0.35)';
    ctx.lineWidth = (o.lineWidth || 3) * cam.z + 6;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    r.pts.forEach((p, i) => { const q = cam.toScreen(p.x, p.y); if (i) ctx.lineTo(q.x, q.y); else ctx.moveTo(q.x, q.y); });
    ctx.stroke();
    if (!o.locked) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#0078d4';
      for (const [p, held] of [[r.a, r.attachedA], [r.b, r.attachedB]]) {
        const q = cam.toScreen(p.x, p.y);
        ctx.beginPath();
        ctx.arc(q.x, q.y, 6, 0, Math.PI * 2);
        ctx.fillStyle = held ? '#0078d4' : '#ffffff';
        ctx.fill(); ctx.stroke();
      }
      if (r.kind !== 'elbow') {
        const m = midPoint(o), q = cam.toScreen(m.x, m.y);
        ctx.beginPath();
        ctx.moveTo(q.x, q.y - 6); ctx.lineTo(q.x + 6, q.y); ctx.lineTo(q.x, q.y + 6); ctx.lineTo(q.x - 6, q.y); ctx.closePath();
        ctx.fillStyle = '#ffffff';
        ctx.fill(); ctx.stroke();
      }
    }
    ctx.restore();
  }

  /**
   * Let a lifted answer cover melt away rather than blink out.
   *
   * The document already says it is revealed, so the board underneath is
   * painted without it and nothing about saving, undo or export has to know
   * a fade exists. This is only the last quarter-second of its picture,
   * drawn over the top and getting fainter. A blink reads as a glitch; a
   * fade reads as "and here is the answer".
   */
  fadeOut(obj, ms = Surface.FADE_MS) {
    if (!obj) return;
    this._fades.set(obj.id, { obj: { ...obj, revealed: false, hidden: false }, t0: performance.now(), ms });
    this.dirty = true;
  }

  drawFades(ctx, now = performance.now()) {
    if (!this._fades.size) return;
    const cam = this.cam;
    ctx.save();
    ctx.setTransform(this.dpr * cam.z, 0, 0, this.dpr * cam.z, this.dpr * cam.x, this.dpr * cam.y);
    for (const [id, f] of this._fades) {
      const k = (now - f.t0) / f.ms;
      if (k >= 1) { this._fades.delete(id); continue; }
      ctx.globalAlpha = 1 - k;
      drawObject(ctx, f.obj);
    }
    ctx.restore();
  }

  /**
   * Is the board empty enough to say hello?
   *
   * Nothing on it, and no ink in flight: the greeting goes the moment a pen
   * touches down, not when the stroke is finished, because a greeting still
   * sitting under the first line somebody is drawing is in their way. If that
   * stroke comes to nothing - a palm, a tap too short to keep - the board is
   * still empty and it comes back on its own.
   */
  showsGreeting() {
    // the count, not the list: the list is built afresh each time it is read, and this is asked every frame
    return !!this.greeting && !this.wet && !!this.store && this.store.count === 0;
  }

  /**
   * "Happy Inking !!", faintly, in the middle of the window.
   *
   * Screen-sized rather than board-sized, so it reads the same at any zoom
   * and stays put while the board is panned underneath. In the Handwriting
   * face, in the board's own ink - dark on a light board, light on a dark
   * one - and far enough towards the background that nobody mistakes it for
   * something they wrote.
   *
   * Drawn in full every frame it shows, never as part of a repaint of just
   * the strip an eraser touched: text this faint painted over its own last
   * copy would darken with every move.
   */
  drawGreeting(ctx) {
    this._greetingDrawn = null;
    this._quoteDrawn = null;
    if (!this.showsGreeting()) return;
    const w = this.width, h = this.height;
    const size = Math.round(Math.max(28, Math.min(72, Math.min(w, h) * 0.09)));
    const font = `400 ${size}px ${faceOf('marker')}`;
    const color = inkPaint(null);
    const x = w / 2, y = h / 2;
    ctx.save();
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.28;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.greeting, x, y);
    ctx.restore();
    this._greetingDrawn = { text: this.greeting, x, y, size, font, color };
    this.drawQuote(ctx, size, color);
  }

  /**
   * The board's quote, under the greeting: smaller, fainter and in italics,
   * so the greeting stays the thing you see first. Wrapped to the window, so
   * a phone gets more lines rather than words off the edge; and if a short
   * window still has no room for it, the letters shrink a little before the
   * quote is left out altogether - never drawn over the edge.
   */
  drawQuote(ctx, greetSize, color) {
    this._quoteDrawn = null;
    if (!this.showQuote) return;
    const q = quoteFor(this.store && this.store.doc);
    if (!q) return;
    const w = this.width, h = this.height;
    const maxW = Math.max(120, Math.min(w - 48, 520));
    const top = h / 2 + greetSize * 0.75 + 10;
    // clear of the toolbar along the bottom
    const room = h - top - (h > 520 ? 90 : 60);
    // GazBoard's own lines have no author; a line that has one gets it underneath
    const by = q.by ? '\u2014 ' + q.by + (q.ref ? ', ' + q.ref : '') : '';
    let fit = null;
    ctx.save();
    ctx.direction = 'ltr';
    for (let qs = Math.round(Math.max(14, Math.min(19, greetSize * 0.3))); qs >= 12; qs--) {
      ctx.font = `italic 400 ${qs}px ${faceOf('serif')}`;
      const lines = wrapText(ctx, q.text, maxW);
      const lh = Math.round(qs * 1.4), bs = Math.max(11, Math.round(qs * 0.82));
      const tall = lines.length * lh + (by ? 6 + bs * 1.4 : 0);
      if (tall <= room) { fit = { qs, lines, lh, bs, tall }; break; }
    }
    if (!fit) { ctx.restore(); return; }
    const x = w / 2;
    const font = `italic 400 ${fit.qs}px ${faceOf('serif')}`;
    const byFont = `400 ${fit.bs}px ${faceOf('serif')}`;
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = font;
    ctx.globalAlpha = 0.24;
    let widest = 0;
    fit.lines.forEach((line, i) => {
      ctx.fillText(line, x, top + i * fit.lh);
      widest = Math.max(widest, ctx.measureText(line).width);
    });
    const byY = top + fit.lines.length * fit.lh + 6;
    if (by) {
      ctx.font = byFont;
      ctx.globalAlpha = 0.2;
      ctx.fillText(by, x, byY);
      widest = Math.max(widest, ctx.measureText(by).width);
    }
    ctx.restore();
    this._quoteDrawn = { id: q.id, text: q.text, by, lines: fit.lines, size: fit.qs, font, x, top,
      bottom: top + fit.tall, maxW, widest };
  }

  /**
   * The laser trail.
   *
   * Painted straight to the canvas from a list of timestamped points and never
   * committed, so it is not in the document, not in the undo stack, not in an
   * export, and gone a moment after the pointer stops. Points are kept in world
   * coordinates so the dot stays on the word it is pointing at when the canvas
   * is panned or zoomed underneath it.
   */
  drawLaser(ctx, now = performance.now()) {
    const pts = this.laser;
    if (!pts.length) return;
    const cam = this.cam;
    const rgb = hexToRgb(this.laserColor || '#ff2d2d');
    const head = pts[pts.length - 1];
    const headFade = 1 - Math.min(1, (now - head.t) / Surface.LASER_LIFE);
    if (headFade <= 0) return;

    const sp = pts.map((p) => cam.toScreen(p.x, p.y));
    const hp = sp[sp.length - 1];

    ctx.save();
    this.screenTransform(ctx);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // ONE path, stroked twice.
    //
    // The trail used to be a stroke per segment, each with its own alpha. Every
    // joint therefore got a round cap painted on top of the next segment's
    // round cap, so the alpha doubled at each one and the trail came out as a
    // string of beads with visible edges. A single path has no interior caps -
    // only joins, which composite once - so the fade has to come from a
    // gradient along the path instead of from per-segment alpha.
    if (sp.length > 1) {
      const tail = sp[0];
      const span = Math.hypot(hp.x - tail.x, hp.y - tail.y);
      let paint;
      if (span < 1) {
        paint = `rgba(${rgb},${0.9 * headFade})`;       // pointer held still
      } else {
        const g = ctx.createLinearGradient(tail.x, tail.y, hp.x, hp.y);
        g.addColorStop(0, `rgba(${rgb},0)`);
        g.addColorStop(0.30, `rgba(${rgb},${0.16 * headFade})`);
        g.addColorStop(0.70, `rgba(${rgb},${0.55 * headFade})`);
        g.addColorStop(1, `rgba(${rgb},${0.95 * headFade})`);
        paint = g;
      }

      ctx.beginPath();
      ctx.moveTo(sp[0].x, sp[0].y);
      if (sp.length === 2) {
        ctx.lineTo(sp[1].x, sp[1].y);
      } else {
        // curve through the midpoints, the way the ink renderer does, so the
        // trail is smooth rather than a chain of straight pieces
        for (let i = 1; i < sp.length - 1; i++) {
          const m = { x: (sp[i].x + sp[i + 1].x) / 2, y: (sp[i].y + sp[i + 1].y) / 2 };
          ctx.quadraticCurveTo(sp[i].x, sp[i].y, m.x, m.y);
        }
        ctx.lineTo(hp.x, hp.y);
      }

      // soft halo first, then the core on top of it
      ctx.strokeStyle = paint;
      ctx.globalAlpha = 0.30;
      ctx.lineWidth = 11;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 3.5;
      ctx.stroke();
    }

    // the bright head, so a pointer that is not moving is still visible
    const glow = ctx.createRadialGradient(hp.x, hp.y, 0, hp.x, hp.y, 13);
    glow.addColorStop(0, `rgba(${rgb},${0.95 * headFade})`);
    glow.addColorStop(0.35, `rgba(${rgb},${0.45 * headFade})`);
    glow.addColorStop(1, `rgba(${rgb},0)`);
    ctx.globalAlpha = 1;
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(hp.x, hp.y, 13, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = `rgba(255,255,255,${0.75 * headFade})`;
    ctx.beginPath(); ctx.arc(hp.x, hp.y, 1.6, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /**
   * Keep the pad reachable.
   *
   * On an infinite board the camera is free, because there is nothing to lose
   * sight of. On a pad, panning far enough leaves nothing on screen but empty
   * desk with no clue which way the paper went - so the strip is held to at
   * least a strip of KEEP pixels inside the window. It never fights ordinary
   * panning; it only refuses to let the last of the paper leave.
   */
  clampCamera() {
    const pages = this.store.doc.pages;
    if (!pages.length || !this.width || !this.height) return;
    const b = stripBounds(pages);
    if (!b) return;
    const { cam } = this;
    const sw = b.w * cam.z, sh = b.h * cam.z;

    /*
     * Sideways, paper is not like a canvas.
     *
     * A pad has a fixed width and an unlimited height: page two sits below page
     * one, so scrolling DOWN is how you read it and a little overshoot at the
     * ends is welcome. Scrolling SIDEWAYS reaches nothing - there is no more
     * paper out there, only desk - and every pixel spent on it is a pixel of
     * the page pushed off the other edge. People kept sliding A4 half out of
     * the window by accident and had to drag it back.
     *
     * So the two directions get different rules. Left and right: the page is
     * pinned to the middle when it fits, and when it does not - because the
     * zoom is past what the window holds - it may move only as far as its own
     * edges, never showing desk beside it. Up and down is left exactly as it
     * was, because that is the direction a pad is meant to travel in.
     */
    if (sw <= this.width) cam.x = (this.width - sw) / 2 - b.x * cam.z;
    else cam.x = Math.max(this.width - sw - b.x * cam.z, Math.min(cam.x, -b.x * cam.z));

    const keepY = Math.min(160, sh);
    const loY = keepY - b.y * cam.z - sh, hiY = this.height - keepY - b.y * cam.z;
    if (loY <= hiY) cam.y = Math.max(loY, Math.min(cam.y, hiY));
  }

  /** Render the board (or a region) to an offscreen canvas - used by export. */
  /**
   * Render to an offscreen canvas - this is what an export is made of.
   *
   * Always on the board's own paper, whatever the screen is set to: white unless a colour was chosen for it. A
   * board is shared, printed and opened on other people's machines; it must not
   * carry one person's choice of a dark screen into everybody else's copy. The
   * dark mapping is switched off around this and put back afterwards rather
   * than assumed to be off, because an export can happen at any moment.
   */
  renderTo(box, scale = 2, background = true, ruling = background) {
    const wasDark = isDarkBoard();
    setDarkBoard(false);
    // a picture without a background may be put on any page: black stays black there
    try { return onPage(background ? this.store.doc.background.color : '#ffffff', () => this._renderTo(box, scale, background, ruling)); }
    finally { setDarkBoard(wasDark); }
  }

  _renderTo(box, scale = 2, background = true, ruling = background) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(box.w * scale));
    c.height = Math.max(1, Math.round(box.h * scale));
    const ctx = c.getContext('2d');
    if (background) {
      ctx.fillStyle = this.store.doc.background.color || '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      // the ruling is part of the paper, so it prints - a grid you wrote on
      // should still be there on the printout
      if (ruling) drawRuling(ctx, this.store.doc.background, { x: -box.x * scale, y: -box.y * scale, z: scale }, c.width, c.height, this.store.doc.pages);
    }
    ctx.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
    const pages = this.store.doc.pages;
    const rects = pageRects(pages);
    for (const o of this.store.objects) {
      if (!o) continue;
      if (!boxesIntersect(box, worldBounds(o))) continue;
      // an export has to clip exactly as the screen does, or a stroke that
      // runs off the paper would reappear in the PDF
      const i = rects.length ? pageIndexForBoxIn(rects, boundsOf(o)) : -1;
      if (i >= 0) {
        const r = rects[i];
        ctx.save(); ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.clip();
        drawObject(ctx, o);
        ctx.restore();
      } else drawObject(ctx, o);
    }
    // colouring pages print with their lines over the colour, as on screen
    drawLineArtOver(ctx, this.store.objects.filter((o) => isLineArt(o) && boxesIntersect(box, worldBounds(o))), undefined, rects);
    return c;
  }
}

/**
 * "#ff2d2d" -> "255,45,45", so alpha can be varied inside a gradient stop.
 * Falls back to the default laser red rather than throwing on a bad value.
 */
function hexToRgb(hex) {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(String(hex).trim());
  if (!m) return '255,45,45';
  return [1, 2, 3].map((i) => parseInt(m[i], 16)).join(',');
}
