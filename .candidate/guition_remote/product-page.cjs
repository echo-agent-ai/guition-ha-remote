'use strict';

const { install, evaluations, validateResult } = require('./ha-page.cjs');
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

function createProductPage({ original, binding, origin, startPath,
  onLoss = () => {}, onSuspend = () => {}, onReady = () => {} }) {
  const { page } = original ?? {};
  const navigation = startPath !== undefined;
  const startUrl = origin + binding.dashboard_path;
  if (origin !== 'http://homeassistant:8123' || typeof original?.verify !== 'function' ||
      typeof page?.evaluateHandle !== 'function' || typeof page?.evaluate !== 'function' ||
      typeof page?.on !== 'function' || typeof page?.off !== 'function' ||
      typeof page?.url !== 'function' || (navigation && startPath !== binding.dashboard_path) ||
      ![onLoss, onReady, onSuspend].every(fn => typeof fn === 'function')) throw rejected();

  let started = false, admitted = false, closed = false, lost = false, loading = false;
  let scan, seekUntil, session, context, mainId, setup, checking, closing, cleanupFailed;
  let epoch = null, candidate, generation = 0, cleanup = Promise.resolve();
  const listeners = new Set();
  const active = () => !closed && !lost;

  function invalidate() {
    generation++;
    epoch = null;
    const old = candidate;
    candidate = undefined;
    if (old) cleanup = cleanup.then(async () => {
      const handle = await old.handle;
      try {
        // A committed reload destroys the old execution context and its hooks.
        await handle.evaluate(evaluations.close);
      } catch (error) {
        if (!/Execution context was destroyed|Cannot find context|JSHandle is disposed/.test(error.message))
          throw error;
      } finally {
        await old.monitor;
        await handle.dispose();
      }
    }).catch(() => {
      cleanupFailed = true;
      fault();
    });
    for (const listener of listeners) listener();
    listeners.clear();
  }
  function fault() {
    if (!active()) return;
    lost = true;
    clearTimeout(scan);
    invalidate();
    onLoss();
  }
  function schedule() {
    clearTimeout(scan);
    if (!active() || epoch || loading || checking) return;
    if (!admitted && (!started || performance.now() >= seekUntil)) return;
    scan = setTimeout(() => {
      if (!admitted && page.url() !== startUrl) return schedule();
      check().catch(() => {});
    }, 50);
  }
  function suspend(reason) {
    if (!active()) return;
    if (!navigation || !admitted) return fault();
    const notify = !!epoch;
    invalidate();
    if (notify) onSuspend(reason);
    schedule();
  }
  function current(token) {
    if (!token || token !== epoch || !active()) return false;
    if (original.page !== page || page.url() !== token.url) {
      suspend('navigation');
      return false;
    }
    return true;
  }
  function navigated(frame) {
    if (!navigation) {
      if (epoch || checking) fault();
      return;
    }
    if (frame !== page.mainFrame()) return;
    if (candidate && page.url() !== candidate.url) suspend('navigation');
    else if (!candidate) schedule();
  }
  function loaded() {
    loading = false;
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
      suspend('document');
    }
    session.send(allow && active() ? 'Fetch.continueRequest' : 'Fetch.failRequest',
      allow && active() ? { requestId } : { requestId, errorReason: 'BlockedByClient' }).catch(fault);
    if (main && !allow) fault();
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
  page.on('close', fault);
  page.on('crash', fault);
  page.on('load', loaded);

  function start() {
    if (started || !active()) throw rejected();
    started = true;
    seekUntil = performance.now() + 15 * 60 * 1000;
    schedule();
  }
  async function noLogin(version) {
    if (navigation && await page.locator(
      'ha-store-auth-card:visible, ha-authorize:visible, input[type="password"]:visible'
    ).count()) {
      if (generation === version) fault();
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
      if (await original.verify() !== true) throw rejected();
      guard();
    }
    if (!route || (!admitted && url !== startUrl)) throw rejected();
    if (navigation) await (setup ??= intercept());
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
        else fault();
      }, () => { if (generation === version) suspend('document'); });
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
    if (!token) {
      admitted = true;
      epoch = Object.freeze({ url, route });
      onReady(epoch);
    }
    return true;
  }
  async function check(token = epoch) {
    if (!active() || checking || loading || (token ? !current(token) : !!epoch)) throw rejected();
    clearTimeout(scan);
    const version = generation;
    try {
      checking = prove(token, version);
      return await checking;
    } catch {
      if (generation === version) fault();
      throw rejected();
    } finally {
      checking = undefined;
      schedule();
    }
  }
  async function read(token, probe) {
    if (!current(token)) throw rejected();
    const version = generation;
    const handle = await candidate.handle;
    if (!current(token)) throw rejected();
    await noLogin(version);
    if (!current(token)) throw rejected();
    const result = await handle.evaluate(evaluations.read, probe);
    if (!current(token)) throw rejected();
    validateResult(probe, result, binding.user_id, token.url);
    return result;
  }
  function watch(token, listener) {
    if (!current(token)) throw rejected();
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  async function dispose() {
    closed = true;
    clearTimeout(scan);
    invalidate();
    page.off('framenavigated', navigated);
    page.off('close', fault);
    page.off('crash', fault);
    page.off('load', loaded);
    context?.off('page', popup);
    await setup?.catch(() => {});
    if (session) {
      session.off('Fetch.requestPaused', paused);
      await session.detach();
    }
    await cleanup;
    if (navigation) await checking?.catch(() => {});
    if (cleanupFailed) throw rejected();
  }
  return Object.freeze({ check, start, current, read, watch,
    epoch: () => current(epoch) ? epoch : null, ready: () => current(epoch),
    close: () => closing ??= dispose() });
}

module.exports = { createProductPage };
