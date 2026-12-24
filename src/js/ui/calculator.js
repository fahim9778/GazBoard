// The calculator: a small card over the board, like the class timer.
//
// Work a sum out in front of the class and tap the answer: "12 × 8 = 96" goes on
// the board as ordinary text, next to the card, and the pen stays in your hand.
// The card itself belongs to the lesson, not to the board: never saved into it,
// exported or sent, and it stays put when you switch boards. Where it sits, how
// big it is, which keys it shows and degrees or radians are remembered.
//
// The arithmetic is core/calc.js. This file is keys, what they do to the sum
// being typed, and where the card goes.

import { h } from './popover.js';
import { icon } from './icons.js';
import { t } from '../i18n.js';
import { ClassTimer, MIN_SCALE, MAX_SCALE } from './timer.js';
import { evaluate, format, spell, OPENERS } from '../core/calc.js';

const OPS = ['+', '−', '×', '÷', '^'];
const AFTER = ['!', '²', '%'];                  // written after a number
const LONGEST = 80;                             // keys in one sum: plenty, and it always fits the card's line

const BASIC = [
  ['C', 'clear'], ['( )', 'brackets'], ['%', 'key'], ['÷', 'op'],
  ['7'], ['8'], ['9'], ['×', 'op'],
  ['4'], ['5'], ['6'], ['−', 'op'],
  ['1'], ['2'], ['3'], ['+', 'op'],
  ['0'], ['.'], ['⌫', 'back'], ['=', 'equals']
];
const MORE = [
  ['sin', 'sin('], ['cos', 'cos('], ['tan', 'tan('],
  ['sin⁻¹', 'sin⁻¹('], ['cos⁻¹', 'cos⁻¹('], ['tan⁻¹', 'tan⁻¹('],
  ['x²', '²'], ['xʸ', '^'], ['√', '√('],
  ['ln', 'ln('], ['log', 'log('], ['n!', '!'],
  ['π', 'π'], ['e', 'e'], ['DEG', 'angle']
];

export class Calculator {
  /**
   * @param {HTMLElement} host  what it floats over (the stage)
   * @param {object} opts
   * @param {{box, more, rad}} [opts.saved]  how it was left
   * @param {(state) => void} [opts.onSave]  told when the place, the size or the keys change
   * @param {(text, card) => boolean} [opts.onPut]  put this on the board
   */
  constructor(host, opts = {}) {
    this.host = host;
    const s = opts.saved || {};
    this.box = { x: 0, y: 70, scale: 1, ...(s.box || {}), placed: !!s.box };
    this.more = !!s.more;
    this.rad = !!s.rad;
    this.onSave = opts.onSave || null;
    this.onPut = opts.onPut || null;
    this.keys = [];
    this.done = null;               // { keys, value } once = has been pressed
    this.error = '';
    this.el = null;
  }

  get visible() { return !!this.el; }
  toggle() { if (this.el) this.close(); else this.open(); }
  save() { this.onSave?.({ box: { x: this.box.x, y: this.box.y, scale: this.box.scale }, more: this.more, rad: this.rad }); }
  onPlace(box) { this.box = { ...box, placed: true }; this.save(); }

  open() {
    if (this.el) return;
    this.el = h('div', { id: 'calculator', role: 'dialog', 'aria-label': t('Calculator'), tabindex: '-1' });
    this.host.appendChild(this.el);
    ClassTimer.prototype.wireMoving.call(this, this.el);
    this.wireKeys();
    this.build();
    if (!this.box.placed) {
      // the first time: the right-hand side, clear of the class timer's corner and the hints
      this.box.x = Math.max(8, (this.host.clientWidth || window.innerWidth) - this.el.offsetWidth - 24);
      // on a phone it sits low, so the answers have the board above it
      const hh = this.host.clientHeight || window.innerHeight;
      this.box.y = (this.host.clientWidth || window.innerWidth) <= 480 ? Math.max(70, hh - this.el.offsetHeight - 100) : 70;
    }
    this.fit();
    this.place();
    this.el.focus({ preventScroll: true });
  }

  close() {
    if (!this.el) return;
    this._endDrag?.();
    this.off?.();
    this.el.remove();
    this.el = null;
  }

  /** A small window gets a small card: every key on screen, whatever size it was left at. */
  fit() {
    const hh = this.host.clientHeight || window.innerHeight, hw = this.host.clientWidth || window.innerWidth;
    const w = this.el.offsetWidth, tall = this.el.offsetHeight;
    if (!w || !tall) return;
    const s = this.box.scale || 1;
    const room = Math.min((hw - 8) / w, (hh - 8) / tall);
    if (s > room) this.box.scale = Math.max(MIN_SCALE, room);
    const k = this.box.scale;
    this.box.x = Math.max(4, Math.min(this.box.x, hw - w * k - 4));
    this.box.y = Math.max(4, Math.min(this.box.y, hh - tall * k - 4));
  }

  place() {
    const el = this.el;
    if (!el) return;
    const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.box.scale || 1));
    this.box.scale = s;
    el.style.transform = `scale(${s})`;
    el.style.setProperty('--ct-s', String(s));
    const hw = this.host.clientWidth || window.innerWidth, hh = this.host.clientHeight || window.innerHeight;
    const keep = 48;
    this.box.x = Math.min(Math.max(this.box.x, keep - el.offsetWidth * s), Math.max(0, hw - keep));
    this.box.y = Math.min(Math.max(this.box.y, 0), Math.max(0, hh - keep));
    el.style.left = this.box.x + 'px';
    el.style.top = this.box.y + 'px';
  }

  build() {
    const el = this.el;
    el.innerHTML = '';
    el.className = this.more ? 'cc-more' : '';
    const small = (title, ic, fn, cls = '') => h('button', { type: 'button', class: 'ct-btn ' + cls, title, 'aria-label': title, html: ic, onclick: fn });
    const head = h('div', { class: 'cc-head' },
      h('b', {}, t('Calculator')),
      h('button', { type: 'button', class: 'cc-fx' + (this.more ? ' on' : ''), title: this.more ? t('Fewer keys') : t('More keys: powers, roots, angles'), 'aria-label': this.more ? t('Fewer keys') : t('More keys: powers, roots, angles'), 'aria-pressed': String(this.more), onclick: () => this.setMore(!this.more) }, 'ƒx'),
      small(t('Close the calculator'), icon('close', 18), () => this.close(), 'cc-close'));
    this.sumEl = h('div', { class: 'cc-sum', dir: 'ltr' });
    this.ansEl = h('button', { type: 'button', class: 'cc-answer', dir: 'ltr', onclick: () => this.put() }, h('span', { class: 'cc-value' }), h('span', { class: 'cc-put', html: icon('text', 15) }));
    this.hintEl = h('div', { class: 'cc-hint', role: 'status' });
    const key = ([label, act = label], cls) => h('button', { type: 'button', class: 'cc-key ' + cls, 'data-key': act === 'key' || act === 'op' ? label : act, title: this.keyTitle(act), 'aria-label': this.keyTitle(act) || label, onclick: () => this.press(act === 'key' || act === 'op' ? label : act) }, act === 'angle' ? (this.rad ? 'RAD' : 'DEG') : label);
    const pads = h('div', { class: 'cc-pads' },
      this.more ? h('div', { class: 'cc-pad cc-sci', dir: 'ltr' }, ...MORE.map((k) => key(k, k[1] === 'angle' ? 'cc-angle' : 'cc-fn'))) : null,
      h('div', { class: 'cc-pad', dir: 'ltr' }, ...BASIC.map((k) => key(k, { op: 'cc-op', equals: 'cc-eq', clear: 'cc-fn', brackets: 'cc-fn', key: 'cc-fn', back: 'cc-fn' }[k[1]] || 'cc-num'))));
    el.append(head, h('div', { class: 'cc-screen' }, this.sumEl, this.ansEl, this.hintEl), pads, h('span', { class: 'ct-resize', title: t('Drag to make it bigger or smaller') }));
    // a press must not hand the keyboard to one key: then Enter would press that key again instead of =
    el.onmousedown = (e) => { if (e.target instanceof Element && e.target.closest('button')) { e.preventDefault(); el.focus({ preventScroll: true }); } };
    this.show();
  }

  keyTitle(act) {
    return { clear: t('Clear'), back: t('Delete the last key'), equals: t('Work it out'), brackets: t('Brackets'),
      angle: this.rad ? t('Angles are in radians. Tap for degrees') : t('Angles are in degrees. Tap for radians') }[act] || '';
  }

  setMore(on) {
    const right = this.box.x + this.el.offsetWidth * this.box.scale;
    this.more = on;
    this.build();
    // it grows towards the middle of the board: the edge nearer the side stays where it was
    const hw = this.host.clientWidth || window.innerWidth;
    if (right > hw / 2) this.box.x = right - this.el.offsetWidth * this.box.scale;
    this.fit();
    if (hw <= 480) this.box.y = Math.max(4, Math.min(Math.max(70, this.box.y), (this.host.clientHeight || window.innerHeight) - this.el.offsetHeight * this.box.scale - 100));
    this.place(); this.save();
  }

  /* ---- the sum being typed ---- */

  /** What comes before the next key: 'start', 'number' (something is finished) or 'op' (something must follow). */
  before() {
    const k = this.keys[this.keys.length - 1];
    if (k === undefined) return 'start';
    if (typeof k === 'string' && (OPS.includes(k) || OPENERS.includes(k))) return 'op';
    return 'number';
  }
  openBrackets() { let n = 0; for (const k of this.keys) { if (OPENERS.includes(k)) n++; else if (k === ')') n--; } return n; }
  /** The digits of the number being typed. */
  number() { let s = ''; for (let i = this.keys.length - 1; i >= 0 && typeof this.keys[i] === 'string' && /^[0-9.]$/.test(this.keys[i]); i--) s = this.keys[i] + s; return s; }

  press(k) {
    this.error = '';
    if (k === 'angle') { this.rad = !this.rad; this.save(); const again = this.done; if (again) this.work(again.keys); this.build(); return; }
    if (k === 'clear') { this.keys = []; this.done = null; this.show(); return; }
    if (k === 'equals') { this.equals(); return; }
    if (k === 'back') {
      if (this.done) { this.keys = [...this.done.keys]; this.done = null; } // back to the sum, to mend it
      else this.keys.pop();
      this.show(); return;
    }
    if (this.done) {
      // carry on from the answer with an operation; anything else starts a new sum
      const goesOn = OPS.includes(k) || AFTER.includes(k);
      const f = format(this.done.value);
      this.keys = goesOn ? [{ v: this.done.value, s: f.text.includes('×') && k !== '+' && k !== '−' ? `(${f.text})` : f.text }] : [];
      if (goesOn && f.text.startsWith('−') && (k === '^' || AFTER.includes(k))) this.keys[0].s = `(${f.text})`;
      this.done = null;
    }
    if (this.keys.length >= LONGEST) { this.show(); return; }
    if (k === 'brackets') k = this.openBrackets() > 0 && this.before() === 'number' ? ')' : '(';
    const at = this.before(), last = this.keys[this.keys.length - 1];
    if (OPS.includes(k)) {
      if (k === '−') { if (last === '−' && OPS.includes(this.keys[this.keys.length - 2])) { this.show(); return; } if (last === '+' || last === '−') this.keys.pop(); }
      else {
        // changed your mind about the operation: the new one takes its place
        if (at !== 'number') { while (OPS.includes(this.keys[this.keys.length - 1])) this.keys.pop(); if (this.before() !== 'number') { this.show(); return; } }
      }
    } else if (AFTER.includes(k) || k === ')') {
      if (at !== 'number' || (k === ')' && !this.openBrackets())) { this.show(); return; }
    } else if (k === '.') {
      const n = this.number();
      if (n.includes('.')) { this.show(); return; }
      if (!n) this.keys.push('0');
    } else if (/^[0-9]$/.test(k)) {
      if (this.number() === '0') this.keys.pop();          // 05 is 5
    }
    this.keys.push(k);
    this.show();
  }

  work(keys) {
    try { this.done = { keys: [...keys], value: evaluate(keys, { deg: !this.rad }) }; return true; }
    catch (e) { this.done = null; this.keys = [...keys]; this.error = this.why(e.code); return false; }
  }
  equals() {
    if (this.done || !this.keys.length) { this.show(); return; }
    const keys = [...this.keys];
    while (keys.length && OPS.includes(keys[keys.length - 1])) keys.pop();   // "12 +" and =: 12
    if (keys.length) this.work(keys);
    this.show();
  }
  why(code) {
    return { zero: t('You cannot divide by zero'), real: t('That has no real answer'), undefined: t('That is not defined'), log: t('A logarithm needs a number above zero'),
      factorial: t('n! needs a whole number, 0 or more'), big: t('That is too big for this calculator') }[code] || t('That sum is not finished');
  }

  /** What tapping the answer writes: "12 × 8 = 96", or ≈ when it is only close. Null when there is no answer yet. */
  line() {
    let d = this.done;
    if (!d && this.keys.length) { try { d = { keys: this.keys, value: evaluate(this.keys, { deg: !this.rad }) }; } catch { d = null; } }
    if (!d) return null;
    const sum = this.tidy(spell(d.keys, { close: true })), a = format(d.value);
    return sum === a.text ? a.text : `${sum} ${a.same ? '=' : '≈'} ${a.text}`;
  }
  /** As it would be written by hand: √9 with no brackets, and sin(30) says which kind of 30 it is. */
  tidy(text) {
    return text.replace(/√\(([\d.]+)\)/g, '√$1').replace(/(sin|cos|tan)\((−?[\d.]+)\)/g, this.rad ? '$1($2 rad)' : '$1($2°)');
  }

  put() {
    if (!this.done && this.keys.length) this.equals();
    const line = this.line();
    if (!line || this.error) return false;
    const ok = this.onPut?.(line, this.el.getBoundingClientRect());
    if (ok) { this.el.classList.remove('cc-sent'); void this.el.offsetWidth; this.el.classList.add('cc-sent'); }
    return !!ok;
  }

  show() {
    if (!this.el) return;
    const value = this.ansEl.querySelector('.cc-value');
    let answer = '', live = false;
    if (this.done) { const f = format(this.done.value); answer = (f.same ? '= ' : '≈ ') + f.text; }
    else if (this.keys.length) {
      // the answer so far, faint, while the sum is still being typed - only once there is a sum
      if (this.keys.some((k) => typeof k === 'string' && !/^[0-9.]$/.test(k))) { try { const f = format(evaluate(this.keys, { deg: !this.rad })); answer = (f.same ? '= ' : '≈ ') + f.text; live = true; } catch { /* not a sum yet */ } }
    }
    this.sumEl.textContent = this.done ? this.tidy(spell(this.done.keys, { close: true })) : this.keys.length ? spell(this.keys) : '0';
    value.textContent = this.error ? '' : answer;
    this.ansEl.classList.toggle('live', live);
    this.ansEl.disabled = !!this.error || !this.line();
    this.ansEl.title = t('Tap the answer to put it on the board');
    this.ansEl.setAttribute('aria-label', `${answer}. ${t('Tap the answer to put it on the board')}`);
    this.hintEl.textContent = this.error || (this.done ? t('Tap the answer to put it on the board') : '');
    this.el.classList.toggle('cc-wrong', !!this.error);
    // a long answer shrinks to fit; a long sum keeps its end, where you are typing, in view
    value.style.fontSize = answer.length > 13 ? Math.max(13, Math.floor(28 * 13 / answer.length)) + 'px' : '';
    this.sumEl.scrollLeft = this.sumEl.scrollWidth;
  }

  /* ---- the keyboard ---- */
  wireKeys() {
    const el = this.el;
    const MAP = { '*': '×', x: '×', X: '×', '/': '÷', '-': '−', '+': '+', '^': '^', '!': '!', '%': '%', '(': '(', ')': ')', ',': '.', '.': '.', '=': 'equals', Enter: 'equals', Backspace: 'back', Delete: 'clear' };
    el.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;               // Ctrl+Z and the rest are still the board's
      // moved to a key with Tab: Enter and Space press that key, as on any button
      if ((e.key === 'Enter' || e.key === ' ') && e.target !== el) { e.stopPropagation(); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      const k = /^[0-9]$/.test(e.key) ? e.key : MAP[e.key];
      if (!k) return;
      e.preventDefault(); e.stopPropagation();                       // 2 is a 2 here, not a tool
      this.press(k);
      const b = el.querySelector(`[data-key="${CSS.escape(k)}"]`);
      if (b) { b.classList.add('down'); setTimeout(() => b.classList.remove('down'), 110); }
    });
    // back to the board: the keys are the board's again
    const away = (e) => { if (this.el && !this.el.contains(e.target) && this.el.contains(document.activeElement)) document.activeElement.blur(); };
    document.addEventListener('pointerdown', away, { capture: true, passive: true });
    this.off = () => document.removeEventListener('pointerdown', away, { capture: true });
  }
}
