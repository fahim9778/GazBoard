/*
 * A New Year surprise.
 *
 * The first time GazBoard is open in a new year - at midnight itself, if somebody is still up and
 * writing nothing - a pen writes Happy New Year across the screen and ink fireworks go up in the
 * colours of the pens. Once a year, a few seconds, and it is gone the instant a pen, a finger or a key
 * comes down: nobody's lesson waits for it. It is drawn on a sheet of its own over the board, so it is
 * never on a board, in a picture, in Replay or in undo. For the first week the greeting on an empty
 * board says Happy New Year too.
 *
 * It goes by the clock of the device, needs no network, and asks nothing. Where the system says to keep
 * movement down, the words appear and fade and nothing flies.
 */
import { t, currentLanguage, direction } from '../i18n.js';
import { faceOf, isDarkBoard } from '../core/render.js';
import { yearText } from '../core/yearplan.js';

const PENS_LIGHT = ['#e81224', '#0078d4', '#107c10', '#ff8c00', '#8764b8', '#e3008c'];
const PENS_DARK = ['#ff5c6c', '#4cb8ff', '#5fd068', '#ffb340', '#b99aff', '#ff6fc7'];
const LINE_MS = 1900, YEAR_MS = 700, SHOW_MS = 6600, FADE_MS = 700;

/** Is this a day the surprise belongs to? The greeting for a week, the fireworks a little longer. */
export function newYearDay(now = new Date()) {
  const first = now.getMonth() === 0, d = now.getDate();
  return { year: now.getFullYear(), greeting: first && d <= 7, fireworks: first && d <= 10 };
}

/** The fireworks somebody can ask for by typing the word in Find anything, around the New Year. */
export function fireworksSeason(now = new Date()) {
  return newYearDay(now).fireworks || (now.getMonth() === 11 && now.getDate() >= 25);
}

const ease = (k) => 1 - Math.pow(1 - k, 3);

export class NewYear {
  constructor(app) { this.app = app; this.el = null; }

  /** The greeting on an empty board, for today. */
  greet(now = new Date()) {
    const sf = this.app.surface, want = newYearDay(now).greeting ? t('Happy New Year') + ' !!' : 'Happy Inking !!';
    if (sf.greeting && sf.greeting !== want) { sf.greeting = want; sf.invalidate(); }
  }

  /** At start-up, and again at midnight if GazBoard is still open. Resolves once there is nothing (more) to show. */
  async start({ now = () => new Date(), tries = 40, wait = 1500, first = 1200 } = {}) {
    this.greet(now());
    this.waitForMidnight(now);
    const day = newYearDay(now()), s = this.app.settings;
    if (!day.fireworks || s.newYearSeen === day.year) return false;
    await new Promise((r) => setTimeout(r, first));
    // a quiet moment, or not this time: the next time GazBoard opens will do
    for (let i = 0; i < tries && !this.quiet(); i++) await new Promise((r) => setTimeout(r, wait));
    if (!this.quiet() || s.newYearSeen === day.year) return false;
    s.newYearSeen = day.year;
    this.app.noteSettings();
    await this.show(day.year);
    return true;
  }

  /** Only on the last day of the year: a look every half minute, as a sleeping computer loses a long timer. */
  waitForMidnight(now) {
    clearInterval(this.watch);
    const d = now();
    if (d.getMonth() !== 11 || d.getDate() !== 31) return;
    this.watch = setInterval(() => { if (now().getMonth() === 0) { clearInterval(this.watch); this.start({ now, first: 0 }).catch(() => {}); } }, 30000);
  }

  quiet() { return this.app.news.quiet() && !this.app.lessonRec?.busy && !this.app.finder?.visible && !document.hidden; }

  /** Play it now. Resolves when it is over, or was sent away. */
  show(year) {
    this.stop();
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const el = this.el = document.createElement('canvas');
    el.id = 'newYear'; el.setAttribute('role', 'img'); el.setAttribute('aria-label', `${t('Happy New Year')} ${yearText(year)}`);
    el.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:390;pointer-events:none';
    document.body.appendChild(el);
    // the greeting on an empty board makes room for it
    const sf = this.app.surface, greeting = sf.greeting;
    sf.greeting = null; sf.invalidate();
    const W = innerWidth, H = innerHeight, dpr = Math.min(devicePixelRatio || 1, 1.5);
    el.width = Math.round(W * dpr); el.height = Math.round(H * dpr);
    const g = el.getContext('2d');
    g.scale(dpr, dpr);
    const dark = isDarkBoard();
    const scene = this.scene(g, W, H, year, dark);
    return new Promise((resolve) => {
      const away = () => this.stop();
      const list = ['pointerdown', 'keydown', 'wheel'];
      for (const n of list) addEventListener(n, away, { capture: true, passive: true });
      this.done = () => { if (sf.greeting === null) { sf.greeting = greeting; sf.invalidate(); } for (const n of list) removeEventListener(n, away, { capture: true }); resolve(); };
      let began = 0;
      const frame = (at) => {
        if (this.el !== el) return;
        if (!began) began = at;
        const ms = at - began;
        if (ms >= SHOW_MS) { this.stop(); return; }
        g.clearRect(0, 0, W, H);
        g.globalAlpha = Math.min(1, (SHOW_MS - ms) / FADE_MS) * (still ? Math.min(1, ms / 400) : 1);
        const alpha = g.globalAlpha;
        if (!still) scene.sky(ms, alpha);
        g.globalAlpha = alpha;
        scene.words(still ? 1e6 : ms);
        this.frames = (this.frames || 0) + 1;
        this.raf = requestAnimationFrame(frame);
      };
      this.frames = 0;
      this.raf = requestAnimationFrame(frame);
    });
  }

  stop() {
    const el = this.el;
    if (!el) return;
    this.el = null;
    cancelAnimationFrame(this.raf);
    el.remove();
    const done = this.done; this.done = null;
    done?.();
  }

  /** Everything that is drawn, worked out once: only positions change from frame to frame. */
  scene(g, W, H, year, dark) {
    const pens = dark ? PENS_DARK : PENS_LIGHT, paper = dark ? '#1f1f1f' : '#ffffff', ink = dark ? '#f3f3f3' : '#201f1e';
    const face = faceOf('marker'), line = t('Happy New Year'), digits = [...yearText(year)], rtl = direction() === 'rtl';
    let size = Math.min(96, H * 0.17);
    g.font = `700 ${size}px ${face}`;
    const fit = (W * 0.86) / g.measureText(line).width;
    if (fit < 1) size *= fit;
    const big = Math.min(size * 1.7, H * 0.28);
    g.font = `700 ${size}px ${face}`;
    const lw = g.measureText(line).width;
    g.font = `700 ${big}px ${face}`;
    const dw = digits.map((d) => g.measureText(d).width), yw = dw.reduce((a, b) => a + b, 0);
    const cy = H * 0.44, y1 = cy - big * 0.45, y2 = cy + size * 0.62;

    // the words, written: uncovered from the side the language starts at, with the pen at the edge of them
    const write = (text, font, x, y, w, tall, k, paint) => {
      if (k <= 0) return;
      const edge = w * k;
      g.save();
      g.beginPath();
      if (k < 1) g.rect(rtl && text === line ? x + w - edge : x - 20, y - tall, edge + 20, tall * 2); else g.rect(0, 0, W, H);
      g.clip();
      g.font = font; g.textBaseline = 'middle'; g.textAlign = 'left'; g.lineJoin = 'round';
      paint();
      g.restore();
      if (k < 1) this.pen(g, rtl && text === line ? x + w - edge : x + edge, y + Math.sin(k * 46) * tall * 0.22, tall * 0.6, dark);
    };
    const words = (ms) => {
      const k1 = Math.min(1, ms / LINE_MS), k2 = Math.min(1, Math.max(0, (ms - LINE_MS) / YEAR_MS));
      write(line, `700 ${size}px ${face}`, W / 2 - lw / 2, y1, lw, size, k1, () => {
        g.lineWidth = size * 0.16; g.strokeStyle = paper; g.strokeText(line, W / 2 - lw / 2, y1);
        g.fillStyle = ink; g.fillText(line, W / 2 - lw / 2, y1);
      });
      write('year', `700 ${big}px ${face}`, W / 2 - yw / 2, y2, yw, big, k2, () => {
        let x = W / 2 - yw / 2;
        g.lineWidth = big * 0.12; g.strokeStyle = paper;
        digits.forEach((d, i) => { g.strokeText(d, x, y2); x += dw[i]; });
        x = W / 2 - yw / 2;
        digits.forEach((d, i) => { g.fillStyle = pens[i % pens.length]; g.fillText(d, x, y2); x += dw[i]; });
      });
    };

    // the fireworks: a line of ink goes up, and bursts into short strokes that slow, droop and thin out
    const rand = ((s) => () => { s = (s * 16807) % 2147483647; return s / 2147483647; })(year * 7 + 11);
    const R = Math.min(W, H) * 0.2, spots = [0.16, 0.84, 0.32, 0.7, 0.5, 0.1, 0.9, 0.24, 0.77];
    const shells = spots.map((sx, i) => {
      const color = pens[i % pens.length], other = pens[(i + 2) % pens.length], n = 26;
      return { at: 900 + i * 430, x: W * sx, y: H * (0.13 + rand() * 0.2), r: R * (0.75 + rand() * 0.5), color,
        sparks: Array.from({ length: n }, (_, k) => ({ a: (k / n) * Math.PI * 2 + rand() * 0.16, v: 0.62 + rand() * 0.38, c: k % 3 ? color : other })) };
    });
    const UP = 520, BURST = 1500;
    const sky = (ms, alpha) => {
      g.lineCap = 'round';
      for (const s of shells) {
        const up = (ms - s.at) / UP, k = (ms - s.at - UP) / BURST;
        if (up > 0 && up < 1) {
          const y = H + (s.y - H) * ease(up), tail = H + (s.y - H) * ease(Math.max(0, up - 0.16));
          g.globalAlpha = alpha; g.strokeStyle = s.color; g.lineWidth = 3.5;
          g.beginPath(); g.moveTo(s.x, tail); g.lineTo(s.x, y); g.stroke();
        } else if (k > 0 && k < 1) {
          const out = ease(k), back = ease(Math.max(0, k - 0.13)), drop = s.r * 0.55 * k * k, was = s.r * 0.55 * Math.max(0, k - 0.13) ** 2;
          g.globalAlpha = alpha * Math.min(1, (1 - k) * 2.2);
          g.lineWidth = 1 + 3.6 * (1 - k);
          for (const c of new Set(s.sparks.map((p) => p.c))) {
            g.strokeStyle = c;
            g.beginPath();                      // one path for each colour: a handful of strokes a frame, not hundreds
            for (const p of s.sparks) {
              if (p.c !== c) continue;
              const vx = Math.cos(p.a) * s.r * p.v, vy = Math.sin(p.a) * s.r * p.v;
              g.moveTo(s.x + vx * back, s.y + vy * back + was); g.lineTo(s.x + vx * out, s.y + vy * out + drop);
            }
            g.stroke();
          }
        }
      }
    };
    return { words, sky };
  }

  /** The pen that writes it, its nib at x, y. */
  pen(g, x, y, s, dark) {
    g.save();
    g.translate(x, y); g.rotate(Math.PI / 4); g.lineJoin = 'round';
    g.strokeStyle = dark ? '#f3f3f3' : '#201f1e'; g.lineWidth = Math.max(1.5, s * 0.035);
    const w = s * 0.13, body = (a, b, c) => { g.beginPath(); a(); g.closePath(); g.fillStyle = b; g.fill(); if (c) g.stroke(); };
    body(() => { g.moveTo(0, 0); g.lineTo(-w, -s * 0.3); g.lineTo(w, -s * 0.3); }, '#ffe9c7', true);
    body(() => { g.rect(-w, -s * 1.25, w * 2, s * 0.95); }, '#ffd23f', true);
    body(() => { g.moveTo(0, 0); g.lineTo(-w * 0.35, -s * 0.105); g.lineTo(w * 0.35, -s * 0.105); }, dark ? '#f3f3f3' : '#201f1e', false);
    g.restore();
  }
}
