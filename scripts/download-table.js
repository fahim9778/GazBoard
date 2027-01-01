#!/usr/bin/env node
/*
 * The "Which one do I download?" table on a release page.
 *
 * It is made after the builds, from the files that are really on the release - never from a list of the
 * files there ought to be. A build that failed has no file, so it gets no row and there is no dead link;
 * it is named underneath instead. When that build is run again and works, the table is made again.
 *
 *   node scripts/download-table.js release.json [android.json] > notes.md
 *
 * release.json: gh release view vX.Y.Z --json tagName,url,body,assets. android.json: the same for the
 * Android release of that version, if there is one. Prints the release's text with the table in it, and
 * replaces a table that is already there. .github/workflows/downloads.yml runs it.
 */
'use strict';

const START = '<!-- downloads:start -->', END = '<!-- downloads:end -->';
const PLAY = 'https://play.google.com/store/apps/details?id=com.gazboard.app';
const STORE = 'https://apps.microsoft.com/detail/9NXDZL9B284W';
// the stores' own badges, as in the README; a release page needs the whole address of a picture
const badge = (link, picture, says) => `<a href='${link}'><img src='${picture}' height='56' alt='${says}'></a>`;
const PLAY_BADGE = badge(PLAY, 'https://play.google.com/intl/en_us/badges/static/images/badges/en_badge_web_generic.png', 'Get it on Google Play');
const STORE_BADGE = badge(STORE, 'https://raw.githubusercontent.com/fahim9778/GazBoard/main/docs/badges/msstore.svg', 'Download from the Microsoft Store');
const WEB = 'https://gazboard.fahim9778.workers.dev/';

/** What each build leaves on the release. `v` is the version with its dots escaped. */
const DESKTOP = [
  { family: 'Windows', device: '**Windows** 10 or 11', label: 'Installer (.exe)', file: (v) => `^GazBoard-Setup-${v}\\.exe$` },
  { family: 'Windows', device: '**Windows**, without installing', label: 'Portable (.exe)', file: (v) => `^GazBoard-${v}-portable\\.exe$` },
  { family: 'Mac', device: '**Mac** with an Apple chip (M1 or newer)', label: 'Apple chip (.dmg)', file: (v) => `^GazBoard-${v}-arm64\\.dmg$` },
  { family: 'Mac', device: '**Mac** with an Intel chip', label: 'Intel (.dmg)', file: (v) => `^GazBoard-${v}(-x64)?\\.dmg$` },
  { family: 'Linux', device: '**Linux**, any', label: 'AppImage', file: (v) => `^GazBoard-${v}(-x86_64)?\\.AppImage$` },
  { family: 'Linux', device: '**Ubuntu, Debian, Mint**', label: 'Package (.deb)', file: (v) => `^gazboard_${v}_amd64\\.deb$` }
];

const ready = (assets) => (assets || []).filter((a) => a && a.name && a.url && a.size > 0 && (!a.state || a.state === 'uploaded'));

/** The table, and which kinds of computer have nothing on this release. */
function downloadTable(release, android = null) {
  const version = String(release.tagName || '').replace(/^v/, ''), v = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const files = ready(release.assets), rows = [], got = new Set();
  rows.push(['**Windows**, from the store', STORE_BADGE]);
  for (const d of DESKTOP) {
    const re = new RegExp(d.file(v), 'i'), hit = files.find((a) => re.test(a.name));
    if (!hit) continue;
    got.add(d.family);
    rows.push([d.device, `[${d.label}](${hit.url})`]);
  }
  const apk = android && ready(android.assets).find((a) => /\.apk$/i.test(a.name));
  rows.push(['**Android** phone or tablet', PLAY_BADGE]);
  if (apk) rows.push(['**Android**, without the store', `[APK file](${apk.url})`]);
  rows.push(['**Any device**, in the browser', `[Open the web version](${WEB})`]);
  const missing = [...new Set(DESKTOP.map((d) => d.family))].filter((f) => !got.has(f));
  const lines = ['## Which one do I download?', '', '| Your device | Download |', '| --- | --- |', ...rows.map((r) => `| ${r.join(' | ')} |`), ''];
  if (missing.length) lines.push(`Not here yet for ${missing.join(' and ')}: that build is still on its way. Until then, use [an earlier version](${String(release.url || '').replace(/\/tag\/.*$/, '') || 'https://github.com/fahim9778/GazBoard/releases'}).`, '');
  lines.push(`New versions can reach Google Play and the Microsoft Store a little later, as each store checks them first.`);
  return { text: lines.join('\n'), rows, missing };
}

/** The release's text with the table under it; an older table is replaced, the rest is left as written. */
function withTable(body, table) {
  let text = String(body || '').replace(/\r\n/g, '\n');
  for (let i = text.indexOf(START); i >= 0; i = text.indexOf(START)) {
    const j = text.indexOf(END, i);
    text = text.slice(0, i).trimEnd() + '\n' + (j < 0 ? '' : text.slice(j + END.length));
  }
  return `${text.trim()}\n\n${START}\n${table}\n${END}\n`.replace(/^\n+/, '');
}

module.exports = { downloadTable, withTable, START, END };

if (require.main === module) {
  const fs = require('node:fs'), read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const [, , file, androidFile] = process.argv;
  if (!file) { console.error('usage: node scripts/download-table.js release.json [android.json]'); process.exit(2); }
  const release = read(file), android = androidFile && fs.existsSync(androidFile) && fs.statSync(androidFile).size ? read(androidFile) : null;
  const t = downloadTable(release, android);
  console.error(`${t.rows.length} rows; nothing yet for: ${t.missing.join(', ') || 'none, all there'}`);
  process.stdout.write(withTable(release.body, t.text));
}
