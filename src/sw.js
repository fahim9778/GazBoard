// Production Service Worker for GazBoard PWA.
// Fully offline-first, versioned, atomic updates, zero-loss durability.

const VERSION = '__SW_VERSION__';
const SHELL_CACHE = `gazboard-shell-v${VERSION}`;
const RUNTIME_CACHE = `gazboard-runtime-v${VERSION}`;

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './assets/fonts/gazboard-emoji.woff2',
  './assets/sounds/pencil-texture.wav',
  './assets/fonts/board/cascadia-mono-latin-400-normal.woff2',
  './assets/fonts/board/cascadia-mono-latin-600-normal.woff2',
  './assets/fonts/board/cascadia-mono-latin-ext-400-normal.woff2',
  './assets/fonts/board/cascadia-mono-latin-ext-600-normal.woff2',
  './assets/fonts/board/comic-neue-latin-400-normal.woff2',
  './assets/fonts/board/comic-neue-latin-700-normal.woff2',
  './assets/fonts/board/gelasio-latin-400-normal.woff2',
  './assets/fonts/board/gelasio-latin-600-normal.woff2',
  './assets/fonts/board/gelasio-latin-ext-400-normal.woff2',
  './assets/fonts/board/gelasio-latin-ext-600-normal.woff2',
  './assets/fonts/board/arimo-latin-400-normal.woff2',
  './assets/fonts/board/arimo-latin-700-normal.woff2',
  './assets/fonts/board/arimo-latin-ext-400-normal.woff2',
  './assets/fonts/board/arimo-latin-ext-700-normal.woff2',
  './assets/fonts/board/tinos-latin-400-normal.woff2',
  './assets/fonts/board/tinos-latin-700-normal.woff2',
  './assets/fonts/board/tinos-latin-ext-400-normal.woff2',
  './assets/fonts/board/tinos-latin-ext-700-normal.woff2',
  './assets/fonts/board/kalam-latin-400-normal.woff2',
  './assets/fonts/board/kalam-latin-700-normal.woff2',
  './assets/fonts/board/kalam-latin-ext-400-normal.woff2',
  './assets/fonts/board/kalam-latin-ext-700-normal.woff2',
  './assets/fonts/board/open-sans-latin-400-normal.woff2',
  './assets/fonts/board/open-sans-latin-600-normal.woff2',
  './assets/fonts/board/open-sans-latin-ext-400-normal.woff2',
  './assets/fonts/board/open-sans-latin-ext-600-normal.woff2',
  './assets/fonts/board/noto-sans-arabic-arabic-400-normal.woff2',
  './assets/fonts/board/noto-sans-arabic-arabic-600-normal.woff2',
  './assets/fonts/board/noto-sans-bengali-bengali-400-normal.woff2',
  './assets/fonts/board/noto-sans-bengali-bengali-600-normal.woff2',
  './js/errors.js',
  './js/i18n.js',
  './js/fontpack.js',
  './js/app.js',
  './js/export.js',
  './js/backup.js',
  './js/board-export.js',
  './js/gif.js',
  './js/replay.js',
  './js/handwriting.js',
  './js/videomux.js',
  './js/insert.js',
  './js/sharppdf.js',
  './js/sw-rescue.js',
  './locales/ar.json',
  './locales/bn.json',
  './locales/de.json',
  './locales/es.json',
  './locales/pt-BR.json',
  './locales/zh-Hans.json',
  './locales/zh-Hant.json',
  './js/templates.js',
  './js/core/boardrefs.js',
  './js/core/camera.js',
  './js/core/lastview.js',
  './js/core/connectors.js',
  './js/core/cursors.js',
  './js/core/emoji.js',
  './js/core/erase.js',
  './js/core/folders.js',
  './js/core/bin.js',
  './js/core/mytemplates.js',
  './js/core/calc.js',
  './js/live/link.js',
  './js/live/ops.js',
  './js/live/session.js',
  './js/live/who.js',
  './js/live/merge.js',
  './js/contact.js',
  './js/core/recent.js', './js/core/pencilsound.js',
  './js/core/maths.js',
  './js/ui/graphedit.js',
  './js/ui/mathedit.js',
  './js/ui/spinner.js',
  './js/ui/finder.js',
  './js/ui/live.js',
  './js/ui/news.js',
  './js/ui/newyear.js',
  './js/ui/voice.js',
  './js/ui/phonecard.js',
  './js/lesson.js',
  './js/lesson-tap.js',
  './js/ui/spotlight.js',
  './js/ui/radial.js',
  './js/core/hit.js',
  './js/core/ink.js',
  './js/core/inktrail.js',
  './js/core/graph.js',
  './js/core/pages.js',
  './js/core/plot.js',
  './js/core/quotes.js',
  './js/core/yearplan.js',
  './js/core/recognize.js',
  './js/core/render.js',
  './js/core/richtext.js',
  './js/core/store.js',
  './js/core/glitter.js',
  './js/core/gentle.js',
  './js/core/surface.js',
  './js/core/tools.js',
  './js/core/transform.js',
  './js/core/util.js',
  './js/core/version.js',
  './js/importers/pdf.js',
  './js/importers/clean.js',
  './js/importers/pptx.js',
  './js/importers/slidemedia.js',
  './js/importers/slideanim.js',
  './js/ui/boardpicker.js',
  './js/ui/contextmenu.js',
  './js/ui/icons.js',
  './js/ui/pagepicker.js',
  './js/ui/palettes.js',
  './js/ui/panels.js',
  './js/ui/pdfdialog.js',
  './js/ui/popover.js',
  './js/ui/present.js',
  './js/ui/pagestrip.js',
  './js/ui/textedit.js',
  './js/ui/thumb.js',
  './js/ui/timer.js',
  './js/ui/calculator.js',
  './js/ui/toolbar.js',
  './js/platform/platform.js',
  './js/platform/android-adapter.js',
  './js/platform/web-adapter.js',
  './js/platform/web-clipboard.js',
  './js/platform/web-storage.js',
  './js/platform/web-files.js',
  './js/platform/web-pdf.js',
  './js/platform/update-manager.js',
  './vendor/jszip.min.js',
  './vendor/katex/katex.min.js',
  './vendor/katex/katex.min.css',
  './vendor/katex/fonts/KaTeX_AMS-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Main-Bold.woff2',
  './vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2',
  './vendor/katex/fonts/KaTeX_Main-Italic.woff2',
  './vendor/katex/fonts/KaTeX_Main-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2',
  './vendor/katex/fonts/KaTeX_Math-Italic.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2',
  './vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Script-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size1-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size2-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size3-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Size4-Regular.woff2',
  './vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2',
  './vendor/mammoth.browser.min.js',
  './vendor/pdf.min.mjs',
  './vendor/pdf.worker.min.mjs',
  './vendor/standard_fonts/FoxitDingbats.pfb',
  './vendor/standard_fonts/FoxitFixed.pfb',
  './vendor/standard_fonts/FoxitFixedBold.pfb',
  './vendor/standard_fonts/FoxitFixedBoldItalic.pfb',
  './vendor/standard_fonts/FoxitFixedItalic.pfb',
  './vendor/standard_fonts/FoxitSerif.pfb',
  './vendor/standard_fonts/FoxitSerifBold.pfb',
  './vendor/standard_fonts/FoxitSerifBoldItalic.pfb',
  './vendor/standard_fonts/FoxitSerifItalic.pfb',
  './vendor/standard_fonts/FoxitSymbol.pfb',
  './vendor/standard_fonts/LiberationSans-Bold.ttf',
  './vendor/standard_fonts/LiberationSans-BoldItalic.ttf',
  './vendor/standard_fonts/LiberationSans-Italic.ttf',
  './vendor/standard_fonts/LiberationSans-Regular.ttf',
  './assets/icon.png',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-16.png',
  './assets/icon-32.png',
  './assets/icon-64.png',
  './assets/icon-128.png',
  './assets/icon-256.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(PRECACHE_ASSETS))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(async (keys) => {
      // Clean up outdated caches
      for (const key of keys) {
        if (key !== SHELL_CACHE && key !== RUNTIME_CACHE && key.startsWith('gazboard-')) {
          console.log(`[sw] Purging old cache: ${key}`);
          await caches.delete(key);
        }
      }
      await self.clients.claim();
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Ignore cross-origin non-http(s) requests
  if (!url.protocol.startsWith('http')) return;

  // Never cache version check manifest or update API
  if (url.pathname.endsWith('/version.json') || url.searchParams.has('t')) {
    event.respondWith(
      fetch(req, { signal: AbortSignal.timeout(5000) }).catch(() => new Response(JSON.stringify({ ok: false, error: 'Offline' }), {
        headers: { 'Content-Type': 'application/json' }
      }))
    );
    return;
  }

  // Handle SPA Navigation requests
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          // Attempt network with a 2500ms timeout so slow mobile connections don't hang
          const netPromise = fetch(req);
          const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2500));
          const res = await Promise.race([netPromise, timeoutPromise]);
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, clone)).catch(() => {});
            return res;
          }
        } catch {}

        // Immediate cache fallback for offline / timeout
        const cached = await caches.match('./index.html', { ignoreSearch: true }) ||
                       await caches.match('./', { ignoreSearch: true }) ||
                       await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        return new Response('GazBoard is offline. Please open when connected or reload.', {
          headers: { 'Content-Type': 'text/plain' }
        });
      })()
    );
    return;
  }

  // Handle Static Assets: Cache First with Network Fallback & Runtime Caching
  event.respondWith(
    caches.match(req).then(async (cached) => {
      if (cached) {
        // Asynchronously update in background if online
        if (navigator.onLine && !url.pathname.includes('/vendor/cmaps/')) {
          fetch(req).then((fresh) => {
            if (fresh && fresh.status === 200) {
              caches.open(SHELL_CACHE).then((c) => c.put(req, fresh));
            }
          }).catch(() => {});
        }
        return cached;
      }

      // Not in cache, fetch from network and cache in runtime cache
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.status === 200) {
          const clone = fresh.clone();
          caches.open(RUNTIME_CACHE).then((c) => c.put(req, clone));
        }
        return fresh;
      } catch (e) {
        // If offline and request fails
        return new Response(null, { status: 404, statusText: 'Offline - Asset Not Cached' });
      }
    })
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (event.data?.type === 'GET_VERSION') {
    event.ports?.[0]?.postMessage({ version: VERSION });
  }
});
