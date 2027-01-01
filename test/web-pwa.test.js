// Automated Test Suite for GazBoard Web/PWA Runtime.
// Runs standalone in Node.js / headless environment to verify all Web/PWA subsystems.

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist-web');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let pass = 0;
let fail = 0;
const results = [];

function check(name, ok, detail) {
  if (ok) pass++; else fail++;
  const tag = ok ? '  ok  ' : ' FAIL ';
  const msg = `${tag} [web-pwa] ${name}${detail ? ' — ' + detail : ''}`;
  results.push(msg);
  console.log(msg);
}

// Minimal mock of browser globals for testing web adapters in Node
function setupWebGlobals() {
  const storeMap = new Map();
  const metaMap = new Map();
  const assetMap = new Map();

  class MockIDBRequest {
    constructor() {
      this.result = undefined;
      this.error = null;
      this.onsuccess = null;
      this.onerror = null;
    }
  }

  class MockIDBTransaction {
    constructor(db, storeNames, mode) {
      this.db = db;
      this.storeNames = Array.isArray(storeNames) ? storeNames : [storeNames];
      this.mode = mode;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this._pending = 0;
    }

    objectStore(name) {
      return new MockIDBObjectStore(this, name);
    }

    _queue(fn) {
      const req = new MockIDBRequest();
      this._pending++;
      queueMicrotask(() => {
        try {
          fn(req);
          if (req.onsuccess) req.onsuccess({ target: req });
        } catch (err) {
          req.error = err;
          if (req.onerror) req.onerror({ target: req });
        } finally {
          this._pending--;
          if (this._pending === 0) {
            queueMicrotask(() => {
              if (this.oncomplete) this.oncomplete({ target: this });
            });
          }
        }
      });
      return req;
    }
  }

  class MockIDBObjectStore {
    constructor(tx, name) {
      this.tx = tx;
      this.name = name;
    }

    get(key) {
      return this.tx._queue((req) => {
        const store = this.tx.db._getStore(this.name);
        req.result = store.get(key);
      });
    }

    getKey(key) {
      return this.tx._queue((req) => {
        const store = this.tx.db._getStore(this.name);
        req.result = store.has(key) ? key : undefined;
      });
    }

    put(value) {
      return this.tx._queue((req) => {
        const store = this.tx.db._getStore(this.name);
        const key = value.id || value.key;
        store.set(key, value);
        req.result = key;
      });
    }

    delete(key) {
      return this.tx._queue((req) => {
        const store = this.tx.db._getStore(this.name);
        store.delete(key);
        req.result = undefined;
      });
    }

    getAll() {
      return this.tx._queue((req) => {
        const store = this.tx.db._getStore(this.name);
        req.result = Array.from(store.values());
      });
    }

    createIndex() {}
  }

  class MockIDBDatabase {
    constructor() {
      this.objectStoreNames = {
        _stores: new Set(['boards', 'assets', 'meta']),
        contains(name) { return this._stores.has(name); }
      };
      this.onversionchange = null;
      this._storesData = {
        boards: storeMap,
        assets: assetMap,
        meta: metaMap
      };
    }

    _getStore(name) {
      if (!this._storesData[name]) this._storesData[name] = new Map();
      return this._storesData[name];
    }

    createObjectStore(name) {
      this.objectStoreNames._stores.add(name);
      return new MockIDBObjectStore(null, name);
    }

    transaction(storeNames, mode) {
      return new MockIDBTransaction(this, storeNames, mode);
    }

    close() {}
  }

  const mockDbInstance = new MockIDBDatabase();

  global.indexedDB = {
    open: (name, version) => {
      const req = new MockIDBRequest();
      queueMicrotask(() => {
        req.result = mockDbInstance;
        if (req.onupgradeneeded) req.onupgradeneeded({ target: req });
        if (req.onsuccess) req.onsuccess({ target: req });
      });
      return req;
    }
  };

  global.HTMLElement = class HTMLElement {};

  global.window = {
    location: { href: 'http://localhost:8080/', protocol: 'http:', hostname: 'localhost' },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {}
  };

  class MockElement extends global.HTMLElement {
    constructor(tag) {
      super();
      this.tagName = String(tag || 'div').toUpperCase();
      this.style = {};
    }
    setAttribute() {}
    getAttribute() { return null; }
    appendChild() {}
    removeChild() {}
    remove() {}
    getBoundingClientRect() { return { x: 0, y: 0, width: 100, height: 100, top: 0, bottom: 100, left: 0, right: 100 }; }
    click() {}
    addEventListener() {}
  }

  global.document = {
    createElement: (tag) => new MockElement(tag),
    body: {
      appendChild: () => {},
      removeChild: () => {}
    },
    addEventListener: () => {},
    querySelectorAll: () => []
  };

  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36',
      onLine: true,
      storage: {
        persist: async () => true,
        persisted: async () => true,
        estimate: async () => ({ quota: 10737418240, usage: 1048576 })
      }
    },
    configurable: true,
    writable: true
  });

  if (!global.crypto || !global.crypto.subtle) {
    try {
      global.crypto = {
        subtle: {
          digest: async (algo, buf) => {
            const hash = crypto.createHash('sha256').update(Buffer.from(buf)).digest();
            return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength);
          }
        }
      };
    } catch {}
  }

  global.TextEncoder = TextEncoder;
  global.TextDecoder = TextDecoder;
  global.Blob = class MockBlob {
    constructor(parts, opts = {}) {
      this.parts = parts || [];
      this.type = opts.type || '';
      let len = 0;
      for (const p of this.parts) len += (p.byteLength || p.length || 0);
      this.size = len;
    }
    async arrayBuffer() {
      const bufs = this.parts.map((p) => {
        if (typeof p === 'string') return Buffer.from(p, 'utf8');
        if (p instanceof ArrayBuffer) return Buffer.from(p);
        if (ArrayBuffer.isView(p)) return Buffer.from(p.buffer, p.byteOffset, p.byteLength);
        return Buffer.from(p);
      });
      const combined = Buffer.concat(bufs);
      return combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
    }
    async text() {
      const buf = await this.arrayBuffer();
      return new TextDecoder().decode(buf);
    }
  };

  global.URL = class MockURL extends URL {
    static createObjectURL(blob) { return 'blob:mock-' + Math.random().toString(36); }
    static revokeObjectURL() {}
  };

  global.atob = (str) => Buffer.from(str, 'base64').toString('binary');
  global.btoa = (str) => Buffer.from(str, 'binary').toString('base64');
}

async function runTests() {
  console.log('\n=== Running GazBoard Web & PWA Test Suite ===\n');
  setupWebGlobals();

  /* ---------------- 1. Web App Manifest Validation ---------------- */
  try {
    const manifestPath = path.join(SRC, 'manifest.webmanifest');
    check('manifest.webmanifest exists', fs.existsSync(manifestPath));
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));

    check('manifest has correct name', manifest.name === 'GazBoard');
    check('manifest display is standalone', manifest.display === 'standalone');
    check('manifest start_url is defined', !!manifest.start_url);
    check('manifest has theme_color and background_color', manifest.theme_color === '#6264a7' && manifest.background_color === '#f3f2f1');
    check('manifest defines 192px and 512px icons',
      manifest.icons.some((i) => i.sizes === '192x192') &&
      manifest.icons.some((i) => i.sizes === '512x512')
    );

    for (const icon of manifest.icons) {
      const iconPath = path.join(SRC, icon.src);
      check(`icon file exists: ${icon.src}`, fs.existsSync(iconPath));
    }
  } catch (e) {
    check('manifest validation failed', false, e.message);
  }

  /* ---------------- 1b. The bundled emoji font ---------------- */
  try {
    const fontRel = 'assets/fonts/gazboard-emoji.woff2';
    const fontPath = path.join(SRC, fontRel);
    const exists = fs.existsSync(fontPath);
    check('bundled emoji font is shipped', exists, exists ? '' : `expected a file at src/${fontRel}`);

    if (exists) {
      const buf = await fsp.readFile(fontPath);
      const magic = buf.subarray(0, 4).toString('latin1');
      check('emoji font is a woff2 file', magic === 'wOF2',
        `first four bytes were "${magic}" (${[...buf.subarray(0, 4)].join(' ')}), wanted "wOF2"`);

      // Half a megabyte is the trimmed font; the untrimmed one is about eleven
      // times that. A jump like that means somebody dropped the whole font in.
      const kb = Math.round(buf.length / 1024);
      check('emoji font is the trimmed copy, not the whole thing', buf.length < 1024 * 1024,
        `file is ${kb} KB; the trimmed font is around 450 KB and the full one is over 5000 KB`);
    }

    // Every character the picker offers has to be in the font that was built.
    // Adding one to the catalogue without rebuilding leaves that single emoji
    // falling back to the system - invisible in a diff, obvious on a phone.
    const manifestPath = path.join(ROOT, 'scripts', 'emoji-font-chars.json');
    const built = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    const { EMOJI_GROUPS } = await import('../src/js/core/emoji.js');
    const catalogue = [];
    const seen = new Set();
    for (const g of EMOJI_GROUPS) for (const e of g.items) if (!seen.has(e.ch)) { seen.add(e.ch); catalogue.push(e.ch); }
    const inFont = new Set(built);
    const missing = catalogue.filter((c) => !inFont.has(c));
    const stale = built.filter((c) => !seen.has(c));
    check('every emoji in the picker is in the bundled font', missing.length === 0,
      `${catalogue.length} in the picker, ${built.length} in the font; missing from the font: ` +
      `${missing.length ? missing.join(' ') : 'none'} — rebuild with: node scripts/emoji-font.mjs --how`);
    check('the bundled font carries nothing the picker dropped', stale.length === 0,
      `left over in the font: ${stale.length ? stale.join(' ') : 'none'}`);

    // The file being present is not the same as the app using it. Three small
    // wires, each of which has been forgotten by somebody at some point.
    const css = await fsp.readFile(path.join(SRC, 'css', 'app.css'), 'utf8');
    const declared = css.includes("font-family: 'GazBoard Emoji'") && css.includes(fontRel.split('/').pop());
    check('app.css declares the bundled emoji face', declared,
      `@font-face for 'GazBoard Emoji': ${css.includes("font-family: 'GazBoard Emoji'")}, ` +
      `points at ${fontRel.split('/').pop()}: ${css.includes(fontRel.split('/').pop())}`);

    const render = await fsp.readFile(path.join(SRC, 'js', 'core', 'render.js'), 'utf8');
    const stack = (render.match(/const EMOJI_FONT = '([^']+)'/) || [])[1] || '';
    check('the board prefers the bundled font over the system one',
      stack.startsWith('"GazBoard Emoji"'),
      `EMOJI_FONT starts with: ${stack.slice(0, 60) || '(not found)'}`);
    check('the system emoji fonts are still behind it as a fallback',
      stack.includes('Segoe UI Emoji') && stack.includes('Noto Color Emoji') && stack.includes('Apple Color Emoji'),
      `EMOJI_FONT = ${stack || '(not found)'}`);

    const sw = await fsp.readFile(path.join(SRC, 'sw.js'), 'utf8');
    check('the service worker precaches the emoji font', sw.includes(fontRel),
      `sw.js ${sw.includes(fontRel) ? 'lists' : 'does NOT list'} ./${fontRel} in PRECACHE_ASSETS`);

    const appjs = await fsp.readFile(path.join(SRC, 'js', 'app.js'), 'utf8');
    check('start-up asks for the emoji font and repaints when it lands',
      appjs.includes('loadEmojiFont') && appjs.includes('forgetEmojiMetrics') && appjs.includes('repaintAll'),
      `loadEmojiFont: ${appjs.includes('loadEmojiFont')}, forgetEmojiMetrics: ${appjs.includes('forgetEmojiMetrics')}, ` +
      `repaintAll: ${appjs.includes('repaintAll')} — a font named only in CSS is never fetched for canvas drawing`);
  } catch (e) {
    check('emoji font audit failed', false, e.message);
  }

  /* A board made on the side - a new board for a link to point at - must not become the one that reopens. */
  try {
    const ws = await fsp.readFile(path.join(SRC, 'js', 'platform', 'web-storage.js'), 'utf8');
    const save = ws.slice(ws.indexOf('export async function saveBoard'), ws.indexOf('export async function deleteBoard'));
    const guarded = /payload\.setLast === false/.test(save) && /if \(!\(payload && typeof payload === 'object' && payload\.setLast === false\)\) metaStore\.put\(\{ key: 'last-board'/.test(save);
    check('web: saving a board with setLast:false leaves the board that reopens alone, as desktop and Android do', guarded,
      `saveBoard ${guarded ? 'skips' : 'always writes'} the last-board pointer when told setLast:false`);
  } catch (e) {
    check('web: setLast audit failed', false, e.message);
  }

  /* ---------------- 2. Service Worker & Atomic Precaching Verification ---------------- */
  try {
    const swPath = path.join(SRC, 'sw.js');
    check('sw.js exists', fs.existsSync(swPath));
    const swContent = await fsp.readFile(swPath, 'utf8');

    check('sw.js implements install, activate, fetch, message events',
      swContent.includes("addEventListener('install'") &&
      swContent.includes("addEventListener('activate'") &&
      swContent.includes("addEventListener('fetch'") &&
      swContent.includes("addEventListener('message'")
    );

    check('sw.js uses cache.addAll for atomic precaching',
      swContent.includes('cache.addAll(PRECACHE_ASSETS)')
    );

    check('sw.js does not swallow precache errors with individual try-catch blocks',
      !swContent.includes('Precache item skipped')
    );

    const match = /const PRECACHE_ASSETS = (\[[\s\S]*?\]);/.exec(swContent);
    check('sw.js has PRECACHE_ASSETS list', !!match);

    if (match) {
      const assets = eval(match[1]);
      let missingCount = 0;
      for (const a of assets) {
        if (a === './' || a === '.') continue;
        const clean = a.replace(/^\.\//, '');
        const full = path.join(SRC, clean);
        if (!fs.existsSync(full)) {
          missingCount++;
          console.error(`Missing precache file: ${clean}`);
        }
      }
      check(`all ${assets.length} precached assets exist in src/`, missingCount === 0);

      // the other way round: a new module left off the list breaks the offline web app
      const listed = new Set(assets.map((a) => a.replace(/^\.\//, '')));
      const modules = [];
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) walk(full);
          else if (e.name.endsWith('.js')) modules.push(path.relative(SRC, full).split(path.sep).join('/'));
        }
      };
      walk(path.join(SRC, 'js'));
      // these two belong to the Android app's and the desktop app's own converter pages, never the web app
      const NOT_WEB = new Set(['js/platform/android-convert.js', 'js/importers/convert-page.js']);
      const unlisted = modules.filter((m) => !listed.has(m) && !NOT_WEB.has(m));
      check(`every one of the ${modules.length} modules under src/js is precached`, unlisted.length === 0,
        `not in PRECACHE_ASSETS (the offline app would fail to load them): ${unlisted.join(', ')}`);
    }

    // Direct lifecycle execution test in VM sandbox
    function simulateSwInstall(swScript, mockAddAll) {
      let installHandler = null;
      const fakeSelf = {
        addEventListener: (type, fn) => {
          if (type === 'install') installHandler = fn;
        },
        skipWaiting: () => {},
        clients: { claim: async () => {} }
      };
      fakeSelf.self = fakeSelf;

      let openedCache = null;
      let cachedAssets = null;
      const fakeCaches = {
        open: async (name) => {
          openedCache = name;
          return {
            addAll: async (assets) => {
              cachedAssets = assets;
              return mockAddAll(assets);
            }
          };
        }
      };

      const context = vm.createContext({
        self: fakeSelf,
        caches: fakeCaches,
        console: { log: () => {}, warn: () => {}, error: () => {} },
        fetch: async () => {},
        Response: class {},
        URL: URL,
        navigator: { onLine: true }
      });

      vm.runInContext(swScript, context);

      if (!installHandler) {
        throw new Error('Install event handler not found');
      }

      let waitPromise = null;
      const event = {
        waitUntil: (p) => {
          waitPromise = p;
        }
      };

      installHandler(event);
      return { waitPromise, getOpenedCache: () => openedCache, getCachedAssets: () => cachedAssets };
    }

    // 2a. All precache assets succeed
    const successSim = simulateSwInstall(swContent, async (assets) => undefined);
    let successError = null;
    try {
      await successSim.waitPromise;
    } catch (e) {
      successError = e;
    }
    check('atomic install succeeds when all precache assets succeed',
      successError === null &&
      successSim.getOpenedCache().startsWith('gazboard-shell-v') &&
      Array.isArray(successSim.getCachedAssets()) &&
      successSim.getCachedAssets().length > 0
    );

    // 2b. At least one precache asset fails
    const failError = new Error('Network error: 404 Not Found for precache asset');
    const failureSim = simulateSwInstall(swContent, async () => {
      throw failError;
    });
    let failureError = null;
    try {
      await failureSim.waitPromise;
    } catch (e) {
      failureError = e;
    }
    check('atomic install rejects when any precache asset fails', failureError === failError);

    // 2c. Failure causes installation to reject rather than warn/continue
    check('precache failure rejects install event waitUntil promise and prevents incomplete worker activation',
      failureError !== null && failureError.message.includes('404 Not Found')
    );

    // 2d. Service Worker version.json fetch timeout & captive portal regression test
    check('sw.js specifies AbortSignal.timeout(5000) for version.json network fetch',
      swContent.includes('fetch(req, { signal: AbortSignal.timeout(5000) })')
    );

    async function simulateSwFetch(swScript, reqUrl, mockFetchImpl) {
      let fetchHandler = null;
      const fakeSelf = {
        addEventListener: (type, fn) => {
          if (type === 'fetch') fetchHandler = fn;
        },
        skipWaiting: () => {},
        clients: { claim: async () => {} }
      };
      fakeSelf.self = fakeSelf;

      let interceptedOpts = null;
      let timeoutMs = null;
      const trackedAbortSignal = {
        timeout: (ms) => {
          timeoutMs = ms;
          return AbortSignal.timeout(ms);
        }
      };

      class MockResponse {
        constructor(body, init = {}) {
          this.body = body;
          this.headers = new Map(Object.entries(init.headers || {}));
          this.status = init.status || 200;
        }
        async json() {
          return typeof this.body === 'string' ? JSON.parse(this.body) : this.body;
        }
      }

      let respondWithPromise = null;
      const fakeEvent = {
        request: {
          method: 'GET',
          url: reqUrl,
          mode: 'cors'
        },
        respondWith: (p) => {
          respondWithPromise = p;
        }
      };

      const context = vm.createContext({
        self: fakeSelf,
        caches: { open: async () => ({ addAll: async () => {} }) },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        fetch: async (req, opts) => {
          interceptedOpts = opts;
          return mockFetchImpl(req, opts);
        },
        Response: MockResponse,
        AbortSignal: trackedAbortSignal,
        URL: URL,
        navigator: { onLine: true }
      });

      vm.runInContext(swScript, context);

      if (!fetchHandler) {
        throw new Error('Fetch event handler not found');
      }

      fetchHandler(fakeEvent);
      const res = await respondWithPromise;
      return { res, interceptedOpts, timeoutMs };
    }

    const timeoutSim = await simulateSwFetch(
      swContent,
      'https://example.com/version.json?t=123456789',
      async (_req, _opts) => {
        const timeoutErr = new Error('The operation was aborted due to timeout');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
    );

    check('sw.js intercepts version.json and configures exactly 5000ms timeout signal',
      timeoutSim.timeoutMs === 5000 &&
      timeoutSim.interceptedOpts &&
      timeoutSim.interceptedOpts.signal instanceof AbortSignal
    );

    const timeoutBody = await timeoutSim.res.json();
    check('sw.js returns offline fallback when version.json fetch times out (captive portal)',
      timeoutSim.res &&
      timeoutBody &&
      timeoutBody.ok === false &&
      timeoutBody.error === 'Offline' &&
      timeoutSim.res.headers.get('Content-Type') === 'application/json'
    );

    const successSimFetch = await simulateSwFetch(
      swContent,
      'https://example.com/version.json',
      async () => {
        return {
          status: 200,
          headers: new Map([['Content-Type', 'application/json']]),
          json: async () => ({ version: '2.5.0', buildId: '2.5.0-pwa' })
        };
      }
    );
    const successBody = await successSimFetch.res.json();
    check('sw.js returns live network response when version.json fetch succeeds',
      successSimFetch.res &&
      successBody &&
      successBody.version === '2.5.0'
    );
  } catch (e) {
    check('service worker validation failed', false, e.message);
  }

  /* ---------------- 3. Versioning & Update Comparison Logic ---------------- */
  try {
    const { isNewer } = await import('../src/js/core/version.js');
    check('version comparator recognizes 2.5.0 newer than 2.4.0', isNewer('2.5.0', '2.4.0') === true);
    check('version comparator recognizes 2.4.1 newer than 2.4.0', isNewer('2.4.1', '2.4.0') === true);
    check('version comparator recognizes 3.0.0 newer than 2.4.0', isNewer('3.0.0', '2.4.0') === true);
    check('version comparator recognizes 2.4.0 not newer than 2.4.0', isNewer('2.4.0', '2.4.0') === false);
    check('version comparator recognizes 2.3.9 not newer than 2.4.0', isNewer('2.3.9', '2.4.0') === false);
    check('version comparator recognizes android build 2 newer than build 1', isNewer('2.6.6-android.2', '2.6.6-android.1') === true);
    check('version comparator recognizes android build 1 not newer than build 2', isNewer('2.6.6-android.1', '2.6.6-android.2') === false);
    check('version comparator recognizes a finished release newer than its build', isNewer('2.6.6', '2.6.6-android.2') === true);

    const updateMgr = await import('../src/js/platform/update-manager.js');
    const originalFetch = global.fetch;

    // Test update check with initialized installed version (same as server)
    updateMgr.setAppVersion('2.4.1');
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '2.4.1' })
    });
    const checkSame = await updateMgr.checkForUpdate();
    check('update-manager reports current version when on latest', checkSame.ok === true && checkSame.version === '2.4.1' && checkSame.name === 'GazBoard 2.4.1');

    // Test update check with newer version on server
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '2.5.0' })
    });
    const checkNewer = await updateMgr.checkForUpdate();
    check('update-manager reports remote version when newer update exists', checkNewer.ok === true && checkNewer.version === '2.5.0' && checkNewer.name === 'GazBoard 2.5.0');

    // Test update check with uninitialized version (null)
    updateMgr.setAppVersion(null);
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: '0.0.0' })
    });
    const checkUnset = await updateMgr.checkForUpdate();
    check('update-manager does not use remote version as fallback for uninitialized current version', checkUnset.ok === true && checkUnset.version === null && checkUnset.name === 'GazBoard');

    global.fetch = originalFetch;

    /*
     * Update now (applyUpdate): the new copy the browser fetched is told to take
     * over and the page reloads into it. Before this, "Open the download page"
     * opened the same address in a new tab, the saved old copy answered, and a
     * browser could sit on an old version for days.
     */
    const navDesc = Object.getOwnPropertyDescriptor(global, 'navigator');
    const hadWindow = 'window' in global, oldWindow = global.window;
    const run = async ({ waiting, installing, afterUpdate }) => {
      const log = { posted: [], reloads: 0, updates: 0 };
      const listeners = {};
      const worker = (state) => ({ state, _l: [], addEventListener(ev, fn) { this._l.push(fn); }, postMessage(m) { log.posted.push(m && m.type); setTimeout(() => (listeners.controllerchange || []).forEach((f) => f()), 5); } });
      const reg = { waiting: waiting ? worker('installed') : null, installing: installing ? worker('installing') : null,
        async update() { log.updates++; if (afterUpdate === 'installs') { const w = this.installing || worker('installing'); this.installing = w; setTimeout(() => { w.state = 'installed'; this.waiting = w; this.installing = null; w._l.forEach((f) => f()); }, 20); } } };
      Object.defineProperty(global, 'navigator', { configurable: true, writable: true, value: { onLine: true, serviceWorker: {
        getRegistration: async () => reg, addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); } } } });
      global.window = { location: { reload: () => { log.reloads++; } } };
      const res = await updateMgr.applyUpdate({ wait: 300 });
      return { res, ...log };
    };
    try {
      const ready = await run({ waiting: true });
      check('Update now on the web: a new copy that is waiting is told to take over, and the page reloads into it',
        ready.res.ok === true && ready.posted.includes('SKIP_WAITING') && ready.reloads === 1, JSON.stringify(ready));
      const fetched = await run({ afterUpdate: 'installs' });
      check('and when the new copy has not arrived yet, it is fetched first, then switched to',
        fetched.res.ok === true && fetched.updates === 1 && fetched.posted.includes('SKIP_WAITING') && fetched.reloads === 1, JSON.stringify(fetched));
      const none = await run({});
      check('with no new copy to be had (offline), nothing reloads and the app is told so it can say what to do',
        none.res.ok === false && none.reloads === 0 && none.posted.length === 0, JSON.stringify(none));
    } finally {
      if (navDesc) Object.defineProperty(global, 'navigator', navDesc); else delete global.navigator;
      if (hadWindow) global.window = oldWindow; else delete global.window;
    }
  } catch (e) {
    check('version comparison test failed', false, e.message);
  }

  /*
   * The self-rescue (js/sw-rescue.js): an old web copy, whose own update button
   * cannot switch versions (and Firefox, which never lets a waiting version in),
   * is moved onto the new version just after it opens - once, never under a pen.
   */
  try {
    const code = fs.readFileSync(path.join(SRC, 'js', 'sw-rescue.js'), 'utf8');
    const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
    const swSrc = fs.readFileSync(path.join(SRC, 'sw.js'), 'utf8');
    const rescue = ({ controller = true, waiting = false, arrives = false, flagged = false, pen = false } = {}) => new Promise((resolve) => {
      const log = { posted: [], reloads: 0, saved: 0 };
      const swListeners = {}, winListeners = {};
      const store = new Map(flagged ? [['gazboard-sw-rescue', '1']] : []);
      const worker = (state) => ({ state, _l: [], addEventListener(ev, fn) { this._l.push(fn); },
        postMessage(m) { log.posted.push(m && m.type); setTimeout(() => (swListeners.controllerchange || []).forEach((f) => f()), 5); } });
      const reg = { waiting: waiting ? worker('installed') : null, installing: null, _u: [], addEventListener(ev, fn) { if (ev === 'updatefound') this._u.push(fn); } };
      const ctx = {
        navigator: { serviceWorker: { controller: controller ? {} : null, getRegistration: async () => reg,
          addEventListener: (ev, fn) => { (swListeners[ev] = swListeners[ev] || []).push(fn); } } },
        sessionStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, v) },
        location: { reload: () => { log.reloads++; } },
        window: null, Date, Promise, setTimeout
      };
      ctx.window = { app: { persist: async () => { log.saved++; } },
        addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); } };
      vm.runInNewContext(code, ctx);
      if (pen) (winListeners.pointerdown || []).forEach((f) => f({}));
      if (arrives) setTimeout(() => { const w = worker('installing'); reg.installing = w; reg._u.forEach((f) => f()); setTimeout(() => { w.state = 'installed'; w._l.forEach((f) => f()); }, 10); }, 10);
      setTimeout(() => {
        log.whilePenDown = { posted: log.posted.length, reloads: log.reloads };
        if (pen) (winListeners.pointerup || []).forEach((f) => f({}));
        setTimeout(() => resolve({ ...log, flag: store.get('gazboard-sw-rescue') || null }), 80);
      }, 80);
    });
    const waitingNow = await rescue({ waiting: true });
    check('an old web copy with a new version waiting is moved onto it as it opens: board saved, page reloaded, once',
      waitingNow.posted.join() === 'SKIP_WAITING' && waitingNow.reloads === 1 && waitingNow.saved === 1 && waitingNow.flag === '1', JSON.stringify(waitingNow));
    const arriving = await rescue({ arrives: true });
    check('and one that arrives just after opening (Firefox fetches it again every time) is taken the same way',
      arriving.posted.join() === 'SKIP_WAITING' && arriving.reloads === 1, JSON.stringify(arriving));
    const penDown = await rescue({ waiting: true, pen: true });
    check('never while a pen or finger is on the board: it waits for the lift',
      penDown.whilePenDown.posted === 0 && penDown.whilePenDown.reloads === 0 && penDown.posted.join() === 'SKIP_WAITING' && penDown.reloads === 1, JSON.stringify(penDown));
    const already = await rescue({ waiting: true, flagged: true });
    check('only once per tab: a page that has already been moved is left alone (no reload loop)',
      already.posted.length === 0 && already.reloads === 0, JSON.stringify(already));
    const fresh = await rescue({ controller: false, waiting: true });
    check('nothing at all on a first visit, the desktop or the phone app (no saved copy in charge)',
      fresh.posted.length === 0 && fresh.reloads === 0, JSON.stringify(fresh));
    check('the page loads it before anything else, and it is in the offline list',
      /<script src="\.\/js\/sw-rescue\.js"><\/script>\s*<script type="module" src="\.\/js\/platform\/platform\.js">/.test(html) && swSrc.includes("'./js/sw-rescue.js'"),
      'index.html loads it before platform.js: ' + /sw-rescue\.js[\s\S]*platform\.js/.test(html) + ', precached: ' + swSrc.includes("'./js/sw-rescue.js'"));
  } catch (e) {
    check('the web self-rescue tests ran', false, e && e.stack);
  }

  /* ---------------- 4. PDF 1.4 Binary Generator Verification ---------------- */
  try {
    const { generatePdfFromHtml } = await import('../src/js/platform/web-pdf.js');

    // Create a 1x1 transparent PNG data URL
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const dataUrl = `data:image/png;base64,${pngBase64}`;

    // Test with mock DOM parser in Node
    global.DOMParser = class MockDOMParser {
      parseFromString(html) {
        const sheetMatches = [...html.matchAll(/<div class="sheet"([^>]*)>([\s\S]*?)<\/div>/gi)];
        const sheets = sheetMatches.map((sm) => {
          const sheetAttrs = sm[1];
          const inner = sm[2];
          const imgMatch = /<img[^>]+src="([^">]+)"([^>]*)>/i.exec(inner);
          const styleMatch = /style="([^"]*)"/i.exec(sheetAttrs);
          const sheetStyle = styleMatch ? styleMatch[1] : '';

          const imgEl = imgMatch ? {
            getAttribute: (attr) => {
              if (attr === 'src') return imgMatch[1];
              if (attr === 'style') {
                const s = /style="([^"]*)"/i.exec(imgMatch[2]);
                return s ? s[1] : '';
              }
              return null;
            },
            src: imgMatch[1]
          } : null;

          return {
            getAttribute: (attr) => attr === 'style' ? sheetStyle : null,
            querySelector: (sel) => sel === 'img' ? imgEl : null,
            querySelectorAll: (sel) => sel === 'img' && imgEl ? [imgEl] : []
          };
        });

        const imgMatches = [...html.matchAll(/<img[^>]+src="([^">]+)"([^>]*)>/gi)];
        const allImgs = imgMatches.map((im) => ({
          getAttribute: (attr) => {
            if (attr === 'src') return im[1];
            if (attr === 'style') {
              const s = /style="([^"]*)"/i.exec(im[2]);
              return s ? s[1] : '';
            }
            return null;
          },
          src: im[1]
        }));

        return {
          querySelector: (sel) => {
            if (sel === '.sheet') return sheets[0] || null;
            if (sel === 'img') return allImgs[0] || null;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel === '.sheet') return sheets;
            if (sel.includes('img')) return allImgs;
            return [];
          }
        };
      }
    };

    global.Image = class MockImage {
      constructor() {
        this.naturalWidth = 100;
        this.naturalHeight = 100;
        this.width = 100;
        this.height = 100;
        setTimeout(() => { if (this.onload) this.onload(); }, 10);
      }
    };

    const mockCtx = {
      fillStyle: '',
      fillRect: () => {},
      drawImage: () => {}
    };

    const origCreateElement = global.document.createElement;
    global.document.createElement = (tag) => {
      if (tag.toLowerCase() === 'canvas') {
        return {
          width: 100,
          height: 100,
          getContext: () => mockCtx,
          toBlob: (cb) => {
            // Mock JPEG header + bytes
            const fakeJpeg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0xFF, 0xD9]);
            cb(new global.Blob([fakeJpeg], { type: 'image/jpeg' }));
          }
        };
      }
      return origCreateElement(tag);
    };

    // 4a. A4 Landscape with Narrow Margin (8mm)
    const a4LandscapeHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: 297mm 210mm; margin: 0; }
      .sheet { width: 297mm; height: 210mm; box-sizing: border-box; padding: 8mm; }
    </style></head><body>
      <div class="sheet"><img src="${dataUrl}" style="width:281mm;height:174.4mm"></div>
    </body></html>`;

    const a4Res = await generatePdfFromHtml({
      html: a4LandscapeHtml,
      widthIn: 297 / 25.4,
      heightIn: 210 / 25.4
    });

    check('generatePdfFromHtml succeeds for A4 landscape', a4Res.ok === true);
    check('generatePdfFromHtml returns ArrayBuffer', a4Res.data instanceof ArrayBuffer);

    const a4Bytes = Buffer.from(a4Res.data);
    const a4Text = a4Bytes.toString('latin1');
    check('PDF has %PDF-1.4 header', a4Text.startsWith('%PDF-1.4'));
    check('PDF contains /Type /Catalog', a4Text.includes('/Type /Catalog'));
    check('PDF contains /Type /Pages', a4Text.includes('/Type /Pages'));
    check('PDF contains /Type /Page', a4Text.includes('/Type /Page'));
    check('PDF contains /Type /XObject', a4Text.includes('/Type /XObject'));
    check('PDF contains /Filter /DCTDecode', a4Text.includes('/Filter /DCTDecode'));
    check('PDF contains xref table and %%EOF trailer', a4Text.includes('xref') && a4Text.includes('%%EOF'));

    const a4Boxes = [...a4Text.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/g)]
      .map((m) => ({ wPt: +m[3] - +m[1], hPt: +m[4] - +m[2], wMm: ((+m[3] - +m[1]) / 72) * 25.4, hMm: ((+m[4] - +m[2]) / 72) * 25.4 }));

    check('A4 landscape PDF MediaBox matches 297mm x 210mm',
      a4Boxes.length === 1 && Math.abs(a4Boxes[0].wMm - 297) < 0.5 && Math.abs(a4Boxes[0].hMm - 210) < 0.5
    );

    const a4Stream = /stream\s*\n([\s\S]*?)endstream/.exec(a4Text)?.[1] || '';
    check('A4 landscape image is placed with 8mm horizontal margin and centered vertically',
      a4Stream.includes('22.68') && a4Stream.includes('50.4')
    );

    // 4b. Letter Portrait with Normal Margin (15mm)
    const letterPortraitHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: 215.9mm 279.4mm; margin: 0; }
      .sheet { width: 215.9mm; height: 279.4mm; box-sizing: border-box; padding: 15mm; }
    </style></head><body>
      <div class="sheet"><img src="${dataUrl}" style="width:185.9mm;height:115.4mm"></div>
    </body></html>`;

    const letterRes = await generatePdfFromHtml({
      html: letterPortraitHtml,
      widthIn: 8.5,
      heightIn: 11
    });

    const letterBytes = Buffer.from(letterRes.data);
    const letterText = letterBytes.toString('latin1');
    const letterBoxes = [...letterText.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/g)]
      .map((m) => ({ wPt: +m[3] - +m[1], hPt: +m[4] - +m[2], wMm: ((+m[3] - +m[1]) / 72) * 25.4, hMm: ((+m[4] - +m[2]) / 72) * 25.4 }));

    check('Letter portrait PDF MediaBox matches 215.9mm x 279.4mm (8.5in x 11in)',
      letterBoxes.length === 1 && Math.abs(letterBoxes[0].wMm - 215.9) < 0.5 && Math.abs(letterBoxes[0].hMm - 279.4) < 0.5
    );

    const letterStream = /stream\s*\n([\s\S]*?)endstream/.exec(letterText)?.[1] || '';
    check('Letter portrait image is placed with 15mm margin offset', letterStream.includes('42.52'));

    // 4c. A5 Tiled Multi-Page Export (2 pages)
    const tiledHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: 148mm 210mm; margin: 0; }
      .sheet { width: 148mm; height: 210mm; }
    </style></head><body>
      <div class="sheet"><img src="${dataUrl}" style="width:148mm;height:210mm"></div>
      <div class="sheet"><img src="${dataUrl}" style="width:148mm;height:210mm"></div>
    </body></html>`;

    const tiledRes = await generatePdfFromHtml({
      html: tiledHtml,
      widthIn: 148 / 25.4,
      heightIn: 210 / 25.4
    });

    const tiledBytes = Buffer.from(tiledRes.data);
    const tiledText = tiledBytes.toString('latin1');
    const tiledBoxes = [...tiledText.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/g)]
      .map((m) => ({ wPt: +m[3] - +m[1], hPt: +m[4] - +m[2], wMm: ((+m[3] - +m[1]) / 72) * 25.4, hMm: ((+m[4] - +m[2]) / 72) * 25.4 }));

    check('A5 tiled export generates multiple pages', tiledBoxes.length === 2);
    check('A5 tiled export pages all have A5 portrait MediaBox (148mm x 210mm)',
      tiledBoxes.every((b) => Math.abs(b.wMm - 148) < 0.5 && Math.abs(b.hMm - 210) < 0.5)
    );

    // 4d. Multi-page Pad Export (3 pages)
    const padHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: 210mm 297mm; margin: 0; }
      .sheet { width: 210mm; height: 297mm; }
    </style></head><body>
      <div class="sheet"><img src="${dataUrl}" style="width:210mm;height:297mm"></div>
      <div class="sheet"><img src="${dataUrl}" style="width:210mm;height:297mm"></div>
      <div class="sheet"><img src="${dataUrl}" style="width:210mm;height:297mm"></div>
    </body></html>`;

    const padRes = await generatePdfFromHtml({
      html: padHtml,
      widthIn: 210 / 25.4,
      heightIn: 297 / 25.4
    });

    const padBytes = Buffer.from(padRes.data);
    const padText = padBytes.toString('latin1');
    const padBoxes = [...padText.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/g)]
      .map((m) => ({ wPt: +m[3] - +m[1], hPt: +m[4] - +m[2], wMm: ((+m[3] - +m[1]) / 72) * 25.4, hMm: ((+m[4] - +m[2]) / 72) * 25.4 }));

    check('Multi-page pad export generates 3 pages', padBoxes.length === 3);
    check('Multi-page pad export pages have correct pad paper dimensions (A4 portrait)',
      padBoxes.every((b) => Math.abs(b.wMm - 210) < 0.5 && Math.abs(b.hMm - 297) < 0.5)
    );

    // 4e. Full PDF specification & PDF.js parser compatibility verification
    const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const parsedPdf = await pdfjsLib.getDocument({ data: new Uint8Array(padRes.data) }).promise;
    check('Generated PDF parses successfully with PDF.js', parsedPdf.numPages === 3);
    const page1 = await parsedPdf.getPage(1);
    const vp = page1.getViewport({ scale: 1 });
    check('PDF.js viewport matches target page geometry (595.28pt x 841.89pt)',
      Math.abs(vp.width - 595.28) < 0.5 && Math.abs(vp.height - 841.89) < 0.5
    );
  } catch (e) {
    check('PDF generation test failed', false, e.message);
  }

  /* ---------------- 5. Mobile Responsive CSS Validation ---------------- */
  try {
    const cssPath = path.join(SRC, 'css', 'app.css');
    check('app.css exists', fs.existsSync(cssPath));
    const css = await fsp.readFile(cssPath, 'utf8');

    check('app.css supports 100dvh dynamic viewport unit', css.includes('100dvh'));
    check('app.css includes safe-area-inset padding',
      css.includes('env(safe-area-inset-top') &&
      css.includes('env(safe-area-inset-bottom')
    );
    check('app.css includes pointer: coarse touch target rules', css.includes('@media (pointer: coarse)'));
    check('app.css includes smartphone media query (max-width: 480px)', css.includes('@media (max-width: 480px)'));
    check('app.css includes touch-action: none on canvas', css.includes('touch-action: none'));
  } catch (e) {
    check('mobile CSS audit failed', false, e.message);
  }

  /* ---------------- 6. Web Files Bridge Validation ---------------- */
  try {
    const { registerSessionFile, readVirtualFile, writeVirtualFile, fileOrigin } = await import('../src/js/platform/web-files.js');

    const fakeFile = new global.Blob(['Hello GazBoard'], { type: 'text/plain' });
    fakeFile.name = 'test-board.gazboard';

    const token = registerSessionFile(fakeFile);
    check('registerSessionFile returns virt:// path', token.startsWith('virt://'));

    const readBuf = await readVirtualFile(token);
    const readText = new TextDecoder().decode(readBuf);
    check('readVirtualFile retrieves original file contents', readText === 'Hello GazBoard');

    const writeOk = await writeVirtualFile('export.png', new Uint8Array([1, 2, 3]));
    check('writeVirtualFile initiates download without error', writeOk === true);

    // The virtual token counts picks; it does not name the file. Opening the
    // same board twice has to look like the same board, or the desktop's
    // copy-vs-same-document question would be asked again on every open and
    // breed a copy each time. See claimLocalBoard() in app.js.
    const again = new global.Blob(['Hello GazBoard'], { type: 'text/plain' });
    again.name = 'test-board.gazboard';
    Object.defineProperty(again, 'lastModified', { value: 1700000000000 });
    Object.defineProperty(fakeFile, 'lastModified', { value: 1700000000000 });
    const t2 = registerSessionFile(again);
    check('a second pick of the same file gets a different token', token !== t2);
    check('but the same origin, so it is recognised as the same board',
      fileOrigin(token) && fileOrigin(token) === fileOrigin(t2), fileOrigin(t2));

    // a genuinely different file must NOT be mistaken for it
    const other = new global.Blob(['Hello GazBoard, but longer'], { type: 'text/plain' });
    other.name = 'test-board.gazboard';
    Object.defineProperty(other, 'lastModified', { value: 1700000000000 });
    const t3 = registerSessionFile(other);
    check('a different file of the same name is not mistaken for it',
      fileOrigin(t3) !== fileOrigin(token), fileOrigin(t3));

    check('an unknown token has no origin at all', fileOrigin('virt://nope/x') === null);
  } catch (e) {
    check('web files bridge failed', false, e.message);
  }

  /* ---------------- 7. Web Platform Adapter Contract Parity ---------------- */
  try {
    const adapterPath = fs.existsSync(path.join(DIST, 'js', 'platform', 'web-adapter.js'))
      ? '../dist-web/js/platform/web-adapter.js'
      : '../src/js/platform/web-adapter.js';
    const { createWebAdapter } = await import(adapterPath);
    const adapter = createWebAdapter();

    const requiredMethods = [
      'info', 'readFile', 'fileOrigin', 'writeFile', 'openDialog', 'saveDialog',
      'showItem', 'openReleases', 'checkForUpdate', 'reloadIntoUpdate', 'importToPdf', 'exportPdf',
      'onMenu', 'onOpenFile', 'onWindowResized', 'onFlush'
    ];

    for (const m of requiredMethods) {
      check(`adapter has method: ${m}`, typeof adapter[m] === 'function');
    }
    const panels = await fsp.readFile(path.join(SRC, 'js', 'ui', 'panels.js'), 'utf8');
    check('web has no desktop storage bridge, so Settings hides the Storage section',
      !('storage' in adapter) && /window\.board\?\.storage \? h\('div', \{\}\) : null/.test(panels));

    const requiredBoardMethods = ['list', 'load', 'save', 'remove', 'last', 'setLast', 'resume', 'migrate'];
    for (const m of requiredBoardMethods) {
      check(`adapter.boards has method: ${m}`, typeof adapter.boards[m] === 'function');
    }

    const requiredAssetMethods = ['put', 'get', 'have'];
    for (const m of requiredAssetMethods) {
      check(`adapter.assets has method: ${m}`, typeof adapter.assets[m] === 'function');
    }

    const info = await adapter.info();
    const expectedVersion = fs.existsSync(path.join(DIST, 'js', 'platform', 'web-adapter.js'))
      ? PKG.version
      : '__APP_VERSION__';
    check('adapter.info() returns web runtime info', info.platform === 'browser' && info.isWeb === true && info.version === expectedVersion);

    // A dropped file has no place on disk in a browser. The adapter gives it
    // the same stand-in path Add would, so the board imports a dropped PDF
    // (and opens a dropped board) the way it does a picked one.
    const pdf = new global.Blob(['%PDF-1.4 dropped'], { type: 'application/pdf' });
    pdf.name = 'Week 5 notes.pdf';
    const dropPath = typeof adapter.pathForFile === 'function' ? adapter.pathForFile(pdf) : '';
    const imported = dropPath ? await adapter.importToPdf(dropPath) : null;
    const bytes = imported?.data ? new TextDecoder().decode(imported.data) : '';
    check('a file dropped in the browser gets a readable path that keeps its name',
      /\/Week 5 notes\.pdf$/.test(dropPath), `path: "${dropPath}"`);
    check('and a dropped PDF imports through the same road as Add > Document',
      imported?.ok === true && bytes === '%PDF-1.4 dropped' && imported.name === 'Week 5 notes.pdf',
      `import answered ${JSON.stringify({ ok: imported?.ok, name: imported?.name, error: imported?.error, bytes })}`);
    const sly = new global.Blob(['x'], { type: 'text/plain' });
    sly.name = '../evil/name.gazboard';
    const slyPath = adapter.pathForFile ? adapter.pathForFile(sly) : '';
    check('a slash in a dropped file name cannot split the path',
      slyPath.split('/').pop() === '.._evil_name.gazboard', `path: "${slyPath}"`);

    // the platform-wide drop catcher must leave alone a drop the board already took, or a dropped board opens twice
    const platformSrc = fs.readFileSync(path.join(SRC, 'js', 'platform', 'platform.js'), 'utf8');
    check('a drop the board handled is not handled again by the page-wide catcher',
      /addEventListener\('drop'[\s\S]{0,200}if \(e\.defaultPrevented\) return;/.test(platformSrc),
      'platform.js drop listener should start with: if (e.defaultPrevented) return;');
  } catch (e) {
    check('web adapter contract parity failed', false, e.message);
  }

  /* ---------------- 8. Popover Event Listener Leak & Cleanup ---------------- */
  try {
    const { openPopover, closePopover } = await import('../src/js/ui/popover.js');
    const listeners = [];
    const origAdd = global.document.addEventListener;
    const origRemove = global.document.removeEventListener;

    global.document.addEventListener = (type, fn, capture) => {
      listeners.push({ type, fn, capture });
      if (origAdd) origAdd(type, fn, capture);
    };
    global.document.removeEventListener = (type, fn, capture) => {
      const idx = listeners.findIndex((l) => l.type === type && l.fn === fn);
      if (idx >= 0) listeners.splice(idx, 1);
      if (origRemove) origRemove(type, fn, capture);
    };

    const content = global.document.createElement('div');
    const anchor = { x: 100, y: 100 };
    openPopover(anchor, content, { key: 'test-pop' });

    // Simulate tick for setTimeout listener attachment
    await new Promise((r) => setTimeout(r, 10));
    check('openPopover adds pointerdown listener', listeners.some((l) => l.type === 'pointerdown'));

    closePopover();
    check('closePopover cleans up document pointerdown listener (no leak)', !listeners.some((l) => l.type === 'pointerdown'));

    global.document.addEventListener = origAdd;
    global.document.removeEventListener = origRemove;
  } catch (e) {
    check('popover listener cleanup test failed', false, e.message);
  }

  /* ---------------- 9. Standard Fonts Precache Verification ---------------- */
  try {
    const swPath = path.join(SRC, 'sw.js');
    const swContent = await fsp.readFile(swPath, 'utf8');
    const requiredFonts = [
      'FoxitDingbats.pfb', 'FoxitFixed.pfb', 'FoxitFixedBold.pfb',
      'FoxitFixedBoldItalic.pfb', 'FoxitFixedItalic.pfb', 'FoxitSerif.pfb',
      'FoxitSerifBold.pfb', 'FoxitSerifBoldItalic.pfb', 'FoxitSerifItalic.pfb',
      'FoxitSymbol.pfb', 'LiberationSans-Bold.ttf', 'LiberationSans-BoldItalic.ttf',
      'LiberationSans-Italic.ttf', 'LiberationSans-Regular.ttf'
    ];

    let allFontsPresent = true;
    for (const f of requiredFonts) {
      if (!swContent.includes(f)) {
        allFontsPresent = false;
        break;
      }
    }
    check('Service Worker precaches standard fonts for offline PDF rendering', allFontsPresent);
    check('Service Worker handles ignoreSearch for resilient offline SPA navigation', swContent.includes('ignoreSearch: true'));
  } catch (e) {
    check('standard fonts precache test failed', false, e.message);
  }

  /* ---------------- 10. Build Version Derivation & Single Source of Truth ---------------- */
  try {
    check('package.json provides valid version string', typeof PKG.version === 'string' && /^\d+\.\d+\.\d+/.test(PKG.version));

    check('dist-web distribution directory exists', fs.existsSync(DIST));

    const distSwPath = path.join(DIST, 'sw.js');
    check('dist-web/sw.js exists', fs.existsSync(distSwPath));
    const distSwContent = await fsp.readFile(distSwPath, 'utf8');
    check('dist-web/sw.js contains package.json version', distSwContent.includes(`const VERSION = ${JSON.stringify(PKG.version)};`));
    check('dist-web/sw.js defines versioned shell cache', distSwContent.includes('const SHELL_CACHE = `gazboard-shell-v${VERSION}`;'));
    check('dist-web/sw.js defines versioned runtime cache', distSwContent.includes('const RUNTIME_CACHE = `gazboard-runtime-v${VERSION}`;'));
    check('dist-web/sw.js uses atomic cache.addAll precaching', distSwContent.includes('cache.addAll(PRECACHE_ASSETS)'));

    const distAdapterPath = path.join(DIST, 'js', 'platform', 'web-adapter.js');
    check('dist-web/web-adapter.js exists', fs.existsSync(distAdapterPath));
    const distAdapterContent = await fsp.readFile(distAdapterPath, 'utf8');
    check('dist-web/web-adapter.js contains package.json version', distAdapterContent.includes(`const APP_VERSION = ${JSON.stringify(PKG.version)};`));

    const distVersionPath = path.join(DIST, 'version.json');
    check('dist-web/version.json exists', fs.existsSync(distVersionPath));
    const distVersionMeta = JSON.parse(await fsp.readFile(distVersionPath, 'utf8'));
    check('dist-web/version.json contains package.json version', distVersionMeta.version === PKG.version);
    check('dist-web/version.json buildId derives from package.json version', typeof distVersionMeta.buildId === 'string' && distVersionMeta.buildId.startsWith(`${PKG.version}-pwa-`));
  } catch (e) {
    check('build version derivation verification failed', false, e.message);
  }

  /* ---------------- 11. Storage & haveAssets() Promise Resolution Verification ---------------- */
  try {
    const storage = await import('../src/js/platform/web-storage.js');

    // Bounded execution helper ensuring tests fail fast if a promise hangs
    function withTimeout(promise, ms = 1000, desc = 'operation') {
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${desc}`)), ms);
      });
      return Promise.race([
        promise.then((res) => { clearTimeout(timer); return res; }, (err) => { clearTimeout(timer); throw err; }),
        timeoutPromise
      ]);
    }

    // 11a. Regression test for reviewer's bug: invalid IDs must not cause haveAssets() to hang indefinitely
    const singleInvalidRes = await withTimeout(storage.haveAssets(['invalid-asset-id']), 500, 'haveAssets single invalid ID');
    check('haveAssets resolves promptly for invalid asset ID without hanging', singleInvalidRes && singleInvalidRes['invalid-asset-id'] === false);

    const multiInvalidRes = await withTimeout(storage.haveAssets(['invalid-1', 'invalid-2', '']), 500, 'haveAssets multiple invalid IDs');
    check('haveAssets resolves promptly for list of multiple invalid IDs',
      multiInvalidRes &&
      multiInvalidRes['invalid-1'] === false &&
      multiInvalidRes['invalid-2'] === false &&
      multiInvalidRes[''] === false
    );

    // 11b. Empty and non-array inputs
    const emptyRes = await withTimeout(storage.haveAssets([]), 500, 'haveAssets empty array');
    check('haveAssets settles for empty array input', typeof emptyRes === 'object' && Object.keys(emptyRes).length === 0);

    const nullRes = await withTimeout(storage.haveAssets(null), 500, 'haveAssets null');
    const undefinedRes = await withTimeout(storage.haveAssets(undefined), 500, 'haveAssets undefined');
    check('haveAssets settles for non-array input (null/undefined)',
      typeof nullRes === 'object' && Object.keys(nullRes).length === 0 &&
      typeof undefinedRes === 'object' && Object.keys(undefinedRes).length === 0
    );

    // 11c. Put a real asset and verify haveAssets detects both existing and missing IDs
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const dataUrl = `data:image/png;base64,${pngBase64}`;
    const putRes = await storage.putAsset(dataUrl);
    check('storage.putAsset stores an asset and returns an ID', putRes && typeof putRes.id === 'string' && /^[0-9a-f]{64}\.png$/.test(putRes.id));

    const existingId = putRes.id;
    const missingId = '0000000000000000000000000000000000000000000000000000000000000000.png';

    const existingRes = await withTimeout(storage.haveAssets([existingId]), 500, 'haveAssets existing ID');
    check('haveAssets resolves true for existing asset ID', existingRes && existingRes[existingId] === true);

    const missingRes = await withTimeout(storage.haveAssets([missingId]), 500, 'haveAssets missing ID');
    check('haveAssets resolves false for missing valid asset ID', missingRes && missingRes[missingId] === false);

    // 11d. Mixed input with existing, missing, invalid, and empty strings
    const mixedInput = [existingId, 'invalid-id-123', missingId, '', 'another-bad-id'];
    const mixedRes = await withTimeout(storage.haveAssets(mixedInput), 500, 'haveAssets mixed input');
    check('haveAssets resolves correct mapping for mixed valid, missing, and invalid IDs',
      mixedRes &&
      mixedRes[existingId] === true &&
      mixedRes['invalid-id-123'] === false &&
      mixedRes[missingId] === false &&
      mixedRes[''] === false &&
      mixedRes['another-bad-id'] === false
    );

    // 11e. Duplicate IDs in input list
    const duplicateRes = await withTimeout(storage.haveAssets([existingId, 'bad-id', existingId]), 500, 'haveAssets duplicates');
    check('haveAssets resolves correctly when input list contains duplicate IDs',
      duplicateRes &&
      duplicateRes[existingId] === true &&
      duplicateRes['bad-id'] === false
    );

    // 11f. Adapter delegation parity (window.board.assets.have)
    const { createWebAdapter } = await import('../src/js/platform/web-adapter.js');
    const adapter = createWebAdapter();
    const adapterRes = await withTimeout(adapter.assets.have([existingId, 'bad-id']), 500, 'adapter.assets.have');
    check('adapter.assets.have delegates to storage and resolves accurately',
      adapterRes &&
      adapterRes[existingId] === true &&
      adapterRes['bad-id'] === false
    );
  } catch (e) {
    check('storage haveAssets verification failed', false, e.message);
  }

  /* ---------------- 12. SHA-256 Fallback & Content-Addressed Collision Regression ---------------- */
  try {
    const storage = await import('../src/js/platform/web-storage.js');
    const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

    function makePngDataUrl(buf) {
      return `data:image/png;base64,${Buffer.from(buf).toString('base64')}`;
    }

    try {
      // Temporarily disable Web Crypto (crypto.subtle) to explicitly force pure-JS fallback path
      Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });

      // Test 1: NIST SHA-256 Vectors (FIPS 180-4) via putAsset
      const nistVectors = [
        { name: 'empty string', text: '', expected: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' },
        { name: 'abc', text: 'abc', expected: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' },
        { name: 'fox without period', text: 'The quick brown fox jumps over the lazy dog', expected: 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592' },
        { name: 'fox with period', text: 'The quick brown fox jumps over the lazy dog.', expected: 'ef537f25c895bfa782526529a9b63d97aa631564d5d789c2b765448c8635fb6c' }
      ];

      for (const nv of nistVectors) {
        const dataUrl = `data:image/png;base64,${Buffer.from(nv.text).toString('base64')}`;
        const res = await storage.putAsset(dataUrl);
        const expectedId = `${nv.expected}.png`;
        check(`SHA-256 fallback matches NIST vector for ${nv.name}`, res && res.id === expectedId, `id: ${res?.id}`);
      }

      // Test 2: Differential Testing against Node.js crypto across multiple boundary lengths
      const testLengths = [0, 1, 2, 7, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 255, 256, 1024, 2048];
      let diffPassed = true;
      let diffFailureDetail = '';

      for (const len of testLengths) {
        const buf = Buffer.alloc(len);
        for (let i = 0; i < len; i++) {
          buf[i] = (i * 37 + (i % 7) * 13) & 0xff;
        }
        const expectedHash = crypto.createHash('sha256').update(buf).digest('hex');
        const dataUrl = makePngDataUrl(buf);
        const res = await storage.putAsset(dataUrl);
        if (!res || res.id !== `${expectedHash}.png`) {
          diffPassed = false;
          diffFailureDetail = `Length ${len}: got ${res?.id}, expected ${expectedHash}.png`;
          break;
        }
      }
      check('SHA-256 fallback matches Node crypto across boundary lengths (0..2048 bytes)', diffPassed, diffFailureDetail);

      // Test 3: Disable Web Crypto verification
      check('SHA-256 fallback executes successfully when Web Crypto subtle is unavailable', typeof global.crypto === 'undefined');

      // Test 4: Reproduce reviewer 48-byte differential collision pattern
      const bufA = Buffer.alloc(48);
      const bufB = Buffer.alloc(48);
      for (let i = 0; i < 48; i++) {
        bufA[i] = (i * 5) & 0xff;
        bufB[i] = (i * 5) & 0xff;
      }
      bufB[0] ^= 0x5a;
      bufB[24] ^= 0x5a;

      const hashA = crypto.createHash('sha256').update(bufA).digest('hex');
      const hashB = crypto.createHash('sha256').update(bufB).digest('hex');
      const resA = await storage.putAsset(makePngDataUrl(bufA));
      const resB = await storage.putAsset(makePngDataUrl(bufB));

      check('Reviewer 48-byte differential inputs are non-identical', !bufA.equals(bufB));
      check('SHA-256 fallback generates distinct hashes for 48-byte differential inputs (no % 24 collision)',
        resA && resB && resA.id !== resB.id && resA.id === `${hashA}.png` && resB.id === `${hashB}.png`,
        `resA: ${resA?.id?.slice(0, 16)}..., resB: ${resB?.id?.slice(0, 16)}...`
      );

      // Test 5: Asset-level regression: distinct assets coexist in IndexedDB without silent replacement
      const getA = await storage.getAsset(resA.id);
      const getB = await storage.getAsset(resB.id);
      const expectedUrlA = makePngDataUrl(bufA);
      const expectedUrlB = makePngDataUrl(bufB);

      check('Distinct assets coexist independently in store without deduplication collision',
        getA === expectedUrlA && getB === expectedUrlB && getA !== getB
      );

    } finally {
      if (origCryptoDesc) {
        Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
      }
    }

    // Verify Web Crypto fast path produces identical hash to fallback path
    const testSample = Buffer.from('GazBoard Web Crypto Fast Path Parity Verification');
    const fastExpectedHash = crypto.createHash('sha256').update(testSample).digest('hex');
    const fastRes = await storage.putAsset(makePngDataUrl(testSample));
    check('Web Crypto fast path and fallback generate identical standard SHA-256 IDs',
      fastRes && fastRes.id === `${fastExpectedHash}.png`
    );

  } catch (e) {
    check('SHA-256 fallback regression tests failed', false, e.message);
  }

  /* ---------------- Sharing on the network is desktop-only ----------------
   *
   * The browser cannot bind a listening socket or answer one, so LAN sharing
   * has no meaning here. What matters is that the web build does not merely
   * fail at it quietly but never offers it: no folder of transport code in the
   * bundle, no bridge to call, and no section in Settings promising something
   * this runtime cannot do.
   */
  try {
    const adapter = fs.readFileSync(path.join(SRC, 'js/platform/web-adapter.js'), 'utf8');
    // `async` contains "sync", so this looks for the property, not the word.
    check('the web build exposes no sync bridge at all',
      !/\bsync\s*:/.test(adapter) && !/board\.sync\s*=/.test(adapter));

    const shipped = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full); else shipped.push(full);
      }
    };
    if (fs.existsSync(DIST)) walk(DIST);

    // None of the transport ships. It is main-process CommonJS that the
    // renderer never imports, so it cannot arrive here by accident - but a
    // build script that started copying the repo wholesale would change that.
    const transport = shipped.filter((f) => /[\\/]sync[\\/]/.test(f)
      || /(protocol|firewall)\.js$/.test(path.basename(f)));
    check('and none of the transport code is in the bundle',
      transport.length === 0, transport.map((f) => path.relative(DIST, f)).join(', '));

    const bundle = shipped.filter((f) => f.endsWith('.js'))
      .map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    check('nothing in the web bundle can open a socket or announce this browser',
      !/createSyncNode|dgram|setBroadcast|X25519/.test(bundle));

    // The Settings section is behind a guard rather than absent from the file,
    // so the guard itself is the thing worth pinning.
    const panels = fs.readFileSync(path.join(SRC, 'js/ui/panels.js'), 'utf8');
    check('Settings only offers sharing when there is a bridge to do it with',
      /\(window\.board && window\.board\.sync\) \? h\('div'/.test(panels));

    const app = fs.readFileSync(path.join(SRC, 'js/app.js'), 'utf8');
    check('and start-up gives up on sharing before touching anything',
      /if \(!window\.board \|\| !window\.board\.sync\) return;/.test(app));
  } catch (e) {
    check('desktop-only sharing checks failed', false, e.message);
  }

  /* ---------------- Colouring pages beside the app (pages/<name>) ---------------- */
  try {
    const pagesDir = path.join(ROOT, 'pages');
    const names = fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
    const pkgFiles = (PKG.build && PKG.build.files) || [];
    check('pages beside the app stay out of the desktop and Android apps (only src/ is packed)',
      !pkgFiles.some((f) => /^pages/.test(f)) && names.every((n) => !fs.existsSync(path.join(SRC, n))),
      `build.files: ${JSON.stringify(pkgFiles.filter((f) => /pages/.test(f)))}; in src: ${names.filter((n) => fs.existsSync(path.join(SRC, n))).join(', ') || 'none'}`);
    const app = fs.readFileSync(path.join(SRC, 'js/app.js'), 'utf8');
    const m = /if \(!(\/\^\[a-z0-9-\]\+\\\/\[a-z0-9-\]\+\\\.gazboard\$\/)\.test\(want\)\) return false;/.exec(app);
    const allowed = m ? eval(m[1]) : null;
    const samples = { good: 'rong-e-bijoy/01-the-river-crossing.gazboard',
      bad: ['https://evil.example/x.gazboard', '//evil.example/a/b.gazboard', '../secret/x.gazboard', 'a/b/c.gazboard', 'rong-e-bijoy/x.json', 'A/B.gazboard', 'a/b.gazboard?x=1'] };
    check('a "Colour it now" link can only open a board that ships with the web app',
      !!allowed && allowed.test(samples.good) && samples.bad.every((b) => !allowed.test(b)),
      allowed ? `let through: ${samples.bad.filter((b) => allowed.test(b)).join(', ') || 'nothing bad'}; good one ${allowed.test(samples.good) ? 'opens' : 'REFUSED'}` : 'the guard in openFromLink was not found');
    for (const n of names) {
      const out = path.join(DIST, n);
      const index = path.join(out, 'index.html');
      check(`pages/${n} is on the web at /${n}/`, fs.existsSync(index), `looked for ${index}`);
      if (!fs.existsSync(index)) continue;
      const html = fs.readFileSync(index, 'utf8');
      // data-href / data-src: what a page links to once its day has come (see the script on the page)
      const refs = [...html.matchAll(/(?:href|src|data-href|data-src)="([^"#]+)"/g)].map((x) => x[1]).filter((u) => !/^(https?:|mailto:|\.\.\/$)/.test(u));
      const opens = refs.filter((u) => u.startsWith('../?open=')).map((u) => decodeURIComponent(u.slice('../?open='.length)));
      const local = refs.filter((u) => !u.startsWith('../'));
      const missing = local.filter((u) => !fs.existsSync(path.join(out, u)));
      const badOpen = opens.filter((o) => !(allowed && allowed.test(o)) || !fs.existsSync(path.join(DIST, o)));
      check(`every download and picture on /${n}/ is there`, local.length > 0 && missing.length === 0, `${local.length} links; missing: ${missing.join(', ') || 'none'}`);
      check(`every "Colour it now" on /${n}/ opens a board that is there`, opens.length > 0 && badOpen.length === 0, `${opens.length} buttons; broken: ${badOpen.join(', ') || 'none'}`);
      // a page waiting for its day: the card carries no working link and no clear picture until the script opens it
      const cards = [...html.matchAll(/<article class="card locked" data-day="(\d+)">([\s\S]*?)<\/article>/g)];
      const leaky = cards.filter((c) => / href="/.test(c[2]) || !/<img src="thumbs\/blur-/.test(c[2])).map((c) => c[1]);
      const days = cards.map((c) => +c[1]);
      check(`on /${n}/ each page opens on its own day, 10 to 16 December, and gives nothing away before`,
        cards.length === 7 && days.join() === '10,11,12,13,14,15,16' && leaky.length === 0 && /Date\.UTC\(2026, 11, day, 0, 0\) - 6 \* 3600 \* 1000/.test(html),
        `${cards.length} cards, days ${days.join(',')}; cards with a live link or a clear picture before their day: ${leaky.join(',') || 'none'}`);
      const boards = fs.readdirSync(out).filter((f) => f.endsWith('.gazboard'));
      const wrong = [];
      for (const f of boards) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(out, f), 'utf8'));
          const img = (d.objects || []).find((o) => o.type === 'image');
          const pg = (d.pages || [])[0];
          if (!img || !img.locked || !/^data:image\//.test(img.src || '') || !pg || Math.round(img.w) !== Math.round(pg.w) || Math.round(img.h) !== Math.round(pg.h)) wrong.push(f);
        } catch (e) { wrong.push(f + ' (' + e.message + ')'); }
      }
      check(`each board on /${n}/ is one locked page that fills its sheet`, boards.length > 0 && wrong.length === 0, `${boards.length} boards; wrong: ${wrong.join(', ') || 'none'}`);
    }
  } catch (e) {
    check('colouring pages checks failed', false, e.message);
  }

  /* ---------------- The libraries that ship inside the app ---------------- */
  // src/vendor holds copies, and no security alert looks there: a fixed package.json alone fixes nothing for the people using it.
  for (const [copy, from] of [['mammoth.browser.min.js', 'mammoth/mammoth.browser.min.js'], ['jszip.min.js', 'jszip/dist/jszip.min.js'],
    ['pdf.min.mjs', 'pdfjs-dist/build/pdf.min.mjs'], ['pdf.worker.min.mjs', 'pdfjs-dist/build/pdf.worker.min.mjs']]) {
    const mod = from.split('/')[0];
    try {
      const sum = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12);
      const ours = sum(path.join(SRC, 'vendor', copy)), theirs = sum(path.join(ROOT, 'node_modules', from));
      const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', mod, 'package.json'), 'utf8')).version;
      check(`src/vendor/${copy} is the copy from the installed ${mod}`, ours === theirs, `ours ${ours}, ${mod} ${version} has ${theirs}; if they differ, run "npm ci", then copy node_modules/${from} over it`);
    } catch (e) { check(`src/vendor/${copy} is the copy from the installed ${mod}`, false, e.message); }
  }
  // A Word file can carry style rules of its own, and one badly made rule used to hold the import for minutes (GHSA-fp33-4hh4-xjj5).
  // In a process of its own, so that a freeze is a failure here and not a test run that never ends.
  {
    const code = `
      // src/ is marked as modules, and these two are the older kind of script: read and run, not required
      const load = (f) => { const m = { exports: {} }; new Function('module', 'exports', 'require', require('fs').readFileSync(f, 'utf8'))(m, m.exports, require); return m.exports; };
      const JSZip = load(${JSON.stringify(path.join(SRC, 'vendor/jszip.min.js'))}), word = load(${JSON.stringify(path.join(SRC, 'vendor/mammoth.browser.min.js'))});
      (async () => {
        const z = new JSZip(), ns = 'http://schemas.openxmlformats.org/';
        z.file('[Content_Types].xml', '<Types xmlns="' + ns + 'package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>');
        z.file('_rels/.rels', '<Relationships xmlns="' + ns + 'package/2006/relationships"><Relationship Id="r1" Type="' + ns + 'officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
        z.file('word/document.xml', '<w:document xmlns:w="' + ns + 'wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>');
        z.file('mammoth/style-map', "p[style-name='" + '\\\\a'.repeat(5000));
        const arrayBuffer = await z.generateAsync({ type: 'arraybuffer' }), t = Date.now();
        const r = await word.convertToHtml({ arrayBuffer });
        console.log(JSON.stringify({ html: r.value, ms: Date.now() - t }));
      })();`;
    const run = require('node:child_process').spawnSync(process.execPath, ['-e', code], { cwd: require('node:os').tmpdir(), timeout: 20000, encoding: 'utf8' });
    let got = null; try { got = JSON.parse(run.stdout); } catch { /* said below */ }
    check('a Word file with a badly made style rule opens at once and does not freeze', !!got && got.html.includes('Hello') && got.ms < 10000,
      got ? JSON.stringify(got) : `no answer: ${run.error?.code || 'exit ' + run.status} ${String(run.stderr).slice(0, 300)}`);
  }

  /* ---------------- Results Summary ---------------- */
  console.log(`\n========================================`);
  console.log(`  Web/PWA Test Suite: ${pass} passed, ${fail} failed`);
  console.log(`========================================\n`);

  if (fail > 0) {
    process.exit(1);
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Test runner encountered unexpected error:', err);
  process.exit(1);
});
