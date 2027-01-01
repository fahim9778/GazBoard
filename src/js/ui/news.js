/*
 * What's new: a small card, once, after an update.
 *
 * A few words per feature and nothing more - each line is a button that takes
 * you to it. It never asks for anything and is never in the way: it waits until
 * the board is quiet, goes the moment you start writing, and does not come back
 * (Find anything has it, for later). Somebody who has just installed GazBoard
 * for the first time does not get it: everything is new to them.
 *
 * For a release: put its lines at the top of NEWS, two or three at most, a name
 * of one to three words and a line of six or so.
 */
import { t } from '../i18n.js';
import { h } from './popover.js';
import { icon } from './icons.js';
import { openToolPopover } from './toolbar.js';
import { isNewer } from '../core/version.js';
import { planningFor, yearText } from '../core/yearplan.js';

const STAYS_MS = 25000;
const MOST = 4;

/** The pen in hand, with its menu open: that is where the effects are. */
function penMenu(app) {
  if (app.viewMode) { app.hintViewMode(); return; }
  app.setTool('pen');
  const pen = document.querySelector('#toolbar .pen.active') || document.querySelector('#toolbar .pen');
  if (pen) openToolPopover(app, pen, 'pen');
}

export function newsList(app) {
  return [
    { v: '8.2.0', id: 'glitter', icon: 'pen', title: t('Glitter pen'), text: t('Gold, silver and six more colours'), run: () => penMenu(app) },
    { v: '8.1.0', id: 'planner', icon: 'template', title: t('Planner {year}', { year: yearText(planningFor().year) }), text: t('Year, month and lesson plan'), run: () => app.panels.templates() },
    { v: '8.1.0', id: 'finder', icon: 'search', title: t('Quicker search'), text: t('Remembers what you use most'), run: () => app.finder?.open() },
    { v: '8.0.0', id: 'duo', icon: 'duo', title: 'duoWrite', text: t('Two people, two devices, one board'), when: () => !!app.live?.available, run: () => app.panels.sharing() },
    { v: '8.0.0', id: 'calc', icon: 'calc', title: t('Calculator'), text: t('Tap the answer onto the board'), run: () => app.command('calc.open') },
    { v: '7.2.0', id: 'hold', icon: 'shapes', title: t('Hold to straighten'), text: t('Draw, pause, get a clean shape'), run: () => app.panels.settings() },
    { v: '7.2.0', id: 'templates', icon: 'template', title: t('My templates'), text: t('Start every class from your own board'), run: () => app.panels.templates() },
    { v: '7.2.0', id: 'button', icon: 'pen', title: t('Pen side button'), text: t('Now it does what you choose'), run: () => app.panels.settings() }
  ].filter((x) => !x.when || x.when());
}

export class News {
  constructor(app) { this.app = app; }

  /** What this person has not been told yet, newest first. */
  fresh(version) {
    const seen = this.app.settings.newsSeen || '7.1.99';          // before this card existed: what came since 7.1
    return newsList(this.app).filter((x) => isNewer(x.v, seen) && !isNewer(x.v, version)).slice(0, MOST);
  }

  /** Once, a little after GazBoard has opened. */
  async start({ wait = 2500 } = {}) {
    const app = this.app, s = app.settings;
    const version = (await app.appInfo())?.version;
    if (!version || s.newsSeen === version) return false;
    const list = app.firstRun ? [] : this.fresh(version);
    if (!list.length) { s.newsSeen = version; app.noteSettings(); return false; }
    await new Promise((r) => setTimeout(r, wait));
    // a quiet moment, or not this time: it is still there the next time GazBoard opens
    for (let i = 0; i < 40 && !this.quiet(); i++) await new Promise((r) => setTimeout(r, 1500));
    if (!this.quiet()) return false;
    s.newsSeen = version;
    app.noteSettings();
    this.show(list, version);
    return true;
  }

  quiet() {
    const app = this.app;
    return !app.gestureInFlight() && !app.presenting && !app.viewMode && !app.panels.open && !app.live?.busy && !app.textEditor?.el
      && !document.getElementById('overlay').classList.contains('show') && !document.querySelector('.hint, .popover, .finder');
  }

  /** From Find anything: the latest lines again. */
  async open() { const v = (await this.app.appInfo())?.version || ''; this.show(newsList(this.app).slice(0, MOST), v, { stay: true }); }

  show(list, version, { stay = false } = {}) {
    this.close(true);
    const short = String(version).replace(/^(\d+\.\d+).*/, '$1');
    const el = this.el = h('div', { id: 'newsCard', role: 'status' },
      h('div', { class: 'news-head' }, h('b', {}, t('New in GazBoard {version}', { version: short })),
        h('button', { type: 'button', class: 'news-x', 'aria-label': t('Close'), title: t('Close'), html: icon('close', 14), onclick: () => this.close() })),
      ...list.map((x, i) => h('button', { type: 'button', class: 'news-row', 'data-news': x.id, style: `--i:${i}`, onclick: () => { this.close(); x.run(); } },
        h('span', { class: 'news-icon', html: icon(x.icon, 19) }),
        h('span', { class: 'news-words' }, h('b', {}, x.title), h('span', {}, x.text)))));
    document.body.appendChild(el);
    // writing comes first: the pen going down takes it away, and the stroke is not disturbed
    const down = (e) => { if (!el.contains(e.target)) this.close(); };
    document.addEventListener('pointerdown', down, { capture: true, passive: true });
    this.off = () => document.removeEventListener('pointerdown', down, { capture: true });
    if (!stay) this.timer = setTimeout(() => { if (!el.matches(':hover')) this.close(); else el.addEventListener('pointerleave', () => this.close(), { once: true }); }, STAYS_MS);
  }

  close(now = false) {
    const el = this.el;
    if (!el) return;
    this.el = null;
    clearTimeout(this.timer);
    this.off?.();
    el.classList.add('go');
    if (now) el.remove(); else setTimeout(() => el.remove(), 220);
  }
}
