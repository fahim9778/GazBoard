(function () {
  'use strict';
  var REPO = 'fahim9778/GazBoard';
  var RELEASES = 'https://github.com/' + REPO + '/releases/latest';
  var ANDROID_RELEASES = 'https://github.com/' + REPO + '/releases?q=android';
  var LINK = {
    web: 'https://gazboard.fahim9778.workers.dev/',
    play: 'https://play.google.com/store/apps/details?id=com.gazboard.app',
    store: 'https://apps.microsoft.com/detail/9NXDZL9B284W'
  };

  // Which release file is which. Matched by name so new version numbers just work.
  var ASSET = {
    'win': function (n) { return /^GazBoard-Setup-.*\.exe$/i.test(n); },
    'portable': function (n) { return /portable.*\.exe$/i.test(n); },
    'mac-arm': function (n) { return /arm64.*\.dmg$/i.test(n); },
    'mac-intel': function (n) { return /\.dmg$/i.test(n) && !/arm64/i.test(n); },
    'deb': function (n) { return /\.deb$/i.test(n); },
    'appimage': function (n) { return /\.AppImage$/i.test(n); },
    'apk': function (n) { return /\.apk$/i.test(n); }
  };

  var NAME = { win: 'Windows', mac: 'Mac', linux: 'Linux', android: 'Android', ios: 'iPhone and iPad', web: 'your browser' };
  var WELCOME = {
    win: 'Good news: GazBoard fits your Windows PC.',
    mac: 'Welcome, Mac friend! GazBoard runs on your Mac.',
    linux: 'Hello, Linux! GazBoard runs on your desktop.',
    android: 'Lovely: GazBoard is ready for your Android.',
    ios: 'GazBoard works on iPhone and iPad, right in your browser.',
    web: 'GazBoard works right in your browser.'
  };

  var release = null;          // {tag, date, url, assets: [{name, url, size}]}
  var detected = detect();
  var selected = detected;
  var macArch = null;          // 'arm' | 'intel' | null (unknown)
  var linuxDeb = /Ubuntu|Debian|Mint|Pop!_OS/i.test(navigator.userAgent || '');

  function detect() {
    var q = /[?&]os=(win|mac|linux|android|ios|web)\b/.exec(location.search);
    if (q) return q[1];
    var ua = navigator.userAgent || '', p = navigator.platform || '', touch = navigator.maxTouchPoints || 0;
    if (/android/i.test(ua)) return 'android';
    if (/iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(p) && touch > 1)) return 'ios';
    if (/CrOS/i.test(ua)) return 'web';
    if (/Windows/i.test(ua)) return 'win';
    if (/Mac/i.test(p) || /Mac OS X/i.test(ua)) return 'mac';
    if (/Linux|X11/i.test(ua)) return 'linux';
    return 'web';
  }

  // ----- release data -----
  function findAsset(kind) {
    if (!release) return null;
    var f = ASSET[kind];
    if (kind === 'apk') return release.apk || null;
    for (var i = 0; i < release.assets.length; i++) if (f(release.assets[i].name)) return release.assets[i];
    return null;
  }
  function assetHref(kind) { var a = findAsset(kind); return a ? a.url : (kind === 'apk' ? ANDROID_RELEASES : RELEASES); }
  function size(a) { return a && a.size ? Math.round(a.size / 1048576) + ' MB' : ''; }

  // Desktop files and the Android APK live in different releases (android-x.y.z-vN), so read the list.
  function loadRelease() {
    var KEY = 'gazboard-release-v2', now = Date.now();
    try {
      var c = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (c && now - c.t < 30 * 60 * 1000) { release = c.d; return Promise.resolve(); }
    } catch (e) {}
    return fetch('https://api.github.com/repos/' + REPO + '/releases?per_page=30', { headers: { 'Accept': 'application/vnd.github+json' } })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (list) {
        var live = list.filter(function (x) { return !x.draft && !x.prerelease; });
        var desk = live.filter(function (x) { return !/^android-/i.test(x.tag_name || ''); })[0];
        var andr = live.filter(function (x) {
          return /^android-/i.test(x.tag_name || '') && (x.assets || []).some(function (a) { return ASSET.apk(a.name); });
        })[0];
        if (!desk && !andr) throw new Error('no releases');
        var pick = function (a) { return { name: a.name, url: a.browser_download_url, size: a.size }; };
        release = {
          tag: desk ? String(desk.tag_name || '').replace(/^v/i, '') : '',
          date: desk ? desk.published_at || '' : '',
          url: desk ? desk.html_url || RELEASES : RELEASES,
          assets: desk ? (desk.assets || []).map(pick) : [],
          apk: andr ? pick(andr.assets.filter(function (a) { return ASSET.apk(a.name); })[0]) : null
        };
        try { localStorage.setItem(KEY, JSON.stringify({ t: now, d: release })); } catch (e) {}
      });
  }

  // Brand marks from Simple Icons (CC0). Microsoft Store and the globe are drawn here.
  var ICON = {
    win: "<path d=\"M0,0H11.377V11.372H0ZM12.623,0H24V11.372H12.623ZM0,12.623H11.377V24H0Zm12.623,0H24V24H12.623\" fill=\"currentColor\"/>",
    store: "<path d=\"M5.4 8.6h13.2l.9 11.4H4.5z\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\" stroke-linejoin=\"round\"/><path d=\"M9 8.6V7.2a3 3 0 016 0v1.4\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\" stroke-linecap=\"round\"/><path d=\"M8.6 11.6h3.2v3.1H8.6zM12.2 11.6h3.2v3.1h-3.2zM8.6 15.1h3.2v3.1H8.6zM12.2 15.1h3.2v3.1h-3.2z\" fill=\"currentColor\"/>",
    mac: "<path d=\"M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701\" fill=\"currentColor\"/>",
    linux: "<path d=\"M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z\" fill=\"currentColor\"/>",
    play: "<path d=\"M22.018 13.298l-3.919 2.218-3.515-3.493 3.543-3.521 3.891 2.202a1.49 1.49 0 0 1 0 2.594zM1.337.924a1.486 1.486 0 0 0-.112.568v21.017c0 .217.045.419.124.6l11.155-11.087L1.337.924zm12.207 10.065l3.258-3.238L3.45.195a1.466 1.466 0 0 0-.946-.179l11.04 10.973zm0 2.067l-11 10.933c.298.036.612-.016.906-.183l13.324-7.54-3.23-3.21z\" fill=\"currentColor\"/>",
    android: "<path d=\"M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z\" fill=\"currentColor\"/>",
    github: "<path d=\"M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12\" fill=\"currentColor\"/>",
    web: "<circle cx=\"12\" cy=\"12\" r=\"9\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\"/><path d=\"M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.2\"/>"
  };
  function icon(name) {
    var s = document.createElement('span');
    s.className = 'ico'; s.setAttribute('aria-hidden', 'true');
    s.innerHTML = '<svg viewBox="0 0 24 24" focusable="false">' + ICON[name] + '</svg>';
    return s;
  }

  // ----- device card -----
  function plan(os) {
    var p = { primary: null, secondary: [], hint: '' };
    if (os === 'win') {
      p.primary = { label: 'Download for Windows', kind: 'win', icon: 'win' };
      p.secondary = [{ label: 'Portable, no install', kind: 'portable', icon: 'win' }, { label: 'Microsoft Store', href: LINK.store, icon: 'store' }];
      p.hint = '**Quick tip:** the first time you open it, Windows may show a blue box saying “Windows protected your PC”. That is normal for a new app. Click *More info*, then *Run anyway*.';
    } else if (os === 'mac') {
      var armFirst = macArch !== 'intel';
      var arm = { label: macArch === 'arm' ? 'Download for your Mac' : 'Download for Mac (Apple chip)', kind: 'mac-arm', icon: 'mac' };
      var intel = { label: macArch === 'intel' ? 'Download for your Mac' : 'Intel Mac? Get this one', kind: 'mac-intel', icon: 'mac' };
      p.primary = armFirst ? arm : intel;
      p.secondary = [armFirst ? intel : arm];
      p.hint = '**Quick tip:** if your Mac says GazBoard can’t be opened, that is normal for a new app. Open *System Settings*, then *Privacy & Security*, and click *Open Anyway*. Not sure which Mac you have? Click the Apple menu, then *About This Mac*. M1 to M4 means Apple chip.';
    } else if (os === 'linux') {
      var app = { label: 'Download for Linux', kind: 'appimage', icon: 'linux' };
      var deb = { label: 'Ubuntu or Debian (.deb)', kind: 'deb', icon: 'linux' };
      p.primary = linuxDeb ? { label: 'Download for Ubuntu or Debian', kind: 'deb', icon: 'linux' } : app;
      p.secondary = [linuxDeb ? { label: 'AppImage for other Linux', kind: 'appimage', icon: 'linux' } : deb];
      p.hint = '**Quick tip:** the .deb is easiest on Ubuntu and Debian: open a terminal in your Downloads folder and run sudo apt install ./gazboard_*.deb. The AppImage works almost anywhere: tick *Allow executing* in its Properties, then open it.';
    } else if (os === 'android') {
      p.primary = { label: 'Get it on Google Play', href: LINK.play, icon: 'play' };
      p.secondary = [{ label: 'Download the APK', kind: 'apk', icon: 'android' }];
      p.hint = '**Quick tip:** for the APK file, Android may ask you to allow installs from your browser, and Play Protect may ask you to confirm. That is normal. Google Play skips both.';
    } else if (os === 'ios') {
      p.primary = { label: 'Open GazBoard', href: LINK.web, icon: 'web' };
      p.hint = 'There is no iPhone app, but the web version works well. In Safari, tap Share, then Add to Home Screen, to keep it one tap away. Your boards stay on that device.';
    } else {
      p.primary = { label: 'Open GazBoard', href: LINK.web, icon: 'web' };
      p.hint = 'Nothing to install. Your boards stay in this browser, so export anything you want to keep.';
    }
    return p;
  }

  function setLink(el, spec) {
    el.href = spec.href || assetHref(spec.kind);
    if (spec.kind || spec.icon === 'web') el.dataset.tip = '1'; else delete el.dataset.tip;
    // stores, the web app and other outside pages open in a new tab; file downloads stay put
    if (!spec.kind && el.origin !== location.origin) { el.target = '_blank'; el.rel = 'noopener noreferrer'; }
    else { el.removeAttribute('target'); el.removeAttribute('rel'); }
    el.textContent = '';
    if (spec.icon) el.appendChild(icon(spec.icon));
    el.appendChild(document.createTextNode(spec.label));
    if (spec.kind) {
      var s = size(findAsset(spec.kind));
      if (s) { var sm = document.createElement('small'); sm.textContent = s; el.appendChild(sm); }
    }
  }

  // **bold** and *button names* (bold italic) without using innerHTML
  function setRich(el, text) {
    el.textContent = '';
    text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/).forEach(function (part) {
      if (!part) return;
      var n;
      if (part.slice(0, 2) === '**') { n = document.createElement('b'); n.textContent = part.slice(2, -2); }
      else if (part[0] === '*') { n = document.createElement('b'); n.className = 'ui'; n.textContent = part.slice(1, -1); }
      else n = document.createTextNode(part);
      el.appendChild(n);
    });
  }

  function render() {
    var p = plan(selected);
    var title = document.getElementById('device-title');
    title.textContent = selected === detected ? WELCOME[selected] : 'Here’s GazBoard for ' + NAME[selected] + '.';
    setLink(document.getElementById('primary'), p.primary);
    var sec = document.getElementById('secondary');
    sec.textContent = '';
    p.secondary.forEach(function (s) {
      var a = document.createElement('a');
      a.className = 'press press--paper';
      setLink(a, s);
      sec.appendChild(a);
    });
    setRich(document.getElementById('hint'), p.hint);
  }

  function renderRelease() {
    var meta = document.getElementById('meta');
    var note = document.getElementById('all-note');
    if (release && release.tag) {
      var when = '';
      try { when = new Date(release.date).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); } catch (e) {}
      meta.textContent = '';
      var v = document.createElement('span'); v.className = 'ver'; v.textContent = 'Version ' + release.tag; meta.appendChild(v);
      if (when) { var d = document.createElement('span'); d.textContent = when; meta.appendChild(d); }
      var a = document.createElement('a'); a.href = release.url; a.textContent = 'What’s new'; meta.appendChild(a);
      note.textContent = 'You’re looking at version ' + release.tag + '.';
      if (note.parentNode) note.parentNode.hidden = false;
    } else {
      note.textContent = '';   // stay quiet: the buttons simply open the release page, where every file is listed
      if (note.parentNode) note.parentNode.hidden = true;
    }
    Array.prototype.forEach.call(document.querySelectorAll('[data-asset]'), function (el) {
      var kind = el.dataset.asset, a = findAsset(kind);
      el.href = a ? a.url : RELEASES;
      var sm = el.querySelector('small');
      if (sm) sm.textContent = a ? size(a) : '';
    });
    render();
  }

  // ----- GitHub numbers (shown only when GitHub answers) -----
  // Same source the GitHub README badges use (Shields.io reads GitHub for us).
  function loadStats() {
    var KEY = 'gazboard-stats-v2', now = Date.now();
    try {
      var c = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (c && now - c.t < 30 * 60 * 1000) return Promise.resolve(c.d);
    } catch (e) {}
    function get(path) {
      return fetch('https://img.shields.io/github/' + path + '.json')
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (j) { return String(j.message || j.value || ''); });
    }
    return Promise.all([get('stars/' + REPO), get('downloads/' + REPO + '/total')]).then(function (v) {
      var d = { stars: v[0], downloads: v[1] };
      try { localStorage.setItem(KEY, JSON.stringify({ t: now, d: d })); } catch (e) {}
      return d;
    });
  }
  function usable(v) { return /^\d[\d.,]*[kKmM]?$/.test(v) && !/^0+$/.test(v); }
  loadStats().then(function (d) {
    var box = document.getElementById('stats'), any = false;
    [['stat-stars', d.stars], ['stat-dl', d.downloads]].forEach(function (p) {
      var el = document.getElementById(p[0]);
      if (usable(p[1])) { el.querySelector('b').textContent = p[1]; el.hidden = false; any = true; }
    });
    if (any) box.classList.remove('is-wait');
  }, function () { /* GitHub did not answer: the row stays empty and keeps its place, so nothing moves */ });

  // The quick tip stays tucked away until someone presses a download button in the card.
  document.getElementById('device-card').addEventListener('click', function (e) {
    var a = e.target.closest('a[data-tip]');
    if (a) document.getElementById('tip-wrap').classList.add('open');
  });

  // ----- wiring -----
  Array.prototype.forEach.call(document.querySelectorAll('[data-icon]'), function (el) { el.insertBefore(icon(el.dataset.icon), el.firstChild); });
  render();
  // every other outside link on the page (web app, Microsoft Store, Google Play, GitHub) opens in a new tab too
  Array.prototype.forEach.call(document.querySelectorAll('a[href^="http"]'), function (l) {
    if (l.hasAttribute('data-asset') || l.id === 'primary' || l.closest('.more') || l.origin === location.origin) return;
    l.target = '_blank'; l.rel = 'noopener noreferrer';
  });
  function lastGoodRelease() {
    try { var c = JSON.parse(localStorage.getItem('gazboard-release-v2') || 'null'); return c && c.d ? c.d : null; } catch (e) { return null; }
  }
  loadRelease().then(renderRelease, function () {
    // One more try shortly after; if GitHub still will not answer, use the last copy this browser saw.
    setTimeout(function () {
      loadRelease().then(renderRelease, function () { release = lastGoodRelease(); renderRelease(); });
    }, 2000);
  });

  if (detected === 'mac' && navigator.userAgentData && navigator.userAgentData.platform === 'macOS' && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(['architecture']).then(function (v) {
      macArch = v.architecture === 'arm' ? 'arm' : (v.architecture ? 'intel' : null);
      render();
    }, function () {});
  }

  // touch and mouse presses sink the button the instant the finger lands, and stay down long enough to be seen
  (function () {
    var sel = '.press, .toggle-group button, a.stat', held = null;
    function target(e) { return e.target && e.target.closest ? e.target.closest(sel) : null; }
    document.addEventListener('pointerdown', function (e) {
      var t = target(e); if (!t || (e.button && e.button !== 0)) return;
      t.classList.add('is-down'); t._down = Date.now(); held = t;
      if (e.pointerType === 'touch' && navigator.vibrate) { try { navigator.vibrate(6); } catch (x) {} }
    }, { passive: true });
    function up() {
      var t = held; held = null; if (!t) return;
      setTimeout(function () { t.classList.remove('is-down'); }, Math.max(0, 100 - (Date.now() - t._down)));
    }
    document.addEventListener('pointerup', up, { passive: true });
    document.addEventListener('pointercancel', up, { passive: true });
  })();

  // "Get the app" in the top bar: bring the download card to the middle of the screen, keep it there
  // while the page settles (images and stats can still shift things), and blink it once
  (function () {
    var go = document.getElementById('nav-dl'), card = document.getElementById('device-card');
    if (!go || !card) return;
    var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function off() { var r = card.getBoundingClientRect(); return (r.top + r.height / 2) - window.innerHeight / 2; }
    function recentre() { var d = off(); if (Math.abs(d) > 24) window.scrollBy({ top: d, behavior: 'auto' }); }
    go.addEventListener('click', function (e) {
      e.preventDefault();
      card.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
      card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
      setTimeout(function () { card.classList.remove('flash'); }, 1500);
      setTimeout(recentre, 700); setTimeout(recentre, 1400);
    });
  })();

  // In-page links (See it, Looking for another device, the logo) scroll smoothly but leave no #hash behind,
  // so reloading the page starts at the top instead of jumping back to that section
  (function () {
    var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function clean() { if (location.hash && history.replaceState) history.replaceState(null, '', location.pathname + location.search); }
    document.addEventListener('click', function (e) {
      if (e.defaultPrevented) return;
      var a = e.target.closest && e.target.closest('a[href^="#"]');
      if (!a || a.getAttribute('href').length < 2) return;
      var t = document.getElementById(a.getAttribute('href').slice(1));
      if (!t) return;
      e.preventDefault();
      (t.id === 'top' ? document.documentElement : t).scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
      clean();
    });
    // a link that was shared or bookmarked with a #hash lands there once, then forgets it
    if (location.hash) setTimeout(clean, 300);
    // reloading starts at the top (going back from another page still returns you to your place)
    try {
      var nav = performance.getEntriesByType('navigation')[0];
      if (nav && nav.type === 'reload' && !location.hash) { history.scrollRestoration = 'manual'; var top0 = function () { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); }; top0(); window.addEventListener('load', function () { top0(); setTimeout(top0, 120); }); }
    } catch (e) {}
  })();

  // Top bar: tucked away until the mouse moves. It stays while the pointer is on it or a key is focused in it,
  // and slides away again after a short pause. Without a mouse (phones, tablets) it comes back when you scroll up.
  (function () {
    var bar = document.querySelector('.masthead');
    if (!bar) return;
    var timer = null, lastX = -1, lastY = -1, hold = 0, lastScroll = window.pageYOffset;
    function show() { bar.classList.add('is-shown'); clearTimeout(timer); timer = setTimeout(maybeHide, 2400); }
    function hide() { bar.classList.remove('is-shown'); clearTimeout(timer); }
    function maybeHide() {
      if (bar.matches(':hover') || bar.contains(document.activeElement) && document.activeElement.matches(':focus-visible')) { timer = setTimeout(maybeHide, 1200); return; }
      hide();
    }
    document.addEventListener('pointermove', function (e) {
      if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
      if (Date.now() < hold) { lastX = e.clientX; lastY = e.clientY; return; }
      // scrolling can fire a pointermove with the pointer standing still: only real movement counts
      if (Math.abs(e.clientX - lastX) + Math.abs(e.clientY - lastY) < 3) return;
      lastX = e.clientX; lastY = e.clientY; show();
    }, { passive: true });
    // choosing a link in the bar sends the bar away, so it does not sit on top of where you land
    bar.addEventListener('click', function (e) {
      if (e.target.closest('a[href^="#"]')) { hold = Date.now() + 1500; hide(); }
    });
    // no mouse: scroll up to bring it back, scroll down to put it away
    window.addEventListener('scroll', function () {
      var y = window.pageYOffset, d = y - lastScroll; lastScroll = y;
      if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
      if (d < -14 && y > 120) show(); else if (d > 10) hide();
    }, { passive: true });
  })();

  // keyboard presses sink the button too
  document.addEventListener('keydown', function (e) {
    if ((e.key === ' ' || e.key === 'Enter') && e.target.classList && e.target.classList.contains('press')) e.target.classList.add('is-down');
  });
  document.addEventListener('keyup', function (e) { if (e.target.classList) e.target.classList.remove('is-down'); });
  document.addEventListener('focusout', function (e) { if (e.target.classList) e.target.classList.remove('is-down'); });

  // theme toggle
  var root = document.documentElement, btn = document.getElementById('theme');
  var moon = btn.querySelector('.icon-moon'), sun = btn.querySelector('.icon-sun');
  function isDark() { return root.dataset.theme === 'dark'; }
  function paint() {
    var dark = isDark();
    moon.hidden = dark; sun.hidden = !dark;
    btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    var m = document.querySelector('meta[name="theme-color"]'); if (m) m.setAttribute('content', dark ? '#151109' : '#fff4de');
  }
  btn.addEventListener('click', function () {
    var next = isDark() ? 'light' : 'dark';
    root.dataset.theme = next;
    try { localStorage.setItem('gazboard-theme', next); localStorage.setItem('gazboard-theme-at', String(Date.now())); } catch (e) {}
    paint();
  });
  // follow the device setting and the clock while the page is open (a button choice wins for 12 hours)
  function follow() {
    var t = window.gazPickTheme ? window.gazPickTheme() : root.dataset.theme;
    if (t !== root.dataset.theme) { root.dataset.theme = t; paint(); }
  }
  setInterval(follow, 300000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) follow(); });
  try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', follow); } catch (e) {}
  paint();

  // Rotating words: the headline verb, and the kinds of files you can drop in.
  function rotate(id, ms, fitWidth, offset) {
    var box = document.getElementById(id);
    if (!box) return;
    var words = box.children, i = 0;
    // With reduced motion the words still change, but by a gentle fade and a little slower.
    var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function fit() { if (fitWidth) box.style.width = words[i].getBoundingClientRect().width + 'px'; }
    fit();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    window.addEventListener('resize', fit);
    function step() {
      if (document.hidden) return;
      var cur = words[i];
      i = (i + 1) % words.length;
      cur.className = 'is-off';
      words[i].className = 'is-on';
      fit();
      setTimeout(function () { cur.className = ''; }, ms > 2000 ? 1300 : 420);
    }
    var every = calm ? ms * 1.6 : ms;
    setTimeout(function () { setInterval(step, every); }, (offset || 0) * (calm ? 1.6 : 1));
  }
  // both lines turn at the same pace; the second starts half a beat later so they do not flip together
  rotate('roll', 3200, false, 0);
  rotate('roll2', 3200, true, 1600);

  function initTabs(groupId, panelPrefix, startName) {
    var group = document.getElementById(groupId);
    if (!group) return;
    var btns = Array.prototype.slice.call(group.querySelectorAll('[role=tab]'));
    function show(name, focus) {
      btns.forEach(function (b) {
        var on = b.dataset.tab === name;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
        document.getElementById(panelPrefix + b.dataset.tab).hidden = !on;
        if (on && focus) b.focus();
      });
    }
    group.addEventListener('click', function (e) {
      var b = e.target.closest('[role=tab]'); if (b) show(b.dataset.tab);
    });
    group.addEventListener('keydown', function (e) {
      var i = btns.indexOf(document.activeElement);
      if (i < 0) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); show(btns[(i + 1) % btns.length].dataset.tab, true); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); show(btns[(i + btns.length - 1) % btns.length].dataset.tab, true); }
    });
    show(startName);
  }
  initTabs('look-tabs', 'panel-', detected === 'android' || detected === 'ios' ? 'phone' : 'desktop');
  initTabs('dev-tabs', 'dpanel-', { win: 'win', mac: 'mac', linux: 'linux', android: 'android' }[detected] || 'web');
})();
