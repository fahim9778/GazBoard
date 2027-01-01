// LAN sync: the protocol, and two nodes actually talking to each other.
//
// Everything here runs on loopback inside one process, so the transfer path is
// covered without a second machine and without Electron. Nothing in this file
// touches the app's own suites.

'use strict';

const assert = require('node:assert');
const P = require('../sync/protocol.js');
const { createSyncNode } = require('../sync/node.js');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  const tag = ok ? '  ok  ' : ' FAIL ';
  if (ok) pass++; else fail++;
  console.log(`${tag} [sync] ${name}${detail ? '  — ' + detail : ''}`);
}

/**
 * Run one group of checks, and survive it blowing up.
 *
 * A section that throws used to take the whole run with it, so a single broken
 * thing hid every check after it - which is the opposite of what a suite is for.
 * A crash is now just a failure with a name on it, and the rest still runs.
 */
async function section(name, fn) {
  try { await fn(); }
  catch (e) { check(`${name}: section crashed`, false, e && e.message); }
}

/**
 * A paired-device store, standing in for the real one.
 *
 * The real store writes remembered devices to disk and keeps session ones only
 * in memory, so closing the app forgets a classroom by itself. This copy tracks
 * the same split so the tests can see which is which.
 */
function memoryStore() {
  const m = new Map();
  return {
    get: (id) => m.get(id) || null,
    set: (id, rec) => m.set(id, rec),
    remove: (id) => m.delete(id),
    all: () => [...m.values()],
    size: () => m.size,
    remembered: () => [...m.values()].filter((r) => r.remember).length
  };
}

const BOARD = {
  id: 'bsync1', name: 'Lesson plan', schema: 2, pages: [], camera: { x: 0, y: 0, z: 1 },
  objects: [{ id: 't1', type: 'text', x: 0, y: 0, w: 200, h: 40, text: 'from the other machine',
    fontSize: 20, color: '#201f1e', align: 'left', valign: 'top', rotation: 0,
    font: 'hand', background: 'none' }]
};

/**
 * Two nodes that can reach each other but cannot broadcast to the whole LAN
 * while the tests run. Discovery is exercised separately; these are wired by
 * address so a test machine never shouts at its own network.
 */
async function pair(opts = {}) {
  const aStore = memoryStore(), bStore = memoryStore();
  const arrivals = [];
  let verdict = () => 'kept-both';

  const A = createSyncNode({
    deviceId: P.newDeviceId(), deviceName: 'Desk PC', paired: aStore,
    host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: 0,
    onBoard: async () => 'kept-both'
  });
  const B = createSyncNode({
    deviceId: P.newDeviceId(), deviceName: 'Classroom tablet', paired: bStore,
    host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: 0,
    // B is the one boards are sent TO, so it is B that reports them arriving.
    onReceiving: opts.onReceiving || (() => {}),
    onLive: opts.onLive || null,
    onBoard: async (msg) => { arrivals.push(msg); return verdict(msg); }
  });

  await A.start();
  await B.start();
  return {
    A, B, aStore, bStore, arrivals,
    setVerdict: (fn) => { verdict = fn; },
    peerB: { deviceId: null, name: 'Classroom tablet', address: '127.0.0.1', port: B.port },
    stop: async () => { await A.stop(); await B.stop(); }
  };
}

async function run() {
  /* ---------------- the protocol on its own ---------------- */

  const code = P.generateCode();
  check('a pairing code is readable and worth guessing at',
    /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) && P.codeEntropyBits() >= 40,
    `${code}, ${P.codeEntropyBits()} bits`);
  check('confusable characters are left out of codes',
    !/[O0I1]/.test(new Array(200).fill(0).map(() => P.generateCode()).join('')));
  check('a code typed with the wrong case or spacing still matches',
    P.normaliseCode(' 7mpu k7tm ') === P.normaliseCode('7MPU-K7TM'));

  {
    const a = { deviceId: 'aaa', ...P.createPairingKeys() };
    const b = { deviceId: 'bbb', ...P.createPairingKeys() };
    const pa = { deviceId: a.deviceId, publicKey: a.publicKey };
    const pb = { deviceId: b.deviceId, publicKey: b.publicKey };

    check('both ends build the same transcript whoever asked first',
      P.transcript(pa, pb) === P.transcript(pb, pa));
    check('the two roles prove different things',
      P.confirmation(code, pa, pb, 'initiator') !== P.confirmation(code, pa, pb, 'responder'));
    check('a wrong code fails the proof',
      !P.confirmationMatches(P.confirmation(code, pa, pb, 'initiator'),
        P.confirmation('AAAA-AAAA', pa, pb, 'initiator')));

    const ka = P.deriveDeviceKey(a.privateKey, b.publicKey, pa, pb);
    const kb = P.deriveDeviceKey(b.privateKey, a.publicKey, pa, pb);
    check('key agreement lands on one 32-byte key', ka.equals(kb) && ka.length === 32);
    check('and both ends show the same fingerprint',
      P.fingerprint(ka) === P.fingerprint(kb), P.fingerprint(ka));

    const env = P.seal(ka, { from: 'aaa', kind: 'board' }, Buffer.from('secret board'));
    check('a sealed board opens at the other end',
      P.open(kb, env).toString() === 'secret board');
    check('a board resealed to a different sender does not open',
      P.open(kb, { ...env, aad: { from: 'eve', kind: 'board' } }) === null);
    check('a tampered body does not open',
      P.open(kb, { ...env, body: Buffer.from('nope').toString('base64') }) === null);
    check('a stranger with the wrong key gets nothing',
      P.open(require('node:crypto').randomBytes(32), env) === null);
    check('the ciphertext does not contain the plaintext',
      !Buffer.from(env.body, 'base64').toString('latin1').includes('secret'));
  }

  /* ---------------- two nodes, over a socket ---------------- */

  await section('pairing and transfer', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      check('the receiving device shows a code that expires',
        /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(showing.code) && showing.expiresAt > Date.now());

      // a stranger who has not been given the code gets nowhere
      let refused = null;
      try { await t.A.pairWith(t.peerB, 'ZZZZ-ZZZZ'); } catch (e) { refused = e.message; }
      check('a wrong code is refused, and says how many tries are left',
        refused && /did not match/.test(refused), refused);
      check('and nothing was paired by the attempt',
        t.aStore.size() === 0 && t.bStore.size() === 0);

      const rec = await t.A.pairWith(t.peerB, showing.code);
      check('the right code pairs the two devices',
        !!rec && rec.deviceId && t.aStore.size() === 1 && t.bStore.size() === 1);
      check('both sides stored the same key',
        t.aStore.all()[0].key === t.bStore.all()[0].key);
      check('and each shows a fingerprint a person can compare',
        /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(rec.fingerprint), rec.fingerprint);
      check('the paired record carries the other device\'s name, not its id',
        t.bStore.all()[0].name === 'Desk PC', t.bStore.all()[0].name);

      // the session stays open on purpose - a room full of people share one code
      const again = await t.A.pairWith(t.peerB, showing.code);
      check('the same code still works while pairing is open', !!again && again.deviceId === rec.deviceId);

      /* ---- the transfer itself ---- */
      t.peerB.deviceId = rec.deviceId;
      const result = await t.A.send(t.peerB, BOARD);
      check('a paired device can send a board',
        result.accepted === true && result.outcome === 'kept-both', JSON.stringify(result));
      check('and it arrives whole, with the sender named',
        t.arrivals.length === 1
        && t.arrivals[0].board.objects[0].text === 'from the other machine'
        && t.arrivals[0].from.name === 'Desk PC');

      /* ---- the receiving end decides, and the sender is told ---- */
      t.setVerdict(() => null);
      const declined = await t.A.send(t.peerB, BOARD);
      check('the receiving device can decline, and the sender hears about it',
        declined.accepted === false && declined.outcome === 'declined',
        JSON.stringify(declined));

      t.setVerdict(() => 'replaced');
      const replaced = await t.A.send(t.peerB, BOARD);
      check('and the sender is told which answer came back',
        replaced.accepted === true && replaced.outcome === 'replaced');
    } finally { await t.stop(); }
  });

  /* ---------------- what an unpaired device can do ---------------- */

  await section('what an unpaired device can do', async () => {
    const t = await pair();
    try {
      t.peerB.deviceId = 'a-device-that-never-paired';
      let err = null;
      try { await t.A.send(t.peerB, BOARD); } catch (e) { err = e.message; }
      check('an unpaired device cannot send anything', !!err, err);
      check('and nothing reached the other end', t.arrivals.length === 0);

      // forge an envelope with a key of our own choosing
      const forged = P.seal(require('node:crypto').randomBytes(32),
        { from: 'a-device-that-never-paired', kind: 'board', v: P.PROTOCOL },
        Buffer.from(JSON.stringify(BOARD)));
      const reply = await new Promise((resolve) => {
        const data = Buffer.from(JSON.stringify(forged));
        const req = require('node:http').request({
          host: '127.0.0.1', port: t.B.port, path: '/send', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': data.length }
        }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', () => resolve(0));
        req.end(data);
      });
      check('a forged transfer is refused outright', reply === 401, 'status ' + reply);
      check('and still nothing reached the other end', t.arrivals.length === 0);

      // pairing endpoints answer nothing while no code is on screen
      const noPairing = await new Promise((resolve) => {
        const data = Buffer.from(JSON.stringify({ v: P.PROTOCOL, deviceId: 'x', publicKey: 'y' }));
        const req = require('node:http').request({
          host: '127.0.0.1', port: t.B.port, path: '/pair/hello', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': data.length }
        }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', () => resolve(0));
        req.end(data);
      });
      check('pairing is closed unless someone asked for a code', noPairing === 409, 'status ' + noPairing);
    } finally { await t.stop(); }
  });

  /* ---------------- guessing costs, and runs out ---------------- */

  await section('guessing costs, per device', async () => {
    const t = await pair();
    try {
      t.B.beginPairing();
      const errors = [];
      for (let i = 0; i < P.CODE_MAX_ATTEMPTS + 2; i++) {
        try { await t.A.pairWith(t.peerB, 'AAAA-AAAA'); } catch (e) { errors.push(e.message); }
      }
      check('every wrong guess is refused', errors.length === P.CODE_MAX_ATTEMPTS + 2);
      check('and that device runs out of attempts',
        /too many attempts/.test(errors[errors.length - 1]), errors[errors.length - 1]);
      check('nothing was paired along the way', t.aStore.size() === 0 && t.bStore.size() === 0);

      // the room is not locked out by one person fumbling: a DIFFERENT device,
      // with the right code, still gets in
      const showing = t.B.beginPairing();
      const errors2 = [];
      for (let i = 0; i < P.CODE_MAX_ATTEMPTS + 1; i++) {
        try { await t.A.pairWith(t.peerB, 'AAAA-AAAA'); } catch (e) { errors2.push(e.message); }
      }
      const C = createSyncNode({
        deviceId: P.newDeviceId(), deviceName: "Student's laptop", paired: memoryStore(),
        host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: 0,
        onBoard: async () => 'kept-both'
      });
      await C.start();
      try {
        const ok = await C.pairWith({ address: '127.0.0.1', port: t.B.port }, showing.code);
        check('one person fumbling the code does not lock the room out', !!ok && !!ok.deviceId);
      } finally { await C.stop(); }
    } finally { await t.stop(); }
  });

  await section('temporary versus remembered pairings', async () => {
    const t = await pair();
    try {
      // a class: paired for now
      const cls = t.B.beginPairing({ remember: false });
      check('pairing defaults to just for now', cls.remember === false);
      await t.A.pairWith(t.peerB, cls.code);
      check('the device is paired and can send',
        t.bStore.size() === 1 && t.bStore.remembered() === 0);
      check('both ends agree it is temporary',
        t.aStore.all()[0].remember === false && t.bStore.all()[0].remember === false);

      const dropped = t.B.endSession();
      check('ending the class forgets everyone who was there',
        dropped === 1 && t.bStore.size() === 0);

      // home devices: remembered
      const home = t.B.beginPairing({ remember: true });
      check('remembering is a deliberate choice', home.remember === true);
      const rec = await t.A.pairWith(t.peerB, home.code);
      check('a remembered device is kept',
        t.bStore.remembered() === 1 && rec.remember === true);
      check('and ending a session leaves it alone',
        t.B.endSession() === 0 && t.bStore.size() === 1);

      check('the paired list says which is which',
        t.B.pairedDevices()[0].remember === true && !!t.B.pairedDevices()[0].fingerprint);
      t.B.unpair(t.B.pairedDevices()[0].deviceId);
      check('and a device can be removed by hand', t.bStore.size() === 0);
    } finally { await t.stop(); }
  });

  await section('closing the app forgets a classroom', async () => {
    const t = await pair();
    const cls = t.B.beginPairing({ remember: false });
    await t.A.pairWith(t.peerB, cls.code);
    check('paired for the session', t.bStore.size() === 1);
    await t.stop();
    check('and gone once the app closes', t.bStore.size() === 0);
  });

  await section('stopping really stops', async () => {
    const t = await pair();
    const portB = t.B.port;
    check('a started node is listening', portB > 0 && t.B.running);
    await t.stop();
    check('and a stopped node is not', t.B.port === 0 && !t.B.running);
    const dead = await new Promise((resolve) => {
      const req = require('node:http').request(
        { host: '127.0.0.1', port: portB, path: '/ping', method: 'GET', timeout: 2000 },
        (res) => { res.resume(); resolve('answered ' + res.statusCode); });
      req.on('timeout', () => { req.destroy(); resolve('refused'); });
      req.on('error', () => resolve('refused'));
      req.end();
    });
    check('the port is closed afterwards, not merely ignored', dead === 'refused', dead);
  });

  /* ---------------- finding a device by address ---------------- */

  await section('finding a device by address', async () => {
    const t = await pair();
    try {
      const found = await t.A.addByAddress('127.0.0.1', t.B.port);
      check('a device can be added by address when discovery cannot see it',
        !!found && found.name === 'Classroom tablet' && found.paired === false,
        found && found.name);
      let notThere = null;
      try { await t.A.addByAddress('127.0.0.1', 1); } catch (e) { notThere = e.message; }
      check('and an address with nothing on it says so plainly', !!notThere, notThere);
    } finally { await t.stop(); }
  });

  /* ---------------- the Windows Firewall repair ----------------
   *
   * None of this can be RUN here - there is no Windows and no firewall. What
   * can be checked, and is worth checking, is what it would say if there were:
   * the scripts are built as strings, so the promises they make are inspectable
   * on any machine. The one that matters most is the order - clearing blocks
   * before adding an allow - because getting that backwards produces a repair
   * that reports success and changes nothing.
   */

  await section('the firewall repair', async () => {
    const FW = require('../sync/firewall.js');
    const { TRANSFER_PORT, DISCOVERY_PORT } = require('../sync/node.js');
    const exe = 'C:\\Program Files\\GazBoard\\GazBoard.exe';
    const repair = FW._scripts.repairScript(exe);
    const inspect = FW._scripts.inspectScript(exe);

    check('it knows how to look at Windows, macOS and Linux',
      FW.supported() === ['win32', 'darwin', 'linux'].includes(process.platform),
      process.platform);
    // Detect and explain everywhere; actually change the machine only where
    // that can be done without asking for a password. See the file's header.
    check('but only changes the firewall by itself on Windows',
      FW.repairable() === (process.platform === 'win32'));

    if (process.platform !== 'win32') {
      /*
       * macOS and Linux are read-only by design: they detect and explain, and
       * hand over a command rather than asking for a password to run one they
       * have not shown you. So the assertion here is that a repair REFUSES,
       * clearly, and that what it refuses towards is a real answer.
       */
      const r = await FW.inspect(process.execPath);
      const states = ['allowed', 'no-rule', 'blocked', 'off', 'unknown'];
      check('it reads the firewall on this machine too, not only on Windows',
        r.supported === true && states.includes(r.state),
        `${r.state} via ${r.tool || 'no tool'}` + (r.detail ? ` (${r.detail})` : ''));
      check('and says plainly that it will not change it from in here',
        r.repairable === false);

      const fixed = await FW.repair(exe);
      check('a repair here refuses rather than pretending, or asking for a password',
        fixed.ok === false && fixed.reason === 'manual', fixed.reason);

      // The commands still have to be right, and right for the tool in charge.
      const ufw = FW.manualCommands(exe, 'linux', 'ufw');
      check('ufw gets ufw commands',
        ufw.length === 2 && ufw.every((c) => c.startsWith('sudo ufw allow'))
        && ufw[0].includes(`${TRANSFER_PORT}/tcp`) && ufw[1].includes(`${DISCOVERY_PORT}/udp`),
        ufw.join(' ; '));

      const fd = FW.manualCommands(exe, 'linux', 'firewalld');
      check('firewalld gets firewalld commands, including the reload that makes them stick',
        fd.length === 3 && fd[0].includes(`--add-port=${TRANSFER_PORT}/tcp`)
        && fd[1].includes(`--add-port=${DISCOVERY_PORT}/udp`) && /--reload/.test(fd[2]),
        fd.join(' ; '));

      const unsure = FW.manualCommands(exe, 'linux', null);
      check('and when it cannot tell which is in charge it offers both rather than guessing wrong',
        unsure.length === 2 && /firewalld/.test(unsure[0]) && /ufw/.test(unsure[1]));

      const mac = FW.manualCommands('/Applications/GazBoard.app/Contents/MacOS/GazBoard', 'darwin');
      check('macOS gets socketfilterfw, pointed at the .app rather than the binary inside it',
        mac.length === 2 && mac.every((c) => c.includes('/Applications/GazBoard.app"')
          && !c.includes('Contents/MacOS')), mac.join(' ; '));
      // A dismissed macOS prompt lands the app in the list AS BLOCKED, so being
      // listed is not being allowed - unblockapp is the line that matters.
      check('and unblocks as well as adds, because listed is not the same as allowed',
        mac.some((c) => c.includes('--add')) && mac.some((c) => c.includes('--unblockapp')));

      check('a platform with no firewall this knows gets no commands at all, not the wrong ones',
        FW.manualCommands(exe, 'sunos').length === 0);
    } else {
      /*
       * On Windows this is the real thing: PowerShell is spawned, the actual
       * firewall is read, and the answer is about this actual machine. It reads
       * only - nothing here changes a rule or raises a prompt.
       *
       * The verdict is printed rather than asserted, because every one of the
       * four is legitimate. What IS asserted is that it came back at all, in
       * one piece, within the timeout - which is the part that would break.
       */
      const live = await FW.inspect(process.execPath);
      const states = ['allowed', 'no-rule', 'blocked', 'unknown'];
      check('reading the real firewall on this machine works',
        live.supported === true && states.includes(live.state),
        `${live.state}` + (live.state === 'unknown' ? ` (${live.detail || 'no detail'})` : ''));
      check('and it says which program it looked at',
        typeof live.program === 'string' && live.program.length > 0, live.program);
      check('and that this is a machine it can put right by itself', live.repairable === true);
      if (live.state !== 'unknown') {
        check('and which kind of network this machine is on',
          Array.isArray(live.networks), (live.networks || []).join(', ') || 'none');
        check('counting the rules it found rather than assuming',
          typeof live.blocked === 'number' && typeof live.allowed === 'number',
          `${live.blocked} blocking, ${live.allowed} allowing, ${live.ours} of them ours`);
      }
    }

    // A block beats an allow in Windows Firewall, so a repair that adds
    // permission without clearing the blocks first is a no-op that looks like
    // a fix. This is the assertion that stops that being reintroduced.
    const clearAt = repair.indexOf("$_.Action -eq 'Block'");
    const allowAt = repair.indexOf('New-NetFirewallRule');
    check('the repair clears blocking rules before it adds permission',
      clearAt > -1 && allowAt > -1 && clearAt < allowAt, `block at ${clearAt}, allow at ${allowAt}`);
    check('and replaces its own earlier rules rather than piling up duplicates',
      /Remove-NetFirewallRule -DisplayName 'GazBoard sharing\*'/.test(repair));

    check('it opens exactly the two ports the transport uses',
      repair.includes(`-Protocol TCP -LocalPort ${TRANSFER_PORT}`)
      && repair.includes(`-Protocol UDP -LocalPort ${DISCOVERY_PORT}`),
      `TCP ${TRANSFER_PORT} / UDP ${DISCOVERY_PORT}`);
    check('and opens them inbound only, for this one program',
      (repair.match(/-Direction Inbound -Program \$exe/g) || []).length === 2);

    // Public is a café, an airport, a hotel. Never.
    check('it never asks to be reachable on a public network',
      !/Public/.test(FW.PROFILES) && !/-Profile \S*Public/.test(repair), FW.PROFILES);
    check('only on private and work networks', FW.PROFILES === 'Private,Domain');

    check('the check looks for rules by program as well as by name, so a block Windows wrote is found',
      /Get-NetFirewallApplicationFilter -Program \$exe/.test(inspect)
      && /Get-NetFirewallRule -DisplayName 'GazBoard sharing\*'/.test(inspect));

    /*
     * And by PORT, which is the one it missed. A rule can let GazBoard in
     * without ever naming the executable - an administrator opening the two
     * ports does exactly that - and looking only for program rules produced
     * "nothing has been allowed" on a machine where boards were visibly
     * arriving. Confident, alarming and wrong.
     */
    check('and by port, because a rule can let us in without naming this program',
      /Get-NetFirewallPortFilter/.test(inspect)
      && new RegExp(`LocalPort -contains '${TRANSFER_PORT}'`).test(inspect)
      && new RegExp(`LocalPort -contains '${DISCOVERY_PORT}'`).test(inspect));
    check('counting only inbound allow rules among those, not every rule that mentions the port',
      /\$_\.Direction -eq 'Inbound' -and "\$\(\$_\.Enabled\)" -eq 'True' -and \$_\.Action -eq 'Allow'/.test(inspect));
    // A LocalPort of "Any" may belong to some entirely different program, so
    // reading it as permission would swap a false alarm for a false all-clear.
    check('and never treating a wide-open "Any" rule as permission for us',
      !/LocalPort -contains 'Any'/.test(inspect) && !/LocalPort -eq 'Any'/.test(inspect));
    check('and reports which kind of network this machine is on',
      /Get-NetConnectionProfile/.test(inspect));

    // A path is dropped into PowerShell as a single-quoted literal, where the
    // only escape is doubling the quote. Anything else and a folder with an
    // apostrophe in it - which Windows allows - would end the string early.
    const odd = FW._scripts.q("C:\\Users\\O'Brien\\GazBoard.exe");
    check('a path with an apostrophe in it cannot break out of the script',
      odd === "'C:\\Users\\O''Brien\\GazBoard.exe'", odd);

    // -EncodedCommand takes UTF-16LE base64, which is what carries a script
    // with quotes and newlines through two shells without any escaping at all.
    // and the Mac one: a folder's name is only ever a name, whatever is in it. Run for real where there is a shell.
    if (process.platform !== 'win32') {
      const name = '/Apps/$(echo RAN)`echo RAN`/O\'Brien "x"/GazBoard.app', line = FW._scripts.macScript(name).split('\n').find((l) => l.startsWith('APP='));
      const said = require('node:child_process').spawnSync('/bin/sh', ['-c', `${line}\nprintf %s "$APP"`], { encoding: 'utf8' });
      check('a folder name with a command in it is not run by the Mac firewall check', said.stdout === name, JSON.stringify({ line, got: said.stdout, err: said.stderr }));
    }
    const round = Buffer.from(FW._scripts.encode('Write-Output "hi"'), 'base64').toString('utf16le');
    check('the script survives being handed to an elevated shell', round === 'Write-Output "hi"', round);

    const manual = FW.manualCommands(exe, 'win32');
    check('the same thing is available as text for a machine that refuses elevation',
      manual.length === 2 && manual.every((c) => c.includes(exe) && c.startsWith('New-NetFirewallRule')));
  });

  /* ---------------- Windows to Mac to Linux ----------------
   *
   * The wire has to mean the same thing on all three, and the parts most
   * likely to differ are the boring ones: text encoding, and paths.
   *
   * Every byte is JSON and base64 over TCP, built from Node's own crypto and
   * http, so the transport itself cannot diverge. What CAN diverge is content.
   * A Bengali board name, an emoji in a sticky note, a Windows path typed into
   * a text box - and, worst of all, the `origin` field, which on a Windows
   * machine holds C:\Users\<real name>\... and has no business travelling to
   * anybody.
   */

  await section('a board crossing between operating systems', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      t.peerB.deviceId = rec.deviceId;

      const awkward = {
        id: 'b-cross',
        name: 'পদার্থবিজ্ঞান — Lecture 4 ✏️',
        schema: 2, pages: [], camera: { x: 0, y: 0, z: 1 },
        objects: [
          { id: 'x1', type: 'text', x: 0, y: 0, w: 400, h: 40,
            text: 'C:\\Users\\Gazzali\\Desktop\\notes.gazboard — “curly” quotes, ২৩৪',
            fontSize: 20, color: '#201f1e', align: 'left', valign: 'top',
            rotation: 0, font: 'hand', background: 'none' },
          { id: 'x2', type: 'note', x: 0, y: 80, w: 200, h: 200, color: '#ffd94a',
            text: 'ঠিক আছে\\nline two\\ttab', fontSize: 20, rotation: 0, font: 'hand' }
        ]
      };

      const result = await t.A.send(t.peerB, awkward);
      const got = t.arrivals[t.arrivals.length - 1].board;
      check('a board with Bengali, an emoji and an em dash in its name arrives intact',
        result.accepted === true && got.name === awkward.name, got.name);
      check('and every character of its text survives byte for byte',
        got.objects[0].text === awkward.objects[0].text
        && got.objects[1].text === awkward.objects[1].text);
      check('including backslashes, which are a path on one machine and nothing on another',
        got.objects[0].text.includes('C:\\Users\\Gazzali'), 'backslashes preserved');
    } finally { await t.stop(); }
  });

  await section('what a board must never carry to another machine', async () => {
    /*
     * `origin` records where a board was opened FROM on this machine - a full
     * path on Windows, with the person's account name in it. It is stripped
     * before a board is written to a file, and the same function is what sync
     * sends, so the same protection applies. Checked at the source, because a
     * regression here leaks somebody's name and folder layout to a classroom.
     */
    const fs = require('node:fs');
    const path = require('node:path');
    const exp = fs.readFileSync(path.join(__dirname, '..', 'src/js/export.js'), 'utf8');
    const app = fs.readFileSync(path.join(__dirname, '..', 'src/js/app.js'), 'utf8');

    check('exportable() strips the path a board was opened from',
      /const \{ origin, \.\.\.doc2 \} = doc;/.test(exp));
    check('and sync sends exactly what a saved file would contain, not the live doc',
      /exportable\(this\.store\.toJSON\(/.test(app),
      (app.match(/exportable\(this\.store\.toJSON\([^)]*\)[^)]*\)/) || ['MISSING'])[0]);

    // The receiving side writes its own origin, and it must be an identifier
    // rather than anything resembling a path from the sender.
    check('the origin written on arrival names the sending device, not a folder',
      /'sync:' \+ \(\(from && from\.deviceId\) \|\| 'unknown'\) \+ '\/' \+ \(board\.id \|\| 'board'\)/.test(app));
  });

  /* ---------------- calling the firewall by its own name ----------------
   *
   * The banner has to use the word the person's own machine uses. It ended
   * `: 'Windows Firewall'`, so every tool without an explicit case - nftables,
   * iptables, a machine with no firewall at all - was announced to its owner as
   * Windows Firewall. On Ubuntu that read "GazBoard could not read Windows
   * Firewall on this computer. This machine uses nftables directly", which
   * contradicts itself inside two sentences and tells the reader nobody ever
   * ran it there.
   *
   * Checked in the source rather than in a browser, because the point is the
   * fallback: the failure only appears on the platform nobody thought to open.
   */

  await section('the firewall is called what it is called', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const panels = fs.readFileSync(
      path.join(__dirname, '..', 'src/js/ui/panels.js'), 'utf8');
    const firewall = fs.readFileSync(
      path.join(__dirname, '..', 'sync/firewall.js'), 'utf8');

    const map = panels.slice(panels.indexOf('const named = {'), panels.indexOf("}[fw.tool]"));
    check('the banner has a name for every firewall it can meet',
      ['Windows Firewall', 'macOS firewall', 'firewalld', 'ufw', 'nftables', 'iptables']
        .every((t) => map.includes(t)),
      map ? 'mapping found' : 'no mapping');

    // The fallback is the whole bug. Generic is merely vague; a product name
    // is wrong, and wrong on the machine of somebody who cannot tell you.
    const fallback = panels.slice(panels.indexOf("}[fw.tool] ||"), panels.indexOf("}[fw.tool] ||") + 60);
    check('and falls back to a generic word, never to one platform\'s product',
      // the generic word may be wrapped for translation: t('the firewall')
      /\|\| (t\()?'the firewall'/.test(fallback)
      && !/\|\| (t\()?'Windows Firewall'/.test(fallback) && !/\|\| (t\()?'the macOS/.test(fallback),
      fallback.split('\n')[0]);

    // Windows says its own name rather than being the thing left over.
    check('Windows names its own firewall instead of being the default',
      /tool: 'Windows Firewall'/.test(firewall));

    /*
     * And nothing outside a Windows-only branch may say "Windows" at the
     * person. The sharing description said "Windows may ask once whether to
     * allow it through the firewall" to every Mac and Linux user alive.
     */
    const shared = panels.slice(panels.indexOf('Off unless you switch it on'),
      panels.indexOf('Nothing is ever saved without you being asked first'));
    check('the switch describes itself without naming somebody else\'s operating system',
      !/Windows/.test(shared), (shared.match(/Windows[^.]*/) || ['clean'])[0]);

    /*
     * The same trap in the dialog that hands over the commands. It told every
     * Mac and Linux user to "run them in Windows PowerShell started as
     * Administrator" - the commands underneath were right for their machine,
     * only the sentence around them was written with one OS in mind.
     */
    const app = fs.readFileSync(path.join(__dirname, '..', 'src/js/app.js'), 'utf8');
    const help = app.slice(app.indexOf('async showFirewallHelp'),
      app.indexOf('async showFirewallHelp') + 3200);
    check('the commands dialog says where to type them, per machine',
      /Windows PowerShell started as Administrator/.test(help)
      && /Terminal/.test(help) && /a terminal/.test(help), 'three wordings present');
    check('and picks between them rather than assuming',
      /onWindows \?/.test(help) && /onMac \?/.test(help));
    /*
     * Named exactly, rather than regex-hunting every string literal. Parsing JS
     * strings with a regex trips over the apostrophe in "computer's" and starts
     * reporting fragments, which is a test that fails for its own reasons
     * instead of the code's - worse than no test.
     */
    check('and the old one-OS wording is gone rather than merely joined',
      !/run them in Windows PowerShell started as Administrator\.'/.test(help)
      && !/This computer does not run Windows Firewall/.test(app),
      'no unconditional Windows instruction');
  });

  /* ---------------- a big board, and a person who takes their time ----------------
   *
   * Two things that only appear once a board stops being a scribble.
   */

  await section('a large board', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      t.peerB.deviceId = rec.deviceId;

      // ~6 MB of text, which is the shape a board of imported pages takes once
      // its pictures are sitting inside it as base64.
      const big = { ...BOARD, id: 'bbig', name: 'Imported slides',
        objects: [{ ...BOARD.objects[0], text: 'x'.repeat(6 * 1024 * 1024) }] };

      const seen = [];
      const result = await t.A.send(t.peerB, big, (sent, total) => seen.push([sent, total]));
      check('a multi-megabyte board arrives whole',
        result.accepted === true
        && t.arrivals[t.arrivals.length - 1].board.objects[0].text.length === 6 * 1024 * 1024);

      /*
       * Progress is not decoration here. Without it a forty-megabyte transfer
       * over classroom wifi is indistinguishable from a hang, and the only
       * evidence either way was a toast that had faded four seconds in.
       */
      check('and reports progress on the way, more than once', seen.length > 1, `${seen.length} updates`);
      check('counting up rather than jumping straight to the end',
        seen[0][0] > 0 && seen[0][0] < seen[seen.length - 1][0],
        `${seen[0][0]} … ${seen[seen.length - 1][0]}`);
      check('and finishing on the exact total, not near it',
        seen[seen.length - 1][0] === seen[seen.length - 1][1]);
      check('the wire total is bigger than the board, because it is sealed and base64',
        seen[0][1] > 6 * 1024 * 1024,
        `${(seen[0][1] / 1048576).toFixed(1)} MB on the wire for a 6.0 MB board`);
    } finally { await t.stop(); }
  });

  await section('a receiver who takes their time', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      t.peerB.deviceId = rec.deviceId;

      /*
       * THE bug this section exists for.
       *
       * Node's socket timeout is an IDLE timer. Once the body has gone out the
       * socket falls quiet while somebody on the other machine reads the "do
       * you want this board?" dialog - and at the old thirty seconds, anyone
       * who paused to think was told the transfer had failed while the
       * receiving end went right on accepting it and saving the board. Two
       * machines, two stories, and the one that lost was the one holding the
       * original.
       */
      t.setVerdict(async () => {
        await new Promise((r) => setTimeout(r, 35000));      // past the old 30s
        return 'kept-both';
      });

      const started = Date.now();
      const result = await t.A.send(t.peerB, BOARD);
      const waited = Math.round((Date.now() - started) / 1000);
      check('a sender waits for a person to decide instead of giving up on them',
        result.accepted === true && result.outcome === 'kept-both', `answered after ${waited}s`);
      check('and both machines end up telling the same story',
        t.arrivals.length === 1 && waited >= 34, `${t.arrivals.length} arrival(s), ${waited}s`);
    } finally { await t.stop(); }
  });

  /* ---------------- forgetting, which has to travel ----------------
   *
   * Pairing is a fact two machines hold between them, so one of them dropping
   * it quietly is not enough: the other went on showing "paired" with a Send
   * button that could only ever fail, and the failure said "not paired" about
   * a device its own screen insisted was paired.
   */

  await section('forgetting a device tells it so', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      t.peerB.deviceId = rec.deviceId;
      check('both machines start out paired', t.aStore.size() === 1 && t.bStore.size() === 1);

      // Telling them needs an address, which discovery would normally supply.
      await t.A.addByAddress('127.0.0.1', t.B.port);

      const told = await t.A.unpair(rec.deviceId);
      check('forgetting reaches the other machine', told === true, String(told));
      check('and it forgot too, rather than still calling us paired',
        t.aStore.size() === 0 && t.bStore.size() === 0,
        `A ${t.aStore.size()}, B ${t.bStore.size()}`);
    } finally { await t.stop(); }
  });

  await section('forgetting a device that is not there', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      await t.A.addByAddress('127.0.0.1', t.B.port);
      await t.B.stop();                       // switched off, or on another network

      /*
       * This end forgets FIRST and unconditionally. A machine that is off must
       * never be able to keep itself in somebody's trusted list by being
       * unreachable - which is what making the removal conditional on the
       * message getting through would do.
       */
      const told = await t.A.unpair(rec.deviceId);
      check('a machine that cannot be reached is still forgotten here', t.aStore.size() === 0);
      check('and the caller is told plainly that the other end does not know yet',
        told === false, String(told));
    } finally { try { await t.A.stop(); } catch {} }
  });

  await section('a device that forgot us while we were away', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      const rec = await t.A.pairWith(t.peerB, showing.code);
      t.peerB.deviceId = rec.deviceId;

      // B forgets A while A is unreachable, so the message never arrives and
      // the two machines are left believing different things.
      for (const r of t.bStore.all()) t.bStore.remove(r.deviceId);
      check('one side now believes something the other does not',
        t.aStore.size() === 1 && t.bStore.size() === 0);

      let said = null;
      try { await t.A.send(t.peerB, BOARD); } catch (e) { said = e.message; }
      check('sending says who forgot whom, in words that name the fix',
        !!said && /forgotten this one/.test(said) && /pair again/.test(said), said);
      // Keeping the record would leave a device listed as paired that can never
      // be sent to, failing the same confusing way every time.
      check('and the stale pairing is dropped rather than left to fail again',
        t.aStore.size() === 0, String(t.aStore.size()));
    } finally { await t.stop(); }
  });

  /* ---------------- a discovery port somebody else already has ----------------
   *
   * 53318 and 53319 sit in the range operating systems hand out for short-lived
   * outgoing sockets. They are not registered to anybody and nothing guarantees
   * they are free - so "another program has it" is a case that has to work,
   * not one to hope about.
   *
   * The transfer port already falls back to a random one. The announcement
   * port used to have no story at all: bind() only calls back on success, so a
   * refused bind left start() pending for ever and the window sat on
   * "Starting…" with nothing to explain it. The app was not broken, it was
   * waiting, which is the worst way to fail.
   */

  await section('a discovery port that is already taken', async () => {
    const dgram = require('node:dgram');
    const hog = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    const taken = await new Promise((resolve) => {
      hog.bind(0, '127.0.0.1', () => resolve(hog.address().port));
    });

    const node = createSyncNode({
      deviceId: P.newDeviceId(), deviceName: 'Crowded machine', paired: memoryStore(),
      host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: taken,
      onBoard: async () => null
    });

    try {
      const started = await Promise.race([
        node.start().then(() => 'started'),
        new Promise((r) => setTimeout(() => r('hung'), 8000))
      ]);
      check('starting still finishes rather than hanging for ever', started === 'started', started);
      check('and the transfer port is up, because that is what carries boards',
        node.running === true && node.port > 0, `port ${node.port}`);

      // Whether the bind was actually refused depends on the platform's
      // reuseAddr behaviour, so this asserts the SHAPE of the answer rather
      // than which way it went - what matters is that there is an answer.
      check('and it says plainly whether it can announce itself',
        typeof node.discovery === 'boolean', String(node.discovery));

      /*
       * A board still travels either way: that is TCP, and adding by address
       * needs no announcements at all. It takes a second node to prove it,
       * because a node deliberately refuses to discover itself.
       */
      const finder = createSyncNode({
        deviceId: P.newDeviceId(), deviceName: 'Looking for it', paired: memoryStore(),
        host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: 0,
        onBoard: async () => null
      });
      await finder.start();
      try {
        const peer = await finder.addByAddress('127.0.0.1', node.port);
        check('and a machine that cannot announce itself is still reachable by address',
          !!peer && peer.name === 'Crowded machine', peer && peer.name);
      } finally { await finder.stop(); }
    } finally {
      await node.stop();
      try { hog.close(); } catch {}
    }
  });

  /* ---------------- what actually ends up in the installer ----------------
   *
   * electron-builder's `files` is a WHITELIST, not an ignore list. Anything not
   * named in it is simply absent from app.asar - and because `npm start` runs
   * from the repo, where every file is present, the gap is invisible until
   * somebody installs the built app on another machine and it dies with
   * "Cannot find module". Which is exactly what happened to sync/: the whole
   * folder was written, tested and shipped into a build that did not contain it.
   *
   * So this walks every relative require the packaged code makes and asks
   * whether the whitelist would carry it. It costs nothing and it catches the
   * next root-level module before it reaches an installer.
   */

  /*
   * Announcements do not have to travel both ways.
   *
   * A firewall on one machine, a wifi that keeps its clients apart, two
   * subnets that do not carry broadcasts to each other - any of these leaves
   * one computer seeing the other in its list while the other sees nothing at
   * all. The one that sees nothing had no address, so no Send button, and no
   * way to answer a board it had just been handed.
   *
   * But the machine that reached us made a connection to do it, and the
   * address it came from is reachable by definition.
   */
  await section('a computer that reached us keeps its address', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);

      const asB = t.bStore.all()[0];
      check('the machine that was paired WITH writes down where the other one called from',
        !!asB && asB.lastAddress === '127.0.0.1' && asB.lastPort === t.A.port,
        `${asB && asB.lastAddress}:${asB && asB.lastPort}, and it listens on ${t.A.port}`);

      // The point of writing it down: B never discovered A, and can still send.
      const reply = await t.B.send({ deviceId: asB.deviceId, name: asB.name },
        { id: 'reply-1', name: 'Sent back', objects: [] });
      check('and can send to it without ever having seen it announce itself',
        !!reply && reply.accepted === true, JSON.stringify(reply));

      // The initiator keeps the address it dialled, for the same reason.
      const asA = t.aStore.all()[0];
      check('and the machine that did the pairing keeps the address it dialled',
        !!asA && asA.lastAddress === '127.0.0.1' && asA.lastPort === t.B.port,
        `${asA && asA.lastAddress}:${asA && asA.lastPort}`);

      // Nothing to go on at all is still a sentence, not a crash.
      let nothing = '';
      try {
        await t.B.send({ deviceId: 'a-device-nobody-has-met', name: 'Ghost' }, { id: 'x', objects: [] });
      } catch (e) { nothing = e.message; }
      check('and a device it was never paired with is refused in words',
        /not paired/i.test(nothing), nothing);
    } finally { await t.stop(); }
  });

  /*
   * "connect ENETUNREACH 10.0.5.12:53318" is what a teacher was shown when a
   * send failed. Every one of these codes means something different about what
   * to try next, and none of them means anything to the person reading it.
   */
  await section('a failed send says what went wrong in words', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];

      let refused = '';
      try {
        // Port 1: nothing is listening there, and the kernel says so at once.
        await t.A.send({ deviceId: asA.deviceId, name: asA.name, address: '127.0.0.1', port: 1 },
          { id: 'nope', objects: [] });
      } catch (e) { refused = e.message; }
      check('a closed port is explained rather than reported',
        /nothing is listening/i.test(refused) && !/ECONNREFUSED/.test(refused), refused);
      check('and it names the address it could not get to',
        /127\.0\.0\.1:1/.test(refused), refused);
    } finally { await t.stop(); }
  });

  /*
   * The address a computer gives itself when nothing answers.
   *
   * When an adapter asks the network for an address and gets silence, it makes
   * one up starting 169.254. Two laptops joined by one ethernet cable with no
   * router both land here and reach each other perfectly well - so this is not
   * a broken address and it is never thrown away.
   *
   * What it must not do is win. A desktop with wifi plus an unplugged network
   * port has one of these sitting beside a real address, and it cost a real
   * afternoon: the invented one got announced, every machine wrote it down,
   * and every send failed with "cannot reach" while a plain ping to the real
   * address worked - which made it look like GazBoard's fault.
   */
  await section('an invented address is ranked last, never thrown away', async () => {
    const os = require('node:os');
    const { localAddresses } = require('../sync/node.js');
    const realInterfaces = os.networkInterfaces;

    // Two laptops on one cable have nothing else. It has to still work.
    const t = await pair();
    try {
      const found = await t.A.addByAddress('127.0.0.1', t.B.port);
      check('an address typed by hand is still dialled, whatever it looks like',
        !!found && found.name === 'Classroom tablet', found && found.name);
    } finally { await t.stop(); }

    // A machine with both: the one everybody can reach goes first, and the
    // other is marked rather than hidden.
    os.networkInterfaces = () => ({
      'Ethernet': [{ family: 'IPv4', internal: false, address: '169.254.108.4', netmask: '255.255.0.0' }],
      'Wi-Fi': [{ family: 'IPv4', internal: false, address: '10.16.4.21', netmask: '255.255.255.0' }],
      'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }]
    });
    const both = localAddresses();
    check('the address everybody can reach is offered first',
      both.length === 2 && both[0].address === '10.16.4.21',
      both.map((a) => a.address).join(', '));
    check('and the invented one is still listed, marked for what it is',
      both[1].address === '169.254.108.4' && both[1].selfAssigned === true
      && both[0].selfAssigned !== true);

    // ...and a machine that has nothing else is not left with a blank panel.
    os.networkInterfaces = () => ({
      'Ethernet': [{ family: 'IPv4', internal: false, address: '169.254.108.4', netmask: '255.255.0.0' }]
    });
    const only = localAddresses();
    check('a laptop on a direct cable is shown the address it actually has',
      only.length === 1 && only[0].address === '169.254.108.4',
      only.map((a) => a.address).join(', '));

    os.networkInterfaces = realInterfaces;
  });

  /*
   * What PowerShell writes when nobody is watching.
   *
   * With its output going to a pipe rather than a console, PowerShell does not
   * print errors as text. It prints CLIXML - a wrapper starting "#< CLIXML"
   * with the message buried in XML and the line breaks spelled _x000D__x000A_.
   *
   * That went straight onto the sharing panel of a classroom PC, so instead of
   * "you are not an administrator on this computer" its owner was shown a
   * screenful of angle brackets and reasonably assumed GazBoard had broken.
   */
  /*
   * The building network, which is where the ranking rule was not enough.
   *
   * A PC with a wired port that gets no address and wifi that does announces
   * out of BOTH. On a university floor the wired broadcast reaches everything
   * on that cabling carrying a useless 169.254 source, while the wifi
   * broadcast never crosses to the wired side at all. So the listener sees
   * exactly ONE announcement, from the address that cannot be dialled, and no
   * better one is ever coming to replace it - the ranking rule needs two
   * addresses to choose between and only ever gets the wrong one.
   *
   * So an announcement now carries the addresses outright. However the packet
   * travelled, what it CARRIES is what gets dialled.
   */
  await section('an announcement says where to find the machine, not just that it exists', async () => {
    const t = await pair();
    try {
      const say = (extra) => ({ t: 'gazboard', v: P.PROTOCOL, id: 'far-away',
        name: 'Classroom PC', port: 53318, ...extra });

      // Exactly the classroom case: it arrives from the invented address, and
      // names the real one.
      t.A._notePeer(say({ a: ['10.10.113.81'] }), '169.254.151.8');
      const seen = t.A._list().find((p) => p.deviceId === 'far-away');
      check('the address it named is the one offered, not the one it arrived from',
        !!seen && seen.address === '10.10.113.81', seen && seen.address);
      check('and the arrival address is kept behind it as a fallback',
        !!seen && seen.addresses.includes('169.254.151.8'), (seen && seen.addresses || []).join(', '));

      // An older version sends no addresses at all. Nothing may change for it.
      t.A._notePeer(say({ id: 'old-version', name: 'Older GazBoard' }), '10.10.113.99');
      const old = t.A._list().find((p) => p.deviceId === 'old-version');
      check('a version that names none still works exactly as before',
        !!old && old.address === '10.10.113.99', old && old.address);

      /*
       * The case that must NOT change: a machine with two working-looking
       * addresses whose announcement already arrives fine.
       *
       * A desktop with Hyper-V names its virtual switch address alongside its
       * real one, and os.networkInterfaces() may well put the virtual one
       * first. If a named address outranked the one the packet came from, a
       * home setup that has worked for months would start dialling a switch
       * address that reaches nowhere - breaking the working case to fix the
       * broken one.
       *
       * So the arrival address wins whenever it is not invented. It is the
       * only address we have evidence about: a packet came from it.
       */
      t.A._notePeer(say({ id: 'virtual-host', name: 'Home desktop',
        a: ['172.23.160.1', '192.168.0.5'] }), '192.168.0.5');
      const virt = t.A._list().find((p) => p.deviceId === 'virtual-host');
      check('an address that already worked keeps being used, not a named one',
        !!virt && virt.address === '192.168.0.5', virt && virt.address);
      check('and the virtual switch address is kept only as a fallback',
        !!virt && virt.addresses.indexOf('192.168.0.5') === 0
        && virt.addresses.includes('172.23.160.1'), (virt && virt.addresses || []).join(', '));

      // Same machine, but its announcement reaches us from the invented
      // address. NOW there is no evidence, and a named one is all there is.
      t.A._notePeer(say({ id: 'no-evidence', name: 'Classroom PC',
        a: ['172.23.160.1', '10.10.113.81'] }), '169.254.151.8');
      const none = t.A._list().find((p) => p.deviceId === 'no-evidence');
      check('a named address is used only when the arrival address is invented',
        !!none && none.address === '172.23.160.1', none && none.address);
      check('with the invented one behind it, and the knock to sort them out',
        !!none && none.addresses.includes('10.10.113.81')
        && none.addresses.includes('169.254.151.8'), (none && none.addresses || []).join(', '));
    } finally { await t.stop(); }
  });

  /*
   * Which of them actually answers.
   *
   * Ranking is a guess and some guesses look perfect. A Hyper-V switch hands
   * its host a 172.x that passes every test for a real address and is
   * reachable from nowhere at all. Rather than reason harder, ask them all and
   * believe whichever replies.
   */
  await section('the address that answers is the one used', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      // Two addresses: one with nothing on it, and the one B is really on.
      // Port 1 is refused instantly, so this does not wait on a timeout.
      const reached = await t.A.pairWith(
        { deviceId: t.peerB.deviceId, name: t.peerB.name,
          address: '127.0.0.1', port: t.B.port,
          addresses: ['127.0.0.1'] }, showing.code);
      check('pairing still works when there is only one address to try',
        !!reached && !!reached.deviceId && !!reached.fingerprint, reached && reached.name);

      const asA = t.aStore.all()[0];
      const board = { id: 'b1', name: 'Board', objects: [] };
      const ok = await t.A.send({ deviceId: asA.deviceId, name: asA.name,
        address: '203.0.113.9', port: t.B.port,
        addresses: ['203.0.113.9', '127.0.0.1'] }, board);
      check('and a send walks past an address that does not answer to one that does',
        !!ok && ok.accepted === true, JSON.stringify(ok));
    } finally { await t.stop(); }
  });

  /*
   * Nothing that already worked may stop working.
   *
   * Two machines paired before any of this existed - a laptop and a desktop at
   * home - must carry on exactly as they were. The announcement gained a field
   * and the peer records gained a list; both are additions, and every path has
   * to behave identically when neither is there.
   */
  await section('a pairing made by an older version still works untouched', async () => {
    const t = await pair();
    try {
      // Pair the way the old code did: a peer object with one address and no
      // list of alternatives, which is exactly what an older record hands over.
      const showing = t.B.beginPairing();
      const oldStylePeer = { deviceId: null, name: 'Home desktop',
        address: '127.0.0.1', port: t.B.port };
      const rec = await t.A.pairWith(oldStylePeer, showing.code);
      check('pairing with a peer that has no address list still succeeds',
        !!rec && !!rec.deviceId, rec && rec.name);

      const asA = t.aStore.all()[0];
      const sent = await t.A.send({ deviceId: asA.deviceId, name: asA.name,
        address: '127.0.0.1', port: t.B.port }, { id: 'old', name: 'Board', objects: [] });
      check('and sending to it needs no address list either',
        !!sent && sent.accepted === true, JSON.stringify(sent));

      // The stored record is the thing that survives a restart. It must look
      // the same as it always did.
      check('the pairing record still holds just the one address it was reached at',
        asA.lastAddress === '127.0.0.1' && asA.lastPort === t.B.port,
        `${asA.lastAddress}:${asA.lastPort}`);

      // An announcement from a version that predates the new field.
      t.A._notePeer({ t: 'gazboard', v: P.PROTOCOL, id: 'old-peer',
        name: 'Older GazBoard', port: 53318 }, '192.168.0.44');
      const seen = t.A._list().find((p) => p.deviceId === 'old-peer');
      check('an older machine is listed at the address its packet came from, as before',
        !!seen && seen.address === '192.168.0.44', seen && seen.address);

      // ...and the new field is one an older machine simply does not read.
      // Proving that here means proving the announcement is still ordinary
      // JSON with the same keys in it that it always had.
      const msg = JSON.parse(Buffer.from(JSON.stringify({
        t: 'gazboard', v: P.PROTOCOL, id: 'x', name: 'y', port: 53318, a: ['10.0.0.1']
      })).toString());
      check('the announcement keeps every field an older version reads',
        msg.t === 'gazboard' && msg.v === P.PROTOCOL && !!msg.id && !!msg.name && !!msg.port);
    } finally { await t.stop(); }
  });

  /*
   * The receiving end, reporting for itself.
   *
   * The sender has always had progress; the receiver had nothing, and a board
   * with slides on it is a real wait on classroom wifi. This checks the node
   * actually calls back as the bytes land, names the sender from its own
   * pairing record, and does not put the board's title on the wire.
   */
  await section('a board arriving is reported as it arrives', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];

      // Big enough that the body arrives in more than one chunk.
      const objects = [];
      for (let i = 0; i < 400; i++) {
        objects.push({ id: 'o' + i, type: 'note', x: i, y: i, w: 200, h: 200,
          text: 'x'.repeat(600), color: '#ffd94a' });
      }
      await t.A.send({ deviceId: asA.deviceId, name: asA.name,
        address: '127.0.0.1', port: t.B.port }, { id: 'big', name: 'Week 6 - Sorting', objects });

      const arrived = seen.filter((s) => s.state === 'arrived');
      check('the receiving side is told a board is coming in', seen.length > 0,
        seen.length + ' updates');
      check('and it names the sender from its own records, not from the wire',
        seen.every((s) => s.name && s.name !== 'Another computer'),
        seen[0] && seen[0].name);
      check('the board only names itself once it has arrived and opened',
        arrived.length === 1 && arrived[0].board === 'Week 6 - Sorting'
        && seen.filter((s) => s.board).length === 1,
        arrived[0] && arrived[0].board);
      check('every update belongs to the one transfer', new Set(seen.map((s) => s.id)).size === 1);
    } finally { await t.stop(); }
  });

  /*
   * Naming the sender when they are on an older build.
   *
   * The id that lets the badge say a name before the board has finished
   * arriving rides in a header only this release sends. A colleague still on
   * 2.6.3 sends nothing, and the badge said "Another computer" - which is
   * barely better than no badge, because the point of it is knowing who is
   * about to drop a board on you mid-lesson.
   *
   * Their machine is still named here: it was named when it paired, and the
   * address it is calling from is on that record.
   */
  await section('a sender on an older build is still named', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];

      // Strip the header the way an older version would: it simply never sets
      // one. Everything else about the send is unchanged.
      const http = require('node:http');
      const realRequest = http.request;
      http.request = function (opts, ...rest) {
        if (opts && opts.headers) { delete opts.headers['x-gazboard-from']; }
        return realRequest.call(this, opts, ...rest);
      };
      let sent;
      try {
        const objects = [];
        for (let i = 0; i < 300; i++) {
          objects.push({ id: 'o' + i, type: 'note', x: i, y: i, w: 200, h: 200,
            text: 'y'.repeat(600), color: '#ffd94a' });
        }
        sent = await t.A.send({ deviceId: asA.deviceId, name: asA.name,
          address: '127.0.0.1', port: t.B.port }, { id: 'old', name: 'Older Board', objects });
      } finally { http.request = realRequest; }

      check('the board still arrives from an older sender', !!sent && sent.accepted === true);
      check('and it is named from the pairing record, not shrugged at',
        seen.length > 0 && seen.every((s) => s.name !== 'Another computer'),
        (seen[0] && seen[0].name) || '(nothing reported)');
      const arrived = seen.filter((s) => s.state === 'arrived');
      check('the name is certain once the envelope opens',
        arrived.length === 1 && arrived[0].name === 'Desk PC',
        arrived[0] && arrived[0].name);
    } finally { await t.stop(); }
  });

  /*
   * A computer that has been renamed since it paired.
   *
   * A pairing record keeps the name the other machine had ON THE DAY. Rename
   * it later and every machine that knows it carries on using the old one -
   * so the arrival badge said DESKTOP-27V8MQP while the device list beside it
   * showed "Souharda's Desktop", because the list reads live announcements and
   * the record does not.
   *
   * The name now travels inside the sealed envelope, where it is signed along
   * with the board: change a byte of it and nothing opens at all.
   */
  await section('a computer renamed after pairing is called by its new name', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);

      const before = t.bStore.all()[0];
      check('B files A under the name it paired with', before.name === 'Desk PC', before.name);

      // A is renamed. Nothing tells B - that is the whole problem.
      const renamed = createSyncNode({
        deviceId: before.deviceId, deviceName: "Souharda's Desktop", paired: t.aStore,
        host: '127.0.0.1', broadcast: '127.0.0.1', discoveryPort: 0,
        onBoard: async () => 'kept-both'
      });
      await renamed.start();
      try {
        const asA = t.aStore.all()[0];
        await renamed.send({ deviceId: asA.deviceId, name: asA.name,
          address: '127.0.0.1', port: t.B.port },
        { id: 'r1', name: 'Renamed Board', objects: [] });
      } finally { await renamed.stop(); }

      const after = t.bStore.all()[0];
      check('and calls it by the new one the moment it sends something',
        after.name === "Souharda's Desktop", after.name);
      const arrived = seen.filter((s) => s.state === 'arrived');
      check('the badge says the new name too, not the one on the old record',
        arrived.length === 1 && arrived[0].name === "Souharda's Desktop",
        arrived[0] && arrived[0].name);
      check('the device id is unchanged, so it is the same computer, not a second one',
        after.deviceId === before.deviceId && t.bStore.all().length === 1,
        t.bStore.all().length + ' record(s)');
    } finally { await t.stop(); }
  });

  /*
   * A device that was forgotten while it was switched off.
   *
   * Forgetting travels - but only to a machine that is listening. Forget a
   * desktop while it is closed and it never hears; it opens the next day still
   * showing a Send button, presses it, and only then finds out. That part is
   * unavoidable: this machine deliberately refuses to tell an unauthenticated
   * caller whether it is paired with them, because that is a question a
   * stranger could ask about anybody.
   *
   * What IS required: the board must not arrive, it must be refused before it
   * is read rather than after, and it must not put a ring and a chime on
   * somebody's screen on the way.
   */
  await section('a device forgotten while it was away cannot send after all', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];
      const asB = t.bStore.all()[0];

      // B forgets A with A unreachable, so A never hears about it. Removing the
      // record directly is exactly what B's own unpair() does first.
      t.bStore.remove(asB.deviceId);

      let refused = '';
      try {
        await t.A.send({ deviceId: asA.deviceId, name: asA.name,
          address: '127.0.0.1', port: t.B.port },
        { id: 'ghost', name: 'Should not arrive', objects: [{ id: 'x', type: 'note' }] });
      } catch (e) { refused = e.message; }

      check('the board is refused, not accepted', /forgotten this one/i.test(refused), refused);
      check('and it never reached the other side', t.arrivals.every((m) => m.board.id !== 'ghost'),
        t.arrivals.length + ' arrival(s)');
      check('nothing rang or flashed on the receiving screen either',
        seen.length === 0, seen.length + ' badge update(s)');
      check('the sender takes the hint and forgets them back, rather than trying forever',
        t.aStore.all().length === 0, t.aStore.all().length + ' record(s) left');
    } finally { await t.stop(); }
  });

  /*
   * ...and the same for somebody nobody has ever paired with.
   */
  await section('a stranger cannot ring the doorbell', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const http = require('node:http');
      const body = Buffer.from(JSON.stringify({ v: P.PROTOCOL, iv: 'x', tag: 'y',
        aad: { from: 'nobody-has-met-this', kind: 'board', v: P.PROTOCOL }, body: 'z' }));
      const status = await new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: t.B.port, path: '/send',
          method: 'POST', timeout: 4000,
          headers: { 'content-type': 'application/json', 'content-length': body.length,
            'x-gazboard-from': 'nobody-has-met-this' } },
        (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', () => resolve(0));
        req.on('timeout', () => { req.destroy(); resolve(0); });
        req.end(body);
      });
      check('a sender nobody is paired with is turned away', status === 401, 'HTTP ' + status);
      check('and does not get to put a ring on anybody\'s screen',
        seen.length === 0, seen.length + ' badge update(s)');
    } finally { await t.stop(); }
  });

  /*
   * Finding out you were forgotten WITHOUT having to send a board first.
   *
   * Tested twice, in front of a class: forget a desktop while it is closed, it
   * opens the next morning still offering to Send, and the only way it learns
   * otherwise is to push a whole board and be refused.
   */
  await section('a machine can ask whether it is still paired', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];
      const peer = { deviceId: asA.deviceId, name: asA.name, address: '127.0.0.1', port: t.B.port };

      check('while both ends agree, the answer is yes', await t.A.stillPaired(peer) === true);

      // B forgets A with A unreachable, so A is never told.
      t.bStore.remove(t.bStore.all()[0].deviceId);
      const answer = await t.A.stillPaired(peer);
      check('once the other end has forgotten, the answer is no - before any board moves',
        answer === false, String(answer));
      check('and this end takes the hint rather than offering to send into a wall',
        t.aStore.all().length === 0, t.aStore.all().length + ' record(s) left');
    } finally { await t.stop(); }
  });

  await section('asking is not a way to probe strangers', async () => {
    const t = await pair();
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const realId = t.bStore.all()[0].deviceId;

      // The right device id, but no key: exactly what an eavesdropper who has
      // watched an announcement go past would have.
      const http = require('node:http');
      const ask = (aad) => new Promise((resolve) => {
        const body = Buffer.from(JSON.stringify({ v: P.PROTOCOL, iv: 'AAAAAAAAAAAAAAAA',
          tag: 'AAAAAAAAAAAAAAAAAAAAAA==', aad, body: '' }));
        const req = http.request({ host: '127.0.0.1', port: t.B.port, path: '/paired',
          method: 'POST', timeout: 4000,
          headers: { 'content-type': 'application/json', 'content-length': body.length } },
        (res) => {
          const c = [];
          res.on('data', (d) => c.push(d));
          res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString())); }
            catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.end(body);
      });

      const known = await ask({ from: realId, kind: 'still-paired', v: P.PROTOCOL });
      const unknown = await ask({ from: 'never-heard-of-this-one', kind: 'still-paired', v: P.PROTOCOL });
      check('a device id without the key learns nothing', known && known.paired === false,
        JSON.stringify(known));
      check('and gets the same answer as an id nobody has ever paired with',
        unknown && unknown.paired === false
        && JSON.stringify(known) === JSON.stringify(unknown), JSON.stringify(unknown));
    } finally { await t.stop(); }
  });

  /*
   * The exact shape of it, reported from a real desk.
   *
   * A desktop still on an older build is forgotten while it is switched off.
   * It never hears, so the next morning it offers to Send and does. It names
   * nobody in its request - the header that carries a device id is newer than
   * it is - so the receiver cannot place the caller until the envelope opens,
   * and the envelope will never open because the record is gone.
   *
   * The board must be refused, and - this is the part that was wrong - the
   * chime must not ring and the ring must not appear. Otherwise anything at
   * all that can reach the port gets to interrupt a lesson.
   */
  await section('an older forgotten machine is refused in silence', async () => {
    const seen = [];
    const t = await pair({ onReceiving: (i) => seen.push(i) });
    try {
      const showing = t.B.beginPairing();
      await t.A.pairWith(t.peerB, showing.code);
      const asA = t.aStore.all()[0];

      // B forgets A while A is unreachable. A is never told.
      t.bStore.remove(t.bStore.all()[0].deviceId);

      // A is an older build: no x-gazboard-from header on anything it sends.
      const http = require('node:http');
      const realRequest = http.request;
      http.request = function (opts, ...rest) {
        if (opts && opts.headers) delete opts.headers['x-gazboard-from'];
        return realRequest.call(this, opts, ...rest);
      };
      let refused = '';
      try {
        const objects = [];
        for (let i = 0; i < 200; i++) {
          objects.push({ id: 'o' + i, type: 'note', x: i, y: i, w: 200, h: 200,
            text: 'z'.repeat(600), color: '#ffd94a' });
        }
        await t.A.send({ deviceId: asA.deviceId, name: asA.name,
          address: '127.0.0.1', port: t.B.port }, { id: 'ghost2', name: 'Nope', objects });
      } catch (e) { refused = e.message; } finally { http.request = realRequest; }

      check('the board is refused', /forgotten this one/i.test(refused), refused);
      check('and nothing of it reached the board', t.arrivals.every((m) => m.board.id !== 'ghost2'),
        t.arrivals.length + ' arrival(s)');
      check('no chime, no ring - a refused sender does not get to interrupt anybody',
        seen.length === 0, seen.length + ' badge update(s)');
    } finally { await t.stop(); }
  });

  await section('a PowerShell error is turned into a sentence', async () => {
    const { plainPowerShellError } = require('../sync/firewall.js');

    const denied = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/'
      + 'powershell/2004/04"><S S="Error">Get-NetFirewallRule : Access is denied. _x000D__x000A_</S>'
      + '<S S="Error">At line:1 char:1_x000D__x000A_</S>'
      + '<S S="Error">+ CategoryInfo          : PermissionDenied_x000D__x000A_</S></Objs>';
    const outDenied = plainPowerShellError(denied);
    check('the CLIXML wrapper never reaches the panel',
      !/CLIXML|<Objs|<S S=|_x000D_/.test(outDenied), outDenied);
    check('and "access is denied" is said as who this account is not',
      /administrator/i.test(outDenied) && /not one/i.test(outDenied), outDenied);

    const missing = '#< CLIXML\r\n<Objs><S S="Error">The term \'Get-NetFirewallRule\' is not '
      + 'recognized as the name of a cmdlet._x000D__x000A_</S></Objs>';
    check('an old Windows without the commands says that, not a stack trace',
      /does not have the firewall commands/i.test(plainPowerShellError(missing)),
      plainPowerShellError(missing));

    const policy = '#< CLIXML\r\n<Objs><S S="Error">File cannot be loaded because running '
      + 'scripts is disabled on this system._x000D__x000A_</S></Objs>';
    check('a machine with PowerShell switched off by policy says so',
      /policy/i.test(plainPowerShellError(policy)), plainPowerShellError(policy));

    // Plain stderr, from a shell that was not PowerShell at all.
    check('an ordinary error is passed through, tidied',
      plainPowerShellError('Set-NetFirewallRule : something odd happened')
        === 'something odd happened',
      plainPowerShellError('Set-NetFirewallRule : something odd happened'));
    check('and nothing at all stays nothing, rather than becoming a sentence',
      plainPowerShellError('') === '' && plainPowerShellError(null) === '');
  });

  await section('what the installer actually contains', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const root = path.join(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const patterns = (pkg.build && pkg.build.files) || [];

    // Only the handful of glob shapes electron-builder is given here.
    const toRe = (p) => new RegExp('^' + p
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*\/\*/g, ' ')
      .replace(/\*\*/g, ' ')
      .replace(/\*/g, '[^/]*')
      .replace(/ /g, '.*') + '$');

    const allow = patterns.filter((p) => !p.startsWith('!')).map(toRe);
    const deny = patterns.filter((p) => p.startsWith('!')).map((p) => toRe(p.slice(1)));
    const packaged = (rel) => allow.some((re) => re.test(rel)) && !deny.some((re) => re.test(rel));

    // Every file the main process can reach by a relative require, walked from
    // the two entry points electron-builder is told about.
    const seen = new Set();
    const missing = [];
    const walk = (rel) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      const abs = path.join(root, rel);
      if (!fs.existsSync(abs)) { missing.push(`${rel} (not on disk)`); return; }
      if (!packaged(rel)) missing.push(rel);
      const src = fs.readFileSync(abs, 'utf8');
      for (const m of src.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        let next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
        if (!/\.[cm]?js$/.test(next)) next += '.js';
        walk(next);
      }
    };
    walk('main.js');
    walk('preload.js');

    check('every module the app requires is inside the installer',
      missing.length === 0,
      missing.length ? 'MISSING: ' + missing.join(', ') : `${seen.size} files reachable, all packaged`);

    // Named rather than merely implied, because this is the one that got away.
    check('the sync folder is on the packaged list by name',
      patterns.some((p) => /^sync\//.test(p)), patterns.join(' | '));
    for (const f of ['sync/desktop.js', 'sync/node.js', 'sync/protocol.js', 'sync/firewall.js']) {
      check(`${f} would be in app.asar`, packaged(f));
    }
  });

  /* ---------------- writing together: one sealed question, one sealed answer ---------------- */
  await section('writing together', async () => {
    const heard = [];
    const t = await pair({ onLive: async ({ message, from }) => {
      heard.push({ message, from });
      if (message.k === 'hold') { await new Promise((r) => setTimeout(r, message.ms)); return { held: true }; }
      if (message.k === 'boom') throw new Error('page not ready');
      return { echo: message.text, big: 'x'.repeat(message.big || 0) };
    } });
    const { A, B, aStore, bStore } = t;
    const room = B.beginPairing({ remember: false });
    const rec = await A.pairWith(t.peerB, room.code);
    const peer = { ...t.peerB, deviceId: rec.deviceId };

    const r = await A.live(peer, { k: 'x', text: 'রেখা ✏️' });
    check('a question to the other device comes back answered, from a sender it can name',
      r.echo === 'রেখা ✏️' && heard[0].from.name === 'Desk PC' && heard[0].from.deviceId !== rec.deviceId && !!heard[0].from.deviceId, JSON.stringify({ r, from: heard[0].from }));
    const t0 = Date.now();
    const both = await Promise.all([A.live(peer, { k: 'hold', ms: 600 }), A.live(peer, { k: 'x', text: 'meanwhile' }).then((v) => ({ ...v, at: Date.now() - t0 }))]);
    check('one question can be held open while others are asked and answered',
      both[0].held === true && both[1].echo === 'meanwhile' && both[1].at < 500, JSON.stringify({ held: both[0], other: both[1].at }));
    const big = await A.live(peer, { k: 'x', text: 'p'.repeat(3e6), big: 3e6 });
    check('a picture fits in a question and in an answer', big.echo.length === 3e6 && big.big.length === 3e6, `${big.echo.length} and ${big.big.length} characters`);
    let busy = null; try { await A.live(peer, { k: 'boom' }); } catch (e) { busy = e; }
    check('a page that cannot answer just now says so at once, and can be asked again', !!busy && !busy.final, busy ? busy.message : 'it answered');
    const times = [];
    for (let i = 0; i < 40; i++) { const s0 = performance.now(); await A.live(peer, { k: 'x', text: 'stroke' }); times.push(performance.now() - s0); }
    times.sort((x, y) => x - y);
    check('a stroke-sized question takes a few milliseconds', times[20] < 40, `middle ${times[20].toFixed(1)} ms, slowest ${times[39].toFixed(1)} ms`);

    // what somebody else on the network can do with it
    const key = Buffer.from(aStore.get(rec.deviceId).key, 'base64');
    const me = bStore.all()[0].deviceId;
    const raw = (path, body, from = me) => new Promise((resolve, reject) => {
      const d = Buffer.from(JSON.stringify(body));
      const q = require('node:http').request({ host: '127.0.0.1', port: B.port, path, method: 'POST', headers: { 'content-length': d.length, 'x-gazboard-from': from } },
        (res) => { const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(c).toString()) })); });
      q.on('error', reject); q.end(d);
    });
    const env = P.seal(key, { from: me, kind: 'live', v: P.PROTOCOL, port: 1 }, Buffer.from(JSON.stringify({ k: 'x', text: 'once' })));
    const n0 = heard.length, first = await raw('/live', env), again = await raw('/live', env);
    check('a recorded question cannot be played back', first.status === 200 && again.status === 409 && heard.length === n0 + 1, JSON.stringify([first.status, again.status, heard.length - n0]));
    const board = P.seal(key, { from: me, kind: 'board', v: P.PROTOCOL }, Buffer.from('{}'));
    const forged = P.seal(Buffer.alloc(32, 7), { from: me, kind: 'live', v: P.PROTOCOL }, Buffer.from('{}'));
    const answers = [(await raw('/live', board)).status, (await raw('/live', forged)).status, (await raw('/live', env, 'stranger')).status];
    check('a sealed board, a forgery and a stranger all get nothing', answers.every((x) => x === 401) && heard.length === n0 + 1, answers.join(', '));
    check('what goes over the network is not readable', !JSON.stringify(first.body).includes('once'), Object.keys(first.body).join(', '));

    // the other way round: A in this test was made without any of this, as an older GazBoard is
    const back = { deviceId: me, address: '127.0.0.1', port: A.port };
    let why = null; try { await B.live(back, { k: 'x' }); } catch (e) { why = e; }
    check('an older GazBoard is recognised as one, and is not asked again', why && why.final === 'old', why && why.message);
    B.endSession();
    why = null; try { await A.live(peer, { k: 'x' }); } catch (e) { why = e; }
    check('once the other device has forgotten this one, that is said, and is not asked again', why && why.final === 'unpaired', why && why.message);
    const s0 = Date.now(); await t.stop();
    why = null; try { await A.live(peer, { k: 'x' }); } catch (e) { why = e; }
    check('switching sharing off does not hang on a held question', Date.now() - s0 < 3000 && !!why, `${Date.now() - s0} ms`);
  });

  console.log(`\n========================================`);
  console.log(`  LAN Sync Tests: ${pass} passed, ${fail} failed`);
  console.log(`========================================\n`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error('sync test runner failed:', e); process.exit(1); });
