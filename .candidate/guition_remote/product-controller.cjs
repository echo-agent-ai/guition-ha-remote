'use strict';

const { validateProductBinding } = require('./product-binding.cjs');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { install, evaluations, validateResult } = require('./ha-page.cjs');

const origin = 'http://homeassistant:8123';
const failure = () => Error('product controller rejected');

function exact(value, keys) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

async function witnessAdapter(original, dashboard, binding, epoch) {
  const page = original.page;
  if (!page?.evaluateHandle || !page?.on || !page?.off) throw failure();
  const expectedUrl = epoch ? epoch.url : origin + binding.dashboard_path;
  const live = () => epoch ? dashboard.current(epoch) : dashboard.ready();
  if (!live()) throw failure();
  // Use the page owner's pinned HA objects, not a second capture which could
  // silently switch connections between destination proof and admission.
  const handle = epoch ? null : await page.evaluateHandle(install, {
    userId: binding.user_id, expectedUrl
  });
  let lost = false, notify;
  const document = {}, connection = {}, socket = {};
  const lose = () => { lost = true; notify?.(); };
  const unwatch = epoch && dashboard.watch(epoch, lose);
  if (handle) for (const event of ['framenavigated', 'close', 'crash']) page.on(event, lose);
  const monitor = handle?.evaluate(evaluations.monitor).then(lose, lose);
  async function guard() {
    if (lost || !live() || await original.verify() !== true || lost || !live())
      throw failure();
  }
  return {
    watch(onLoss) {
      if (notify) throw failure();
      notify = onLoss;
      if (lost || !live()) lose();
      return () => { notify = undefined; };
    },
    async snapshot() {
      await guard();
      const value = epoch ? await dashboard.read(epoch, 'snapshot1') :
        await handle.evaluate(evaluations.facts);
      validateResult('facts', value, binding.user_id, expectedUrl);
      await guard();
      return { ...value, document, connection, socket };
    },
    async callWS(command) {
      await guard();
      const probe = command.type === 'auth/current_user' ? 'user' :
        command.type === 'auth/refresh_tokens' ? 'records' : null;
      if (!probe) throw failure();
      const value = epoch ? await dashboard.read(epoch, probe) :
        await handle.evaluate(evaluations.read, probe);
      validateResult(probe, value, binding.user_id, expectedUrl);
      await guard();
      return probe === 'records' ?
        value.map(([id, is_current]) => ({ id, is_current })) : value;
    },
    async close() {
      if (epoch) {
        lost = true;
        unwatch();
        return;
      }
      for (const event of ['framenavigated', 'close', 'crash']) page.off(event, lose);
      try { await handle.evaluate(evaluations.close); }
      finally {
        await monitor;
        await handle.dispose();
      }
    }
  };
}

// This is the stock bridge's existing newline-delimited browser IPC socket.
// The display-only owner never starts the stock browser controller, writes
// credentials to Chromium, or acknowledges configuration on the native wire.
function createProductController({ socket, binding, dashboard, original, authenticate,
  epoch, current: owns = () => true,
  currentBinding = () => binding, now = () => performance.now(),
  createWitness = () => witnessAdapter(original, dashboard, binding, epoch),
  attempt, onLoss, onConfigured = () => {} }) {
  validateProductBinding(binding);
  if (!socket?.on || !socket?.write || !socket?.destroy ||
      typeof dashboard?.ready !== 'function' || typeof dashboard?.check !== 'function' ||
      typeof original?.verify !== 'function' || typeof authenticate !== 'function' ||
       typeof currentBinding !== 'function' || typeof now !== 'function' ||
       typeof createWitness !== 'function' ||
       attempt?.binding !== binding || typeof attempt.active !== 'function' ||
       typeof attempt.verified !== 'function' || typeof attempt.watch !== 'function' ||
        typeof onLoss !== 'function' || typeof onConfigured !== 'function') throw failure();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const controller = new AbortController();
  let buffer = Buffer.alloc(0), state = 'auth', stopped = false, faulted = false;
  let lastStage = 'waiting';
  let pending, password, queued, timer, until, responseWritten = false, unwatch;
  let retirement, finishRetirement, retiringPanel;
  let cleanupSafe = true, login, proof, pageWitness;
  // Why a failure belongs to the login or page instead of the local protocol.
  let trouble, notified = false;
  // One-way: finish the bridge's own registration, only to remove it again.
  let removing = false, registered, configuring = false;
  function fault(reason) {
    if (stopped || faulted) return;
    faulted = true;
    finishRetirement?.();
    registered?.(false);
    clearTimeout(timer);
    controller.abort();
    password = undefined;
    queued = undefined;
    buffer.fill(0);
    buffer = Buffer.alloc(0);
    socket.destroy();
    if (!notified) onLoss(reason);
  }
  const lost = () => fault();
  function failed() {
    // Removal continues from the received message, not from its page check.
    if (removing) return;
    const reason = trouble === 'login' ? 'login' :
      trouble === 'page' && attempt.active() && sameBinding() && !socket.destroyed && timely() ?
        'page' : undefined;
    if (reason) lose(reason);
    else fault();
  }
  // The bridge has this panel from the moment its private link opened. Let the
  // owner start its removal while the socket is still open, or this is a fault.
  function lose(reason) {
    if (configuring || (epoch && state === 'authenticating' && !responseWritten)) {
      notified = true;
      onLoss(reason);
      if (removing) return;
    }
    fault(reason);
  }
  function dropProof() {
    const old = proof;
    proof = undefined;
    try { old?.discard(); } catch { cleanupSafe = false; }
  }
  // Only this part owns something outside the page. Retirement joins it, but
  // never a page check: a busy page could hold that up for as long as it likes.
  async function signIn(record) {
    let outcome;
    cleanupSafe = false;
    try {
      const result = await authenticate({
        username: record.user, password: record.pass, signal: controller.signal,
        report: value => { outcome = value; }
      });
      if (result && typeof result.discard === 'function' && typeof result.witness === 'function') {
        proof = result;
        cleanupSafe = true;
      } else cleanupSafe = outcome !== undefined;
      if (stopped || faulted) dropProof();
    } catch { /* No outcome: nobody knows whether a token was left behind. */ }
    if (!proof) {
      if (outcome) trouble = 'login';
      throw failure();
    }
  }
  function sameBinding() {
    try {
      const current = validateProductBinding(currentBinding());
      return Object.keys(binding).every(key => current[key] === binding[key]);
    } catch { return false; }
  }
  function timely() {
    const time = now();
    return Number.isFinite(time) && time < until;
  }
  function live() {
    return !stopped && !faulted && !removing && owns() === true && attempt.active() && sameBinding() &&
      (epoch ? dashboard.current(epoch) : dashboard.ready());
  }
  function guard() {
    if (!live() || !timely() || socket.destroyed) throw failure();
  }
  async function current() {
    trouble = 'page';
    guard();
    if (await original.verify() !== true) throw failure();
    guard();
    if (await dashboard.check(epoch) !== true) throw failure();
    guard();
    if (await original.verify() !== true) throw failure();
    guard();
    trouble = undefined;
  }
  function asksLogin(record) {
    const keys = Object.hasOwn(record, 'base') ?
      ['type', 'req', 'base', 'user', 'pass'] : ['type', 'req', 'user', 'pass'];
    return exact(record, keys) && record.type === 'auth_check' &&
      Number.isSafeInteger(record.req) && record.req >= 1 &&
      (record.base === undefined || record.base === origin) &&
      record.user === binding.login && typeof record.pass === 'string' &&
      !!record.pass && record.pass.isWellFormed() && Buffer.byteLength(record.pass) <= 1024;
  }
  function matches(record) {
    return exact(record, ['type', 'w', 'h', 'id', 'user', 'pass']) &&
      record.type === 'configure' && record.w === 1280 && record.h === 800 &&
      record.id === binding.panel_id && record.user === binding.login &&
      password !== undefined && record.pass === password && attempt.verified();
  }
  function countdown() {
    clearTimeout(timer);
    until = now() + 5000;
    if (!Number.isFinite(until)) throw failure();
    timer = setTimeout(lost, 5000);
  }
  function configureReceived() {
    if (!timely() || !attempt.verified() || !sameBinding()) throw failure();
    awaitRemoval();
  }
  // From here on this is the same exact removal notice as a normal retirement.
  function awaitRemoval() {
    password = undefined;
    queued = undefined;
    state = 'retiring';
    countdown();
    registered(true);
  }
  async function processRecord(record) {
    lastStage = state === 'auth' ? 'request' : 'configure';
    if (state === 'auth') {
      if (!asksLogin(record) || !live()) throw failure();
      until = now() + 30000;
      if (!Number.isFinite(until) || !timely()) throw failure();
      // The bridge closes a panel without an answer after ten seconds. Be first:
      // only then is it clear why, and who starts the removal.
      timer = epoch ? setTimeout(() => {
        if (state === 'authenticating' && !responseWritten) return lose(trouble ?? 'login');
        timer = setTimeout(lost, 21000);
      }, 9000) : setTimeout(lost, 30000);
      state = 'authenticating';
      lastStage = 'proof';
      await (login = signIn(record));
      // The proof grant has already been revoked. This kiosk uses its own
      // existing HA session, so compare the same provisioned user through
      // dashboard.check(), not the proof grant's distinct refresh-record ID.
      try {
        trouble = 'page';
        guard();
        lastStage = 'page-witness';
        pageWitness = await createWitness();
        guard();
        if (await proof.witness(pageWitness) !== true) throw failure();
        await current();
      } finally {
        dropProof();
        await pageWitness?.close();
      }
      guard();
      password = record.pass;
      lastStage = 'response';
      const response = Buffer.from(JSON.stringify({
        type: 'auth_result', req: record.req, ok: true
      }) + '\n');
      responseWritten = true;
      await new Promise((resolve, reject) => {
        guard();
        socket.write(response, error => {
          if (!error) return resolve();
          fault();
          reject(failure());
        });
      });
      if (removing) return;
      guard();
      state = 'configure';
      lastStage = 'await-configure';
      return;
    }
    if (state !== 'configure' || !matches(record)) throw failure();
    configuring = true;
    await current();
    guard();
    if (!attempt.verified()) throw failure();
    password = undefined;
    state = 'configured';
    lastStage = 'configured';
    clearTimeout(timer);
    if (onConfigured() !== undefined) throw failure();
  }
  function input(chunk) {
    if (faulted || stopped) return;
    try {
      if (state === 'retired' || !Buffer.isBuffer(chunk) || !chunk.length ||
          buffer.length + chunk.length > 4096)
        throw failure();
      const previous = buffer;
      buffer = Buffer.concat([previous, chunk]);
      previous.fill(0);
      const at = buffer.indexOf(10);
      if (at < 0) return;
      if (at === 0 || at !== buffer.length - 1 || buffer.includes(13))
        throw failure();
      const text = decoder.decode(buffer.subarray(0, at));
      buffer.fill(0);
      buffer = Buffer.alloc(0);
      const record = JSON.parse(text);
      let keys = 0;
      for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) if (token[1]) keys++;
      if (!record || Object.getPrototypeOf(record) !== Object.prototype ||
          keys !== Reflect.ownKeys(record).length) throw failure();
      if (state === 'retiring') {
        if (!timely() || !exact(record, ['type', 'pointer']) ||
            record.type !== 'touch_cancel' || record.pointer !== retiringPanel) throw failure();
        state = 'retired';
        clearTimeout(timer);
        finishRetirement();
        return;
      }
      if (removing) {
        if (state === 'auth') {
          if (!timely() || !asksLogin(record)) throw failure();
          awaitRemoval();
          return;
        }
        if (!matches(record)) throw failure();
        configureReceived();
        return;
      }
      if (pending) {
        if (state !== 'authenticating' || !responseWritten || queued ||
            record.type !== 'configure') throw failure();
        queued = record;
        return;
      }
      pending = processRecord(record).then(async () => {
        if (queued && !removing) {
          const next = queued;
          queued = undefined;
          await processRecord(next);
        }
      }).catch(failed).finally(() => { pending = undefined; });
    } catch { fault(); }
    finally { if (Buffer.isBuffer(chunk)) chunk.fill(0); }
  }
  socket.on('data', input);
  socket.on('error', lost);
  socket.on('end', lost);
  socket.on('close', lost);
  unwatch = attempt.watch(lost);
  if (typeof unwatch !== 'function') throw failure();
  return Object.freeze({
    stage: () => lastStage,
    configured: () => {
      if (!stopped && !faulted && state === 'configured' &&
          (!sameBinding() || !attempt.verified())) fault();
      return state === 'configured' && live() && attempt.verified();
    },
    armRetirement(panel) {
      if (stopped || faulted || state !== 'configured' || buffer.length ||
          socket.destroyed || socket.readableEnded || socket.readableLength > 0 ||
          !Number.isInteger(panel) || panel < 1 || panel > 0xffffffff) throw failure();
      // The bridge sends removal even without a touch. This is not a CDP cancel.
      // TERM clears the launcher's recovery timer, so bound this join separately.
      countdown();
      state = 'retiring';
      retiringPanel = panel;
      retirement = new Promise(resolve => { finishRetirement = resolve; });
    },
    // The connection was lost after its private link opened and before configure.
    // Resolves true once the bridge is certain to have this panel; only then may
    // the owner close the private link that triggers removal. Without a positive
    // answer yet, none is given any more.
    removeOnly(panel) {
      if (stopped || faulted || removing || state === 'configured' ||
          state === 'retiring' || state === 'retired' || socket.destroyed || socket.readableEnded ||
          !Number.isInteger(panel) || panel < 1 || panel > 0xffffffff) throw failure();
      removing = true;
      retiringPanel = panel;
      retirement = new Promise(resolve => { finishRetirement = resolve; });
      const ready = new Promise(resolve => { registered = resolve; });
      countdown();
      if (!responseWritten) {
        controller.abort();
        if (state === 'authenticating') awaitRemoval();
        return ready;
      }
      if (configuring || queued) {
        try {
          if (queued && !matches(queued)) throw failure();
          configureReceived();
        } catch { fault(); }
      }
      return ready;
    },
    async close() {
      // The notice or a fault can precede this join while input drains.
      if (retirement) await retirement;
      if (stopped) return;
      const refused = retirement && (faulted || state !== 'retired' ||
        socket.destroyed || socket.readableEnded || socket.readableLength > 0);
      stopped = true;
      unwatch();
      clearTimeout(timer);
      controller.abort();
      password = undefined;
      queued = undefined;
      buffer.fill(0);
      buffer = Buffer.alloc(0);
      socket.off('data', input);
      socket.off('error', lost);
      socket.off('end', lost);
      socket.off('close', lost);
      const closed = retirement && !refused && once(socket, 'close');
      socket.destroy();
      if (closed) {
        const [hadError] = await closed;
        if (epoch) {
          // Removal does not wait for a login that was still running; this does.
          dropProof();
          await login?.catch(() => {});
          void Promise.resolve(pageWitness?.close()).catch(() => {});
          if (!cleanupSafe) throw failure();
        }
        if (hadError) throw failure();
      } else {
        if (epoch) {
          dropProof();
          await login?.catch(() => {});
          void Promise.resolve(pageWitness?.close()).catch(() => {});
        } else await pending;
        if (refused || (epoch && !cleanupSafe)) throw failure();
      }
    }
  });
}

module.exports = { createProductController, witnessAdapter };
