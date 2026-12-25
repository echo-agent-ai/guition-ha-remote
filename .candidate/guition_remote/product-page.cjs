'use strict';

const { install, evaluations, validateResult, trackOutlet } = require('./ha-page.cjs');
const { productRoute } = require('./gateway-native.cjs');
const { performance } = require('node:perf_hooks');

const rejected = () => Error('product page rejected');
const delay = () => new Promise(resolve => setTimeout(resolve, 100));

// Runs in each main document, including the already open startup page.
function singleWindow() {
  window.open = () => null;
  window.addEventListener('click', event => {
    const link = event.composedPath().find(node => node?.href && node.target);
    if (link && !['_self', '_top', '_parent'].includes(link.target.toLowerCase()))
      event.preventDefault();
  }, true);
}

// The simplest question there is. Chromium's own error page answers it too.
const alive = () => true;

// Runs in the page after a check failed. Only this verdict leaves it: a wrong
// account must stop the App, while anything unfinished is tried again.
async function accountState(userId) {
  try {
    const hass = document.querySelector('home-assistant')?.hass;
    const right = user => user.id === userId && user.is_admin === false && user.is_owner === false;
    if (!hass?.user) return 'unknown';
    if (!right(hass.user)) return 'wrong';
    const user = await Promise.race([hass.callWS({ type: 'auth/current_user' }),
      new Promise(resolve => window.setTimeout?.(resolve, 2000))]);
    return !user ? 'unknown' : right(user) ? 'right' : 'wrong';
  } catch { return 'unknown'; }
}

function createProductPage({ original, binding, origin, startPath, beforeReload = async () => {},
  onLoss = () => {}, onSuspend = () => {}, onReady = () => {} }) {
  const { page } = original ?? {};
  const navigation = startPath !== undefined;
  const startUrl = origin + binding.dashboard_path;
  if (origin !== 'http://homeassistant:8123' || typeof original?.verify !== 'function' ||
      typeof page?.evaluateHandle !== 'function' || typeof page?.evaluate !== 'function' ||
      typeof page?.on !== 'function' || typeof page?.off !== 'function' ||
      typeof page?.url !== 'function' || (navigation && startPath !== binding.dashboard_path) ||
      ![onLoss, onReady, onSuspend, beforeReload].every(fn => typeof fn === 'function')) throw rejected();

  let started = false, admitted = false, closed = false, lost = false, loading = false;
  let scan, seekUntil, session, context, mainId, setup, checking, closing, cleanupFailed;
  let epoch = null, candidate, generation = 0, cleanup = Promise.resolve();
  let pendingDeparture, outlet, newDocument = true, documents = 0;
  // App only. One 30 s limit runs while the page is not verified, outside every
  // check. When it ends the page is loaded again, with growing pauses between.
  let limit, pause, retry = 50, attempts = 0, attempt = 0, committed = true, arrived = true, lastUrl = startUrl;
  let signIns = 0, authBlocked = 0, wrong = false;
  let pulse, silence, question = 0, answered = false, asked = true, unanswered = 0;
  const listeners = new Set();
  const active = () => !closed && !lost;

  function invalidate() {
    generation++;
    epoch = null;
    const old = candidate;
    candidate = undefined;
    if (old) cleanup = cleanup.then(async () => {
      let handle;
      try {
        handle = await old.handle;
        // A committed reload destroys the old execution context and its hooks.
        if (old.outlet) await old.outlet.evaluate(g => g.stop());
        await handle.evaluate(evaluations.close);
      } catch (error) {
        if (!/Execution context was destroyed|Cannot find context|JSHandle is disposed/.test(error.message))
          throw error;
        // Gone with its document. Release nothing by number: Chromium numbers
        // its objects from 1 again in a page from its back/forward cache, so
        // the old number can be a new object there. The monitor may never end.
        return;
      }
      await old.monitor;
      await handle.dispose();
    }).catch(() => {
      cleanupFailed = true;
      fault();
    });
    for (const listener of listeners) listener();
    listeners.clear();
  }
  function quiet() {
    for (const timer of [scan, limit, pause, pulse, silence]) clearTimeout(timer);
  }
  function fault(reason) {
    if (!active()) return;
    lost = true;
    quiet();
    invalidate();
    onLoss(reason);
  }
  function schedule() {
    clearTimeout(scan);
    if (!active() || epoch || loading || checking) return;
    if (!admitted && (!started || (!navigation && performance.now() >= seekUntil))) return;
    scan = setTimeout(() => {
      if (!admitted && page.url() !== startUrl) return schedule();
      if (pendingDeparture === page.url()) return schedule();
      check().catch(() => {});
    }, navigation ? retry : 50);
  }
  function suspend(reason) {
    if (!active()) return;
    if (!navigation) return fault();
    const notify = !!epoch;
    invalidate();
    // Several pauses may pass before the next proof, but only one limit runs.
    if ((started || admitted) && !limit && !pause) limit = setTimeout(expired, 30000);
    if (notify) onSuspend(reason);
    schedule();
  }
  function verified() {
    clearTimeout(limit);
    clearTimeout(pause);
    limit = pause = undefined;
    attempts = signIns = unanswered = authBlocked = 0;
    wrong = false;
    retry = 50;
    if (!pulse && !silence) ask();
  }
  // One question at a time, also when no panel is connected.
  function ask() {
    clearTimeout(pulse);
    clearTimeout(silence);
    pulse = undefined;
    if (!active()) return;
    const id = ++question;
    silence = setTimeout(() => {
      if (!epoch) return;
      // The limit started when the page went silent, so it has ended as well.
      suspend('page');
      expired();
    }, 30000);
    const done = ok => {
      if (id !== question || !active()) return;
      clearTimeout(silence);
      silence = undefined;
      if (ok) answered = true;
      pulse = setTimeout(ask, ok ? 5000 : 1000);
    };
    Promise.resolve().then(() => page.evaluate(alive)).then(() => done(true), () => done(false));
  }
  function expired() {
    clearTimeout(limit);
    limit = undefined;
    if (!active() || epoch) return;
    if (wrong) return fault('account');
    // Count only a loaded page that stayed silent for the whole period, or an
    // attempt that never got as far as the load because Chromium was silent.
    unanswered = !attempts || (answered && asked) ? 0 : unanswered + 1;
    if (unanswered >= 3) return fault('page-unanswered');
    signIns = 0;
    again();
  }
  // At once the first time, then after 1, 2, 4, 8, 16 and 30 seconds.
  function again() {
    clearTimeout(limit);
    clearTimeout(pause);
    limit = pause = undefined;
    if (!attempts) return void renew();
    pause = setTimeout(() => {
      pause = undefined;
      void renew();
    }, Math.min(30, 2 ** (attempts - 1)) * 1000);
    schedule();
  }
  function signInPage() {
    if (!active() || pause) return;
    loading = false;
    unanswered = 0;
    if (attempts && ++signIns >= 3) return fault('sign-in');
    again();
  }
  async function renew() {
    if (!active()) return;
    const id = ++attempt, url = lastUrl;
    attempts++;
    // Unverified first: nothing the old check still reports can matter now.
    committed = arrived = answered = asked = false;
    clearTimeout(limit);
    clearTimeout(pause);
    pause = undefined;
    limit = setTimeout(expired, 30000);
    // Ask from the start: Home Assistant may accept the load and never answer,
    // while Chromium itself is fine. Any answer in this period counts.
    ask();
    const notify = !!epoch;
    invalidate();
    checking = undefined;
    loading = true;
    if (notify) onSuspend('page');
    const mine = () => active() && id === attempt;
    try {
      if (await (original.owned ?? original.verify).call(original) !== true) {
        if (mine()) fault('renderer');
        return;
      }
      await beforeReload();
      if (!mine()) return;
      await prepared();
      if (!mine()) return;
      asked = true;
      const options = { waitUntil: 'commit', timeout: 0 };
      // Going to the same address with a fragment would keep the old document.
      const here = page.url().split('#')[0] === url.split('#')[0];
      await (here ? page.reload(options) : page.goto(url, options));
      if (!mine()) return;
      committed = true;
      if (authBlocked === id) return signInPage();
      ask();
    } catch (error) {
      if (!mine()) return;
      if (/interrupted by another navigation/.test(error?.message)) {
        committed = true;
        return;
      }
      loading = false;
      if (authBlocked === id) return signInPage();
      signIns = 0;
      // All that Playwright says when Home Assistant refuses, breaks off or
      // sends something that is not a page. Go straight to the pause: the
      // error page can only say so again for the rest of the 30 seconds.
      if (/net::ERR_|Download is starting/.test(error?.message)) unanswered = 0;
      // Anything else is about the page itself: a later reload of one that
      // hangs fails at once. Count it when the 30 seconds end, even if the
      // page answers. Only a first failed setup is tried again at once.
      else if (asked || attempts > 1) {
        asked = false;
        return;
      } else unanswered = 1;
      again();
    }
  }
  async function judge() {
    const version = generation;
    let state = 'unknown';
    try { state = await page.evaluate(accountState, binding.user_id); } catch { /* Not finished. */ }
    if (!active() || epoch || generation !== version) return;
    wrong = state === 'wrong';
    // Before the first proof this may still be someone else signing out.
    if (wrong && admitted) fault('account');
  }
  function refused() {
    suspend('page');
    retry = 500;
    void judge();
  }
  // Home Assistant or the page did not answer, while it still looks healthy.
  function overdue() {
    suspend('page');
    expired();
  }
  // The page gave no usable answer. A page change reports itself within a
  // moment. If nothing does, never trust this proof again: nobody else would
  // notice, and every new connection would be refused on it.
  async function distrust(version, act = refused) {
    const trusted = () => active() && generation === version;
    for (let i = 0; i < 10 && trusted(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    if (!trusted()) return;
    suspend('refused');
    act();
  }
  function current(token) {
    if (!token || token !== epoch || !active()) return false;
    if (original.page !== page || page.url() !== token.url) {
      suspend('navigation');
      return false;
    }
    return true;
  }
  function depart(token) {
    if (!navigation || !active() || !token || token !== epoch) return;
    pendingDeparture = token.url;
    suspend('navigation');
  }
  function navigated(frame) {
    if (!navigation) {
      if (epoch || checking) fault();
      return;
    }
    if (frame !== page.mainFrame()) return;
    arrived = true;
    // The hint is about this address only. Anywhere else, even briefly, ends it.
    if (pendingDeparture !== undefined && page.url() !== pendingDeparture) pendingDeparture = undefined;
    if (candidate && page.url() !== candidate.url) suspend('navigation');
    else if (!candidate) schedule();
  }
  function loaded() {
    // During our own reload this can still come from the document it replaces.
    if (!arrived) return;
    if (loading) {
      pendingDeparture = undefined;
      newDocument = true;
    }
    loading = false;
    retry = 50;
    schedule();
  }
  function popup(other) {
    if (other !== page) {
      fault();
      other.close().catch(() => {});
    }
  }
  function paused({ requestId, frameId, request }) {
    const main = frameId === mainId;
    const allow = active() && (!main || productRoute(request.url));
    if (main && active()) {
      loading = true;
      retry = 50;
      suspend('document');
    }
    session.send(allow && active() ? 'Fetch.continueRequest' : 'Fetch.failRequest',
      allow && active() ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(error => {
      // Overtaken by the next one: Chromium has dropped it, so nothing loads.
      if (!/Invalid InterceptionId/.test(error?.message)) fault();
    });
    if (!main || allow || !active()) return;
    if (!navigation || !signInAddress(request.url)) return fault('forbidden-address');
    authBlocked = attempt;
    if (committed) signInPage();
  }
  function signInAddress(url) {
    try {
      const target = new URL(url);
      return target.origin === origin && !target.username && !target.password &&
        /^\/auth(?:\/|$)/i.test(decodeURIComponent(target.pathname));
    } catch { return false; }
  }
  // A reload can interrupt this. Undo it then: a stored failure, or half of
  // the listeners, would block every later check.
  function prepared() {
    return setup ??= intercept().catch(async error => {
      setup = undefined;
      const old = session;
      session = undefined;
      context?.off('page', popup);
      old?.off('Fetch.requestPaused', paused);
      await old?.detach().catch(() => {});
      throw error;
    });
  }
  async function intercept() {
    context = page.context();
    context.on('page', popup);
    session = await context.newCDPSession(page);
    if (!active()) return;
    mainId = (await session.send('Page.getFrameTree')).frameTree.frame.id;
    if (!mainId || !active()) throw rejected();
    session.on('Fetch.requestPaused', paused);
    // Playwright route() only sees the first URL of a redirected request.
    await session.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    if (!active()) return;
    await page.addInitScript(singleWindow);
    if (active()) await page.evaluate(singleWindow);
  }
  page.on('framenavigated', navigated);
  const gone = () => fault('renderer');
  page.on('close', gone);
  page.on('crash', gone);
  page.on('load', loaded);
  // The App lets the full check decide. A dead image can hold back load.
  if (navigation) page.on('domcontentloaded', loaded);

  function start() {
    if (started || !active()) throw rejected();
    started = true;
    seekUntil = performance.now() + 15 * 60 * 1000;
    if (navigation) {
      if (page.url() !== startUrl) return void renew();
      limit = setTimeout(expired, 30000);
      ask();
    }
    schedule();
  }
  async function noLogin(version) {
    if (navigation && await page.locator(
      'ha-store-auth-card:visible, ha-authorize:visible, input[type="password"]:visible'
    ).count()) {
      if (generation === version) {
        suspend('page');
        signInPage();
      }
      throw rejected();
    }
  }
  async function prove(token, version) {
    const url = token?.url ?? page.url();
    const route = productRoute(url);
    const deadline = performance.now() + 30000;
    function guard() {
      if (!active() || generation !== version || loading || original.page !== page ||
          performance.now() >= deadline) throw rejected();
      if (page.url() !== url) {
        suspend('navigation');
        throw rejected();
      }
    }
    async function verify() {
      guard();
      // This is about the browser, so never Home Assistant leaving.
      let own;
      try { own = await original.verify(); } catch { /* As false. */ }
      if (own !== true) throw Object.assign(rejected(), { browser: true });
      guard();
    }
    if (!route || (!admitted && url !== startUrl)) throw rejected();
    if (navigation) await prepared();
    await cleanup;
    await verify();
    if (!token) {
      while (!await page.evaluate(recovering => {
        const hass = document.querySelector('home-assistant')?.hass;
        return !!hass?.connection?.socket && (!recovering ||
          (document.visibilityState === 'visible' && document.readyState !== 'loading' &&
           hass.connected && hass.connection.connected && hass.connection.socket.readyState === 1));
      }, admitted)) {
        guard();
        await delay();
        guard();
      }
      guard();
      candidate = { url, handle: page.evaluateHandle(install,
        { userId: binding.user_id, expectedUrl: url, navigation }) };
      const handle = await candidate.handle;
      guard();
      candidate.monitor = handle.evaluate(evaluations.monitor).then(result => {
        if (generation !== version) return;
        if (result === 'transition') suspend('page');
        else if (navigation) {
          suspend('refused');
          refused();
        } else fault();
      }, () => {
        if (generation !== version) return;
        newDocument = true;
        suspend('document');
      });
      if (await handle.evaluate(evaluations.active) !== true) throw rejected();
    }
    guard();
    const handle = await candidate.handle;
    for (;;) {
      guard();
      const status = await handle.evaluate(evaluations.presentation);
      guard();
      if (status === 'absent') break;
      if (status !== 'present') throw rejected();
      await delay();
    }
    for (const probe of ['snapshot1', 'user', 'snapshot2']) {
      guard();
      const result = await handle.evaluate(evaluations.read, probe);
      guard();
      validateResult(probe, result, binding.user_id, url);
      await verify();
    }
    await noLogin(version);
    guard();
    if (navigation && !admitted && await page.locator(
      'ha-dialog:visible, [role="dialog"]:visible').count()) throw rejected();
    guard();
    if (!token) {
      if (navigation) {
        await cleanup;
        guard();
        if (newDocument) {
          // Never release the old one here, as in invalidate().
          outlet = await page.evaluateHandle(trackOutlet);
          guard();
        }
        candidate.outlet = outlet;
        await outlet.evaluate((g, args) => g.arm(args), { url, version, fresh: newDocument });
        guard();
        if (newDocument) documents++;
        newDocument = false;
        pendingDeparture = undefined;
        lastUrl = url;
      }
      admitted = true;
      epoch = Object.freeze({ url, route });
      if (navigation) verified();
      onReady(epoch);
    }
    return true;
  }
  async function check(token = epoch) {
    // A check for a connection that has gone may still wait for Home Assistant.
    // Refusing at once would look like a fault of the App.
    if (navigation && token && checking) await checking.catch(() => {});
    if (!active() || checking || loading || pendingDeparture === page.url() ||
        (token ? !current(token) : !!epoch)) throw rejected();
    clearTimeout(scan);
    const version = generation;
    const work = checking = prove(token, version);
    // One Home Assistant call may never return while its socket looks healthy.
    const late = navigation && token && setTimeout(() => {
      if (checking === work && generation === version) overdue();
    }, 30000);
    try {
      return await work;
    } catch (error) {
      if (generation === version) {
        if (!navigation) fault();
        else if (token && !error.browser) await distrust(version);
        else {
          if (token) suspend('refused');
          refused();
        }
      }
      throw rejected();
    } finally {
      clearTimeout(late);
      if (checking === work) checking = undefined;
      schedule();
    }
  }
  async function paint(token) {
    if (!navigation || !current(token)) throw rejected();
    const handle = outlet, version = generation;
    let intact = true, reason;
    // Without what follows the page only a new document can be shown again.
    const ask = question => handle.evaluate(question, version).catch(async error => {
      await distrust(version, () => void renew());
      throw error;
    });
    const witness = () => intact && current(token);
    witness.verify = async () => {
      if (!witness()) return false;
      const selected = await ask((g, v) => g.verify(v));
      if (selected !== true) intact = false;
      return witness();
    };
    try {
      const shown = await ask((g, v) => g.paint(v));
      // Three seconds passed and nothing proves that this is the new page. A
      // new document at this address does, so that is needed only once.
      if (shown === 'reload' && witness() && generation === version) void renew();
      if (shown === false) await distrust(version);
      if (shown !== true || !witness()) throw rejected();
      const revoke = () => { intact = false; };
      handle.evaluate((g, v) => g.monitor(v), version).then(revoke, revoke);
      await check(token);
      if (!await witness.verify()) throw rejected();
      try {
        await page.screenshot({ type: 'png', fullPage: false, scale: 'device', timeout: 5000 });
      } catch (error) {
        if (error?.name === 'TimeoutError') reason = 'screen-timeout';
        throw error;
      }
      if (!await witness.verify()) throw rejected();
      return witness;
    } catch {
      throw Object.assign(rejected(), { reason });
    }
  }
  async function read(token, probe) {
    if (!current(token)) throw rejected();
    const version = generation;
    // As in check(): one Home Assistant call may never return.
    const late = setTimeout(() => { if (generation === version) overdue(); }, 30000);
    try {
      const handle = await candidate.handle;
      if (!current(token)) throw rejected();
      await noLogin(version);
      if (!current(token)) throw rejected();
      const result = await handle.evaluate(evaluations.read, probe);
      if (!current(token)) throw rejected();
      validateResult(probe, result, binding.user_id, token.url);
      return result;
    } catch {
      await distrust(version);
      throw rejected();
    } finally {
      clearTimeout(late);
    }
  }
  function watch(token, listener) {
    if (!current(token)) throw rejected();
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  async function dispose() {
    closed = true;
    quiet();
    invalidate();
    page.off('framenavigated', navigated);
    page.off('close', gone);
    page.off('crash', gone);
    page.off('load', loaded);
    page.off('domcontentloaded', loaded);
    context?.off('page', popup);
    async function release() {
      await setup?.catch(() => {});
      if (session) {
        session.off('Fetch.requestPaused', paused);
        await session.detach();
      }
      await cleanup;
      if (navigation) await checking?.catch(() => {});
      await outlet?.dispose();
    }
    if (!navigation) await release();
    else {
      // A page that no longer answers goes down with its Chromium.
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(resolve, 2000); });
      try { await Promise.race([release(), late]); } finally { clearTimeout(timer); }
    }
    if (cleanupFailed) throw rejected();
  }
  return Object.freeze({ check, start, current, read, watch, depart, paint,
    reload: () => { if (active()) void renew(); }, document: () => documents,
    epoch: () => current(epoch) ? epoch : null, ready: () => current(epoch),
    close: () => closing ??= dispose() });
}

module.exports = { createProductPage };
