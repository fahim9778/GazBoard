'use strict';
/*
 * One GazBoard at a time - without ever leaving the person stuck.
 *
 * GazBoard lets only one copy run, so a second start hands over to the first
 * (which brings its window forward) and closes. That goes wrong when the first
 * copy is there but cannot answer: frozen, half-way through closing, or left
 * behind by a laptop that slept on it. Every double-click then hands over to
 * nothing and closes again, with no window and no message.
 *
 * So the hand-over is answered. The first copy writes down its process id when
 * it starts, and answers each hand-over by writing back the token it was given.
 * A second copy that gets no answer within a few seconds knows the first one is
 * stuck, and offers to close it and start fresh.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ID_FILE = 'instance.json';
const ACK_FILE = 'instance-ack.json';

/** The running copy says who it is. */
function writeIdentity(dir, pid = process.pid) {
  try { fs.writeFileSync(path.join(dir, ID_FILE), JSON.stringify({ pid, started: Date.now() })); } catch { /* not fatal */ }
}

function readIdentity(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, ID_FILE), 'utf8'));
    return v && Number.isInteger(v.pid) ? v : null;
  } catch { return null; }
}

/** The running copy answers a hand-over. */
function acknowledge(dir, token) {
  if (typeof token !== 'string' || !token) return;
  try { fs.writeFileSync(path.join(dir, ACK_FILE), JSON.stringify({ token, at: Date.now() })); } catch { /* not fatal */ }
}

const newToken = () => crypto.randomBytes(12).toString('hex');

/** Did the running copy answer this token within `ms`? Looks every 100 ms. */
async function waitForAck(dir, token, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, ACK_FILE), 'utf8'));
      if (v && v.token === token) return true;
    } catch { /* not yet */ }
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Is a process with this id still there? */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Close a stuck copy, and wait (up to `ms`) until it is gone. */
async function endStuck(pid, ms = 5000) {
  if (!isAlive(pid) || pid === process.pid) return !isAlive(pid);
  try { process.kill(pid); } catch { /* already gone, or not ours */ }
  const end = Date.now() + ms;
  while (isAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 150));
  if (isAlive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* nothing more to do */ } await new Promise((r) => setTimeout(r, 400)); }
  return !isAlive(pid);
}

module.exports = { writeIdentity, readIdentity, acknowledge, newToken, waitForAck, isAlive, endStuck, ID_FILE, ACK_FILE };
