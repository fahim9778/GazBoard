// Fluent-flavoured line icons. `icon(name, size)` returns an SVG string.

const P = {
  undo: 'M7 8h7.5a4.5 4.5 0 0 1 0 9H10M7 8l3-3M7 8l3 3',
  redo: 'M17 8H9.5a4.5 4.5 0 0 0 0 9H14M17 8l-3-3M17 8l-3 3',
  select: 'M5 3l14 7-6 1.6L10.5 18z',
  lasso: 'M12 4c4.4 0 8 2.4 8 5.4S16.4 15 12 15c-1.3 0-2.6-.2-3.7-.6M8.3 14.4C6.3 13.5 5 11.9 5 10 5 7 8.6 4.6 13 4.6M8 15c0 2-1 3-1 4a1.6 1.6 0 0 0 3 .4',
  pen: 'M4 20l1.2-4L16 5.2a2 2 0 0 1 2.8 0l.8.8a2 2 0 0 1 0 2.8L8.6 19.4 4 20zM14.5 6.7l3.3 3.3',
  highlighter: 'M6.5 19H4v-2.2l8.6-8.6 2.7 2.7L6.5 19zM13.6 6.9l2.2-2.2a1.7 1.7 0 0 1 2.4 0l1.6 1.6a1.7 1.7 0 0 1 0 2.4l-2.2 2.2M4 21.5h16',
  eraser: 'M8.6 20H20M4.7 16.3l6-6a2 2 0 0 1 2.9 0l4.5 4.5a2 2 0 0 1 0 2.9L15.6 20H9.3l-4.6-4.6a1 1 0 0 1 0-1.4zM9.5 11.5l5.6 5.6',
  group: 'M4 4h7v7H4zM13 13h7v7h-7zM11 8h2M8 11v2',
  ungroup: 'M3 3h6v6H3zM15 15h6v6h-6zM10.5 6.5l3-3M13.5 6.5l-3-3',
  emoji: 'M12 3a9 9 0 100 18 9 9 0 000-18M9 10h.01M15 10h.01M8.4 14.2a4.6 4.6 0 007.2 0',
  note: 'M4.5 4.5h15v9.6L14.1 19.5H4.5zM19.5 14.1h-5.4v5.4M8 9h8M8 12h5.5',
  text: 'M5 6.5V5h14v1.5M12 5v14M9 19h6',
  shapes: 'M4 13h7v7H4zM15.5 4l5 8h-10z',
  insert: 'M12 5v14M5 12h14',
  image: 'M4 5h16v14H4zM4 15l4.5-4.5 3.5 3.5 3-3L20 16M9 9.2a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0z',
  doc: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 15.5h6M9 9h3',
  template: 'M4 5h16v5H4zM4 12h7v7H4zM13 12h7v7h-7z',
  ruler: 'M3.5 14.5l11-11 6 6-11 11zM7 11l1.8 1.8M9.8 8.2l1.8 1.8M12.6 5.4l1.8 1.8',
  more: 'M6 12h.01M12 12h.01M18 12h.01',
  // Two machines with a line between them: this is about handing a board to
  // the computer across the room, not about posting it anywhere.
  share: 'M6.5 9.2a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM17.5 3.6a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM17.5 15a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM8.9 10.6l6.2-3.1M8.9 13.4l6.2 3.1',
  settings: 'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM19.4 13.5l1.7 1.1-1.9 3.3-2-.7a7.6 7.6 0 0 1-1.8 1l-.3 2.1h-3.8l-.3-2.1a7.6 7.6 0 0 1-1.8-1l-2 .7-1.9-3.3 1.7-1.1a7.7 7.7 0 0 1 0-2.1L4.6 10.4l1.9-3.3 2 .7a7.6 7.6 0 0 1 1.8-1l.3-2.1h3.8l.3 2.1c.6.3 1.2.6 1.8 1l2-.7 1.9 3.3-1.7 1.1c.1.7.1 1.4 0 2.1z',
  zoomIn: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16 16l4.5 4.5M8 11h6M11 8v6',
  zoomOut: 'M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14zM16 16l4.5 4.5M8 11h6',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  close: 'M6 6l12 12M18 6L6 18',
  record: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  phone: 'M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3zM11 18h2',
  search: 'M10.5 4a6.5 6.5 0 1 1 0 13a6.5 6.5 0 0 1 0-13zM15.4 15.4L20 20',
  back: 'M15 5l-7 7 7 7',
  chevronDown: 'M6 9l6 6 6-6',
  chevronUp: 'M6 15l6-6 6 6',
  plus: 'M12 5v14M5 12h14',
  chevronRight: 'M9 6l6 6-6 6',
  trash: 'M4.5 7h15M9.5 7V5h5v2M6.5 7l1 13h9l1-13M10 10.5v6.5M14 10.5v6.5',
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7',
  speaker: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4zM15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11',
  duo: 'M4 20l1-3.6L12.2 9.200l2.600 2.600L7.600 19zM4.500 10.500V6.500a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2.500M12.500 6.800h.01M16.500 8.500l3 3',
  bulb: 'M9.5 18h5M10.5 21h3M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.1V16h5v-.1c0-.8.4-1.6 1.1-2.1A6 6 0 0 0 12 3z',
  copy: 'M8 8h11v11H8zM5 16V5h11',
  folder: 'M3.5 6.5h6l2 2h9v10h-17z',
  folderMove: 'M3.5 6.5h6l2 2h9v10h-17zM9 13.5h6M12.5 11l2.5 2.5-2.5 2.5',
  paste: 'M9 4h6v3H9zM7 5.5H5.5V20h13V5.5H17M8.5 11h7M8.5 14.5h7M8.5 18h4',
  front: 'M4 8l8-4 8 4-8 4zM4 12l8 4 8-4M4 16l8 4 8-4',
  // the three ways an arrow can run between two things
  arrowStraight: 'M5 19L18 6M12 6h6v6',
  arrowElbow: 'M4 19h8V7h7M15 3.5L19 7l-4 3.5',
  arrowCurved: 'M4 19C5 9 11 6 18.5 6.5M14.5 3l4 3.5-3.6 3.8',
  lock: 'M6.5 10.5h11V20h-11zM9 10.5V8a3 3 0 0 1 6 0v2.5',
  unlock: 'M6.5 10.5h11V20h-11zM9 10.5V8a3 3 0 0 1 5.8-1',
  board: 'M3 5h18v11H3zM12 16v3M8.5 19h7',
  pages: 'M3.5 4.5h17v15h-17zM9 4.5v15M5.5 7.8h1.5M5.5 11.3h1.5M5.5 14.8h1.5',
  grid: 'M4 4h16v16H4zM4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16',
  palette: 'M12 3a9 9 0 0 0 0 18c1 0 1.6-.7 1.6-1.5 0-.4-.2-.8-.5-1-.3-.3-.4-.6-.4-1 0-.8.7-1.5 1.5-1.5H16a5 5 0 0 0 5-5c0-4.4-4-8-9-8zM7.5 12.5a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4zM10 8.6a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4zM14.4 8.6a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4zM17.4 12a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z',
  export: 'M12 15V4M12 4L8 8M12 4l4 4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  help: 'M12 4a8 8 0 1 1 0 16 8 8 0 0 1 0-16zM9.7 9.6a2.3 2.3 0 1 1 3 2.2c-.5.2-.8.7-.8 1.2v.6M12 16.6h.01',
  duplicate: 'M9 3h9a3 3 0 0 1 3 3v9M6 7h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2z',
  update: 'M12 3v11m0 0 4-4m-4 4-4-4M4.5 15v3a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5v-3',
  hand: 'M9 11V5.6a1.35 1.35 0 0 1 2.7 0V11m0-.6V4.6a1.35 1.35 0 0 1 2.7 0v5.8m0-.4V6.2a1.35 1.35 0 0 1 2.7 0v6.9m-8.1-2V9a1.35 1.35 0 0 0-2.7 0v5.4c0 3.4 2.5 5.9 5.9 5.9h1.3c2.7 0 4.9-2.2 4.9-4.9v-2.3',
  laser: 'M12 10.7a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 1 0 0-2.6M12 6.4a5.6 5.6 0 1 0 0 11.2 5.6 5.6 0 1 0 0-11.2M12 2.4v2.1M12 19.5v2.1M2.4 12h2.1M19.5 12h2.1',
  table: 'M4 5h16v14H4zM4 10h16M4 15h16M9.5 5v14M14.5 5v14',
  maths: 'M17 5H7l6 7-6 7h10',
  graph: 'M4 3v17h17M7 16c2.5-7 4.5-10 6.5-6s3.5 3 6-5',
  spinner: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 3v9l7.8 4.5M12 12 4.2 16.5M12 1.5v3',
  rowAdd: 'M4 4h16v5H4zM4 9h16v5H4M12 17v5M9.5 19.5h5',
  rowDel: 'M4 4h16v5H4zM4 9h16v5H4M9.5 19.5h5',
  colAdd: 'M4 4h5v16H4zM9 4h5v16H9M19 9v6M16 12h6',
  colDel: 'M4 4h5v16H4zM9 4h5v16H9M16 12h6',
  // a screen on a stand with a play mark: presenting
  present: 'M3 4h18v12H3zM12 16v4M8 20h8M10.2 7.6v4.8l4-2.4z',
  // the calculator: its screen and its keys
  calc: 'M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8.5 7h7M8.8 12h.01M12 12h.01M15.2 12h.01M8.8 16.5h.01M12 16.5h.01M15.2 16.5h.01',
  // a stopwatch: the class timer
  timer: 'M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 9v4.2l2.6 1.6M10 2.5h4M12 2.5V5M18.6 6.4l1.2-1.2',
  pause: 'M8.5 5.5v13M15.5 5.5v13',
  play: 'M7.5 5.2l11 6.8-11 6.8z',
  eye: 'M2.5 12C3.8 10 7.3 6 12 6s8.2 4 9.5 6c-1.3 2-4.8 6-9.5 6s-8.2-4-9.5-6zM12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z',
  // a card lying over some lines: an answer cover
  curtain: 'M4 4h16v6H4zM4 14h16M4 18h10M7 7h10',
  link: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1'
};

export function icon(name, size = 20, stroke = 1.6) {
  const d = P[name] || P.more;
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
}

export function hasIcon(name) { return !!P[name]; }
