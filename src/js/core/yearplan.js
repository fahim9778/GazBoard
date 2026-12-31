/*
 * The planner templates: a year on one board, a month to write in, and a week of lessons.
 *
 * Nothing in them is typed in by hand for one year. The days come from the calendar itself, the names
 * of months and days from the language GazBoard is in, and which day a week starts on (and which days
 * are the weekend) from the country the device is set to - Sunday to Thursday in Dhaka, Monday to
 * Friday in Berlin. From December on it is next year's planner that is offered: nobody plans a year
 * that has three weeks left.
 */
import { uid } from './util.js';
import { t, currentLanguage, direction } from '../i18n.js';

/** The year being planned, and the month a month page is for. */
export function planningFor(now = new Date()) {
  const dec = now.getMonth() === 11;
  return { year: now.getFullYear() + (dec ? 1 : 0), month: dec ? 0 : now.getMonth() };
}

/** The month after that one: next month's page is made in the last days of this one. */
export const monthAfter = ({ year, month }) => (month === 11 ? { year: year + 1, month: 0 } : { year, month: month + 1 });

/** Where the week starts and which days are its weekend: 0 is Sunday. */
export function weekRules(locale, zone) {
  try {
    if (!locale) { locale = (typeof navigator !== 'undefined' && navigator.language) || 'en-GB'; zone = zone || new Intl.DateTimeFormat().resolvedOptions().timeZone; }
    const l = new Intl.Locale(locale);
    // The calendar data every system shares has Bangladesh resting on Saturday and Sunday; it is Friday and
    // Saturday. And many computers there run in English (US), so the clock's own place counts too.
    if (l.maximize().region === 'BD' || zone === 'Asia/Dhaka') return { first: 0, weekend: [5, 6] };
    const info = l.getWeekInfo ? l.getWeekInfo() : l.weekInfo;
    if (info) return { first: info.firstDay % 7, weekend: info.weekend.map((d) => d % 7) };
  } catch { /* an odd locale: the usual week */ }
  return { first: 1, weekend: [6, 0] };
}

const fmt = (o) => new Intl.DateTimeFormat(currentLanguage(), { ...o, calendar: 'gregory' });
export const yearText = (y) => new Intl.NumberFormat(currentLanguage(), { useGrouping: false }).format(y);
const dayText = (d) => new Intl.NumberFormat(currentLanguage(), { useGrouping: false }).format(d);
export const monthName = (y, m) => fmt({ month: 'long' }).format(new Date(y, m, 1));
// 3 January 2027 was a Sunday, so day d of the week is 3 + d
const weekdayName = (d, width) => fmt({ weekday: width }).format(new Date(2027, 0, 3 + d));

/** The weeks of a month as rows of seven day numbers, 0 where the day belongs to another month. */
export function monthRows(y, m, first) {
  const lead = (new Date(y, m, 1).getDay() - first + 7) % 7, days = new Date(y, m + 1, 0).getDate();
  const rows = [];
  for (let i = 0; i < lead + days; i++) {
    if (i % 7 === 0) rows.push(new Array(7).fill(0));
    if (i >= lead) rows[rows.length - 1][i % 7] = i - lead + 1;
  }
  return rows;
}

const words = (text, x, y, w, size, o = {}) => ({
  id: uid('t'), type: 'text', x, y, w, h: size * 1.5, text, fontSize: size, color: '#201f1e',
  align: 'left', valign: 'middle', rotation: 0, bold: true, font: 'ui', ...o
});
const COLORS = ['#eceafb', '#deecf9', '#d9f0f1', '#e4f1d5', '#fbe9dc', '#f0e8f8'];
const grid = (x, y, w, h, rows, cols, cells, color, fontSize) => ({
  id: uid('tb'), type: 'table', x, y, w, h, rows, cols, rotation: 0, stroke: '#a19f9d', fill: '#ffffff',
  lineWidth: 1.5, headerRow: true, headerColor: color, cells, fontSize
});
/** Arabic reads its weeks from the right. */
const col = (c, n = 7) => (direction() === 'rtl' ? n - 1 - c : c);

/** All twelve months, each a table that can be written over, moved or recoloured. */
export function yearBoard({ year } = planningFor()) {
  const { first } = weekRules(), W = 308, H = 252, GX = 44, GY = 72, out = [];
  const wide = 4 * W + 3 * GX, left = -wide / 2, top = -470;
  out.push(words(yearText(year), left, top - 92, wide, 56, { align: 'center' }));
  for (let m = 0; m < 12; m++) {
    const x = left + col(m % 4, 4) * (W + GX), y = top + 44 + Math.floor(m / 4) * (H + GY);
    const cells = {};
    for (let c = 0; c < 7; c++) cells['0,' + col(c)] = weekdayName((first + c) % 7, 'narrow');
    const weeks = monthRows(year, m, first);
    weeks.forEach((row, r) => row.forEach((d, c) => { if (d) cells[(r + 1) + ',' + col(c)] = dayText(d); }));
    out.push(words(monthName(year, m), x, y - 40, W, 24, { align: 'center' }));
    out.push(grid(x, y, W, (H / 7) * (weeks.length + 1), weeks.length + 1, 7, cells, COLORS[m % COLORS.length], 15));
  }
  return out;
}

/** One month, with room to write in every day. The numbers belong to the grid: they move with it. */
export function monthBoard({ year, month } = planningFor()) {
  const { first } = weekRules(), rows = monthRows(year, month, first), CW = 190, CH = 130;
  const W = CW * 7, H = CH * rows.length, x = -W / 2, y = -H / 2, HEAD = 44;
  const gid = uid('g'), heads = {}, out = [];
  for (let c = 0; c < 7; c++) heads['0,' + col(c)] = weekdayName((first + c) % 7, 'long');
  out.push(words(fmt({ month: 'long', year: 'numeric' }).format(new Date(year, month, 1)), x, y - HEAD - 84, W, 48, { align: direction() === 'rtl' ? 'right' : 'left' }));
  out.push({ ...grid(x, y - HEAD, W, HEAD, 1, 7, heads, COLORS[month % COLORS.length], 18), groupId: gid });
  out.push({ ...grid(x, y, W, H, rows.length, 7, {}, '#ffffff', 18), headerRow: false, groupId: gid });
  rows.forEach((row, r) => row.forEach((d, c) => {
    if (d) out.push(words(dayText(d), x + col(c) * CW + 10, y + r * CH + 6, 44, 20, { color: '#605e5c', groupId: gid }));
  }));
  return out;
}

/** A week of lessons: the days this country teaches on, and what each one needs. */
export function lessonBoard() {
  const { first, weekend } = weekRules(), days = [];
  for (let c = 0; c < 7; c++) { const d = (first + c) % 7; if (!weekend.includes(d)) days.push(d); }
  const heads = [t('Day'), t('Topic'), t('Activities'), t('Materials'), t('Homework')], cells = {};
  heads.forEach((w, c) => { cells['0,' + col(c, 5)] = w; });
  days.forEach((d, r) => { cells[(r + 1) + ',' + col(0, 5)] = weekdayName(d, 'long'); });
  const W = 1300, H = 110 * (days.length + 1), x = -W / 2, y = -H / 2, right = direction() === 'rtl';
  return [
    words(t('Lesson plan'), right ? x + W / 2 : x, y - 84, W / 2, 44, { align: right ? 'right' : 'left' }),
    words(t('Week of:'), right ? x : x + W / 2, y - 66, W / 2, 22, { align: right ? 'right' : 'left', bold: false }),
    grid(x, y, W, H, days.length + 1, 5, cells, COLORS[1], 20)
  ];
}
