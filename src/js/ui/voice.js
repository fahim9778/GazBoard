// Voice notes: a short recording pinned to a spot on the board.
//
// Press the microphone, say what this step is about, press Done: a small pill with a speaker and
// the length lands on the board. Anyone who opens the board later taps it and hears you. It is an
// object like any other - drag it, copy it, delete it, undo it.
//
// The sound is kept INSIDE the note, as a compact voice recording (Opus, about 4 KB a second), so
// it goes wherever the board goes - saved, exported as a .gazboard, backed up, sent over Wi-Fi,
// copied and pasted - with nothing to look after separately. That is also why a note is capped at
// three minutes: long enough for any explanation, small enough to keep boards light.
//
// The microphone is the one chosen in Settings (shared with Record a lesson), or the usual one.

import { t } from '../i18n.js';
import { h } from './popover.js';
import { icon } from './icons.js';
import { uid } from '../core/util.js';
import { voiceTime, voiceWaveSpan, drawObject } from '../core/render.js';
import { voiceOpen } from '../core/hit.js';
import { liveBox } from '../core/connectors.js';
import { followSelectionBar, syncVoiceButton } from './contextmenu.js';
import { openMicrophone } from '../lesson.js';

export const VOICE_MAX_S = 180;
const VOICE_BITRATE = 32000;
const WAVE_BARS = 40;
const OPEN_MS = 220, CLOSE_MS = 180;   // the pill opening up into a player, and folding back
const ease = (k) => 1 - Math.pow(1 - Math.max(0, Math.min(1, k)), 3);
const METER_BARS = 18;     // the live bars while recording

/** Can this copy of GazBoard record a voice note? */
export function voiceAvailable() {
  return typeof window !== 'undefined' && typeof MediaRecorder === 'function'
    && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function recordingType() {
  const want = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm'];
  for (const m of want) { try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* ask the next */ } }
  return '';
}

const asDataUrl = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result || ''));
  r.onerror = () => rej(r.error || new Error('could not read the recording'));
  r.readAsDataURL(blob);
});

/** Squeeze a list of loudness samples into `n` bars, scaled so the loudest is a full bar. */
export function waveOf(levels, n = WAVE_BARS) {
  if (!levels.length) return [];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * levels.length / n), b = Math.max(a + 1, Math.floor((i + 1) * levels.length / n));
    let m = 0;
    for (let j = a; j < b && j < levels.length; j++) m = Math.max(m, levels[j]);
    out.push(m);
  }
  const top = Math.max(...out) || 1;
  // square root: quiet words still show, and a loud voice does not turn every bar into a full one
  return out.map((v) => Math.round(Math.min(1, Math.sqrt(v / top)) * 100) / 100);
}

export class VoiceNotes {
  constructor(app) {
    this.app = app;
    this.rec = null;          // the recording under way
    this.bar = null;          // its bar on screen
    this.player = null;       // { id, audio, raf, ended } - the note itself is the player, drawn by the board
    this.busy = false;
    // while a note plays, the board draws it with its progress, over the board but under the selection box
    this.fold = null;         // a player folding back into its pill: { id, live, t0 }
    app.surface?.underlays?.push((ctx) => this.drawPlaying(ctx));
    // taps anywhere on the opened-up pill belong to it
    voiceOpen.at = (p) => this.openAt(p);
    // a press anywhere else on the board folds the player away
    app.surface?.canvas?.addEventListener('pointerdown', (e) => {
      if (!this.player) return;
      const sf = app.surface, r = sf.canvas.getBoundingClientRect();
      const w = sf.cam.toWorld(e.clientX - r.left, e.clientY - r.top);
      // folded, not stopped: a teacher can keep drawing while the explanation plays
      if (!this.openAt(w, 8 / sf.cam.z)) this.setOpen(this.player, 0);
    }, true);
    // while it is open, the selection box goes round the whole player, not the folded pill under it
    if (app.surface) app.surface.selectionBoxFor = (id) => this.openBox(id);
    // and so do arrows, their dots and the bar above the selection: all of them go by the box it has on screen
    liveBox.of = (o) => (o && o.type === 'voice' ? this.openBox(o.id) : null);
  }

  get recording() { return !!this.rec; }

  /** The microphone button: start, or finish the one under way. */
  toggle(at = null) { return this.rec ? this.finish(true) : this.start(at); }

  async start(at = null) {
    if (this.rec || this.busy) return false;
    if (!voiceAvailable()) { this.app.toast(t('This device cannot record sound'), 'help', 5000); return false; }
    if (this.app.lessonRec?.recording) { this.app.toast(t('A lesson is being recorded. Stop it first, then add a voice note.'), 'help', 5000); return false; }
    this.closePlayer();
    this.busy = true;
    let res;
    try { res = await openMicrophone(this.app.settings.micId); } finally { this.busy = false; }
    if (!res || !res.stream) {
      this.app.toast(t('GazBoard could not use a microphone ({why}).', { why: (res && res.why) || t('none found') }), 'help', 6000);
      return false;
    }
    const stream = res.stream;
    const mimeType = recordingType();
    let mr;
    try { mr = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: VOICE_BITRATE }); }
    catch { try { mr = new MediaRecorder(stream); } catch (e) { stream.getTracks().forEach((k) => k.stop()); this.app.toast(t('This device cannot record sound'), 'help', 5000); return false; } }
    const rec = { stream, mr, chunks: [], levels: [], started: performance.now(), pausedMs: 0, pausedAt: 0, at, timer: 0, ctx: null, analyser: null, buf: null };
    mr.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); });
    // how loud, ten times a second: for the level meter now and the little wave on the note later
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      rec.ctx = new AC();
      const src = rec.ctx.createMediaStreamSource(stream);
      rec.analyser = rec.ctx.createAnalyser();
      rec.analyser.fftSize = 1024;
      src.connect(rec.analyser);
      rec.buf = new Float32Array(rec.analyser.fftSize);
    } catch { rec.analyser = null; }
    this.rec = rec;
    mr.start(250);
    this.showBar();
    rec.timer = setInterval(() => this.tick(), 100);
    return true;
  }

  /** Seconds recorded so far, paused stretches left out. */
  elapsed(rec = this.rec) {
    if (!rec) return 0;
    const now = rec.pausedAt || performance.now();
    return (now - rec.started - rec.pausedMs) / 1000;
  }

  get paused() { return !!(this.rec && this.rec.pausedAt); }

  /** Pause the recording, or carry on with it. Nothing is recorded in between. */
  pauseResume() {
    const rec = this.rec;
    if (!rec) return false;
    try {
      if (rec.pausedAt) { rec.mr.resume(); rec.pausedMs += performance.now() - rec.pausedAt; rec.pausedAt = 0; }
      else { rec.mr.pause(); rec.pausedAt = performance.now(); }
    } catch { return false; }
    if (this.bar) {
      this.bar.classList.toggle('paused', !!rec.pausedAt);
      const b = this.bar.querySelector('[data-voice-pause]');
      b.innerHTML = icon(rec.pausedAt ? 'mic' : 'pause', 16);
      b.title = rec.pausedAt ? t('Resume') : t('Pause');
      b.setAttribute('aria-label', b.title);
      this.bar.querySelector('.vn-label').textContent = rec.pausedAt ? t('Paused') : t('Recording a voice note');
    }
    return true;
  }

  /** Ten times a second: the time, the meter, and the stop at three minutes. */
  tick() {
    const rec = this.rec;
    if (!rec || rec.pausedAt) return;
    const s = this.elapsed(rec);
    let rms = 0;
    if (rec.analyser) {
      rec.analyser.getFloatTimeDomainData(rec.buf);
      let sum = 0;
      for (let i = 0; i < rec.buf.length; i++) sum += rec.buf[i] * rec.buf[i];
      rms = Math.sqrt(sum / rec.buf.length);
    }
    // the raw loudness is kept for the note's wave; the meter shows it boosted, so a normal voice fills it
    rec.levels.push(rms);
    if (this.bar) {
      this.bar.querySelector('.vn-time').textContent = voiceTime(s) + ' / ' + voiceTime(VOICE_MAX_S);
      // the newest bar comes in on the right and the older ones slide left, like a voice recorder
      const bars = this.bar.querySelectorAll('.vn-level i');
      const recent = rec.levels.slice(-bars.length);
      bars.forEach((b, i) => {
        const v = recent[i - (bars.length - recent.length)];
        b.style.transform = `scaleY(${v == null ? 0.1 : Math.max(0.1, Math.min(1, Math.sqrt(v * 6)))})`;
      });
    }
    if (s >= VOICE_MAX_S) this.finish(true);
  }

  showBar() {
    this.hideBar();
    const pause = h('button', { class: 'vn-pause', 'data-voice-pause': '1', title: t('Pause'), 'aria-label': t('Pause'), html: icon('pause', 16), onclick: () => this.pauseResume() });
    const done = h('button', { class: 'btn primary vn-done', 'data-voice-done': '1', onclick: () => this.finish(true) }, t('Done'));
    const cancel = h('button', { class: 'btn vn-cancel', 'data-voice-cancel': '1', onclick: () => this.finish(false) }, t('Cancel'));
    this.bar = h('div', { class: 'vn-bar', role: 'status', 'aria-live': 'polite' },
      h('span', { class: 'vn-dot', 'aria-hidden': 'true' }),
      h('span', { class: 'vn-label' }, t('Recording a voice note')),
      h('span', { class: 'vn-time' }, voiceTime(0) + ' / ' + voiceTime(VOICE_MAX_S)),
      h('span', { class: 'vn-level', 'aria-hidden': 'true' }, ...Array.from({ length: METER_BARS }, () => h('i'))),
      pause, done, cancel);
    document.body.appendChild(this.bar);
  }

  hideBar() { if (this.bar) this.bar.remove(); this.bar = null; }

  /** Stop recording. `keep`: pin it to the board; otherwise it is thrown away. */
  async finish(keep = true) {
    const rec = this.rec;
    if (!rec) return null;
    this.rec = null;
    clearInterval(rec.timer);
    this.hideBar();
    const dur = this.elapsed(rec);
    const stopped = new Promise((res) => { rec.mr.addEventListener('stop', res, { once: true }); setTimeout(res, 1500); });
    try { if (rec.mr.state !== 'inactive') rec.mr.stop(); } catch { /* already stopped */ }
    await stopped;
    rec.stream.getTracks().forEach((k) => k.stop());
    try { rec.ctx && rec.ctx.close(); } catch { /* nothing to close */ }
    if (!keep) return null;
    if (dur < 0.6 || !rec.chunks.length) { this.app.toast(t('Too short to keep. Press Done after you have spoken.'), 'help', 4000); return null; }
    const type = rec.mr.mimeType || rec.chunks[0].type || 'audio/webm';
    let audio;
    try { audio = await asDataUrl(new Blob(rec.chunks, { type })); }
    catch { this.app.toast(t('Could not keep the recording'), 'help', 5000); return null; }
    return this.place({ audio, mime: type.split(';')[0], dur: Math.round(Math.min(dur, VOICE_MAX_S) * 10) / 10, wave: waveOf(rec.levels) }, rec.at);
  }

  /** Put a finished recording on the board: where it was asked for, or in the middle of the view. */
  place(sound, at = null) {
    const app = this.app;
    const view = app.surface.cam.viewport(app.surface.width, app.surface.height);
    const w = app.worldSize(220), hh = app.worldSize(52);
    const p = at || { x: view.x + view.w / 2, y: view.y + view.h / 2 };
    const o = { id: uid('vn'), type: 'voice', x: p.x - w / 2, y: p.y - hh / 2, w, h: hh, rotation: 0, ...sound };
    app.store.add(o, 'voice note');
    app.setSelection([o.id]);
    app.surface.invalidate();
    app.syncUI();
    app.showHint?.('voice-placed', t('A <b>tap</b> plays the note and another pauses it, with any tool. While it plays, a tap on its bars jumps there. Drag it next to the step it explains.'));
    return o;
  }

  /* ---------------- playing ---------------- */

  /*
   * The note on the board IS the player. A tap opens the pill up, smoothly, into a wider player: a
   * pause sign, the bars already heard in full colour, "0:12 / 0:40". Another tap pauses, the next
   * carries on, and a tap on the bars jumps to that moment. When the sound ends, or the board is
   * pressed anywhere else, it folds back into the pill. All of this is drawn over the board
   * (drawPlaying) and never saved into the note.
   */

  /** How wide a pill opens up to: room for about thirty bars and the time. */
  openWidth(o) { return o.rotation ? Math.abs(o.w) : Math.max(Math.abs(o.w), Math.abs(o.h) * 6.4); }

  /** The pill as it looks right now: opening, open, or folding back. */
  shape(o, k, live) {
    const x = Math.min(o.x, o.x + o.w), w = Math.abs(o.w);
    return { ...o, x, w: w + (this.openWidth(o) - w) * k, _live: live };
  }

  /** How far open the player is, 0 (the plain pill) to 1, moving smoothly towards where it is headed. */
  openK(p = this.player) {
    if (!p) return 0;
    const ms = p.kTo > p.kFrom ? OPEN_MS : CLOSE_MS;
    return p.kFrom + (p.kTo - p.kFrom) * ease((performance.now() - p.tA) / ms);
  }

  /** Open the player up (1) or fold it back into the pill (0), smoothly, keeping the sound where it is. */
  setOpen(p, to) {
    if (!p || p.kTo === to) return;
    p.kFrom = this.openK(p); p.kTo = to; p.tA = performance.now();
    this.app.surface.invalidate();
  }

  isOpen(id) { return !!this.player && this.player.id === id; }

  /** The opened-up player's box in board units, while it is (partly) open; null otherwise. */
  openBox(id) {
    const p = this.player, f = this.fold;
    const k = p && p.id === id ? this.openK(p) : f && f.id === id ? this.foldK(f) : 0;
    if (k <= 0) return null;
    const o = this.app.store.get(id);
    if (!o || o.rotation) return null;
    const s = this.shape(o, k, null);
    return { x: s.x, y: Math.min(o.y, o.y + o.h), w: s.w, h: Math.abs(o.h) };
  }

  /** The opened-up note under `p` (board units), if `p` is on it. */
  openAt(pt, tol = 0) {
    const p = this.player;
    if (!p || !pt) return null;
    const o = this.app.store.get(p.id);
    if (!o || o.rotation) return null;
    const s = this.shape(o, this.openK(p), null);
    const y = Math.min(o.y, o.y + o.h), hh = Math.abs(o.h);
    return pt.x >= s.x - tol && pt.x <= s.x + s.w + tol && pt.y >= y - tol && pt.y <= y + hh + tol ? o : null;
  }

  /** Play a note, pause it, or - a tap at `at` on its bars - jump to that moment. */
  play(id, at = null) {
    const o = this.app.store.get(id);
    if (!o || o.type !== 'voice' || typeof o.audio !== 'string' || !o.audio.startsWith('data:audio')) return false;
    const p = this.player;
    if (p && p.id === id) {
      const a = p.audio;
      const span = at && !o.rotation ? voiceWaveSpan(this.shape(o, this.openK(p), this.liveState(id))) : null;
      if (span && at.x >= span.left && at.x <= span.right && span.right > span.left) {
        const total = this.total(p);
        if (total > 0) { a.currentTime = Math.max(0, Math.min(total - 0.05, (at.x - span.left) / (span.right - span.left) * total)); p.ended = false; }
        if (a.paused) this.start_(p);
        this.setOpen(p, 1);
      } else if (a.paused || p.ended) {
        // carry on from where it was paused, opening up again
        if (p.ended) { try { a.currentTime = 0; } catch { /* not seekable yet */ } p.ended = false; }
        this.start_(p);
        this.setOpen(p, 1);
      } else {
        // pause: it folds back into the pill, which keeps the place it got to
        a.pause();
        this.setOpen(p, 0);
      }
      this.app.surface.invalidate();
      return true;
    }
    this.closePlayer(false);
    if (this.fold && this.fold.id === id) this.fold = null;
    const audio = new Audio(o.audio);
    const player = { id, audio, dur: Number(o.dur) || 0, raf: 0, ended: false, kFrom: 0, kTo: 1, tA: performance.now() };
    this.player = player;
    audio.addEventListener('ended', () => {
      if (this.player !== player) return;
      player.ended = true;
      this.app.surface.invalidate();
      syncVoiceButton(this.app);
      // a moment showing the whole wave heard, then it folds back into the pill
      setTimeout(() => { if (this.player === player && player.ended) this.closePlayer(); }, 900);
    });
    audio.addEventListener('pause', () => { this.app.surface.invalidate(); syncVoiceButton(this.app); });
    audio.addEventListener('play', () => { player.ended = false; this.app.surface.invalidate(); syncVoiceButton(this.app); });
    this.start_(player);
    const follow = () => {
      if (this.player !== player) return;
      // the note went away (deleted, another board opened): so does the sound
      if (!this.app.store.get(id)) { this.closePlayer(false); return; }
      const moving = this.openK(player) !== player.kTo;
      if (!audio.paused || moving || player.settle) this.app.surface.invalidate();
      // the bar above the selection rides along while the pill opens or folds, and lands where it ends up
      if ((moving || player.settle) && this.app.surface.selection.has(id)) followSelectionBar(this.app);
      player.settle = moving;
      player.raf = requestAnimationFrame(follow);
    };
    player.raf = requestAnimationFrame(follow);
    this.app.surface.invalidate();
    return true;
  }

  start_(player) {
    const audio = player.audio;
    audio.play().catch((e) => {
      // a pause or a stop before the sound started is not a failure; nor is an old note failing after another began
      if ((e && e.name === 'AbortError') || this.player !== player) return;
      this.app.toast(t('This note could not be played on this device'), 'help', 5000);
      this.closePlayer();
    });
  }

  total(p = this.player) {
    if (!p) return 0;
    const a = p.audio;
    return isFinite(a.duration) && a.duration > 0 ? a.duration : p.dur;
  }

  /** Where the playing note is: { playing, frac, now } for the pill, or null. */
  liveState(id) {
    const p = this.player;
    if (!p || p.id !== id) return null;
    const total = this.total(p);
    const now = p.ended ? total : (p.audio.currentTime || 0);
    // folded (or nearly), there is only room for the time it got to
    return { playing: !p.audio.paused && !p.ended, frac: total > 0 ? Math.min(1, now / total) : 0, now, short: this.openK(p) < 0.5 };
  }

  /** The playing note, drawn again over itself, opened up and with its progress; or one folding away. */
  drawPlaying(ctx) {
    const p = this.player, f = this.fold;
    if (p) {
      const o = this.app.store.get(p.id);
      if (o && !o.hidden) this.drawShape(ctx, this.shape(o, this.openK(p), this.liveState(p.id)));
    }
    if (f) {
      const o = this.app.store.get(f.id);
      const k = this.foldK(f);
      if (!o || o.hidden || k <= 0) { this.fold = null; return; }
      this.drawShape(ctx, this.shape(o, k, f.live));
    }
  }

  drawShape(ctx, s) {
    // a soft shadow while it is open, so it reads as lifted over whatever it covers
    if (!s.rotation && s.w > Math.abs(s.h) * 1.2) {
      const y = Math.min(s.y, s.y + s.h), hh = Math.abs(s.h);
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.18)'; ctx.shadowBlur = hh * 0.35; ctx.shadowOffsetY = hh * 0.08;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(s.x, y, s.w, hh, hh / 2); else ctx.rect(s.x, y, s.w, hh);
      ctx.fill();
      ctx.restore();
    }
    drawObject(ctx, s);
  }

  foldK(f) { return f ? f.kStart * (1 - ease((performance.now() - f.t0) / CLOSE_MS)) : 0; }

  /** Stop the sound. `animate`: the pill folds back smoothly rather than snapping. */
  closePlayer(animate = true) {
    const p = this.player;
    if (!p) return;
    const live = this.liveState(p.id), kStart = this.openK(p);
    this.player = null;
    cancelAnimationFrame(p.raf);
    try { p.audio.pause(); p.audio.removeAttribute('src'); p.audio.load(); } catch { /* already gone */ }
    syncVoiceButton(this.app);
    const o = this.app.store.get(p.id);
    if (animate && o && !o.rotation) {
      this.fold = { id: p.id, live: live && { ...live, playing: false }, t0: performance.now(), kStart };
      const id = p.id;
      const tick = () => {
        const sel = this.app.surface.selection.has(id);
        if (!this.fold || this.foldK(this.fold) <= 0) {
          this.fold = null;
          this.app.surface.invalidate();
          if (sel) followSelectionBar(this.app);   // where it ends up, with the handles back
          return;
        }
        this.app.surface.invalidate();
        if (sel) followSelectionBar(this.app);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
    this.app.surface?.invalidate();
  }

  /** What is playing, for anyone who asks (tests, the board switching). */
  get playingId() { return this.player && !this.player.audio.paused && !this.player.ended ? this.player.id : null; }
}

/* ---------------- the microphone chooser (Settings) ---------------- */

/**
 * The microphones this device has: [{ id, label }]. Their names only show once GazBoard has been
 * allowed to use a microphone at least once; before that they are numbered.
 */
export async function listMicrophones() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return [];
  let devs = [];
  try { devs = await navigator.mediaDevices.enumerateDevices(); } catch { return []; }
  const mics = devs.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  return mics.map((d, i) => ({ id: d.deviceId, label: d.label || t('Microphone {n}', { n: i + 1 }) }));
}
