// Android keeps the same renderer contract as preload.js. Files and large
// boards cross in bounded chunks, so imported pages never hit a message limit.
import { generatePdfFromHtml } from './web-pdf.js';
import { t } from '../i18n.js';
import { browserClipboardWrite } from './web-clipboard.js';

const FILE_ROOT = 'https://appassets.androidplatform.net/files/';
const CHUNK_BYTES = 96 * 1024;

export function createAndroidAdapter(native = window.GazBoardNative) {
  let sequence = 0;
  const pending = new Map();
  const listeners = new Map();
  const openQueue = [];
  const emit = async (name, payload) => {
    const callbacks = listeners.get(name);
    if (!callbacks?.size) {
      if (name === 'open') openQueue.push(payload);
      return;
    }
    for (const cb of callbacks) {
      try { await cb(payload); } catch (e) { console.error('[android]', name, e); }
    }
  };
  const on = (name, cb) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(cb);
    if (name === 'open') for (const data of openQueue.splice(0)) emit(name, data);
    return () => listeners.get(name).delete(cb);
  };
  const file = async (token, asJson = false) => {
    if (!/^[a-f0-9]{32}$/.test(token)) throw new Error('Invalid native file reference');
    const response = await fetch(FILE_ROOT + token);
    if (!response.ok) throw new Error(t('The temporary file is no longer available'));
    try { return await (asJson ? response.json() : response.arrayBuffer()); }
    finally { raw('blob:release', { token }).catch(() => {}); }
  };
  native.onmessage = async ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
      if (message.event) {
        let payload;
        try { payload = message.resultFile ? await file(message.resultFile, true) : message.result; }
        catch (e) {
          // A board that arrived but cannot be read here must not vanish: say so, and let the sender know
          if (message.event === 'incoming') {
            if (message.ticket) raw('sync:answer', { ticket: message.ticket, outcome: null }).catch(() => {});
            await emit('incomingFailed', { ticket: message.ticket || '', name: message.from || '', error: e.message || String(e) });
          }
          throw e;
        }
        await emit(message.event, payload);
        if (message.event === 'flush') await raw('app:flushed', { ticket: payload?.ticket });
        return;
      }
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error));
      else {
        try { request.resolve(message.resultFile ? await file(message.resultFile, true) : message.result); }
        catch (e) { request.reject(e); }
      }
    } catch (e) { console.error('[android] Invalid bridge reply', e); }
  };
  function raw(method, args = null, argsFile = null) {
    return new Promise((resolve, reject) => {
      const id = String(++sequence);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(t('Android did not finish this operation. Please try again.')));
      }, 360000);
      pending.set(id, { resolve, reject, timer });
      try { native.postMessage(JSON.stringify({ id, method, args, argsFile })); }
      catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
    });
  }
  /** Hand bytes to the app in pieces. `saving`: a file going straight out to where the person chose (up to 1 GB). */
  async function upload(bytes, saving = false) {
    const { token } = await raw('blob:begin', saving ? { size: bytes.byteLength, saving: true } : { size: bytes.byteLength });
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
        const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
        let binary = '';
        for (let i = 0; i < chunk.length; i += 8192) binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
        await raw('blob:append', { token, offset, data: btoa(binary) });
      }
      await raw('blob:finish', { token });
      return token;
    } catch (e) { raw('blob:release', { token }).catch(() => {}); throw e; }
  }
  async function call(method, args = null) {
    const serialized = JSON.stringify(args);
    if (serialized.length < CHUNK_BYTES) return raw(method, args);
    const token = await upload(new TextEncoder().encode(serialized));
    try { return await raw(method, null, token); }
    finally { raw('blob:release', { token }).catch(() => {}); }
  }
  const guarded = async (method, args) => {
    try { return await call(method, args); }
    catch (e) { return { ok: false, error: e.message }; }
  };
  document.documentElement.dataset.platform = 'android';
  const adapter = {
    info: () => call('app:info'),
    readFile: async (p) => file((await call('fs:readFile', p)).token),
    fileOrigin: (p) => p,
    writeFile: async (filePath, data) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data)
        : data instanceof ArrayBuffer ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const token = await upload(bytes, true);
      try { return await call('fs:writeFile', { filePath, token }); }
      finally { raw('blob:release', { token }).catch(() => {}); }
    },
    openDialog: (opts) => call('dialog:open', opts),
    saveDialog: (opts) => call('dialog:save', opts),
    showItem: (p) => call('shell:showItem', p),
    openBoardsFolder: () => call('shell:openBoards'),
    // a copy of the boards in a folder of the person's own, which stays when the app is uninstalled
    backup: {
      state: () => call('backup:state'),
      choose: () => call('backup:choose'),
      restore: () => call('backup:restore'),
      stop: () => call('backup:stop'),
      open: () => call('backup:open'),
      catalogue: (json) => call('backup:catalogue', json)
    },
    openReleases: (url) => call('shell:openExternal', url),
    checkForUpdate: () => guarded('updates:check'),
    // The page may reach no website of its own (MainActivity refuses every
    // address that is not the app's), so the Chinese font is fetched by
    // Android and handed over. It answers like fetch() does - a reply with a
    // status, or a TypeError when the phone could not reach the server - so
    // fontpack.js treats it exactly as it treats the real thing.
    fetchFont: async (url, { onProgress } = {}) => {
      const off = onProgress ? on('fontProgress', (p) => onProgress(p.got, p.total)) : null;
      try {
        const r = await call('fonts:download', url);
        if (r.offline) throw new TypeError('offline');
        if (!r.ok) return { ok: false, status: r.status, arrayBuffer: async () => new ArrayBuffer(0) };
        const buf = await file(r.token);
        return { ok: true, status: 200, arrayBuffer: async () => buf };
      } finally { off?.(); }
    },
    // Android hands the clipboard only to the app in front, which is exactly
    // when this is asked - a menu the user just opened. Pictures arrive as a
    // handle rather than pixels, so the text is what can be pasted; the
    // handle still counts towards the signature so copying one is not mistaken
    // for copying nothing.
    clipboardRead: () => guarded('clipboard:read'),
    // Written by Android itself: a WebView cannot put a picture on the phone's
    // clipboard, and a phone asked to do it the browser way just refuses. The
    // browser route is only the fallback for a native side that says no, and
    // where both refuse the app says so rather than claiming a copy.
    clipboardWrite: async (payload) => {
      const r = await guarded('clipboard:write', payload || {});
      if (r === true) return true;
      return browserClipboardWrite(payload);
    },
    // The page paints itself; the status bar and the navigation bar are
    // Android's and have to be told which theme is on screen.
    setTheme: (want) => call('theme:set', want),
    // "Convert to text": Google's ML Kit reads the ink on the phone. The language pack comes from
    // Google once; recognizeInk answers { code: 'needs-model' } until it is here, and the page asks
    // before downloadInkModel fetches anything.
    recognizeInk: (request) => guarded('ink:recognize', request),
    downloadInkModel: (request) => guarded('ink:download', request),
    background: () => call('app:background'),
    boards: {
      list: () => call('boards:list'),
      load: (id) => call('boards:load', id),
      save: (board) => call('boards:save', board),
      remove: (id) => call('boards:delete', id),
      last: () => call('boards:last'),
      setLast: (id) => call('boards:setLast', id),
      resume: () => call('boards:resume'),
      migrate: () => call('boards:migrate')
    },
    assets: {
      put: (dataUrl) => call('assets:put', dataUrl),
      get: (id) => call('assets:get', id),
      have: (ids) => call('assets:have', ids)
    },
    sync: {
      state: () => call('sync:state'),
      start: () => call('sync:start'),
      stop: () => call('sync:stop'),
      setName: (name) => call('sync:setName', name),
      beginPairing: (opts) => call('sync:beginPairing', opts),
      cancelPairing: () => call('sync:cancelPairing'),
      pairWith: (peer, code) => guarded('sync:pairWith', { peer, code }),
      send: (peer, board) => guarded('sync:send', { peer, board }),
      addByAddress: (address) => guarded('sync:addByAddress', address),
      unpair: (deviceId) => call('sync:unpair', deviceId),
      stillPaired: (peer) => call('sync:stillPaired', peer),
      endSession: () => call('sync:endSession'),
      live: (peer, message, timeoutMs) => guarded('sync:live', { peer, message, timeoutMs }),
      onLive: (cb) => on('live', cb),
      liveAnswer: (ticket, reply) => call('sync:liveAnswer', { ticket, reply }),
      onPeers: (cb) => on('peers', cb),
      onReceiving: (cb) => on('receiving', cb),
      onIncoming: (cb) => on('incoming', cb),
      onIncomingFailed: (cb) => on('incomingFailed', cb),
      onSendProgress: (cb) => on('sendProgress', cb),
      answer: (ticket, outcome) => call('sync:answer', { ticket, outcome })
    },
    importToPdf: async (p) => {
      const result = await guarded('import:toPdf', p);
      if (!result.ok) return result;
      try { return { ...result, data: await file(result.token) }; }
      catch (e) { return { ok: false, error: e.message }; }
    },
    // The desktop's export already supplies one rendered bitmap per sheet.
    // Reuse the existing offline PDF writer without another rasterization.
    exportPdf: (payload) => generatePdfFromHtml(payload),
    onMenu: (cb) => on('menu', cb),
    onOpenFile: (cb) => { on('open', cb); call('app:ready').catch(() => {}); },
    onWindowResized: (cb) => { on('resize', cb); window.addEventListener('resize', cb); },
    onFlush: (cb) => {
      on('flush', cb);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') Promise.resolve(cb()).catch(() => {});
      });
    },
    convertReady: (msg) => call('convert:ready', msg),
    convertError: (msg) => call('convert:error', msg)
  };
  on('file', async (p) => {
    // Native share/open intents use the same document and image import paths
    // as the toolbar. Wait for App's initialization before dispatching them.
    window.dispatchEvent(new CustomEvent('gazboard:import-file', { detail: p }));
  });
  // Files dragged in from another app (split screen, a tablet's taskbar, DeX).
  // Android sends where on the view they were let go, in CSS pixels; the
  // board turns that into a spot on the board, so a picture lands under the finger.
  on('drop', async (d) => {
    const app = window.app;
    if (!app || !Array.isArray(d?.files) || !d.files.length) return;
    const at = Number.isFinite(d.x) && Number.isFinite(d.y) ? app.surface.toWorld({ clientX: d.x, clientY: d.y }) : null;
    await app.dropPaths(d.files, at);
  });
  on('back', () => window.dispatchEvent(new CustomEvent('gazboard:back')));
  on('showBoards', () => window.app?.panels.boards());
  on('sharingStopped', () => {
    if (!window.app) return;
    window.app.settings.sync = false;
    window.app.saveSettings();
    window.app.panels.syncChanged();
  });
  return adapter;
}
