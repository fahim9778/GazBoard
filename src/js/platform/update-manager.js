// Background update manager for the Web/PWA runtime.
// Automatically and safely discovers new deployments and coordinates atomic updates.

import { isNewer } from '../core/version.js';
import { t } from '../i18n.js';

let _currentVersion = null;
let _updateAvailable = false;
let _waitingWorker = null;
let _updateListeners = new Set();
let _broadcast = null;

if (typeof BroadcastChannel !== 'undefined') {
  try {
    _broadcast = new BroadcastChannel('gazboard-updates');
    _broadcast.onmessage = (e) => {
      if (e.data?.type === 'UPDATE_AVAILABLE') {
        notifyUpdate(e.data.version);
      }
    };
  } catch {}
}

export function setAppVersion(v) {
  _currentVersion = v;
}

export function onUpdateAvailable(cb) {
  _updateListeners.add(cb);
  if (_updateAvailable) cb({ version: _updateAvailable, waiting: !!_waitingWorker });
  return () => _updateListeners.delete(cb);
}

function notifyUpdate(version) {
  _updateAvailable = version;
  for (const cb of _updateListeners) {
    try { cb({ version, waiting: !!_waitingWorker }); } catch {}
  }
}

/** Check whether a newer version has been deployed. */
export async function checkForUpdate(opts = {}) {
  if (!navigator.onLine) {
    return { ok: false, error: t('No connection') };
  }

  // 1. Trigger Service Worker update check
  if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        await reg.update();
        if (reg.waiting) {
          _waitingWorker = reg.waiting;
          notifyUpdate('latest');
        }
      }
    } catch (e) {
      console.warn('[update] SW update check failed:', e.message);
    }
  }

  // 2. Fetch version.json from origin (never cached)
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch('./version.json?t=' + Date.now(), {
      signal: ctl.signal,
      cache: 'no-store',
      headers: { 'Accept': 'application/json' }
    });
    clearTimeout(timer);

    if (!res.ok) return { ok: false, error: t('Server replied {status}', { status: res.status }) };
    const meta = await res.json();
    if (!meta || !meta.version) return { ok: false, error: t('Invalid version manifest') };

    const remoteVer = meta.version;
    const currentVer = _currentVersion || '0.0.0';
    const newer = isNewer(remoteVer, currentVer);

    if (newer) {
      _updateAvailable = remoteVer;
      notifyUpdate(remoteVer);
      if (_broadcast) {
        _broadcast.postMessage({ type: 'UPDATE_AVAILABLE', version: remoteVer });
      }
      return {
        ok: true,
        version: remoteVer,
        name: `GazBoard ${remoteVer}`,
        url: window.location.href,
        prerelease: false
      };
    }

    return {
      ok: true,
      version: _currentVersion,
      name: _currentVersion ? `GazBoard ${_currentVersion}` : 'GazBoard',
      url: window.location.href,
      prerelease: false
    };
  } catch (e) {
    return {
      ok: false,
      error: e.name === 'AbortError' ? t('The check timed out') : t('No connection')
    };
  }
}

/**
 * Switch this tab to the newest version, and say whether that worked.
 *
 * A web app that works offline runs from the copy its service worker saved.
 * A newer version is fetched in the background and then WAITS: it only takes
 * over once every tab using the old one is closed, or when it is told to. So
 * reloading alone, or opening the site in another tab, shows the old version
 * again - which is how a browser could sit on 6.2.0 for days after 6.3.0 went
 * out. This tells the new copy to take over now and reloads once it has.
 *
 * @returns {Promise<{ok:boolean, reason?:string}>} ok:false means the new
 *   copy could not be readied here (offline, or the browser refused); the page
 *   is left as it is and the caller says what to do instead.
 */
export async function applyUpdate({ wait = 30000 } = {}) {
  if (!('serviceWorker' in navigator)) { window.location.reload(); return { ok: true }; }
  let reg = null;
  try { reg = await navigator.serviceWorker.getRegistration(); } catch { reg = null; }
  if (!reg) { window.location.reload(); return { ok: true }; }

  // no new copy waiting yet: ask for it now, and give it time to arrive (it downloads every file)
  if (!reg.waiting) {
    try { await reg.update(); } catch { /* checked below */ }
    const worker = reg.installing || reg.waiting;
    if (worker && worker.state !== 'installed') {
      await new Promise((resolve) => {
        const done = () => { if (worker.state === 'installed' || worker.state === 'redundant' || worker.state === 'activated') resolve(); };
        worker.addEventListener('statechange', done);
        setTimeout(resolve, wait);
        done();
      });
    }
  }
  const ready = reg.waiting || _waitingWorker;
  if (!ready || ready.state === 'redundant') return { ok: false, reason: 'not-ready' };

  await new Promise((resolve) => {
    let moved = false;
    const go = () => { if (moved) return; moved = true; resolve(); };
    navigator.serviceWorker.addEventListener('controllerchange', go, { once: true });
    // the switch normally takes a moment; never leave the person waiting on it
    setTimeout(go, 8000);
    ready.postMessage({ type: 'SKIP_WAITING' });
  });
  window.location.reload();
  return { ok: true };
}

/** Initialize background update monitoring. */
export function initUpdateWatcher() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'UPDATE_READY') {
        notifyUpdate(event.data.version || 'latest');
      }
    });

    navigator.serviceWorker.ready.then((reg) => {
      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            _waitingWorker = newWorker;
            notifyUpdate('latest');
          }
        });
      });
    });
  }

  // Check periodically when online
  window.addEventListener('online', () => {
    setTimeout(() => checkForUpdate().catch(() => {}), 3000);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine) {
      checkForUpdate().catch(() => {});
    }
  });
}
