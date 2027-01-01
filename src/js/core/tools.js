// Pointer interaction: one small state machine covering every tool.

import { uid, bboxOfPoints, clamp, dist, simplify, unionBox } from './util.js';
import { boundsOf, worldBounds, withAttached, withGroups} from './store.js';
import { pick, pickAll, inBox, inLasso, strokesAlong, normalizeBox, curtainAt, voiceAt, toLocal, outlineAlong, ghost } from './hit.js';
import { handlePositions, HANDLE, HANDLES, drawShape, inkPaint, linkRectsOf, inQuad } from './render.js';
import { translateObject, scaleObject, rotateObjectAround, normalizeRect, anchorFor, CURSORS } from './transform.js';
import { recognize, fitError, MAX_FIT_ERROR } from './recognize.js';
import { splitStroke } from './erase.js';
import { inkCursor, inkGlyphUrl, inkGlyphHotspot } from './cursors.js';
import { pageRects, pageIndexAt, pageIndexForBox, nearestPageIndex, offsetIntoRect, inRect } from './pages.js';
import { Surface } from './surface.js';
import { t, currentLanguage } from '../i18n.js';
import { SHAPE_LABELS } from '../ui/palettes.js';
import * as PencilSound from './pencilsound.js';
import { route as connectorRoute, midPoint, bendThrough, targetAt, sameTarget, dotsFor, drawConnector, endBox, lineEnds } from './connectors.js';

/** Inks a shape cannot carry: a line in one of these is never straightened into a shape. */
const STAYS_INK = new Set(['pencil', 'neon', 'glitter']);

const TAP_SLOP = 4;
/*
 * How close to the nib's last position a mouse report has to land before it is
 * taken for Windows re-asserting the pointer rather than a person moving a
 * mouse. Small on purpose: a mouse anybody has actually touched travels
 * further than this between two reports.
 */
const GHOST_SLOP = 4;
/*
 * Press and hold to pick something up.
 *
 * A finger drag has to keep drawing - writing on an imported slide with a
 * fingertip is most of what a tablet is for, and those slides are objects like
 * any other, so "drag moves things" would drag the lesson around instead of
 * annotating it. Holding still for a moment is the one gesture that cannot be
 * confused with either drawing or panning, which is why every touch platform
 * uses it for exactly this.
 *
 * The slop is wider than a tap's: a finger resting on glass wanders further
 * than a pen tip does, and punishing that would make the gesture feel broken.
 */
const HOLD_MS = 450;
/*
 * A stylus waits longer than a finger.
 *
 * Holding an object to pick it up is the gesture everybody already knows, and
 * a pen should get it too. But a pen is also the thing you write with, and a
 * nib resting on the board for a moment while you think about the next letter
 * is not a request to move anything. A finger has no such second job, so it
 * keeps the short press; the pen gets one long enough that a thinking pause
 * passes underneath it and a deliberate press still feels immediate.
 */
const PEN_HOLD_MS = 700;
const HOLD_SLOP = 11;
/*
 * Two hands on one big screen.
 *
 * On a smart board everything is a finger - most boards' own pens report as touch too - so
 * the rule "a second touch means pinch" took a stroke away whenever anything else met the
 * glass: the other hand steadying the writer, a sleeve, a student writing further along.
 * The stroke vanished and the board zoomed. A pinch is two fingers put down together; a
 * second touch that arrives after the first has plainly started writing is not one.
 *
 * PINCH_WINDOW / PINCH_TRAVEL: how long, and how far, the first finger may have gone and the
 * pair still be a pinch. Phones and tablets put both fingers down within a few dozen
 * milliseconds, well inside this, so pinch-zoom there is untouched.
 * PALM_SIZE: a contact this wide (CSS pixels, as the screen reports it) is a hand lying on
 * the glass, not a fingertip, and never draws or zooms. A fingertip reports 10-45.
 */
const PINCH_WINDOW = 300;
const PINCH_TRAVEL = 40;
const PALM_SIZE = 80;
/*
 * Holding still, or scribbling in one spot?
 *
 * The slop above only asks how far the pen is from where it started, so a pen
 * colouring in a tiny circle - a music teacher filling a note head - never got
 * more than 11 px away, and after 0.7 s the "hold" fired: the ink was thrown
 * away and a menu came up. A held pen hardly travels at all; a scribbling one
 * travels a long way without going anywhere. So the distance actually covered
 * is added up as well, step by step, ignoring steps smaller than the jitter of
 * a resting nib, and a press that has covered more than this is a stroke.
 */
const HOLD_JITTER = 1.5;
const HOLD_TRAVEL = 18;
/*
 * Hold to straighten: draw a shape, keep the pen down and still for a moment,
 * and it becomes the clean shape.
 *
 * Writing must never set this off, so three things have to be true at once: the
 * pen has not left a spot a few pixels wide for STILL_MS, what it drew is
 * bigger than handwriting usually is (SNAP_MIN across for a closed shape,
 * SNAP_MIN_LINE long for a line, on screen), and it is recognised as a shape.
 * Moving on by STILL_LEAVE before lifting takes it back to ink, with every
 * point still there, so nothing is lost by pausing.
 */
const STILL_MS = 600;
const STILL_SLOP = 5;
const STILL_LEAVE = 14;
const SNAP_MIN = 90;
const SNAP_MIN_LINE = 140;
/*
 * A pen turned over to its eraser end (see tailInMidStroke). TAIL_GAP: a silence this long in the
 * middle of a stroke means the pen left the glass and its lift was lost. TAIL_AGAIN: an eraser end
 * that lifts and comes down as near and as soon as this is still rubbing - nobody turns a pen round
 * that fast - whatever the pen's first report calls itself.
 */
const TAIL_GAP = 120;
const TAIL_AGAIN = 200;
const TAIL_NEAR = 80;
/** What a stylus's side button can be asked to do ('menu' leaves it to the system, as a right-click). */
export const PEN_BUTTON_JOBS = ['erase', 'lasso', 'laser', 'undo', 'lastPen', 'menu'];
const HANDLE_GRAB = 12;   // forgiving grab radius around a handle's 9px dot

/** Gestures that should keep going while the canvas scrolls beneath them. */
/*
 * What running into the edge of the window scrolls the board for: dragging things - a lasso, a
 * selection box, an object being moved, resized or turned, a shape or text box being pulled out.
 *
 * Not ink. Writing in the margin of the screen used to slide the board under the pen mid-letter
 * (the edge zone is 56px a side, a quarter of a phone's width between the two), so the words came
 * out smeared and people found the edges "difficult to write in". A pen, a highlighter or an
 * eraser now goes exactly where it is put, right up to the edge, like the margin of a notebook;
 * more room is a pan away, as anywhere else on the board.
 */
const EDGE_PANNABLE = new Set(['lasso', 'marquee', 'move', 'resize', 'rotate', 'shapeDraw', 'textDraw']);
// 'laser' is deliberately absent: pointing near the edge of the window should
// not drag the board out from under what you are pointing at.

export class Interaction {
  constructor(app) {
    this.app = app;
    this.surface = app.surface;
    this.store = app.store;
    this.canvas = app.surface.canvas;

    this.pointers = new Map();
    this.action = null;
    this.spaceDown = false;
    this.pinch = null;
    this.secondaryPan = null;   // mouse dragging the canvas while the pen draws
    this.lastMotion = null;     // last pointer position of the primary gesture
    this.actionId = null;       // the pointer that owns the gesture in flight
    this._penAt = 0;            // when the stylus was last heard from
    this._wheelFrom = null;     // 'mouse' or 'trackpad', for the stream in flight
    this._wheelAt = 0;
    this._penSp = null;         // and where it was, in screen coordinates
    this._mouseSp = null;       // the last mouse report, for telling one from a stream
    this._edgeRaf = null;
    this.rightPan = null;       // an in-flight right-button drag
    this._eatNextMenu = false;  // a right-drag must not end in a context menu
    this._sidePress = null;     // the pen whose side button is doing its job (see penButtonPress)
    this._sideUntil = 0;
    this._tailUp = null;        // where and when the pen's eraser end last left the glass (see TAIL_AGAIN)

    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e));
    // the pen leaving the screen always takes its glow along, mid-gesture or not
    c.addEventListener('pointerleave', (e) => { if (e.pointerType === 'pen') this.hideGlow(); });
    c.addEventListener('pointerleave', () => {
      if (this.action) return;
      this.surface.hoverId = null;
      this._dotHost = null;
      // a nib parked at the edge of the board, with the real pointer somewhere
      // else entirely, is worse than no nib at all
      this.hideInkPointer();
      this.eraserCursor = null;
      this.hideRing();
      this.hideGlow();
      this.surface.invalidate();
    });
    /*
     * The ring rides on the raw pointer reports as well. Windows hands a pen's position to the page
     * several times a frame; pointermove only passes on one per frame. Moving the ring layer costs
     * nothing, so it can take every report and stay on the nib while the board catches up.
     */
    c.addEventListener('pointerrawupdate', (e) => {
      if (e.pointerType === 'touch') return;
      const a = this.action;
      // the recording glow rides on every pen report, so it keeps up with the hand
      if (e.pointerType === 'pen') this.followGlow(e);
      // the eraser in hand, or a pen's tail (hovering or rubbing): the ring rides along
      if (this.tool !== 'eraser' && !(a && a.type === 'erase') && !(e.pointerType === 'pen' && (e.buttons & 32))) return;
      const el = this._ringEl;
      if (!el || el.hidden) return;
      const sp = this.surface.screenPoint(e);
      this.placeRing(sp, a && a.type === 'erase' ? a.radiusPx : this.app.settings.eraserSize / 2);
    });
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    c.addEventListener('dblclick', (e) => this.onDoubleClick(e));
    c.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // Android opens expanded actions from the selection bar's More button.
      // Its native long-press event can arrive even after the pointer lifts.
      if (document.documentElement?.dataset.platform === 'android') return;
      /*
       * A right-click idea, on a device with no right button.
       *
       * Android raises contextmenu after about half a second of holding - the
       * same half second that now means "pick this up". Both fired, so every
       * attempt to move a note ended with the menu covering the note. Two
       * gestures, one press, and the wrong one won.
       *
       * A finger gets the pick-up; a mouse or a pen keeps the menu. Nothing is
       * out of reach either way: the bar that floats above a selection has the
       * same actions, and on a touch device it carries a "..." for the rest.
       */
      /*
       * One press, one menu.
       *
       * Windows raises its own contextmenu when a pen is held against the
       * glass, which now collides with the board's own press-and-hold: two
       * menus, or one arriving early. Whichever gets there first wins and the
       * other is dropped - the pending hold is abandoned here, and a native
       * menu that turns up just after ours is ignored.
       */
      this.cancelHold();
      if (Date.now() - (this._boardMenuAt || 0) < 1200) return;
      if (this._lastDownType === 'touch' || this.action?.holdMenu) return;
      if (this.action?.type === 'erase') return;       // never half way through a rub
      // the system's own press-and-hold menu, arriving while the pen is still writing: off when Pen hold is off
      if (this._lastDownType === 'pen' && this.app.settings?.penHold === false && this.action) return;
      /*
       * Windows' own pen press-and-hold, beating ours to it.
       *
       * With "press and hold for right-click" on in Windows' pen settings (it
       * is, out of the box), Windows sends a right-click while the nib is still
       * resting on the glass - sometimes before our own hold fires, sometimes
       * after, depending on its timing setting. When it came first, the old
       * list menu opened instead of the ring. It is the same request - a pen held
       * still - so on empty board it gets the same answer: the ring, following the pen.
       */
      if (this._lastDownType === 'pen' && this.action && this.action.type !== 'radial' && !this.app.viewMode) {
        const penId = [...this.pointers.entries()].find(([, p]) => p.type === 'pen')?.[0];
        const sp = this.surface.screenPoint(e), wp = this.surface.cam.toWorld(sp.x, sp.y);
        if (penId != null && !this.heldThing(wp, 'pen') && !this.inSelection(wp, 12 / this.surface.cam.z) && !(this.ruler.visible && this.rulerZone(sp))) {
          this.discardTapMark();
          this.app.setSelection([]);
          this._boardMenuAt = Date.now();
          this.app.showRadial({ clientX: e.clientX, clientY: e.clientY }, wp);
          this.action = { type: 'radial' };
          this.actionId = penId;
          this.surface.invalidate();
          return;
        }
      }
      // A right-DRAG panned the canvas, so it is not a right-CLICK: swallow the
      // menu this once. A plain right-click never sets this and is unaffected.
      if (this._eatNextMenu) { this._eatNextMenu = false; return; }
      // the side button was given a job of its own: the right-click Windows makes of it is not a menu
      if (this._sidePress != null || performance.now() < this._sideUntil) return;
      // Some platforms raise contextmenu on press rather than release. There
      // the menu wins and the drag is abandoned, which is exactly what happened
      // before this existed - the feature is simply not gained there, and
      // nothing that used to work is lost.
      this.rightPan = null;
      // a right-click on the ruler offers the ruler's own settings
      if (this.ruler.visible && this.rulerZone(this.surface.screenPoint(e))) { this.app.openRulerMenu({ x: e.clientX, y: e.clientY }); return; }
      if (this.app.viewMode) return;        // its every entry changes the board
      this.app.showContextMenu(e);
    });

    this.surface.overlays.push((ctx, s) => this.drawOverlay(ctx, s));
    /*
     * The board's idle copy waits while a hand is at work (see Surface.warmFreeze): a gesture under
     * way, with a pointer that has PRESSED in the last second. The second half matters: a
     * lift that never arrives (the window lost focus mid-rub, a pen whisked out of range) would
     * otherwise leave the board "busy" for good, and the idle copy would never be taken again.
     */
    this._heardAt = 0;
    this.surface.isBusy = () => !!this.action && this.pointers.size > 0 && performance.now() - this._heardAt < 1000;
  }

  get tool() { return this.app.tool; }
  get ruler() { return this.app.ruler; }

  /* ------------------------------------------------------------ */
  /**
   * In View mode the board can only be looked at: the hand moves it, the laser
   * points, and the highlighter makes a mark that fades by itself. Whatever
   * else a press would have meant - a pen tail erasing, a mouse dragging a
   * note - it moves the board instead.
   */
  effectiveTool(e) {
    const tool = this.toolFor(e);
    if (!this.app.viewMode) return tool;
    return tool === 'laser' || tool === 'highlighter' || tool === 'pan' ? tool : 'pan';
  }

  toolFor(e) {
    if (this.spaceDown || e.button === 1) return 'pan';
    if (e.pointerType === 'pen' && (e.buttons & 32 || e.button === 5 || this.tailAgain(e))) return 'eraser';  // pen tail
    /*
     * The side button on a stylus, held while the tip is writing.
     *
     * The line above only knows about a pen's TAIL - flip a Wacom over and the
     * blunt end reports itself as an eraser. An S Pen has no tail. It has a
     * button on its side, and on Samsung's own apps holding that button while
     * you draw is how you rub something out. Somebody tried it in GazBoard,
     * found annotating worked and erasing did not, and reasonably assumed the
     * feature was missing.
     *
     * A browser calls that the barrel button, and it is bit 2 of `buttons`.
     * The tip being down at the same time is what makes this unambiguous: the
     * whole value is 3, primary AND secondary. A barrel press with the tip in
     * the air never reaches here - onDown() returns early for that, which is
     * what keeps right-drag panning and the context menu working exactly as
     * they did on a Wacom whose owner has mapped the button to right-click.
     */
    if (e.pointerType === 'pen' && (e.buttons & 2)) {
      const job = this.penButtonJob();
      if (job === 'erase') return 'eraser';
      if (job === 'lasso' || job === 'laser') return job;
    }
    if (e.button === 2) return 'select';
    // Whiteboard's rule: once a stylus is in play the mouse stops being a pen
    // and becomes a POINTER - it selects and drags objects, and pans the empty
    // canvas. It is not a plain pan tool: dragging a picture has to move the
    // picture, not the whole board.
    if (e.pointerType === 'mouse' && !this.app.mouseInks && (this.tool === 'pen' || this.tool === 'highlighter'))
      return 'mousePointer';
    /*
     * And the same rule for a finger, which is how one-finger panning works.
     *
     * It routes to the SAME pointer behaviour as the mouse: on an object the
     * finger drags that object, on bare board it moves the board. Not a plain
     * pan tool - dragging a picture has to move the picture. The eraser is
     * deliberately not in this list: a finger reaching for the eraser means to
     * erase, and there is no ambiguity to resolve.
     */
    if (e.pointerType === 'touch' && !this.app.fingerInks
        && (this.tool === 'pen' || this.tool === 'highlighter'))
      return 'mousePointer';
    return this.tool;
  }

  /** The eraser end, back on the glass a blink after it lifted (see TAIL_AGAIN)? */
  tailAgain(e) {
    const u = this._tailUp;
    if (!u || (e.buttons & 2) || performance.now() - u.at > TAIL_AGAIN) return false;
    const sp = this.surface.screenPoint(e);
    return Math.hypot(sp.x - u.sp.x, sp.y - u.sp.y) <= TAIL_NEAR;
  }

  /**
   * The pen is drawing, and now says it is turned over.
   *
   * Which end is down used to be read once, as the pen landed. Write a lot, flip
   * the pen quickly and rub, and the first reports can still say "tip": the whole
   * rub went down as ink. So every report is believed, not only the first. What
   * the eraser end drew by then was never writing: it goes, and is rubbed over
   * instead. If the pen had fallen silent first, its lift went missing, and what
   * is there is real writing: that is kept, and the rubbing starts here.
   */
  tailInMidStroke(e, sp, wp) {
    const a = this.action;
    const lost = performance.now() - (a.heardAt || 0) > TAIL_GAP;
    const trail = lost ? [] : [...(a.pieces || []).flatMap((o) => o.points), ...a.obj.points];
    this.endPenStroke(lost);
    this.pointers.set(e.pointerId, { sp, wp, type: 'pen' });
    try { this.canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
    this.startErase(trail.length ? { x: trail[0].x, y: trail[0].y } : wp);
    const er = this.action;
    if (!er) { this.surface.invalidate(); return; }     // set to clear the board: done
    er.tail = true;
    this.actionId = e.pointerId;
    for (const q of [...trail.slice(1), wp]) { this.eraseSweep(er, er.last, q); er.last = er.cursor = { x: q.x, y: q.y }; }
    this.placeRing(sp, er.radiusPx);
    this.surface.invalidate();                          // the ink that was showing has to go
  }

  /** Let go of the pen's stroke: kept as ink, or as if it had never been. */
  endPenStroke(keep) {
    const a = this.action;
    this.cancelHold();
    this.stopEdgePan();
    PencilSound.stop();
    if (a.stillTimer) { clearTimeout(a.stillTimer); a.stillTimer = null; }
    this.surface.wetTail = null;
    this.surface.wetShape = null;
    this.pointers.delete(this.actionId);
    if (keep) this.finishStroke(a);
    this.discardTapMark();
  }

  /** Is a pen's own stroke (not a finger's or a mouse's) under way? */
  penDrawing() {
    return !!this.action && this.action.type === 'draw' && !this.app.viewMode && this.pointers.get(this.actionId)?.type === 'pen';
  }

  /** What the button on the side of the stylus is for (Settings → Inking). */
  penButtonJob() {
    const s = this.app.settings;
    if (PEN_BUTTON_JOBS.includes(s.penButton)) return s.penButton;
    return s.penButtonErases === false ? 'menu' : 'erase';     // nobody has chosen: the switch it used to be
  }

  /**
   * Is this press the stylus's side button being used for its job? Returns the job, or null.
   *
   * Devices report it in two ways. An S Pen says "tip down, and the side button
   * too" (button 0, buttons 3). Windows says "right button" (button 2), with the
   * tip down or in the air. The second kind has always opened the menu or panned
   * the board, so it only gets a job once somebody has chosen one here. A tool
   * needs the tip on the glass; undo and last pen are a single click, so for
   * those a press in the air will do. Never while something is being drawn: a
   * squeeze mid-word must not take the pen away.
   */
  penButtonPress(e) {
    if (e.pointerType !== 'pen' || this.action || this.pointers.has(e.pointerId)) return null;
    const right = e.button === 2;
    if (!right && !(e.buttons & 2)) return null;
    if (right && !PEN_BUTTON_JOBS.includes(this.app.settings.penButton)) return null;
    const job = this.penButtonJob();
    if (job === 'menu') return null;
    if (right && !(e.pressure > 0) && job !== 'undo' && job !== 'lastPen') return null;
    return job;
  }

  /**
   * How far over a stylus is lying, 0 (held upright, or not a stylus) to 1
   * (flat on its side). Writing is usually done some way over already, so only
   * a pencil tipped further than that counts: that is shading.
   */
  tilt(e) {
    if (!e || e.pointerType !== 'pen') return 0;
    let lying = 0;
    if (typeof e.altitudeAngle === 'number' && e.altitudeAngle > 0 && e.altitudeAngle < Math.PI / 2 - 0.01) lying = 1 - e.altitudeAngle / (Math.PI / 2);
    else if (e.tiltX || e.tiltY) lying = Math.min(1, Math.hypot(e.tiltX || 0, e.tiltY || 0) / 90);
    return clamp((lying - 0.45) / 0.4, 0, 1);
  }

  pressure(e) {
    if (!this.app.settings.pressure) return 0.5;
    if (e.pointerType === 'pen' && e.pressure > 0) return clamp(e.pressure, 0.05, 1);
    if (e.pointerType === 'touch' && e.pressure > 0 && e.pressure !== 0.5) return clamp(e.pressure, 0.1, 1);
    return 0.5;
  }

  /* ------------------------------------------------------------ */
  onDown(e) {
    this._heardAt = performance.now();             // a hand at work (see isBusy, in the constructor)
    // a fresh press of the pen or mouse: whatever the last one was, it is over (a resting palm says nothing)
    if (e.pointerType !== 'touch') this._sidePress = null;
    const side = this.penButtonPress(e);
    if (side && e.button === 2) this._sidePress = e.pointerId;
    if (side === 'undo' || side === 'lastPen') {
      this.app.hideMenus();
      if (side === 'undo') this.app.command('undo'); else this.app.lastPen();
      this.surface.invalidate();
      return;
    }
    if (e.button === 2 && !side) {
      this.app.hideMenus();
      // Right-drag pans, for anyone without a pen, a middle button or a
      // trackpad. It starts nothing that touches the document, and a right
      // click that does not move still opens the context menu as always.
      // Only ever from an idle canvas. Windows reports a pen's barrel button as
      // a button-2 pointerdown on the SAME pointerId that is already writing,
      // so squeezing it mid-word used to hand the pen to the panner: the rest
      // of that stroke was swallowed, and because the matching pointerup took
      // the right-drag path below, the pointer was never released either - so
      // the NEXT stroke counted as a second finger and never started at all.
      if (this.app.settings.rightDragPans !== false && !this.action && !this.pointers.has(e.pointerId)) {
        const sp0 = this.surface.screenPoint(e);
        this.rightPan = { id: e.pointerId, sp: sp0, cam: { x: this.surface.cam.x, y: this.surface.cam.y }, moved: false };
        try { this.canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
      }
      return;
    }
    try { this.canvas.setPointerCapture?.(e.pointerId); } catch { /* synthetic or already-released pointer */ }
    // a ring still open from the last hold goes away, and this press is a fresh one (see ui/radial.js)
    if (this.app.radial?.open) this.app.radial.close();
    this._lastDownType = e.pointerType;
    if (e.pointerType === 'pen') this._penAt = performance.now();
    // A button went down under a mouse, so the mouse is unambiguously in
    // somebody's hand. Stop watching for a ghost that cannot now arrive.
    else if (e.pointerType === 'mouse') { this._penSp = null; this._mouseSp = null; }
    /*
     * The press that shuts a menu only shuts the menu.
     *
     * Choosing a shape, a colour and a fill leaves the menu open, and the tap
     * that puts it away used to land on the board as well: a stray default-
     * sized square, dropped where you were only trying to dismiss something.
     * Ink has had this guard for a long time - a tap that clears a selection is
     * swallowed rather than left as a dot - and the tools that make an object
     * out of a single tap need it just as much.
     *
     * Only a TAP is swallowed. Press and drag and you get your shape on the
     * first go, because a drag was never ambiguous.
     */
    const dismissedMenu = this.app.hideMenus();
    // the eraser end coming down while the tip's last stroke never heard its lift: that stroke is finished
    if (e.pointerType === 'pen' && (e.buttons & 32 || e.button === 5) && this.penDrawing()) this.endPenStroke(true);
    // A pointerup that never arrives - a pen lifted as the window loses focus,
    // a cancel routed elsewhere - used to leave its id in the map for good.
    // The next pen down then looked like a second finger and was treated as a
    // pinch instead of a stroke, and the one after that was ignored outright.
    // With no gesture in flight nothing can be relying on these entries, so
    // they are stale by definition and safe to forget.
    if (this.pointers.size && !this.action && !this.pinch && !this.secondaryPan) this.pointers.clear();
    /*
     * The same rule for the gesture itself. If the finger that owns whatever is
     * in flight is no longer on the glass, that gesture ended - whether or not
     * its pointerup ever reached us. Leaving it set used to jam every later
     * press, and the only way back was to draw something. Nothing can depend on
     * it once its owner is gone, so it is safe to let go of here.
     */
    if (this.action && this.actionId != null && !this.pointers.has(this.actionId)) {
      this.surface.wet = null;
      this.surface.wetPieces = null;
      this.action = null;
      this.actionId = null;
    }
    const sp = this.surface.screenPoint(e);
    const wp = this.surface.cam.toWorld(sp.x, sp.y);
    if (e.pointerType === 'pen') this.app.notePenSeen();
    // a hand lying on the glass: not a finger, so it neither draws nor zooms (see PALM_SIZE)
    if (this.isPalm(e)) {
      try { this.canvas.releasePointerCapture?.(e.pointerId); } catch { /* never captured */ }
      this.palmsIgnored = (this.palmsIgnored || 0) + 1;
      return;
    }
    this.pointers.set(e.pointerId, { sp, wp, type: e.pointerType });
    if (this.pointers.size === 1) { this._firstId = e.pointerId; this._firstAt = performance.now(); this._firstLast = sp; this._firstTravel = 0; }
    // Where the board was last touched, for anything later that needs a place
    // and was not given one - Ctrl+V, most of all.
    this.app.boardPoint = { x: wp.x, y: wp.y, at: performance.now() };

    if (this.pointers.size === 2) {
      // Two fingers pinch. A mouse (or a second pen) arriving while a stroke
      // is already down means "pan the canvas under what I'm drawing" instead.
      const types = [...this.pointers.values()].map((p) => p.type);
      // A hand resting on the glass while the pen writes is a palm, not a
      // second finger. It used to satisfy "not every pointer is touch", so it
      // started a canvas pan under the nib: the cursor turned into a hand for
      // a moment and the writing slid away underneath. Drop it and carry on
      // inking. The mouse-pans-under-the-pen gesture below is unaffected -
      // that one is a mouse, deliberately put down by the other hand.
      if (this.action && e.pointerType === 'touch' && types.includes('pen')) {
        this.pointers.delete(e.pointerId);
        try { this.canvas.releasePointerCapture?.(e.pointerId); } catch { /* never captured */ }
        return;
      }
      // A finger that is already writing, and another touch arriving: the other hand, a sleeve,
      // somebody else at the board. The writing carries on; the newcomer is left out. See PINCH_WINDOW.
      if (this.lateTouch(e)) {
        this.pointers.delete(e.pointerId);
        try { this.canvas.releasePointerCapture?.(e.pointerId); } catch { /* never captured */ }
        this.lateTouchesIgnored = (this.lateTouchesIgnored || 0) + 1;
        return;
      }
      if (this.action && !types.every((t) => t === 'touch')) this.startSecondaryPan(e, sp);
      else this.startPinch();
      return;
    }
    if (this.pointers.size > 2) return;

    // Remember what this press could dismiss. Finishing a text edit clears
    // its selection, before pointerup gets a chance to recognise the tap.
    const selectionAtDown = this.surface.selection.size ? new Set(this.surface.selection) : null;
    /*
     * Which handle, if any, is under the press - decided NOW, before the text
     * commit below. Committing fits a text box to its words, so a box being
     * typed into usually shrinks the moment it is committed, and its handles
     * move with it. Asking again afterwards found no handle where the finger
     * was, and the press fell through to the pen: trying to widen a text box
     * while typing drew a line instead. The handle that was pressed is the
     * one that is dragged, wherever the commit left it.
     */
    const handleKey = !this.spaceDown && e.button !== 1 ? this.handleAt(sp) : null;
    this._pressHandle = handleKey;
    const handleSelection = handleKey ? selectionAtDown : null;
    // commit first: committing hands the board back to the pen, and the tool
    // must be resolved after that or the first stylus touch after typing runs
    // the old tool
    this.app.commitTextEdit();

    /*
     * Ctrl (or Cmd) and click means "gather this up", whatever tool is chosen.
     *
     * It has to sit ABOVE the tool switch, because which tool is active decides
     * which of several paths a press takes, and only two of them ever looked at
     * the modifier. Hold Ctrl with the pen tool chosen and the press went off
     * to start a stroke; do it with a stylus and it drew a dot; do it while a
     * Wacom was connected and the mouse pointer path moved the object instead.
     * Three different wrong answers to the same gesture, which is why picking
     * several things out felt like it skipped some of them.
     *
     * Ctrl on its own means nothing to any drawing tool here, so claiming it
     * takes nothing away. Shift is deliberately NOT claimed: it constrains a
     * shape to square and a line to an angle, and those are worth keeping.
     * Shift still extends a selection wherever it already did.
     */
    if ((e.ctrlKey || e.metaKey) && !this.spaceDown && e.button === 0 && !handleSelection) {
      // Ctrl+click on a voice note plays it, and on a link to another board follows it, whatever is in your hand
      const note = this.app.viewMode ? null : voiceAt(this.store, wp, 4 / this.surface.cam.z);
      if (note) {
        this.action = null; this.actionId = null; this.cancelHold();
        this.app.voice?.play(note.id, wp);
        return;
      }
      const link = this.linkAt(wp);
      if (link) {
        this.action = null; this.actionId = null; this.cancelHold();
        this.app.openBoardRef(link.ref);
        return;
      }
      const target = this.app.viewMode ? null : pick(this.store, wp, 8 / this.surface.cam.z);
      if (target) {
        this.app.chooseObject(target.id, true);
        this.action = null;
        this.actionId = null;
        this.cancelHold();
        this.surface.invalidate();
        return;
      }
    }
    const tool = this.effectiveTool(e);

    // ruler interaction takes priority when it is showing
    if (this.ruler.visible) {
      const zone = this.rulerZone(sp);
      // the ruler's own settings button: shape, which way 0° points, how see-through
      if (zone === 'menu') {
        this.action = null; this.actionId = null; this.cancelHold?.();
        this.app.openRulerMenu({ x: e.clientX, y: e.clientY });
        return;
      }
      // the ✕: put it away, there and then
      if (zone === 'close') {
        this.action = null; this.actionId = null; this.cancelHold?.();
        this.pointers.delete(e.pointerId);
        this.app.hideRuler();
        return;
      }
      // Whichever pointer grabbed the ruler owns it until it lifts, exactly as
      // for every other gesture. Without that, a palm settling on the glass
      // dragged the ruler, and a palm lifting ended the drag.
      // the protractor's measuring arm turns round its centre
      if (zone === 'arm') {
        this.action = { type: 'protArm' };
        this.actionId = e.pointerId;
        this.surface.invalidate();
        return;
      }
      // the stretch handle: the left end stays put, the right end follows the pointer along the ruler
      if (zone === 'stretch') {
        const r = this.ruler, cos = Math.cos(r.angle), sin = Math.sin(r.angle);
        this.action = { type: 'rulerStretch', start: wp, len0: r.length,
          left: { x: r.x - (cos * r.length) / 2, y: r.y - (sin * r.length) / 2 } };
        this.actionId = e.pointerId;
        this.surface.invalidate();
        return;
      }
      if (zone === 'rotate') {
        const d = Math.atan2(wp.y - this.ruler.y, wp.x - this.ruler.x) - this.ruler.angle;
        const flip = Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) > Math.PI / 2;
        this.action = { type: 'rulerRotate', start: wp, a0: this.ruler.angle, flip };
        this.actionId = e.pointerId;
        this.surface.invalidate();
        return;
      }
      // The grip moves it whatever is in your hand. A finger does too, because
      // that is the hand a real ruler is held with and it can never be meant
      // as ink. The whole body still drags under Select or Pan, as it did.
      if (zone === 'move' || (zone === 'body'
          && (e.pointerType === 'touch' || tool === 'select' || tool === 'pan'))) {
        this.action = { type: 'rulerMove', start: wp, x0: this.ruler.x, y0: this.ruler.y };
        this.actionId = e.pointerId;
        this.surface.invalidate();
        return;
      }
    }

    // Committing text can restore the pen and clear its selection. A handle
    // pressed before that commit still belongs to the object being edited.
    if (handleSelection) this.app.setSelection([...handleSelection]);
    /*
     * ...except the end of a line, under the Line or Arrow tool. The line just drawn stays selected,
     * so its end handle sits exactly where the next line of a shape begins - and pressing there used
     * to drag the old line's end about instead of starting the new one (issue #47). With a line tool
     * in hand, a line's end is where the next line starts; Select is still there to move an end.
     */
    const lineFromEnd = tool === 'shape' && !e.altKey && ['line', 'arrow', 'doubleArrow'].includes(this.app.settings.shapeKind)
      && !!this.lineEndNear(wp);
    // a visible handle is always draggable, whatever tool is active
    if (!lineFromEnd && !this.spaceDown && e.button !== 1 && tool !== 'select' && !this.app.viewMode && this.startHandleGesture(sp, wp, handleKey)) {
      this.actionId = e.pointerId;
      this.surface.invalidate();
      return;
    }

    switch (tool) {
      case 'pan':
        if (!this.spaceDown && e.button !== 1 && this.surface.selection.size) this.app.setSelection([]);
        this.action = { type: 'pan', sp, cam: { x: this.surface.cam.x, y: this.surface.cam.y } };
        break;
      case 'mousePointer': {
        // On an object the mouse drags it; on bare canvas it pans. It does NOT
        // leave a selection behind: handles and the selection bar belong to
        // Select and Lasso, and having them appear around your handwriting
        // while the pen tool is active is just clutter you then have to clear.
        //
        // Say so, once. Someone with no stylus who picks the pen and drags the
        // mouse gets a moving canvas and no ink, and there is nothing on screen
        // to explain why. A silent no-op is the whole bug this rule replaced.
        // The same behaviour reaches here from a mouse and from a finger, and
        // they need different words: telling a phone user about their mouse
        // explains nothing.
        if (e.pointerType === 'touch') {
          this.app.showHint('finger-pans',
            t('The <b>pen</b> draws and your <b>finger</b> moves the board — both at once. Want to draw with a finger? Tap the hand on the toolbar, or Settings › <b>Draw with a finger</b>.'));
        } else {
          this.app.showHint('mouse-pans',
            t('The <b>pen</b> draws and the <b>mouse</b> moves the canvas — both at once. Drawing with a mouse instead? Settings › <b>Draw with the mouse › Always</b>.'));
        }
        const hit = pick(this.store, wp, 8 / this.surface.cam.z);
        /*
         * Holding Ctrl, Cmd or Shift means "gather these up", whatever tool
         * happens to be chosen.
         *
         * This branch is where a mouse click lands once a stylus has been seen
         * - the pen draws, the mouse points - and it used to ignore modifiers
         * entirely. Ctrl-clicking a second object therefore behaved like a
         * plain click and simply moved the selection to it, which is not what
         * Ctrl means anywhere else and made picking several things out look
         * broken. Selecting is a pointer's job, so it belongs here too.
         */
        const gathering = e.shiftKey || e.ctrlKey || e.metaKey || this.app.multiSelect;
        if (hit && gathering) {
          this.app.chooseObject(hit.id, true);
          break;
        }
        if (hit && !hit.locked) {
          /*
           * Everything this object is tied to comes along: notes stuck to a
           * locked page, AND the rest of its group.
           *
           * This path is a drag that never touched the selection - the mouse
           * acting as a pointer while the pen draws - so it gathers its own
           * objects, and it only knew about attachment. A grouped house
           * therefore held together while it was being selected and came apart
           * the moment it was dragged, which reads as grouping being broken
           * rather than as one path having been missed.
           */
          const objs = withAttached(this.store, withGroups(this.store, [hit.id], this.app.openGroup))
            .map((id) => this.store.get(id)).filter(Boolean).filter((o) => !o.locked);
          this.action = {
            type: 'move', start: wp, objs, transient: true,
            snap: this.store.snapshot(objs.map((o) => o.id)),
            origin: new Map(objs.map((o) => [o.id, { ...boundsOf(o) }]))
          };
        } else if (gathering) {
          // A modifier held over bare board is the start of a box selection
          // that adds to what is already chosen, not an order to drop it.
          this.action = { type: 'marquee', start: wp, cur: wp, additive: true };
        } else {
          // empty canvas: let go of whatever was selected, then pan
          if (this.surface.selection.size) this.app.setSelection([]);
          this.action = { type: 'pan', sp, cam: { x: this.surface.cam.x, y: this.surface.cam.y } };
        }
        break;
      }
      case 'laser':
        this.surface.laser = [{ x: wp.x, y: wp.y, t: performance.now() }];
        this.action = { type: 'laser' };
        break;
      case 'pen': case 'highlighter':
        this.startStroke(e, wp, tool);
        if (this.action) this.action.selectionAtDown = selectionAtDown;
        break;
      case 'eraser':
        this.startErase(wp);
        if (this.action) {
          this.placeRing(sp, this.action.radiusPx);
          this.action.tail = e.pointerType === 'pen' && (!!(e.buttons & 32) || e.button === 5 || this.tailAgain(e));
        }
        break;
      case 'lasso':
        // after a lasso select, dragging inside the selection moves it
        if (this.startMoveOnSelection(wp)) break;
        this.action = { type: 'lasso', pts: [wp] };
        break;
      case 'shape': {
        // A line starts exactly where it is put - or exactly on the end of a line already there,
        // when it is put within reach of one. Alt draws it loose: no meeting ends, nothing held.
        const linear = ['line', 'arrow', 'doubleArrow'].includes(this.app.settings.shapeKind);
        const loose = !!e.altKey;
        const met = linear && !loose ? this.lineEndNear(wp) : null;
        const start = met || wp;
        this.action = { type: 'shapeDraw', start, cur: start, shift: e.shiftKey, dismissedMenu, loose };
        if (loose) { this.action.targetStart = null; this.action.targetEnd = null; }
        else if (met) this.action.targetStart = null;      // it joins that line, rather than holding whatever box is under it
        break;
      }
      case 'emoji': {
        // Landing on something that is already there should pick it up rather
        // than stamp on top of it - the same courtesy notes and text extend.
        // Something locked is paper: it goes on top, the way ink does. Select still gets hold of it, to unlock it.
        const hit = pick(this.store, wp, 8 / this.surface.cam.z);
        if (hit && !hit.locked) {
          this.app.setSelection([hit.id]);
          this.app.setTool('select');
          this.startSelect(e, sp, wp);
          break;
        }
        if (!dismissedMenu) this.app.addEmojiAt(wp);
        break;
      }
      case 'text': case 'note': {
        // clicking something that is already there should get hold of it,
        // not drop a new note or text box on top of it
        // Something locked is paper: it goes on top, the way ink does. Select still gets hold of it, to unlock it.
        const hit = pick(this.store, wp, 8 / this.surface.cam.z);
        if (hit && !hit.locked) {
          this.app.setSelection([hit.id]);
          if (['note', 'text', 'shape', 'table'].includes(hit.type)) {
            this.app.armToolRestore();
            this.app.setTool('select');
            this.app.beginTextEdit(hit);
          } else {
            this.app.setTool('select');
            this.startSelect(e, sp, wp);
          }
          break;
        }
        if (tool === 'note') { if (!dismissedMenu) this.dropNote(wp); }
        else this.action = { type: 'textDraw', start: wp, cur: wp, dismissedMenu };
        break;
      }
      case 'select': default: {
        // pulling a new arrow out of one of an object's dots
        const dot = !this.spaceDown && e.button === 0 ? this.arrowDotAt(sp) : null;
        if (dot) {
          this.action = { type: 'connectDraw', from: { ...dot.spec, x: dot.at.x, y: dot.at.y }, cur: wp, target: null, downSp: sp };
          break;
        }
        // a click on a link to another board follows it - unless it turns into a drag
        const link = !this.spaceDown && e.button === 0 ? this.linkAt(wp) : null;
        this.startSelect(e, sp, wp);
        if (link && (!this.action || this.action.type === 'move')) {
          if (!this.action) this.action = { type: 'tapped' };
          this.action.link = link;
          this.action.linkSp = sp;
        }
        // a click on a voice note plays it - unless it turns into a drag; it stays selected, to move or delete
        const note = !link && !this.spaceDown && e.button === 0 ? voiceAt(this.store, wp, 4 / this.surface.cam.z) : null;
        if (note && this.action && (this.action.type === 'move' || this.app.voice?.isOpen(note.id))) { this.action.voice = note.id; this.action.voiceSp = sp; }
        break;
      }
    }
    /*
     * The laser, and a mouse or finger that is moving the board while a pen
     * does the writing, have no way to leave a mark - so a tap from them on an
     * answer cover can only mean "show me". Remember what they landed on;
     * onUp decides whether it was a tap.
     */
    if (this.action && (tool === 'laser' || tool === 'mousePointer' || (this.app.viewMode && tool === 'pan')) && !this.spaceDown && e.button === 0) {
      this.action.cover = this.app.viewMode ? null : curtainAt(this.store, wp, 8 / this.surface.cam.z);
      this.action.downSp = sp;
      // a voice note is heard the same way: the laser, a finger moving the board, View mode
      if (!this.action.cover) {
        const note = voiceAt(this.store, wp, 8 / this.surface.cam.z);
        if (note) { this.action.voice = note.id; this.action.voiceSp = sp; }
      }
      // while presenting, a tap on a link to another board follows it
      if (!this.action.cover && (this.app.presenting || this.app.viewMode)) {
        const link = this.linkAt(wp);
        if (link) { this.action.link = link; this.action.linkSp = sp; }
      }
    }
    // Whichever pointer began the gesture owns it until it lifts.
    this.actionId = this.action ? e.pointerId : null;
    this.armHoldToMove(e, sp, wp);
    /*
     * An eraser touching down has already asked for exactly the band under it
     * (see eraseSweep). Asking for the whole board on top of that turned its
     * very first contact into a full repaint of every object - the one hitch
     * in an otherwise band-sized scrub, and on a crowded board and an older
     * laptop a visible pause before anything rubbed out, most often felt when
     * the pen was flipped over straight after writing.
     */
    if (!(this.action && this.action.type === 'erase')) this.surface.invalidate();
  }

  /** Advance a right-button drag. Returns true when it consumed the event. */
  moveRightPan(e) {
    const rp = this.rightPan;
    if (!rp || e.pointerId !== rp.id) return false;
    // Something real took this pointer after the right button went down. It
    // owns the movement; the pan quietly stands down.
    if (this.action) { this.rightPan = null; return false; }
    const sp = this.surface.screenPoint(e);
    const dx = sp.x - rp.sp.x, dy = sp.y - rp.sp.y;
    if (!rp.moved && Math.hypot(dx, dy) < TAP_SLOP) return true;   // still a click
    rp.moved = true;
    this.surface.cam.x = rp.cam.x + dx;
    this.surface.cam.y = rp.cam.y + dy;
    this.surface.clampCamera();
    this.setCursor('grabbing');
    this.app.syncZoom();
    this.surface.invalidate();
    return true;
  }

  onMove(e) {
    this.surface.handAt = performance.now();        // work that can wait, waits for the hand (see App.handStill)
    // Only a pointer that is pressing counts as a hand at work. A mouse merely hovering - or a pen's
    // tail held over the glass - keeps moving too, and it must not keep a stuck gesture alive.
    if ((e.buttons & 1) || e.pressure > 0) this._heardAt = performance.now();
    if (this.moveRightPan(e)) return;
    if (e.pointerType === 'pen' && e.buttons) this.app.notePenSeen();
    const sp = this.surface.screenPoint(e);
    if (e.pointerType === 'pen') { this._penAt = performance.now(); this._penSp = sp; this._mouseSp = null; this.followGlow(e, sp); }
    const wp = this.surface.cam.toWorld(sp.x, sp.y);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { sp, wp, type: e.pointerType });
    this.app.boardPoint = { x: wp.x, y: wp.y, at: performance.now() };

    if (this.pinch && this.pointers.size >= 2) { this.updatePinch(); return; }

    if (this.secondaryPan && e.pointerId === this.secondaryPan.id) { this.updateSecondaryPan(sp); return; }

    if (!this.action) {
      /*
       * Windows puts the mouse pointer back the instant the pen leaves
       * proximity: a pointermove arrives with pointerType 'mouse', at the
       * position the nib just left, with no button held. Nobody touched the
       * mouse. Answering it repainted the cursor, so every full stop and every
       * lifted stroke ended in a hand flashing where the nib had been.
       *
       * This used to be recognised by WHERE it landed AND WHEN: within four
       * pixels of the nib's last position, and within 800 milliseconds of it.
       * The clock was the mistake. It measured how quickly the message reached
       * us, which is not a property of the message at all - it is a property of
       * how busy the machine happens to be. Put a screen recorder on the same
       * laptop and the queue lengthens; the ghost turns up a second and a half
       * late, sails past the deadline, and is believed. A hand then blinks
       * where the pen was, between every two words, in front of a class.
       *
       * What settles it, whatever the machine is doing, is that the ghost is
       * ONE report and a hand on a mouse is a stream of them. Windows sends a
       * single "the mouse is here" as the pen leaves and then nothing more,
       * because nothing is moving. A person who picks up a mouse produces
       * report after report, each somewhere new.
       *
       * So the first mouse report after the pen is never believed, wherever it
       * lands - that alone is what makes this independent of both the clock and
       * of exactly where Windows decides to put the pointer. The second one, if
       * it has moved, is a hand: take it, and stop watching, because from then
       * on the mouse is genuinely in use. The cost is one report of delay
       * before the cursor turns into a hand, which at pointer rates is a few
       * thousandths of a second and cannot be seen.
       */
      if (e.pointerType === 'mouse' && !e.buttons && this._penSp) {
        const prev = this._mouseSp;
        this._mouseSp = sp;
        // No previous report to compare with: this is the single one Windows
        // sends by itself. Still sitting in the same place: also not a hand.
        if (!prev || Math.hypot(sp.x - prev.x, sp.y - prev.y) < GHOST_SLOP) return;
        this._penSp = null;
        this._mouseSp = null;
      }
      this.updateHover(sp, wp, e.pointerType, e.pointerType === 'pen' && (e.buttons & 32) !== 0);
      return;
    }

    // Every pointer used to advance the active gesture, whoever it belonged to.
    // A palm sliding on the screen therefore dragged the pen's stroke over to
    // the palm - the ink jumped, or looked like it had simply gone missing.
    if (e.pointerType === 'pen' && (e.buttons & 32) && this.penDrawing()) { this.tailInMidStroke(e, sp, wp); return; }
    if (this.actionId != null && e.pointerId !== this.actionId) return;
    if (this.action.type === 'draw') this.action.heardAt = this._penAt || 0;
    if (e.pointerId === this._firstId && this._firstLast) {
      this._firstTravel = (this._firstTravel || 0) + Math.hypot(sp.x - this._firstLast.x, sp.y - this._firstLast.y);
      this._firstLast = sp;
    }

    // the ring is open under a pen that is still down: it follows the pen, and nothing draws
    if (this.action && this.action.type === 'radial') { this.app.radial?.track(e.clientX, e.clientY); return; }

    // Travelled too far to still be a press-and-hold: this is a stroke. Too far
    // away from the start, or too much ground covered on the spot (see HOLD_TRAVEL).
    if (this._hold && e.pointerId === this._holdId && this._holdFrom) {
      const last = this._holdLast || this._holdFrom, step = Math.hypot(sp.x - last.x, sp.y - last.y);
      if (step >= HOLD_JITTER) { this._holdPath = (this._holdPath || 0) + step; this._holdLast = sp; }
      if (Math.hypot(sp.x - this._holdFrom.x, sp.y - this._holdFrom.y) > HOLD_SLOP || this._holdPath > HOLD_TRAVEL) this.cancelHold();
    }

    // The drawn nib has to keep up with an ink stroke in flight. This is the
    // case the CSS cursor could never cover: Windows hides the system pointer
    // for exactly as long as the pen is down.
    if (this.action.type === 'draw') this.showInkPointer(sp, this.tool, e.pointerType);

    this.lastMotion = { sp, mods: { shift: e.shiftKey, alt: e.altKey }, pressure: this.pressure(e) };
    this.applyMotion(sp, this.lastMotion.mods, e);
    if (this.action && this.action.type === 'draw') this.watchStill(sp);
    if (this.action && this.action.type === 'erase') this.placeRing(sp, this.action.radiusPx);
    this.updateEdgePan();
    /*
     * Every other gesture asks for the whole board here, as it always has.
     *
     * An erase does not, because eraseSweep() has just asked for the exact
     * band it touched - and a plain invalidate() on top of that would throw
     * that away and repaint everything, which is precisely the thing being
     * avoided. Nothing else about the frame differs.
     */
    if (this.action.type !== 'erase') this.surface.invalidate();
  }

  /**
   * Advance the active gesture to a screen point. `e` is the originating
   * pointer event when there is one; auto-pan and canvas-under-the-pen panning
   * call this with `e === null`, which is why nothing here may depend on it.
   */
  applyMotion(sp, mods = {}, e = null) {
    const a = this.action;
    if (!a) return;
    const wp = this.surface.cam.toWorld(sp.x, sp.y);
    const pressure = e ? this.pressure(e) : (this.lastMotion?.pressure ?? 0.5);

    switch (a.type) {
      case 'pan': {
        this.surface.cam.x = a.cam.x + (sp.x - a.sp.x);
        this.surface.cam.y = a.cam.y + (sp.y - a.sp.y);
        this.surface.clampCamera();
        break;
      }
      case 'draw': {
        // The pen leaving the paper does not end the stroke - the points that
        // land off the sheet are simply not picked up, and drawing resumes if
        // it comes back on, exactly as ink behaves at the edge of a page.
        const keep = (q) => !a.sheet || inRect(a.sheet, q.x, q.y);
        let added = false;

        /*
         * Shift held: a straight line, as in Microsoft Whiteboard - from where the pen went down to
         * where it is now, following the hand until it lifts. Music staves, guitar tabs, underlines,
         * the axes of a graph. Close to level, upright or a diagonal it settles exactly on it, so five
         * staff lines come out truly parallel. Once a stroke has gone straight it stays straight, so
         * letting go of Shift a moment before the pen does not curl the end of the line.
         */
        if ((a.straight || (e && e.shiftKey)) && !a.ruled && !(a.pieces && a.pieces.length) && a.obj.points.length) {
          a.straight = true;
          this.drawStraight(a, wp, pressure);
          if (a.obj.effect === 'pencil' && e) PencilSound.move(e.clientX || 0, e.clientY || 0, undefined, this.pressure(e), this.tilt(e));
          break;
        }

        /*
         * Spacing is judged for each candidate point against the one before it,
         * never for the batch as a whole.
         *
         * It used to gate on the LAST position in the batch: if the pen ended
         * the frame near where the previous point was, the whole batch was
         * thrown away - and a high-rate pen delivers a batch per frame. On the
         * turns of an n, w or s the nib goes out and comes straight back, so
         * the frame ends close to where it started even though the pen
         * travelled a long way in between. The excursion was in the coalesced
         * events, and it was discarded with them: the peak of the letter
         * simply never arrived.
         */
        const offer = (raw) => {
          // a stroke that started on the ruler: which edge, if any, is settled by where the pen goes
          if (a.edgePending) this.settleRuledEdge(a, raw);
          /*
           * The plastic is in the way.
           *
           * A stroke that runs ACROSS the ruler is not held to an edge - it is
           * let go on the far side, which is right. But it was joining up
           * through the middle, so a line dragged over the ruler came out
           * drawn straight through the body of it. No ruler has ever let that
           * happen. Points under the plastic are not taken at all, and when
           * the pen comes out the other side the stroke starts again there
           * rather than reaching back across the gap.
           *
           * Judged on where the pen actually IS, before the edge deflection
           * below moves it - after that every point under the body has already
           * been pushed onto one edge or the other and none of them looks like
           * it was ever underneath. A ruled stroke is exempt: it lives on an
           * edge by definition.
           */
          if (!a.ruled && this.underThePlastic(raw)) { a.blocked = true; return; }
          /*
           * Off the visible board: past the edge of the window, or under the
           * toolbar. A pen carried on past the edge used to keep laying ink
           * out there, out of sight - and since the board no longer slides
           * along under the pen at the edges, nothing brought it back into
           * view either. It is the edge of the paper now: nothing is picked up
           * out there, and coming back on starts afresh where the pen re-enters
           * rather than joining across the gap.
           */
          if (a.view) {
            // ...and it stops exactly AT the edge, not at whichever sample last fell inside it: the
            // crossing is found between that sample and the first one outside, and so is the
            // point it comes back in at, so a line run off the screen and back meets the edge cleanly
            if (!this.onScreen(a.view, raw)) {
              if (!a.offView && a.lastIn) {
                const edge = this.edgeBetween(a.view, a.lastIn, raw);
                if (edge && keep(edge)) { a.obj.points.push({ ...edge, p: raw.p }); added = true; }
              }
              a.offView = true; a.lastOut = raw; a.blocked = true;
              return;
            }
            if (a.offView) {
              a.offView = false;
              this.breakStroke(a); a.blocked = false;
              const edge = a.lastOut ? this.edgeBetween(a.view, raw, a.lastOut) : null;
              if (edge && keep(edge)) a.obj.points.push({ ...edge, p: raw.p });
            }
            a.lastIn = raw;
          }
          const cand = this.snapToRuler(raw, a);
          const prev = a.obj.points[a.obj.points.length - 1];
          if (prev && dist(prev, cand) * this.surface.cam.z <= 1.2) return;
          if (!keep(cand)) return;
          if (a.blocked) { this.breakStroke(a); a.blocked = false; }
          a.obj.points.push(cand);
          added = true;
        };

        // coalesced events give smoother ink on high-rate pens
        const evs = e && e.getCoalescedEvents ? e.getCoalescedEvents() : null;
        if (evs && evs.length) {
          for (const ce of evs) {
            const csp = this.surface.screenPoint(ce);
            const cwp = this.surface.cam.toWorld(csp.x, csp.y);
            offer({ ...cwp, p: this.pressure(ce) });
          }
        } else offer({ ...wp, p: pressure });

        if (added) a.obj.bbox = bboxOfPoints(a.obj.points);
        if (a.obj.effect === 'pencil' && e) {
          a.tiltSum = (a.tiltSum || 0) + this.tilt(e); a.tiltN = (a.tiltN || 0) + 1;
          PencilSound.move(e.clientX || 0, e.clientY || 0, undefined, this.pressure(e), this.tilt(e));
          // the line widens as it is drawn, not only when the pencil lifts
          const lying = a.tiltSum / a.tiltN;
          if (lying > 0.05) a.obj.tilt = +lying.toFixed(2); else delete a.obj.tilt;
        }
        if (a.snapped) { this.surface.wetTail = null; break; }     // the clean shape is showing, not the ink
        this.sendInkTrail(e, a, wp, pressure);
        this.surface.wetTail = this.predictTail(e, a);
        break;
      }
      case 'erase': {
        this.eraseSweep(a, a.last, wp);
        a.last = wp;
        a.cursor = wp;
        break;
      }
      case 'laser': {
        // One point per frame turns a fast sweep into a chain of long straight
        // chords that visibly lag the pointer. The coalesced events carry where
        // the pointer actually went between frames, same as ink does.
        const trail = this.surface.laser;
        const now = performance.now();
        const evs = e && e.getCoalescedEvents ? e.getCoalescedEvents() : null;

        /*
         * A browser hands over several high-rate pen samples in one
         * pointermove. Stamping the whole packet with the time it was
         * delivered made the tail lose all of them on the same frame, which
         * looked like square chunks vanishing off the end rather than a trail
         * fading. Each sample needs a time of its own.
         *
         * Every coalesced sample already carries the moment it was actually
         * taken, on the same clock the fade is measured against, so that is
         * what is kept. Sharing the gap since the previous point out evenly
         * would also stagger them, but it is only right while the pointer is
         * moving: after a pause, four samples taken within a frame of each
         * other would be dated across the whole pause, and a flick would be
         * born half faded and die almost at once. Real times cannot do that.
         */
        const samples = [];
        if (evs && evs.length) {
          for (const ce of evs) {
            const csp = this.surface.screenPoint(ce);
            const cwp = this.surface.cam.toWorld(csp.x, csp.y);
            samples.push({ x: cwp.x, y: cwp.y, t: ce.timeStamp });
          }
        }
        // Some engines leave the pointermove itself out of the packet. Offering
        // the current position last means a quick curve reaches the nib instead
        // of visibly cutting the corner.
        samples.push({ x: wp.x, y: wp.y, t: now });

        /*
         * A time is used only if it is on this clock and in the recent past. A
         * synthetic event, or an engine that reports zero, falls back to now
         * rather than laying down a point that is already dead. Each point is
         * also held to the one before it: pruning walks the trail from the
         * front and stops at the first point still alive, so a time that went
         * backwards would strand everything behind it.
         */
        let floor = trail.length ? trail[trail.length - 1].t : now - Surface.LASER_LIFE;
        for (const q of samples) {
          const last = trail[trail.length - 1];
          if (last && dist(last, q) * this.surface.cam.z <= 0.75) continue;
          const fresh = typeof q.t === 'number' && q.t <= now && now - q.t < Surface.LASER_LIFE;
          const t = Math.max(floor, fresh ? q.t : now);
          trail.push({ x: q.x, y: q.y, t });
          floor = t;
        }
        break;
      }
      case 'marquee': a.cur = wp; break;
      case 'lasso': {
        const last = a.pts[a.pts.length - 1];
        if (dist(last, wp) * this.surface.cam.z > 3) a.pts.push(wp);
        break;
      }
      case 'move': {
        let dx = wp.x - a.start.x, dy = wp.y - a.start.y;
        if (a.holdMenu && Math.hypot(dx, dy) * this.surface.cam.z > TAP_SLOP) {
          this.app.hideMenus();
          a.holdMenu = false;
        }
        if (mods.shift) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
        for (const o of a.objs) {
          if (o.type === 'connector') {
            // An arrow's box also depends on what it holds, which may be moving
            // too, so it cannot be moved by "where its box was plus the drag".
            // Its own ends are: from where they started, by the drag.
            a.ends ??= new Map();
            if (!a.ends.has(o.id)) a.ends.set(o.id, { a: o.a && { ...o.a }, b: o.b && { ...o.b } });
            const st = a.ends.get(o.id);
            if (o.a && st.a) { o.a.x = st.a.x + dx; o.a.y = st.a.y + dy; }
            if (o.b && st.b) { o.b.x = st.b.x + dx; o.b.y = st.b.y + dy; }
            continue;
          }
          const b = a.origin.get(o.id);
          translateObject(o, b.x + dx - boundsOf(o).x, b.y + dy - boundsOf(o).y);
        }
        this.clampGroupToPaper(a.objs);
        this.surface.touch?.();
        break;
      }
      case 'resize': {
        const box = a.box;
        const anchor = a.anchor;
        let sx = 1, sy = 1;
        const h = a.handle;
        if (h.includes('e')) sx = (wp.x - anchor.x) / (box.x + box.w - anchor.x || 1);
        if (h.includes('w')) sx = (wp.x - anchor.x) / (box.x - anchor.x || 1);
        if (h.includes('s')) sy = (wp.y - anchor.y) / (box.y + box.h - anchor.y || 1);
        if (h.includes('n')) sy = (wp.y - anchor.y) / (box.y - anchor.y || 1);
        if (h === 'n' || h === 's') sx = 1;
        if (h === 'e' || h === 'w') sy = 1;
        const uniform = mods.shift || a.objs.some((o) => o.type === 'image' || o.type === 'math') || (h.length === 2 && !mods.alt);
        if (uniform && h.length === 2) { const s = Math.max(Math.abs(sx), Math.abs(sy)); sx = Math.sign(sx || 1) * s; sy = Math.sign(sy || 1) * s; }
        sx = clamp(sx, -20, 20); sy = clamp(sy, -20, 20);
        if (Math.abs(sx) < 0.02) sx = 0.02 * Math.sign(sx || 1);
        if (Math.abs(sy) < 0.02) sy = 0.02 * Math.sign(sy || 1);
        for (const o of a.objs) {
          const was = a.origin.get(o.id);
          Object.assign(o, structuredClone(was));
          scaleObject(o, sx, sy, anchor.x, anchor.y);
          if (o.type === 'text') this.fitResizedText(o, h, was);
        }
        this.clampGroupToPaper(a.objs);
        this.surface.touch?.();
        break;
      }
      case 'rotate': {
        const c = a.center;
        let ang = Math.atan2(wp.y - c.y, wp.x - c.x) - a.a0;
        if (mods.shift) ang = Math.round(ang / (Math.PI / 12)) * (Math.PI / 12);
        for (const o of a.objs) {
          Object.assign(o, structuredClone(a.origin.get(o.id)));
          rotateObjectAround(o, ang, c.x, c.y);
        }
        this.clampGroupToPaper(a.objs);
        this.surface.touch?.();
        a.angle = ang;
        break;
      }
      case 'shapeDraw': {
        a.cur = wp; a.shift = !!mods.shift;
        const linear = ['line', 'arrow', 'doubleArrow'].includes(this.app.settings.shapeKind);
        if (linear && (mods.alt || a.loose)) { a.loose = true; a.targetStart = null; a.targetEnd = null; break; }
        if (linear) {
          // the far end meets a line's end too, when it comes within reach of one
          const near = this.lineEndNear(wp, a.start);
          if (near) a.cur = near;
          // an arrow being drawn notices what each end lands on
          if (a.targetStart === undefined) a.targetStart = this.arrowTarget(a.start);
          a.targetEnd = near ? null : this.arrowTarget(a.cur, a.targetStart);
        }
        break;
      }
      case 'connectDraw': {
        a.cur = wp;
        a.target = this.arrowTarget(wp, a.from);
        break;
      }
      case 'connEnd': {
        const o = a.obj;
        const other = a.which === 'a' ? o.b : o.a;
        const target = this.arrowTarget(wp, other);
        a.target = target;
        o[a.which] = target ? { ...target, x: wp.x, y: wp.y } : { x: wp.x, y: wp.y };
        this.surface.invalidate();
        break;
      }
      case 'connBend': {
        const o = a.obj;
        const bend = bendThrough(o, wp);
        // pulled back to the line, it straightens out again
        if (Math.abs(bend) < 0.04) { o.route = 'straight'; o.bend = 0; }
        else { o.route = 'curved'; o.bend = bend; }
        this.surface.invalidate();
        break;
      }
      case 'textDraw': a.cur = wp; break;
      case 'rulerMove': {
        this.ruler.x = a.x0 + (wp.x - a.start.x);
        this.ruler.y = a.y0 + (wp.y - a.start.y);
        break;
      }
      case 'rulerStretch': {
        const r = this.ruler, cos = Math.cos(r.angle), sin = Math.sin(r.angle);
        const pulled = (wp.x - a.start.x) * cos + (wp.y - a.start.y) * sin;
        const min = Interaction.RULER_MIN_PX / this.surface.cam.z;
        const len = Math.min(Interaction.RULER_MAX, Math.max(min, a.len0 + pulled));
        r.length = len;
        r.x = a.left.x + (cos * len) / 2;
        r.y = a.left.y + (sin * len) / 2;
        break;
      }
      case 'protArm': this.aimProtArm(wp, mods.shift); break;
      case 'rulerRotate': {
        // Grabbing the far end turns it the same way round, not upside down.
        const ang = Math.atan2(wp.y - this.ruler.y, wp.x - this.ruler.x) + (a.flip ? Math.PI : 0);
        this.ruler.angle = mods.shift ? Math.round(ang / (Math.PI / 36)) * (Math.PI / 36) : ang;
        break;
      }
    }
  }

  onUp(e) {
    if (e.pointerId === this._sidePress) { this._sidePress = null; this._sideUntil = performance.now() + 600; }
    if (e.pointerType === 'pen') { this._penAt = performance.now(); this._penSp = this.surface.screenPoint(e); this._mouseSp = null; }
    if (this.rightPan && e.pointerId === this.rightPan.id) {
      const moved = this.rightPan.moved;
      this.rightPan = null;
      // only a drag swallows the menu; a plain right-click still opens it
      if (moved) this._eatNextMenu = true;
      // Only bow out early if this pointer is doing nothing else. If it is also
      // mid-gesture, fall through so the gesture is finished and the pointer is
      // forgotten, rather than both being left hanging.
      if (!this.pointers.has(e.pointerId)) {
        this.updateHover(this.surface.screenPoint(e), this.surface.cam.toWorld(0, 0), e.pointerType);
        return;
      }
    }
    if (e.pointerId === this._holdId) this.cancelHold();
    this.pointers.delete(e.pointerId);
    if (this.secondaryPan && e.pointerId === this.secondaryPan.id) { this.secondaryPan = null; return; }
    if (this.pinch) { if (this.pointers.size < 2) this.pinch = null; return; }
    const a = this.action;
    if (!a || (this.actionId != null && e.pointerId !== this.actionId)) return;
    if (a.type === 'radial') {
      this.action = null; this.actionId = null;
      this.app.radial?.release(e.clientX, e.clientY);
      return;
    }
    this.stopEdgePan();
    this.lastMotion = null;
    const sp = this.surface.screenPoint(e);
    const wp = this.surface.cam.toWorld(sp.x, sp.y);

    let follow = null;
    if (a.link && a.linkSp && Math.hypot(sp.x - a.linkSp.x, sp.y - a.linkSp.y) < TAP_SLOP) {
      // A tap on a link: nothing moves, nothing is left selected behind - the board is opened.
      if (a.type === 'move') { this.store.restoreSnapshot(a.snap); }
      a.type = 'tapped';
      follow = a.link.ref;
    }

    if (a.voice && a.voiceSp && Math.hypot(sp.x - a.voiceSp.x, sp.y - a.voiceSp.y) < TAP_SLOP) {
      // a tap, not a drag: whatever the pointer nudged goes back where it was, and the note plays
      if (a.type === 'move' && a.snap) this.store.restoreSnapshot(a.snap);
      this.app.voice?.play(a.voice, this.surface.cam.toWorld(a.voiceSp.x, a.voiceSp.y));
    }

    if (a.cover && a.downSp && Math.hypot(sp.x - a.downSp.x, sp.y - a.downSp.y) < TAP_SLOP) {
      // A tap, not a drag: whatever the pointer nudged on its way down goes
      // back where it was, and the only change is the cover coming off.
      if (a.type === 'move') { this.store.restoreSnapshot(a.snap); a.type = 'tapped'; }
      this.app.revealCurtain(a.cover.id);
    }

    switch (a.type) {
      case 'laser': break;            // the trail fades on its own
      // the length it was stretched to is remembered, as it looked on screen, for next time it comes out
      case 'rulerStretch':
        this.app.settings.rulerLengthPx = Math.round(this.ruler.length * this.surface.cam.z);
        this.app.saveSettings?.();
        break;
      case 'draw':
        PencilSound.stop();
        // A tap can dismiss a selection, or pick something up with a finger.
        // Neither should become ink or an undo entry. See tappedAnObject().
        if (this.app.viewMode || !this.tappedAnObject(a, e)) this.finishStroke(a);
        break;
      case 'erase':
        this.finishErase(a);
        if (a.tail) this._tailUp = { at: performance.now(), sp };
        // back to the resting size where the pen or mouse still hovers; a finger has no hover, so it goes
        if (e && e.pointerType === 'touch') this.hideRing(); else if (this._ringSp) this.placeRing(this._ringSp, this.app.settings.eraserSize / 2);
        break;
      case 'marquee': {
        const box = normalizeBox({ x: a.start.x, y: a.start.y, w: a.cur.x - a.start.x, h: a.cur.y - a.start.y });
        const found = (Math.abs(box.w) < 3 && Math.abs(box.h) < 3) ? [] : inBox(this.store, box, false);
        this.app.setSelection(found.map((o) => o.id), a.additive);
        break;
      }
      case 'lasso': {
        const found = inLasso(this.store, a.pts);
        this.app.setSelection(found.map((o) => o.id), e.shiftKey);
        break;
      }
      case 'move': {
        const moved = Math.hypot(wp.x - a.start.x, wp.y - a.start.y) * this.surface.cam.z;
        /*
         * A click that did not travel means "just this one", and collapses a
         * multi-selection down to whatever was under the cursor. That is right
         * for a plain click and completely wrong for a Ctrl-click: gathering
         * four things up and watching the selection snap back to the last one
         * on mouse-up is exactly what made Ctrl-click look broken. A click
         * that was adding says so, and is left alone.
         */
        if (!a.transient && !a.additive && moved < TAP_SLOP && a.tapId) {
          this.app.setSelection([a.tapId], false);
        }
        this.releaseFromCovers(a.snap);
        this.store.commitSnapshot('move', a.snap);
        break;
      }
      case 'resize': this.store.commitSnapshot('resize', a.snap); break;
      case 'rotate': this.store.commitSnapshot('rotate', a.snap); break;
      case 'shapeDraw': this.finishShape(a); break;
      case 'textDraw': this.finishTextBox(a); break;
      case 'connEnd': this.store.commitSnapshot('arrow end', a.snap); break;
      case 'connBend': this.store.commitSnapshot('bend arrow', a.snap); break;
      case 'connectDraw': {
        // a tap on a dot is not an arrow
        if (Math.hypot(sp.x - a.downSp.x, sp.y - a.downSp.y) < 8) break;
        const end = a.target ? { ...a.target, x: wp.x, y: wp.y } : { x: wp.x, y: wp.y };
        const o = this.app.addConnector(a.from, end);
        this.app.setSelection([o.id]);
        break;
      }
    }
    this.action = null;
    this.actionId = null;
    // The stroke is over, so the system cursor is coming back: hand the pointer
    // over now rather than waiting for a move that, on a pen just lifted off,
    // may not arrive for some time. After `action` is cleared, so that
    // showInkPointer sees a hover and picks the system cursor.
    if (a.type === 'draw' && (this.tool === 'pen' || this.tool === 'highlighter')) {
      this.showInkPointer(sp, this.tool, e.pointerType);
    }
    this.app.syncUI();
    // The one moment a save cannot interrupt anything: the gesture is over and
    // the next has not begun.
    this.app.onGestureEnd?.();
    this.surface.invalidate();
    if (follow) this.app.openBoardRef(follow);
  }

  /** The link to another board under a board point: a card, or a link inside some words. */
  linkAt(wp) {
    // Ink and arrows drawn over a link do not hide it - a tick written on a
    // card, or an arrow pointing at it, is no reason for it to stop working.
    // Anything else on top of it (a note, a picture) does.
    for (const o of pickAll(this.store, wp, 4 / this.surface.cam.z)) {
      if (o.hidden || o.type === 'stroke' || o.type === 'connector') continue;
      for (const r of linkRectsOf(o)) if (inQuad(r.quad, wp)) return { ref: r.ref, id: o.id };
      return null;
    }
    return null;
  }

  /* ------------------------------------------------------------ *
   *  gesture starters
   * ------------------------------------------------------------ */
  /** Which transform handle is under `sp`, if any. */
  handleAt(sp) {
    const sel = this.surface.selection;
    if (!sel.size || this.surface.selectionIsLocked()) return null;
    // a voice note opened up into its player shows no handles, so none can be grabbed
    if (sel.size === 1 && this.surface.selectionBoxFor && this.surface.selectionBoxFor([...sel][0])) return null;
    const arrow = this.selectedArrow();
    if (arrow) {
      // an arrow has its two ends and (unless it is elbowed) its middle, not a box
      const grab = this._lastDownType === 'touch' ? 22 : HANDLE_GRAB;
      for (const [k, p] of Object.entries(this.arrowHandles(arrow))) {
        if (Math.hypot(p.x - sp.x, p.y - sp.y) <= grab) return k;
      }
      return null;
    }
    const box = this.surface.selectionScreenBox();
    if (!box) return null;
    const hp = handlePositions(box);
    const grab = this._lastDownType === 'touch' ? 22 : HANDLE_GRAB;
    let best = null, bestD = Infinity;
    for (const k of [...HANDLES, 'rot']) {
      const d = Math.hypot(hp[k].x - sp.x, hp[k].y - sp.y);
      if (d <= grab && d < bestD) { best = k; bestD = d; }
    }
    // an arrow dot that is nearer than the handle is the thing being reached for
    if (best) {
      const dot = this.arrowDotAt(sp);
      if (dot && dot.dist < bestD) return null;
    }
    return best;
  }

  /**
   * Start a resize or rotate from a handle.
   *
   * This runs before the active tool is consulted: if a handle is visible it is
   * draggable, whatever tool is selected. Without that, handles shown on a
   * freshly created or freshly imported object look live but do nothing until
   * you also switch to Select.
   */
  /**
   * Double-click a text box's side handle: back to fitting its words.
   *
   * A box sized by hand keeps the width it was given, as it would in Word or
   * PowerPoint. This is the way back: it wraps at the width it has now, then
   * hugs its words again, growing and shrinking as they are typed, exactly
   * like a box that was never resized. One undo puts the hand-set size back.
   */
  fitTextToWords(sp) {
    const k = this.handleAt(sp);
    if (k !== 'e' && k !== 'w') return false;
    const sel = [...this.surface.selection];
    const o = sel.length === 1 ? this.store.get(sel[0]) : null;
    if (!o || o.type !== 'text' || o.locked) return false;
    const fit = this.app.textEditor?.fitBox?.(o, o.text || '', o.w);
    if (!fit) return false;
    // The words stay exactly where they are; only the empty space goes.
    const patch = { autoSize: true, wrapW: o.w, w: fit.w, h: fit.h };
    this.action = null; this.actionId = null;
    this.store.update(o.id, patch, 'fit text');
    this.surface.invalidate();
    return true;
  }

  /**
   * A text box being resized keeps all of its words in view.
   *
   * Resizing used to stretch the box like a picture: dragging a side made the
   * lettering bigger as well as the box wider, and the height stayed wherever
   * the drag left it - so narrowing a box wrapped its words onto more lines
   * than it had room for, and the last ones simply were not drawn. Now a side
   * handle changes where the words wrap and nothing else, a corner still
   * scales the lettering, and either way the box is exactly as tall as its
   * words at the new width. Dragging the top edge keeps the bottom where it
   * was, as any top-edge drag does.
   */
  fitResizedText(o, handle, was) {
    if (handle === 'e' || handle === 'w') o.fontSize = was.fontSize;
    const fit = this.app.textEditor?.fitBox?.(o, o.text || '', o.w);
    if (!fit) return;
    const bottom = o.y + o.h;
    o.h = fit.h;
    if (handle.includes('n')) o.y = bottom - o.h;
    o.wrapW = o.w;
  }

  /** The one arrow selected on its own, if that is what is selected. */
  selectedArrow() {
    const sel = this.surface.selection;
    if (sel.size !== 1) return null;
    const o = this.store.get([...sel][0]);
    return o && o.type === 'connector' && !o.locked ? o : null;
  }

  /** Screen positions of a selected arrow's handles: its ends, and its middle unless it is elbowed. */
  arrowHandles(o) {
    const r = connectorRoute(o);
    const cam = this.surface.cam;
    const out = { connA: cam.toScreen(r.a.x, r.a.y), connB: cam.toScreen(r.b.x, r.b.y) };
    if (r.kind !== 'elbow') { const m = midPoint(o); out.connMid = cam.toScreen(m.x, m.y); }
    return out;
  }

  /**
   * The dots a new arrow can be pulled out of.
   *
   * Round the thing under the pointer (with Select), or round the one thing
   * selected - which is how a finger, with nothing to hover, gets them. They
   * stay while the pointer travels from the object out to a dot (the dots sit
   * outside the object, so the pointer has to leave it to reach one). On a
   * selected object the top dot sits above the rotate handle, not on it.
   */
  arrowDots() {
    if (this.tool !== 'select' || this.action) return null;
    const sel = this.surface.selection;
    const usable = (x) => x && x.type !== 'connector' && x.type !== 'curtain' && !x.hidden && !x.locked && !this.looseInk(x);
    let o = this.surface.hoverId ? this.store.get(this.surface.hoverId) : null;
    if (!usable(o)) o = this._dotHost ? this.store.get(this._dotHost) : null;
    if (!usable(o)) o = null;
    let selected = false;
    if (!o && sel.size >= 1) {
      const objs = [...sel].map((id) => this.store.get(id)).filter(Boolean);
      const gid = objs[0]?.groupId;
      if (objs.length === 1 || (gid && objs.every((x) => x.groupId === gid))) { o = objs[0]; selected = true; }
    } else if (o && sel.has(o.id)) selected = true;
    // a locked page is something to point AT, not something to pull arrows out of every time it is hovered
    if (!o || o.type === 'connector' || o.type === 'curtain' || o.hidden || o.locked || this.looseInk(o)) return null;
    const spec = o.groupId && o.groupId !== this.app.openGroup ? { group: o.groupId } : { id: o.id };
    const box = endBox(spec);
    if (!box) return null;
    const z = this.surface.cam.z;
    // clear of the selection handles, which sit right on the box
    const dots = dotsFor(box, 22 / z);
    if (selected) {
      // the rotate handle is 28px above the selection box, which is 6px outside the object
      const sb = this.surface.selectionScreenBox();
      if (sb) dots.n = this.surface.cam.toWorld(sb.x + sb.w / 2, sb.y - 28 - 24);
    }
    return { spec, box, dots };
  }

  /** Does the selection, as it stands, get arrow dots (one object, or one group, that can hold an arrow)? */
  selectionHasDots() {
    const objs = [...this.surface.selection].map((id) => this.store.get(id)).filter(Boolean);
    const gid = objs[0]?.groupId;
    if (!(objs.length === 1 || (gid && objs.every((x) => x.groupId === gid)))) return false;
    const o = objs[0];
    return o.type !== 'connector' && o.type !== 'curtain' && !o.hidden && !o.locked && !this.looseInk(o);
  }

  /** Pen or highlighter ink on its own - not something arrows hold on to. Grouped, it is part of its group. */
  looseInk(o) {
    return !!o && o.type === 'stroke' && !(o.groupId && o.groupId !== this.app.openGroup);
  }

  /** The arrow dot under a screen point, if any. */
  arrowDotAt(sp) {
    const d = this.arrowDots();
    if (!d) return null;
    const cam = this.surface.cam;
    const grab = this._lastDownType === 'touch' ? 20 : 11;
    for (const [side, p] of Object.entries(d.dots)) {
      const q = cam.toScreen(p.x, p.y);
      const dist = Math.hypot(q.x - sp.x, q.y - sp.y);
      if (dist <= grab) return { ...d, side, at: p, dist };
    }
    return null;
  }

  /**
   * Which object's dots to keep showing. The one under the pointer, or - when
   * the pointer has just stepped off it towards a dot - the one it left, for
   * as long as the pointer stays within reach of that object's dots.
   */
  keepDotHost(hit, wp) {
    const was = this._dotHost;
    if (hit && hit.type !== 'connector' && hit.type !== 'curtain' && !this.looseInk(hit)) this._dotHost = hit.id;
    else if (this._dotHost) {
      const o = this.store.get(this._dotHost);
      const box = o ? endBox(o.groupId && o.groupId !== this.app.openGroup ? { group: o.groupId } : { id: o.id }) : null;
      const m = 40 / this.surface.cam.z;
      const near = box && wp.x > box.x - m && wp.x < box.x + box.w + m && wp.y > box.y - m && wp.y < box.y + box.h + m;
      if (!near) this._dotHost = null;
    }
    if (this._dotHost !== was) this.surface.invalidate();
  }

  /** What an arrow end at world point `wp` would hold on to, never the same thing as `other`. */
  /** The end of a line already on the board within reach of `wp` (a few screen pixels), if any - never `not` itself. */
  lineEndNear(wp, not = null) {
    const reach = (this.coarsePointer ? 16 : 10) / this.surface.cam.z;
    let best = null, bd = reach;
    for (const p of lineEnds(this.store)) {
      if (not && Math.hypot(p.x - not.x, p.y - not.y) < 1e-6) continue;
      const d = Math.hypot(p.x - wp.x, p.y - wp.y);
      if (d < bd) { bd = d; best = { x: p.x, y: p.y }; }
    }
    return best;
  }

  arrowTarget(wp, other = null, except = null) {
    const t = targetAt(this.store, wp, 8 / this.surface.cam.z, { except, openGroup: this.app.openGroup });
    return t && !sameTarget(t, other) ? t : null;
  }

  startHandleGesture(sp, wp, pressed = null) {
    const k = pressed || this.handleAt(sp);
    if (!k) return false;
    if (k === 'connA' || k === 'connB' || k === 'connMid') {
      const o = this.selectedArrow();
      if (!o) return false;
      const snap = this.store.snapshot([o.id]);
      this.action = k === 'connMid'
        ? { type: 'connBend', obj: o, snap }
        : { type: 'connEnd', obj: o, snap, which: k === 'connA' ? 'a' : 'b', target: null };
      return true;
    }
    const sel = this.surface.selection;
    const ids = withAttached(this.store, [...sel]);
    const objs = ids.map((id) => this.store.get(id)).filter(Boolean);
    if (!objs.length) return false;
    const snap = this.store.snapshot(ids);
    const origin = new Map(objs.map((o) => [o.id, structuredClone(o)]));
    const wbox = this.surface.selectionBounds();
    if (k === 'rot') {
      const c = { x: wbox.x + wbox.w / 2, y: wbox.y + wbox.h / 2 };
      this.action = { type: 'rotate', objs, snap, origin, center: c, a0: Math.atan2(wp.y - c.y, wp.x - c.x) };
    } else {
      this.action = { type: 'resize', objs, snap, origin, handle: k, box: wbox, anchor: anchorFor(k, wbox) };
    }
    return true;
  }

  /**
   * Begin dragging the existing selection if `wp` is inside it.
   * Used by the lasso tool so a selection can be moved without switching tools.
   */
  /**
   * Start the clock on a press-and-hold, if this could be one.
   *
   * A finger or stylus can select an object without leaving the ink tool.
   * This also covers a finger set to pan, where touching an object begins
   * a transient move. A quick tap or a stroke keeps its usual meaning.
   */
  armHoldToMove(e, sp, wp) {
    this.cancelHold();
    if (this.app.viewMode) return;          // nothing can be picked up while only looking
    // A finger or a stylus. A mouse has a right button and does not need this.
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    if (!this.holdAllowed(e)) return;
    // Bare board first, and before the test below. That test asks whether this
    // could become "pick the object up", which is a question about drawing and
    // panning - so with Select in hand it said no, and the board menu was
    // unreachable under the one tool people most expect it from.
    /*
     * What the finger is actually on.
     *
     * A fingertip is far blunter than a pen line, and a drawing is mostly gaps:
     * holding "on" a doodle usually means holding in the space between its
     * lines. That space used to count as bare board, so the shortcut ring
     * opened where the person was trying to pick the drawing up. Three things
     * now count as being on something: near a line (a finger gets more room
     * than a pen), anywhere inside a group, and anywhere inside what is already
     * selected. Only truly empty board gets the ring.
     */
    const z = this.surface.cam.z;
    const tol = (e.pointerType === 'touch' ? 20 : e.pointerType === 'pen' ? 12 : 8) / z;
    const sel = this.surface.selection;
    const inSel = this.inSelection(wp, tol);
    const hit = this.heldThing(wp, e.pointerType);
    if (!hit && !inSel) { this.armHoldOnBoard(e, sp, wp); return; }
    // holding inside the selection picks the whole selection up, as it is
    const keep = inSel || (hit && sel.has(hit.id));
    const eligible = () => this.action && (this.action.type === 'draw' || this.action.type === 'pan'
      || this.action.type === 'shapeDraw'
      || (this.action.type === 'move' && this.action.transient));
    // A drawing finger, or a panning one. Once the finger stopped drawing and
    // started moving the board, "hold it to pick it up" was the only way left
    // to get hold of an object without going to the toolbar - so it has to
    // work from a pan too, not just from a stroke.
    if (!eligible()) return;
    this._holdFrom = sp;
    this._holdLast = sp;
    this._holdPath = 0;
    this._holdId = e.pointerId;
    this._hold = setTimeout(() => {
      this._hold = null;
      // The finger may have lifted, begun a real stroke, or dragged the board
      // away in the meantime.
      if (!eligible()) return;
      // The mark never becomes an object, so there is nothing to undo. A pan
      // has moved nothing either - the slop check above cancels the hold long
      // before the board travels far enough to notice.
      this.surface.wet = null;
      this.surface.wetPieces = null;
      this.action = null;
      const locked = !keep && hit.locked;
      if (!keep) this.app.setSelection([hit.id]);
      if (locked) this.action = { type: 'holdSelect' };
      else if (!this.startMoveOnSelection(wp, true)) { this.actionId = null; return; }   // already known to be on it, finger's allowance and all
      this.actionId = this._holdId;
      this.action.holdMenu = true;
      if (document.documentElement?.dataset.platform !== 'android') this.app.showContextMenu(e);
      // A hidden gesture nobody is told about is a gesture nobody uses.
      this.app.toast(locked ? t('Locked — choose Unlock to resize or move') : t('Selected — drag a handle to resize'), 'check', 1400);
      this.surface.invalidate();
    }, e.pointerType === 'pen' ? PEN_HOLD_MS : HOLD_MS);
  }

  /**
   * What a press-and-hold at `wp` is holding, or null for bare board.
   *
   * Looked for in widening steps, so the nearest thing wins: on a line (with a
   * finger's allowance), then anywhere inside a group, then ink close by. That
   * last step is for a drawing that was never grouped - a face, a doodle - whose
   * gaps are a finger's width from its lines: holding there picks up the line
   * nearest the finger. Only board with nothing within about 48 screen pixels
   * (36 for a pen) counts as empty, and only that opens the ring.
   */
  heldThing(wp, type) {
    const z = this.surface.cam.z;
    const steps = type === 'touch' ? [20, 34, 48] : type === 'pen' ? [12, 24, 36] : [8];
    const first = pick(this.store, wp, steps[0] / z);
    if (first) return first;
    const g = this.groupAt(wp);
    if (g) return g;
    for (const px of steps.slice(1)) { const h = pick(this.store, wp, px / z); if (h) return h; }
    return null;
  }

  /**
   * Where the pen is about to be: a short tail drawn ahead of the ink, never kept.
   *
   * Every bit of ink reaches the screen a frame or two after the pen made it - the relay of
   * Windows, the browser and the canvas. Native ink apps hide that by drawing a little way ahead of
   * the last real sample, along the line the pen is moving. The browser offers the same guess
   * (getPredictedEvents), and this draws it: at most three predicted samples, never more than a short
   * reach ahead, in the stroke's own colour and pressure. It is never part of the stroke. The next
   * real sample replaces it, lifting the pen drops it, and what is saved is exactly what was drawn.
   *
   * Left out where a guess would be wrong: a straight line (it is going where the line goes, not
   * where the pen wanders), a stroke held to the ruler, and ink past the edge of the sheet or screen.
   */
  predictTail(e, a) {
    if (this.app.settings.drawAhead !== true || !e || typeof e.getPredictedEvents !== 'function') return null;
    if (!a || a.type !== 'draw' || a.straight || a.ruled || a.edgePending || a.blocked || a.offView) return null;
    const pts = a.obj && a.obj.points;
    const last = pts && pts[pts.length - 1];
    if (!last) return null;
    let preds;
    try { preds = e.getPredictedEvents(); } catch { return null; }
    if (!preds || !preds.length) return null;
    const z = this.surface.cam.z, reach = Interaction.PREDICT_REACH / z;
    const tail = [];
    for (const pe of preds.slice(0, 3)) {
      const sp = this.surface.screenPoint(pe);
      const q = this.surface.cam.toWorld(sp.x, sp.y);
      const d = Math.hypot(q.x - last.x, q.y - last.y);
      if (d > reach) {
        // a guess further out than a nib-length is cut back to that length, along the same direction
        if (d > 0) tail.push({ x: last.x + (q.x - last.x) * reach / d, y: last.y + (q.y - last.y) * reach / d, p: last.p });
        break;
      }
      tail.push({ x: q.x, y: q.y, p: last.p });
    }
    if (!tail.length) return null;
    // Only on a line the pen is already following. At a sharp corner the guess would carry on past
    // it for a frame and blunt the look of the corner, so there the ink simply waits for the pen.
    const prev = pts[pts.length - 2];
    if (!prev) return null;
    const ux = last.x - prev.x, uy = last.y - prev.y, vx = tail[tail.length - 1].x - last.x, vy = tail[tail.length - 1].y - last.y;
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (!lu || !lv || (ux * vx + uy * vy) / (lu * lv) < 0.85) return null;
    if (a.sheet && !tail.every((q) => inRect(a.sheet, q.x, q.y))) return null;
    if (a.view && !tail.every((q) => this.onScreen(a.view, q))) return null;
    return { forPts: pts, len: pts.length, points: tail };
  }

  /** Is `wp` on the current selection's box, give or take `pad`? */
  inSelection(wp, pad = 0) {
    const sel = this.surface.selection;
    if (!sel.size) return false;
    const b = this.surface.selectionBounds();
    return !!b && wp.x >= b.x - pad && wp.x <= b.x + b.w + pad && wp.y >= b.y - pad && wp.y <= b.y + b.h + pad;
  }

  /**
   * The topmost group whose outline (the box round all its members) holds `wp`.
   * A group is one thing to the person who made it, gaps and all, so pressing
   * anywhere inside it is pressing on it. Returns one of its members, or null.
   */
  groupAt(wp) {
    const objs = this.store.doc.objects, order = this.store.doc.order, boxes = new Map();
    for (const id of order) {
      const o = objs[id];
      if (!o || !o.groupId || ghost(o)) continue;
      const b = worldBounds(o), g = boxes.get(o.groupId);
      if (!g) boxes.set(o.groupId, { x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h, top: o });
      else { g.x0 = Math.min(g.x0, b.x); g.y0 = Math.min(g.y0, b.y); g.x1 = Math.max(g.x1, b.x + b.w); g.y1 = Math.max(g.y1, b.y + b.h); g.top = o; }
    }
    let best = null, at = -1;
    for (const g of boxes.values()) {
      if (wp.x < g.x0 || wp.x > g.x1 || wp.y < g.y0 || wp.y > g.y1) continue;
      const i = order.indexOf(g.top.id);
      if (i > at) { at = i; best = g.top; }
    }
    return best;
  }

  /**
   * Abandon whatever is being drawn right now, leaving nothing behind.
   *
   * A shape or a text box being dragged out has not been added to the board
   * yet - it lives in `action` and is painted as a preview - so dropping the
   * action is genuinely all it takes, with no undo entry because nothing was
   * ever committed. A stroke is different: the ink already exists as a wet
   * path, so that is thrown away too.
   *
   * Returns true when there was something to abandon.
   */
  cancelGesture() {
    if (!this.action) return false;
    /*
     * Only a gesture that is actually happening can be abandoned.
     *
     * An action left behind by a pointer that never reported lifting - a pen
     * lifted as the window lost focus, a cancel routed elsewhere - would
     * otherwise sit there and eat the next Escape, so pressing it did nothing
     * visible and the selection stayed put. onDown already clears such stragglers
     * when the next press arrives; this refuses to act on one in the meantime.
     */
    if (!this.pointers.size) return false;
    const kind = this.action.type;
    if (kind === 'move' || kind === 'resize' || kind === 'rotate') {
      // These have already moved things on screen; put them back.
      if (this.action.snap) this.store.restoreSnapshot(this.action.snap);
    }
    this.surface.wet = null;
    this.surface.wetPieces = null;
    this.action = null;
    this.actionId = null;
    this.cancelHold();
    this.app.syncUI();
    this.surface.invalidate();
    return ['shapeDraw', 'textDraw', 'draw', 'lasso', 'marquee', 'move', 'resize', 'rotate'].includes(kind);
  }

  /**
   * Press and hold on bare board: the menu a finger has no other way to reach.
   *
   * Right-clicking empty board has always opened a menu - Paste, Select all,
   * a sticky note here, templates, the background. A finger has no right
   * button, so on a touch screen that entire menu was behind a door with no
   * handle, and pasting in particular had no way in at all.
   *
   * A finger or a stylus, and only one of them at a time. The stylus waits
   * longer than the finger does - holding the nib still is also how a careful
   * line starts, so it gets the same unhurried threshold the hold-to-select
   * gesture already uses. A palm arriving beside a working pen is dropped
   * before it ever reaches here, but a palm that lands FIRST would not be, so
   * the count and the type are checked again when the timer fires rather than
   * only when it starts. A second pointer means a pinch, and a pinch must
   * never end in a menu.
   *
   * The cost is a held fingertip on bare canvas, which is how you draw a dot.
   * The mark is thrown away rather than committed, so the dot is lost but
   * nothing lands in the undo history to puzzle over - the same bargain the
   * hold-to-select gesture on an object already makes.
   */
  armHoldOnBoard(e, sp, wp) {
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
    if (!this.holdAllowed(e)) return;
    if (this.pointers.size !== 1) return;
    /*
     * No test of what the press started, deliberately. Select begins a
     * marquee, the eraser begins a rub, a pen begins a stroke, the hand begins
     * a pan - and none of those is a thing anybody is committed to after
     * holding perfectly still on empty canvas. Listing the permitted ones is
     * how this gesture came to work under some tools and not others. Movement
     * still cancels it, which is the check that actually matters.
     */
    this._holdFrom = sp;
    this._holdLast = sp;
    this._holdPath = 0;
    this._holdId = e.pointerId;
    this._hold = setTimeout(() => {
      this._hold = null;
      // Checked again here, not only above: a palm can land first and the pen
      // follow, and by now this may be one of two pointers rather than one.
      const only = [...this.pointers.values()];
      if (only.length !== 1 || only[0].type !== e.pointerType) return;
      this.discardTapMark();
      this.app.setSelection([]);
      this._boardMenuAt = Date.now();
      // the ring of shortcuts, centred on the pen; the pen stays down, so sliding onto a button and lifting chooses it
      this.app.showRadial({ clientX: e.clientX, clientY: e.clientY }, wp);
      this.action = { type: 'radial' };
      this.actionId = e.pointerId;
      this.surface.invalidate();
    }, e.pointerType === 'pen' ? PEN_HOLD_MS : HOLD_MS);
  }

  /** A hand lying flat, not a fingertip: far wider than any finger reports. */
  isPalm(e) {
    return e.pointerType === 'touch' && Math.max(e.width || 0, e.height || 0) >= PALM_SIZE;
  }

  /**
   * A second touch arriving while the first finger is plainly writing - down longer than a
   * pinch takes to start, or already travelled further. Only ink and the eraser are protected
   * this way: a finger panning, selecting or dragging that is joined by a second one is
   * somebody reaching for a zoom, as it always was.
   */
  lateTouch(e) {
    if (e.pointerType !== 'touch') return false;
    const a = this.action;
    if (!a || (a.type !== 'draw' && a.type !== 'erase')) return false;
    if (this.actionId == null || this.actionId !== this._firstId) return false;
    const first = this.pointers.get(this._firstId);
    if (!first || first.type !== 'touch') return false;
    return performance.now() - (this._firstAt || 0) > PINCH_WINDOW || (this._firstTravel || 0) > PINCH_TRAVEL;
  }

  /** Whatever this was, it is not a press-and-hold. */
  cancelHold() {
    if (this._hold) { clearTimeout(this._hold); this._hold = null; }
    this._holdFrom = null;
    this._holdLast = null;
    this._holdPath = 0;
  }

  /** May this press start a press-and-hold at all? A pen can be told never to (Settings → Pen hold). */
  holdAllowed(e) {
    if (e.pointerType === 'pen' && this.app.settings && this.app.settings.penHold === false) return false;
    return true;
  }

  startMoveOnSelection(wp, already = false) {
    const sel = this.surface.selection;
    if (!sel.size || this.surface.selectionIsLocked()) return false;
    const b = this.surface.selectionBounds();
    const hit = pick(this.store, wp, 8 / this.surface.cam.z);
    const inside = b && wp.x >= b.x && wp.x <= b.x + b.w && wp.y >= b.y && wp.y <= b.y + b.h;
    // `already`: the caller has checked the press is on the selection, with a finger's allowance
    if (!already && !inside && !(hit && sel.has(hit.id))) return false;
    const objs = withAttached(this.store, [...sel])
      .map((id) => this.store.get(id)).filter(Boolean).filter((o) => !o.locked);
    if (!objs.length) return false;
    this.action = {
      type: 'move', start: wp, objs,
      snap: this.store.snapshot(objs.map((o) => o.id)),
      origin: new Map(objs.map((o) => [o.id, { ...boundsOf(o) }]))
    };
    return true;
  }

  startSelect(e, sp, wp) {
    if (this.startHandleGesture(sp, wp, this._pressHandle)) return;

    const sel = this.surface.selection;
    const hit = pick(this.store, wp, 8 / this.surface.cam.z);
    if (hit && hit.locked) {
      // selectable so it can be unlocked, but it does not move
      this.app.setSelection([hit.id]);
      this.app.hintLocked();
      return;
    }
    if (hit) {
      const additive = e.shiftKey || e.ctrlKey || e.metaKey || this.app.multiSelect;
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        /*
         * Add this to the selection, or take it back out.
         *
         * A grouped object goes in and out as a whole group, and the result is
         * set without the usual widening - otherwise removing one member would
         * be undone on the spot by the group being re-added, and a group could
         * be put into a selection but never taken out of it again.
         */
        const ids = new Set(sel);
        const family = withGroups(this.store, [hit.id], this.app.openGroup);
        const alreadyIn = family.every((id) => ids.has(id));
        for (const id of family) alreadyIn ? ids.delete(id) : ids.add(id);
        this.app.setSelection([...ids], false, { whole: false });
        // Taking something out is not the start of a drag; leaving the move
        // armed here meant a shaky hand dragged everything still selected.
        if (alreadyIn) return;
      } else if (this.app.multiSelect) {
        if (this.app.chooseObject(hit.id) === 'removed') return;
      } else if (!sel.has(hit.id)) {
        this.app.setSelection([hit.id], false);
      }
      const objs = withAttached(this.store, [...this.surface.selection])
        .map((id) => this.store.get(id)).filter(Boolean).filter((o) => !o.locked);
      if (!objs.length) return;
      this.action = {
        type: 'move', start: wp, objs, additive,
        snap: this.store.snapshot(objs.map((o) => o.id)),
        origin: new Map(objs.map((o) => [o.id, { ...boundsOf(o) }])),
        tapId: hit.id
      };
      return;
    }

    // Dragging a box over empty board. The same keys that add one object at a
    // time add a boxful, because having to remember which key does which is
    // the sort of detail that makes people give up and start again.
    const extend = e.shiftKey || e.ctrlKey || e.metaKey;
    if (!extend) this.app.setSelection([], false);
    this.action = { type: 'marquee', start: wp, cur: wp, additive: extend };
  }

  /* ------------------------------------------------------------ *
   *  Paper
   *
   *  On a pad the sheet is a real boundary, not a hint: ink stops at the
   *  edge and objects cannot be dragged off it. Input is clamped here AND
   *  the renderer clips to the sheet - the two together mean a stroke that
   *  runs off the paper is neither stored outside it nor painted outside
   *  it, however the gesture arrives.
   * ------------------------------------------------------------ */
  get pages() { return this.store.doc.pages; }

  /** The sheet under a world point. Null on an infinite board or in a gutter. */
  sheetAt(wp) {
    const pages = this.pages;
    if (!pages.length) return null;
    const i = pageIndexAt(pages, wp.x, wp.y);
    return i < 0 ? null : pageRects(pages)[i];
  }

  /** False only when the board has sheets and this point misses all of them. */
  onPaper(wp) { return !this.pages.length || pageIndexAt(this.pages, wp.x, wp.y) >= 0; }

  /** Nudge one new object onto the sheet it was dropped nearest. */
  placeOnPaper(obj) { this.clampGroupToPaper([obj]); return obj; }

  /**
   * Slide a group back onto its sheet, keeping the objects' relative
   * positions - clamping each one separately would shear a multi-selection
   * apart the moment it touched an edge.
   */
  clampGroupToPaper(objs) {
    const pages = this.pages;
    if (!pages.length || !objs || !objs.length) return;
    const rects = pageRects(pages);
    let b = null;
    for (const o of objs) b = unionBox(b, boundsOf(o));
    if (!b) return;
    let i = pageIndexForBox(pages, b);
    if (i < 0) i = nearestPageIndex(pages, b.x + b.w / 2, b.y + b.h / 2);
    const { dx, dy } = offsetIntoRect(b, rects[i]);
    if (dx || dy) for (const o of objs) translateObject(o, dx, dy);
  }

  /**
   * Hand Windows the end of the ink so it can paint the rest of the way to the
   * pen (see inktrail.js). Only where the pen and the ink agree: a plain pen,
   * no ruler, not under the plastic, still on the sheet. Anywhere else the
   * stroke draws exactly as it always has, just without the head start.
   */
  sendInkTrail(e, a, wp, pressure) {
    const trail = this.app.inkTrail;
    if (!e || !trail || !trail.on) return false;
    const o = a.obj;
    if (o.tool !== 'pen' || (o.effect && o.effect !== 'none')) return false;
    if (a.ruled || a.blocked || this.ruler.visible) return false;
    if (a.sheet && !inRect(a.sheet, wp.x, wp.y)) return false;
    const weight = this.app.settings.pressure ? 0.55 + clamp(pressure, 0, 1) * 0.9 : 1;
    return trail.update(e, inkPaint(o.color), (o.width || 4) * weight * this.surface.cam.z);
  }

  startStroke(e, wp, tool) {
    const s = this.app.settings;
    const isHl = tool === 'highlighter';
    const obj = {
      id: uid('s'), type: 'stroke', tool: isHl ? 'highlighter' : 'pen',
      color: isHl ? s.highlighterColor : s.penColor,
      width: isHl ? s.highlighterWidth : s.penWidth,
      effect: isHl ? 'none' : s.penEffect,
      hue: Math.random() * 360,
      opacity: isHl ? 0.38 : 1,
      points: [], bbox: { x: wp.x, y: wp.y, w: 0, h: 0 }, rotation: 0,
      // when the pen went down, so a replay keeps the rhythm it was written with (see replay.js)
      at: Date.now()
    };
    // starting in the gutter is drawing on the desk: nothing happens
    const sheet = this.sheetAt(wp);
    if (this.pages.length && !sheet) return;
    // Whether this stroke is a RULED one is decided here, once, by where it
    // starts - and so is which of the ruler's two edges it belongs to. See
    // snapToRuler() for why that cannot be left to the points as they arrive.
    const startEdges = this.ruler.visible && this.ruler.snap ? this.rulerEdgesAt(wp) : [];
    // where ink can be seen - only meaningful for a stroke that began somewhere it can be
    let view = this.visibleArea();
    if (view && !this.onScreen(view, wp)) view = null;
    const act = { type: 'draw', obj, heardAt: performance.now(), snapAxis: null, sheet, view, lastIn: view ? { ...wp } : null,
      ruled: startEdges.length > 0, ruledEdge: startEdges.length ? startEdges[0] : 0,
      edgePending: startEdges.length ? { from: { x: wp.x, y: wp.y }, cands: startEdges, raw: [{ ...wp, p: this.pressure(e) }] } : null };
    obj.points.push(this.snapToRuler({ ...wp, p: this.pressure(e) }, act));
    if (obj.effect === 'pencil') {
      act.tiltSum = this.tilt(e); act.tiltN = 1;
      if (s.pencilSound !== false && PencilSound.start(this.pressure(e))) PencilSound.move(e.clientX || 0, e.clientY || 0);
    }
    this.surface.wet = obj;
    this.action = act;
  }

  /**
   * Did this stroke turn out to be a tap on selection controls?
   *
   * With an ink tool chosen, touching the board draws - which is right, and is
   * how a whiteboard has to behave on a tablet where the finger is the pen.
   * But it made the objects on the board untouchable. Tapping a note to write
   * in it left a dot on the note instead, and the only way to get at anything
   * was to go to the toolbar, choose Select, tap the thing, and go back. On a
   * phone, where the toolbar is already a scroll away, that is most of the
   * work of using the app.
   *
   * A tap is not a stroke. It has no length: it goes down and comes up in the
   * same place, which no deliberate mark does except a full stop - and a full
   * stop landing exactly on top of an existing object is rare enough, and
   * cheap enough to redo, to be worth trading.
   *
   * A pen or mouse can also tap outside a selection to put it away. Inside
   * the selected object, or with nothing selected, their dots remain ink.
   * Fingers additionally pick up an object or open its text for editing.
   *
   * Returns true when it dealt with the tap, and the caller should not turn it
   * into ink.
   */
  tappedAnObject(a, e) {
    const finger = e.pointerType === 'touch';
    const selected = a.selectionAtDown;
    const pts = a.obj && a.obj.points;
    if (!pts || !pts.length) return false;

    // No length: every point within a few pixels of where it started.
    const z = this.surface.cam.z;
    const slop = TAP_SLOP / z;
    const p0 = pts[0];
    for (const q of pts) if (Math.hypot(q.x - p0.x, q.y - p0.y) > slop) return false;

    /*
     * A tap on an answer cover lifts it, with whatever is in your hand.
     *
     * This is the moment the cover exists for: the class has had a go, and
     * the teacher - pen in hand, mid-lesson - touches it to show the answer.
     * Making them go and find the Select tool first would turn a reveal into
     * a fumble. The pen only loses its full stop, and only on a cover.
     */
    const cover = curtainAt(this.store, p0, 8 / z);
    if (cover) {
      this.discardTapMark();
      this.app.revealCurtain(cover.id);
      this.surface.invalidate();
      return true;
    }
    // A tap on a voice note plays it, pen in hand - like lifting a cover.
    const note = voiceAt(this.store, p0, 8 / z);
    if (note) {
      this.discardTapMark();
      this.surface.invalidate();
      this.app.voice?.play(note.id, p0);
      return true;
    }
    // While presenting, a tap on a link to another board follows it, pen in hand.
    if (this.app.presenting) {
      const link = this.linkAt(p0);
      if (link) {
        this.discardTapMark();
        this.surface.invalidate();
        this.app.openBoardRef(link.ref);
        return true;
      }
    }
    if (!finger && !selected?.size) return false;

    const hit = pick(this.store, p0, 8 / z);

    if (!finger) {
      if (hit && selected.has(hit.id)) return false;
      this.discardTapMark();
      this.app.setSelection([]);
      this.surface.invalidate();
      return true;
    }

    // Tapped bare board. With something selected, the floating toolbar is
    // sitting over the board and the tap means "put that away" - which is what
    // a tap on empty space means in every other app. Clearing the selection
    // hides the bar (see updateSelectionBar). With nothing selected there is
    // nothing to dismiss, so a dot is a dot.
    if (!hit) {
      if (!selected?.size && !this.surface.selection.size) return false;
      this.discardTapMark();
      this.app.setSelection([]);
      this.surface.invalidate();
      return true;
    }

    this.discardTapMark();

    if (hit.locked) { this.app.setSelection([hit.id]); this.app.hintLocked(); return true; }

    const how = this.app.chooseObject(hit.id);
    // While several are being gathered up, a tap means "this one as well" and
    // nothing more - opening the keyboard on top of that would be a surprise.
    if (how !== 'replaced') { this.surface.invalidate(); return true; }
    // Something with words in it opens for writing; everything else is simply
    // picked up, which is what a tap on a picture should do.
    if (['note', 'text', 'shape', 'table'].includes(hit.type)) {
      this.app.armToolRestore();
      this.app.setTool('select');
      this.app.beginTextEdit(hit);
    }
    this.surface.invalidate();
    return true;
  }

  /**
   * Throw a tap's mark away before it becomes an object, so it never reaches
   * the board and there is nothing in the undo history to explain either.
   */
  discardTapMark() {
    this.surface.wet = null;
    this.surface.wetPieces = null;
    this.action = null;
    this.actionId = null;
  }

  /**
   * The pen came out the other side of the ruler: bank what was drawn before
   * the plastic and carry on with a fresh mark.
   *
   * Kept as separate objects rather than one stroke with a hole in it, because
   * that is what it is - two marks on the paper with a gap between them - and
   * because every part of the app that reads a stroke (hit testing, erasing,
   * straightening, the renderer) would otherwise need to learn about holes.
   * They are committed together, so one undo still takes the whole line back.
   */
  /**
   * The part of the window where ink can be seen, fixed when a stroke starts: the canvas, less the
   * bars that float over it. Holes are in canvas pixels.
   */
  visibleArea() {
    const sf = this.surface;
    if (typeof document === 'undefined' || !sf.canvas || !sf.canvas.getBoundingClientRect) return null;
    const c = sf.canvas.getBoundingClientRect();
    const holes = [];
    for (const id of ['toolbar', 'zoombar', 'pagebar', 'ctxbar', 'pagestrip', 'pagetab']) {
      const el = document.getElementById(id);
      if (!el || !el.getBoundingClientRect) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === 'hidden' || getComputedStyle(el).display === 'none') continue;
      holes.push({ x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height });
    }
    return { w: sf.width, h: sf.height, holes };
  }

  /** The last point still on screen along the way from `inside` to `outside` (world points). */
  edgeBetween(view, inside, outside) {
    let lo = 0, hi = 1;
    const at = (k) => ({ x: inside.x + (outside.x - inside.x) * k, y: inside.y + (outside.y - inside.y) * k });
    if (!this.onScreen(view, inside)) return null;
    for (let i = 0; i < 14; i++) { const m = (lo + hi) / 2; if (this.onScreen(view, at(m))) lo = m; else hi = m; }
    return at(lo);
  }

  /** Is this world point somewhere the ink can be seen? (see visibleArea()) */
  onScreen(view, wp) {
    const p = this.surface.cam.toScreen(wp.x, wp.y);
    if (p.x < 0 || p.y < 0 || p.x > view.w || p.y > view.h) return false;
    for (const r of view.holes) if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return false;
    return true;
  }

  breakStroke(a) {
    if (a.obj.points.length >= 2) {
      const piece = { ...a.obj, id: uid('s'), points: a.obj.points,
        bbox: bboxOfPoints(a.obj.points) };
      (a.pieces || (a.pieces = [])).push(piece);
      this.surface.wetPieces = a.pieces;
    }
    a.obj.points = [];
  }

  /* ---- hold to straighten (see STILL_MS) ---- */

  /** Could this stroke be straightened by holding still? Plain pen ink, all in one piece, off the ruler. */
  canSnap(a) {
    const o = a.obj;
    return this.app.settings.holdToShape !== false && !this.app.viewMode && o.tool === 'pen'
      && !STAYS_INK.has(o.effect)
      && !a.straight && !a.ruled && !a.edgePending && !a.blocked && !a.offView
      && !(a.pieces && a.pieces.length) && !this.secondaryPan;
  }

  /**
   * Called for every move of a stroke, so it does next to nothing: it notes when
   * the pen last left its spot. One timer looks at that note now and then, and
   * the shape is only worked out once the pen has truly stopped.
   */
  watchStill(sp) {
    const a = this.action;
    if (a.snapped) {
      if (a.straight || (a.pieces && a.pieces.length) || Math.hypot(sp.x - a.stillSp.x, sp.y - a.stillSp.y) > STILL_LEAVE) {
        a.snapped = null;                    // on the move again: it was ink after all
        this.surface.wetShape = null;
      } else return;
    } else if (a.stillSp && Math.hypot(sp.x - a.stillSp.x, sp.y - a.stillSp.y) <= STILL_SLOP) return;
    a.stillSp = sp;
    a.stillAt = performance.now();
    a.stillTried = false;
    if (!a.stillTimer) this.armStill(a, STILL_MS);
  }

  armStill(a, wait) {
    a.stillTimer = setTimeout(() => {
      a.stillTimer = null;
      if (this.action !== a || a.snapped || a.stillTried) return;
      const left = STILL_MS - (performance.now() - a.stillAt);
      if (left > 8) { this.armStill(a, left); return; }
      a.stillTried = true;                   // not a shape: asked once, until the pen moves again
      this.snapToShape(a);
    }, wait);
  }

  /** The pen is resting at the end of a stroke: show the clean shape, if it drew one. */
  snapToShape(a) {
    if (!this.canSnap(a)) return false;
    const o = a.obj, z = this.surface.cam.z;
    const b = bboxOfPoints(o.points);
    if (Math.hypot(b.w, b.h) * z < SNAP_MIN) return false;
    const r = this.shapeIn(o);
    if (!r) return false;
    if ((r.kind === 'line' || r.kind === 'arrow') && Math.hypot(r.w, r.h) * z < SNAP_MIN_LINE) return false;
    a.snapped = r;
    this.surface.wetTail = null;
    this.surface.wetShape = { of: o, shape: this.shapeFromInk(o, r) };
    this.surface.invalidate();
    return true;
  }

  /** The shape this ink was meant to be, or null: classified AND actually shaped like it. */
  shapeIn(obj) {
    const r = recognize(obj.points);
    if (!r || !(r.confidence > 0.6)) return null;
    return (r.fit ?? fitError(obj.points, r.kind, r)) < MAX_FIT_ERROR ? r : null;
  }

  shapeFromInk(obj, r) {
    const shape = {
      id: uid('sh'), type: 'shape', kind: r.kind === 'circle' ? 'ellipse' : r.kind,
      x: r.x, y: r.y, w: r.w, h: r.h, rotation: r.rotation || 0,
      stroke: obj.color, fill: 'none', lineWidth: Math.max(2, obj.width * 0.9),
      attachedTo: obj.attachedTo
    };
    if (r.kind === 'parallelogram') shape.skew = r.skew;
    return shape;
  }

  /** The stroke as a straight line from its first point to `to` (see the Shift note in the 'draw' move). */
  drawStraight(a, to, pressure) {
    const p0 = a.obj.points[0];
    let dx = to.x - p0.x, dy = to.y - p0.y;
    const len = Math.hypot(dx, dy);
    if (len > 0) {
      // within 4 degrees of level, upright or a diagonal: exactly on it
      const ang = Math.atan2(dy, dx), step = Math.PI / 4;
      const near = Math.round(ang / step) * step;
      if (Math.abs(ang - near) < (4 * Math.PI) / 180) { dx = Math.cos(near) * len; dy = Math.sin(near) * len; }
    }
    let end = { x: p0.x + dx, y: p0.y + dy };
    // on a page, a straight line stops at the edge of its sheet
    if (a.sheet && !inRect(a.sheet, end.x, end.y)) {
      const r = a.sheet;
      let t = 1;
      if (dx) t = Math.min(t, ((dx > 0 ? r.x + r.w : r.x) - p0.x) / dx);
      if (dy) t = Math.min(t, ((dy > 0 ? r.y + r.h : r.y) - p0.y) / dy);
      t = Math.max(0, t);
      end = { x: p0.x + dx * t, y: p0.y + dy * t };
    }
    // evenly spaced points, all at the pressure the line was started with, so it is one even line
    const p = p0.p ?? (pressure ?? 0.5);
    const z = this.surface.cam.z || 1;
    const n = Math.max(2, Math.min(400, Math.ceil((Math.hypot(end.x - p0.x, end.y - p0.y) * z) / 6) + 1));
    const pts = [];
    for (let i = 0; i < n; i++) { const t = i / (n - 1); pts.push({ x: p0.x + (end.x - p0.x) * t, y: p0.y + (end.y - p0.y) * t, p }); }
    a.obj.points = pts;
    a.obj.bbox = bboxOfPoints(pts);
    this.surface.invalidate();
  }

  finishStroke(a) {
    const obj = a.obj;
    PencilSound.stop();
    // a pencil held on its side all the way through shades: kept on the stroke, so it draws that way everywhere
    if (obj.effect === 'pencil' && a.tiltN) {
      const tilt = +(a.tiltSum / a.tiltN).toFixed(2);
      if (tilt > 0.05) obj.tilt = tilt;
    }
    this.surface.wet = null;
    this.surface.wetPieces = null;
    /*
     * View mode: the highlighter points rather than writes. Its mark is held
     * over the board for a moment and then fades - never in the document,
     * never in undo, never saved - like a marker on a sheet of glass laid over
     * the page.
     */
    if (this.app.viewMode) {
      for (const piece of [...(a.pieces || []), obj]) if (piece.points.length) this.surface.addGhost(piece);
      this.surface.invalidate();
      return;
    }
    /*
     * A line the ruler cut in two (or three). Each piece is real ink and they
     * go in together, as one entry in the history - and none of them is offered
     * to the shape recogniser, because half a circle is not a circle.
     */
    if (a.pieces && a.pieces.length) {
      const tidy = (o) => {
        o.points = o.points.map((q) => ({
          x: +q.x.toFixed(2), y: +q.y.toFixed(2), p: +(q.p ?? 0.5).toFixed(2)
        }));
        o.bbox = bboxOfPoints(o.points);
        o.attachedTo = this.lockedHostFor(o) || undefined;
        return o;
      };
      const all = a.pieces.map(tidy);
      if (obj.points.length >= 2) all.push(tidy(obj));
      this.store.addMany(all, 'draw');
      for (const o of all) this.surface.extendFreeze?.(o);
      return;
    }
    if (obj.points.length < 2) {
      const p = obj.points[0];
      obj.points = [p, { x: p.x + 0.6, y: p.y + 0.6, p: p.p }];
    }
    // The ink is kept exactly as drawn.
    //
    // This used to run Douglas-Peucker over the points first, which threw away
    // three quarters of them. The renderer curves through the MIDPOINTS of the
    // points it is given, so a thinned set comes out visibly rounder than a
    // dense one: the stroke you were watching was redrawn, smoother, the
    // instant you lifted the pen. Handwriting has to stay where you put it.
    //
    // Nothing is lost by keeping them: points are only captured when the pen
    // has moved at least ~1.2px on screen, so the density is already bounded.
    obj.points = obj.points.map((p) => ({
      x: +p.x.toFixed(2), y: +p.y.toFixed(2), p: +(p.p ?? 0.5).toFixed(2)
    }));
    obj.bbox = bboxOfPoints(obj.points);

    obj.attachedTo = this.lockedHostFor(obj) || undefined;

    // The ink is always committed first, even when it is about to be replaced.
    // Straightening is then a SECOND transaction, so one undo gives you your
    // handwriting back instead of destroying it - which is what happened when
    // the shape was the only thing ever added to the document.
    this.store.add(obj, 'draw');

    /*
     * Add the finished stroke to the frozen copy of the board rather than
     * letting the commit above make that copy stale. Writing a word is a dozen
     * strokes with a lift between each - more so if you print rather than join
     * your letters - and without this every one of them repainted the whole
     * board before it could draw a thing.
     */
    this.surface.extendFreeze?.(obj);

    // a pencil sketch stays a sketch: guide lines are meant to be rough. Neon and glitter
    // stay ink too: a shape has no glow and no flakes, and straightening one would put the light out.
    // Held still until it snapped, the shape on screen is the one that is kept, whatever that setting says.
    const held = a.snapped || null;
    if (held || (this.app.settings.inkToShape && obj.tool === 'pen' && !STAYS_INK.has(obj.effect) && !a.straight)) {
      const r = held || this.shapeIn(obj);
      if (r) {
        const shape = this.shapeFromInk(obj, r);
        this.store.commit('ink to shape', [
          { t: 'del', id: obj.id, obj: structuredClone(obj), index: this.store.indexOf(obj.id) },
          { t: 'add', obj: shape }
        ]);
        // the ink we just added to the frozen copy is no longer on the board
        this.surface._ink = null;
        /*
         * The shape is not selected. It used to be, which put handles round
         * it as if it still wanted sizing - in Whiteboard the shape simply
         * appears and the pen carries on, and that is what people expect.
         * The note about undo shows the first few times only; after that it
         * is the same message on every circle.
         */
        const s = this.app.settings;
        if ((s.inkToShapeTold || 0) < 3) {
          s.inkToShapeTold = (s.inkToShapeTold || 0) + 1;
          this.app.saveSettings();
          this.app.toast(t('Straightened into a {kind} — undo (Ctrl+Z) keeps your ink', {
            // English has always said the plain kind ("a circle"); every other
            // language gets the shape's proper name from the picker instead
            kind: currentLanguage() === 'en' ? (r.kind === 'rightTriangle' ? 'right triangle' : r.kind) : (SHAPE_LABELS[r.kind] || r.kind)
          }), 'shape', 3600);
        }
      }
    }
  }

  /**
   * The locked object a newly drawn item sits on, if any.
   * Topmost wins, and the item has to sit mostly inside it.
   */
  lockedHostFor(obj) {
    const cover = this.coverFor(obj);
    if (cover) return cover;
    const b = worldBounds(obj);
    const area = Math.max(1, b.w * b.h);
    const order = this.store.doc.order;
    for (let i = order.length - 1; i >= 0; i--) {
      const host = this.store.doc.objects[order[i]];
      // a cover claims ink by its own, stricter rule - coverFor() above
      if (!host || !host.locked || host.id === obj.id || host.type === 'curtain') continue;
      const hb = worldBounds(host);
      const ox = Math.max(0, Math.min(b.x + b.w, hb.x + hb.w) - Math.max(b.x, hb.x));
      const oy = Math.max(0, Math.min(b.y + b.h, hb.y + hb.h) - Math.max(b.y, hb.y));
      // a thin stroke has almost no area, so fall back to its centre
      const centreIn = b.x + b.w / 2 >= hb.x && b.x + b.w / 2 <= hb.x + hb.w &&
                       b.y + b.h / 2 >= hb.y && b.y + b.h / 2 <= hb.y + hb.h;
      if ((ox * oy) / area > 0.6 || (centreIn && ox > 0 && oy > 0)) return host.id;
    }
    return null;
  }

  /**
   * The answer cover this was written ON, or null.
   *
   * Writing on a cover - "Q1", a hint, a circle round it - belongs to the
   * cover: it moves with it and goes when the cover is lifted, because what
   * is underneath is the answer and the scribble was only ever on the card.
   *
   * The test is strict on purpose, because getting it wrong the other way is
   * worse. Ink that is swept away with a cover is ink the class never sees.
   * So a stroke that STARTED off the cover and ran onto it is not the cover's,
   * and neither is one that starts on it and wanders mostly off it: only a
   * stroke that begins on the card and stays on it (all but a sliver) goes.
   * Anything else - a note, a text box, a shape - has to sit wholly inside.
   */
  coverFor(obj) {
    const order = this.store.doc.order;
    for (let i = order.length - 1; i >= 0; i--) {
      const c = this.store.doc.objects[order[i]];
      if (!c || c.type !== 'curtain' || c.revealed || c.id === obj.id) continue;
      const box = { x: Math.min(c.x, c.x + c.w), y: Math.min(c.y, c.y + c.h), w: Math.abs(c.w), h: Math.abs(c.h) };
      const inside = (p) => {
        const q = toLocal(c, p);
        return q.x >= box.x && q.x <= box.x + box.w && q.y >= box.y && q.y <= box.y + box.h;
      };
      if (obj.type === 'stroke') {
        const pts = obj.points || [];
        if (!pts.length || !inside(pts[0])) continue;
        const on = pts.reduce((n, p) => n + (inside(p) ? 1 : 0), 0);
        if (on / pts.length >= Interaction.ON_COVER) return c.id;
        continue;
      }
      const b = worldBounds(obj);
      const corners = [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x, y: b.y + b.h }, { x: b.x + b.w, y: b.y + b.h }];
      if (corners.every(inside)) return c.id;
    }
    return null;
  }

  /**
   * After a drag: ink pulled off its cover stops belonging to it.
   *
   * Otherwise a scribble moved away from the card would still vanish when the
   * card is lifted, from somewhere else entirely on the board. Only ever
   * loosens - ink dragged ONTO a cover is not claimed by it, since what was
   * already on the board should not start disappearing because it was moved.
   * Done on the live objects before the move is committed, so the change is
   * part of the same undo step.
   */
  releaseFromCovers(snap) {
    for (const id of snap.keys()) {
      const o = this.store.get(id);
      if (!o || !o.attachedTo || snap.has(o.attachedTo)) continue;
      const host = this.store.get(o.attachedTo);
      if (!host || host.type !== 'curtain') continue;
      if (this.coverFor(o) !== host.id) o.attachedTo = undefined;
    }
  }

  /* ---------------- erasing ----------------
   * 'partial'  splits ink where the eraser crosses it (other objects go whole)
   * 'object'   removes anything the eraser touches, whole
   * 'all'      clears the board
   *
   * While the gesture runs, fragments are written straight into the document
   * so the result is visible immediately. finishErase() rewinds that scratch
   * state and replays it as one undoable transaction.                        */
  startErase(wp) {
    const mode = this.app.settings.eraserMode;
    if (mode === 'all') { this.store.clear(); return; }
    this.action = {
      type: 'erase', mode: mode === 'object' || mode === 'stroke' ? 'object' : 'partial',
      last: wp, cursor: wp,
      travel: 0,              // how far this scrub has gone - the eraser grows with it
      radiusPx: this.app.settings.eraserSize / 2,
      originals: new Map(),   // id -> { obj (pristine clone), index }
      fragments: new Map()    // id -> fragment object currently in the doc
    };
    this.eraseSweep(this.action, wp, wp);
  }

  eraseSweep(a, from, to) {
    const store = this.store;
    // Scrubbing over a lot of ink widens the eraser, so clearing an area does
    // not mean forty little passes. It resets when the stroke is lifted.
    a.travel = (a.travel || 0) + Math.hypot(to.x - from.x, to.y - from.y);
    const grow = 1 + Math.min(Interaction.ERASER_MAX_GROWTH, a.travel / Interaction.ERASER_GROWTH_SPAN);
    const r = (this.app.settings.eraserSize / 2 / this.surface.cam.z) * grow;
    a.radiusPx = r * this.surface.cam.z;
    const hits = strokesAlong(store, from, to, r);
    let changed = false;

    for (const o of hits) {
      // The eraser touches ink and NOTHING else, in either mode.
      //
      // You must be able to annotate a picture or an imported page and rub the
      // annotation off without destroying what is underneath - and a teacher
      // scrubbing out a wrong answer over a slide must not lose the slide. The
      // guard used to apply only in part-erase mode, so whole-stroke mode
      // deleted images, notes, shapes and imported pages on contact.
      //
      // Removing a picture is what Select and Delete are for: deliberate,
      // visible, and aimed at one thing.
      //
      // Drawn shapes are the one exception, when "Erase shapes too" is on. A circle that "Straighten shapes"
      // made out of your ink, a line, an arrow, a box from the shape tray - these
      // are drawing, and people reach for the eraser to get rid of them. Only
      // their OUTLINE counts, and only a bare shape (no words in it, nothing
      // locked): rubbing out ink written inside a box must leave the box, and a
      // labelled flowchart box is a note, not a scribble. A shape goes whole, in
      // either mode - it has no ink to split.
      if (o.type === 'shape') {
        // only when switched on in the eraser's menu (off out of the box: a stray rub must not cost a diagram)
        if (this.app.settings.eraseShapes !== true || o.text || !outlineAlong(o, from, to, r)) continue;
        const index = store.rawRemove(o.id);
        if (a.fragments.has(o.id)) a.fragments.delete(o.id);
        else if (!a.originals.has(o.id)) a.originals.set(o.id, { obj: structuredClone(o), index });
        changed = true;
        continue;
      }
      if (o.type !== 'stroke') continue;
      const partial = a.mode === 'partial';
      const isFragment = a.fragments.has(o.id);

      if (partial) {
        const parts = splitStroke(o, from, to, r);
        if (parts === null) continue;                       // eraser missed the ink itself
        const index = store.rawRemove(o.id);
        if (isFragment) a.fragments.delete(o.id);
        else if (!a.originals.has(o.id)) a.originals.set(o.id, { obj: structuredClone(o), index });
        let k = 0;
        for (const part of parts) { store.rawInsert(part, index + k++); a.fragments.set(part.id, part); }
        changed = true;
      } else {
        const index = store.rawRemove(o.id);
        if (isFragment) a.fragments.delete(o.id);
        else if (!a.originals.has(o.id)) a.originals.set(o.id, { obj: structuredClone(o), index });
        changed = true;
      }
    }
    /*
     * Repaint the band the eraser just crossed, not the whole board.
     *
     * Three things have to be inside it, or something stale is left on screen:
     * the segment itself with the eraser's radius around it; the ring where it
     * was drawn LAST frame, which must be painted over; and the ring where it
     * is now. The ring is screen chrome drawn after the scene, so if its old
     * position falls outside the band it stays there as a ghost.
     *
     * A generous margin on top, because ink is drawn with a width of its own
     * and round caps that reach past the centreline.
     */
    // (the ring is its own layer now - see placeRing - so it leaves nothing on the canvas to clear)
    const band = {
      x: Math.min(from.x, to.x) - r - 4,
      y: Math.min(from.y, to.y) - r - 4,
      w: Math.abs(to.x - from.x) + (r + 4) * 2,
      h: Math.abs(to.y - from.y) + (r + 4) * 2
    };
    /*
     * One case takes the whole board anyway: something is selected.
     *
     * Selection chrome is drawn over the scene every frame and is partly
     * see-through. Painting it on top of itself without the pixels underneath
     * being cleared first would darken it a little more each frame. It is a
     * rare thing to be erasing with a selection live, and correct beats fast.
     */
    if (this.surface.invalidateBand && !this.surface.selection.size) {
      this.surface.invalidateBand(band);
    } else this.surface.invalidate();
  }

  finishErase(a) {
    const store = this.store;
    if (!a.originals.size) return;

    const desiredOrder = store.doc.order.slice();

    // rewind the scratch edits so commit() can apply the real transaction
    for (const id of a.fragments.keys()) store.rawRemove(id);
    for (const [id, rec] of a.originals) if (!store.has(id)) store.rawInsert(rec.obj, rec.index);

    // deletions, highest index first, so undo re-inserts them in ascending order
    const dels = [...a.originals.entries()]
      .map(([id, rec]) => ({ t: 'del', id, obj: rec.obj, index: store.indexOf(id) }))
      .sort((x, y) => y.index - x.index);
    const delSet = new Set(dels.map((d) => d.id));

    const adds = [...a.fragments.values()].map((obj) => ({ t: 'add', obj }));
    const orderAfterAdds = store.doc.order.filter((id) => !delSet.has(id)).concat(adds.map((op) => op.obj.id));

    const ops = [...dels, ...adds];
    if (orderAfterAdds.join() !== desiredOrder.join())
      ops.push({ t: 'order', before: orderAfterAdds, after: desiredOrder });

    store.commit(a.mode === 'partial' ? 'erase ink' : 'erase', ops);
    for (const id of a.fragments.keys()) this.surface.selection.delete(id);
    for (const id of a.originals.keys()) this.surface.selection.delete(id);
  }

  finishShape(a) {
    const s = this.app.settings;
    const kind = s.shapeKind;
    const isLinear = kind === 'line' || kind === 'arrow' || kind === 'doubleArrow';
    /*
     * An arrow drawn from or onto something holds on to it. One that touches
     * nothing at either end is the plain arrow shape it always was.
     */
    if (isLinear && !a.loose) {
      // what each end was found to hold while drawing; null (met a line's end) is an answer, not a gap
      const ts = a.targetStart !== undefined ? a.targetStart : this.arrowTarget(a.start);
      const te = a.targetEnd !== undefined ? a.targetEnd : this.arrowTarget(a.cur, ts);
      if ((ts || te) && Math.hypot(a.cur.x - a.start.x, a.cur.y - a.start.y) * this.surface.cam.z >= 6) {
        const heads = kind === 'line' ? 'none' : kind === 'doubleArrow' ? 'both' : 'end';
        const o = this.app.addConnector(
          ts ? { ...ts, x: a.start.x, y: a.start.y } : { x: a.start.x, y: a.start.y },
          te ? { ...te, x: a.cur.x, y: a.cur.y } : { x: a.cur.x, y: a.cur.y },
          { heads });
        this.app.setSelection([o.id]);
        return;
      }
    }
    let geo;
    if (isLinear) {
      let end = a.cur;
      if (a.shift) {
        const dx = end.x - a.start.x, dy = end.y - a.start.y;
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(dx, dy);
        end = { x: a.start.x + Math.cos(ang) * len, y: a.start.y + Math.sin(ang) * len };
      }
      geo = { x: a.start.x, y: a.start.y, w: end.x - a.start.x, h: end.y - a.start.y };
      if (Math.hypot(geo.w, geo.h) < 6) return;
    } else {
      geo = normalizeRect(a.start, a.cur, a.shift);
      // A tap makes a default-sized shape, which is a convenience - unless the
      // tap was only there to put a menu away, in which case it is litter.
      if (geo.w < 6 || geo.h < 6) {
        if (a.dismissedMenu) return;
        geo = { x: a.start.x - 60, y: a.start.y - 45, w: 120, h: 90 };
      }
    }
    const obj = {
      id: uid('sh'), type: 'shape', kind, ...geo, rotation: 0,
      stroke: s.shapeStroke, fill: s.shapeFill, lineWidth: s.shapeLineWidth, dash: s.shapeDash, text: ''
    };
    this.store.add(this.placeOnPaper(obj), 'shape');
    /*
     * Stay on the shape tool.
     *
     * A note or a text box is one-and-done: you drop it, you type in it, and
     * what you want next is to move or resize the thing you just made - so
     * those still follow the "return to select" setting. Shapes arrive in
     * batches. Three boxes and two arrows is one diagram, and going back to
     * the menu between each of them is four trips nobody asked for. The new
     * shape is selected either way, so its handles are right there.
     */
    this.app.setSelection([obj.id]);
  }

  dropNote(wp) {
    const s = this.app.settings;
    const size = this.app.worldSize(s.noteSize || 200);
    const obj = {
      id: uid('n'), type: 'note', x: wp.x - size / 2, y: wp.y - size / 2, w: size, h: size,
      color: s.noteColor, text: '', rotation: 0, align: 'center', font: s.noteFont || 'ui'
    };
    this.placeOnPaper(obj);
    obj.attachedTo = this.lockedHostFor(obj) || undefined;
    this.store.add(obj, 'note');
    // switch tools BEFORE opening the editor: setTool commits any open edit,
    // and committing an empty brand-new box deletes it again
    this.app.armToolRestore();
    if (this.app.settings.returnToSelect) this.app.setTool('select');
    this.app.setSelection([obj.id]);
    this.app.beginTextEdit(obj);
  }

  finishTextBox(a) {
    const w = Math.abs(a.cur.x - a.start.x), h = Math.abs(a.cur.y - a.start.y);
    if (a.dismissedMenu && w < 6 && h < 6) return;   // that tap only shut a menu
    const s = this.app.settings;
    const fontSize = this.app.worldSize(s.textSize);
    const box = w > 20 && h > 12
      ? normalizeRect(a.start, a.cur)
      : { x: a.start.x, y: a.start.y - fontSize * 0.7, w: this.app.textWrapWidthAt?.(a.start.x) ?? this.app.worldSize(360), h: fontSize * 1.6 };
    const obj = {
      id: uid('t'), type: 'text', ...box, text: '', rotation: 0,
      color: s.textColor, fontSize, align: 'left', valign: 'top',
      font: s.textFont || 'ui', background: 'none',
      // A box dragged out to a width wraps at that width; a tapped one at the
      // usual line length. Either way it hugs its words until it gets there.
      wrapW: box.w
    };
    this.placeOnPaper(obj);
    obj.attachedTo = this.lockedHostFor(obj) || undefined;
    this.store.add(obj, 'text');
    this.app.armToolRestore();
    if (this.app.settings.returnToSelect) this.app.setTool('select');
    this.app.setSelection([obj.id]);
    this.app.beginTextEdit(obj);
  }

  /* ------------------------------------------------------------ *
   *  hover, wheel, pinch
   * ------------------------------------------------------------ */
  /**
   * @param {string} deviceType pointerType of the event that triggered this.
   *   It matters: "the mouse points instead of inking" is a rule about the
   *   MOUSE, so a hovering stylus must not be dragged through it - otherwise
   *   every stroke the nib passes over lights up while you are writing.
   */
  /**
   * Set the canvas cursor, but only when it actually changes.
   *
   * updateHover runs on every pointermove, so the property was being written a
   * hundred times a second while the pointer moved. The value is usually
   * identical - inkCursor() caches its data: URL - so the browser was almost
   * certainly discarding them, and this is hygiene rather than a fix for
   * anything visible. It does make the writes countable, which is how the test
   * beside it can tell a real cursor change from noise.
   */
  setCursor(value) {
    if (this._cursor === value) return false;
    this._cursor = value;
    this.canvas.style.cursor = value;
    return true;
  }

  /** Re-tint the cursor after a colour change, without waiting for the pointer to move. */
  refreshInkCursor() {
    const t = this.tool;
    if ((t !== 'pen' && t !== 'highlighter') || !this.canvas) return;
    // Mid-stroke the layer is carrying the nib, so re-tint that; the rest of
    // the time it is the system cursor, exactly as it always was.
    if (this.inkPointer) { this.showInkPointer(this.inkPointer, t); return; }
    if (!String(this._cursor || '').startsWith('url(')) return;   // mouse is pointing, not inking
    this.setCursor(this.inkCursor(t));
  }

  /**
   * Which pointer the ink tools show: 'nib', 'arrow' or 'crosshair'.
   *
   * 'nib' is the drawn one and the default. It falls back to the CSS cursor
   * where Path2D is missing, so the nib is never simply absent.
   */
  inkPointerKind() {
    const want = this.app.settings.inkPointer || 'nib';
    // No layer to move (an older page, a stripped-down host) means the CSS
    // cursor rather than no pointer at all.
    if (want === 'nib' && !this.nibEl()) return 'css-nib';
    return want;
  }

  /** The ink-pointer layer, looked up once and kept. */
  nibEl() {
    if (this._nibEl === undefined) this._nibEl = document.getElementById('inkNib') || null;
    return this._nibEl;
  }

  /** Take the nib off screen without disturbing the board. */
  hideInkPointer() {
    this.inkPointer = null;
    this.cancelNibHide();
    const el = this.nibEl();
    if (el && !el.hidden) el.hidden = true;
  }

  /**
   * Hide the nib layer one frame from now, rather than this instant.
   *
   * See the handover note in showInkPointer(): this exists so the system
   * cursor has a frame to arrive before our own copy goes away. Where there is
   * no requestAnimationFrame to wait for, hide at once - late is better than
   * never, and a stray nib is worse than a blink.
   */
  hideInkPointerNextFrame(sp = null, t = this.tool) {
    this.inkPointer = null;
    const el = this.nibEl();
    if (!el || el.hidden) return;
    // Drag it along on the way out. Every hover move between the pen lifting
    // and this hide actually landing comes through here, so on a slow frame the
    // copy tracks the pointer rather than marking where the stroke stopped.
    if (sp) this.placeNib(el, sp, t);
    if (typeof requestAnimationFrame !== 'function') { el.hidden = true; return; }
    if (this._nibHideRaf) return;                 // one pending hide is enough
    this._nibHideRaf = requestAnimationFrame(() => {
      this._nibHideRaf = 0;
      // A new stroke may have begun inside that frame. It owns the layer now,
      // and inkPointer is how we can tell.
      if (!this.inkPointer && !el.hidden) el.hidden = true;
    });
  }

  /** Drop a pending deferred hide - the layer is wanted again. */
  cancelNibHide() {
    if (!this._nibHideRaf) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._nibHideRaf);
    this._nibHideRaf = 0;
  }

  /** The CSS cursor an ink tool should carry, given that choice. */
  inkPointerCursor(t) {
    const kind = this.inkPointerKind();
    if (kind === 'arrow') return 'default';
    if (kind === 'crosshair') return 'crosshair';
    if (kind === 'css-nib') return this.inkCursor(t);
    return 'none';                       // 'nib' - we draw it ourselves
  }

  /**
   * Remember where the drawn nib goes, and make sure it gets drawn.
   *
   * Called from hover AND from an ink stroke in flight, which is the whole
   * point: the CSS cursor is taken away by Windows the instant the pen lands,
   * so the pointer used to disappear for exactly as long as you were writing.
   */
  showInkPointer(sp, t, deviceType = 'pen') {
    /*
     * Which nib: the system cursor, or our own layer?
     *
     * Windows only takes the pointer away while the pen is actually DOWN. While
     * it hovers, the ordinary CSS cursor is there and is moved by the compositor
     * at the rate the digitiser reports - far better than anything we can do,
     * because our own nib can only move when we get a frame, and a pen reports
     * two or three times as often as the screen refreshes. A nib that moves at
     * frame rate while the hand moves at pen rate reads as lag, and it does so
     * most while hovering, where there is no ink alongside it moving at the same
     * frame rate to make it look right.
     *
     * So: the system cursor while hovering, our own layer only for the stroke
     * itself, where the system has taken its cursor away and there is nothing to
     * compare against. Same glyph, same hotspot, so the handover is invisible.
     *
     * A mouse never loses its cursor at all, so it keeps the system one always.
     */
    const drawing = !!(this.action && this.action.type === 'draw');
    const chosen = this.inkPointerKind();

    /*
     * A finger is its own pointer, and it does not want a nib.
     *
     * Everything above is about a stylus, where the tip is a millimetre wide
     * and the hand is somewhere else. A fingertip already covers the spot it is
     * marking: a nib drawn under it is hidden by the finger at best, and at
     * worst it is a second object sliding around the board that nobody asked
     * for. There is no hover on a touch screen either, so between strokes it
     * has nothing to point at and simply sits there.
     *
     * So no nib for a finger, on any machine. A pen or a mouse on the same
     * machine is untouched - a Surface still gets its nib under the stylus.
     * Someone who wants one under their finger as well turns on the setting.
     */
    if (deviceType === 'touch' && !this.app.settings.nibOnTouch) {
      this.setCursor(chosen === 'nib' ? this.inkCursor(t) : this.inkPointerCursor(t));
      this.hideInkPointer();
      return;
    }
    // Only the NIB falls back to the system cursor outside a stroke. Someone who
    // asked for an arrow or a crosshair gets it whatever the pen is doing.
    const kind = (chosen === 'nib' && (deviceType === 'mouse' || !drawing)) ? 'css-nib' : chosen;
    if (kind !== 'nib') {
      /*
       * The order of these two lines is the whole fix, and it used to be the
       * wrong way round.
       *
       * Hiding our layer and asking for the system cursor are not the same kind
       * of act. The cursor appears when Windows gets round to it; the layer
       * disappears at the next composited frame. Hiding first therefore opened a
       * window with NO nib on screen at all - one frame on an idle machine,
       * several when something like a screen recorder is eating the frame
       * budget. That was the blink at the end of every stroke, and it only ever
       * showed up under a stylus: a mouse never hands over, because Windows only
       * takes its pointer away for a pen.
       *
       * Cursor first, layer a frame later. Both nibs are up for that frame -
       * same glyph, same hotspot - and the layer is MOVED to the pointer on the
       * way out, which is the part that makes the overlap invisible instead of
       * merely brief.
       *
       * Leaving it parked where the stroke ended was wrong, and only wrong when
       * a frame is slow. On an idle machine the hide lands in sixteen
       * milliseconds and nobody could see the stale copy. Put a screen recorder
       * on the machine and that frame stretches to a tenth of a second, during
       * which the hand has moved on and there are visibly TWO nibs: the system
       * cursor under the pen where it belongs, and ours still sitting back at
       * the last full stop. It reads as the nib reappearing in the wrong place
       * after every stroke and then catching up - which is exactly what someone
       * writing Bengali on a Wacom under Zoom reported, and they were right.
       */
      this.setCursor(kind === 'css-nib' ? this.inkCursor(t) : this.inkPointerCursor(t));
      this.hideInkPointerNextFrame(sp, t);
      return;
    }
    const el = this.nibEl();
    if (!el) { this.setCursor(this.inkCursor(t)); return; }

    // A hide left pending by the last stroke must not fire into this one.
    this.cancelNibHide();
    this.setCursor('none');
    this.inkPointer = sp;

    this.placeNib(el, sp, t);
    if (el.hidden) el.hidden = false;
  }

  /**
   * Put the nib layer under a screen point, tinted for the tool.
   *
   * The one thing here that has to stay cheap is the transform. On a promoted
   * layer the compositor handles it: no layout, no paint, and the board is not
   * touched. Rounded to whole pixels so the glyph never lands half way across
   * one and blurs.
   */
  placeNib(el, sp, t) {
    const s = this.app.settings;
    const hl = t === 'highlighter';
    const kind = hl ? 'highlighter' : this.penKind();
    // painted as the board paints it, like the cursor: a black pen on a dark board writes light
    const url = inkGlyphUrl(kind, hl ? s.highlighterColor : inkPaint(s.penColor));
    if (this._nibUrl !== url) { this._nibUrl = url; el.style.backgroundImage = url; }
    const hot = inkGlyphHotspot(kind);
    el.style.transform = 'translate3d(' + Math.round(sp.x - hot.x) + 'px,'
      + Math.round(sp.y - hot.y) + 'px,0)';
  }

  /** Which glyph the pen tool shows: a pencil when the pencil is in hand, else a pen. */
  penKind() { return this.app.settings.penEffect === 'pencil' ? 'pencil' : 'pen'; }

  /** The pen/pencil/highlighter cursor, tinted with the colour the tool is loaded with. */
  inkCursor(tool) {
    const s = this.app.settings;
    // The nib shows the ink. On a dark board the default ink is light, so a
    // black nib is the same small lie the tray and the swatches were telling:
    // it says one thing and the pen does another.
    return inkCursor(tool === 'highlighter' ? 'highlighter' : this.penKind(),
      tool === 'highlighter' ? s.highlighterColor : inkPaint(s.penColor));
  }

  updateHover(sp, wp, deviceType = 'mouse', tail = false) {
    let cursor = 'default';
    // a pen turned over: its tail hovers as the eraser, whatever tool is in hand, ring and all
    const t = tail ? 'eraser' : this.tool;
    if (t !== 'eraser') this.hideRing();          // first: several of the hovers below return early
    const inkTool = t === 'pen' || t === 'highlighter';
    const mousePointer = deviceType === 'mouse' && !this.app.mouseInks && inkTool;
    if (this.spaceDown) cursor = 'grab';
    else if (mousePointer) cursor = 'grab';
    else if (inkTool) cursor = deviceType === 'mouse' ? this.inkCursor(t) : this.inkPointerCursor(t);
    else if (t === 'eraser') cursor = 'none';
    else if (t === 'shape' || t === 'text' || t === 'lasso') cursor = 'crosshair';
    else if (t === 'note') cursor = 'copy';
    else if (t === 'pan') cursor = 'grab';

    const overHandle = this.handleAt(sp);
    if (overHandle) {
      this.surface.hoverId = null;
      this.setCursor(CURSORS[overHandle] || 'pointer');
      return;
    }

    if (mousePointer) {
      // the cursor says what a click will do; no outline, because highlighting
      // ink as you move over it is noise on a board full of handwriting
      const hit = pick(this.store, wp, 8 / this.surface.cam.z);
      this.surface.hoverId = null;
      this.setCursor(hit ? (hit.locked ? 'not-allowed' : 'move') : 'grab');
      return;
    }

    if (inkTool) {                      // a hovering stylus just draws a nib
      this.surface.hoverId = null;
      this.showInkPointer(sp, t, deviceType);
      return;
    }

    if (t === 'laser') {                // a pointing tool wants a precise cursor
      this.surface.hoverId = null;
      this.setCursor('crosshair');
      return;
    }

    const hoverWas = this.surface.hoverId;
    const onDot = t === 'select' ? this.arrowDotAt(sp) : null;
    if ((onDot?.side || null) !== (this._hotDot || null)) this.surface.invalidate();
    if (onDot) {
      // stepping off the object onto one of its dots keeps the dots there
      cursor = 'crosshair';
      this._hotDot = onDot.side;
    } else if (t === 'select' || t === 'lasso') {
      this._hotDot = null;
      const hit = pick(this.store, wp, 8 / this.surface.cam.z);
      this.surface.hoverId = hit ? hit.id : null;
      if (t === 'select') this.keepDotHost(hit, wp);
      if (t === 'select') cursor = hit ? (this.linkAt(wp) ? 'pointer' : hit.locked ? 'not-allowed' : 'move') : 'default';
    } else this.surface.hoverId = null;
    // Moving onto or off a grouped object changes what the chrome should show,
    // and nothing else on a plain hover would ask for a repaint.
    if (this.surface.hoverId !== hoverWas) this.surface.invalidate();

    if (this.ruler.visible) {
      const zone = this.rulerZone(sp);
      // Only the parts that actually do something say so. The body under a pen
      // draws, and a "move" cursor over it would be the same old lie.
      if (zone === 'rotate' || zone === 'arm') cursor = 'grab';
      else if (zone === 'menu' || zone === 'close') cursor = 'pointer';
      else if (zone === 'stretch') cursor = 'ew-resize';
      else if (zone === 'move') cursor = 'move';
      else if (zone === 'body' && (deviceType === 'touch' || t === 'select' || t === 'pan')) cursor = 'move';
    }
    if (t === 'eraser') {
      // The hover ring is a layer of its own (see placeRing): moving it repaints nothing on the board.
      this.eraserCursor = sp;
      this.placeRing(sp, this.app.settings.eraserSize / 2);
    }
    this.setCursor(cursor);
  }

  /**
   * Which device sent this wheel event: 'mouse' or 'trackpad'.
   *
   * This used to be guessed from how BIG the movement was - under 40 counted
   * as a trackpad, anything more as a mouse wheel. A gentle two-finger scroll
   * is small, so that appeared to work; a hard flick is not, so it sailed past
   * the threshold and zoomed the board instead of scrolling it. Flicking up
   * zoomed out, flicking down zoomed in - the opposite of what the hand did.
   *
   * How hard you flick says nothing about what you are flicking. A mouse wheel
   * turns in notches, so it arrives in whole multiples of 120 with no sideways
   * component, or in line and page units. A trackpad sends a continuous
   * stream, usually fractional and rarely perfectly vertical.
   *
   * A flick is then followed by momentum events the system invents, and those
   * can look like anything at all - so once a stream has been recognised, the
   * rest of it is treated the same way. A new gesture starts after a pause.
   */
  wheelDevice(e) {
    const now = performance.now();
    const sameGesture = this._wheelFrom && now - (this._wheelAt || 0) < 350;
    this._wheelAt = now;
    if (sameGesture) return this._wheelFrom;

    const dy = e.deltaY || 0;
    const dx = e.deltaX || 0;
    // the legacy value is the reliable one: a notch is always +/-120
    const notch = typeof e.wheelDeltaY === 'number' ? Math.abs(e.wheelDeltaY) : null;
    const notched = e.deltaMode !== 0
      || (dx === 0 && notch !== null && notch !== 0 && notch % 120 === 0 && Number.isInteger(dy));
    this._wheelFrom = notched ? 'mouse' : 'trackpad';
    return this._wheelFrom;
  }

  onWheel(e) {
    e.preventDefault();
    const sp = this.surface.screenPoint(e);

    // scrolling mid-gesture moves the canvas under the pen rather than zooming
    if (this.action && Interaction.EDGE_PANNABLE.has(this.action.type)) {
      this.surface.cam.panBy(-(e.deltaX || 0), -(e.deltaY || 0));
      this.surface.clampCamera();
      this.trackCanvasMove();
      this.surface.invalidate();
      return;
    }
    if (this.ruler.visible && this.rulerZone(sp)) {
      this.ruler.angle += (e.deltaY > 0 ? 1 : -1) * (Math.PI / 180) * (e.shiftKey ? 5 : 1);
      this.surface.invalidate();
      return;
    }
    // On a board of pages (A4, A5, ...) the wheel turns pages the way it does in Word or a PDF reader:
    // down the stack, with Ctrl+wheel to zoom. An infinite board keeps the wheel for zooming, as before,
    // and "Mouse wheel zooms" switched on keeps it zooming everywhere.
    const paged = this.app.store.pageCount > 0 && !this.app.settings.wheelZoom;
    if (e.ctrlKey || e.metaKey) {
      this.surface.cam.zoomAt(sp.x, sp.y, Math.exp(-e.deltaY * 0.0022));
    } else if (paged && !e.shiftKey) {
      // lines and pages (some mice, some systems) become pixels, about as far as a notch scrolls elsewhere
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? this.surface.height * 0.9 : 1;
      this.surface.cam.panBy(-(e.deltaX || 0) * unit, -(e.deltaY || 0) * unit);
    } else if (e.shiftKey) {
      this.surface.cam.panBy(-e.deltaY, 0);
    } else if (this.wheelDevice(e) === 'trackpad' && !this.app.settings.wheelZoom) {
      this.surface.cam.panBy(-e.deltaX, -e.deltaY);
    } else {
      this.surface.cam.zoomAt(sp.x, sp.y, Math.exp(-e.deltaY * 0.0018));
    }
    this.surface.clampCamera();
    this.app.syncZoom();
    this.surface.invalidate();
  }

  /* ------------------------------------------------------------ *
   *  Panning the canvas while a gesture is in flight
   *
   *  Two ways in: a mouse (or second pen) pressed while the stylus is down
   *  drags the canvas under the pen, and running the pointer into the edge of
   *  the window scrolls automatically. Both keep feeding the active gesture,
   *  so a stroke carries on unbroken across the move.
   * ------------------------------------------------------------ */
  startSecondaryPan(e, sp) {
    this.secondaryPan = { id: e.pointerId, sp, cam: { x: this.surface.cam.x, y: this.surface.cam.y } };
    this.setCursor('grabbing');
  }

  updateSecondaryPan(sp) {
    const s = this.secondaryPan;
    this.surface.cam.x = s.cam.x + (sp.x - s.sp.x);
    this.surface.cam.y = s.cam.y + (sp.y - s.sp.y);
    this.surface.clampCamera();
    this.trackCanvasMove();
    this.app.syncZoom();
    this.surface.invalidate();
  }

  /** Re-apply the primary gesture after the camera moved beneath it. */
  trackCanvasMove() {
    if (this.action && this.lastMotion) this.applyMotion(this.lastMotion.sp, this.lastMotion.mods, null);
  }

  static PREDICT_REACH = 18;            // screen pixels the predicted tail may run ahead of the ink, at most
  static ERASER_MAX_GROWTH = 1.8;      // up to 2.8x the chosen size
  static ERASER_GROWTH_SPAN = 900;     // world units of scrubbing to reach it
  static ON_COVER = 0.85;              // share of a stroke that must lie on a cover to be written ON it

  static EDGE_MARGIN = 56;
  static EDGE_MAX_SPEED = 16;
  static EDGE_PANNABLE = EDGE_PANNABLE;

  /** Scroll velocity in px/frame for a pointer sitting near the edge. */
  edgeVelocity(sp) {
    if (!this.app.settings.edgePan) return null;
    if (!this.action || !Interaction.EDGE_PANNABLE.has(this.action.type)) return null;
    const m = Interaction.EDGE_MARGIN, max = Interaction.EDGE_MAX_SPEED;
    const w = this.surface.width, h = this.surface.height;
    let fx = 0, fy = 0;
    if (sp.x < m) fx = (m - sp.x) / m;
    else if (sp.x > w - m) fx = -(sp.x - (w - m)) / m;
    if (sp.y < m) fy = (m - sp.y) / m;
    else if (sp.y > h - m) fy = -(sp.y - (h - m)) / m;
    if (!fx && !fy) return null;
    const ease = (f) => Math.sign(f) * Math.min(1, Math.abs(f)) ** 1.7 * max;
    return { vx: ease(fx), vy: ease(fy) };
  }

  updateEdgePan() {
    if (this.lastMotion && this.edgeVelocity(this.lastMotion.sp)) this.startEdgePan();
    else this.stopEdgePan();
  }

  startEdgePan() {
    if (this._edgeRaf) return;
    const tick = () => {
      this._edgeRaf = null;
      if (!this.action || !this.lastMotion) return;
      const v = this.edgeVelocity(this.lastMotion.sp);
      if (!v) return;
      this.surface.cam.panBy(v.vx, v.vy);
      this.surface.clampCamera();
      this.trackCanvasMove();
      this.app.syncZoom();
      this.surface.invalidate();
      this._edgeRaf = requestAnimationFrame(tick);
    };
    this._edgeRaf = requestAnimationFrame(tick);
  }

  stopEdgePan() {
    if (this._edgeRaf) { cancelAnimationFrame(this._edgeRaf); this._edgeRaf = null; }
  }

  startPinch() {
    this.cancelHold();
    if (this.action && this.action.type === 'draw') {
      this.surface.wet = null;
      this.surface.wetPieces = null;
      this.action = null;
    } else if (this.action) this.action = null;
    /*
     * And forget which pointer owned it.
     *
     * The gesture is gone; the name of the finger that started it is not, and
     * a leftover owner poisons everything that comes after. Both of the lifts
     * that end a pinch leave through the early return below, so nothing else
     * clears it: the board is then left answering only to a finger that is no
     * longer on the glass. Pressing the ruler after that did nothing at all -
     * it took the press, moved nothing, and stayed stuck that way until you
     * drew something, because drawing is the one path that names a new owner.
     */
    this.actionId = null;
    const [a, b] = [...this.pointers.values()];
    this.pinch = {
      d0: Math.hypot(a.sp.x - b.sp.x, a.sp.y - b.sp.y) || 1,
      c0: { x: (a.sp.x + b.sp.x) / 2, y: (a.sp.y + b.sp.y) / 2 },
      cam: { x: this.surface.cam.x, y: this.surface.cam.y, z: this.surface.cam.z }
    };
  }

  updatePinch() {
    const [a, b] = [...this.pointers.values()];
    const d = Math.hypot(a.sp.x - b.sp.x, a.sp.y - b.sp.y) || 1;
    const c = { x: (a.sp.x + b.sp.x) / 2, y: (a.sp.y + b.sp.y) / 2 };
    const p = this.pinch;
    const cam = this.surface.cam;
    cam.x = p.cam.x; cam.y = p.cam.y; cam.z = p.cam.z;
    cam.panBy(c.x - p.c0.x, c.y - p.c0.y);
    cam.zoomAt(c.x, c.y, d / p.d0);
    this.surface.clampCamera();
    this.app.syncZoom();
    this.surface.invalidate();
  }

  onDoubleClick(e) {
    if (this.app.viewMode) return;
    if (this.fitTextToWords(this.surface.screenPoint(e))) return;
    const wp = this.surface.toWorld(e);
    const hit = pick(this.store, wp, 8 / this.surface.cam.z);
    if (!hit) {
      if (this.tool === 'select') { this.app.setTool('text'); this.action = null; }
      return;
    }
    // A cover lifts on a double-click whatever else is true of it. Locked
    // covers are the norm, since nobody wants one nudged mid-lesson.
    if (hit.type === 'curtain') { this.app.revealCurtain(hit.id); return; }
    // only the picking tools own selection chrome
    if (this.tool !== 'pen' && this.tool !== 'highlighter') this.app.setSelection([hit.id]);
    if (hit.locked) { this.app.setSelection([hit.id]); this.app.hintLocked(); return; }
    // A double-click on something grouped steps INTO the group and takes hold
    // of the one piece, rather than editing its text. Double-click again and
    // the text opens as usual, because by then the group is already open and
    // the piece is what got picked. That second step is what keeps a grouped
    // sticky note editable without pulling the group apart first.
    if (hit.groupId && this.app.openGroup !== hit.groupId) {
      this.app.enterGroup(hit);
      return;
    }
    if (hit.type === 'note' || hit.type === 'text' || hit.type === 'shape') {
      this.app.setSelection([hit.id]);
      this.app.beginTextEdit(hit);
    } else if (hit.type === 'table') {
      this.app.setSelection([hit.id]);
      this.app.beginTableEdit(hit, wp);    } else if (hit.type === 'math') {
      this.app.beginMathEdit(hit);
    } else if (hit.type === 'graph') {
      this.app.beginGraphEdit(hit);
    }
  }

  /* ------------------------------------------------------------ *
   *  ruler
   * ------------------------------------------------------------ */
  rulerRect() {
    const r = this.ruler;
    const z = this.surface.cam.z;
    const c = this.surface.cam.toScreen(r.x, r.y);
    return { c, len: r.length * z, thick: r.thickness * z, angle: r.angle };
  }

  /** Where the grip that always moves the ruler sits, in ruler coordinates. */
  static MOVE_GRIP = { halfLen: 34, pad: 11 };
  /** How far in from the left end the ruler's settings button sits. */
  static MENU_AT = 44;
  /*
   * The ✕ that puts the ruler away, right beside its ⋯ - on every kind: the ruler, both set
   * squares and the protractor. Putting it down used to mean the + menu, every time, and on a
   * phone that menu is a reach away from the ruler you are looking at. How far apart the two
   * buttons sit: a fingertip needs a little more room between them than a mouse does.
   */
  static closeGap(coarse) { return coarse ? 34 : 26; }

  /*
   * The turning knob: how far in from each end it sits, and how big it is.
   *
   * There is one at BOTH ends. A ruler on a phone is usually longer than the
   * screen, so whichever end happens to be in view has to be the one you can
   * turn it by; having the only knob off the edge of the screen is the same as
   * having no knob at all.
   */
  static ROTATE_KNOB = { inset: 14, r: 9 };

  /*
   * The stretch handle: a white dot with a two-way arrow, near the RIGHT end only,
   * just inside the turning knob - the mirror of the ⋯ button at the left end.
   * Dragging it along the ruler makes the ruler longer or shorter; the left end
   * stays exactly where it is. The blue knobs at both ends still only turn it.
   * (Issue #50: on a classroom smart board the ruler ran out halfway across.)
   * Straight ruler only: a set square or protractor has to keep its shape.
   */
  static stretchAt(coarse) { return coarse ? 52 : 44; }
  /*
   * How far from the handle's centre a press still takes hold of it - wider than the dot that is
   * drawn, on purpose. The class timer's resize corner was once a target so small that a pen or
   * finger slid off it and the drag stopped short; a handle you have to hunt for is a handle that
   * does not work. Once it is held, it stays held however far or fast the pointer goes, until it lifts.
   */
  static stretchReach(coarse) { return coarse ? 30 : 22; }
  /** Shortest the ruler can be squeezed to, on screen: room for every control on it with none overlapping. */
  static RULER_MIN_PX = 300;
  /** Longest it can be stretched to, in board units: long, but never a runaway number. */
  static RULER_MAX = 20000;

  /** Finger-sized targets on a touchscreen, mouse-sized under a mouse. */
  get coarsePointer() {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  }

  /*
   * Triangles (set squares).
   *
   * Besides the straight ruler there are two set squares, the plastic
   * triangles from a geometry box: one with a right angle and two 45° corners,
   * one with a right angle, a 30° and a 60° corner. Both hang below their long
   * base edge the way the ruler's body hangs below its top edge, with the right
   * angle at the left end of the base, so every edge is a straight line to draw
   * along: the base, the upright side at exactly 90° to it, and the long slope
   * at 45° (or 30°). Turning and moving work as for the ruler; the pen is held
   * to whichever edge a stroke starts on, and nothing is drawn under the
   * plastic. The straight ruler keeps its own, unchanged code.
   */
  get rulerIsTriangle() { const k = this.ruler.kind; return k === 'set45' || k === 'set60'; }

  /** The triangle's corners in ruler space (along the base, down from it), in world units. */
  triCorners() {
    const r = this.ruler, b = r.triBase || r.length * 0.5;
    const h = r.kind === 'set60' ? b * Math.tan(Math.PI / 6) : b;
    return [{ u: -b / 2, v: 0 }, { u: b / 2, v: 0 }, { u: -b / 2, v: h }];   // right angle, the narrow corner, the top of the upright
  }

  /** Is (u, v) inside the triangle, and how far inside (negative outside), in world units. */
  triInside(u, v) {
    const P = this.triCorners();
    let inside = Infinity;
    for (let i = 0; i < 3; i++) {
      const a = P[i], b = P[(i + 1) % 3], c = P[(i + 2) % 3];
      const ex = b.u - a.u, ey = b.v - a.v, L = Math.hypot(ex, ey);
      // signed distance from this edge, positive towards the third corner
      const side = ((c.u - a.u) * ey - (c.v - a.v) * ex) > 0 ? 1 : -1;
      const d = side * ((u - a.u) * ey - (v - a.v) * ex) / L;
      inside = Math.min(inside, d);
    }
    return inside;
  }

  /** The triangle edges a point could belong to ('e0' base, 'e1' long slope, 'e2' upright), with their distances. */
  triEdgesAt(pt) {
    const z = this.surface.cam.z, reach = 40 / z;
    const { along: u, perp: v } = this.rulerOffsets(pt);
    const P = this.triCorners();
    const found = [];
    for (let i = 0; i < 3; i++) {
      const a = P[i], b = P[(i + 1) % 3];
      const ex = b.u - a.u, ey = b.v - a.v, L = Math.hypot(ex, ey);
      const t = ((u - a.u) * ex + (v - a.v) * ey) / (L * L);
      if (t < -reach / L || t > 1 + reach / L) continue;           // past the end of this edge
      found.push({ edge: 'e' + i, d: Math.abs((u - a.u) * ey - (v - a.v) * ex) / L });
    }
    return { found, inside: this.triInside(u, v) > 0 };
  }

  /** The point, moved onto the line of one triangle edge. */
  triProject(pt, edge) {
    const r = this.ruler, P = this.triCorners(), i = Number(String(edge).slice(1)) || 0;
    const a = P[i], b = P[(i + 1) % 3];
    const { along: u, perp: v } = this.rulerOffsets(pt);
    const ex = b.u - a.u, ey = b.v - a.v, L2 = ex * ex + ey * ey;
    const t = ((u - a.u) * ex + (v - a.v) * ey) / L2;
    const pu = a.u + ex * t, pv = a.v + ey * t;
    const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
    return { x: r.x + cos * pu - sin * pv, y: r.y + sin * pu + cos * pv, p: pt.p };
  }

  /** Where the triangle's own controls sit, in screen pixels in ruler space. */
  triControls() {
    const z = this.surface.cam.z, P = this.triCorners().map((q) => ({ u: q.u * z, v: q.v * z }));
    const cu = (P[0].u + P[1].u + P[2].u) / 3, cv = (P[0].v + P[1].v + P[2].v) / 3;
    const h = P[2].v;
    return {
      knobs: [{ u: P[1].u - Math.max(46, h * 0.06 + 46), v: 11 }, { u: P[0].u + 16, v: 14 }],
      grip: { u: cu, v: cv },
      menu: { u: P[0].u + 22, v: Math.min(h - 18, 54) },
      close: { u: P[0].u + 22 + Interaction.closeGap(this.coarsePointer), v: Math.min(h - 18, 54) },
      readout: { u: cu, v: cv + 30 }
    };
  }

  /** The angle the ruler shows: measured from pointing right, or (if chosen) from pointing up. */
  rulerReadout(angle = this.ruler.angle) {
    let deg = ((angle * 180) / Math.PI) % 360;
    if (this.app.settings.rulerZero === 'up') deg += 90;
    deg = ((deg % 360) + 360) % 360;
    return Math.round(deg) % 360 + '°';
  }

  /** Which of the two buttons a press is on, if either: the nearer one, so the two never fight over a fingertip between them. */
  menuOrClose(dMenu, dClose, reach) {
    if (dMenu >= reach && dClose >= reach) return null;
    return dClose < dMenu ? 'close' : 'menu';
  }

  rulerZone(sp) {
    if (this.ruler.kind === 'set45' || this.ruler.kind === 'set60') return this.triZone(sp);
    if (this.rulerIsProtractor) return this.protZone(sp);
    const { c, len, thick, angle } = this.rulerRect();
    const dx = sp.x - c.x, dy = sp.y - c.y;
    const along = dx * Math.cos(angle) + dy * Math.sin(angle);
    const perp = -dx * Math.sin(angle) + dy * Math.cos(angle);
    /*
     * The knob is DRAWN 14px in from the end, and the old target sat 14px
     * further out than that, centred on the end of the ruler itself. So half
     * of the blue dot you were aiming at did nothing, and the part that
     * worked was invisible. Aim at what is painted, and give a fingertip
     * room to miss by a few pixels.
     */
    const kb = Interaction.ROTATE_KNOB;
    const reach = this.coarsePointer ? 24 : 15;
    // the stretch handle sits close to the right-hand knob: a press between the two goes to the nearer one
    const dStretch = Math.hypot(along - (len / 2 - Interaction.stretchAt(this.coarsePointer)), perp - thick / 2);
    for (const end of [1, -1]) {
      const kx = end * (len / 2 - kb.inset);
      const d = Math.hypot(along - kx, perp - thick / 2);
      if (d < reach && !(end === 1 && dStretch < d)) return 'rotate';
    }
    if (dStretch < Interaction.stretchReach(this.coarsePointer)) return 'stretch';
    // the little settings button (shape, which way 0° points, how see-through) and the ✕ beside it
    const mx = -len / 2 + Interaction.MENU_AT, cx = mx + Interaction.closeGap(this.coarsePointer);
    const btn = this.menuOrClose(Math.hypot(along - mx, perp - thick / 2), Math.hypot(along - cx, perp - thick / 2), reach);
    if (btn) return btn;
    /*
     * A grip in the middle that moves the ruler whatever is being held.
     *
     * Dragging the body only worked with the Select or Pan tool - which is to
     * say, never at the moment anybody wanted it, because you reach for a
     * ruler while holding a pen. Pressing on it with the pen drew a line
     * instead, so the ruler could not be moved without putting the pen down,
     * switching tool, dragging, and switching back. It read as a ruler nailed
     * to the board, and the toast cheerfully said "drag to move".
     *
     * A real ruler is held with the other hand. There is no other hand here,
     * so there is a handle instead: small, in the middle, visible, and it
     * always means move - pen, mouse, finger, whatever the tool.
     */
    const gr = Interaction.MOVE_GRIP;
    if (Math.abs(along) < gr.halfLen && perp >= -gr.pad && perp <= thick + gr.pad) return 'move';
    if (Math.abs(along) <= len / 2 && perp >= -2 && perp <= thick) return 'body';
    return null;
  }

  triZone(sp) {
    const { c, angle } = this.rulerRect();
    const dx = sp.x - c.x, dy = sp.y - c.y;
    const u = dx * Math.cos(angle) + dy * Math.sin(angle);
    const v = -dx * Math.sin(angle) + dy * Math.cos(angle);
    const C = this.triControls(), reach = this.coarsePointer ? 24 : 15, z = this.surface.cam.z;
    for (const k of C.knobs) if (Math.hypot(u - k.u, v - k.v) < reach) return 'rotate';
    const btn = this.menuOrClose(Math.hypot(u - C.menu.u, v - C.menu.v), Math.hypot(u - C.close.u, v - C.close.v), reach);
    if (btn) return btn;
    if (Math.abs(u - C.grip.u) < 34 && Math.abs(v - C.grip.v) < 20) return 'move';
    if (this.triInside(u / z, v / z) > -2 / z) return 'body';
    return null;
  }

  /*
   * The protractor.
   *
   * A half-circle like the one in every geometry box, sitting on its straight
   * edge. The middle of that edge is the ruler's anchor, so the centre the
   * angles are measured from is exactly the point the protractor is moved and
   * turned by: put the crosshair on a vertex and it stays on it while you turn.
   *
   * Angles: θ is measured from the right-hand end of the straight edge, round
   * over the top to the left-hand end (0° to 180°). The inner, blue scale reads
   * θ; the outer, dark scale reads from the left, so it shows 180° − θ. That is
   * how a real protractor is printed, and why the two numbers at any mark always
   * add up to 180.
   *
   * Three things draw: the straight edge (a straight line), the curved edge (a
   * perfect arc around the centre, as a compass would) and the measuring arm, a
   * thin needle turned around the centre in whole degrees; a pen along it draws
   * a line out of the centre at exactly the arm's angle.
   */
  get rulerIsProtractor() { return this.ruler.kind === 'protractor'; }

  /** The protractor's radius (world units) and its arm's angle in whole degrees, 0 to 180. */
  protGeom() {
    const r = this.ruler;
    const R = r.protR > 0 ? r.protR : r.length * 0.3;
    const armDeg = Number.isFinite(r.protArm) ? Math.min(180, Math.max(0, Math.round(r.protArm))) : 60;
    return { R, armDeg, arm: (armDeg * Math.PI) / 180 };
  }

  /** The point at angle θ (radians, protractor scale) and distance ρ from the centre, in ruler space. */
  static protAt(theta, rho) { return { u: Math.cos(theta) * rho, v: -Math.sin(theta) * rho }; }

  /** Is (u, v) on the plastic itself: above the straight edge and inside the curve. */
  protInside(u, v) {
    const { R } = this.protGeom();
    return v < 0 && Math.hypot(u, v) < R;
  }

  /** The protractor edges a point could belong to ('pb' the straight edge, 'pc' the curve, 'pa' the arm), with their distances. */
  protEdgesAt(pt) {
    const z = this.surface.cam.z, band = 26 / z, reach = 40 / z, ext = Interaction.PROT_ARM_EXT / z;
    const { R, arm } = this.protGeom();
    const { along: u, perp: v } = this.rulerOffsets(pt);
    const rho = Math.hypot(u, v);
    const found = [];
    if (Math.abs(u) <= R + reach) found.push({ edge: 'pb', d: Math.abs(v) });
    if (v <= band) found.push({ edge: 'pc', d: Math.abs(rho - R) });
    const c = Math.cos(arm), s = Math.sin(arm), t = u * c - v * s;
    if (t > 0 && t <= R + ext + reach) found.push({ edge: 'pa', d: Math.abs(u * s + v * c) });
    return { found, inside: v < 0 && rho < R };
  }

  /** The point, moved onto one protractor edge: along the straight edge, round the curve, or along the arm. */
  protProject(pt, edge) {
    const r = this.ruler, { R, arm } = this.protGeom();
    const { along: u, perp: v } = this.rulerOffsets(pt);
    let pu = u, pv = 0;
    if (edge === 'pc') {
      const rho = Math.hypot(u, v);
      if (rho > 1e-9) { pu = (u / rho) * R; pv = (v / rho) * R; } else { pu = R; pv = 0; }
    } else if (edge === 'pa') {
      const c = Math.cos(arm), s = Math.sin(arm), t = u * c - v * s;
      pu = c * t; pv = -s * t;
    }
    const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
    return { x: r.x + cos * pu - sin * pv, y: r.y + sin * pu + cos * pv, p: pt.p };
  }

  /** How far beyond the curve the arm reaches, and where its knob sits past the curve, in screen pixels. */
  static PROT_ARM_EXT = 40;
  static PROT_ARM_KNOB = 24;

  /** Where the protractor's controls sit, in screen pixels in ruler space. */
  protControls() {
    const z = this.surface.cam.z, { R, arm } = this.protGeom(), Rz = R * z;
    return {
      Rz,
      knobs: [{ u: Rz * 0.6, v: -14 }, { u: -Rz * 0.6, v: -14 }],
      menu: { u: -Rz * 0.44, v: -14 },
      close: { u: -Rz * 0.44 + Interaction.closeGap(this.coarsePointer), v: -14 },
      grip: { u: 0, v: -Rz * 0.58 },
      readout: { u: 0, v: -Rz * 0.58 + 30 },
      armKnob: Interaction.protAt(arm, Rz + Interaction.PROT_ARM_KNOB)
    };
  }

  protZone(sp) {
    const { c, angle } = this.rulerRect();
    const dx = sp.x - c.x, dy = sp.y - c.y;
    const u = dx * Math.cos(angle) + dy * Math.sin(angle);
    const v = -dx * Math.sin(angle) + dy * Math.cos(angle);
    const C = this.protControls(), reach = this.coarsePointer ? 24 : 15;
    if (Math.hypot(u - C.armKnob.u, v - C.armKnob.v) < reach) return 'arm';
    for (const k of C.knobs) if (Math.hypot(u - k.u, v - k.v) < reach) return 'rotate';
    const btn = this.menuOrClose(Math.hypot(u - C.menu.u, v - C.menu.v), Math.hypot(u - C.close.u, v - C.close.v), reach);
    if (btn) return btn;
    if (Math.abs(u - C.grip.u) < 34 && Math.abs(v - C.grip.v) < 20) return 'move';
    if (v <= 2 && Math.hypot(u, v) <= C.Rz + 2) return 'body';
    return null;
  }

  /** Turn the arm to point at a world point: whole degrees, 0 to 180 (5° steps with Shift). */
  aimProtArm(wp, coarse) {
    const { along: u, perp: v } = this.rulerOffsets(wp);
    let deg = (Math.atan2(-v, u) * 180) / Math.PI;
    if (deg < 0) deg = deg < -90 ? 180 : 0;          // below the straight edge: the nearer end
    const step = coarse ? 5 : 1;
    this.ruler.protArm = Math.min(180, Math.max(0, Math.round(deg / step) * step));
  }

  /** How far along the ruler's edge a point sits, and how far off it. */
  rulerOffsets(pt) {
    const r = this.ruler;
    const dx = pt.x - r.x, dy = pt.y - r.y;
    return {
      along: dx * Math.cos(r.angle) + dy * Math.sin(r.angle),
      perp: -dx * Math.sin(r.angle) + dy * Math.cos(r.angle)
    };
  }

  /**
   * Which edge of the ruler this point belongs to, or null for well clear of it.
   *
   * A ruler has TWO long sides and people use both - the whole reason it gets
   * rotated to 346 degrees is so one particular side lies where the line is
   * wanted. Only the top one used to draw, because the ruler's anchor line IS
   * its top edge and the snap band was measured from that: the far side sat a
   * full thickness away and never came close enough to catch anything. Drawing
   * along it gave you your hand's own wobble, next to a perfectly straight line
   * on the other side, with nothing on screen to explain the difference.
   *
   * The middle was worse. A band around each edge would still leave a corridor
   * up the centre where ink is free, and free ink under a ruler comes out as
   * pencil lines visible through the plastic - which no ruler has ever done.
   * So the whole body catches, and the answer is simply whichever side is
   * nearer. The thing is solid.
   *
   * Returned as the offset of that edge from the anchor line: 0 for the near
   * side, the full thickness for the far one.
   */
  rulerEdgeAt(pt) {
    const list = this.rulerEdgesAt(pt);
    return list.length ? list[0] : null;
  }

  /**
   * Every edge a point is close enough to, nearest first.
   *
   * Usually that is one. Near a corner it is two, and which one the pen means
   * cannot be told from where it lands - only from which way it then goes.
   * Inside the plastic, well away from every edge, it is the nearest one, as
   * the solid body has always caught everything (see above).
   */
  rulerEdgesAt(pt) {
    // How close outside the plastic still counts as touching the edge: a nib's width
    // with a mouse or pen, a little more for a fingertip. Not more - writing that
    // merely starts near a ruler is writing, not a ruled line.
    const z = this.surface.cam.z, band = (this.coarsePointer ? Interaction.RULE_TOUCH_FINGER : Interaction.RULE_TOUCH) / z;
    let found, inside;
    if (this.rulerIsTriangle) ({ found, inside } = this.triEdgesAt(pt));
    else if (this.rulerIsProtractor) ({ found, inside } = this.protEdgesAt(pt));
    else {
      const r = this.ruler, { along, perp } = this.rulerOffsets(pt);
      if (Math.abs(along) > r.length / 2 + 40 / z) return [];   // past the ends
      found = [{ edge: 0, d: Math.abs(perp) }, { edge: r.thickness, d: Math.abs(perp - r.thickness) }];
      inside = perp > 0 && perp < r.thickness;
    }
    found.sort((a, b) => a.d - b.d);
    const near = found.filter((f) => f.d <= band);
    return (near.length ? near : inside && found.length ? [found[0]] : []).map((f) => f.edge);
  }

  /** Which way an edge runs at a point, as a unit vector on the board. */
  edgeDirection(edge, pt) {
    const r = this.ruler;
    let du = 1, dv = 0;
    if (edge === 'pc') {
      const { along: u, perp: v } = this.rulerOffsets(pt), rho = Math.hypot(u, v) || 1;
      du = -v / rho; dv = u / rho;                   // along the curve: square to the line from the centre
    } else if (edge === 'pa') {
      const { arm } = this.protGeom(); du = Math.cos(arm); dv = -Math.sin(arm);
    } else if (typeof edge === 'string' && edge[0] === 'e') {
      const P = this.triCorners(), i = Number(edge.slice(1)) || 0, a = P[i], b = P[(i + 1) % 3], L = Math.hypot(b.u - a.u, b.v - a.v);
      du = (b.u - a.u) / L; dv = (b.v - a.v) / L;
    }
    const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
    return { x: cos * du - sin * dv, y: sin * du + cos * dv };
  }

  /**
   * Which edge a stroke that started on the ruler belongs to: decided by where it goes, not where it landed.
   *
   * At a corner the pen lands within reach of two edges at once, and picking the
   * nearer one by a pixel sent the line off along the side you were not drawing
   * on. And a stroke that starts at an edge and heads away from it was dragged
   * along the edge anyway. So the first few pixels are only watched: once the
   * pen has moved RULE_DECIDE screen pixels, the stroke is held to whichever
   * candidate edge runs closest to that direction - or, if none is within
   * RULE_TOLERANCE degrees of it, it is ordinary ink that follows the hand. The
   * points drawn while it was being decided are redrawn the chosen way.
   */
  static RULE_DECIDE = 16;
  static RULE_TOUCH = 12;
  static RULE_TOUCH_FINGER = 18;
  static RULE_TOLERANCE = 35;

  settleRuledEdge(a, raw) {
    const pend = a.edgePending;
    pend.raw.push(raw);
    const mx = raw.x - pend.from.x, my = raw.y - pend.from.y, m = Math.hypot(mx, my);
    if (m * this.surface.cam.z < Interaction.RULE_DECIDE) return;
    let best = null, bestCos = Math.cos((Interaction.RULE_TOLERANCE * Math.PI) / 180);
    for (const edge of pend.cands) {
      const d = this.edgeDirection(edge, pend.from), c = Math.abs(mx * d.x + my * d.y) / m;
      if (c >= bestCos) { bestCos = c; best = edge; }
    }
    a.edgePending = null;
    const kept = [];
    const take = (q) => { const prev = kept[kept.length - 1]; if (!prev || dist(prev, q) * this.surface.cam.z > 1.2) kept.push(q); };
    if (best !== null) {
      a.ruledEdge = best;
      for (const q of pend.raw.slice(0, -1)) take(this.rulerProject(q, best));
    } else {
      // let go: ordinary ink from here on, never deflected, and nothing under the plastic
      a.ruled = false; a.released = true;
      for (const q of pend.raw.slice(0, -1)) if (!this.underThePlastic(q)) take(q);
    }
    a.obj.points.length = 0;
    a.obj.points.push(...kept);
  }

  /**
   * Is this point underneath the plastic itself?
   *
   * Not the grace band around the edges - the body, where a real nib simply
   * cannot reach the paper. A line you drag across a ruler stops at the near
   * edge and starts again at the far one; it does not reappear inside the
   * plastic, however see-through the plastic is. This is the body exactly,
   * because the edges themselves are where ruled lines are supposed to land.
   */
  underThePlastic(pt) {
    const r = this.ruler;
    if (!r.visible) return false;
    const { along, perp } = this.rulerOffsets(pt);
    if (this.rulerIsTriangle) return this.triInside(along, perp) > 0;
    if (this.rulerIsProtractor) return this.protInside(along, perp);
    return Math.abs(along) <= r.length / 2 && perp > 0 && perp < r.thickness;
  }

  /** The point, moved sideways onto one of the ruler's edges. */
  rulerProject(pt, edge = 0) {
    if (typeof edge === 'string') return edge[0] === 'p' ? this.protProject(pt, edge) : this.triProject(pt, edge);
    const r = this.ruler;
    const { along } = this.rulerOffsets(pt);
    const cos = Math.cos(r.angle), sin = Math.sin(r.angle);
    return {
      x: r.x + cos * along - sin * edge,
      y: r.y + sin * along + cos * edge,
      p: pt.p
    };
  }

  /**
   * Hold a stroke against the ruler's edge.
   *
   * This used to test every point on its own: within 26 pixels of the edge,
   * snap; further out, draw wherever the hand went. Which meant the ruler only
   * held a line as steadily as the hand did - a wobble wide enough took the ink
   * off the edge mid-stroke and left a straight line with a bulge in it. That
   * is precisely the wobble a ruler exists to absorb, and the person drawing
   * has no way to see the 26-pixel boundary they are supposed to stay inside.
   *
   * A real ruler does not let go. Once the pen is against the edge it stays
   * against the edge until it is lifted, however much the hand shakes, because
   * a piece of plastic is in the way. So a stroke that BEGINS on the ruler is
   * held to the edge it began on for its whole length, at any distance.
   * Lifting releases it - `action` is a fresh object per stroke, so the latch
   * cannot outlive one - and the edge is fixed at the start so a stroke can
   * never hop from one side of the ruler to the other halfway along.
   *
   * A stroke that merely RUNS ACROSS the ruler is a different thing and must
   * not latch: it stops at the plastic and carries on from the far side,
   * exactly as a real pen would. Latching that one would turn
   * a circle drawn over the ruler into a straight line for the rest of its
   * length, which is a far worse bug than the one being fixed.
   */
  snapToRuler(pt, action) {
    const r = this.ruler;
    if (!r.visible || !r.snap) return pt;
    if (action && action.ruled) return this.rulerProject(pt, action.ruledEdge);
    /*
     * Anything else is the hand's own line, untouched. This used to pull every
     * point within 26 pixels of an edge onto it, so wobbly writing that merely
     * passed near the ruler came out with a straight stretch in it, as if the
     * edge were a magnet. A real ruler does not reach out for the pen; it only
     * stops it going through the plastic, and points under the plastic are not
     * taken at all (see underThePlastic).
     */
    return pt;
  }

  /* ------------------------------------------------------------ *
   *  overlay (marquee, lasso, wet shape, ruler, eraser ring)
   * ------------------------------------------------------------ */
  drawOverlay(ctx, s) {
    const cam = s.cam;
    const a = this.action;

    if (a && a.type === 'marquee') {
      const p0 = cam.toScreen(a.start.x, a.start.y), p1 = cam.toScreen(a.cur.x, a.cur.y);
      const x = Math.min(p0.x, p1.x), y = Math.min(p0.y, p1.y), w = Math.abs(p1.x - p0.x), h = Math.abs(p1.y - p0.y);
      ctx.save();
      ctx.fillStyle = 'rgba(0,120,212,0.10)';
      ctx.strokeStyle = '#0078d4';
      ctx.lineWidth = 1;
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x + 0.5, y + 0.5, w, h);
      ctx.restore();
    }

    if (a && a.type === 'lasso' && a.pts.length > 1) {
      ctx.save();
      ctx.strokeStyle = '#0078d4';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const p0 = cam.toScreen(a.pts[0].x, a.pts[0].y);
      ctx.moveTo(p0.x, p0.y);
      for (const p of a.pts.slice(1)) { const q = cam.toScreen(p.x, p.y); ctx.lineTo(q.x, q.y); }
      ctx.closePath();
      ctx.fillStyle = 'rgba(0,120,212,0.08)';
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Feedback while dragging with an ink tool: there is no selection chrome in
    // that mode, so without this you cannot see what you have hold of.
    if (a && a.type === 'move' && a.transient && a.objs.length) {
      let box = null;
      for (const o of a.objs) {
        const b = worldBounds(o);
        box = box ? {
          x: Math.min(box.x, b.x), y: Math.min(box.y, b.y),
          w: Math.max(box.x + box.w, b.x + b.w) - Math.min(box.x, b.x),
          h: Math.max(box.y + box.h, b.y + b.h) - Math.min(box.y, b.y)
        } : b;
      }
      if (box) {
        const p = cam.toScreen(box.x, box.y);
        ctx.save();
        ctx.strokeStyle = '#0078d4';
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1.5;
        ctx.strokeRect(p.x - 5, p.y - 5, box.w * cam.z + 10, box.h * cam.z + 10);
        ctx.restore();
      }
    }

    // ---- arrows ----
    const outline = (spec) => {
      const b = spec && endBox(spec);
      if (!b) return;
      const p = cam.toScreen(b.x, b.y);
      ctx.save();
      ctx.strokeStyle = '#0078d4';
      ctx.lineWidth = 2;
      ctx.setLineDash([]);
      ctx.strokeRect(p.x - 4, p.y - 4, b.w * cam.z + 8, b.h * cam.z + 8);
      ctx.restore();
    };
    const ghostArrow = (from, to, heads = 'end') => {
      const tmp = { type: 'connector', route: this.app.settings.arrowRoute || 'straight', a: { ...from }, b: { ...to }, heads, stroke: '#0078d4', lineWidth: 2.5 };
      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.z, cam.z);
      ctx.globalAlpha = 0.9;
      drawConnector(ctx, tmp);
      ctx.restore();
    };
    if (a && a.type === 'connectDraw') {
      outline(a.from);
      outline(a.target);
      ghostArrow(a.from, a.target ? { ...a.target, x: a.cur.x, y: a.cur.y } : { x: a.cur.x, y: a.cur.y });
    }
    if (a && a.type === 'connEnd') outline(a.target);
    // the dots a new arrow can be pulled out of
    if (!a) {
      const d = this.arrowDots();
      if (d) {
        ctx.save();
        for (const [side, p] of Object.entries(d.dots)) {
          const q = cam.toScreen(p.x, p.y);
          const hot = side === this._hotDot;
          ctx.beginPath();
          ctx.arc(q.x, q.y, hot ? 6.5 : 5, 0, Math.PI * 2);
          ctx.fillStyle = hot ? '#0078d4' : '#ffffff';
          ctx.strokeStyle = '#0078d4';
          ctx.lineWidth = 1.5;
          ctx.fill(); ctx.stroke();
        }
        ctx.restore();
      }
    }

    if (a && a.type === 'shapeDraw' && (a.targetStart || a.targetEnd)
        && ['line', 'arrow', 'doubleArrow'].includes(this.app.settings.shapeKind)) {
      // drawn onto something, it will be an arrow that holds on - so show that one
      const kind = this.app.settings.shapeKind;
      outline(a.targetStart);
      outline(a.targetEnd);
      ghostArrow(a.targetStart ? { ...a.targetStart, x: a.start.x, y: a.start.y } : { x: a.start.x, y: a.start.y },
        a.targetEnd ? { ...a.targetEnd, x: a.cur.x, y: a.cur.y } : { x: a.cur.x, y: a.cur.y },
        kind === 'line' ? 'none' : kind === 'doubleArrow' ? 'both' : 'end');
    } else if (a && a.type === 'shapeDraw') {
      const st = this.app.settings;
      const ghost = { type: 'shape', kind: st.shapeKind, stroke: st.shapeStroke, fill: st.shapeFill, lineWidth: st.shapeLineWidth, dash: st.shapeDash };
      const isLinear = ['line', 'arrow', 'doubleArrow'].includes(st.shapeKind);
      let g;
      if (isLinear) g = { x: a.start.x, y: a.start.y, w: a.cur.x - a.start.x, h: a.cur.y - a.start.y };
      else g = normalizeRect(a.start, a.cur, a.shift);
      const p = cam.toScreen(g.x, g.y);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.scale(cam.z, cam.z);
      ctx.translate(-g.x, -g.y);
      ctx.globalAlpha = 0.85;
      drawGhostShape(ctx, { ...ghost, ...g });
      ctx.restore();
    }

    if (a && a.type === 'textDraw') {
      const p0 = cam.toScreen(a.start.x, a.start.y), p1 = cam.toScreen(a.cur.x, a.cur.y);
      ctx.save();
      ctx.strokeStyle = '#0078d4';
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(Math.min(p0.x, p1.x), Math.min(p0.y, p1.y), Math.abs(p1.x - p0.x), Math.abs(p1.y - p0.y));
      ctx.restore();
    }

    // the eraser's ring is not painted here any more: it is its own layer, moved with the pointer (placeRing)

    if (this.ruler.visible) this.drawRuler(ctx);
  }

  /**
   * The eraser's ring, on a layer of its own above the board.
   *
   * It used to be painted into the board canvas, so it could only move as fast as the board could be
   * repainted under it: every frame of a rub had to rub out the old ring and paint the new one along
   * with the ink. As its own layer it is moved by the compositor - like the system cursor - straight
   * from the pointer, and it stays on the pen even on a frame where the ink takes longer.
   */
  ringEl() {
    if (this._ringEl === undefined) {
      // a host with no real page (the Android unit tests) simply has no ring layer
      const doc = typeof document !== 'undefined' ? document : null;
      if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') { this._ringEl = null; return null; }
      let el = doc.getElementById('eraserRing');
      if (!el && this.canvas && this.canvas.parentElement && typeof this.canvas.parentElement.appendChild === 'function') {
        el = doc.createElement('div');
        el.id = 'eraserRing';
        el.hidden = true;
        this.canvas.parentElement.appendChild(el);
      }
      this._ringEl = el || null;
    }
    return this._ringEl;
  }

  placeRing(sp, radius) {
    const el = this.ringEl();
    if (!el || !sp) return;
    this._ringSp = sp;
    const d = Math.max(4, Math.round((radius || this.app.settings.eraserSize / 2) * 2));
    if (this._ringD !== d) { this._ringD = d; el.style.width = d + 'px'; el.style.height = d + 'px'; }
    el.style.transform = 'translate3d(' + (sp.x - d / 2) + 'px,' + (sp.y - d / 2) + 'px,0)';
    if (el.hidden) el.hidden = false;
  }

  hideRing() {
    const el = this._ringEl;
    if (el && !el.hidden) el.hidden = true;
  }

  /*
   * The pen glow, for screen recordings.
   *
   * Zoom and other recorders capture the screen and the MOUSE pointer, drawn
   * where the mouse last was. A pen never moves that, and the pointer Windows
   * shows under a hovering pen is not recorded - so a recording shows ink
   * appearing out of nowhere. A soft light under the pen is part of the page,
   * so every recorder sees it. It is a blur, not a sharp mark: nothing about a
   * faint halo looks late when it trails the hand by a frame, where a nib does.
   * The system pointer is left exactly as it is, so the pen feels the same.
   *
   * It moves on every pen report (pointerrawupdate) and costs only a
   * transform on its own layer - the board is never repainted for it. The
   * eraser - the tool, or a pen turned over - already has its ring, so the
   * glow steps aside for that.
   */
  glowEl() {
    if (this._glowEl === undefined) {
      const doc = typeof document !== 'undefined' ? document : null;
      if (!doc || typeof doc.getElementById !== 'function' || typeof doc.createElement !== 'function') { this._glowEl = null; return null; }
      let el = doc.getElementById('penGlow');
      if (!el && this.canvas && this.canvas.parentElement && typeof this.canvas.parentElement.appendChild === 'function') {
        el = doc.createElement('div');
        el.id = 'penGlow';
        el.hidden = true;
        this.canvas.parentElement.appendChild(el);
      }
      this._glowEl = el || null;
    }
    return this._glowEl;
  }

  followGlow(e, sp = null) {
    if (this.app.settings.recordPointer !== true) { this.hideGlow(); return; }
    if ((e.buttons & 32) || this.tool === 'eraser') { this.hideGlow(); return; }
    const el = this.glowEl();
    if (!el) return;
    const p = sp || this.surface.screenPoint(e);
    el.style.transform = 'translate3d(' + Math.round(p.x) + 'px,' + Math.round(p.y) + 'px,0)';
    if (el.hidden) el.hidden = false;
  }

  hideGlow() {
    const el = this._glowEl;
    if (el && !el.hidden) el.hidden = true;
  }

  drawEraserRing(ctx, sp, radius) {
    const r = radius || this.app.settings.eraserSize / 2;
    ctx.save();
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.strokeStyle = '#605e5c';
    ctx.lineWidth = 1.5;
    ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  drawRuler(ctx) {
    if (this.rulerIsTriangle) return this.drawTriangle(ctx);
    if (this.rulerIsProtractor) return this.drawProtractor(ctx);
    const { c, len, thick, angle } = this.rulerRect();
    const op = rulerOpacity(this.app.settings);
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(angle);
    // Slightly see-through, the way a plastic ruler is. Nothing can be drawn
    // underneath it any more (see underThePlastic), so there is nothing hiding
    // down there that needs covering up.
    const g = ctx.createLinearGradient(0, 0, 0, thick);
    g.addColorStop(0, `rgba(255,255,255,${op})`);
    g.addColorStop(1, `rgba(233,231,229,${op})`);
    ctx.fillStyle = g;
    ctx.strokeStyle = 'rgba(0,0,0,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(-len / 2, 0, len, thick, 3); else ctx.rect(-len / 2, 0, len, thick);
    ctx.fill(); ctx.stroke();

    // tick marks every 10 world px
    const z = this.surface.cam.z;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.font = '9px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const stepWorld = 10;
    const stepPx = stepWorld * z;
    this.rulerTicks = null;
    if (stepPx > 3) {
      const n = Math.floor(len / 2 / stepPx);
      /*
       * Marks all the way along, however far it was stretched - but only the ones on the
       * screen are drawn. A ruler stretched across a whole smart board, zoomed in, has
       * thousands of marks, and drawing them all every frame would cost the pen its
       * smoothness for marks nobody can see. Where the screen's corners land along the
       * ruler gives the range to draw, plus one mark either side.
       */
      let lo = -n, hi = n;
      const W = this.surface.width, H = this.surface.height;
      if (W > 0 && H > 0) {
        const ca = Math.cos(angle), sa = Math.sin(angle);
        const al = [[0, 0], [W, 0], [0, H], [W, H]].map(([x, y]) => (x - c.x) * ca + (y - c.y) * sa);
        lo = Math.max(-n, Math.floor(Math.min(...al) / stepPx) - 1);
        hi = Math.min(n, Math.ceil(Math.max(...al) / stepPx) + 1);
      }
      this.rulerTicks = { lo, hi, n, stepPx };
      const cg = this.coarsePointer, kbi = Interaction.ROTATE_KNOB.inset;
      const busy = [-len / 2 + kbi, -len / 2 + Interaction.MENU_AT, -len / 2 + Interaction.MENU_AT + Interaction.closeGap(cg),
        len / 2 - Interaction.stretchAt(cg), len / 2 - kbi];
      const crowded = thick / 2 - (cg ? 15 : 12) < 26;   // the top of a button reaches the numbers' line
      for (let i = lo; i <= hi; i++) {
        const x = i * stepPx;
        const major = i % 10 === 0, mid = i % 5 === 0;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, major ? 13 : mid ? 9 : 5);
        ctx.stroke();
        // zoomed out, the ruler gets thinner and its buttons climb up into the numbers: a number
        // that would sit under a button or a knob is then left off (the mark itself stays)
        if (major && stepPx > 6 && !(crowded && busy.some((b) => Math.abs(x - b) < 20))) ctx.fillText(String(Math.abs(i * stepWorld)), x, 24);
      }
    }
    // The angle sits in the middle, where the eye already is when lining the
    // ruler up: on the move grip, below its three lines and well clear of the
    // centre tick's own label above them.
    ctx.fillStyle = 'rgba(0,0,0,0.8)';
    ctx.font = 'bold 13px system-ui, sans-serif';
    ctx.fillText(this.rulerReadout(angle), 0, thick - 10);
    this.rulerReadoutAt = { u: 0, v: thick - 10, text: this.rulerReadout(angle) };
    drawMenuButton(ctx, -len / 2 + Interaction.MENU_AT, thick / 2, this.coarsePointer);
    drawCloseButton(ctx, -len / 2 + Interaction.MENU_AT + Interaction.closeGap(this.coarsePointer), thick / 2, this.coarsePointer);
    const kb = Interaction.ROTATE_KNOB;
    const kr = this.coarsePointer ? kb.r + 3 : kb.r;
    for (const end of [1, -1]) {
      ctx.beginPath();
      ctx.arc(end * (len / 2 - kb.inset), thick / 2, kr, 0, Math.PI * 2);
      ctx.fillStyle = '#0078d4';
      ctx.fill();
      // A white ring so the knob reads as a knob and not as a stray dot.
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
    drawStretchHandle(ctx, len / 2 - Interaction.stretchAt(this.coarsePointer), thick / 2, kr + 2);

    // The move grip. Three lines, the way every drag handle has looked for
    // thirty years, so nobody has to be told what it is.
    const gr = Interaction.MOVE_GRIP;
    ctx.fillStyle = 'rgba(0,0,0,0.06)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(-gr.halfLen, 2, gr.halfLen * 2, thick - 4, 3);
    else ctx.rect(-gr.halfLen, 2, gr.halfLen * 2, thick - 4);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.42)';
    ctx.lineWidth = 1.6;
    for (const dx2 of [-7, 0, 7]) {
      ctx.beginPath();
      ctx.moveTo(dx2, thick / 2 - 9);
      ctx.lineTo(dx2, thick / 2 + 9);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** A set square: the plastic, its edges, millimetre-style ticks on both straight sides, its corners' angles, and its controls. */
  drawTriangle(ctx) {
    const { c, angle } = this.rulerRect();
    const z = this.surface.cam.z, op = rulerOpacity(this.app.settings);
    const P = this.triCorners().map((q) => ({ u: q.u * z, v: q.v * z }));
    const C = this.triControls();
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(angle);
    ctx.beginPath(); ctx.moveTo(P[0].u, P[0].v); ctx.lineTo(P[1].u, P[1].v); ctx.lineTo(P[2].u, P[2].v); ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, 0, P[2].v);
    g.addColorStop(0, `rgba(255,255,255,${op})`); g.addColorStop(1, `rgba(233,231,229,${op})`);
    ctx.fillStyle = g; ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.stroke();
    // ticks every 10 world px along the base and down the upright side, from the right angle
    const stepPx = 10 * z;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.font = '9px system-ui, sans-serif'; ctx.textAlign = 'center';
    if (stepPx > 3) {
      const base = P[1].u - P[0].u, up = P[2].v;
      for (let i = 0; i * stepPx <= base - 8; i++) {
        const x = P[0].u + i * stepPx, major = i % 10 === 0, mid = i % 5 === 0;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, major ? 13 : mid ? 9 : 5); ctx.stroke();
        if (major && i && stepPx > 6) ctx.fillText(String(i * 10), x, 24);
      }
      ctx.textAlign = 'left';
      for (let i = 1; i * stepPx <= up - 8; i++) {
        const y = i * stepPx, major = i % 10 === 0, mid = i % 5 === 0;
        ctx.beginPath(); ctx.moveTo(P[0].u, y); ctx.lineTo(P[0].u + (major ? 13 : mid ? 9 : 5), y); ctx.stroke();
        if (major && stepPx > 6) ctx.fillText(String(i * 10), P[0].u + 16, y + 3);
      }
    }
    // each corner's angle, small and grey, just inside it
    const narrow = this.ruler.kind === 'set60' ? ['30°', '60°'] : ['45°', '45°'];
    ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right'; ctx.fillText(narrow[0], P[1].u - 30, 32);
    ctx.textAlign = 'left'; ctx.fillText(narrow[1], P[0].u + 30, P[2].v - 34);
    ctx.fillText('90°', P[0].u + 30, 40);
    // the angle readout under the move grip
    ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.font = '11px system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(this.rulerReadout(angle), C.readout.u, C.readout.v + 4);
    // the turning knobs, the move grip and the settings button, as on the ruler
    const kb = Interaction.ROTATE_KNOB, kr = this.coarsePointer ? kb.r + 3 : kb.r;
    for (const k of C.knobs) {
      ctx.beginPath(); ctx.arc(k.u, k.v, kr, 0, Math.PI * 2);
      ctx.fillStyle = '#0078d4'; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.6; ctx.stroke();
    }
    ctx.fillStyle = 'rgba(0,0,0,0.06)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(C.grip.u - 34, C.grip.v - 16, 68, 32, 3); else ctx.rect(C.grip.u - 34, C.grip.v - 16, 68, 32);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.42)'; ctx.lineWidth = 1.6;
    for (const dx2 of [-7, 0, 7]) { ctx.beginPath(); ctx.moveTo(C.grip.u + dx2, C.grip.v - 9); ctx.lineTo(C.grip.u + dx2, C.grip.v + 9); ctx.stroke(); }
    drawMenuButton(ctx, C.menu.u, C.menu.v, this.coarsePointer);
    drawCloseButton(ctx, C.close.u, C.close.v, this.coarsePointer);
    ctx.restore();
  }

  /**
   * The protractor: the plastic, a tick for every degree, the two printed
   * scales, the centre crosshair, the measuring arm with the two angles it makes
   * with the straight edge, and its controls.
   *
   * Every mark is placed from the same protAt() the pen snaps with, so what is
   * printed and what is drawn can never disagree. The labels actually printed
   * are kept in protLabels, which is what the tests read back.
   */
  drawProtractor(ctx) {
    const { c, angle } = this.rulerRect();
    const op = rulerOpacity(this.app.settings);
    const { armDeg, arm } = this.protGeom();
    const C = this.protControls(), Rz = C.Rz, at = Interaction.protAt;
    const BLUE = '#0063b1', DARK = 'rgba(0,0,0,0.78)';
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(angle);
    // the plastic
    ctx.beginPath(); ctx.arc(0, 0, Rz, Math.PI, Math.PI * 2); ctx.closePath();
    const g = ctx.createLinearGradient(0, -Rz, 0, 0);
    g.addColorStop(0, `rgba(255,255,255,${op})`); g.addColorStop(1, `rgba(233,231,229,${op})`);
    ctx.fillStyle = g; ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.stroke();
    // a tick for every degree (every 5° when the protractor is too small for that), longer at 5° and 10°
    const perDeg = (Rz * Math.PI) / 180, every = perDeg >= 2.2 ? 1 : 5;
    ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    for (let d = 0; d <= 180; d += every) {
      const len = d % 10 === 0 ? 15 : d % 5 === 0 ? 10 : 6, th = (d * Math.PI) / 180;
      const p0 = at(th, Rz), p1 = at(th, Rz - len);
      ctx.lineWidth = d % 10 === 0 ? 1.2 : 0.9;
      ctx.beginPath(); ctx.moveTo(p0.u, p0.v); ctx.lineTo(p1.u, p1.v); ctx.stroke();
    }
    // the two scales: outer (dark) counts from the left end, inner (blue) from the right end
    const labels = [];
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const font = (Rz < 230 ? 9 : 10) + 'px system-ui, sans-serif';
    const ring = (rho, colour, value, name) => {
      ctx.fillStyle = colour; ctx.font = font;
      for (let d = 0; d <= 180; d += 10) {
        const th = (d * Math.PI) / 180, p = at(th, rho), text = String(value(d));
        // Each number stands on its own mark, turned to face out from the centre. The two at
        // the ends would then lie across the straight edge, so they stand level just above it,
        // still centred over their mark.
        if (d === 0 || d === 180) ctx.fillText(text, p.u, -7);
        else { ctx.save(); ctx.translate(p.u, p.v); ctx.rotate(Math.PI / 2 - th); ctx.fillText(text, 0, 0); ctx.restore(); }
        labels.push({ ring: name, mark: d, text, u: p.u / Rz, v: (d === 0 || d === 180 ? 0 : p.v) / Rz });
      }
    };
    ring(Rz - 25, DARK, (d) => 180 - d, 'outer');
    ring(Rz - 41, BLUE, (d) => d, 'inner');
    this.protLabels = labels;
    // the measuring arm and the two angles it makes with the straight edge
    const tip = at(arm, Rz + Interaction.PROT_ARM_EXT);
    ctx.strokeStyle = '#d13438'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(tip.u, tip.v); ctx.stroke();
    const wedge = (from, to, colour, value) => {
      ctx.strokeStyle = colour; ctx.lineWidth = 1.2;
      if (to > from) { ctx.beginPath(); ctx.arc(0, 0, 26, -to, -from); ctx.stroke(); }
      const w = to - from, rho = Math.max(46, Math.min(Rz * 0.28, w > 0 ? 12 / Math.sin(w / 2) : Infinity));
      const lift = Math.asin(Math.min(1, 9 / rho));
      const th = Math.min(Math.PI - lift, Math.max(lift, (from + to) / 2));
      const p = at(th, rho);
      ctx.fillStyle = colour; ctx.font = 'bold 12px system-ui, sans-serif';
      ctx.fillText(value + '°', p.u, p.v);
    };
    wedge(0, arm, BLUE, armDeg);
    wedge(arm, Math.PI, DARK, 180 - armDeg);
    this.protReading = { inner: armDeg, outer: 180 - armDeg };
    // the centre: a small ring with a cross through it, on the straight edge
    ctx.strokeStyle = 'rgba(0,0,0,0.85)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(0, 0, 4, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-10, 0); ctx.lineTo(10, 0); ctx.moveTo(0, 0); ctx.lineTo(0, -10); ctx.stroke();
    // the arm's knob, just past the curve
    const kb = Interaction.ROTATE_KNOB, kr = this.coarsePointer ? kb.r + 3 : kb.r;
    ctx.beginPath(); ctx.arc(C.armKnob.u, C.armKnob.v, kr, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff'; ctx.fill();
    ctx.strokeStyle = '#d13438'; ctx.lineWidth = 2.4; ctx.stroke();
    // turning knobs, move grip, the protractor's own tilt and the settings button, as on the ruler
    for (const k of C.knobs) {
      ctx.beginPath(); ctx.arc(k.u, k.v, kr, 0, Math.PI * 2);
      ctx.fillStyle = '#0078d4'; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 1.6; ctx.stroke();
    }
    ctx.fillStyle = 'rgba(0,0,0,0.06)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(C.grip.u - 34, C.grip.v - 16, 68, 32, 3); else ctx.rect(C.grip.u - 34, C.grip.v - 16, 68, 32);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.42)'; ctx.lineWidth = 1.6;
    for (const dx2 of [-7, 0, 7]) { ctx.beginPath(); ctx.moveTo(C.grip.u + dx2, C.grip.v - 9); ctx.lineTo(C.grip.u + dx2, C.grip.v + 9); ctx.stroke(); }
    // The protractor's own tilt shows only while it is being turned: a second angle sitting
    // beside the measurement all the time would be one number too many to read off it.
    if (this.action && this.action.type === 'rulerRotate') {
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.font = '11px system-ui, sans-serif';
      ctx.fillText(this.rulerReadout(angle), C.readout.u, C.readout.v);
    }
    ctx.textBaseline = 'alphabetic';
    drawMenuButton(ctx, C.menu.u, C.menu.v, this.coarsePointer);
    drawCloseButton(ctx, C.close.u, C.close.v, this.coarsePointer);
    ctx.restore();
  }
}

function drawGhostShape(ctx, o) { drawShape(ctx, o); }

/** The ruler's stretch handle: a white dot ringed in blue with a two-way arrow, so it never reads as one of the solid blue turning knobs. */
function drawStretchHandle(ctx, x, y, r) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#0078d4';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  const w = r * 0.62, hd = r * 0.32;
  ctx.beginPath();
  ctx.moveTo(x - w, y); ctx.lineTo(x + w, y);
  ctx.moveTo(x - w + hd, y - hd); ctx.lineTo(x - w, y); ctx.lineTo(x - w + hd, y + hd);
  ctx.moveTo(x + w - hd, y - hd); ctx.lineTo(x + w, y); ctx.lineTo(x + w - hd, y + hd);
  ctx.lineWidth = 1.5;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();
}

/** How solid the ruler's plastic is: 0.3 (mostly see-through) to 1, from Settings; 0.92 as it always was. */
function rulerOpacity(settings) {
  const v = Number(settings && settings.rulerOpacity);
  return Number.isFinite(v) ? Math.min(1, Math.max(0.3, v)) : 0.92;
}

/** The ruler's settings button: a small round button with three dots. */
/** The ✕ that puts the ruler away: the same round white button as ⋯, so the two read as a pair. */
function drawCloseButton(ctx, x, y, coarse) {
  const r = coarse ? 12 : 9, k = r * 0.38;
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.95)'; ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.stroke();
  ctx.strokeStyle = 'rgba(0,0,0,0.72)'; ctx.lineWidth = Math.max(1.4, r * 0.16); ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x - k, y - k); ctx.lineTo(x + k, y + k); ctx.moveTo(x + k, y - k); ctx.lineTo(x - k, y + k); ctx.stroke();
  ctx.restore();
}

function drawMenuButton(ctx, x, y, coarse) {
  const r = coarse ? 12 : 9;
  ctx.save();
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.95)'; ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.35)'; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = 'rgba(0,0,0,0.7)';
  for (const dx of [-r * 0.42, 0, r * 0.42]) { ctx.beginPath(); ctx.arc(x + dx, y, Math.max(1.3, r * 0.13), 0, Math.PI * 2); ctx.fill(); }
  ctx.restore();
}
