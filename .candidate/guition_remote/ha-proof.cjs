'use strict';

const { performance } = require('node:perf_hooks');

class PredicateFailure extends Error {}

function requireProof(condition, reason) {
  if (!condition) throw new PredicateFailure('HA proof rejected', { cause: reason });
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isId(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function checkAccount(user, expected) {
  requireProof(user.id === expected && user.is_admin === false && user.is_owner === false, 'identity');
}

function currentRecord(records, forbiddenId) {
  const seen = new Set();
  let current;
  requireProof(Array.isArray(records), 'identity');
  for (const record of records) {
    requireProof(isId(record.id) && !seen.has(record.id) && record.id !== forbiddenId &&
      typeof record.is_current === 'boolean', 'identity');
    seen.add(record.id);
    if (record.is_current) {
      requireProof(!current, 'identity');
      current = record;
    }
  }
  requireProof(current, 'identity');
  return current;
}

function checkBudget({ signal, deadline }, now) {
  requireProof(!signal.aborted && Number.isFinite(deadline) && now() < deadline);
}

function checkResponse(response, url) {
  requireProof(response.url === url && response.redirected === false &&
    response.complete === true && response.status === 200);
  return response.body;
}

// Fixed local capabilities for one attempt. Observations never receive an
// adapter, response, identifier or error; their return values grant nothing.
const pageFacts = ['sameDocument', 'sameSocket', 'pageIdentity', 'pageNonAdmin',
  'routeMatched', 'visible', 'viewportMatched', 'distinctCurrent', 'proofAbsent'];

function observations(source, now) {
  const callbacks = {};
  for (const name of ['grantIssued', 'identityMatched', 'nonAdmin', 'uniqueCurrent',
    'proofSocketClosed', 'revoked', 'proofSocketNotAllocated', 'notIssued',
    'cleanupUncertain', ...pageFacts, 'refuse', 'interrupted', 'gap']) {
    callbacks[name] = source[name];
    requireProof(typeof callbacks[name] === 'function');
  }
  let budget;
  let issued = false;
  let refused = false;
  let interrupted = false;
  let broken = false;
  let previous = -Infinity;

  function gap() {
    if (broken) return;
    broken = true;
    try {
      const notify = callbacks.gap;
      const result = notify();
      if (result?.then) Promise.resolve(result).catch(() => {});
    } catch { /* still fail closed */ }
  }

  function emit(name, ...args) {
    if (broken) return;
    try {
      const callback = callbacks[name];
      const result = callback(...args);
      if (result?.then) {
        Promise.resolve(result).catch(() => {});
        gap();
      }
    } catch { gap(); }
  }

  function timely(limit) {
    try {
      const time = now();
      requireProof(Number.isFinite(time) && time >= previous && Number.isFinite(limit));
      previous = time;
      return time < limit;
    } catch {
      gap();
      return false;
    }
  }

  function fail(reason) {
    if (refused || interrupted || broken) return;
    // The upstream owner must already have latched a cause before abort.
    // Preserve it, but do not infer a local refusal from an aborted signal.
    if (budget.signal?.aborted) {
      interrupted = true;
      emit('interrupted');
      return;
    }
    refused = true; // latch before any synchronous abort/reentry
    if (!timely(budget.deadline)) reason = 'deadline';
    else if (!['binding', 'grant', 'identity', 'continuity', 'transport', 'revocation',
      'deadline'].includes(reason)) return gap();
    emit('refuse', reason);
  }

  function active() {
    if (refused || interrupted || broken) return false;
    if (!timely(budget.deadline) || budget.signal?.aborted) fail('deadline');
    return !refused && !interrupted && !broken;
  }

  return {
    start(value) {
      if (budget) {
        gap();
        return false;
      }
      budget = value;
      return true;
    },
    active, fail,
    earn(name) {
      requireProof(active());
      if (name === 'grantIssued') issued = true;
      emit(name);
      requireProof(active());
    },
    cleanup(name, limit) {
      // A late settlement under the separate cleanup budget may report
      // actual disposition, but must first lose the acquisition stage.
      if (!timely(limit)) return gap();
      if (!refused && !interrupted && (previous >= budget.deadline || budget.signal?.aborted)) {
        fail('deadline');
        if (!timely(limit)) return gap();
      }
      emit(name);
    },
    get issued() { return issued; },
    get refused() { return refused && !broken; }
  };
}

async function identify(socket, accessToken, userId, clientId, budget, now, taps,
  refuseAccount = () => {}) {
  async function read() {
    checkBudget(budget, now);
    const message = await socket.read(budget);
    checkBudget(budget, now);
    return message;
  }

  async function command(id, type) {
    checkBudget(budget, now);
    await socket.send({ id, type }, budget);
    const reply = await read();
    requireProof(reply.type === 'result' && reply.success === true && reply.id === id, 'identity');
    return reply.result;
  }

  requireProof((await read()).type === 'auth_required', 'identity');
  checkBudget(budget, now);
  await socket.send({ type: 'auth', access_token: accessToken }, budget);
  requireProof((await read()).type === 'auth_ok', 'identity');
  const user = await command(1, 'auth/current_user');
  if (user?.id !== userId || user.is_admin !== false || user.is_owner !== false) refuseAccount();
  requireProof(user.id === userId, 'identity');
  taps?.earn('identityMatched');
  requireProof(user.is_admin === false && user.is_owner === false, 'identity');
  taps?.earn('nonAdmin');
  const record = currentRecord(await command(2, 'auth/refresh_tokens'));
  requireProof(record.client_id === clientId && record.auth_provider_type === 'homeassistant', 'identity');
  taps?.earn('uniqueCurrent');
  return record.id;
}

/**
 * Trusted Node-side page adapter, under the caller's continuous loss guard:
 * watch(onLoss) synchronously arms a latch (including transient disconnect,
 * reconnect, navigation and role changes) and returns a synchronous disposer.
 * snapshot(budget) returns fresh facts below with stable, non-null identities,
 * not a mutable live view. callWS({type}, budget) uses that page's hass.callWS
 * and returns the resolved user or complete array projected to {id,is_current}.
 * Bound both operations; keep budget, proof and comparison on the Node side.
 */
function pageCheck(proofId, expected, budget, now, taps) {
  let used = false;
  let lost = false;
  function discard() {
    lost = true;
    proofId = undefined;
    budget.signal.removeEventListener('abort', discard);
  }
  budget.signal.addEventListener('abort', discard, { once: true });

  async function witness(page) {
    if (used || lost) return false;
    used = true;
    let first;
    async function verify() {
      checkBudget(budget, now);
      requireProof(!lost && (!taps || taps.active()));
      const state = await page.snapshot(budget);
      checkBudget(budget, now);
      requireProof(!lost && state.connected === true && state.readyState === 1 &&
        state.visible === true && state.width === 1280 && state.height === 800 &&
        state.url === expected.url && state.socketUrl === expected.socketUrl, 'continuity');
      checkAccount(state.user, expected.userId);
      const { document, connection, socket } = state;
      requireProof(document && connection && socket, 'continuity');
      first ??= { document, connection, socket };
      requireProof(document === first.document && connection === first.connection &&
        socket === first.socket, 'continuity');
    }

    try {
      checkBudget(budget, now);
      const stop = page.watch(discard);
      requireProof(typeof stop === 'function');
      try {
        await verify();
        requireProof(!lost && (!taps || taps.active()));
        const user = await page.callWS({ type: 'auth/current_user' }, budget);
        checkAccount(user, expected.userId);
        await verify();
        requireProof(!lost && (!taps || taps.active()));
        const records = await page.callWS({ type: 'auth/refresh_tokens' }, budget);
        requireProof(!lost && (!taps || taps.active()));
        currentRecord(records, proofId);
        await verify();
      } catch (error) {
        taps?.fail(lost ? 'continuity' : error instanceof PredicateFailure ? error.cause : undefined);
        throw error;
      } finally {
        stop();
      }
      checkBudget(budget, now);
      // Local witness only. The owner of the guarded five reservations,
      // monitors, layout and final B drain must join these facts separately.
      if (taps) {
        for (const name of pageFacts) {
          requireProof(!lost);
          taps.earn(name);
        }
        requireProof(!lost);
      }
      return !lost;
    } catch {
      taps?.fail(lost ? 'continuity' : undefined);
      return false;
    } finally {
      discard();
    }
  }

  return Object.freeze({ witness, discard });
}

/**
 * Private gateway contract. Construct once from trusted provisioned values.
 * Each prove({username,password,signal,deadline,cleanupDeadline}) gets a fresh
 * generation AbortSignal and absolute monotonic ms deadlines on the same clock.
 * Reserve cleanupDeadline > deadline; cleanup never extends admission.
 *
 * Inject bounded, single-attempt, cookie-free adapters to the same HA instance:
 *   request(url, fetchInit, deadline) -> {url,redirected,complete,status,body}
 *     body is parsed JSON (optional for empty revoke); resolve only after drain.
 *     Deliver any obtained grant even on cancellation; don't drop its secret.
 *   openSocket(url,{signal,deadline,followRedirects:false}) -> {url,redirected,
 *     read(budget), send(jsonObject,budget), close(budget)}. Queue parsed text
 *     messages from open; close resolves true only on confirmed closure.
 * All I/O must enforce size/time bounds, reject redirects, settle on abort or
 * expiry and clean up partial opens. Never log bodies, frames, IDs or errors.
 * A detached timeout race could orphan an issued grant or an open socket.
 *
 * `report` instead asks for the outcome of a login; see proveReported below.
 *
 * null rejects. Only a non-null result permits private bootstrap. Consume
 * once via await result.witness(page), or discard() on abandonment. Abort on
 * generation loss. Neither outcome grants display or input authority.
 */
function createHaProof({ origin, route, userId, username, request, openSocket, connection, observe,
  now = () => performance.now() }) {
  let base;
  try {
    base = new URL(origin);
    requireProof(['https:', 'http:'].includes(base.protocol) && base.origin === origin &&
      typeof route === 'string' && /^\/(?!\/)/.test(route) &&
      new URL(route, origin).href === origin + route && isId(userId) && hasText(username));
  } catch {
    throw new Error('HA configuration rejected');
  }
  const clientId = `${origin}/`;
  const socketUrl = `${base.protocol === 'https:' ? 'wss' : 'ws'}://${base.host}/api/websocket`;
  const generations = new WeakSet();
  const taps = observe === undefined ? null : observations(observe, now);
  const owner = taps && require('./ha-transport.cjs').claimProofTransport(
    origin, request, openSocket, taps.fail);
  if (owner) ({ request, openSocket } = owner);

  function http(path, method, budget, body, contentType) {
    checkBudget(budget, now);
    if (taps && path !== '/auth/revoke' && method !== 'DELETE') requireProof(taps.active());
    const init = {
      method, signal: budget.signal, redirect: 'error', credentials: 'omit', cache: 'no-store'
    };
    if (body !== undefined) {
      init.body = body;
      init.headers = { 'content-type': contentType };
    }
    return request(origin + path, init, budget.deadline);
  }

  function form(path, fields, budget) {
    const body = new URLSearchParams(fields).toString();
    if (owner && path === '/auth/revoke') {
      const parsed = new URLSearchParams(body);
      requireProof(parsed.size === 1 && parsed.get('token') === fields.token);
    }
    return http(path, 'POST', budget, body, 'application/x-www-form-urlencoded');
  }

  // One revocation, at most `ms`. An answer other than a valid 200 is a
  // refusal; no connection, a cut-off answer or silence is not an answer.
  async function revokeOnce(channel, token, ms) {
    const trace = {};
    const until = now() + ms;
    try {
      const response = await channel.request(`${origin}/auth/revoke`, {
        method: 'POST', signal: new AbortController().signal, redirect: 'error', credentials: 'omit',
        cache: 'no-store', body: new URLSearchParams({ token }).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' }
      }, until, trace);
      if (response.complete !== true) return 'unreachable';
      trace.answered = true;
      checkResponse(response, `${origin}/auth/revoke`);
      return 'revoked';
    } catch { return trace.answered ? 'refused' : 'unreachable'; }
  }

  // Holds a valid token in memory for later attempts, one at a time, each with
  // a new address lookup. Forgets it once Home Assistant has answered.
  function holdToken(token) {
    let running, outcome;
    return function revoke(ms) {
      if (outcome) return Promise.resolve(outcome);
      const limit = Number.isFinite(ms) ? Math.min(5000, Math.max(1, ms)) : 5000;
      return running ??= (async () => {
        let result = 'unreachable';
        try { result = await revokeOnce(connection ? connection() : { request }, token, limit); }
        catch { /* Nothing was sent. */ }
        running = undefined;
        if (result !== 'unreachable') {
          outcome = result;
          token = undefined;
        }
        return result;
      })();
    };
  }

  /**
   * A login whose end is reported: report({code, revoke?, lastAttempt?}) runs
   * once, just before this resolves. An abort or the deadline ends the login at
   * once, except a token request already connected to Home Assistant: a token
   * may exist then, so its answer gets 5 s more, only to revoke it.
   * Revocation has 5 s (4 s after `stopping`), beside 4 s to close the rest.
   */
  async function proveReported({ username: submitted, password, signal, deadline, report, stopping }) {
    requireProof(typeof report === 'function' && !taps &&
      (stopping === undefined || stopping instanceof AbortSignal));
    const budget = Object.freeze({ signal, deadline });
    const token = { grace: 5000 };
    let channel, flowPath, refresh, socket, proofId;
    let requested = false, refusedPassword = false, refusedAccount = false;
    function send(path, method, limits, body, contentType, trace) {
      return channel.request(origin + path, {
        method, signal: limits.signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
        ...(body !== undefined && { body, headers: { 'content-type': contentType } })
      }, limits.deadline, trace);
    }
    try {
      requireProof(signal instanceof AbortSignal && !generations.has(signal));
      generations.add(signal);
      requireProof(submitted === username && hasText(password));
      checkBudget(budget, now);
      channel = connection ? connection() : { request, openSocket };
      const providers = checkResponse(await send('/auth/providers', 'GET', budget),
        `${origin}/auth/providers`).providers;
      requireProof(Array.isArray(providers) &&
        providers.filter(p => p.type === 'homeassistant' && p.id === null).length === 1);
      checkBudget(budget, now);
      const flow = checkResponse(await send('/auth/login_flow', 'POST', budget, JSON.stringify({
        client_id: clientId, redirect_uri: clientId, handler: ['homeassistant', null]
      }), 'application/json'), `${origin}/auth/login_flow`);
      requireProof(typeof flow.flow_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(flow.flow_id));
      flowPath = `/auth/login_flow/${flow.flow_id}`;
      requireProof(flow.type === 'form' && flow.step_id === 'init');
      checkBudget(budget, now);
      const login = checkResponse(await send(flowPath, 'POST', budget, JSON.stringify({
        client_id: clientId, username, password
      }), 'application/json'), origin + flowPath);
      refusedPassword = login.type === 'form' && login.errors?.base === 'invalid_auth';
      requireProof(login.type === 'create_entry' && hasText(login.result) &&
        (login.flow_id === undefined || login.flow_id === flow.flow_id));
      flowPath = undefined;
      checkBudget(budget, now);
      // From here a token may exist, unless the transport never connected.
      if (connection) token.connected = false;
      requested = true;
      const response = await send('/auth/token', 'POST', budget, new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, code: login.result
      }).toString(), 'application/x-www-form-urlencoded', token);
      refresh = response.body?.refresh_token;
      const grant = checkResponse(response, `${origin}/auth/token`);
      requireProof(hasText(refresh) && hasText(grant.access_token) && grant.token_type === 'Bearer' &&
        Number.isSafeInteger(grant.expires_in) && grant.expires_in > 0 &&
        grant.ha_auth_provider === 'homeassistant');
      checkBudget(budget, now);
      socket = await channel.openSocket(socketUrl, { ...budget, followRedirects: false });
      requireProof(socket.url === socketUrl && socket.redirected === false);
      proofId = await identify(socket, grant.access_token, userId, clientId, budget, now, null,
        () => { refusedAccount = true; });
    } catch { proofId = undefined; }

    const known = hasText(refresh);
    // Home Assistant answers 400 only before it creates a token (D021-L).
    const unknown = requested && !known && token.connected !== false && token.status !== 400;
    const late = stopping?.aborted === true;
    const cleanup = Object.freeze({ signal: new AbortController().signal, deadline: now() + 4000 });
    async function close() {
      if (socket) requireProof(await socket.close(cleanup) === true);
      if (flowPath) checkResponse(await send(flowPath, 'DELETE', cleanup), origin + flowPath);
    }
    const [closed, revocation] = await Promise.all([
      close().then(() => true, () => false),
      known ? revokeOnce(channel, refresh, late ? 4000 : 5000) : undefined
    ]);
    const held = revocation === 'unreachable' && {
      revoke: holdToken(refresh), ...(late && { lastAttempt: true })
    };
    let code = 'interrupted', proof = null;
    if (unknown) code = 'token-unknown';
    else if (revocation === 'refused') code = 'token-refused';
    else if (refusedAccount) code = 'account-refused';
    else if (held) code = 'token-held';
    else if (refusedPassword) code = 'password-refused';
    else if (proofId && closed) {
      try {
        checkBudget(budget, now);
        proof = pageCheck(proofId, { url: origin + route, socketUrl, userId }, budget, now);
        code = 'accepted';
      } catch { /* Too late to use: the token is already revoked. */ }
    }
    report(Object.freeze({ code, ...held }));
    return proof;
  }

  return async function prove(input) {
    if (input.report !== undefined) return proveReported(input);
    const { username: submitted, password, signal, deadline, cleanupDeadline } = input;
    const budget = Object.freeze({ signal, deadline });
    const cleanup = Object.freeze({ signal: new AbortController().signal, deadline: cleanupDeadline });
    if (taps && !taps.start(budget)) return null;
    let flowPath;
    let refresh;
    let socket;
    let proofId;
    let revoked = false;
    let closed = false;
    let completing;
    let reason = 'binding';
    try {
      requireProof(signal instanceof AbortSignal && !generations.has(signal));
      generations.add(signal);
      requireProof(Number.isFinite(cleanupDeadline) && cleanupDeadline > deadline &&
        submitted === username && hasText(password));
      reason = 'grant';
      const providers = checkResponse(await http('/auth/providers', 'GET', budget),
        `${origin}/auth/providers`).providers;
      requireProof(Array.isArray(providers) &&
        providers.filter(p => p.type === 'homeassistant' && p.id === null).length === 1);
      const start = await http('/auth/login_flow', 'POST', budget, JSON.stringify({
        client_id: clientId, redirect_uri: clientId, handler: ['homeassistant', null]
      }), 'application/json');
      const flow = checkResponse(start, `${origin}/auth/login_flow`);
      requireProof(typeof flow.flow_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(flow.flow_id));
      flowPath = `/auth/login_flow/${flow.flow_id}`;
      requireProof(flow.type === 'form' && flow.step_id === 'init');
      const login = checkResponse(await http(flowPath, 'POST', budget, JSON.stringify({
        client_id: clientId, username, password
      }), 'application/json'), origin + flowPath);
      requireProof(login.type === 'create_entry' && hasText(login.result) &&
        (login.flow_id === undefined || login.flow_id === flow.flow_id));
      flowPath = undefined;

      const response = await form('/auth/token', {
        grant_type: 'authorization_code', client_id: clientId, code: login.result
      }, budget);
      // Take custody before checking even the envelope, cancellation or clock.
      refresh = response.body?.refresh_token;
      const grant = checkResponse(response, `${origin}/auth/token`);
      requireProof(hasText(refresh) && hasText(grant.access_token) && grant.token_type === 'Bearer' &&
        Number.isSafeInteger(grant.expires_in) && grant.expires_in > 0 &&
        grant.ha_auth_provider === 'homeassistant');
      checkBudget(budget, now);
      taps?.earn('grantIssued');
      reason = 'transport';
      socket = await openSocket(socketUrl, { ...budget, followRedirects: false });
      requireProof(socket.url === socketUrl && socket.redirected === false);
      // Transport failures latch at source. Only checked predicates can
      // attribute identity; an unexplained exception leaves a gap.
      reason = undefined;
      proofId = await identify(socket, grant.access_token, userId, clientId, budget, now, taps);
    } catch (error) {
      taps?.fail(reason ?? (error instanceof PredicateFailure ? error.cause : undefined));
      // Do not surface transport exceptions or HA response data.
      proofId = undefined;
    }

    // Neither a failed/slow close nor cancellation may suppress revocation.
    async function revoke() {
      try {
        if (hasText(refresh)) {
          const response = await form('/auth/revoke', { token: refresh }, cleanup);
          checkResponse(response, `${origin}/auth/revoke`);
          if (taps?.issued) {
            checkBudget(cleanup, now);
            revoked = true;
            if (closed) completing = 'revoked';
            else taps.cleanup('revoked', cleanupDeadline);
          }
        }
      } catch (error) {
        taps?.fail('revocation');
        throw error;
      }
    }

    async function close() {
      try {
        if (socket) {
          requireProof(await socket.close(cleanup) === true);
          if (taps) {
            checkBudget(cleanup, now);
            requireProof(owner.socket === 'closed');
            closed = true;
            if (revoked) completing = 'proofSocketClosed';
            else taps.cleanup('proofSocketClosed', cleanupDeadline);
          }
        }
        if (flowPath) checkResponse(await http(flowPath, 'DELETE', cleanup), origin + flowPath);
      } catch (error) {
        taps?.fail('transport');
        throw error;
      }
    }

    const results = await Promise.allSettled([close(), revoke()]);
    const settled = results.every(result => result.status === 'fulfilled');
    if (taps) {
      if (settled && completing) taps.cleanup(completing, cleanupDeadline);
      else if (!owner.possible) taps.cleanup('notIssued', cleanupDeadline);
      else if (taps.issued && settled && revoked && owner.socket === 'none' && taps.refused)
        taps.cleanup('proofSocketNotAllocated', cleanupDeadline);
      else if (!settled || !closed || !revoked)
        taps.cleanup('cleanupUncertain', cleanupDeadline);
      if (!closed || !revoked || !taps.active()) return null;
    }
    if (!proofId || !settled) return null;
    try {
      checkBudget(budget, now);
      return pageCheck(proofId, { url: origin + route, socketUrl, userId }, budget, now, taps);
    } catch {
      taps?.fail();
      return null;
    }
  };
}

module.exports = { createHaProof };
