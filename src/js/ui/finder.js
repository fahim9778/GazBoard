// Find anything (Ctrl+K), and the light bulb of tips in the top bar.
//
// GazBoard does a great deal that nobody finds: Replay, View mode, the spotlight, answer covers,
// handwriting to text. Two small doors lead to all of it.
//
//   - Find anything: one box. Type "ruler", "dark", "replay" or the name of a board and Enter does
//     it. It knows every command the menus know, in the language the app is in, plus a few plain
//     English words for each (so "erase" finds the eraser and "clock" the class timer). What
//     somebody uses here again and again comes first, before anything is typed.
//   - Did you know?: a light bulb beside Settings. Each press shows one tip about something GazBoard
//     can do, with a button to try it there and then. It never opens by itself; a small dot says
//     there is a tip not seen yet. Settings can take the bulb away.
//
// Nothing here changes a board. Every action is one the menus already offer, run the same way.

import { t } from '../i18n.js';
import { h, openPopover, closePopover } from './popover.js';
import { icon } from './icons.js';
import { scoreBoard } from './boardpicker.js';
import { phoneAvailable } from './phonecard.js';
import { lessonAvailable } from '../lesson.js';
import { voiceAvailable } from './voice.js';
import { fireworksSeason } from './newyear.js';

/* ---------------- what can be found ---------------- */

/**
 * Everything Find anything can do. `words` are extra English words that find it; the label is
 * searched in the language on screen. `show` leaves out what this device cannot do.
 */
export function findActions(app) {
  const cmd = (id) => () => app.command(id);
  const tool = (id) => () => app.setTool(id);
  const A = [
    // tools
    { id: 'tool.select', label: t('Select'), words: 'select pick move arrow pointer', icon: 'select', key: 'V', run: tool('select') },
    { id: 'tool.lasso', label: t('Lasso select'), words: 'lasso loop circle select', icon: 'lasso', key: 'L', run: tool('lasso') },
    { id: 'tool.pen', label: t('Pen (last colour used)'), words: 'pen ink write draw marker', icon: 'pen', key: 'P', run: tool('pen') },
    { id: 'tool.highlighter', label: t('Highlighter'), words: 'highlighter highlight marker', icon: 'highlighter', key: 'H', run: tool('highlighter') },
    { id: 'tool.eraser', label: t('Eraser'), words: 'eraser erase rub out remove', icon: 'eraser', key: 'E', run: tool('eraser') },
    { id: 'tool.laser', label: t('Laser pointer'), words: 'laser pointer point red dot', icon: 'laser', key: 'X', run: tool('laser') },
    { id: 'tool.pan', label: t('Pan the canvas'), words: 'pan hand move scroll drag', icon: 'hand', key: 'G', run: tool('pan') },
    { id: 'tool.note', label: t('Sticky note'), words: 'sticky note post it', icon: 'note', key: 'N', run: tool('note') },
    { id: 'tool.text', label: t('Text'), words: 'text type words font', icon: 'text', key: 'T', run: tool('text') },
    { id: 'tool.shape', label: t('Shape'), words: 'shape rectangle circle triangle line arrow box', icon: 'shapes', key: 'S', run: tool('shape') },
    // insert
    { id: 'insert.image', label: t('Image…'), words: 'image picture photo insert', icon: 'image', run: cmd('insert.image') },
    { id: 'insert.phone', label: t('Picture from phone…'), words: 'phone camera photo qr scan', icon: 'phone', run: cmd('insert.phone'), show: () => phoneAvailable() },
    { id: 'insert.document', label: t('Document (Word, PowerPoint, PDF)…'), words: 'document pdf word powerpoint slides import', icon: 'doc', run: cmd('insert.document') },
    { id: 'insert.table', label: t('Table'), words: 'table grid rows columns', icon: 'table', run: cmd('insert.table') },
    { id: 'insert.math', label: t('Maths'), words: 'maths math latex equation formula katex', icon: 'maths', run: cmd('insert.math') },
    { id: 'insert.graph', label: t('Formula graph'), words: 'graph plot function curve axis', icon: 'graph', run: cmd('insert.graph') },
    { id: 'insert.curtain', label: t('Answer cover'), words: 'answer cover hide reveal curtain quiz', icon: 'curtain', run: cmd('insert.curtain') },
    { id: 'insert.voice', label: t('Voice note'), words: 'voice note audio record speak microphone mic sound explain', icon: 'mic', run: cmd('insert.voice'), show: () => voiceAvailable() },
    { id: 'insert.boardlink', label: t('Link to a board…'), words: 'link board mention @', icon: 'link', key: '@', run: cmd('insert.boardlink') },
    { id: 'panel.templates', label: t('Templates…'), words: 'template paper lined staff music graph paper', icon: 'template', run: () => app.panels.templates() },
    { id: 'board.saveTemplate', label: t('Save this board as a template'), words: 'template save own mine reuse starting point', icon: 'template', run: cmd('board.saveTemplate') },
    { id: 'panel.canvas', label: t('Canvas…'), words: 'canvas background colour color grid dots lines paper', icon: 'palette', run: () => app.panels.background() },
    { id: 'view.ruler', label: app.ruler?.visible ? t('Hide ruler') : t('Show ruler'), words: 'ruler protractor set square triangle angle measure straight', icon: 'ruler', key: 'Ctrl+R', run: cmd('ruler') },
    // teaching
    { id: 'view.present', label: t('Present'), words: 'present slideshow full screen projector', icon: 'present', key: 'F5', run: cmd('view.present') },
    { id: 'view.viewMode', label: app.viewMode ? t('Leave View mode') : t('View mode'), words: 'view mode look read only browse', icon: 'eye', key: 'Ctrl+Alt+V', run: cmd('view.viewMode') },
    { id: 'timer.open', label: t('Class timer'), words: 'timer clock countdown stopwatch time', icon: 'timer', run: cmd('timer.open') },
    { id: 'spotlight', label: t('Spotlight'), words: 'spotlight focus torch dim', icon: 'laser', key: 'Ctrl+Alt+S', run: cmd('spotlight') },
    { id: 'calc.open', label: t('Calculator'), words: 'calculator calc sum maths add multiply divide sin root', icon: 'calc', run: cmd('calc.open') },
    { id: 'spinner.open', label: t('Spinner wheel'), words: 'spinner wheel random pick name student lucky', icon: 'spinner', run: cmd('spinner.open') },
    { id: 'lesson.record', label: t('Record a lesson'), words: 'record lesson video voice screen', icon: 'record', key: 'Ctrl+Alt+R', run: cmd('lesson.record'), show: () => lessonAvailable() },
    { id: 'curtain.coverAll', label: t('Cover answers again'), words: 'cover answers again reset curtains', icon: 'curtain', run: cmd('curtain.coverAll') },
    // files
    { id: 'board.new', label: t('New board'), words: 'new board blank fresh create', icon: 'plus', key: 'Ctrl+N', run: cmd('board.new') },
    { id: 'panel.boards', label: t('My boards'), words: 'my boards folders open list library', icon: 'board', run: () => app.panels.boards() },
    { id: 'panel.bin', label: t('Bin'), words: 'bin trash deleted restore recycle', icon: 'trash', run: () => openBin(app) },
    { id: 'board.open', label: t('Open board…'), words: 'open board file load', icon: 'board', key: 'Ctrl+O', run: cmd('board.open') },
    { id: 'board.save', label: t('Save a copy…'), words: 'save copy file gazboard download', icon: 'doc', key: 'Ctrl+S', run: cmd('board.save') },
    { id: 'export.png', label: t('Export as PNG…'), words: 'export png picture image', icon: 'export', run: cmd('export.png') },
    { id: 'export.pdf', label: t('Export as PDF…'), words: 'export pdf document', icon: 'doc', run: cmd('export.pdf') },
    { id: 'export.svg', label: t('Export as SVG…'), words: 'export svg vector', icon: 'export', run: cmd('export.svg') },
    { id: 'board.print', label: t('Print…'), words: 'print printer paper', icon: 'doc', key: 'Ctrl+P', run: cmd('board.print'), show: () => app.canPrint() },
    { id: 'board.replay', label: t('Replay how this board was drawn…'), words: 'replay video playback animation timelapse', icon: 'play', run: cmd('board.replay') },
    { id: 'boards.backup', label: t('Back up all my boards…'), words: 'backup back up zip all boards safe', icon: 'folder', run: cmd('boards.backup') },
    { id: 'boards.restore', label: t('Restore from a backup…'), words: 'restore backup zip', icon: 'folderMove', run: cmd('boards.restore') },
    // edit and view
    { id: 'edit.undo', label: t('Undo'), words: 'undo back', icon: 'undo', key: 'Ctrl+Z', run: cmd('undo') },
    { id: 'edit.redo', label: t('Redo'), words: 'redo again', icon: 'redo', key: 'Ctrl+Y', run: cmd('redo') },
    { id: 'edit.selectAll', label: t('Select all'), words: 'select all everything', icon: 'select', key: 'Ctrl+A', run: cmd('edit.selectAll') },
    { id: 'view.zoomIn', label: t('Zoom in'), words: 'zoom in bigger closer', icon: 'zoomIn', key: 'Ctrl+=', run: cmd('zoomIn') },
    { id: 'view.zoomOut', label: t('Zoom out'), words: 'zoom out smaller further', icon: 'zoomOut', key: 'Ctrl+-', run: cmd('zoomOut') },
    { id: 'view.fit', label: t('Fit to board'), words: 'fit everything whole board overview', icon: 'fit', key: 'Ctrl+Shift+F', run: cmd('fit') },
    { id: 'edit.clear', label: t('Clear canvas'), words: 'clear canvas wipe everything erase all', icon: 'trash', run: cmd('edit.clear') },
    // the app
    { id: 'panel.settings', label: t('Settings'), words: 'settings preferences options dark light theme language font', icon: 'settings', run: () => app.panels.settings() },
    { id: 'panel.sharing', label: t('Share on this network…'), words: 'share send network wifi lan phone', icon: 'share', run: () => app.panels.sharing() },
    { id: 'help.news', label: t('What\'s new'), words: 'new update version changes features release', icon: 'update', run: () => app.news?.open() },
    { id: 'help.tips', label: t('Did you know?'), words: 'tips tricks help hints ideas features', icon: 'bulb', run: () => app.tips?.open() },
    { id: 'help.shortcuts', label: t('Keyboard shortcuts'), words: 'keyboard shortcuts keys help', icon: 'help', key: '?', run: () => app.showShortcuts() },
    { id: 'help.checkUpdates', label: t('Check for updates…'), words: 'update upgrade new version', icon: 'update', run: () => app.checkForUpdates({ force: true }), show: () => !app.storeName?.() },
    // a surprise, so it is not listed for anything but its own name (`only`)
    { id: 'fun.newyear', label: t('Happy New Year'), words: 'fireworks', only: /^firewo/i, icon: 'bulb', run: () => { const d = new Date(); app.newYear.show(d.getFullYear() + (d.getMonth() === 11 ? 1 : 0)); }, show: () => fireworksSeason() },
    { id: 'help.about', label: t('About GazBoard'), words: 'about version who made', icon: 'board', run: () => app.showAbout() }
  ];
  return A.filter((a) => !a.show || safe(a.show));
}

function safe(fn) { try { return !!fn(); } catch { return false; } }

/** My boards, opened on the Bin. */
function openBin(app) {
  app.boardBin = true;
  Promise.resolve(app.panels.boards()).then(() => { if (!app.boardBin) { app.boardBin = true; app.panels.boards({ stay: true }); } });
}

/** How well an action answers the words typed: its label counts most, its extra words a little less. */
export function scoreAction(a, q) {
  const label = String(a.label || '').replace(/[…:]/g, '');
  const onLabel = scoreBoard(label, q);
  if (onLabel) return onLabel * 2;
  return scoreBoard(label + ' ' + (a.words || ''), q);
}

/*
 * What this person keeps coming back to. Every choice made in the box is remembered (what, how often
 * and when, on this device only), so the class timer looked for every morning is there before a word
 * is typed. A choice counts for less as it gets older - half as much after ten days - so the list
 * follows what somebody does now, not what they did last term.
 */
const HALF_LIFE = 10 * 24 * 60 * 60 * 1000;
const KEEP_USES = 60;
const SHOW_USED = 6;

/** How much a remembered choice counts at this moment. */
export function useWeight(u, now = Date.now()) {
  if (!u || !(u.n > 0)) return 0;
  return u.n * Math.pow(0.5, Math.max(0, now - (u.at || 0)) / HALF_LIFE);
}

const usesOf = (app) => (app.settings.finderUses && typeof app.settings.finderUses === 'object' ? app.settings.finderUses : {});

/** Remember that `id` ('do:timer.open', 'board:abc') was chosen. */
export function rememberUse(app, id, now = Date.now()) {
  const next = { ...usesOf(app) };
  next[id] = { n: Math.round((useWeight(next[id], now) + 1) * 1000) / 1000, at: now };
  const kept = Object.entries(next).sort((x, y) => useWeight(y[1], now) - useWeight(x[1], now)).slice(0, KEEP_USES);
  app.settings.finderUses = Object.fromEntries(kept);
  app.noteSettings();
}

/** The remembered choices, the ones used most lately and most often first. */
export function usedFirst(app, now = Date.now()) {
  return Object.entries(usesOf(app)).map(([id, u]) => ({ id, w: useWeight(u, now), at: u?.at || 0 }))
    .filter((x) => x.w > 0.05)
    .sort((x, y) => y.w - x.w || y.at - x.at);
}

/** The actions that answer a search, best first. */
export function findMatches(app, q, limit = 8) {
  const all = findActions(app);
  if (!String(q || '').trim()) return all.filter((a) => STARTERS.includes(a.id)).sort((a, b) => STARTERS.indexOf(a.id) - STARTERS.indexOf(b.id));
  const uses = usesOf(app), now = Date.now();
  /*
   * A favourite moves up among the things that answer, and is never shown for words it does not answer.
   * One use only settles a near tie; three or so put it above a name that merely starts with the letters
   * typed. The full name typed out still wins over everything.
   */
  const liked = (a, s) => (s >= 40 ? Math.min(1, useWeight(uses['do:' + a.id], now) / 3) * 1100 : 0);
  return all.map((a, i) => { const s = a.only && !a.only.test(String(q).trim()) ? 0 : scoreAction(a, q); return { a, s: s > 0 ? s + (s >= 2000 ? 1100 : liked(a, s)) : 0, i }; })
    .filter((x) => x.s > 0)
    .sort((x, y) => y.s - x.s || x.i - y.i)
    .slice(0, limit)
    .map((x) => x.a);
}

// shown before anything is typed: the things people most often go looking for
const STARTERS = ['panel.boards', 'board.new', 'panel.templates', 'board.replay', 'view.present', 'help.tips'];

/* ---------------- Find anything ---------------- */

export class Finder {
  constructor(app) { this.app = app; this.el = null; this.boards = []; }

  get visible() { return !!this.el; }

  toggle() { if (this.el) this.close(); else this.open(); }

  async open(query = '') {
    if (this.el) { this.input?.focus(); return; }
    closePopover();
    const app = this.app;
    this.boards = [];
    try { this.boards = (await app.listBoards()) || []; } catch { this.boards = []; }
    const input = h('input', { class: 'finder-input', type: 'search', placeholder: t('Find a tool, a setting or a board…'),
      autocomplete: 'off', spellcheck: 'false', 'aria-label': t('Find anything') });
    const list = h('div', { class: 'finder-list', role: 'listbox' });
    const card = h('div', { class: 'finder-card', role: 'dialog', 'aria-label': t('Find anything') },
      h('div', { class: 'finder-box' }, h('span', { class: 'finder-icon', html: icon('search', 18) }), input, h('kbd', { class: 'finder-esc' }, 'Esc')),
      list);
    const el = h('div', { class: 'finder', id: 'finder' }, card);
    el.addEventListener('pointerdown', (e) => { if (e.target === el) this.close(); });
    document.body.appendChild(el);
    this.el = el; this.input = input; this.list = list; this.sel = 0;
    input.value = query;
    input.addEventListener('input', () => { this.sel = 0; this.render(); });
    input.addEventListener('keydown', (e) => {
      const rows = [...list.querySelectorAll('[data-find]')];
      if (e.key === 'ArrowDown') { e.preventDefault(); this.sel = Math.min(rows.length - 1, this.sel + 1); this.mark(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); this.sel = Math.max(0, this.sel - 1); this.mark(); }
      else if (e.key === 'Enter') { e.preventDefault(); rows[this.sel]?.click(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
    this.render();
    input.focus();
  }

  close() {
    if (!this.el) return;
    this.el.remove();
    this.el = null; this.input = null; this.list = null;
  }

  /** Before anything is typed: what this person used here lately, actions and boards together. */
  used() {
    const acts = new Map(findActions(this.app).map((a) => [a.id, a])), here = this.app.store.doc.id;
    const out = [];
    for (const { id } of usedFirst(this.app)) {
      const cut = id.indexOf(':'), kind = id.slice(0, cut), of = id.slice(cut + 1);
      const act = kind === 'do' ? acts.get(of) : null;
      const board = kind === 'board' && of !== here ? this.boards.find((b) => b.id === of) : null;     // deleted, or the one on screen: left out
      if (act?.only) continue;
      if (act) out.push({ act }); else if (board) out.push({ board });
      if (out.length >= SHOW_USED) break;
    }
    return out;
  }

  /** The rows for what is typed: actions first, then boards by name. */
  render() {
    const app = this.app, q = this.input.value.trim();
    const used = q ? [] : this.used();
    const usedActs = new Set(used.map((x) => x.act?.id));
    const acts = findMatches(app, q).filter((a) => !usedActs.has(a.id));
    const boards = q ? this.boards
      .map((b) => ({ b, s: scoreBoard(b.name || t('Untitled board'), q) }))
      .filter((x) => x.s > 0 && x.b.id !== app.store.doc.id)
      .sort((x, y) => y.s - x.s || useWeight(usesOf(app)['board:' + y.b.id]) - useWeight(usesOf(app)['board:' + x.b.id]) || (y.b.modified || 0) - (x.b.modified || 0))
      .slice(0, 5).map((x) => x.b) : [];
    this.list.replaceChildren();
    const row = (kind, id, ic, label, key, run) => {
      const r = h('button', { class: 'finder-row', 'data-find': kind + ':' + id, role: 'option' },
        h('span', { class: 'finder-row-icon', html: icon(ic, 17) }),
        h('span', { class: 'finder-row-label' }, label),
        key ? h('kbd', { class: 'finder-key' }, key) : null);
      r.addEventListener('pointermove', () => { const rows = [...this.list.querySelectorAll('[data-find]')]; const i = rows.indexOf(r); if (i !== this.sel) { this.sel = i; this.mark(); } });
      r.addEventListener('click', () => { this.close(); rememberUse(app, kind + ':' + id); try { run(); } catch (e) { console.warn('[find] could not run', id, e); } });
      this.list.appendChild(r);
    };
    const act = (a) => row('do', a.id, a.icon, a.label, a.key, a.run);
    const board = (b) => row('board', b.id, 'board', b.name || t('Untitled board'), '', async () => {
      const data = await window.board.boards.load(b.id);
      if (data) await app.loadBoard(data);
    });
    if (used.length) {
      this.list.appendChild(h('div', { class: 'finder-head' }, t('Recently used')));
      for (const x of used) if (x.act) act(x.act); else board(x.board);
      this.list.appendChild(h('div', { role: 'presentation', style: 'height:1px;margin:6px 10px;background:var(--stroke)' }));
    }
    for (const a of acts) act(a);
    if (boards.length) {
      this.list.appendChild(h('div', { class: 'finder-head' }, t('Boards')));
      for (const b of boards) board(b);
    }
    if (!acts.length && !boards.length) this.list.appendChild(h('p', { class: 'finder-none' }, t('Nothing found for “{q}”', { q })));
    this.mark();
  }

  mark() {
    const rows = [...this.list.querySelectorAll('[data-find]')];
    rows.forEach((r, i) => r.classList.toggle('on', i === this.sel));
    rows[this.sel]?.scrollIntoView({ block: 'nearest' });
  }
}

/* ---------------- Did you know? ---------------- */

/**
 * The tips: what each says and what "Try it" does. `show` leaves out what this device cannot do.
 * New tips are added at the end; the dot on the bulb then says there is something new.
 */
export function tipList(app) {
  const cmd = (id) => () => app.command(id);
  const T = [
    { id: 'replay', title: t('Replay a board'), text: t('Watch how a board was drawn, stroke by stroke, and save it as a video to share.'), icon: 'play',
      run: () => { if (app.store.count) app.command('board.replay'); else app.toast(t('Draw something first, then replay it'), 'help'); } },
    { id: 'find', title: t('Find anything'), text: t('Press Ctrl+K and type what you want: a tool, a setting or a board. Enter does it.'), icon: 'search', run: () => app.finder?.open() },
    { id: 'viewMode', title: t('View mode'), text: t('Look around a board without changing it. The laser and a fading highlighter still work for pointing.'), icon: 'eye', run: cmd('view.viewMode') },
    { id: 'curtain', title: t('Answer cover'), text: t('Hide an answer under a cover and lift it with one tap when the class is ready.'), icon: 'curtain', run: cmd('insert.curtain') },
    { id: 'spinner', title: t('Spinner wheel'), text: t('Who answers next? Spin a wheel the whole room can watch.'), icon: 'spinner', run: cmd('spinner.open') },
    { id: 'inkToText', title: t('Handwriting to text'), text: t('Circle some handwriting with the lasso, then choose Convert to text.'), icon: 'lasso',
      run: () => { app.setTool('lasso'); app.toast(t('Circle some handwriting, then choose Convert to text'), 'lasso', 5000); } },
    { id: 'spotlight', title: t('Spotlight'), text: t('Dim everything but a circle that follows your pointer, so the class looks where you are looking.'), icon: 'laser', run: cmd('spotlight') },
    { id: 'calculator', title: t('Calculator'), text: t('Work a sum out on the card and tap the answer: it goes on the board as text.'), icon: 'calc', run: cmd('calc.open') },
    { id: 'timer', title: t('Class timer'), text: t('A timer on the board that turns red in the last 30 seconds. Move it and resize it anywhere.'), icon: 'timer', run: cmd('timer.open') },
    { id: 'maths', title: t('Maths'), text: t('Type LaTeX and get properly typeset maths, right on the board.'), icon: 'maths', run: cmd('insert.math') },
    { id: 'graph', title: t('Formula graph'), text: t('Draw y = f(x) and other curves from their formulas, with sliders for a, b and c.'), icon: 'graph', run: cmd('insert.graph') },
    { id: 'voice', title: t('Voice note'), text: t('Pin a short recording next to a step. Whoever opens the board taps it and hears you explain.'), icon: 'mic', run: cmd('insert.voice'), show: () => voiceAvailable() },
    { id: 'links', title: t('Link to a board'), text: t('Type @ on the board to link to another board. Tap the link to jump there.'), icon: 'link', run: cmd('insert.boardlink') },
    { id: 'ruler', title: t('Ruler and protractor'), text: t('Draw straight lines and measure angles with a ruler, set squares and a protractor.'), icon: 'ruler', run: () => { if (!app.ruler?.visible) app.command('ruler'); } },
    { id: 'phone', title: t('Picture from phone'), text: t('Scan a code with your phone, and the photo you take lands on the board.'), icon: 'phone', run: cmd('insert.phone'), show: () => phoneAvailable() },
    { id: 'record', title: t('Record a lesson'), text: t('Record your voice and the board together as one video.'), icon: 'record', run: cmd('lesson.record'), show: () => lessonAvailable() },
    { id: 'present', title: t('Present'), text: t('Fill the screen with the board. Page Down or a presentation clicker turns the pages.'), icon: 'present', run: cmd('view.present') },
    { id: 'bin', title: t('The Bin'), text: t('Deleted a board by mistake? It waits in the Bin in My boards for 30 days.'), icon: 'trash', run: () => openBin(app) },
    { id: 'backup', title: t('Back up all my boards…'), text: t('Every board, picture and folder in one file, to keep safe or carry to another device.'), icon: 'folder', run: cmd('boards.backup') },
    { id: 'holdShape', title: t('Hold to straighten'), text: t('Draw a circle or a box, keep the pen still for a moment before you lift it, and it becomes a clean shape.'), icon: 'shapes', run: () => app.setTool('pen') },
    { id: 'myTemplates', title: t('My templates'), text: t('Set up a board the way your class starts, save it as a template, and begin every lesson from it.'), icon: 'template', run: () => app.panels.templates() }
  ];
  return T.filter((x) => !x.show || safe(x.show));
}

export class Tips {
  constructor(app) { this.app = app; }

  get seen() { const s = this.app.settings.tipsSeen; return Array.isArray(s) ? s : []; }

  /** Is there a tip this person has not been shown yet? (the dot on the bulb) */
  hasNew() { const seen = new Set(this.seen); return tipList(this.app).some((x) => !seen.has(x.id)); }

  /** The next tip to show: the first not seen yet, otherwise round again after the last one shown. */
  next(after = null) {
    const list = tipList(this.app);
    if (!list.length) return null;
    const seen = new Set(this.seen);
    const fresh = list.find((x) => !seen.has(x.id) && x.id !== after);
    if (fresh) return fresh;
    const from = list.findIndex((x) => x.id === (after || this.app.settings.tipLast));
    return list[(from + 1) % list.length];
  }

  markSeen(id) {
    const s = this.app.settings;
    if (!this.seen.includes(id)) s.tipsSeen = [...this.seen, id].slice(-200);
    s.tipLast = id;
    this.app.saveSettings();
    this.sync();
  }

  /** The bulb: shown unless Settings took it away, with a dot while a tip is new. */
  sync() {
    const b = document.getElementById('btnTips');
    if (!b) return;
    b.hidden = this.app.settings.showTips === false;
    b.classList.toggle('has-new', this.hasNew());
  }

  open(tip = null) {
    const anchor = document.getElementById('btnTips');
    const show = (x) => {
      if (!x) return;
      this.markSeen(x.id);
      const body = h('div', { class: 'tip-card', 'data-tip': x.id },
        h('div', { class: 'tip-kicker' }, h('span', { html: icon('bulb', 15), style: 'display:flex' }), t('Did you know?')),
        h('div', { class: 'tip-title' }, h('span', { class: 'tip-icon', html: icon(x.icon, 20) }), h('b', {}, x.title)),
        h('p', { class: 'tip-text' }, x.text),
        h('div', { class: 'tip-actions' },
          h('button', { class: 'btn primary', 'data-tip-try': x.id, onclick: () => { closePopover(); try { x.run(); } catch (e) { console.warn('[tips] could not run', x.id, e); } } }, t('Try it')),
          h('button', { class: 'btn', 'data-tip-next': '1', onclick: () => show(this.next(x.id)) }, t('Next tip'))));
      closePopover();
      const where = anchor && !anchor.hidden && anchor.getClientRects().length ? anchor : { x: Math.max(8, innerWidth - 340), y: 56 };
      openPopover(where, body, { key: 'tips', placement: 'bottom', align: 'end', className: 'tip-pop' });
    };
    show(tip || this.next());
  }
}
