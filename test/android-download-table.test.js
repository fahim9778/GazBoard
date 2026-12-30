'use strict';
// The table of downloads on a release page lists what is really there: no file, no row, no dead link.
// (Named android-* so that npm run test:android, and with it test:all, picks it up.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { downloadTable, withTable, START, END } = require('../scripts/download-table.js');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const REPO = 'https://github.com/fahim9778/GazBoard/releases';
const V = '9.9.9';
const NAMES = {
  windows: [`GazBoard-Setup-${V}.exe`, `GazBoard-Setup-${V}.exe.blockmap`, `GazBoard-${V}-portable.exe`, `GazBoard-${V}-store.appx`, 'latest.yml'],
  linux: [`GazBoard-${V}.AppImage`, `GazBoard-${V}.AppImage.zsync`, `gazboard_${V}_amd64.deb`],
  macos: [`GazBoard-${V}-arm64.dmg`, `GazBoard-${V}.dmg`, `GazBoard-${V}-arm64-mac.zip`, `GazBoard-${V}-mac.zip`, 'latest-mac.yml']
};
const asset = (tag) => (name) => ({ name, size: 5, state: 'uploaded', url: `${REPO}/download/${tag}/${name}` });
const release = (...builds) => ({ tagName: 'v' + V, url: `${REPO}/tag/v${V}`, body: '## What\'s new\n\nThings.\n', assets: builds.flatMap((b) => NAMES[b]).map(asset('v' + V)) });
const android = { tagName: `android-${V}-v2`, assets: [`GazBoard-Android-${V}.apk`, 'SHA256SUMS.txt'].map(asset(`android-${V}-v2`)) };
const links = (text) => [...text.matchAll(/\]\((https:[^)]+)\)/g)].map((m) => m[1]);
const files = (text) => links(text).filter((l) => l.includes('/download/')).map((l) => l.split('/').pop());

test('every build there: a row for each kind of computer, and none for the files only updaters read', () => {
  const t = downloadTable(release('windows', 'linux', 'macos'), android);
  assert.deepEqual(files(t.text), [`GazBoard-Setup-${V}.exe`, `GazBoard-${V}-portable.exe`, `GazBoard-${V}-arm64.dmg`, `GazBoard-${V}.dmg`, `GazBoard-${V}.AppImage`, `gazboard_${V}_amd64.deb`, `GazBoard-Android-${V}.apk`], t.text);
  assert.deepEqual(t.missing, [], t.text);
  assert.ok(!/Not here yet/.test(t.text), t.text);
  const table = t.text.split('\n').filter((l) => l.startsWith('|'));
  assert.ok(table.every((l) => l.split('|').length === 4), `every row needs two columns:\n${table.join('\n')}`);
});

test('a build that failed leaves no row and no link, and is named instead - whichever builds failed', () => {
  const all = ['windows', 'linux', 'macos'], called = { windows: 'Windows', linux: 'Linux', macos: 'Mac' };
  for (let bits = 0; bits < 8; bits++) {
    const ok = all.filter((_, i) => bits & (1 << i)), rel = release(...ok), t = downloadTable(rel, null);
    const there = new Set(rel.assets.map((a) => a.url)), dead = links(t.text).filter((l) => l.includes('/download/') && !there.has(l));
    assert.deepEqual(dead, [], `built: ${ok.join(', ') || 'nothing'}\n${t.text}`);
    assert.deepEqual([...t.missing].sort(), all.filter((b) => !ok.includes(b)).map((b) => called[b]).sort(), t.text);
    for (const shop of ['https://play.google.com/store/apps/details?id=com.gazboard.app', 'https://apps.microsoft.com/detail/9NXDZL9B284W']) assert.ok(t.text.includes(`<a href='${shop}'><img src='https://`), `no link to ${shop}:\n${t.text}`);
    assert.ok(t.text.includes('web version'), t.text);
  }
});

test('a file half uploaded, empty, or of another version is not offered', () => {
  const rel = release('linux');
  rel.assets.push({ ...asset('v' + V)(`GazBoard-Setup-${V}.exe`), state: 'starter' }, { ...asset('v' + V)(`GazBoard-${V}-arm64.dmg`), size: 0 }, asset('v' + V)('GazBoard-Setup-9.9.90.exe'), asset('v' + V)('GazBoard-Setup-9x9x9.exe'));
  assert.deepEqual(files(downloadTable(rel).text), [`GazBoard-${V}.AppImage`, `gazboard_${V}_amd64.deb`]);
});

test('the notes stay as written, and running it again replaces the table instead of adding another', () => {
  const first = release('windows'), once = withTable(first.body, downloadTable(first).text);
  assert.ok(once.startsWith('## What\'s new\n\nThings.\n\n' + START), once);
  const later = release('windows', 'macos', 'linux'), twice = withTable(once.replace(/\n/g, '\r\n'), downloadTable(later).text);
  assert.equal(twice.split(START).length, 2, twice);
  assert.equal(twice.split(END).length, 2, twice);
  assert.ok(twice.includes(`GazBoard-${V}-arm64.dmg`) && !twice.includes('Not here yet'), twice);
  assert.equal(withTable(twice, downloadTable(later).text), twice, 'a third run changes nothing');
  assert.ok(withTable('', 'x').startsWith(START), 'a release without any text');
});

test('the release runs it after all three builds, also when one of them failed', () => {
  const release = read('.github/workflows/release.yml'), job = (/\n  downloads:\n([\s\S]*?)\n  web:\n/.exec(release) || [])[1] || '';
  assert.match(job, /needs: \[windows, linux, macos\]/, job);
  assert.match(job, /if: \$\{\{ !cancelled\(\) && startsWith\(github\.ref, 'refs\/tags\/'\) \}\}/, job);
  assert.match(job, /uses: \.\/\.github\/workflows\/downloads\.yml/, job);
});
