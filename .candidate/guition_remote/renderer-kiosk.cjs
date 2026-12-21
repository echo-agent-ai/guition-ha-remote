'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createRequire } = require('node:module');
const { startOwnedXvfb } = require('./renderer-display.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const inspect = promisify(execFile);
const origin = 'http://homeassistant:8123';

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
  throw Error(attached ? 'target-url' : 'target-attached');
}

function createOwnedTouch(target, verify) {
  if (typeof target?.send !== 'function' || typeof verify !== 'function')
    throw Error('owned touch rejected');
  return Object.freeze({
    async send(kind, x, y, current = () => true) {
      if (!['down', 'move', 'up'].includes(kind) ||
          !Number.isInteger(x) || !Number.isInteger(y) ||
          x < 0 || x >= 1280 || y < 0 || y >= 800 ||
          current() !== true || await verify() !== true || current() !== true)
        throw Error('owned touch rejected');
      const type = kind === 'down' ? 'touchStart' :
        kind === 'move' ? 'touchMove' : 'touchEnd';
      await target.send('Input.dispatchTouchEvent', {
        type, touchPoints: kind === 'up' ? [] : [{ x, y, id: 1 }]
      });
    },
    // Interruption never turns a held contact into a release/tap.
    async cancel() {
      if (await verify() !== true) throw Error('owned touch rejected');
      await target.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    }
  });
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
    // Never reclaim an uncertain lock after a crash.
    fs.mkdirSync(lock, { mode: 0o700 });
    const lease = pin(lock);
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
async function startOwnedKiosk({ directory, profile, persistentPanelUserId, onLoss, attach = false,
  chromiumExecutable = '/usr/bin/chromium', windowManagerExecutable = '/usr/bin/openbox' }) {
  if (typeof onLoss !== 'function') throw Error('kiosk loss callback required');
  let display, child, settled, wm, wmSettled, closePromise, browser, target;
  let stopping = false, lost = false, disposableCreated = false, reservation;
  let startupStage = 'existing-cdp';
  const loss = error => {
    if (stopping || lost) return;
    lost = true;
    try { onLoss(error); } catch { /* Loss stays latched. */ }
    queueMicrotask(() => { close().catch(() => {}); });
  };
  function signalGroup(owner, signal) {
    if (!owner?.pid) return;
    try { process.kill(-owner.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  async function stopChild(owner, done) {
    if (!owner) return;
    signalGroup(owner, 'SIGTERM');
    await Promise.race([done, delay(1200)]);
    signalGroup(owner, 'SIGKILL');
    await done;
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
    if (clean) return true;
    // A group TERM can yield exit zero with the profile still in use.
    // Fallback reaps the process, but cannot certify a reusable profile.
    if (child.exitCode == null && child.signalCode == null) {
      signalGroup(child, 'SIGTERM');
      await bounded(settled, 1200);
      if (child.exitCode == null && child.signalCode == null) {
        signalGroup(child, 'SIGKILL');
        await bounded(settled, 1200);
      }
    }
    return false;
  }
  function close() {
    if (!closePromise) closePromise = (async () => {
      stopping = true;
      let clean = true;
      if (reservation && attach && child?.pid) {
        clean = await stopPersistentBrowser();
      } else {
        try { await target?.detach(); } catch { /* Browser shutdown owns the target. */ }
        try { await browser?.close(); } catch { /* Browser shutdown owns the connection. */ }
        await stopChild(child, settled);
      }
      await stopChild(wm, wmSettled);
      await display?.close();
      if (!clean) {
        reservation.abandon();
        if (!lost) throw Error('chromium shutdown rejected');
        return;
      }
      reservation?.release();
    })();
    return closePromise;
  }
  try {
    if (await cdpReady()) throw Error('kiosk startup rejected');
    startupStage = 'display';
    display = await startOwnedXvfb({ directory, onLoss: error => loss(error) });
    startupStage = 'profile';
    if (lost || stopping) throw Error('kiosk startup rejected');
    if (persistentPanelUserId !== undefined) {
      if (profile !== undefined) throw Error('panel profile rejected');
      reservation = reservePanelProfile(persistentPanelUserId);
      profile = reservation.profile;
    } else {
      fs.mkdirSync(profile, { mode: 0o700 });
      disposableCreated = true;
    }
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
        const { stdout } = await inspect('/usr/bin/xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'],
          { env, timeout: 500, maxBuffer: 4096 });
        if (/_NET_SUPPORTING_WM_CHECK\(WINDOW\): window id # 0x[0-9a-f]+/.test(stdout)) {
          wmReady = true; break;
        }
      } catch { /* Wait for this owned window manager. */ }
      await delay(100);
    }
    if (!wmReady || lost || stopping) throw Error('window manager startup rejected');
    startupStage = 'profile';
    reservation?.verify();
    startupStage = 'chromium-spawn';
    child = spawn(chromiumExecutable, [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-infobars',
      '--disable-session-crashed-bubble', '--disable-features=TranslateUI',
      '--disable-background-networking', '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
      '--disable-breakpad', '--disable-component-update', '--disable-ipc-flooding-protection',
      '--disable-prompt-on-repost', '--disable-sync', '--disable-default-apps',
      '--disable-extensions', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9222',
      `--user-data-dir=${profile}`, '--kiosk', '--start-maximized',
      '--touch-events=enabled', '--force-prefers-reduced-motion',
      '--window-size=1280,800', `--app=${origin}`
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
      if (await cdpReady()) cdpSeen = true;
      if (cdpSeen && ownsCdpListener(child.pid) && !lost && !display.loss()) {
        ready = true; break;
      }
      await delay(100);
    }
    if (cdpSeen && !ready) startupStage = 'listener-owner';
    if (!ready) throw Error('kiosk startup rejected');
    let original;
    if (attach) {
      startupStage = 'playwright-module';
      const chromium = createRequire('/app/browser_ctl.js')('playwright-core').chromium;
      startupStage = 'cdp-connect';
      browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
      startupStage = 'target-count';
      if (!ownsCdpListener(child.pid) || browser.contexts().length !== 1 ||
          browser.contexts()[0].pages().length !== 1) throw Error('kiosk startup rejected');
      const page = browser.contexts()[0].pages()[0];
      startupStage = 'target-join';
      target = await browser.contexts()[0].newCDPSession(page);
      startupStage = 'target-identity';
      const id = await pinOriginalTarget(target, page, delay, () =>
        !lost && !stopping && ownsCdpListener(child.pid) &&
        browser.contexts().length === 1 && browser.contexts()[0].pages().length === 1 &&
        browser.contexts()[0].pages()[0] === page);
      const verify = async () => {
        const { targetInfo: current } = await target.send('Target.getTargetInfo');
        return !lost && !stopping && ownsCdpListener(child.pid) &&
          browser.contexts().length === 1 && browser.contexts()[0].pages().length === 1 &&
          browser.contexts()[0].pages()[0] === page && current.targetId === id &&
          current.type === 'page' && current.attached === true && !current.openerId &&
          current.url === page.url();
      };
      const touch = createOwnedTouch(target, verify);
      original = Object.freeze({ page, verify, touch: touch.send, touchCancel: touch.cancel });
    }
    return Object.freeze({ display, pid: child.pid, wmPid: wm.pid, profile,
      original, loss: () => lost || display.loss(),
      close });
  } catch (error) {
    if (startupStage === 'target-identity' &&
        /^target-(owner|shape|id|url|attached)$/.test(error?.message))
      startupStage = error.message;
    if (!lost) loss(Error('kiosk startup rejected'));
    try {
      await close();
      if (disposableCreated && fs.readdirSync(profile).length === 0) fs.rmdirSync(profile);
    } catch {
      throw Error('kiosk startup rejected:cleanup');
    }
    throw Error('kiosk startup rejected:' + startupStage);
  }
}

module.exports = Object.freeze({ startOwnedKiosk, ownsCdpListener, pinOriginalTarget,
  createOwnedTouch });
