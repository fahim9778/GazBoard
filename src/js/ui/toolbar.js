// Bottom tool pill + its option popovers, plus the top bar wiring.

import { icon } from './icons.js';
import { openPopover, closePopover, h, isOpen } from './popover.js';
import {
  PEN_COLORS, PEN_EFFECTS, NEON_COLORS, GLITTER_COLORS, HIGHLIGHTER_COLORS, NOTE_COLORS, TEXT_COLORS,
  SHAPE_STROKES, SHAPE_FILLS, SHAPES, SHAPE_LABELS, shapeIcon,
  PENS, penList, penById, rememberPen, heldPenId, penIcon, FONTS, PENCIL_GRAPHITE
} from './palettes.js';
import { EMOJI_GROUPS, searchEmoji } from '../core/emoji.js';
import { inkPaint, isDarkBoard, isDarkColor } from '../core/render.js';
import { t } from '../i18n.js';
import { rememberRecentPen } from './radial.js';
import { phoneAvailable } from './phonecard.js';
import { lessonAvailable } from '../lesson.js';
import { voiceAvailable } from './voice.js';

const TOOL_ICON = {
  select: 'select', lasso: 'lasso', pen: 'pen', highlighter: 'highlighter',
  eraser: 'eraser', note: 'note', text: 'text', shape: 'shapes', emoji: 'emoji'
};
const CMD_ICON = { undo: 'undo', redo: 'redo', insert: 'insert', ruler: 'ruler', more: 'more' };

/**
 * The toolbar is built here rather than in the HTML, because the pen tray is
 * data-driven: each pen is its own button carrying its own colour, the way
 * Whiteboard lays them out, and the one in your hand lifts out of the bar.
 */
/**
 * Is this a phone-shaped screen being poked with a finger?
 *
 * Both halves matter. A coarse pointer alone catches a 12" tablet, which has
 * room for the whole tray; a narrow window alone catches a half-width desktop
 * window, where the mouse is still the pointer and the keys still work. The
 * compact bar is for the case where neither the width nor the pointer is
 * generous - and it is read once, at start-up, because rebuilding a toolbar
 * under somebody's thumb while they rotate the phone is worse than a bar that
 * is slightly too small until the next launch.
 */
export function isPhoneLayout() {
  if (typeof matchMedia !== 'function') return false;
  return matchMedia('(pointer: coarse)').matches
    && (matchMedia('(max-width: 760px)').matches || matchMedia('(max-height: 460px)').matches);
}

/**
 * A phone turned on its side: wide enough for more than the three pens, but no taller. Asked for
 * by testers - "turned sideways, it should show more of the pens and buttons, as if expanded".
 */
export function isWidePhone() {
  return isPhoneLayout() && typeof innerWidth === 'number' && innerWidth > innerHeight && innerWidth >= 640;
}

/*
 * Turning the phone round rebuilds the bar - the sideways one has room the upright one does not.
 * The bar was once deliberately left alone on rotation ("rebuilding a toolbar under somebody's
 * thumb"), but nothing is lost doing it: the pen, tool, colours and ruler all live in the app, not
 * in the buttons, and a menu left open is closed first. Only a phone ever switches; a tablet or a
 * desktop window keeps the tray it started with.
 */
let watchingTurns = false;
function watchTurns(app) {
  if (watchingTurns || typeof matchMedia !== 'function') return;
  watchingTurns = true;
  // what kind of bar this screen gets: desktop tray, upright phone, sideways phone, or a roomy sideways one
  const kind = () => !isPhoneLayout() ? 'desk' : !isWidePhone() ? 'phone' : innerWidth >= 820 ? 'wide+' : 'wide';
  let was = kind();
  const turned = () => {
    const now = kind();
    if (now === was) return;
    const fromDesk = was === 'desk';
    was = now;
    if (fromDesk || now === 'desk') return;          // only a phone ever changes bars
    closePopover();
    rebuildToolbar(app);
  };
  try { matchMedia('(orientation: landscape)').addEventListener('change', turned); } catch { /* an engine without it keeps its first bar */ }
  addEventListener('resize', () => { clearTimeout(watchTurns._t); watchTurns._t = setTimeout(turned, 150); });
}

/** Build the bar again for the screen as it is now, with everything in hand kept. */
export function rebuildToolbar(app) {
  const bar = document.getElementById('toolbar');
  bar.innerHTML = '';
  bar.classList.remove('phone', 'wide');
  if (isPhoneLayout()) initPhoneToolbar(app, bar);
  else buildDesktopTray(app, bar);
  app.syncUI();
  if (typeof app.surface?.resize === 'function') requestAnimationFrame(() => app.surface.resize());
}

export function initToolbar(app) {
  const bar = document.getElementById('toolbar');
  bar.innerHTML = '';
  bar.classList.remove('phone', 'wide');
  watchTurns(app);
  if (isPhoneLayout()) { initPhoneToolbar(app, bar); wireTopBar(app); return; }
  buildDesktopTray(app, bar);
  wireTopBar(app);
}

function buildDesktopTray(app, bar) {

  const sep = () => bar.appendChild(h('div', { class: 'sep' }));

  const iconTool = (opts) => {
    const b = h('button', { class: 'tool', title: opts.title });
    if (opts.tool) b.dataset.tool = opts.tool;
    if (opts.cmd) b.dataset.cmd = opts.cmd;
    if (opts.pop) b.dataset.pop = opts.pop;
    b.innerHTML = icon(opts.icon, 20);
    if (opts.dot) b.appendChild(h('span', { class: 'dot' }));
    // The shortcut letter lives on the button. Nobody memorises a shortcut
    // sheet mid-lesson; seeing "P" under the pen is what makes them get used.
    if (opts.key) b.appendChild(h('span', { class: 'kbd' }, opts.key));
    b.addEventListener('click', (e) => opts.onClick(e, b));
    bar.appendChild(b);
    return b;
  };
  const toggleTool = (tool) => (e, b) => {
    const was = app.tool === tool;
    app.setTool(tool);
    app.syncUI();
    if (was) openToolPopover(app, b, tool); else closePopover();
  };

  iconTool({ tool: 'select', icon: 'select', key: 'V', title: t('Select (V)'), onClick: () => app.setTool('select') });
  iconTool({ tool: 'lasso', icon: 'lasso', key: 'L', title: t('Lasso select (L)'), onClick: () => app.setTool('lasso') });
  iconTool({ tool: 'pan', icon: 'hand', key: 'G', title: t('Pan the canvas (G) \u2014 drag to move around. Space, the middle mouse button and the scroll wheel do this too'),
    onClick: () => app.setTool('pan') });
  iconTool({ tool: 'laser', icon: 'laser', key: 'X', title: t('Laser pointer (X) \u2014 leaves a trail that fades; nothing is saved'),
    onClick: () => app.setTool('laser') });
  sep();

  /* ---- the pen tray ---- */
  for (const pen of PENS) {
    const b = h('button', { class: 'pen', title: t('{pen} ({n}) \u2014 click again for thickness', { pen: pen.label, n: PENS.indexOf(pen) + 1 }) });
    b.dataset.pen = pen.id;
    if (pen.id === 'black') b.dataset.tool = 'pen';       // the canonical pen button
    // every pen wears its own number: 1-6 reach them directly, which is the
    // whole point of putting the keys on the buttons
    const now = penById(app.settings, pen.id) || pen;
    // the barrel is a preview of the ink, so it follows it onto a dark board
    b.innerHTML = penIcon(inkPaint(now.color), now.effect) + '<span class="size-dot"></span>'
      + `<span class="kbd">${PENS.indexOf(pen) + 1}</span>`;
    b.dataset.paint = now.color + '|' + now.effect;
    b.addEventListener('click', () => choosePen(app, pen.id, b));
    bar.appendChild(b);
  }

  const hl = h('button', { class: 'pen', title: t('Highlighter (H) \u2014 click again for options') });
  hl.dataset.tool = 'highlighter';
  hl.innerHTML = penIcon(app.settings.highlighterColor, 'none', 'highlighter') + '<span class="kbd">H</span>';
  hl.addEventListener('click', (e) => toggleTool('highlighter')(e, hl));
  bar.appendChild(hl);

  const er = h('button', { class: 'pen', title: t('Eraser (E) \u2014 click again for options') });
  er.dataset.tool = 'eraser';
  er.innerHTML = penIcon('#f7a8c4', 'none', 'eraser') + '<span class="kbd">E</span>';
  er.addEventListener('click', (e) => toggleTool('eraser')(e, er));
  bar.appendChild(er);
  sep();

  iconTool({ cmd: 'ruler', icon: 'ruler', title: t('Ruler (Ctrl+R)'), onClick: () => app.command('ruler') });
  iconTool({ tool: 'text', icon: 'text', dot: true, key: 'T', title: t('Text (T) \u2014 click again for font and size'),
    onClick: toggleTool('text') });
  iconTool({ tool: 'note', icon: 'note', dot: true, key: 'N', title: t('Sticky note (N) \u2014 click again for colours'),
    onClick: toggleTool('note') });
  // One press opens the shape menu, exactly like the emoji button. Under the
  // click-again rule the first press only re-armed whatever shape was used
  // last - after Escape, or after writing with the pen, that press looked like
  // nothing happened, and the next drag drew a shape nobody had chosen.
  iconTool({ tool: 'shape', icon: 'shapes', dot: true, key: 'S', title: t('Shapes (S)'),
    onClick: (e, b) => { app.setTool('shape'); app.syncUI(); openToolPopover(app, b, 'shape'); } });
  /*
   * The emoji button always opens the picker.
   *
   * Every other tool follows "click to choose it, click again for its
   * options", because a pen is useful the moment you pick it up and the
   * options are a detour. The emoji tool is the other way round: choosing
   * WHICH emoji is the whole act, and the tool on its own just repeats
   * whatever you stamped last. Stamping one hands the board back to Select,
   * so under the usual rule the next press only re-arms the tool and appears
   * to do nothing at all - press, nothing, press again, there it is.
   *
   * Pressing it while the picker is open still shuts it, because openPopover
   * treats a second press on the same key as "put that away".
   */
  iconTool({ tool: 'emoji', icon: 'emoji', title: t('Emoji \u2014 pick one to stamp on the board'),
    onClick: (e, b) => { app.setTool('emoji'); app.syncUI(); openToolPopover(app, b, 'emoji'); } });
  iconTool({ cmd: 'insert.image', icon: 'image', title: t('Insert image'), onClick: () => app.command('insert.image') });
  iconTool({ cmd: 'insert', icon: 'insert', pop: 'insert', title: t('Insert document, table or template'),
    onClick: (e, b) => openInsertPopover(app, b) });
  sep();

  iconTool({ cmd: 'undo', icon: 'undo', title: t('Undo (Ctrl+Z)'), onClick: () => app.command('undo') });
  iconTool({ cmd: 'redo', icon: 'redo', title: t('Redo (Ctrl+Y)'), onClick: () => app.command('redo') });
  iconTool({ cmd: 'more', icon: 'more', pop: 'more', title: t('More'), onClick: (e, b) => openMorePopover(app, b) });
}

/* ==================================================================
 *  The phone bar.
 *
 *  The desktop tray is seventeen buttons wide. On a phone that becomes a
 *  horizontal scroller: the thing you reach for most - a pen - is as much work
 *  to find as the thing you reach for once a month, and both of them are a
 *  swipe away from where your thumb already is.
 *
 *  So this is a different bar, not the same bar squeezed. What survives on it
 *  is what a person writing on a board actually touches: three pens, the
 *  rubber, undo. Everything else earns its place behind one of two menus, and
 *  the pointing tools - select, lasso, hand, laser - go to the back, because
 *  none of them puts a mark on the board.
 *
 *  The desktop bar above is untouched. This is chosen once at start-up by
 *  isPhoneLayout(), so a laptop, a tablet and a half-width window all keep the
 *  tray they have always had.
 * ================================================================== */

/** The three pens that live on the bar; the rest are one tap deeper. */
const PHONE_PENS = ['black', 'red', 'blue'];

function initPhoneToolbar(app, bar) {
  bar.classList.add('phone');
  /*
   * Sideways, the same bar with more on it: the other pens and the highlighter come out of their
   * menu, and select, text, sticky note, shapes and the ruler get buttons of their own. Still one
   * row, still no scrolling, still no taller - on its side a phone has width to spare and no height.
   */
  const wide = isWidePhone();
  if (wide) bar.classList.add('wide');
  const roomy = wide && innerWidth >= 820;
  const barPens = wide ? PENS.map((p) => p.id).slice(0, roomy ? PENS.length : 5) : PHONE_PENS;

  const btn = (cls, title, html) => {
    const b = h('button', { class: cls, title });
    b.innerHTML = html;
    bar.appendChild(b);
    return b;
  };
  const sep = () => bar.appendChild(h('div', { class: 'sep' }));

  const pickPen = (pen, b) => choosePen(app, pen.id, b);

  /* ---- the three everyday pens (more, sideways) ---- */
  for (const id of barPens) {
    const pen = PENS.find((p) => p.id === id);
    if (!pen) continue;
    const now = penById(app.settings, pen.id) || pen;
    const b = btn('pen', t('{pen} — tap again for thickness', { pen: pen.label }),
      penIcon(inkPaint(now.color), now.effect) + '<span class="size-dot"></span>');
    b.dataset.pen = pen.id;
    b.dataset.paint = now.color + '|' + now.effect;
    if (pen.id === 'black') b.dataset.tool = 'pen';
    b.addEventListener('click', () => pickPen(pen, b));
  }

  /* ---- sideways: the highlighter on the bar, beside the pens ---- */
  if (wide) {
    const hl = btn('pen', t('Highlighter — tap again for options'), penIcon(app.settings.highlighterColor, 'none', 'highlighter'));
    hl.dataset.tool = 'highlighter';
    hl.addEventListener('click', () => {
      const was = app.tool === 'highlighter';
      app.setTool('highlighter'); app.syncUI();
      if (was) openToolPopover(app, hl, 'highlighter'); else closePopover();
    });
  }

  /* ---- everything else that makes a mark, one tap deeper ---- */
  const morePens = PENS.filter((p) => !barPens.includes(p.id));
  const rest = (!wide || morePens.length) ? btn('tool tool-sm', wide ? t('More pens') : t('More pens and the highlighter'), icon('chevronUp', 18)) : null;
  if (rest) rest.dataset.pop = 'pens';
  rest?.addEventListener('click', () => {
    const body = h('div', { class: 'menu' });
    for (const pen of PENS) {
      if (barPens.includes(pen.id)) continue;
      const now = penById(app.settings, pen.id) || pen;
      const row = h('button', { class: 'menu-item' },
        h('span', { html: penIcon(inkPaint(now.color), now.effect), style: 'display:flex;width:17px' }),
        h('span', {}, pen.label));
      row.addEventListener('click', () => { closePopover(); pickPen(pen, null); });
      body.appendChild(row);
    }
    if (!wide) {
      body.appendChild(h('div', { class: 'menu-sep' }));
      body.appendChild(menuItem(t('Highlighter'), 'highlighter', () => { app.setTool('highlighter'); app.syncUI(); }));
    }
    openPopover(rest, body, { key: 'pens' });
  });

  /* ---- the rubber, beside the pens where it belongs ---- */
  const er = btn('pen', t('Eraser — tap again for options'),
    penIcon('#f7a8c4', 'none', 'eraser'));
  er.dataset.tool = 'eraser';
  er.addEventListener('click', () => {
    const was = app.tool === 'eraser';
    app.setTool('eraser');
    app.syncUI();
    if (was) openToolPopover(app, er, 'eraser'); else closePopover();
  });
  sep();

  /* ---- sideways: the tools that otherwise live behind ⋯ and + ---- */
  if (wide) {
    const tool = (name, ic, title, onClick) => {
      const b = btn('tool tool-sm', title, icon(ic, 18));
      if (name) b.dataset.tool = name;
      b.addEventListener('click', () => onClick(b));
      return b;
    };
    const toggle = (name) => (b) => {
      const was = app.tool === name;
      app.setTool(name); app.syncUI();
      if (was) openToolPopover(app, b, name); else closePopover();
    };
    tool('select', 'select', t('Select'), () => { app.setTool('select'); app.syncUI(); });
    if (roomy) tool('lasso', 'lasso', t('Lasso select'), () => { app.setTool('lasso'); app.syncUI(); });
    tool('text', 'text', t('Text'), toggle('text'));
    tool('note', 'note', t('Sticky note'), toggle('note'));
    if (roomy) tool('shape', 'shapes', t('Shape'), (b) => { app.setTool('shape'); app.syncUI(); openToolPopover(app, b, 'shape'); });
    const ruler = tool(null, 'ruler', t('Ruler'), () => app.command('ruler'));
    ruler.dataset.cmd = 'ruler';
    sep();
  }

  /*
   * Finger draws / finger moves the board.
   *
   * Only shown once a pen has actually touched this screen. On a phone with no
   * stylus the finger is the only thing there is, it draws, and a button
   * offering to take that away would be a trap rather than a choice.
   */
  const fingerBtn = btn('tool tool-sm', t('Finger draws or moves the board'), icon('hand', 18));
  fingerBtn.dataset.cmd = 'fingerInk';
  fingerBtn.addEventListener('click', () => { app.toggleFingerInk(); syncToolbar(app); });

  /* ---- undo and redo, the other thing a hand reaches for constantly ---- */
  const un = btn('tool tool-sm', t('Undo'), icon('undo', 18));
  un.dataset.cmd = 'undo';
  un.addEventListener('click', () => app.command('undo'));
  const re = btn('tool tool-sm', t('Redo'), icon('redo', 18));
  re.dataset.cmd = 'redo';
  re.addEventListener('click', () => app.command('redo'));
  sep();

  /* ---- things you add to the board ---- */
  const add = btn('tool tool-sm', t('Add a note, text, shape, ruler or picture'), icon('plus', 18));
  add.dataset.pop = 'add';
  add.addEventListener('click', () => {
    const pickTool = (t) => () => { app.setTool(t); app.syncUI(); };
    openPopover(add, h('div', { class: 'menu' },
      menuItem(t('Sticky note'), 'note', pickTool('note'), { on: app.tool === 'note' }),
      menuItem(t('Text'), 'text', pickTool('text'), { on: app.tool === 'text' }),
      menuItem(t('Maths'), 'maths', () => app.command('insert.math')),
      menuItem(t('Formula graph'), 'graph', () => app.command('insert.graph')),
      menuItem(t('Emoji'), 'emoji', () => { app.setTool('emoji'); app.syncUI(); openToolPopover(app, add, 'emoji'); }, { on: app.tool === 'emoji' }),
      // Shapes are a family, not one square. The chooser lives in the tool
      // popover, and on a phone there is no shape button to open it from - so
      // picking Shape here opens it, anchored where the finger already is.
      menuItem(t('Shape'), 'shapes', () => { app.setTool('shape'); app.syncUI(); openToolPopover(app, add, 'shape'); }, { on: app.tool === 'shape' }),
      // A phone has no Ctrl+V. Holding a finger on bare board opens the same
      // menu with a Paste that lands where you pressed; this is the one for
      // when you would rather not hunt for a clear patch of canvas.
      menuItem(t('Paste'), 'copy', () => app.pasteAt(null)),
      menuItem(app.ruler.visible ? t('Hide ruler') : t('Ruler'), 'ruler', () => app.command('ruler'), { on: app.ruler.visible }),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Picture…'), 'image', () => app.command('insert.image')),
      phoneAvailable() ? menuItem(t('Picture from phone…'), 'phone', () => app.command('insert.phone')) : null,
      menuItem(t('Document (Word, PowerPoint, PDF)…'), 'doc', () => app.command('insert.document')),
      menuItem(t('Table'), 'table', () => app.command('insert.table')),
      menuItem(t('Answer cover'), 'curtain', () => app.command('insert.curtain')),
      voiceAvailable() ? menuItem(app.voice?.recording ? t('Stop recording') : t('Voice note'), 'mic', () => app.command('insert.voice')) : null,
      menuItem(t('Link to a board…'), 'link', () => app.command('insert.boardlink'))
    ), { key: 'add' });
  });

  /* ---- and the rest: pointing tools first, then the old More menu ---- */
  const more = btn('tool tool-sm', t('More'), icon('more', 18));
  more.dataset.pop = 'more';
  more.addEventListener('click', () => {
    const pickTool = (t) => () => { app.setTool(t); app.syncUI(); };
    openPopover(more, h('div', { class: 'menu' },
      menuItem(t('Select'), 'select', pickTool('select'), { on: app.tool === 'select' }),
      menuItem(t('Lasso select'), 'lasso', pickTool('lasso'), { on: app.tool === 'lasso' }),
      menuItem(t('Move the board'), 'hand', pickTool('pan'), { on: app.tool === 'pan' }),
      menuItem(t('Laser pointer'), 'laser', pickTool('laser'), { on: app.tool === 'laser' }),
      h('div', { class: 'menu-sep' }),
      ...teachingItems(app),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Boards…'), 'board', () => app.panels.boards()),
      menuItem(t('Templates…'), 'template', () => app.panels.templates()),
      menuItem(t('Canvas…'), 'palette', () => app.panels.background()),
      menuItem(t('Select all'), 'select', () => app.command('edit.selectAll')),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Export as PNG…'), 'export', () => app.command('export.png')),
      menuItem(t('Export as PDF…'), 'doc', () => app.command('export.pdf')),
      ...(app.canPrint() ? [menuItem(t('Print…'), 'doc', () => app.command('board.print'))] : []),
      menuItem(t('Save a copy…'), 'doc', () => app.command('board.save')),
      menuItem(t('Open board…'), 'board', () => app.command('board.open')),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Share on this network…'), 'share', () => app.panels.sharing()),
      menuItem(t('Settings'), 'settings', () => app.panels.settings()),
      menuItem(t('About GazBoard'), 'board', () => app.showAbout()),
      menuItem(t('Clear canvas'), 'trash', () => app.command('edit.clear'), { danger: true })
    ), { key: 'more' });
  });
}

/* ---- top bar and zoom controls ---- */
function wireTopBar(app) {
  const top = [
    ['btnBoards', 'board', () => app.panels.boards()],
    ['btnTemplates', 'template', () => app.panels.templates()],
    ['btnBackground', 'palette', () => app.panels.background()],
    ['btnExport', 'export', (e) => openExportPopover(app, e.currentTarget)],
    ['btnPresent', 'present', () => app.command('view.present')],
    ['btnShare', 'share', () => app.panels.sharing()],
    ['btnFind', 'search', () => app.command('find')],
    ['btnTips', 'bulb', () => { if (isOpen('tips')) closePopover(); else app.tips.open(); }],
    ['btnSettings', 'settings', () => app.panels.settings()],
    ['btnHelp', 'help', () => app.showShortcuts()]
  ];
  const labels = { btnBoards: t('Boards'), btnTemplates: t('Templates'), btnBackground: t('Canvas'), btnExport: t('Export'), btnPresent: t('Present') };
  for (const [id, ic, fn] of top) {
    const el = document.getElementById(id);
    // A build without sharing has no such button in the page, and asking for
    // one that is not there used to take the whole toolbar down with it.
    if (!el) continue;
    el.innerHTML = icon(ic, 18) + (labels[id] ? `<span>${labels[id]}</span>` : '');
    el.addEventListener('click', fn);
  }
  // Find anything says its key where there is a keyboard to press it on
  const find = document.getElementById('btnFind');
  if (find && !isPhoneLayout()) find.title = t('Find anything') + ' (Ctrl+K)';
  document.getElementById('panelClose').innerHTML = icon('close', 18);

  for (const [sel, name] of [['[data-cmd="zoomOut"]', 'zoomOut'], ['[data-cmd="zoomIn"]', 'zoomIn'], ['[data-cmd="fit"]', 'fit']]) {
    const el = document.querySelector('#zoombar ' + sel);
    el.innerHTML = icon(name, 18);
    el.addEventListener('click', () => app.command(name));
  }
  document.getElementById('zoomLabel').addEventListener('click', () => app.command('zoomReset'));

  initPagebar(app);
}

/* ------------------------------------------------------------------ *
 *  The page navigator
 *
 *  Only ever shown on a pad. On an infinite board there are no pages to
 *  step through, and a control that is permanently disabled is just clutter.
 * ------------------------------------------------------------------ */
function initPagebar(app) {
  const bar = document.getElementById('pagebar');
  if (!bar) return;
  const btn = (k) => bar.querySelector(`[data-page="${k}"]`);

  btn('prev').innerHTML = icon('back', 18);
  btn('next').innerHTML = `<span style="display:flex;transform:rotate(180deg)">${icon('back', 18)}</span>`;
  btn('add').innerHTML = icon('insert', 18);
  btn('more').innerHTML = icon('more', 18);

  btn('prev').addEventListener('click', () => app.command('page.prev'));
  btn('next').addEventListener('click', () => app.command('page.next'));
  btn('add').addEventListener('click', () => app.command('page.add'));
  document.getElementById('pageLabel').addEventListener('click', () => app.command('view.fitPage'));

  btn('more').addEventListener('click', (e) => {
    const last = app.pageCount <= 1;
    openPopover(e.currentTarget, h('div', { class: 'menu' },
      // the page strip: small pictures of every page down the side of the board
      menuItem(app.pageStrip?.open ? t('Hide page pictures') : t('Show page pictures'), 'grid', () => app.pageStrip?.toggle()),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Add a page after this one'), 'insert', () => app.command('page.add')),
      menuItem(t('Duplicate this page'), 'duplicate', () => app.command('page.duplicate')),
      menuItem(t('Fit the whole pad in the window'), 'fit', () => app.command('view.fitAllPages')),
      menuItem(t('Fit everything onto the paper'), 'shapes', () => app.command('page.fitContent')),
      h('div', { class: 'menu-sep' }),
      menuItem(t('Delete this page'), 'trash', () => app.command('page.delete'), { danger: true, disabled: last })
    ), { align: 'end' });
  });
}

/** Reflect the current page in the navigator. Called from syncToolbar. */
function syncPagebar(app) { app.syncPageLabel(); }

/* ------------------------------------------------------------------ */
/** Move the `active` marker to `el` immediately - the popover stays open, so
 *  waiting for the next render would show the previous choice. */
function markActive(wrap, el, cls = 'active') {
  for (const sib of wrap.children) sib.classList.remove(cls);
  el.classList.add(cls);
}

function swatchRow(colors, current, onPick, extra = []) {
  const wrap = h('div', { class: 'swatches' });
  for (const c of colors) {
    const b = h('button', { class: 'sw' + (c === current ? ' active' : ''), title: c, 'aria-label': c });
    /*
     * A swatch has to show what the pen will actually put on the board. On a
     * dark board the default ink paints light, so a black circle here is a
     * promise the pen does not keep.
     *
     * Painting it light creates a second problem, though: #ffffff is already in
     * this palette, and two swatches that look identical but behave differently
     * - one follows the theme, one is always white - is a worse lie than the
     * first. So the adaptive one is marked. The ring says "this one changes
     * with the board"; the plain white one next to it does not.
     */
    const shown = inkPaint(c);
    b.style.background = shown;
    // dark ink in the dark theme's dark menu (a light page keeps black ink black): a light edge keeps it findable
    if (isDarkBoard() && isDarkColor(shown, 0.2)) b.classList.add('ink-edge');
    if (shown !== c) {
      b.classList.add('sw-adaptive');
      b.title = t('{c} — follows the board: light on dark, black on white and in exports', { c });
    }
    b.addEventListener('click', () => { markActive(wrap, b); onPick(c); });
    wrap.appendChild(b);
  }
  for (const e of extra) wrap.appendChild(e);
  return wrap;
}

function sizeRow(sizes, current, onPick, color = '#201f1e') {
  const wrap = h('div', { class: 'sizes' });
  // the dots are a preview of the ink, so they follow it onto a dark board
  const dotColor = inkPaint(color);
  for (const s of sizes) {
    const b = h('button', { class: 'size' + (s === current ? ' active' : ''), title: t('{s} px', { s }) });
    const dotSize = Math.max(4, Math.min(22, s));
    b.innerHTML = `<i style="width:${dotSize}px;height:${dotSize}px;background:${dotColor}"${isDarkBoard() && isDarkColor(dotColor, 0.2) ? ' class="ink-edge"' : ''}></i>`;
    b.addEventListener('click', () => { markActive(wrap, b); onPick(s); });
    wrap.appendChild(b);
  }
  return wrap;
}

/** Each face previewed in itself, so 'Handwriting' looks like handwriting. */
function fontRow(fonts, current, onPick) {
  const wrap = h('div', { class: 'font-row' });
  for (const f of fonts) {
    const b = h('button', { class: 'font-opt' + (f.id === current ? ' active' : ''), title: f.label });
    b.innerHTML = `<span style="font-family:${f.stack}">Aa</span><small>${f.label}</small>`;
    b.addEventListener('click', () => { markActive(wrap, b); onPick(f.id); });
    wrap.appendChild(b);
  }
  return wrap;
}

function toggle(label, checked, onChange) {
  const input = h('input', { type: 'checkbox' });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  return h('label', { class: 'toggle' }, input, h('span', {}, label));
}

/**
 * The emoji picker: a search box, the ones you used lately, then the groups.
 *
 * Choosing one does two things at once, and which one matters depends on what
 * is selected. With an emoji selected it swaps that emoji's character, so a
 * tick placed by mistake becomes a cross without deleting anything. With
 * nothing selected it simply becomes the one the next tap will stamp. Both
 * cases remember it, so the picker opens on what you were last using rather
 * than scrolling back to the top every time.
 */
function emojiPicker(app) {
  const s = app.settings;
  const results = h('div', { class: 'emoji-grid' });
  const sections = h('div', { class: 'emoji-sections' });

  const choose = (ch) => {
    app.rememberEmoji(ch);
    const swapped = app.applyToSelection({ ch }, 'emoji');
    if (!swapped) app.setTool('emoji');
    app.syncUI();
    closePopover();
  };

  const cell = (e) => {
    const b = h('button', { class: 'emoji-cell' + (e.ch === s.emojiChar ? ' active' : ''), title: e.name });
    b.textContent = e.ch;
    b.addEventListener('click', () => choose(e.ch));
    return b;
  };

  const search = h('input', {
    class: 'emoji-search', type: 'search', placeholder: t('Search \u2014 tick, arrow, idea\u2026'),
    // a phone keyboard that autocorrects a search term is nobody's friend
    autocomplete: 'off', autocorrect: 'off', autocapitalize: 'none', spellcheck: 'false'
  });

  const render = () => {
    const q = search.value.trim();
    results.replaceChildren();
    if (!q) {
      results.style.display = 'none';
      sections.style.display = '';
      return;
    }
    sections.style.display = 'none';
    results.style.display = '';
    const found = searchEmoji(q);
    if (!found.length) {
      results.appendChild(h('div', { class: 'emoji-empty' }, t('Nothing matches \u201c{q}\u201d', { q })));
      return;
    }
    for (const e of found) results.appendChild(cell(e));
  };

  search.addEventListener('input', render);
  // Escape while typing in the search box puts the picker away. Without this
  // the press goes to the board, where the app ignores it because the focus is
  // in a text field - so it appeared to do nothing at all.
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closePopover(); }
  });
  // Enter takes the first match, so a search can be finished without aiming.
  search.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    const first = searchEmoji(search.value.trim(), 1)[0];
    if (first) { ev.preventDefault(); choose(first.ch); }
  });

  const recent = (s.emojiRecent || []).filter(Boolean);
  if (recent.length) {
    const row = h('div', { class: 'emoji-grid' });
    for (const ch of recent) row.appendChild(cell({ ch, name: t('Recently used') }));
    sections.appendChild(h('h4', {}, t('Recent')));
    sections.appendChild(row);
  }
  for (const g of EMOJI_GROUPS) {
    const row = h('div', { class: 'emoji-grid' });
    for (const e of g.items) row.appendChild(cell(e));
    sections.appendChild(h('h4', {}, g.label));
    sections.appendChild(row);
  }

  const body = h('div', { class: 'emoji-pop' }, search, results, sections);
  render();
  // The board is the thing being used; grabbing focus here would raise the
  // on-screen keyboard on a phone every time the picker opened. Only a real
  // pointer gets the cursor put in the box for it.
  if (!matchMedia('(pointer: coarse)').matches) setTimeout(() => search.focus(), 0);
  return body;
}

/** Inks with colours of their own to choose from. Each keeps its effect when one is picked. */
const OWN_COLOURS = { pencil: [PENCIL_GRAPHITE, ...PEN_COLORS], neon: NEON_COLORS, glitter: GLITTER_COLORS };
const KEEPS_COLOUR = new Set(Object.keys(OWN_COLOURS));

/**
 * Give the pen in your hand a new ink - what picking a colour in the pen's
 * popover does.
 *
 * The colour is written to that pen, not just to "the current ink": picking
 * up another pen and coming back must find it still there. This is the ONLY
 * way a pen changes colour. Recolouring a stroke already on the board used to
 * do it too, which meant fixing the colour of one old line quietly swapped the
 * ink of the pen you were about to write with.
 */
export function pickPenInk(app, c) {
  const s = app.settings;
  // a pencil given a new colour is a coloured pencil, still a pencil; neon stays neon and glitter glitter
  const effect = KEEPS_COLOUR.has(s.penEffect) ? s.penEffect : 'none';
  s.penColor = c; s.penEffect = effect;
  const held = heldPenId(s);
  if (held) rememberPen(s, held, { color: c, effect });
  app.saveSettings(); app.syncUI();
}

/* ------------------------------------------------------------------ */
export function openToolPopover(app, anchor, tool) {
  const s = app.settings;
  let body;

  if (tool === 'pen') {
    const effects = h('div', { class: 'row pen-effects', style: 'flex-wrap:wrap;row-gap:8px' },       // six of them: two rows on a phone
      ...PEN_EFFECTS.map((e) => {
        const b = h('button', { class: 'btn' + (s.penEffect === e.id ? ' primary' : '') }, e.label);
        b.style.padding = '4px 10px';
        b.style.fontSize = '12.5px';
        b.addEventListener('click', () => {
          markActive(effects, b, 'primary');
          const crossing = s.penEffect !== e.id && (OWN_COLOURS[s.penEffect] || OWN_COLOURS[e.id]);
          s.penEffect = e.id;
          // black does not glow and does not glitter: a black pen made neon lights up purple, and made glitter it is gold
          if ((e.id === 'neon' || e.id === 'glitter') && !OWN_COLOURS[e.id].includes(s.penColor) && /^#(201f1e|201f1f|4b4a48)$/i.test(s.penColor || '#201f1e')) s.penColor = OWN_COLOURS[e.id][0];
          const held = heldPenId(s);
          if (held) rememberPen(s, held, { color: s.penColor, effect: e.id });
          app.saveSettings();
          app.syncUI();
          // becoming a pencil (or stopping being one) changes what the menu offers: graphite, the
          // pencil sound, erase pencil marks. Built again, so it shows them now, not next time.
          if (crossing && anchor) { closePopover(); openToolPopover(app, anchor, 'pen'); }
        });
        return b;
      })
    );
    /*
     * Any colour, including one the theme will never touch.
     *
     * The swatch above marked with a ring is the DEFAULT ink, and it follows
     * the board by design. Somebody who actually wants black on a dark board -
     * or white on a white one, which is just as much their business - needs a
     * way to say so, and a colour they picked themselves is exactly that: it is
     * a deliberate choice, so it is painted as chosen, in both themes and in
     * every export.
     */
    const pickInk = (c) => pickPenInk(app, c);
    const customInk = h('label', { class: 'sw sw-custom', title: t('Any colour — used exactly as picked, whatever the theme') });
    const customInput = h('input', { type: 'color' });
    customInput.value = s.penColor || '#201f1e';
    // a colour wheel with the ink in hand at its middle: it reads as "pick any colour", not as one
    // more swatch that happens to match the first (graphite twice in the pencil's menu, black twice in a pen's)
    // The two inks the theme repaints (default black, pencil graphite) are kept for the swatches. A colour
    // picked here is "exactly as picked", so landing on one of them by hand moves it by one shade the eye
    // cannot see, and it stays that colour in a dark theme too.
    const asPicked = (c) => {
      const lc = String(c).toLowerCase();
      return lc === '#201f1e' ? '#201f1f' : lc === PENCIL_GRAPHITE ? '#4b4a49' : c;
    };
    customInput.addEventListener('input', () => {
      const c = asPicked(customInput.value);
      customInk.style.setProperty('--ink', inkPaint(c));
      pickInk(c);
    });
    customInk.style.setProperty('--ink', inkPaint(s.penColor || '#201f1e'));
    customInk.appendChild(customInput);

    body = h('div', {},
      h('h4', {}, t('Ink colour')),
      // a pencil offers its own graphite first, so a coloured pencil can always go back to plain lead
      swatchRow(OWN_COLOURS[s.penEffect] || PEN_COLORS,
        s.penEffect === 'none' || KEEPS_COLOUR.has(s.penEffect) ? s.penColor : null, (c) => {
        pickInk(c); closePopover();
      }, [customInk]),
      h('div', { class: 'row', style: 'margin-top:12px' }, h('label', {}, t('Effect'))),
      effects,
      h('h4', { style: 'margin-top:6px' }, t('Thickness')),
      sizeRow([2, 4, 7, 12, 20], s.penWidth, (v) => { s.penWidth = v; app.saveSettings(); app.syncUI(); }, s.penColor),
      h('div', { class: 'row', style: 'margin-top:12px' },
        toggle(t('Straighten shapes I draw'), s.inkToShape, (v) => {
          s.inkToShape = v;
          app.saveSettings();
          app.toast(v ? t('Hand-drawn shapes will be straightened') : t('Ink is left exactly as drawn'), 'pen');
        })),
      h('div', { class: 'row' },
        toggle(t('Ruler snapping'), app.ruler.snap, (v) => { app.ruler.snap = v; })),
      ...(s.penEffect === 'pencil' ? [
        h('div', { class: 'row' },
          toggle(t('Pencil sound'), s.pencilSound !== false, (v) => { s.pencilSound = v; app.saveSettings(); })),
        h('div', { class: 'row', style: 'margin-top:6px' }, (() => {
          const b = h('button', { class: 'btn', 'data-erase-pencil': '' }, t('Erase pencil marks'));
          b.title = t('Removes every pencil line on this board and keeps the ink');
          b.addEventListener('click', () => { closePopover(); app.command('edit.erasePencil'); });
          return b;
        })())
      ] : [])
    );
  } else if (tool === 'highlighter') {
    body = h('div', {},
      h('h4', {}, t('Highlighter')),
      swatchRow(HIGHLIGHTER_COLORS, s.highlighterColor, (c) => { s.highlighterColor = c; app.saveSettings(); app.syncUI(); closePopover(); }),
      h('h4', { style: 'margin-top:12px' }, t('Thickness')),
      sizeRow([12, 20, 30, 44], s.highlighterWidth, (v) => { s.highlighterWidth = v; app.saveSettings(); app.syncUI(); }, s.highlighterColor)
    );
  } else if (tool === 'eraser') {
    const mkMode = (id, label, hint) => {
      const b = h('button', { class: 'menu-item' + (s.eraserMode === id ? ' active-mode' : '') },
        h('span', { style: 'display:flex;flex-direction:column;gap:2px;text-align:left' },
          h('span', {}, label),
          h('small', { style: 'color:var(--text-2);font-size:11.5px' }, hint)),
        s.eraserMode === id ? h('span', { class: 'k', html: '&#10003;' }) : null);
      b.style.alignItems = 'flex-start';
      b.addEventListener('click', () => {
        if (id === 'all') { app.command('edit.clear'); closePopover(); return; }
        s.eraserMode = id; app.saveSettings(); openToolPopover(app, anchor, 'eraser');
      }, { once: false });
      return b;
    };
    body = h('div', { style: 'min-width:270px' },
      h('h4', {}, t('Eraser size')),
      sizeRow([10, 16, 30, 60], s.eraserSize, (v) => { s.eraserSize = v; app.saveSettings(); app.syncUI(); }),
      h('h4', { style: 'margin-top:14px' }, t('Mode')),
      h('div', { class: 'menu', style: 'padding:0' },
        mkMode('partial', t('Erase parts of ink'), t('Rubs strokes out where you drag')),
        mkMode('object', t('Erase whole strokes'), t('Removes a whole stroke in one touch')),
        mkMode('all', t('Erase everything'), t('Clears the canvas')),
        (() => {
          const b = h('button', { class: 'menu-item', 'data-erase-pencil': '' },
            h('span', { style: 'display:flex;flex-direction:column;gap:2px;text-align:left' },
              h('span', {}, t('Erase pencil marks')),
              h('small', { style: 'color:var(--text-2);font-size:11.5px' }, t('Removes every pencil line on this board and keeps the ink'))));
          b.style.alignItems = 'flex-start';
          b.addEventListener('click', () => { closePopover(); app.command('edit.erasePencil'); });
          return b;
        })()),
      // off unless asked for: rubbing out ink beside a box must never take the box by accident
      h('div', { class: 'row', style: 'margin-top:12px' },
        toggle(t('Erase shapes too'), s.eraseShapes === true, (v) => {
          s.eraseShapes = v;
          app.saveSettings();
          app.toast(v ? t('The eraser now also rubs out lines and shapes it crosses') : t('The eraser leaves shapes alone'), 'eraser');
        }))
    );
  } else if (tool === 'note') {
    body = h('div', {},
      h('h4', {}, t('Note colour')),
      swatchRow(NOTE_COLORS, s.noteColor, (c) => { s.noteColor = c; app.saveSettings(); app.syncUI(); app.applyToSelection({ color: c }, 'note'); closePopover(); }),
      h('h4', { style: 'margin-top:12px' }, t('Size')),
      h('div', { class: 'row' }, ...[[t('Small'), 140], [t('Medium'), 200], [t('Large'), 280]].map(([l, v]) => {
        const b = h('button', { class: 'btn' + (s.noteSize === v ? ' primary' : '') }, l);
        b.style.fontSize = '12.5px';
        b.addEventListener('click', () => { markActive(b.parentNode, b, 'primary'); s.noteSize = v; app.saveSettings(); });
        return b;
      })),
      h('h4', { style: 'margin-top:12px' }, t('Font')),
      fontRow(FONTS, s.noteFont, (id) => {
        s.noteFont = id; app.saveSettings(); app.applyToSelection({ font: id }, 'note');
      })
    );
  } else if (tool === 'text') {
    body = h('div', {},
      h('h4', {}, t('Text colour')),
      swatchRow(TEXT_COLORS, s.textColor, (c) => { s.textColor = c; app.saveSettings(); app.syncUI(); app.applyToSelection({ color: c }, 'text'); closePopover(); }),
      h('h4', { style: 'margin-top:12px' }, t('Size')),
      sizeRow([16, 24, 32, 48, 72], s.textSize, (v) => { s.textSize = v; app.saveSettings(); app.applyToSelection({ fontSize: v }, 'text'); }),
      h('h4', { style: 'margin-top:12px' }, t('Font')),
      fontRow(FONTS, s.textFont, (id) => {
        s.textFont = id; app.saveSettings(); app.applyToSelection({ font: id }, 'text');
      })
    );
  } else if (tool === 'emoji') {
    body = emojiPicker(app);
  } else if (tool === 'shape') {
    const grid = h('div', { class: 'shape-grid' });
    for (const k of SHAPES) {
      const b = h('button', { class: 'shape-btn' + (s.shapeKind === k ? ' active' : ''), title: SHAPE_LABELS[k] });
      b.innerHTML = shapeIcon(k, 22);
      b.addEventListener('click', () => { markActive(grid, b); s.shapeKind = k; app.saveSettings(); app.setTool('shape'); app.syncUI(); });
      grid.appendChild(b);
    }
    const fills = h('div', { class: 'swatches' });
    for (const c of SHAPE_FILLS) {
      const b = h('button', { class: 'sw' + (c === s.shapeFill ? ' active' : ''), title: c === 'none' ? t('No fill') : c });
      b.style.background = c === 'none' ? 'repeating-linear-gradient(45deg,#fff,#fff 4px,#ddd 4px,#ddd 8px)' : c;
      b.addEventListener('click', () => { markActive(fills, b); s.shapeFill = c; app.saveSettings(); app.applyToSelection({ fill: c }, 'shape'); });
      fills.appendChild(b);
    }
    body = h('div', {},
      h('h4', {}, t('Shape')), grid,
      h('h4', { style: 'margin-top:12px' }, t('Outline')),
      swatchRow(SHAPE_STROKES, s.shapeStroke, (c) => { s.shapeStroke = c; app.saveSettings(); app.applyToSelection({ stroke: c }, 'shape'); }),
      h('h4', { style: 'margin-top:12px' }, t('Fill')), fills,
      h('h4', { style: 'margin-top:12px' }, t('Line width')),
      sizeRow([1, 2, 3, 5, 8], s.shapeLineWidth, (v) => { s.shapeLineWidth = v; app.saveSettings(); app.applyToSelection({ lineWidth: v }, 'shape'); }, s.shapeStroke)
    );
  }

  openPopover(anchor, body, { key: 'tool:' + tool });
}

/* ------------------------------------------------------------------ */
function menuItem(label, iconName, onClick, opts = {}) {
  const b = h('button', { class: 'menu-item' + (opts.danger ? ' danger' : '') + (opts.on ? ' active-mode' : ''), ...(opts.on ? { 'aria-current': 'true' } : {}) },
    h('span', { html: icon(iconName, 17), style: 'display:flex' }),
    h('span', {}, label),
    opts.key ? h('span', { class: 'k' }, opts.key) : null
  );
  if (opts.disabled) b.setAttribute('disabled', '');
  b.addEventListener('click', () => { closePopover(); onClick(); });
  return b;
}

/** The teaching kit, the same three wherever a menu offers them. */
function teachingItems(app) {
  const lifted = app.store.objects.some((o) => o.type === 'curtain' && o.revealed);
  return [
    menuItem(app.presenting ? t('Stop presenting') : t('Present'), 'present', () => app.command('view.present'), { key: app.presenting ? 'Esc' : 'F5' }),
    // the shortcut is only shown where there is a keyboard to press it on
    menuItem(app.viewMode ? t('Leave View mode') : t('View mode'), 'eye', () => app.command('view.viewMode'), { key: isPhoneLayout() || document.documentElement?.dataset.platform === 'android' ? '' : 'Ctrl+Alt+V' }),
    menuItem(app.timer?.visible ? t('Close the class timer') : t('Class timer'), 'timer', () => app.command('timer.open')),
    menuItem(app.calculator?.visible ? t('Close the calculator') : t('Calculator'), 'calc', () => app.command('calc.open')),
    menuItem(app.spotlight?.on ? t('Turn the spotlight off') : t('Spotlight'), 'laser', () => app.command('spotlight'), { key: isPhoneLayout() || document.documentElement?.dataset.platform === 'android' ? '' : 'Ctrl+Alt+S' }),
    menuItem(app.spinner?.visible ? t('Close the spinner wheel') : t('Spinner wheel'), 'spinner', () => app.command('spinner.open')),
    lessonAvailable() ? menuItem(app.lessonRec?.recording ? t('Stop recording') : t('Record a lesson'), 'record', () => app.command('lesson.record'),
      { key: isPhoneLayout() ? '' : 'Ctrl+Alt+R', disabled: !!app.lessonRec?.busy && !app.lessonRec?.recording }) : null,
    menuItem(t('Cover answers again'), 'curtain', () => app.command('curtain.coverAll'), { disabled: !lifted })
  ];
}

export function openInsertPopover(app, anchor) {
  const body = h('div', { class: 'menu' },
    menuItem(t('Image…'), 'image', () => app.command('insert.image')),
    phoneAvailable() ? menuItem(t('Picture from phone…'), 'phone', () => app.command('insert.phone')) : null,
    menuItem(t('Document (Word, PowerPoint, PDF)…'), 'doc', () => app.command('insert.document')),
    menuItem(t('Table'), 'table', () => app.command('insert.table')),
    menuItem(t('Maths'), 'maths', () => app.command('insert.math')),
    menuItem(t('Formula graph'), 'graph', () => app.command('insert.graph')),
    menuItem(t('Answer cover'), 'curtain', () => app.command('insert.curtain')),
    voiceAvailable() ? menuItem(app.voice?.recording ? t('Stop recording') : t('Voice note'), 'mic', () => app.command('insert.voice')) : null,
    menuItem(t('Link to a board…'), 'link', () => app.command('insert.boardlink'), { key: '@' }),
    h('div', { class: 'menu-sep' }),
    menuItem(t('Paste from clipboard'), 'copy', () => app.command('edit.paste'), { key: 'Ctrl+V' }),
    menuItem(t('Templates…'), 'template', () => app.panels.templates())
  );
  openPopover(anchor, body, { key: 'insert' });
}

export function openMorePopover(app, anchor) {
  const body = h('div', { class: 'menu' },
    menuItem(t('Templates…'), 'template', () => app.panels.templates()),
    menuItem(t('Canvas…'), 'palette', () => app.panels.background()),
    menuItem(app.ruler.visible ? t('Hide ruler') : t('Show ruler'), 'ruler', () => app.command('ruler'), { key: 'Ctrl+R' }),
    h('div', { class: 'menu-sep' }),
    ...teachingItems(app),
    h('div', { class: 'menu-sep' }),
    menuItem(t('Select all'), 'select', () => app.command('edit.selectAll'), { key: 'Ctrl+A' }),
    menuItem(t('Export as PNG…'), 'export', () => app.command('export.png')),
    menuItem(t('Export as PDF…'), 'doc', () => app.command('export.pdf')),
    ...(app.canPrint() ? [menuItem(t('Print…'), 'doc', () => app.command('board.print'), { key: 'Ctrl+P' })] : []),
    menuItem(t('Save a copy…'), 'doc', () => app.command('board.save'), { key: 'Ctrl+S' }),
    menuItem(t('Open board…'), 'board', () => app.command('board.open'), { key: 'Ctrl+O' }),
    h('div', { class: 'menu-sep' }),
    menuItem(t('Share on this network…'), 'share', () => app.panels.sharing()),
    menuItem(t('Settings'), 'settings', () => app.panels.settings()),
    menuItem(t('Keyboard shortcuts'), 'help', () => app.showShortcuts()),
    menuItem(t('Check for updates…'), 'update', () => app.checkForUpdates({ force: true })),
    menuItem(t('About GazBoard'), 'board', () => app.showAbout()),
    menuItem(t('Clear canvas'), 'trash', () => app.command('edit.clear'), { danger: true })
  );
  openPopover(anchor, body, { key: 'more' });
}

export function openExportPopover(app, anchor) {
  const body = h('div', { class: 'menu' },
    menuItem(t('Export board as PNG…'), 'image', () => app.command('export.png')),
    menuItem(t('Export selection as PNG…'), 'image', () => app.command('export.pngSelection'), { disabled: !app.surface.selection.size }),
    menuItem(t('Export as PDF…'), 'doc', () => app.command('export.pdf')),
    menuItem(t('Export as SVG…'), 'export', () => app.command('export.svg')),
    ...(app.canPrint() ? [menuItem(t('Print…'), 'doc', () => app.command('board.print'), { key: 'Ctrl+P' })] : []),
    menuItem(t('Fit everything onto the paper'), 'shapes', () => app.command('page.fitContent'), { disabled: !app.store.pageCount }),
    menuItem(t('Replay how this board was drawn…'), 'play', () => app.command('board.replay'), { disabled: !app.store.count }),
    h('div', { class: 'menu-sep' }),
    menuItem(t('Save a copy (.gazboard)…'), 'doc', () => app.command('board.save'), { key: 'Ctrl+S' }),
    menuItem(t('Save this board as a template'), 'template', () => app.command('board.saveTemplate')),
    menuItem(t('Open a board file…'), 'board', () => app.command('board.open'), { key: 'Ctrl+O' }),
    h('div', { class: 'menu-sep' }),
    menuItem(t('Back up all my boards…'), 'folder', () => app.command('boards.backup')),
    menuItem(t('Restore from a backup…'), 'folderMove', () => app.command('boards.restore'))
  );
  openPopover(anchor, body, { key: 'export', placement: 'bottom', align: 'end' });
}

/** Refresh active states, the raised pen, and the little colour dots. */
/**
 * Pick up a pen - by id, not by colour.
 *
 * The tray used to decide "is this pen already in my hand?" by comparing the
 * colour in hand against the pen's own. That answers wrongly the moment two
 * pens are set to the same colour: both light up, and clicking either one is
 * read as a second click on the one already held, which opens the thickness
 * popover instead of switching pens. The id says which pen without ambiguity.
 */
export function choosePen(app, id, anchor) {
  if (app.viewMode) { app.hintViewMode(); return; }      // the pen is put down in View mode; its colour stays as it was
  const s = app.settings;
  const pen = penById(s, id);
  if (!pen) return;
  const held = app.tool === 'pen' && heldPenId(s) === id;
  s.activePen = id;
  rememberRecentPen(s, id);
  s.penColor = pen.color;
  s.penEffect = pen.effect;
  app.saveSettings();
  app.setTool('pen');
  app.syncUI();
  if (held && anchor) openToolPopover(app, anchor, 'pen'); else closePopover();
}

export function syncToolbar(app) {
  const bar = document.getElementById('toolbar');
  const s = app.settings;

  syncPagebar(app);
  bar.classList.toggle('hide-keys', s.showToolKeys === false);

  const held = heldPenId(s);
  for (const b of bar.querySelectorAll('.pen[data-pen]')) {
    const pen = penById(s, b.dataset.pen);
    if (!pen) continue;
    b.classList.toggle('active', app.tool === 'pen' && held === pen.id);
    // a recoloured pen has to LOOK recoloured, or the tray still shows the
    // colour it shipped with while writing in the one you chose
    // the painted colour, not the stored one: switching theme changes what the
    // barrel should look like without changing the pen at all
    const paint = inkPaint(pen.color) + '|' + pen.effect;
    if (b.dataset.paint !== paint) {
      const kbd = b.querySelector('.kbd');
      const dot = b.querySelector('.size-dot');
      b.innerHTML = penIcon(inkPaint(pen.color), pen.effect);
      if (dot) b.appendChild(dot);
      if (kbd) b.appendChild(kbd);
      b.dataset.paint = paint;
    }
  }
  const hl = bar.querySelector('.pen[data-tool="highlighter"]');
  if (hl) {
    hl.classList.toggle('active', app.tool === 'highlighter');
    // the badge is part of the button, so it has to be re-added when the
    // highlighter is repainted or recolouring silently drops the "H"
    const want = penIcon(s.highlighterColor, 'none', 'highlighter') + '<span class="kbd">H</span>';
    if (hl.dataset.paint !== s.highlighterColor) { hl.innerHTML = want; hl.dataset.paint = s.highlighterColor; }
  }
  const er = bar.querySelector('.pen[data-tool="eraser"]');
  if (er) er.classList.toggle('active', app.tool === 'eraser');

  /*
   * The finger button says which way round things are RIGHT NOW, and appears
   * only once there is a pen to be the other option. Its icon is the thing the
   * finger will do if you press it - a hand when the finger draws, a pen when
   * the finger is moving the board - which is the way a toggle reads when you
   * are looking at it rather than remembering it.
   */
  const fb = bar.querySelector('.tool[data-cmd="fingerInk"]');
  if (fb) {
    const offer = app.penSeenThisSession || s.inkWithFinger === 'no';
    fb.style.display = offer ? '' : 'none';
    const drawing = app.fingerInks;
    // Only repaint when it actually flips: syncUI runs on every tool change,
    // and rewriting a button's contents that often is work for nothing.
    const want = drawing ? 'hand' : 'pen';
    if (fb.dataset.face !== want) { fb.innerHTML = icon(want, 18); fb.dataset.face = want; }
    fb.classList.toggle('active', !drawing);
    fb.title = drawing
      ? t('Your finger draws — tap to move the board with it instead')
      : t('Your finger moves the board — tap to draw with it instead');
  }

  /*
   * On the phone bar the sticky note, text, shapes, emoji and the ruler live behind +, and the
   * pointing tools behind ⋯. Choosing one used to leave the bar looking exactly as before - no
   * pen lifted, nothing lit - so there was no telling a sticky note was in hand until a tap on
   * the board dropped one. The button they live behind lights up instead, and so does the item
   * itself inside the menu.
   */
  // (sideways, some of them have buttons of their own - then that button lights, not the menu's)
  const ownButton = (tool) => !!bar.querySelector(`.tool[data-tool="${tool}"]`);
  const addBtn = bar.querySelector('.tool[data-pop="add"]');
  if (addBtn) addBtn.classList.toggle('active', (['note', 'text', 'shape', 'emoji'].includes(app.tool) && !ownButton(app.tool))
    || (!!app.ruler?.visible && !bar.querySelector('.tool[data-cmd="ruler"]')));
  const moreBtn = bar.querySelector('.tool[data-pop="more"]');
  if (moreBtn) moreBtn.classList.toggle('active', ['select', 'lasso', 'pan', 'laser'].includes(app.tool) && !ownButton(app.tool));
  // a pen kept in the "more pens" menu lights that menu's button while it is in hand
  const pensBtn = bar.querySelector('.tool[data-pop="pens"]');
  if (pensBtn) pensBtn.classList.toggle('active', (app.tool === 'pen' && !bar.querySelector(`.pen[data-pen="${held}"]`))
    || (app.tool === 'highlighter' && !bar.querySelector('.pen[data-tool="highlighter"]')));

  for (const btn of bar.querySelectorAll('.tool')) {
    const t = btn.dataset.tool, c = btn.dataset.cmd;
    if (t) btn.classList.toggle('active', app.tool === t);
    if (c === 'ruler') btn.classList.toggle('active', app.ruler.visible);
    if (c === 'undo') btn.toggleAttribute('disabled', !app.store.canUndo);
    if (c === 'redo') btn.toggleAttribute('disabled', !app.store.canRedo);
    const dot = btn.querySelector('.dot');
    if (dot) dot.style.background = t === 'note' ? s.noteColor : t === 'text' ? s.textColor : s.shapeStroke;
  }
}
