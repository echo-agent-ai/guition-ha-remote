'use strict';

const { performance } = require('node:perf_hooks');

const probes = ['snapshot1', 'user', 'snapshot2', 'records', 'snapshot3'];
const fields = ['v', 'epoch', 'attempt', 'leg', 'legId', 'seq', 'op', 'pageEpoch', 'phase', 'probe'];

// Compare these references locally, before Playwright serializes the function.
const evaluations = Object.freeze({
  monitor: g => g?.loss ?? false,
  active: g => g?.active(),
  presentation: g => g.presentation(),
  read: (g, probe) => g.read(probe),
  facts: g => g.facts(),
  close: g => g?.close(),
});

function requirePage(ok) {
  if (!ok) throw new Error('HA page rejected');
}

function exact(value, names) {
  requirePage(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}

function id(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function uint(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function account(value, userId) {
  exact(value, ['id', 'is_admin', 'is_owner']);
  requirePage(value.id === userId && value.is_admin === false && value.is_owner === false);
}

function validateResult(probe, value, userId, expectedUrl = 'http://homeassistant:8123/guition-proof/proof') {
  if (probe === 'records') {
    requirePage(Array.isArray(value) && value.length > 0 && value.length <= 64);
    const seen = new Set();
    let current = 0;
    for (const pair of value) {
      requirePage(Array.isArray(pair) && pair.length === 2 && id(pair[0]) &&
        !seen.has(pair[0]) && typeof pair[1] === 'boolean');
      seen.add(pair[0]);
      if (pair[1]) current++;
    }
    requirePage(current === 1);
  } else if (probe === 'user' || probe === 'liveUser') {
    account(value, userId);
  } else {
    exact(value, ['connected', 'readyState', 'visible', 'width', 'height', 'url', 'socketUrl', 'user']);
    requirePage(value.connected === true && value.readyState === 1 && value.visible === true &&
      value.width === 1280 && value.height === 800 &&
      value.url === expectedUrl &&
      value.socketUrl === 'ws://homeassistant:8123/api/websocket');
    account(value.user, userId);
  }
}

function ceiling(scope) {
  const { profile, max_stage, evidence_scope } = scope;
  if (profile === 'r1-display-v1') {
    exact(scope, ['profile']);
    return 'live';
  }
  exact(scope, ['profile', 'max_stage', 'evidence_scope']);
  requirePage(profile === 'r1-feasibility-v1' && (
    (max_stage === 'b' && evidence_scope === 'b-summary') ||
    (max_stage === 'paint' && evidence_scope === 'paint-check') ||
    (max_stage === 'd' && evidence_scope === 'd-check')));
  return max_stage;
}

// Each end independently checks the page sub-sequence. The owner IPC sequencer
// owns the intervening arm/finish/drain commands and all wire framing.
function sequence({ epoch, attempt, legId, pageEpoch, userId, scope }) {
  const ids = [epoch, attempt, legId, pageEpoch];
  requirePage(ids.every(id) && new Set(ids).size === 4 && id(userId) && scope);
  const limit = ceiling(scope);
  let index = 0;
  let last = 0;
  let retired = false;
  let inspected = false;
  let display;
  let challenge = 0;
  let firstDeadline;
  let postchecked = false;

  function accept(c, deadline) {
    const extra = c.phase === 'live' ?
      ['F', 'challengeSeq', ...(c.postWrite === true ? ['postWrite'] : [])] :
      c.phase === 'D-bound' ? ['F'] : [];
    exact(c, [...fields, 'remainingMs', ...extra]);
    requirePage(c.v === 1 && c.op === 'check' && c.epoch === epoch && c.attempt === attempt &&
      c.pageEpoch === pageEpoch && uint(c.seq) && c.seq > last &&
      Number.isInteger(c.remainingMs) && c.remainingMs > 0 && c.remainingMs <= 30000);
    if (!retired) {
      requirePage(c.leg === 'B' && c.legId === legId && c.phase === 'B-verified' &&
        index < probes.length && c.probe === probes[index] && (!last || c.seq === last + 1));
      index++;
    } else {
      requirePage(limit !== 'b' && c.probe === 'liveUser');
      if (c.phase === 'pre-D') {
        requirePage(!display && c.leg === 'B' && c.legId === legId);
        inspected = true;
      } else {
        requirePage(inspected && limit !== 'paint' && c.leg === 'D' && id(c.legId) &&
          !ids.includes(c.legId) && uint(c.F));
        if (display) requirePage(c.legId === display.legId && c.F === display.F);
        if (c.phase === 'D-bound') {
          requirePage(challenge === 0);
          display = { legId: c.legId, F: c.F };
        } else {
          requirePage(display && limit === 'live' && c.phase === 'live' && uint(c.challengeSeq) &&
            c.remainingMs <= 2000);
          if (c.postWrite === true) {
            requirePage(challenge === 1 && c.challengeSeq === 1 && !postchecked &&
              deadline === firstDeadline);
            postchecked = true;
          } else {
            requirePage(c.challengeSeq === challenge + 1 &&
              (challenge === 0 || postchecked));
            challenge++;
            if (challenge === 1) firstDeadline = deadline;
          }
        }
      }
    }
    last = c.seq;
    requirePage(Buffer.byteLength(JSON.stringify(c)) < 4096);
  }

  return {
    accept,
    retireB() {
      requirePage(!retired && index === probes.length);
      retired = true;
      return limit === 'b';
    }
  };
}

// watch must synchronously subscribe to an already armed, sticky loss source.
// guard(null) covers setup; guard(check) additionally confirms the current
// generation, stage, registered tuple, quiescence and layout at each boundary.
function createPageSession(options, cleanup) {
  const { signal, watch, guard, fail, now = () => performance.now(), userId } = options;
  const { guardFacts, subscribed, deadline: generationDeadline } = options;
  const order = sequence(options);
  const bOnly = options.scope.max_stage === 'b';
  requirePage(signal instanceof AbortSignal && !signal.aborted &&
    [watch, guard, fail, now].every(fn => typeof fn === 'function'));
  let previous = -Infinity;
  let lost = false;
  let terminal = false;
  let closed = false;
  let busy = false;
  let cancel;
  let notify;
  let pending;
  let disposal;

  function lose() {
    if (lost || closed) return;
    lost = true;
    cancel?.();
    notify?.();
    fail();
  }

  let stop;
  try {
    stop = watch(lose);
  } catch {
    requirePage(false);
  }
  requirePage(typeof stop === 'function');
  signal.addEventListener('abort', lose, { once: true });
  if (signal.aborted) lose();

  function time() {
    const current = now();
    requirePage(Number.isFinite(current) && current >= previous);
    previous = current;
    return current;
  }

  function active() {
    requirePage(!lost && !closed && !terminal && !signal.aborted);
  }

  // Reject the caller promptly on loss. Keep ownership of any uncancellable
  // Playwright/IPC work so disposal cannot certify a drain before it settles.
  async function execute(budget, build, operation, facts) {
    let timer;
    let entered = false;
    try {
      active();
      requirePage(!busy && budget.signal === signal && Number.isFinite(budget.deadline));
      busy = true;
      entered = true;
      const start = time();
      let until = budget.deadline;
      if (facts) {
        requirePage(bOnly && typeof guardFacts === 'function' && typeof subscribed === 'function');
        if (generationDeadline !== undefined) {
          requirePage(Number.isFinite(generationDeadline));
          until = Math.min(until, generationDeadline);
        }
      }
      const remaining = Math.floor(until - start);
      requirePage(remaining > 0);
      const command = build && Object.freeze({ ...build(Math.min(remaining, 30000)) });
       if (command) order.accept(command, until);
      const deadline = Math.min(until, start + (command?.remainingMs ?? 30000));
      function current() {
        active();
        requirePage(time() < deadline);
        if (facts) requirePage(subscribed(lose) === true && guardFacts() === true);
        else requirePage(guard(command) === true);
        active();
        requirePage(time() < deadline);
      }
      current();
      const interrupted = new Promise((_, reject) => { cancel = reject; });
      timer = setTimeout(lose, Math.ceil(deadline - previous));
      pending = Promise.resolve().then(() => {
        current();
        return operation(command, { signal, deadline }, current);
      });
      const settled = () => { pending = undefined; };
      pending.then(settled, settled);
      const reply = await Promise.race([pending, interrupted]);
      current();
      if (facts) {
        validateResult('facts', reply, userId);
        current();
        return reply;
      }
      if (!command) return;
      const { remainingMs, ...echo } = command;
      exact(reply, [...Object.keys(echo), 'result']);
      for (const key of Object.keys(echo)) {
        requirePage(reply[key] === (key === 'op' ? 'current' : echo[key]));
      }
      validateResult(command.probe, reply.result, userId);
      requirePage(Buffer.byteLength(JSON.stringify(reply)) < 4096);
      current();
      return reply;
    } catch {
      lose();
      requirePage(false);
    } finally {
      if (entered) {
        clearTimeout(timer);
        cancel = undefined;
        busy = false;
      }
    }
  }

  function run(budget, build, operation) {
    return execute(budget, build, operation, false);
  }

  function runFacts(budget, operation) {
    return execute(budget, undefined, operation, true);
  }

  function retireB() {
    try {
      active();
      requirePage(!busy);
      terminal = order.retireB();
    } catch {
      lose();
      requirePage(false);
    }
  }

  function dispose() {
    if (!disposal) {
      // Stop new work immediately, but do not mute a queued page fault while
      // awaiting the loss monitor, handle disposal and external unsubscription.
      terminal = true;
      disposal = Promise.resolve().then(async () => {
        try {
          await pending?.catch(() => {});
          await cleanup?.();
        } finally {
          stop();
        }
      }).catch(() => {
        lose();
        requirePage(false);
      }).finally(() => {
        signal.removeEventListener('abort', lose);
        closed = true;
      });
      if (busy) lose();
    }
    return disposal;
  }

  function subscribe(onLoss) {
    requirePage(!notify && typeof onLoss === 'function');
    notify = onLoss;
    if (lost || closed || terminal) onLoss();
    return () => { notify = undefined; };
  }

  return { run, runFacts, lose, retireB, dispose, subscribe };
}

// Serialized by Playwright into the existing main world. Nothing outside this
// function is in scope there. Keep HA objects and unprojected results here.
function install(identity) {
  const navigating = identity?.navigation === true;
  // The proof owner passes its ID alone; Playwright accepts one page argument.
  const userId = typeof identity === 'string' ? identity : identity.userId;
  const expectedUrl = typeof identity === 'string' ?
    'http://homeassistant:8123/guition-proof/proof' : identity.expectedUrl;
  const removers = [];
  let resolve;
  const loss = new Promise(done => { resolve = done; });
  let lost = false;
  function fault() {
    lost = true;
    resolve(false);
  }
  function transition() {
    lost = true;
    resolve('transition');
  }
  function listen(target, events, handler = fault) {
    for (const event of events) {
      target.addEventListener(event, handler);
      removers.push(() => target.removeEventListener(event, handler));
    }
  }
  function close() {
    const clean = !lost;
    lost = true;
    resolve(clean);
    for (const remove of removers) remove();
  }
  function check(ok) {
    if (!ok) throw new Error();
  }
  function account(value) {
    const { id, is_admin, is_owner } = value;
    check(id === userId && is_admin === false && is_owner === false);
    return { id, is_admin, is_owner };
  }
  function records(rows) {
    check(Array.isArray(rows) && rows.length > 0 && rows.length <= 64);
    const seen = new Set();
    const result = [];
    let current = 0;
    for (const { id, is_current } of rows) {
      check(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) &&
        !seen.has(id) && typeof is_current === 'boolean');
      seen.add(id);
      if (is_current) current++;
      result.push([id, is_current]);
    }
    check(current === 1);
    return result;
  }
  try {
    const doc = document;
    const root = doc.querySelector('home-assistant');
    const connection = root.hass.connection;
    const socket = connection.socket;
    let launch;
    let ready = false;
    if (navigating) {
      listen(window, ['pagehide'], transition);
      listen(doc, ['freeze'], transition);
      listen(connection, ['disconnected', 'reconnect-error'], transition);
      listen(socket, ['close', 'error'], transition);
      listen(window, ['popstate', 'hashchange', 'resize', 'location-changed'], observe);
      listen(doc, ['visibilitychange'], observe);
      listen(connection, ['ready'], observe);
      for (const name of ['pushState', 'replaceState']) {
        const previous = window.history[name];
        function change(...args) {
          const value = previous.apply(this, args);
          observe();
          return value;
        }
        window.history[name] = change;
        removers.push(() => {
          if (window.history[name] === change) window.history[name] = previous;
        });
      }
      const timer = window.setInterval(observe, 100);
      removers.push(() => window.clearInterval(timer));
    } else {
      listen(window, ['pagehide', 'popstate', 'hashchange', 'resize']);
      listen(doc, ['visibilitychange', 'freeze']);
      listen(connection, ['disconnected', 'ready', 'reconnect-error']);
      listen(socket, ['close', 'error']);
    }
    function observe() {
      if (lost) return;
      try { sample(true); } catch { fault(); }
    }
    function absent() {
      const node = doc.getElementById('ha-launch-screen');
      if (node === null) {
        check(!launch || (launch.ownerDocument === doc && launch.isConnected === false));
        return true;
      }
      check(!ready && node.nodeType === 1 && node.ownerDocument === doc &&
        node.isConnected === true && (!launch || node === launch));
      launch = node;
      return false;
    }
    function sample(presenting = false) {
      check(!lost && doc === document && doc === window.document);
      const currentRoot = doc.querySelector('home-assistant');
      if (navigating && (currentRoot !== root || currentRoot?.hass?.connection !== connection ||
          connection.socket !== socket || socket.readyState !== 1 || !connection.connected ||
          !currentRoot?.hass?.connected || doc.visibilityState !== 'visible' ||
          doc.readyState === 'loading' ||
          window.location.href !== expectedUrl || (ready && doc.getElementById('ha-launch-screen'))))
        transition();
      if (presenting || ready) check(currentRoot === root);
      const hass = currentRoot.hass;
      const { innerWidth: width, innerHeight: height, location: { href: url } } = window;
      const { readyState, url: socketUrl } = socket;
      const visible = doc.visibilityState === 'visible';
      const connected = hass.connected === true && connection.connected === true;
      check(!lost && connection === hass.connection &&
        socket === connection.socket && connected && readyState === 1 && visible &&
        typeof hass.callWS === 'function' && width === 1280 && height === 800 &&
        url === expectedUrl &&
        socketUrl === 'ws://homeassistant:8123/api/websocket');
      if (ready) check(absent());
      return { hass, snapshot: { connected, readyState, visible, width, height, url, socketUrl,
        user: account(hass.user) } };
    }
    async function presentation() {
      try {
        sample(true);
        if (ready) return 'absent';
        if (absent()) {
          ready = true;
          return 'absent';
        }
        // Yield one frame only. The owner must authorize the next lookup.
        if (!navigating) await new Promise(resolve => window.requestAnimationFrame(resolve));
        return 'present';
      } catch {
        fault();
        return null;
      }
    }
    async function read(probe) {
      try {
        const { hass, snapshot } = sample();
        if (probe === 'snapshot1' || probe === 'snapshot2' || probe === 'snapshot3') return snapshot;
        check(probe === 'records' || probe === 'user' || (probe === 'liveUser' && ready));
        const type = probe === 'records' ? 'auth/refresh_tokens' : 'auth/current_user';
        const request = hass.callWS({ type });
        const value = navigating ? await Promise.race([request, loss]) : await request;
        sample();
        return probe === 'records' ? records(value) : account(value);
      } catch {
        fault();
        return null;
      }
    }
    function facts() {
      try { return sample().snapshot; }
      catch {
        fault();
        return null;
      }
    }
    sample();
    return { read, facts, presentation, loss, close, active: () => !lost };
  } catch {
    fault();
    close();
    return null;
  }
}

function createHaPage(options) {
  const { page, userId } = options;
  let handle;
  let monitor;
  const session = createPageSession(options, async () => {
    if (!handle) return;
    try {
      await handle.evaluate(evaluations.close);
      await monitor;
    } finally {
      await handle.dispose();
    }
  });

  function start(budget) {
    return session.run(budget, null, async (_, __, current) => {
      requirePage(!handle);
      handle = await page.evaluateHandle(install, userId);
      current();
      monitor = handle.evaluate(evaluations.monitor).then(clean => {
        if (clean !== true) session.lose();
      }, session.lose);
      requirePage(await handle.evaluate(evaluations.active) === true);
    });
  }

  function check(command, budget) {
    return session.run(budget, () => command, async ({ remainingMs, ...echo }, _, current) => {
      if (echo.phase === 'pre-D') {
        for (;;) {
          const status = await handle.evaluate(evaluations.presentation);
          current();
          if (status === 'absent') break;
          requirePage(status === 'present');
        }
      }
      const result = await handle.evaluate(evaluations.read, echo.probe);
      return { ...echo, op: 'current', result };
    });
  }

  function facts(budget) {
    return session.runFacts(budget, () => handle.evaluate(evaluations.facts));
  }

  return Object.freeze({ start, facts, check, retireB: session.retireB, dispose: session.dispose });
}

module.exports = { createHaPage, createPageSession, requirePage, exact, evaluations,
  install, validateResult };
