'use strict';

const dns = require('node:dns');
const http = require('node:http');
const { performance } = require('node:perf_hooks');

const HEADER_LIMIT = 16384;
const REQUEST_LIMIT = 16384;
const REPLY_LIMIT = 65536;
const FORM = 'application/x-www-form-urlencoded';
const failure = () => new Error('HA transport rejected');
const unused = new WeakMap();

function check(condition) {
  if (!condition) throw failure();
}

// Keep the isolated bridge alias on one private IPv4 across login and revoke.
// The numeric loopback test origin never invokes DNS.
function privateLookup() {
  let pinned;
  return (host, options, done) => {
    if (host !== 'homeassistant') return done(failure());
    if (pinned) return process.nextTick(done, null, pinned, 4);
    dns.lookup(host, { family: 4, all: true }, (error, addresses) => {
      const ip = addresses?.[0]?.address;
      if (error || addresses.length !== 1 || !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip) ||
          (pinned && pinned !== ip)) return done(failure());
      pinned = ip;
      done(null, ip, 4);
    });
  };
}

function live({ signal, deadline }, now) {
  return signal instanceof AbortSignal && !signal.aborted &&
    Number.isFinite(deadline) && now() < deadline;
}

function guard({ signal, deadline }, now, expire, abort = expire) {
  let timer;
  function schedule() {
    const remaining = Math.ceil(deadline - now());
    timer = setTimeout(() => {
      if (now() < deadline) schedule();
      else expire();
    }, Math.max(0, Math.min(2147483647, remaining)));
  }
  signal.addEventListener('abort', abort, { once: true });
  schedule();
  return () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  };
}

// JSON.parse accepts duplicate keys, including escaped aliases. Check the
// already syntax-validated token stream before trusting an identity or grant.
function inspectKeys(text) {
  const stack = [];
  let valid = true;
  let refreshKeys = 0;
  let depth = 0;
  for (const [part] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}[\]]/g)) {
    if (part === '{' || part === '[') {
      if (++depth <= 32) stack.push(new Set());
      else valid = false;
    } else if (part === '}' || part === ']') {
      if (depth-- <= 32) stack.pop();
    } else if (depth <= 32 && part.endsWith(':')) {
      const keys = stack.at(-1);
      const key = JSON.parse(part.slice(0, -1));
      // Even after another error, scan all top-level keys before taking custody.
      if (depth === 1 && key === 'refresh_token') refreshKeys++;
      if (keys.has(key)) valid = false;
      keys.add(key);
    }
  }
  return { valid, refreshKeys };
}

function decode(data) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}

function requestHeaders(origin, path, { method, headers, body, credentials, redirect, cache }) {
  check(credentials === 'omit' && redirect === 'error' && cache === 'no-store');
  const flow = /^\/auth\/login_flow\/[A-Za-z0-9_-]{1,128}$/.test(path);
  const fixed = { 'Cache-Control': 'no-store', 'Accept-Encoding': 'identity', Connection: 'close' };
  if (method === 'GET' || method === 'DELETE') {
    check((method === 'GET' ? path === '/auth/providers' : flow) &&
      body === undefined && headers === undefined);
    return fixed;
  }
  check(method === 'POST' && typeof body === 'string' && body.length &&
    Buffer.byteLength(body) <= REQUEST_LIMIT && headers && Object.keys(headers).length === 1);
  const form = path === '/auth/token' || path === '/auth/revoke';
  check(form || path === '/auth/login_flow' || flow);
  const type = form ? FORM : 'application/json';
  check(headers['content-type'] === type);
  const clientId = `${origin}/`;
  if (form) {
    const fields = new URLSearchParams(body);
    check(fields.toString() === body);
    if (path === '/auth/revoke') {
      check(fields.size === 1 && fields.get('token'));
    } else {
      check(fields.size === 3 && fields.get('grant_type') === 'authorization_code' &&
        fields.get('client_id') === clientId && fields.get('code'));
    }
  } else {
    const data = JSON.parse(body);
    check(inspectKeys(body).valid);
    check(Object.keys(data).length === 3 && data.client_id === clientId);
    if (flow) {
      check(typeof data.username === 'string' && data.username &&
        typeof data.password === 'string' && data.password);
    } else {
      check(data.redirect_uri === clientId && Array.isArray(data.handler) &&
        data.handler.length === 2 && data.handler[0] === 'homeassistant' && data.handler[1] === null);
    }
  }
  return { ...fixed, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) };
}

// `trace` belongs to a reported login. It learns whether Home Assistant was
// reached (`connected`), gave a whole answer (`answered`), and which `status`.
// Once a traced token request is connected, a token may exist: its answer gets
// `grace` ms after an abort or the deadline, for revocation only.
function httpExchange(origin, path, init, budget, now, options, owner, trace) {
  const url = origin + path;
  const headers = requestHeaders(origin, path, init);
  const issuing = path === '/auth/token';
  check(live(budget, now));
  return new Promise((resolve, reject) => {
    const req = http.request(url, { ...options, method: init.method, headers });
    req.maxHeadersCount = 0; // Bound total header bytes, never silently truncate the field list.
    let response;
    let settled = false;
    let grace;
    let size = 0;
    const chunks = [];
    const late = () => {
      if (!trace.connected) return fail();
      grace ??= setTimeout(fail, trace.grace);
    };
    const stop = issuing && trace ? guard(budget, now, late) : guard(budget, now, fail, () => {
      // The server can already have issued a token. Drain in-flight grant
      // bytes briefly for revocation only, never beyond the original deadline.
      if (issuing && req.writableFinished) grace = setTimeout(fail, 250);
      else fail();
    });
    if (trace) {
      trace.connected = false;
      req.on('socket', socket => {
        const reached = () => { trace.connected = true; };
        if (socket.connecting) socket.once('connect', reached);
        else reached();
      });
    }

    function finish(ended) {
      if (settled) return;
      settled = true;
      stop();
      clearTimeout(grace);
      const status = response?.statusCode;
      if (trace && ended && response.complete) {
        trace.answered = true;
        trace.status = status;
      }
      let refresh;
      try {
        const text = decode(Buffer.concat(chunks, size));
        let body;
        if (text) {
          body = JSON.parse(text);
          const { valid, refreshKeys } = inspectKeys(text);
          if (issuing && refreshKeys === 1) refresh = body.refresh_token;
          check(valid);
        }
        // A whole answer to a traced revocation counts even at its limit.
        const timely = live(budget, now) || (trace && path === '/auth/revoke');
        check(ended && timely && req.writableFinished && response.complete &&
          status === 200 && response.httpVersion === '1.1' && !response.rawTrailers.length);
        const fields = response.headersDistinct;
        const length = fields['content-length'];
        const transfer = fields['transfer-encoding'];
        check(!fields['content-encoding'] && !fields.location &&
          ((length?.length === 1 && length[0] === String(size) && !transfer) ||
           (!length && transfer?.length === 1 && transfer[0].toLowerCase() === 'chunked')));
        if (path === '/auth/revoke') {
          check(size === 0);
        } else {
          const type = fields['content-type'];
          check(type?.length === 1 && /^application\/json(?:;\s*charset=utf-8)?$/i.test(type[0]) &&
            body && typeof body === 'object' && !Array.isArray(body));
        }
        resolve({ url, redirected: false, complete: true, status, body });
      } catch {
        owner?.fail(path === '/auth/revoke' ? 'revocation' : 'transport');
        // The frozen caller takes custody before checking `complete`. Never
        // expose an untrusted grant's access token on a failed exchange.
        if (typeof refresh === 'string' && refresh) {
          resolve({ url, redirected: false, complete: false, status,
            body: { refresh_token: refresh } });
        } else reject(failure());
      } finally {
        req.destroy();
        response?.destroy();
      }
    }

    function fail() { finish(false); }
    // Answered, but not with anything Home Assistant should send here.
    function invalid() {
      if (trace && !settled) trace.answered = true;
      fail();
    }
    req.on('error', error => /^HPE_(?!INVALID_EOF_STATE)/.test(error?.code) ? invalid() : fail());
    req.on('information', invalid);
    req.on('upgrade', (_, socket) => { invalid(); socket.destroy(); });
    req.on('response', res => {
      response = res;
      res.on('error', fail);
      res.on('aborted', fail);
      res.on('data', chunk => {
        if (size + chunk.length > REPLY_LIMIT) return invalid();
        size += chunk.length;
        chunks.push(chunk);
      });
      res.on('end', () => finish(true));
      res.on('close', fail);
    });
    // Even a throwing send can have handed bytes to the OS.
    if (issuing && owner) owner.possible = true;
    try { req.end(init.body); } catch { fail(); }
  });
}

function proofSocket(WebSocket, url, budget, now, options, owner) {
  return new Promise((resolve, reject) => {
    // Crossing the constructor boundary destroys proof of non-allocation.
    // Neither rejection nor terminate() supplies evidence of a clean close.
    if (owner) owner.socket = 'constructing';
    const ws = new WebSocket(url, {
      ...options, followRedirects: false, perMessageDeflate: false, autoPong: false,
      maxPayload: REPLY_LIMIT, maxFragments: 128, maxBufferedChunks: 256
    });
    if (owner) owner.socket = 'allocated';
    let phase = 'opening';
    let pending = { resolve, reject };
    let queued;
    let expected = true; // HA may send auth_required together with the upgrade.
    let sent = 0;
    let stop = guard(budget, now, fail);

    function fail() {
      if (phase === 'done') return;
      phase = 'done';
      owner?.fail('transport');
      stop();
      queued = undefined;
      pending?.reject(failure());
      pending = undefined;
      try { ws.terminate(); } catch { /* still unconfirmed */ }
    }

    function complete(value) {
      const operation = pending;
      pending = undefined;
      operation.resolve(value);
    }

    function ready(b) {
      return phase === 'open' && ws.readyState === WebSocket.OPEN && !pending &&
        b.signal === budget.signal && b.deadline === budget.deadline && live(budget, now);
    }

    // CLOSING may already be visible before the close event. Attribute the
    // failed operation now, without treating it as a confirmed close.
    function requireOperation(condition) {
      if (condition) return;
      owner?.fail('transport');
      throw failure();
    }

    async function read(b) {
      requireOperation(ready(b));
      if (queued) {
        const message = queued;
        queued = undefined;
        return message;
      }
      requireOperation(expected);
      return new Promise((resolve, reject) => { pending = { resolve, reject, reading: true }; });
    }

    async function send(message, b) {
      requireOperation(ready(b) && !expected && !queued && sent < 3);
      const type = ['auth', 'auth/current_user', 'auth/refresh_tokens'][sent];
      requireOperation(message.type === type && (sent === 0 ? typeof message.access_token === 'string' :
        message.id === sent));
      const text = JSON.stringify(message);
      requireOperation(Buffer.byteLength(text) <= REQUEST_LIMIT);
      sent++;
      expected = true;
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        try {
          ws.send(text, error => {
            if (phase !== 'open') return;
            if (error || !live(budget, now)) return fail();
            complete();
          });
        } catch { fail(); }
      });
    }

    async function close(cleanup) {
      if (phase !== 'open' || pending || queued || !live(cleanup, now)) {
        fail();
        throw failure();
      }
      phase = 'closing';
      stop();
      budget = cleanup;
      stop = guard(cleanup, now, fail);
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        try { ws.close(1000); } catch { fail(); }
      });
    }

    ws.on('error', fail);
    ws.on('ping', fail);
    ws.on('pong', fail);
    ws.on('upgrade', response => {
      if (response.statusCode !== 101 || response.headers.location) fail();
    });
    ws.on('open', () => {
      if (phase !== 'opening' || ws.url !== url || !live(budget, now)) return fail();
      phase = 'open';
      complete(Object.freeze({ url, redirected: false, read, send, close }));
    });
    ws.on('message', (data, binary) => {
      if (phase !== 'open' || !expected || binary || !live(budget, now)) return fail();
      try {
        const text = decode(data);
        const message = JSON.parse(text);
        check(inspectKeys(text).valid);
        check(message && typeof message === 'object' && !Array.isArray(message));
        expected = false;
        if (pending?.reading) complete(message);
        else queued = message;
      } catch {
        fail();
      }
    });
    ws.on('close', code => {
      if (phase !== 'closing' || ![1000, 1001, 1005].includes(code) || !live(budget, now))
        return fail();
      phase = 'done';
      stop();
      if (owner) owner.socket = 'closed';
      complete(true);
    });
  });
}

// Only an unused pair can supply continuous evidence. Claiming it moves
// both operations to the same private owner (including its lookup pin).
function claimProofTransport(origin, request, openSocket, fail) {
  const pair = unused.get(request);
  check(pair && pair.origin === origin && pair.openSocket === openSocket);
  unused.delete(request);
  return pair.take(fail);
}

// Private R1 adapters for createHaProof. Supply the image's `require('ws')`
// constructor and the proof's monotonic clock. Only synthetic tests opt into
// literal loopback. Never merge caller headers, proxy agents or URL options.
function createHaTransport({ origin, WebSocket, loopback = false, now = () => performance.now() }) {
  check(typeof WebSocket === 'function' && typeof origin === 'string');
  if (loopback === true) {
    check(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) &&
      Number(origin.split(':')[2]) <= 65535 && new URL(origin).origin === origin);
  } else check(origin === 'http://homeassistant:8123');
  const socketUrl = `ws://${new URL(origin).host}/api/websocket`;
  const lookup = () => ({ agent: false, family: 4, lookup: privateLookup(), maxHeaderSize: HEADER_LIMIT });
  const pinned = lookup();

  let owner;
  async function exchange(url, init, deadline, trace, options = pinned) {
    try {
      const budget = { signal: init.signal, deadline };
      check(live(budget, now) && typeof url === 'string' && url.startsWith(`${origin}/`));
      return await httpExchange(origin, url.slice(origin.length), init, budget, now, options, owner, trace);
    } catch {
      owner?.fail(url === `${origin}/auth/revoke` ? 'revocation' : 'transport');
      throw failure();
    }
  }

  async function open(url, { signal, deadline, followRedirects }, options = pinned) {
    const budget = { signal, deadline };
    check(live(budget, now) && url === socketUrl && followRedirects === false);
    return proofSocket(WebSocket, url, budget, now, options, owner);
  }

  // One reported login or later revocation: its own address lookup, pinned for
  // as long as it lasts. Home Assistant may have moved since the previous one.
  function connection() {
    check(!owner);
    const options = lookup();
    return Object.freeze({
      request: (url, init, deadline, trace) => exchange(url, init, deadline, trace, options),
      openSocket: (url, budget) => open(url, budget, options)
    });
  }

  async function request(url, init, deadline) {
    check(!owner);
    unused.delete(request);
    return exchange(url, init, deadline);
  }
  async function openSocket(url, budget) {
    check(!owner);
    unused.delete(request);
    return open(url, budget);
  }
  unused.set(request, { origin, openSocket, take(fail) {
    owner = { fail, possible: false, socket: 'none' };
    return Object.freeze({ request: exchange, openSocket: open,
      get possible() { return owner.possible; },
      get socket() { return owner.socket; } });
  } });
  return Object.freeze({ request, openSocket, connection });
}

module.exports = { createHaTransport, claimProofTransport };
