'use strict';

const fs = require('node:fs');
const os = require('node:os');
const { createHash } = require('node:crypto');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createRequire } = require('node:module');
const { startOwnedXvfb } = require('./renderer-display.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const inspect = promisify(execFile);
const origin = 'http://homeassistant:8123';
// Playwright cannot attach while the page is loading, and Home Assistant may
// stay silent. So an attached Chromium starts on this local page, and the
// caller loads Home Assistant. The title says that it has loaded. It stays the
// first entry in the history, so a later "back" to it goes forward again.
const startPage = 'data:text/html,<script>' +
  "onpageshow=()=>{document.title='loaded';history.forward()}</script>";

function ownsCdpListener(pid, reader = fs) {
  try {
    const listeners = reader.readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1)
      .map(row => row.trim().split(/\s+/))
      .filter(row => row[1] === '0100007F:2406' && row[3] === '0A');
    if (listeners.length !== 1 || !/^\d+$/.test(listeners[0][9])) return false;
    const target = `socket:[${listeners[0][9]}]`;
    return reader.readdirSync(`/proc/${pid}/fd`).some(fd => {
      try { return reader.readlinkSync(`/proc/${pid}/fd/${fd}`) === target; }
      catch { return false; }
    });
  } catch {
    return false;
  }
}

function cdpReady() {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port: 9222, path: '/json/version',
      agent: false, timeout: 500 }, response => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

// Attaching during the page's first load misses its end, and then waits for it.
function startPageLoaded() {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port: 9222, path: '/json/list',
      agent: false, timeout: 500 }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('close', () => {
        try {
          resolve(JSON.parse(body).some(target => target.type === 'page' &&
            target.url === startPage && target.title === 'loaded'));
        } catch { resolve(false); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

// Home Assistant may be away when we attach. Give the addresses 3 s to agree,
// then accept ownership alone; showing or touching the page still needs both.
async function pinOriginalTarget(target, page, wait = delay, stillOwned = () => true) {
  let id, attached = false;
  for (let i = 0; i < 30; i++) {
    if (!stillOwned()) throw Error('target-owner');
    const { targetInfo } = await target.send('Target.getTargetInfo');
    if (targetInfo?.type !== 'page' || targetInfo.openerId) throw Error('target-shape');
    if (typeof targetInfo.targetId !== 'string' || !targetInfo.targetId ||
        (id && targetInfo.targetId !== id)) throw Error('target-id');
    id = targetInfo.targetId;
    attached = targetInfo.attached === true;
    if (attached && targetInfo.url === page.url() && stillOwned()) return id;
    if (i < 29) await wait(100);
  }
  if (!attached) throw Error('target-attached');
  if (!stillOwned()) throw Error('target-owner');
  return id;
}

// `verify` covers ownership and address. A cancel carries no position and can
// only end a touch, so ownership alone is enough for it.
function createOwnedTouch(target, verify, owned = verify) {
  if (typeof target?.send !== 'function' || typeof verify !== 'function' || typeof owned !== 'function')
    throw Error('owned touch rejected');
  return Object.freeze({
    async send(kind, x, y, current = () => true, handed = () => {}) {
      if (!['down', 'move', 'up'].includes(kind) ||
          !Number.isInteger(x) || !Number.isInteger(y) ||
          x < 0 || x >= 1280 || y < 0 || y >= 800 ||
          current() !== true || await verify() !== true || current() !== true)
        throw Error('owned touch rejected');
      const type = kind === 'down' ? 'touchStart' :
        kind === 'move' ? 'touchMove' : 'touchEnd';
      handed();
      await target.send('Input.dispatchTouchEvent', {
        type, touchPoints: kind === 'up' ? [] : [{ x, y, id: 1 }]
      });
    },
    // Interruption never turns a held contact into a release/tap.
    async cancel() {
      if (await owned() !== true) throw Error('owned touch rejected');
      await target.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    }
  });
}

// When process 1 ends, Linux ends every other process in its container. So as
// process 1 and still alone, no Chromium from an earlier run can be left.
function soleProcess() {
  return process.pid === 1 &&
    fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).join() === '1';
}

// Chromium's own links in a profile whose lock we take over. Check all of them
// before removing any, never follow one or signal the process number it names.
function removeSingletons(profile) {
  const links = ['SingletonLock', 'SingletonSocket', 'SingletonCookie']
    .map(name => `${profile}/${name}`)
    .filter(name => {
      const stat = fs.lstatSync(name, { throwIfNoEntry: false });
      if (stat && (!stat.isSymbolicLink() || stat.uid !== process.geteuid()))
        throw Error('panel profile rejected');
      return stat;
    });
  if (links[0]?.endsWith('/SingletonLock')) {
    const owner = /^(.+)-\d+$/.exec(fs.readlinkSync(links[0]))?.[1];
    if (!owner || owner !== os.hostname()) throw Error('panel profile rejected');
  }
  for (const name of links) fs.unlinkSync(name);
}

// The caller supplies the dedicated panel binding, not a browser path or a
// login assertion. Authentication and non-admin status still need page proof.
function reservePanelProfile(userId) {
  if (typeof userId !== 'string' || !/^[0-9a-f]{32}$/.test(userId))
    throw Error('panel profile rejected');
  const root = '/data/guition-panel-profile';
  const profile = `${root}/chromium`;
  const lock = `${root}/in-use`;
  const held = [];
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  function pin(name) {
    const fd = fs.openSync(name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    held.push(fd);
    const initial = fs.fstatSync(fd, { bigint: true });
    const check = () => {
      const current = fs.lstatSync(name, { bigint: true });
      if (!current.isDirectory() || current.dev !== initial.dev || current.ino !== initial.ino ||
          current.uid !== BigInt(process.geteuid()) ||
          (name === '/data' ? (current.mode & 0o022n) !== 0n :
            current.mode !== 0o40700n || current.gid !== BigInt(process.getegid())))
        throw Error('panel profile rejected');
    };
    check();
    return { check, ino: initial.ino };
  }
  function releaseDescriptors() {
    for (const fd of held) fs.closeSync(fd);
  }
  try {
    const data = pin('/data');
    let fresh = false;
    try {
      fs.mkdirSync(root, { mode: 0o700 });
      fresh = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const store = pin(root);
    if (fresh) fs.mkdirSync(profile, { mode: 0o700 });
    const chromium = pin(profile);
    // Outside Chromium's tree: never inspect browser files or adopt unmarked
    // storage. A different binding or a replaced directory has no matching seal.
    const digest = createHash('sha256').update(`${userId}:${store.ino}:${chromium.ino}`).digest('hex');
    const marker = `${root}/owner-${digest}`;
    if (fresh) fs.mkdirSync(marker, { mode: 0o700 });
    const owner = pin(marker);
    let leftover = false;
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
    } catch (error) {
      // Reclaim a lock only with proof that nothing can still use the profile.
      if (error.code !== 'EEXIST' || !soleProcess()) throw error;
      leftover = true;
    }
    const lease = pin(lock);
    if (leftover) {
      if (fs.readdirSync(lock).length) throw Error('panel profile rejected');
      chromium.check();
      removeSingletons(profile);
    }
    function checkLease() {
      data.check();
      store.check();
      lease.check();
    }
    return {
      profile,
      verify() {
        checkLease();
        chromium.check();
        owner.check();
      },
      // On uncertain shutdown drop descriptors but leave the reservation in place.
      abandon: releaseDescriptors,
      release() {
        try {
          checkLease();
          fs.rmdirSync(lock);
        } finally {
          releaseDescriptors();
        }
      }
    };
  } catch (error) {
    releaseDescriptors();
    throw error;
  }
}

// The optional page is attached only after the new browser owns the CDP listener.
// `signal` cancels startup only: everything started is closed, and that is not
// a loss. Afterwards the owner calls close(), which settles within 11.6 s.
async function startOwnedKiosk({ directory, profile, persistentPanelUserId, onLoss, signal, attach = false,
  chromiumExecutable = '/usr/bin/chromium', windowManagerExecutable = '/usr/bin/openbox' }) {
  if (typeof onLoss !== 'function') throw Error('kiosk loss callback required');
  let display, child, settled, wm, wmSettled, closePromise, browser, target;
  let stopping = false, lost = false, disposableCreated = false, reservation;
  let startupStage = 'existing-cdp', cancelled = false, cancel;
  const cancellation = new Promise((_, reject) => { cancel = reject; });
  cancellation.catch(() => {});
  const abort = () => { cancelled = true; cancel(Error('kiosk startup cancelled')); };
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  // Every startup wait ends at once on a cancellation.
  async function during(operation) {
    const value = await Promise.race([operation, cancellation]);
    if (cancelled) await cancellation;
    return value;
  }
  const loss = error => {
    if (stopping || lost || cancelled) return;
    lost = true;
    try { onLoss(error); } catch { /* Loss stays latched. */ }
    queueMicrotask(() => { close().catch(() => {}); });
  };
  function signalGroup(owner, signal) {
    if (!owner?.pid) return;
    try { process.kill(-owner.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  // At most 1.2 s for TERM and 1 s for KILL. True once the process is gone.
  async function stopChild(owner, done) {
    if (!owner) return true;
    signalGroup(owner, 'SIGTERM');
    await bounded(done, 1200);
    signalGroup(owner, 'SIGKILL');
    return bounded(done.then(() => true), 1000);
  }
  async function bounded(operation, ms) {
    let timer;
    try {
      return await Promise.race([operation, new Promise(resolve => {
        timer = setTimeout(() => resolve(false), ms);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function stopPersistentBrowser() {
    // Playwright's close on a CDP attachment disconnects the client. Request
    // Chromium's own shutdown while the connection and display are still live.
    let requesting = true;
    const orderly = async () => {
      if (!browser) return false;
      const session = await browser.newBrowserCDPSession();
      if (!requesting || !ownsCdpListener(child.pid)) return false;
      await session.send('Browser.close');
      return settled;
    };
    const clean = await bounded(orderly().catch(() => false), 5000);
    requesting = false;
    if (clean) return { clean: true, gone: true };
    // A group TERM can yield exit zero with the profile still in use.
    // Fallback reaps the process, but cannot certify a reusable profile.
    const running = () => child.exitCode == null && child.signalCode == null;
    if (running()) {
      signalGroup(child, 'SIGTERM');
      await bounded(settled, 1200);
      if (running()) {
        signalGroup(child, 'SIGKILL');
        await bounded(settled, 1000);
      }
    }
    return { clean: false, gone: !running() };
  }
  function close() {
    if (!closePromise) closePromise = (async () => {
      stopping = true;
      let clean = false, gone = false, others = true;
      // One survivor must not keep the next owner from being closed.
      try {
        if (reservation && attach && child?.pid) {
          ({ clean, gone } = await stopPersistentBrowser());
        } else {
          await bounded((async () => {
            try { await target?.detach(); } catch { /* Browser shutdown owns the target. */ }
            try { await browser?.close(); } catch { /* Browser shutdown owns the connection. */ }
          })(), 5000);
          clean = gone = await stopChild(child, settled);
        }
      } catch { /* Not confirmed: the lock stays. */ }
      try { if (!await stopChild(wm, wmSettled)) others = false; }
      catch { others = false; }
      try { await display?.close(); }
      catch { others = false; }
      if (clean) reservation?.release();
      else reservation?.abandon();
      if (!gone || (!clean && !lost && !cancelled)) throw Error('chromium shutdown rejected');
      if (!others) throw Error('kiosk shutdown rejected');
    })();
    return closePromise;
  }
  try {
    if (await during(cdpReady())) throw Error('kiosk startup rejected');
    // Settle who owns the profile before anything is started.
    startupStage = 'profile';
    if (persistentPanelUserId !== undefined) {
      if (profile !== undefined) throw Error('panel profile rejected');
      reservation = reservePanelProfile(persistentPanelUserId);
      profile = reservation.profile;
    } else {
      fs.mkdirSync(profile, { mode: 0o700 });
      disposableCreated = true;
    }
    startupStage = 'display';
    // Not raced: it ends its own start on the same signal, then settles.
    display = await startOwnedXvfb({ directory, onLoss: error => loss(error), signal });
    if (cancelled || lost || stopping) throw Error('kiosk startup rejected');
    const env = { PATH: '/usr/bin:/bin', HOME: '/tmp', DISPLAY: display.display,
      XAUTHORITY: display.authority, LANG: 'C.UTF-8' };
    startupStage = 'window-manager';
    wm = spawn(windowManagerExecutable, [], { detached: true, env, stdio: 'ignore' });
    wmSettled = new Promise(resolve => {
      wm.once('error', error => { loss(error); resolve(); });
      wm.once('close', (code, signal) => {
        loss(Error(`window manager stopped: ${code ?? signal}`));
        resolve();
      });
    });
    let wmReady = false;
    for (let i = 0; i < 50 && !lost && !display.loss(); i++) {
      try {
        const { stdout } = await during(inspect('/usr/bin/xprop',
          ['-root', '_NET_SUPPORTING_WM_CHECK'], { env, timeout: 500, maxBuffer: 4096 }));
        if (/_NET_SUPPORTING_WM_CHECK\(WINDOW\): window id # 0x[0-9a-f]+/.test(stdout)) {
          wmReady = true; break;
        }
      } catch { /* Wait for this owned window manager. */ }
      await during(delay(100));
    }
    if (!wmReady || lost || stopping) throw Error('window manager startup rejected');
    startupStage = 'profile';
    reservation?.verify();
    startupStage = 'chromium-spawn';
    child = spawn(chromiumExecutable, [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-infobars',
      '--disable-session-crashed-bubble',
      // Without the second one, a wide swipe goes back or forward in the history.
      '--disable-features=TranslateUI,OverscrollHistoryNavigation',
      '--disable-background-networking', '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-breakpad', '--disable-component-update', '--disable-ipc-flooding-protection',
      '--disable-prompt-on-repost', '--disable-sync', '--disable-default-apps',
      '--disable-extensions', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9222',
      `--user-data-dir=${profile}`, '--kiosk', '--start-maximized',
      '--touch-events=enabled', '--force-prefers-reduced-motion',
      '--window-size=1280,800', `--app=${attach ? startPage : origin}`
    ], {
      detached: true,
      env,
      stdio: 'ignore'
    });
    settled = new Promise(resolve => {
      child.once('error', error => { loss(error); resolve(false); });
      child.once('close', (code, signal) => {
        loss(Error(`kiosk stopped: ${code ?? signal}`));
        resolve(code === 0 && !signal);
      });
    });
    let ready = false;
    let cdpSeen = false;
    startupStage = 'chromium-cdp';
    for (let i = 0; i < 150 && !lost && !display.loss(); i++) {
      if (await during(cdpReady())) cdpSeen = true;
      if (cdpSeen && ownsCdpListener(child.pid) && !lost && !display.loss()) {
        ready = true; break;
      }
      await during(delay(100));
    }
    if (cdpSeen && !ready) startupStage = 'listener-owner';
    if (!ready) throw Error('kiosk startup rejected');
    let original;
    if (attach) {
      startupStage = 'start-page';
      for (let i = 0; !await during(startPageLoaded()); i++) {
        if (i === 100 || lost || display.loss()) throw Error('kiosk startup rejected');
        await during(delay(100));
      }
      startupStage = 'playwright-module';
      const chromium = createRequire('/app/browser_ctl.js')('playwright-core').chromium;
      startupStage = 'cdp-connect';
      browser = await during(chromium.connectOverCDP('http://127.0.0.1:9222'));
      startupStage = 'target-count';
      if (!ownsCdpListener(child.pid) || browser.contexts().length !== 1 ||
          browser.contexts()[0].pages().length !== 1) throw Error('kiosk startup rejected');
      const page = browser.contexts()[0].pages()[0];
      startupStage = 'target-join';
      target = await during(browser.contexts()[0].newCDPSession(page));
      startupStage = 'target-identity';
      const held = () => !lost && !stopping && ownsCdpListener(child.pid) &&
        browser.contexts().length === 1 && browser.contexts()[0].pages().length === 1 &&
        browser.contexts()[0].pages()[0] === page;
      const id = await during(pinOriginalTarget(target, page, delay, () => !cancelled && held()));
      const inspectTarget = async address => {
        const { targetInfo: current } = await target.send('Target.getTargetInfo');
        return held() && current.targetId === id &&
          current.type === 'page' && current.attached === true && !current.openerId &&
          (!address || current.url === page.url());
      };
      const verify = () => inspectTarget(true);
      const owned = () => inspectTarget(false).catch(() => false);
      const touch = createOwnedTouch(target, verify, owned);
      original = Object.freeze({ page, verify, owned, touch: touch.send, touchCancel: touch.cancel });
    }
    if (cancelled) throw Error('kiosk startup rejected');
    return Object.freeze({ display, pid: child.pid, wmPid: wm.pid, profile,
      original, loss: () => lost || display.loss(),
      close });
  } catch (error) {
    if (cancelled) startupStage = 'cancelled';
    if (startupStage === 'target-identity' &&
        /^target-(owner|shape|id|url|attached)$/.test(error?.message))
      startupStage = error.message;
    if (!lost) loss(Error('kiosk startup rejected'));
    try {
      await close();
      if (error?.message === 'display shutdown rejected') throw error;
      if (disposableCreated && fs.readdirSync(profile).length === 0) fs.rmdirSync(profile);
    } catch {
      throw Error('kiosk startup rejected:cleanup');
    }
    throw Error('kiosk startup rejected:' + startupStage);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

module.exports = Object.freeze({ startOwnedKiosk, ownsCdpListener, pinOriginalTarget,
  createOwnedTouch });
