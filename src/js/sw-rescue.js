// Bringing an old web copy onto the new version, with nobody pressing anything.
//
// The web app runs from the copy its service worker saved. A new version is
// fetched in the background and then waits until no tab is using the old one -
// which some browsers never allow: Firefox drops the waiting copy when it
// closes, fetches it again when GazBoard is next opened, and parks it again.
// An old copy (6.3.0 and before) has no working "Update now" either, so it
// could stay on an old version for good.
//
// This page itself is always fetched fresh from the site, even by an old copy,
// so this small script reaches every copy, old ones included. Just after
// GazBoard opens, if a new version is waiting (or arrives in the next minute),
// it is told to take over and the page reloads into it: once per tab, never
// while a pen or finger is on the board, and with the board saved first.
// Everywhere else (the desktop and Android apps, a first visit, offline) it
// does nothing.
(function () {
  'use strict';
  var sw = navigator.serviceWorker;
  if (!sw || !sw.controller) return;               // no saved copy in charge: nothing to bring up to date
  var KEY = 'gazboard-sw-rescue';
  try { if (sessionStorage.getItem(KEY)) return; } catch (e) { return; }
  var opened = Date.now();
  var WINDOW = 60000;                                // only just after GazBoard opens
  var down = 0, chosen = null, moving = false;

  window.addEventListener('pointerdown', function () { down++; }, true);
  var up = function () { down = Math.max(0, down - 1); if (!down && chosen) go(chosen); };
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', up, true);

  function go(worker) {
    if (moving || !worker || worker.state === 'redundant') return;
    if (Date.now() - opened > WINDOW) return;        // later than that, "Update now" asks first
    chosen = worker;
    if (down) return;                                // the pen first; picked up when it lifts
    moving = true;
    try { sessionStorage.setItem(KEY, '1'); } catch (e) { /* the window above still stops a loop */ }
    var reloaded = false;
    var reload = function () { if (!reloaded) { reloaded = true; location.reload(); } };
    sw.addEventListener('controllerchange', function () {
      // whatever is on the board goes to storage before the page is replaced
      var app = window.app;
      var saving = null;
      try { saving = app && typeof app.persist === 'function' ? app.persist() : null; } catch (e) { saving = null; }
      Promise.resolve(saving).catch(function () {}).then(reload);
      setTimeout(reload, 3000);
    });
    try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch (e) { moving = false; }
  }

  function watch(worker) {
    if (!worker) return;
    if (worker.state === 'installed') { go(worker); return; }
    worker.addEventListener('statechange', function () { if (worker.state === 'installed') go(worker); });
  }

  sw.getRegistration().then(function (reg) {
    if (!reg) return;
    if (reg.waiting) { go(reg.waiting); return; }
    watch(reg.installing);
    reg.addEventListener('updatefound', function () { watch(reg.installing); });
  }).catch(function () { /* the old copy carries on; Update now is there */ });
})();
