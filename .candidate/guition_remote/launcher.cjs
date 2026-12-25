'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { spawn } = require('node:child_process');
const { createHash, X509Certificate } = require('node:crypto');
const { createRequire } = require('node:module');
const { performance } = require('node:perf_hooks');
const { childEnv } = require('./policy.cjs');
const { privateIPv4 } = require('./app-options.cjs');
const { startOwnedKiosk } = require('./renderer-kiosk.cjs');
const { readProductBinding, validateProductBinding } = require('./product-binding.cjs');
const { createProductPage } = require('./product-page.cjs');
const { createProductController, witnessAdapter } = require('./product-controller.cjs');
const { createProductDisplay } = require('./product-display.cjs');
const { beginProductAttempt } = require('./product-private-attempt.cjs');
const { createHaProof } = require('./ha-proof.cjs');
const { createHaTransport } = require('./ha-transport.cjs');
const screen = require('./product-screen.cjs');

const gatewayReady = '/tmp/crow-screens/gateway.ready';
// Only the no-argument supervised entrypoint selects a LAN receiver.
const panelHost = Symbol('supervised panel host');
// The App ships only on amd64; local ARM64 integration uses its own stock bridge.
const stockBridgeHash = {
  x64: '30f5848d9c611731e2868590b8b0c7d5a8ad019fd09ded3b489c21f03eb88139',
  arm64: '7367d4e7fd1b4994c1643a05c7570250b3f2539c4cac6d5bae94095dabe83598'
}[process.arch];
const stockGatewayHash = 'f7db8da70721169d54630831b2e4de6243f19ed6fbded2acc86cf661af4dc5d8';

function leafPin(pem) {
  return createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');
}

function readPin() {
  return leafPin(fs.readFileSync('/data/tls/cert.pem'));
}

function readOptions() {
  try {
    return fs.readFileSync('/data/options.json', 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function start(env, optionsText, spawnChild = spawn) {
  if (env.GUITION_MODE !== 'standalone') throw Error('configuration rejected');
  const child = spawnChild('/bin/bash', ['/opt/guition/stock-run'], {
    cwd: '/app',
    env: childEnv(env, optionsText),
    // Stock browser diagnostics include navigation URLs and unparsed IPC.
    stdio: 'ignore'
  });
  if (env.GUITION_MODE === 'standalone') {
    // Bound the entire pilot, independently of client activity or dashboard readiness.
    let force;
    const deadline = setTimeout(() => {
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, 15 * 60 * 1000);
    child.once('close', () => {
      clearTimeout(deadline);
      clearTimeout(force);
    });
  }
  return child;
}

function forwardSignals(child, source = process) {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const forward = () => child.kill(signal);
    source.on(signal, forward);
    child.once('close', () => source.off(signal, forward));
  }
}

// Resolves undefined when the time is up. The work itself goes on.
async function within(work, ms) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

async function startOwnedBridge({ display, onLoss, signal,
  executable = '/app/bridge',
  socket = '/tmp/crow-screens/1/bridge.sock',
  tlsCert = '/data/tls/cert.pem', tlsKey = '/data/tls/key.pem',
  spawnChild = spawn, ready = () => fs.statSync(socket, { throwIfNoEntry: false })?.isSocket() }) {
  if (!stockBridgeHash || typeof onLoss !== 'function' ||
      createHash('sha256').update(fs.readFileSync(executable)).digest('hex') !== stockBridgeHash ||
      !fs.statSync(tlsCert).isFile() || !fs.statSync(tlsKey).isFile())
    throw Error('bridge startup rejected');
  const env = {
    PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8',
    DISPLAY: display.display, XAUTHORITY: display.authority,
    IPC_SOCKET: socket, CDP_URL: 'http://127.0.0.1:9222',
    HA_BASE: 'http://homeassistant:8123', AUTOLOGIN_GRACE_MS: '2147483647',
    SCREEN_ID: '1', SCREEN_COUNT: '1', FRAMEBUFFER_PATH: display.framebuffer,
    FRAMEBUFFER_DIR: path.dirname(display.framebuffer), WS_BIND_ADDRESS: '127.0.0.1',
    TRUST_GATEWAY_METADATA: '1', SCREEN_WS_PORT: '13000', WS_PORT: '3000',
    JOBS: '1', TLS_CERT: tlsCert, TLS_KEY: tlsKey, MAX_CLIENTS: '1'
  };
  const args = ['--port', '13000', '--socket', socket, '--width', '1280', '--height', '800',
    '--tile', '256', '--fps', '15', '--quality', '80', '--full-frame-every', '0',
    '--max-queue', '131072', '--input-boost-ms', '400', '--input-boost-fps', '60',
    '--encode-nice', '5', '--min-quality', '40', '--refine-quality', '95',
    '--refine-idle-ms', '250', '--refine-tiles', '1', '--max-clients', '1',
    '--max-message-size', '65536', '--tls-cert', tlsCert, '--tls-key', tlsKey,
    '--url-base', 'http://homeassistant:8123'];
  const child = spawnChild(executable, args, { cwd: '/app', env, detached: true, stdio: 'ignore' });
  let stopping = false, lost = false, closing;
  const loss = () => {
    if (stopping || lost) return;
    lost = true;
    onLoss();
  };
  const settled = new Promise(resolve => {
    child.once('error', loss);
    child.once('close', () => { loss(); resolve(); });
  });
  function close() {
    if (!closing) closing = (async () => {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await within(settled, 1200);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      if (!await within(settled.then(() => true), 1000)) throw Error('bridge shutdown rejected');
    })();
    return closing;
  }
  try {
    for (let i = 0; i < 100 && !lost && !signal?.aborted && child.exitCode === null; i++) {
      if (ready() && !lost && child.exitCode === null) return Object.freeze({ close });
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('bridge startup rejected');
  } catch {
    const cancelled = signal?.aborted && !lost;
    try { await close(); }
    catch { throw Error('bridge startup rejected:cleanup'); }
    throw Error('bridge startup rejected' + (cancelled ? ':cancelled' : ''));
  }
}

// Product-only tunnel to the already-owned loopback bridge. No public socket,
// request parsing policy or stock module changes are introduced here.
async function startOwnedPrivateGateway({
  stock = '/app/screen_gateway.js', expectedHash = stockGatewayHash,
  cert = fs.readFileSync('/data/tls/cert.pem'),
  key = fs.readFileSync('/data/tls/key.pem'),
  createGateway
} = {}) {
  let gateway;
  try {
    if (createHash('sha256').update(fs.readFileSync(stock)).digest('hex') !== expectedHash)
      throw Error('gateway startup rejected');
    const factory = createGateway ?? require(stock).createGateway;
    if (typeof factory !== 'function') throw Error('gateway startup rejected');
    gateway = factory({ host: '127.0.0.1', port: 13001, count: 1, maxClients: 1,
      cert, key });
    await gateway.start();
    const address = gateway.address();
    if (address?.address !== '127.0.0.1' || address?.family !== 'IPv4' ||
        address?.port !== 13001) throw Error('gateway startup rejected');
    let closing;
    return Object.freeze({ port: 13001, close: () => (closing ??= gateway.stop()) });
  } catch {
    try { await gateway?.stop(); } catch { /* Startup already refused. */ }
    throw Error('gateway startup rejected');
  }
}

const backoff = tries => Math.min(30, 2 ** tries) * 1000;

// Only an explicit wrong password from Home Assistant counts here. The delay
// belongs to a source address, so one bad device cannot lock out the panel.
function createLoginDelays(now = () => performance.now()) {
  const known = new Map();
  let shared;
  const quiet = entry => now() - entry.last >= 5 * 60 * 1000;
  function find(address) {
    for (const [key, entry] of known) if (quiet(entry)) known.delete(key);
    if (shared && quiet(shared)) shared = undefined;
    return known.get(address) ?? shared;
  }
  return Object.freeze({
    delayed: address => now() < (find(address)?.until ?? -Infinity),
    accepted: address => { known.delete(address); },
    refused(address) {
      find(address);
      let entry = known.get(address);
      if (!entry) {
        entry = { refusals: 0 };
        if (known.size < 16) known.set(address, entry);
        else entry = shared ??= entry;
      }
      entry.last = now();
      entry.until = entry.last + backoff(entry.refusals++);
    }
  });
}

// Tokens that Home Assistant issued but could not take back yet. Only the
// proof's own function is kept here, never the token.
function createRevocations({ onDone, onRefused }) {
  const held = new Set();
  let timer, tries = 0, running, stopping = false, failed = false;
  const last = new Set();
  async function revoke(work, ms) {
    let result;
    try { result = await work(ms); } catch { /* Same as no connection. */ }
    if (result === 'revoked' || result === 'refused') held.delete(work);
    if (result === 'refused') failed = true;
    return result;
  }
  function schedule() {
    if (stopping || running || timer || !held.size) return;
    timer = setTimeout(run, backoff(tries++));
  }
  function run() {
    clearTimeout(timer);
    timer = undefined;
    if (stopping || running || !held.size) return;
    running = (async () => {
      let refused = false;
      for (const work of [...held]) if (await revoke(work, 5000) === 'refused') refused = true;
      running = undefined;
      if (stopping) return;
      if (refused) return onRefused();
      if (held.size) return schedule();
      tries = 0;
      onDone();
    })();
  }
  function finish(work) {
    const attempt = Promise.resolve(running).then(() => {
      if (held.has(work)) return revoke(work, 4000);
    }).finally(() => last.delete(attempt));
    last.add(attempt);
  }
  return Object.freeze({
    pending: () => held.size > 0, retry: run,
    add(work, final = false) {
      held.add(work);
      if (!stopping) schedule();
      else if (!final) finish(work);
    },
    stop() {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      for (const work of held) finish(work);
    },
    async settled() {
      while (last.size) await Promise.all(last);
      return !held.size && !failed;
    }
  });
}

// Both logins of a connection use this. The deadline only ends the attempt:
// the proof itself still revokes a token that was already requested.
function authenticator(prove, { stopping, onLogin } = {}) {
  return async ({ username, password, signal, report }) => {
    const now = performance.now(), either = new AbortController();
    const abort = () => either.abort();
    const sources = [signal, stopping].filter(Boolean);
    for (const source of sources) {
      if (source.aborted) abort();
      else source.addEventListener('abort', abort, { once: true });
    }
    try {
      return await prove({ username, password, signal: either.signal, deadline: now + 20000,
        cleanupDeadline: now + 24000, ...(stopping && { stopping }),
        report(result) {
          report?.(result);
          onLogin?.(result);
        } });
    } finally {
      for (const source of sources) source.removeEventListener('abort', abort);
    }
  };
}

async function startOwnedProductController({ socket, binding, dashboard, original,
  epoch, current, currentBinding, attempt, onLoss, onConfigured, login }) {
  const origin = 'http://homeassistant:8123';
  const WebSocket = createRequire('/app/browser_ctl.js')('ws');
  const transport = createHaTransport({ origin, WebSocket });
  const prove = createHaProof({ origin, route: epoch ? epoch.route : binding.dashboard_path,
    userId: binding.user_id, username: binding.login, ...transport });
  const stream = net.createConnection(socket);
  try {
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('product controller rejected')), 2000);
      stream.once('connect', () => { clearTimeout(deadline); resolve(); });
      stream.once('error', () => { clearTimeout(deadline); reject(Error('product controller rejected')); });
    });
    if (!current()) {
      stream.destroy();
      return;
    }
    return createProductController({ socket: stream, binding, dashboard, original, attempt,
      epoch, current, currentBinding, onLoss, onConfigured,
      authenticate: authenticator(prove, login) });
  } catch {
    stream.destroy();
    throw Error('product controller rejected');
  }
}

function makeOwnedProductDisplay({ binding, original, dashboard, display, attempt,
  epoch, current, session, configured, onLoss, onPong, retireExpectedReceiver, onAuthenticatedRequest,
  profile, sustained, remoteHost, onRefused, backing, onBacking, accepted, login }) {
  const origin = 'http://homeassistant:8123';
  const WebSocket = createRequire('/app/browser_ctl.js')('ws');
  const transport = createHaTransport({ origin, WebSocket });
  const prove = createHaProof({ origin, route: epoch ? epoch.route : binding.dashboard_path,
    userId: binding.user_id, username: binding.login, ...transport });
  return createProductDisplay({
    binding, profile, sustained, remoteHost, original, dashboard, display, attempt, configured, onLoss, onPong,
    epoch, current, session, retireExpectedReceiver, onAuthenticatedRequest,
    onRefused, backing, onBacking, accepted, ws: WebSocket,
    createWitness: () => witnessAdapter(original, dashboard, binding, epoch),
    authenticate: authenticator(prove, login)
  });
}

async function startOwnedReceiver({ owner, [panelHost]: remoteHost, cert = '/data/tls/cert.pem',
  key = '/data/tls/key.pem', createServer = tls.createServer, onLoss,
  admit = () => true, onAccept = () => {} }) {
  if (typeof owner?.accept !== 'function' || typeof onLoss !== 'function')
    throw Error('product receiver rejected');
  const lan = remoteHost !== undefined;
  const listen = lan ? '0.0.0.0' : '127.0.0.1';
  let server;
  const sockets = new Set();
  let stopping = false, handshake;
  const loss = () => { if (!stopping) onLoss(); };
  try {
    server = createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key),
      requestCert: false, rejectUnauthorized: false }, socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      const began = handshake?.began ?? performance.now();
      clearTimeout(handshake?.timer);
      try {
        owner.accept(socket);
        onAccept(socket.remoteAddress, began);
      } catch { socket.destroy(); }
    });
    server.on('connection', socket => {
      if (lan && (!privateIPv4(socket.remoteAddress) || admit(socket.remoteAddress) !== true))
        return socket.destroy();
      sockets.add(socket);
      // Only one connection exists at a time. Node's own handshake limit
      // starts again with every byte, so it cannot bound a trickled one.
      const timer = setTimeout(() => socket.destroy(), 10000);
      handshake = { timer, began: performance.now() };
      socket.once('close', () => {
        clearTimeout(timer);
        sockets.delete(socket);
      });
    });
    server.maxConnections = 1;
    await new Promise((resolve, reject) => {
      const failed = error => reject(error);
      server.once('error', failed);
      server.once('listening', () => server.removeListener('error', failed));
      server.listen(3000, listen, resolve);
    });
    server.on('error', loss);
    server.on('close', loss);
    const address = server.address();
    if (address?.address !== listen || address.family !== 'IPv4' || address.port !== 3000)
      throw Error();
    let closing;
    return Object.freeze({ close: () => (closing ??= new Promise((resolve, reject) => {
      stopping = true;
      for (const socket of sockets) socket.destroy();
      server.close(error => error ? reject(error) : resolve());
    })) });
  } catch {
    stopping = true;
    for (const socket of sockets) socket.destroy();
    try { server?.close(); } catch { /* Startup never reached listen. */ }
    throw Error('product receiver rejected');
  }
}

// Ingress reaches the App on its container IPv4 interface. This port has no
// host mapping. The adapter checks the actual Supervisor peer on every request.
function ownSetupListener(original, browserOrigin, createServer, onLoss) {
  const { activatePanelSetup } = require('./panel-setup.cjs');
  const view = activatePanelSetup({ mode: 'setup', browserOrigin, original });
  let server, closing, listening = false;
  const ready = new Promise((resolve, reject) => {
    function lost() {
      if (closing) return;
      if (listening) onLoss();
      else reject(Error('setup listener rejected'));
    }
    server = createServer(view.handle);
    server.on('error', lost);
    server.on('close', lost);
    server.once('listening', () => {
      const address = server.address();
      if (address?.address !== '0.0.0.0' || address.port !== 8099) return lost();
      listening = true;
      resolve();
    });
    server.listen(8099, '0.0.0.0');
  });
  function close() {
    if (!closing) {
      const drained = view.shutdown();
      closing = (async () => {
        // Join an outstanding bind even if a signal arrived during startup.
        await ready.catch(() => {});
        const stopped = new Promise((resolve, reject) => {
          if (!server) return resolve();
          // Allow the Finish response to flush, but bound idle/partial requests.
          const cutoff = setTimeout(() => server.closeAllConnections(), 3000);
          server.close(error => {
            clearTimeout(cutoff);
            if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(Error('setup close failed'));
            else resolve();
          });
        });
        try { await stopped; } finally { await drained; }
      })();
    }
    return closing;
  }
  return { ready, done: view.done, close };
}

// Serialized into the original page. Only the identity verdict leaves it.
async function panelSignedIn(userId) {
  const hass = document.querySelector('home-assistant')?.hass;
  const connection = hass?.connection;
  const socket = connection?.socket;
  const matches = user => user?.id === userId && user.is_admin === false && user.is_owner === false;
  function connected() {
    const current = document.querySelector('home-assistant')?.hass;
    return window.location.origin === 'http://homeassistant:8123' &&
      !/^\/auth(?:\/|$)/.test(window.location.pathname) &&
      document.getElementById('ha-launch-screen') === null &&
      current?.connected === true && current.connection === connection &&
      connection?.connected === true && connection.socket === socket &&
      socket?.readyState === 1 && socket.url === 'ws://homeassistant:8123/api/websocket' &&
      matches(current.user);
  }
  if (!connected()) return false;
  const user = await hass.callWS({ type: 'auth/current_user' });
  return matches(user) && connected();
}

function privateDirectoryId(name) {
  const stat = fs.lstatSync(name, { bigint: true });
  if (stat.mode !== 0o40700n || stat.uid !== BigInt(process.getuid()))
    throw Error('scratch directory rejected');
  return `${stat.dev}:${stat.ino}`;
}

function createAppScratch() {
  const dir = fs.mkdtempSync('/tmp/guition-panel-');
  const id = privateDirectoryId(dir);
  const socket = dir + '/bridge.sock';
  let bound;
  function inspect() {
    if (privateDirectoryId(dir) !== id) throw Error('scratch directory changed');
    const stat = fs.lstatSync(socket, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isSocket() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n)
      throw Error('bridge socket rejected');
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
  }
  return {
    socket,
    bridgeReady() {
      bound = inspect();
      if (!bound) throw Error('bridge socket missing');
    },
    close() {
      // The bridge may already have unlinked its socket. Never sweep the directory.
      const current = inspect();
      if (current) {
        if (current !== bound) throw Error('bridge socket changed');
        fs.unlinkSync(socket);
      }
      fs.rmdirSync(dir);
    }
  };
}

// Return literals only. Never stringify a thrown error, request or peer value.
function fixed(value, allowed) {
  return allowed.find(label => label === value) ?? 'unknown';
}

function recoveryDetail(recovery, reason) {
  if (!recovery) return '';
  const trigger = fixed(recovery.trigger, ['navigation', 'page', 'transport']);
  const link = fixed(recovery.link, ['panel', 'private', 'page']);
  let detail = ` trigger=${trigger} link=${link}`;
  if (reason === 'retirement-failed') {
    const step = fixed(recovery.retirement?.step, ['withdraw', 'registration', 'removal', 'arm',
      'attempt-close', 'display-drain', 'display-terminal', 'display-writes', 'display-input',
      'display-cleanup', 'input-join', 'input-cancel', 'startup-join', 'receiver-close',
      'controller-close', 'panel-counter']);
    detail += ` step=${step}`;
  }
  return detail;
}

function kioskFailure(component, reason, phase, stage, confirmations, elapsed, now, observations = {},
  event = 'failure') {
  const origin = fixed(component, ['display', 'private', 'renderer', 'dashboard', 'bridge',
    'controller', 'listener', 'recovery', 'login']);
  const current = fixed(phase, ['setup', 'receiver-request', 'receiver-proof', 'receiver-witness',
    'private-open', 'await-frame', 'native-stream', 'native-limit', 'native-covered', 'native-parse',
    'receiver-screen', 'public-101', 'public-admitted', 'baseline-written', 'renewal-check',
    'post-pong-check', 'confirmed-1', 'confirmed-2', 'renewed', 'receiver-stopped', 'recovering',
    'pause', 'private-refresh', 'visibility']);
  const controller = fixed(stage, ['waiting', 'request', 'proof', 'page-witness', 'response',
    'await-configure', 'configure', 'configured']);
  const causes = ['request-refused', 'auth-refused', 'witness-refused', 'proof-cleanup',
    'private-open-refused', 'upgrade-refused', 'websocket-refused', 'transport-closed',
    'dashboard-refused', 'identity-refused', 'screen-refused', 'screen-changed', 'screen-mismatch',
    'screen-backing', 'screen-format', 'deadline-pre-pong', 'deadline-post-pong', 'native-parse',
    'native-queue', 'input-refused', 'product-refused', 'product-native', 'product-tls-connect',
    'product-tls-eof', 'product-tls-pin', 'product-tls-timeout', 'product-upgrade-timeout',
    'product-upgrade-write', 'product-upgrade-header', 'product-upgrade-transport',
    'product-upgrade-eof', 'product-upgrade-closed', 'product-upgrade-http-400',
    'product-upgrade-http-401', 'product-upgrade-http-403', 'product-upgrade-http-404',
    'product-upgrade-http-429', 'product-upgrade-http-500', 'product-upgrade-http-502',
    'product-upgrade-http-503', 'product-upgrade-http-other', 'renderer-lost', 'dashboard-lost',
    'bridge-lost', 'controller-lost', 'listener-lost', 'retirement-failed', 'rearm-failed',
    'recovery-timeout', 'pause', 'private-refresh', 'visibility', 'invalid-url', 'invalid-display',
    'screen-timeout', 'panel-protocol', 'request-timeout', 'connection-timeout',
    'login-refused', 'login-interrupted', 'token-unknown', 'token-refused', 'account-refused',
    'display-lost', 'display-test', 'sign-in', 'account', 'forbidden-address', 'page-unanswered',
    'binding-changed', 'renderer'];
  const cause = fixed(reason, causes);
  const check = fixed(observations.check ?? cause, [...causes, 'baseline-limit', 'baseline-mask',
    'packet-limit', 'update-budget', 'private-inactive', 'private-unaccepted', 'pause-io', 'resume-io',
    'configuration', 'display-loss', 'expired-credit', 'update-submission', 'update-completion',
    'terminal-error', 'terminal-unread', 'challenge']);
  const bounded = n => Number.isFinite(n) ? Math.min(0xffffffff, Math.max(0, Math.floor(n))) : 0;
  const { pong1, messages, bytesWritten, seen, valid, firstEvent } = observations;
  const measure = n => !Number.isFinite(pong1) ? 'unavailable' :
    Number.isFinite(n) && n >= 0 ? bounded(n) : 'unknown';
  const offset = at => at === undefined && Number.isFinite(pong1) ? 'none' :
    measure(Number.isFinite(at) && Number.isFinite(pong1) ? at - pong1 : NaN);
  // An owner failure is itself the local shutdown trigger when no earlier
  // stream or display event was observed. A close/error alone gives no direction.
  const first = firstEvent ? fixed(firstEvent.kind, ['end', 'error', 'close', 'shutdown']) : 'shutdown';
  const source = firstEvent ? fixed(firstEvent.source,
    ['stream', 'socket', 'websocket', 'write', 'upgrade', 'display']) : origin;
  const direction = first === 'end' ? 'inbound' : first === 'shutdown' ? 'local' : 'unknown';
  const flow = observations.pressure;
  const metric = key => !flow ? 'unavailable' :
    Number.isFinite(flow[key]) && flow[key] >= 0 ? bounded(flow[key]) : 'unknown';
  const write = flow && flow.writeMs === undefined ? 'none' : metric('writeMs');
  return `guition kiosk ${event}: source=${origin} phase=${current} reason=${cause}` +
    ` controller=${controller} pongs=${bounded(confirmations)} elapsed_ms=${bounded(elapsed)}` +
    ` pong1_age_ms=${offset(now)} update_messages=${measure(messages)} update_bytes=${measure(bytesWritten)}` +
    ` ping2_seen_ms=${offset(seen)} ping2_valid_ms=${offset(valid)}` +
    ` first_event=${first} event_source=${source} direction=${direction} event_ms=${offset(firstEvent ? firstEvent.at : now)}` +
    ` check=${check} queue_bytes=${metric('queued')} peak_bytes=${metric('peak')}` +
    ` inflight_bytes=${metric('inflight')} private_unread_bytes=${metric('unread')}` +
    ` paused=${metric('paused')} pause_count=${metric('pauseCount')} pause_ms=${metric('pauseMs')} write_ms=${write}`;
}

// Faults of one connection or of the page behind it. Everything else, also an
// unknown code, stops the App: only the owner of a resource can declare it lost.
const recoverable = new Set(['request-refused', 'upgrade-refused', 'websocket-refused',
  'transport-closed', 'panel-protocol', 'connection-timeout', 'deadline-pre-pong', 'deadline-post-pong',
  'dashboard-refused', 'identity-refused', 'witness-refused', 'screen-refused', 'screen-changed',
  'screen-mismatch', 'screen-timeout', 'input-refused', 'login-refused', 'login-interrupted',
  'pause', 'visibility']);
// The page answered, but the screen did not follow it. Only a display test can
// tell a healthy still page from a lost display.
const suspectScreen = new Set(['screen-mismatch', 'screen-timeout']);
// The App itself refused, on a page it still trusts. The page owner looks again
// when the page is the cause, but not every cause is known. So count these.
const ownRefusals = new Set(['witness-refused', 'dashboard-refused', 'identity-refused',
  'screen-refused', 'screen-changed', 'input-refused']);
// The limit for a whole login counts only while the App itself is at work: not
// during the login at Home Assistant, nor once the panel has to answer.
const ownWork = new Set(['receiver-witness', 'private-open', 'private-refresh', 'await-frame',
  'native-stream', 'native-covered', 'receiver-screen']);

async function kiosk(env, optionsText, ports) {
  // An explicit standalone entry point; the bridge is opt-in and loopback-only.
  childEnv(env, optionsText);
  if (Object.hasOwn(env, 'GUITION_PRODUCT_INTERACTIVE') &&
      (env.GUITION_PRODUCT_INTERACTIVE !== '1' ||
        env.GUITION_BRIDGE_LIFECYCLE !== '1'))
    throw Error('product interactive rejected');
  if (Object.hasOwn(env, 'GUITION_PRODUCT_SUSTAINED') &&
      (env.GUITION_PRODUCT_SUSTAINED !== '1' ||
        env.GUITION_PRODUCT_INTERACTIVE !== '1' ||
        env.GUITION_BRIDGE_LIFECYCLE !== '1'))
    throw Error('product sustained rejected');
  const persistent = Object.hasOwn(env, 'GUITION_PRODUCT_PERSISTENT');
  if (persistent && (env.GUITION_PRODUCT_PERSISTENT !== '1' ||
      env.GUITION_PRODUCT_SUSTAINED !== '1' || env.GUITION_PRODUCT_INTERACTIVE !== '1' ||
      env.GUITION_BRIDGE_LIFECYCLE !== '1'))
    throw Error('product persistent rejected');
  if (env.GUITION_MODE !== 'standalone') throw Error('kiosk mode rejected');
  const setupOnly = Object.hasOwn(ports ?? {}, 'setup');
  const remoteHost = ports?.[panelHost];
  if (remoteHost !== undefined && (!persistent || setupOnly)) throw Error('panel mode rejected');
  const browserOrigin = setupOnly ? ports.setup?.browserOrigin : undefined;
  if (setupOnly && (!persistent || typeof browserOrigin !== 'string' ||
      !URL.canParse(browserOrigin) || !/^https?:\/\//.test(browserOrigin) ||
      new URL(browserOrigin).origin !== browserOrigin))
    throw Error('setup option rejected');
  if (Object.hasOwn(env, 'GUITION_BRIDGE_LIFECYCLE') &&
      env.GUITION_BRIDGE_LIFECYCLE !== '1') throw Error('bridge mode rejected');
  const { directory = '/dev/shm/crow-screen-1', base = '/tmp/crow-screens/1',
    source = process, announce = console.log, supervisedScratch = false,
    startKiosk = startOwnedKiosk, startBridge = startOwnedBridge,
    createSetupServer = http.createServer,
    startController = startOwnedProductController,
    startGateway = startOwnedPrivateGateway,
    makeProductDisplay = makeOwnedProductDisplay,
    startReceiver = startOwnedReceiver,
    testDisplay = screen.testProductDisplay, colourOnScreen = screen.colourOnScreen,
    createAcceptedDifference = screen.createAcceptedDifference,
    beginAttempt = ({ binding, onNative, onLoss, current }) =>
      beginProductAttempt({ binding, pin: readPin(), onNative, onLoss, current }),
    makeProductPage = createProductPage,
    readBinding = readProductBinding } = ports ?? {};
  const productBinding = env.GUITION_BRIDGE_LIFECYCLE === '1' ?
    validateProductBinding(readBinding()) : null;
  if (!supervisedScratch) {
    fs.mkdirSync('/tmp/crow-screens', { recursive: true, mode: 0o700 });
    fs.mkdirSync(base, { mode: 0o700 });
  }
  fs.mkdirSync(directory, { mode: 0o700 });
  const displayId = supervisedScratch && privateDirectoryId(directory);
  let owned, bridge, dashboard, controller, gateway, attempt, productDisplay, receiver, session;
  // One bridge, one private open per generation. Stock numbers panels from 1,
  // independently of auth request IDs and the browser touch pointer.
  let panelNumber = 1;
  let setupOwner, resolveSetup, cancelled = false;
  let readyAt, diagnosticsClosed = false;
  let timer, stopping, kioskStartup, bridgeStartup, controllerStartup, gatewayStartup,
    receiverStartup, confirmations = 0, generation, initialGeneration, recovering,
    rearm, retiring, resumePending, returnTimer;
  // The current connection: its address and one limit for the whole login or
  // page change. The framebuffer file and the display test outlive connections.
  let peer, loginLeft = false, deadline, backing, displayTests = 0, testDue = false, colour, accepted;
  let refusals = 0, unseen = 0, unseenSince, unseenLast, workSince, liveSince, freshDue = false;
  const reported = new Map();
  const ending = new AbortController();
  const delays = createLoginDelays();
  const tokens = createRevocations({ onDone: () => resume(),
    onRefused: () => fatal('login', 'token-refused') });
  const navigable = remoteHost !== undefined;
  const interactive = env.GUITION_PRODUCT_INTERACTIVE === '1';
  const sustained = env.GUITION_PRODUCT_SUSTAINED === '1';
  let scratch, socket;
  const origin = 'http://homeassistant:8123';
  async function startPanel() {
    if (setupOnly) throw Error('setup cannot start panel');
    bridgeStartup = Promise.resolve(startBridge({ display: owned.display, socket, signal: ending.signal,
      onLoss: () => fatal('bridge', 'bridge-lost') }));
    bridge = await bridgeStartup;
    scratch?.bridgeReady();
    if (stopping || owned.loss()) throw Error('bridge startup rejected');
    if (recovering) return resume();
    if (persistent && !dashboard.ready())
      throw Error('bridge startup rejected');
    const epoch = navigable ? dashboard.epoch() : undefined;
    if (navigable && (!epoch || !dashboard.current(epoch))) throw Error('dashboard rejected');
    initialGeneration = { epoch };
    await begin(initialGeneration);
  }

  // Chromium starts on a local page. The App's page owner loads the dashboard
  // itself; in every other mode nobody else would load Home Assistant. Any
  // other address stays where it is, so an untrusted page is still refused.
  async function openHome({ page, verify }) {
    if (!page.url?.().startsWith('data:')) return;
    await page.goto(origin + '/', { waitUntil: 'commit', timeout: 10000 });
    // The target's own address can follow a moment after the page's.
    for (let i = 0; i < 30 && !stopping && await verify() !== true; i++)
      await new Promise(resolve => setTimeout(resolve, 100));
    // A stop has already closed what there was; start nothing after it.
    if (stopping || owned.loss()) throw Error('kiosk startup rejected');
  }

  async function startSetup() {
    const { original } = owned;
    const { page } = original;
    const trusted = () => !stopping && !owned.loss() && page.url().startsWith(origin + '/');
    // A redirect to the sign-in page moves the page's and the target's address
    // a moment apart. Only that may settle, within 3 s; all else is refused.
    for (let i = 0, agreed = false; !agreed; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 100));
      if (!trusted()) throw Error('setup page rejected');
      agreed = await original.verify() === true;
      if (!trusted() || (!agreed && (i === 30 || await original.owned() !== true)))
        throw Error('setup page rejected');
    }
    const done = new Promise(resolve => { resolveSetup = resolve; });
    setupOwner = ownSetupListener(original, browserOrigin, createSetupServer, fatal);
    await setupOwner.ready;
    if (stopping || owned.loss()) throw Error('setup stopped');
    setupOwner.done.then(async result => {
      await setupOwner.close();
      if (stopping) return;
      if (result !== 'finished' || owned.loss()) return stop();
      // Only after the last remote action and listener have both retired.
      dashboard = makeProductPage({ original, binding: productBinding, origin, onLoss: fatal });
      awaitPanelLogin();
    }).catch(fatal);
    return Object.freeze({ done, close: () => stop() });
  }

  // The App waits for its page as long as needed. The page owner does all of
  // it: a signed-in panel account on the configured dashboard, no open dialog.
  async function openPanel() {
    await startPanel();
    if (stopping) return;
    announce('guition kiosk ready');
    if (supervisedScratch) readyAt = performance.now();
  }

  // Give the operator the original browser immediately. Wait passively for HA
  // to finish native sign-in; never start the panel on the sign-in surface.
  function awaitPanelLogin() {
    const { original } = owned;
    const { page } = original;
    const expected = origin + productBinding.dashboard_path;
    const prompt = page.locator('ha-store-auth-card:visible, ha-authorize:visible, ' +
      'ha-dialog:visible, [role="dialog"]:visible, input[type="password"]:visible');
    // Redirects can discard the execution context. Uncertainty means wait.
    const remember = setupOnly && page.getByRole('checkbox', {
      name: 'Keep me logged in', exact: true
    });
    async function blocked() {
      try { return await prompt.count() !== 0 || (setupOnly && await remember.count() !== 0); }
      catch { return true; }
    }
    let navigated = false, started = false;
    timer = setTimeout(fatal, setupOnly ? 30000 : 15 * 60 * 1000);
    function schedule() {
      if (!stopping) returnTimer = setTimeout(() => {
        poll().catch(() => { if (!stopping) fatal(); });
      }, 200);
    }
    async function poll() {
      if (stopping || owned.loss()) return;
      if (!started) {
        const url = page.url();
        if (!url.startsWith(origin + '/') || /^\/auth(?:\/|$)/.test(new URL(url).pathname) ||
            await original.verify() !== true || stopping || await blocked() || stopping)
          return schedule();
        const signedIn = await page.evaluate(panelSignedIn, productBinding.user_id)
          .catch(() => false);
        if (signedIn !== true || stopping || await blocked() ||
            await original.verify() !== true || stopping || owned.loss() || page.url() !== url)
          return schedule();
        if (url !== expected) {
          if (navigated) throw Error('dashboard redirect rejected');
          navigated = true;
          await page.goto(expected, { waitUntil: 'domcontentloaded' });
          return schedule();
        }
        dashboard.start();
        started = true;
      }
      if (!dashboard.ready() || await blocked() || stopping) return schedule();
      if (await original.verify() !== true || stopping || owned.loss() ||
          page.url() !== expected || !dashboard.ready()) throw Error('dashboard rejected');
      if (setupOnly) {
        if (await page.evaluate(panelSignedIn, productBinding.user_id) !== true || stopping ||
            await blocked() || await original.verify() !== true || stopping || owned.loss() ||
            page.url() !== expected || !dashboard.ready()) throw Error('setup rejected');
        return stop(false, true);
      }
      clearTimeout(timer);
      await startPanel();
      if (!stopping) announce('guition kiosk ready');
    }
    schedule();
  }
  function fatal(component, reason) {
    if (stopping) return void stop(true).catch(() => { source.exitCode = 1; });
    if (readyAt !== undefined && !diagnosticsClosed) {
      diagnosticsClosed = true;
      try {
        const phase = recovering && !generation ?
          (session?.channel ? 'pause' : 'recovering') : productDisplay?.phase?.();
        const now = performance.now();
        const evidence = recovering?.retirement ?? snapshot(generation);
        console.error(kioskFailure(component, reason, phase, evidence.stage,
          evidence.pongs, now - readyAt, now, evidence.observations) + recoveryDetail(recovering, reason));
      } catch { /* Reporting cannot prevent shutdown. */ }
    }
    try {
      if (reason === 'sign-in') console.error('guition panel is not signed in; enable setup and restart the App');
      else if (reason === 'account') console.error('guition panel account refused; enable setup and restart the App');
      else if (readyAt === undefined && component === 'dashboard' && navigable)
        console.error('guition kiosk stopped: reason=' + fixed(reason, ['forbidden-address', 'page-unanswered', 'renderer']));
    } catch { /* Reporting cannot prevent shutdown. */ }
    stop(true).catch(() => { source.exitCode = 1; });
  }
  function bindingCurrent() {
    try {
      const value = validateProductBinding(readBinding());
      return Object.keys(productBinding).every(key => value[key] === productBinding[key]);
    } catch { return false; }
  }
  function current(owner) {
    return !cancelled && !stopping && generation === owner && !owned.loss() &&
      (!owner.session?.negotiated || owner.session.current()) &&
      (!navigable || dashboard.current(owner.epoch));
  }
  // One limit for the whole login or page change, until the image is live. A
  // second page change does not extend it.
  function startDeadline(ms = 25000) {
    if (!navigable || deadline) return;
    workSince = performance.now() + ms - 25000;
    deadline = setTimeout(() => {
      deadline = undefined;
      const channel = session?.channel;
      session?.loss('connection-timeout');
      channel?.close(); // Between two pages no display owns it.
    }, Math.max(0, ms));
  }
  function endDeadline() {
    clearTimeout(deadline);
    deadline = undefined;
  }
  function disconnected() {
    endDeadline();
    steady();
    session = undefined;
  }
  function live() {
    endDeadline();
    displayTests = unseen = 0;
    liveSince ??= performance.now();
    recovered();
  }
  // Only a picture that lasted ends the row that loads the page again: the same
  // fault can return at every first touch. The row that stops the App ends at
  // any picture. That one was proven, and someone may just keep swiping.
  function steady() {
    if (performance.now() - liveSince >= 30000) refusals = 0;
    liveSince = undefined;
  }
  // True when the App has to stop. Every fifth in a row gets a new document. A
  // stop needs twenty without any picture, over at least ten minutes: quicker
  // ones could use up the restarts that Supervisor allows. The time limits
  // inside a login start at nine seconds, and then Home Assistant may be the
  // slow one. That never stops the App.
  function refusedItself() {
    freshDue ||= ++refusals % 5 === 0;
    const now = performance.now();
    if (now - workSince >= 8000) return false;
    if (now - unseenLast >= 300000) unseen = 0; // A quiet time starts a new row.
    unseenLast = now;
    if (!unseen++) unseenSince = now;
    return unseen >= 20 && now - unseenSince >= 600000;
  }
  function recovered() {
    if (!recovering) return;
    const elapsed = Math.max(0, Math.floor(performance.now() - recovering.since));
    const trigger = fixed(recovering.trigger, ['navigation', 'page', 'transport']);
    const link = fixed(recovering.link, ['panel', 'private', 'page']);
    const visible = recovering.visible;
    recovering = undefined;
    if (readyAt !== undefined && !diagnosticsClosed) {
      try {
        announce(`guition kiosk recovered: trigger=${trigger} elapsed_ms=${elapsed} link=${link}` +
          (Number.isFinite(visible) ? ` visible_ms=${visible} resume_ms=${elapsed}` : ''));
      } catch { /* Reporting cannot interrupt the stream. */ }
    }
  }
  // One line per lost connection, but at most one a minute for the same fault.
  function lossLine(component, reason, link = 'panel', evidence = snapshot(generation)) {
    if (readyAt === undefined) return;
    try {
      const now = performance.now();
      const phase = generation ? productDisplay?.phase?.() : session?.channel ? 'pause' : 'recovering';
      return { at: now, key: [component, reason, phase, evidence.stage, link].join(' '),
        text: kioskFailure(component, reason, phase, evidence.stage, evidence.pongs,
          now - readyAt, now, evidence.observations, 'connection lost') +
          recoveryDetail(recovering ?? { trigger: 'transport', link }) };
    } catch { /* Reporting cannot interrupt recovery. */ }
  }
  function reportLoss(line) {
    if (!line || diagnosticsClosed || line.at - (reported.get(line.key) ?? -Infinity) < 60000) return;
    reported.set(line.key, line.at);
    try { console.error(line.text); } catch { /* Reporting cannot interrupt recovery. */ }
  }
  function loginResult(result) {
    const code = result?.code;
    if (typeof result?.revoke === 'function') tokens.add(result.revoke, result.lastAttempt === true);
    if (code === 'password-refused') delays.refused(peer);
    else if (code === 'accepted') delays.accepted(peer);
    else if (!['interrupted', 'token-held'].includes(code)) {
      if (code === 'token-unknown') loginLeft = true;
      fatal('login', code);
    }
  }
  function newSession() {
    const owner = {
      current: () => session === owner && !cancelled && !stopping && !owned.loss() && bindingCurrent(),
      loss(reason) {
        if (session !== owner || cancelled || stopping) return;
        if (!recoverable.has(reason)) return fatal('display', reason);
        if (!bindingCurrent()) return fatal('display', 'binding-changed');
        if (generation && current(generation)) return receiverLoss(generation, reason);
        // The page is changing: the previous display already retires. Drop the
        // rest of the connection with it, including the listener.
        if (session !== owner || generation) return;
        reportLoss(lossLine('display', reason, 'panel', recovering?.retirement));
        disconnected();
        resume();
      },
      visible() {
        if (recovering) recovering.visible = Math.floor(performance.now() - recovering.since);
      },
      resumed() { if (owner.current()) live(); }
    };
    return owner;
  }
  function snapshot(owner) {
    const evidence = { pongs: confirmations };
    try { evidence.stage = (owner?.controller ?? controller)?.stage?.(); } catch { /* Optional evidence. */ }
    try { evidence.observations = owner?.productDisplay?.observations?.(); } catch { /* Optional evidence. */ }
    return evidence;
  }
  function receiverLoss(owner, reason, verifiedClose = false, detail, link = 'panel') {
    if (!current(owner)) return;
    const code = reason === 'product-refused' ? detail ?? reason : reason;
    if (!navigable) {
      // A verified terminal Pong 2 permits retirement, never a live input lease.
      const confirmed = confirmations >= 2 || (confirmations === 1 && verifiedClose === true);
      if (!interactive || !confirmed || reason !== 'transport-closed') return fatal('display', code);
    } else if (!recoverable.has(code)) return fatal('display', code);
    if (suspectScreen.has(code)) {
      // Each of these needs a display test before the listener opens again.
      // After three of them without a live picture, another one is pointless.
      if (displayTests === 3) return fatal('display', 'display-test');
      displayTests++;
      testDue = true;
    }
    if (navigable) {
      steady();
      if (ownRefusals.has(code) ||
          (code === 'connection-timeout' && ownWork.has(owner.productDisplay?.phase?.()))) {
        if (refusedItself()) return fatal('display', code);
      }
    }
    owner.loss = lossLine('display', code, link);
    suspend('transport', link);
  }
  function suspend(trigger, link = 'page', refused = false) {
    if (cancelled || stopping || !bridgeStartup) return;
    recovering ??= { trigger, link, since: performance.now() };
    // The page has already revoked this epoch. Retire by owner reference,
    // not current(), and disarm the private connection in the same turn.
    const old = generation;
    if (!old) return;
    const phase = old.productDisplay?.phase?.();
    if (refused && !['setup', 'renewed'].includes(phase)) {
      // The page owner withdrew the page before the login could report it. That
      // is never Home Assistant leaving, so it counts from the moment a panel
      // connects until its picture has lasted.
      const code = phase === 'receiver-witness' ? 'witness-refused' : 'dashboard-refused';
      if (refusedItself()) return fatal('display', code);
      old.loss = lossLine('display', code, link);
    }
    const channel = old.session?.channel;
    const connected = trigger !== 'transport' && !!channel?.admitted() && channel.open();
    const evidence = recovering.retirement = snapshot(old);
    const confirmed = confirmations > 0;
    generation = null;
    confirmations = 0;
    try {
      evidence.step = 'withdraw';
      if (connected) {
        old.productDisplay.withdrawDisplay();
        old.barrier = channel.pause();
        startDeadline();
      } else {
        disconnected();
        old.productDisplay.withdraw?.();
      }
      evidence.step = 'registration';
      const stage = old.controller?.stage?.();
      // The bridge only sends its first image to a panel it has registered.
      const configured = old.configured || stage === 'configured' || confirmed;
      // It numbers a panel when the private link opens, before asking for a login.
      const opened = !configured && !!old.controller &&
        (stage !== 'waiting' || old.attempt.requested?.() === true);
      old.registered = configured || opened;
      if (configured) {
        evidence.step = 'arm';
        old.controller.armRetirement(panelNumber);
      } else if (opened) {
        // The bridge has this panel or is about to. Its private link stays open
        // until that is certain; closing it then gives the exact removal notice.
        evidence.step = 'removal';
        old.removal = old.controller.removeOnly(panelNumber).then(done => {
          old.attempt.close();
          return done;
        }).catch(() => false);
      } else if (old.attempt.verified()) throw Error();
      if (!opened) {
        evidence.step = 'attempt-close';
        old.attempt.close();
      }
      if (!old.registered && old.controller) {
        old.unregisteredClose = Promise.resolve(old.controller.close()).then(() => true, () => false);
      }
      evidence.step = 'display-drain';
      old.drained = Promise.resolve(connected ? old.productDisplay.joinDisplay() :
        old.productDisplay.close()).catch(() => false);
      retiring = old;
    } catch { return fatal('recovery', 'retirement-failed'); }
    resume();
  }
  async function retire(old) {
    const evidence = recovering.retirement;
    if (old.removal) {
      evidence.step = 'removal';
      if (await old.removal !== true) throw Error();
    }
    if (await old.drained !== true) {
      evidence.step = old.productDisplay.closeFailure?.() ?? 'display-drain';
      throw Error();
    }
    evidence.step = 'startup-join';
    await old.startup;
    await old.starting;
    evidence.step = 'receiver-close';
    if (!session) await closeReceiver();
    evidence.step = 'controller-close';
    if (old.unregisteredClose) {
      if (!await old.unregisteredClose) throw Error();
    } else await old.controller?.close();
    controller = controllerStartup = undefined;
    evidence.step = 'panel-counter';
    if (old.registered && ++panelNumber > 0xffffffff) throw Error();
    if (old.barrier && !await old.barrier && session && !stopping && !cancelled) throw Error();
    if (stopping || cancelled) return;
    // Only now is it an ordinary loss: a failed retirement has its own line.
    reportLoss(old.loss);
    productDisplay = attempt = retiring = recovering.retirement = undefined;
  }
  async function closeReceiver() {
    const old = await receiverStartup ?? receiver;
    receiver = receiverStartup = undefined;
    await old?.close();
  }
  const halted = () => stopping || cancelled || owned.loss();
  // No panel is connected here, so nobody ever sees the test colour.
  async function checkDisplay() {
    testDue = freshDue = false; // It ends with a new document as well.
    const result = await testDisplay({ original: owned.original, display: owned.display, backing,
      current: () => !halted() });
    if (halted()) return;
    const failure = { lost: 'display-lost', backing: 'screen-backing', owner: 'renderer-lost' }[result?.outcome];
    if (failure || !['shown', 'no-answer'].includes(result?.outcome))
      return fatal('renderer', failure ?? 'display-lost');
    colour = result.outcome === 'shown' ? result.colour : undefined;
    accepted = undefined;
    // The page is ready again only as a new document, without the colour.
    dashboard.reload();
  }
  // Briefly wait for the colour to go. If it stays, the next screen check
  // refuses it and counts: waiting here for ever would never stop the App.
  async function acceptDifference(epoch) {
    accepted = { url: epoch.url, document: dashboard.document?.(),
      difference: createAcceptedDifference(colour) };
    for (let left = 20; left && !halted(); left--) {
      if (!colourOnScreen({ display: owned.display, backing, colour })) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    colour = undefined;
  }
  function resume() {
    if (!bridge || !recovering || stopping || cancelled || generation) return;
    if (rearm) {
      resumePending = true;
      return;
    }
    rearm = (async () => {
      // A newer page may have arrived while starting the controller or
      // listener. Always join that start and retire it before trying again.
      if (retiring) await retire(retiring);
      if (halted()) return;
      if (!session) await closeReceiver();
      if (halted() || tokens.pending()) return;
      if (navigable && !bindingCurrent()) return fatal('recovery', 'binding-changed');
      if (testDue) return await checkDisplay();
      if (freshDue) {
        freshDue = false;
        return dashboard.reload();
      }
      let epoch = navigable ? dashboard.epoch() : undefined;
      if (navigable && !epoch) return;
      if (colour !== undefined) await acceptDifference(epoch);
      // The connection may have gone during any wait above.
      while (!session && receiverStartup) await closeReceiver();
      if (halted() || tokens.pending() || testDue) return;
      if (navigable) {
        epoch = dashboard.epoch();
        if (!epoch || !dashboard.current(epoch)) return;
      }
      await begin({ epoch });
    })().catch(() => fatal('recovery', retiring ? 'retirement-failed' : 'rearm-failed'))
      .finally(() => {
        rearm = undefined;
        if (resumePending) {
          resumePending = false;
          resume();
        }
      });
  }
  function begin(owner) {
    generation = owner;
    return owner.startup = startGeneration(owner).catch(error => {
      // A newer loss already retires it and joins each of its own starts.
      if (!navigable || generation === owner || stopping) throw error;
    });
  }
  async function startGeneration(owner) {
    const connected = !!session?.channel;
    if (accepted && (accepted.url !== owner.epoch?.url || accepted.document !== dashboard.document?.()))
      accepted = undefined;
    if (navigable && sustained && interactive) owner.session = session ??= newSession();
    const authority = { epoch: owner.epoch, current: () => current(owner) };
    productDisplay = makeProductDisplay({
      ...authority, session: owner.session, binding: productBinding, remoteHost,
      profile: interactive ? 'product-interactive-v1' : 'product-display-v1',
      sustained,
      original: owned.original, dashboard, display: owned.display,
      attempt: () => owner.attempt, configured: () => owner.controller?.configured() === true,
      onPong: number => {
        if (!current(owner)) return;
        confirmations = number;
        if (number >= 2 && !owner.session?.negotiated) live();
      },
      ...(navigable && {
        backing, accepted: accepted?.difference, login: { stopping: ending.signal, onLogin: loginResult },
        onBacking: value => { backing ??= value; },
        onRefused: reason => {
          if (!current(owner)) return;
          endDeadline();
          reportLoss(lossLine('display', reason));
        }
      }),
      retireExpectedReceiver: () => {
        if (!current(owner) || !owner.controller || !owner.attempt ||
            owner.controller.configured() !== true)
          throw Error('product receiver rejected');
        const retired = owner.controller.close();
        owner.attempt.close();
        return retired;
      },
      ...(recovering || sustained ? { onAuthenticatedRequest: async (password, paint) => {
        if (!current(owner) || (!recovering && !(sustained && owner === initialGeneration)) ||
            owner.attempt.active()) throw Error();
        if (connected) await startIPC();
        if (paint) {
          owner.paint = paint;
          if (!current(owner) || !owner.controller || await paint.verify() !== true ||
              !current(owner) || paint() !== true)
            throw Object.assign(Error('page view changed'), { reason: 'dashboard-refused' });
        }
        await owner.attempt.open(password);
        owner.paint = undefined; // Only the private GET guard borrows this reference.
        if (!current(owner)) throw Error();
      } } : {}),
      onLoss: (reason, verifiedClose, detail) => receiverLoss(owner, reason, verifiedClose, detail)
    });
    owner.productDisplay = productDisplay;
    attempt = beginAttempt({ binding: productBinding,
      current: () => current(owner) && (!owner.paint || owner.paint() === true),
      onNative: bytes => { if (current(owner)) owner.productDisplay.onNative(bytes); },
      onLoss: (reason, accepted) => {
        if (!current(owner)) return;
        if (interactive && confirmations >= 2 && accepted === true &&
            ['product-upgrade-closed', 'product-upgrade-eof',
              'product-upgrade-transport'].includes(reason))
          receiverLoss(owner, 'transport-closed', false, undefined, 'private');
        // The view changed before the private request was sent, not the link.
        else if (reason === 'product-upgrade-write' && owner.paint && owner.paint() !== true)
          receiverLoss(owner, 'dashboard-refused', false, undefined, 'private');
        else fatal('private', reason);
      } });
    owner.attempt = attempt;
    if (!current(owner)) throw Error('product attempt rejected');
    function startIPC() { return owner.starting = connectIPC(); }
    async function connectIPC() {
      controllerStartup = Promise.resolve(startController({ socket, ...authority,
        binding: productBinding, dashboard, original: owned.original,
        currentBinding: readBinding, attempt: owner.attempt,
        onConfigured: () => {
          if (!current(owner)) return;
          owner.configured = true;
          owner.productDisplay.onConfigured();
        },
        ...(navigable && { login: { stopping: ending.signal, onLogin: loginResult } }),
        onLoss: reason => {
          if (!current(owner)) return;
          // The bridge's own login or its page check failed, not the bridge.
          if (navigable && reason === 'login') receiverLoss(owner, 'login-interrupted', false, undefined, 'private');
          else if (navigable && reason === 'page') receiverLoss(owner, 'dashboard-refused', false, undefined, 'private');
          else fatal('controller', 'controller-lost');
        } }));
      controller = owner.controller = await controllerStartup;
    }
    if (connected) {
      owner.receiver = receiver;
      return productDisplay.refresh();
    }
    await startIPC();
    if (!current(owner)) return;
    if (!gateway) {
      gatewayStartup = Promise.resolve(startGateway());
      gateway = await gatewayStartup;
      if (!current(owner)) return;
    }
    receiverStartup = Promise.resolve(startReceiver({ owner: productDisplay, [panelHost]: remoteHost,
      ...(navigable && {
        admit: address => !delays.delayed(address),
        onAccept(address, began) {
          peer = address;
          startDeadline(25000 - (performance.now() - began));
        }
      }),
      onLoss: () => {
        if (owner.session ? session === owner.session : current(owner))
          fatal('listener', 'listener-lost');
      } }));
    receiver = await receiverStartup;
    owner.receiver = receiver;
  }
  // Startup that this stop itself cancelled is not a failure.
  const join = async (startup, value) => {
    try { return await startup ?? value; }
    catch (error) {
      if (!cancelled || !/:cancelled$/.test(error?.message)) source.exitCode = 1;
      return value;
    }
  };
  const step = async work => {
    try { return await work(); }
    catch { source.exitCode = 1; }
  };
  function stop(failed = false, enrolled = false) {
    diagnosticsClosed = true;
    if (!enrolled) cancelled = true;
    if (failed) source.exitCode = 1;
    if (stopping) return stopping;
    const finished = {};
    stopping = new Promise(resolve => { finished.resolve = resolve; });
    // One clock from the first stop signal or fault. Supervisor waits 30 s.
    const mark = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });
    const owners = mark(10000), renderer = mark(23000);
    const force = setTimeout(() => {
      if (!finished.done) source.exitCode = 1;
      source.exit?.(source.exitCode ?? 0);
    }, 25000);
    generation = null;
    for (const pending of [timer, returnTimer, deadline]) clearTimeout(pending);
    // Both logins end now, each with at most one token request and one last
    // revocation of its own. They run beside the rest, not after it.
    ending.abort();
    tokens.stop();
    // Everything abandoned here is a failed stop. Its process ends at 25 s.
    const by = async (work, until) => {
      if (await Promise.race([work.then(() => true), until.then(() => false)]) !== true) source.exitCode = 1;
    };
    void (async () => {
      await by(stopOwners(), owners);
      if (!await Promise.race([tokens.settled(), Promise.resolve().then(() => !tokens.pending())]) || loginLeft) {
        source.exitCode = 1;
        console.error('guition login may still be valid; remove it in the panel user profile in Home Assistant');
      }
      await by(stopRenderer(), renderer);
      resolveSetup?.(enrolled && !cancelled && !source.exitCode ? 'enrolled' : 'cancelled');
      finished.done = true;
      force.unref?.();
      finished.resolve();
    })();
    return stopping;
  }
  async function stopOwners() {
    const channel = session?.channel;
    channel?.close();
    session = undefined;
    try { if (!retiring) productDisplay?.withdraw?.(); }
    catch { source.exitCode = 1; }
    // The outlet's loss signal releases a pending paint. Start disposal
    // before joining the display that is waiting for that very signal.
    const closeDashboard = () => step(() => dashboard?.close());
    const disposing = channel && closeDashboard();
    if (setupOwner) await step(() => setupOwner.close());
    // Join retirement or successful late startup before closing its owners.
    // A pending terminal postcheck still needs the private attempt alive.
    if (rearm) await rearm;
    if (productDisplay?.terminalCheck) await productDisplay.terminalCheck;
    await step(() => attempt?.close());
    await step(async () => { if (await productDisplay?.close() === false) throw Error(); });
    receiver = await join(receiverStartup, receiver);
    await step(() => receiver?.close());
    gateway = await join(gatewayStartup, gateway);
    await step(() => gateway?.close());
    controller = await join(controllerStartup, controller);
    await step(() => controller?.close());
    bridge = await join(bridgeStartup, bridge);
    await step(() => bridge?.close());
    await (disposing ?? closeDashboard());
    await tokens.settled();
  }
  async function stopRenderer() {
    owned = await join(kioskStartup, owned);
    await step(() => owned?.close());
    await step(() => {
      if (supervisedScratch && privateDirectoryId(directory) !== displayId)
        throw Error('display directory changed');
      fs.rmdirSync(directory);
    });
    await step(() => scratch?.close());
  }
  for (const signal of ['SIGINT', 'SIGTERM']) source.once(signal, () => {
    stop().catch(() => { source.exitCode = 1; });
  });
  try {
    if (supervisedScratch) scratch = createAppScratch();
    socket = scratch?.socket ?? base + '/bridge.sock';
    kioskStartup = Promise.resolve(startKiosk({
      directory, attach: !!productBinding, signal: ending.signal,
      ...(persistent ? { persistentPanelUserId: productBinding.user_id } :
        { profile: base + '/chromium' }),
      onLoss: () => {
        if (readyAt === undefined) console.error('guition kiosk lost');
        fatal('renderer', 'renderer-lost');
      }
    }));
    owned = await kioskStartup;
    if (stopping || owned.loss()) throw Error('kiosk startup rejected');
    if (env.GUITION_BRIDGE_LIFECYCLE === '1') {
      if (!owned.original) throw Error('kiosk original page rejected');
      if (!navigable) await openHome(owned.original);
      if (setupOnly) return await startSetup();
      dashboard = makeProductPage({ original: owned.original, binding: productBinding,
        origin,
        ...(navigable ? { startPath: productBinding.dashboard_path,
          onSuspend: reason => suspend(reason === 'navigation' ? 'navigation' : 'page', 'page', reason === 'refused'),
          // A reload ends a touch first. It never waits for a login or token.
          beforeReload: async () => { await retiring?.productDisplay.releaseTouch?.(); },
          onReady: epoch => {
            if (stopping) return;
            tokens.retry();
            if (!bridgeStartup) openPanel().catch(() => { if (!stopping) fatal(); });
            else if (recovering && dashboard.current(epoch)) resume();
          } } : {}),
        onLoss: reason => fatal('dashboard', navigable && ['sign-in', 'account', 'forbidden-address',
          'page-unanswered', 'renderer'].includes(reason) ? reason : 'dashboard-lost') });
      if (navigable) returnTimer = setTimeout(() => { if (!stopping) dashboard.start(); }, 200);
      else if (persistent) awaitPanelLogin();
      else {
        dashboard.start();
        await startPanel();
      }
    }
    if (!sustained) timer = setTimeout(() => {
      stop().catch(() => { source.exitCode = 1; });
    }, 15 * 60 * 1000);
    if (!persistent) announce('guition kiosk ready');
    return productBinding ? Object.freeze({ ...owned, productBinding, dashboard,
      ...(persistent ? { close: () => stop() } : {}),
      async openPrivatePanel(password) {
        if (stopping || sustained || recovering || generation !== initialGeneration ||
            !dashboard.ready() || await owned.original.verify() !== true ||
            stopping || !dashboard.ready()) throw Error('product attempt rejected');
        return attempt.open(password);
      },
      configured: () => !stopping && !recovering && attempt?.verified() === true && dashboard.ready() &&
        controller.configured() === true,
      productConfirmations: () => !stopping ? confirmations : 0,
      productStage: () => recovering ? 'recovering' : productDisplay?.stage?.() ?? 'none',
      allowProductReceiverStop: () => {
        if (stopping || confirmations < 2) throw Error('product receiver rejected');
        productDisplay.allowReceiverClose();
      },
      productReceiverStopped: () => productDisplay?.receiverStopped() === true,
      controllerStage: () => controller?.stage() ?? 'none' }) : owned;
  } catch (error) {
    // A stop during startup cancels it. That is an orderly end, not a fault.
    const ended = cancelled && (source.exitCode ?? 0) === 0;
    await stop(!ended);
    if (ended && !source.exitCode) error.ended = true;
    if (setupOnly) throw Error('setup startup rejected');
    throw error;
  }
}

async function supervised(startup) {
  if (!process.env.SUPERVISOR_TOKEN?.trim() ||
      Object.keys(process.env).some(name => name.startsWith('GUITION_')))
    throw Error('configuration rejected');
  // Supervisor also supplies the legacy name. Never pass it to the stock policy.
  if (Object.hasOwn(process.env, 'HASSIO_TOKEN')) {
    if (process.env.HASSIO_TOKEN !== process.env.SUPERVISOR_TOKEN)
      throw Error('configuration rejected');
    delete process.env.HASSIO_TOKEN;
  }
  // Only reuse the supervised environment checks. Stock receives neither
  // options nor an environment: the owned App has its own strict parser.
  childEnv(process.env, '{}');
  // Playwright and the pinned gateway are also loaded into this process.
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, { PATH: '/usr/bin:/bin', HOME: '/tmp', LANG: 'C.UTF-8' });

  startup.stage = 'options';
  const { parseAppOptions, provisionAppBinding } = require('./app-options.cjs');
  const text = readOptions();
  // A fresh App can lack both the binding and TLS. Give normal startup an
  // actionable diagnostic, but only generate after setup has bound the panel.
  const { setup, remoteHost } = parseAppOptions(text);
  startup.stage = 'tls';
  const { provisionAppTls } = require('./app-tls.cjs');
  if (!setup && provisionAppTls(false) === null) {
    console.error('guition panel TLS missing; enable setup and restart the App');
    process.exitCode = 1;
    return;
  }
  startup.stage = 'binding';
  const ports = provisionAppBinding(text);
  startup.stage = 'tls';
  const pin = ports.setup && provisionAppTls(true);
  // The native frontend and dashboard proof require Core over HTTP on 8123.
  startup.stage = 'kiosk';
  const owned = await kiosk({
    GUITION_MODE: 'standalone',
    URL_BASE: 'http://homeassistant:8123',
    GUITION_BRIDGE_LIFECYCLE: '1',
    GUITION_PRODUCT_INTERACTIVE: '1',
    GUITION_PRODUCT_SUSTAINED: '1',
    GUITION_PRODUCT_PERSISTENT: '1'
  }, undefined, { ...ports, supervisedScratch: true, [panelHost]: remoteHost });
  if (ports.setup) {
    if (await owned.done === 'enrolled') {
      startup.stage = 'tls';
      if (provisionAppTls(false) !== pin) throw Error('panel TLS changed');
      console.log('guition leaf-sha256=' + pin);
      console.log('guition setup enrolled');
    } else {
      console.log('guition setup cancelled');
      process.exitCode = 1;
    }
  }
}

function main() {
  process.umask(0o077);
  if (process.argv.length === 3 && process.argv[2] === 'pin') {
    console.log(readPin());
    return;
  }
  if (process.argv.length === 3 && process.argv[2] === 'kiosk') {
    kiosk(process.env, readOptions()).catch(() => {
      console.error('guition kiosk startup rejected');
      process.exitCode = 1;
    });
    return;
  }
  if (process.argv.length !== 2) throw new Error('invalid invocation');
  if (process.env.GUITION_MODE !== 'standalone' || Object.hasOwn(process.env, 'SUPERVISOR_TOKEN')) {
    const startup = { stage: 'environment' };
    supervised(startup).catch(error => {
      if (error?.ended) return;
      console.error('guition startup rejected: ' + startup.stage);
      process.exitCode = 1;
    });
    return;
  }
  if (Object.hasOwn(process.env, 'GUITION_BRIDGE_LIFECYCLE') ||
      Object.hasOwn(process.env, 'GUITION_PRODUCT_PERSISTENT') ||
      Object.hasOwn(process.env, 'GUITION_PRODUCT_SUSTAINED'))
    throw Error('bridge mode rejected');

  // A stopped container can retain the previous gateway marker.
  fs.rmSync(gatewayReady, { force: true });
  const child = start(process.env, readOptions());
  forwardSignals(child);
  const timer = setInterval(() => {
    if (!fs.existsSync(gatewayReady)) return;
    clearInterval(timer);
    try {
      console.log('guition leaf-sha256=' + readPin());
    } catch {
      console.error('guition certificate unavailable');
      process.exitCode = 1;
      child.kill('SIGTERM');
    }
  }, 250);
  child.once('error', () => {
    clearInterval(timer);
    console.error('guition launch failed');
    process.exitCode = 1;
  });
  child.once('close', code => {
    clearInterval(timer);
    process.exitCode ||= code ?? 1;
    if (process.exitCode) console.error('guition renderer stopped');
  });
}

if (require.main === module) {
  try {
    main();
  } catch {
    console.error('guition startup rejected');
    process.exitCode = 1;
  }
}

// Synthetic B custody only. Neither this port nor the fixed reader is
// dispatched by main. The collector gets read, never publish or a pathname.
const LOG_LIMIT = 128 * 1024;
const LINE_LIMIT = 4096;

function requireEvidence(ok) {
  if (!ok) throw Error('custody_failed');
}

function createEvidenceStore(parent) {
  const dir = `${parent}/guition-evidence`;
  const file = `${dir}/prefix`;
  const temp = `${dir}/pending`;
  const uid = BigInt(process.getuid());
  const stat = path => fs.lstatSync(path, { bigint: true });
  const fingerprint = s => `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  let published;

  function directory(path) {
    const s = stat(path);
    requireEvidence(fs.realpathSync(path) === path && s.uid === uid && s.mode === 0o40700n);
    return `${s.dev}:${s.ino}`;
  }

  function regular(s) {
    requireEvidence(s.uid === uid && s.mode === 0o100600n && s.nlink === 1n &&
      s.size > 0n && s.size <= BigInt(LOG_LIMIT));
    return fingerprint(s);
  }

  let base, scratch;
  try {
    base = directory(parent);
    fs.mkdirSync(dir, { mode: 0o700 });
    scratch = directory(dir);
  } catch { throw Error('custody_failed'); }

  function guard() {
    requireEvidence(directory(parent) === base && directory(dir) === scratch);
  }

  function inspect() {
    try {
      guard();
      requireEvidence(!arguments.length && published && regular(stat(file)) === published.id);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const before = fs.fstatSync(fd, { bigint: true });
        requireEvidence(regular(before) === published.id);
        const bytes = Buffer.alloc(Number(before.size));
        requireEvidence(fs.readSync(fd, bytes) === bytes.length && fs.readSync(fd, Buffer.alloc(1)) === 0);
        guard();
        requireEvidence(regular(fs.fstatSync(fd, { bigint: true })) === published.id &&
          regular(stat(file)) === published.id && hash(bytes) === published.hash);
        return bytes;
      } finally { fs.closeSync(fd); }
    } catch { throw Error('custody_failed'); }
  }

  // Only an independent fixed capture counts. Publication checks and
  // producer-loss recovery also inspect the file, but never consume a cut.
  function read() {
    requireEvidence(!arguments.length);
    const bytes = inspect();
    published.captured = true;
    return bytes;
  }

  function wasRead() {
    return published?.captured === true;
  }

  function publish(bytes) {
    let owned = false;
    try {
      guard();
      requireEvidence(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= LOG_LIMIT &&
        bytes.at(-1) === 10);
      if (published) {
        const prior = inspect();
        requireEvidence(bytes.subarray(0, prior.length).equals(prior));
      }
      const fd = fs.openSync(temp, 'wx', 0o600);
      owned = true;
      let written;
      try {
        requireEvidence(fs.writeSync(fd, bytes) === bytes.length);
        fs.fsyncSync(fd);
        written = regular(fs.fstatSync(fd, { bigint: true }));
      } finally { fs.closeSync(fd); }
      guard();
      requireEvidence(regular(stat(temp)) === written);
      if (published) requireEvidence(regular(stat(file)) === published.id);
      else requireEvidence(!fs.lstatSync(file, { throwIfNoEntry: false }));
      fs.renameSync(temp, file);
      owned = false;
      published = { id: regular(stat(file)), hash: hash(bytes), captured: false };
      return inspect().equals(bytes);
    } catch {
      if (owned) {
        try { guard(); fs.unlinkSync(temp); } catch { /* Custody already lost. */ }
      }
      throw Error('custody_failed');
    }
  }

  return Object.freeze({ publish, inspect, wasRead, read });
}

const stages = [
  ['accept', 'external', ''],
  ['proof', 'external', 'binding_match fresh_grant identity_match non_admin current_record_unique'],
  ['proof_clean', 'external', 'proof_socket_closed revoke_correlated'],
  ['bootstrap', 'B', 'pin_before_http promoted login_complete'],
  ['page_clean', 'B', 'monitors_armed same_document same_socket identity_match non_admin route_match visible viewport_match layout_match distinct_current proof_absent'],
  ['retired', 'B', 'backend_retired configuration_complete continuous']
];
// S:53 refusal reasons are independent of the positive stage ceiling. A
// challenge failure requires a Pong stage, which is unreachable under B.
const reasons = new Set(('binding pin identity grant revocation bootstrap metadata retirement ' +
  'configuration continuity paint capture upgrade contact deadline transport evidence').split(' '));

function exact(value, fields) {
  requireEvidence(value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === Object.keys(fields).length);
  for (const [k, v] of Object.entries(fields)) {
    requireEvidence(Object.hasOwn(value, k) && value[k] === v);
  }
}

// Validate the closed B projection before retaining any line. Neither this
// check nor a complete terminal replaces independent replay at the stand.
function prefixValidator(scope) {
  const { run, manifest_sha256 } = scope;
  const bound = { run, manifest_sha256, profile: 'r1-feasibility-v1',
    max_stage: 'b', evidence_scope: 'b-summary' };
  exact(scope, bound);
  requireEvidence(typeof run === 'string' && /^guition-[0-9a-f]{24}$/.test(run) &&
    typeof manifest_sha256 === 'string' && /^[0-9a-f]{64}$/.test(manifest_sha256));
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let index = 0, last = 0, refusal, terminal = false;

  function accept(line) {
    requireEvidence(!terminal && index <= 128 && !line.includes(13));
    const text = decoder.decode(line);
    const row = JSON.parse(text);
    // The only nested object is facts. Count key tokens before accepting
    // JSON.parse's collapsed keys, including escaped duplicate spellings.
    let keys = 0;
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?/g)) {
      if (token[1]) keys++;
      else if (token[0][0] !== '"') requireEvidence(/^\d+$/.test(token[0]));
    }
    requireEvidence(keys === Object.keys(row).length + (index ? Object.keys(row.facts).length : 0));
    if (!index) {
      exact(row, { ...bound, ack: 'scope', role: 'wrapper', input: false });
    } else {
      const { at_ns, stage, leg, outcome, reason, facts } = row;
      exact(row, { ...bound, attempt: index === 1 ? 0 : 1, index, at_ns, stage, leg, outcome, reason, facts });
      requireEvidence(Number.isSafeInteger(at_ns) && at_ns >= last && (index > 2 || at_ns === 0));
      if (index === 1) {
        requireEvidence(stage === 'preflight' && leg === 'external' && outcome === 'ok' && reason === null);
        exact(facts, { http_bytes: 0, closed: true });
      } else if (refusal || index === 8) {
        requireEvidence(stage === 'terminal' && leg === 'external' &&
          outcome === (refusal ? 'failed' : 'limited') && reason === (refusal || 'boundary'));
        const { proof_cleanup, legs_closed, contacts_received, contacts_forwarded, dispatches } = facts;
        exact(facts, { http_101: false, proof_cleanup, legs_closed,
          contacts_received, contacts_forwarded, dispatches, pongs: 0 });
        requireEvidence(['complete', 'not_issued', 'uncertain'].includes(proof_cleanup) &&
          typeof legs_closed === 'boolean');
        for (const n of [contacts_received, contacts_forwarded, dispatches]) {
          requireEvidence(Number.isInteger(n) && n >= 0 && n <= 0xffffffff);
        }
        terminal = true;
      } else {
        const [expected, owner, names] = stages[index - 2];
        const next = stage === expected && leg === owner;
        if (outcome === 'failed') {
          const ongoing = leg === 'B' && stages.slice(3, index - 2).some(([s]) => stage === s);
          requireEvidence(reasons.has(reason) && (next || ongoing ||
            (index > 2 && stage === 'close' && leg === 'external')));
          if (reason === 'metadata') {
            exact(facts, { ordinal: facts.ordinal, class: facts.class });
            requireEvidence(leg === 'B' && Number.isInteger(facts.ordinal) && facts.ordinal > 0 &&
              facts.ordinal <= 0xffffffff && ['info', 'url', 'unknown', 'text', 'empty'].includes(facts.class));
          } else exact(facts, {});
          refusal = reason;
        } else {
          requireEvidence(next && outcome === 'ok' && reason === null && at_ns < 30_000_000_000);
          exact(facts, Object.fromEntries(names ? names.split(' ').map(k => [k, true]) : []));
        }
      }
      last = at_ns;
    }
    index++;
  }

  return { accept, get terminal() { return terminal; } };
}

function createBCustody({ scope, store, source, clock, startupUntil, notify, fail }) {
  const rows = prefixValidator(scope);
  const { gateway, bootstrap, writer, supervisor } = source;
  const owners = [gateway, bootstrap, writer, supervisor];
  requireEvidence(owners.every(id => id && typeof id === 'object') && new Set(owners).size === 4 &&
    [store.inspect, store.wasRead, store.read, store.publish, clock.now, clock.at, notify, fail]
      .every(fn => typeof fn === 'function'));
  const log = Buffer.alloc(LOG_LIMIT);
  const reaped = new Set();
  const faults = new Set();
  let used = 0, committed = 0, previous = -Infinity;
  let cut = 'A', until = startupUntil, cancel;
  let pushing = false, preflightStarted = false;
  let eof = false, truncated = false, closed = false, disconnected = false;

  function now() {
    const time = clock.now();
    requireEvidence(Number.isFinite(time) && time >= previous);
    previous = time;
    return time;
  }

  function send(code) {
    if (disconnected) return;
    try {
      if (notify(Buffer.from(code, 'ascii')) === true) return;
    } catch { /* The independent loss callback remains available. */ }
    disconnected = true;
    custodyLost();
  }

  function latch(code) {
    if (faults.has(code)) return;
    faults.add(code);
    fail(code);
    send(code);
  }

  function disposition(code) {
    cut = code === 'A' ? 'P' : null;
    if (!cut) {
      cancel?.();
      cancel = null;
    }
    send(code);
  }

  function custodyLost() {
    latch('C');
    if (cut) disposition('X');
  }

  function producerLost() {
    latch('G');
    if (cut === 'A') disposition('X');
    else if (cut === 'P') {
      try {
        requireEvidence(store.inspect().equals(log.subarray(0, committed)));
        disposition('p');
      } catch { custodyLost(); }
    }
  }

  function expire() {
    if (!cut || closed) return;
    producerLost();
    if (cut === 'T') disposition('X');
  }

  function schedule(deadline) {
    until = deadline;
    cancel = clock.at(until, () => {
      if (!closed && cut && deadline === until) expire();
    });
    requireEvidence(typeof cancel === 'function');
  }

  function publish(code) {
    try {
      requireEvidence(store.publish(Buffer.from(log.subarray(0, committed))) === true);
      if (now() >= until) return expire();
      disposition(code);
    } catch { custodyLost(); }
  }

  function terminalCut() {
    if (cut !== 'T' || !eof || reaped.size !== 2) return;
    publish(rows.terminal && !truncated ? 'T' : 't');
  }

  // These observations come from the supervisor, never the journal or
  // notification sink. A producer racing the next observation fails closed.
  function preflight(id) {
    if (closed) return;
    if (id !== supervisor || pushing || cut !== 'P' || preflightStarted || faults.size ||
        store.wasRead() !== true) return custodyLost();
    if (now() >= until) return expire();
    preflightStarted = true;
  }

  function attempt(id, deadline) {
    if (closed) return;
    const t = now();
    if (id !== supervisor || pushing || cut || !preflightStarted || eof || faults.size ||
        store.wasRead() !== true ||
        !Number.isFinite(deadline) || deadline <= t || deadline > t + 30000) return custodyLost();
    cut = 'T';
    schedule(deadline);
  }

  function push(id, bytes) {
    if (closed) return;
    if (id !== writer || !Buffer.isBuffer(bytes) || pushing || eof || !cut) return producerLost();
    if (truncated) return;
    pushing = true;
    try {
      for (let i = 0; i < bytes.length; i++) {
        if (now() >= until) return expire();
        // Check before the first byte, even in the same chunk as the ack.
        if (cut === 'P' && !preflightStarted) return producerLost();
        requireEvidence(cut && used < LOG_LIMIT && used - committed < LINE_LIMIT);
        log[used++] = bytes[i];
        if (bytes[i] !== 10) {
          requireEvidence(used - committed < LINE_LIMIT);
          continue;
        }
        rows.accept(log.subarray(committed, used));
        committed = used;
        if (cut === 'A' || cut === 'P') publish(cut);
        if (faults.has('C')) return;
      }
    } catch {
      // Keep draining ownership of the pipe, never parse past a bad boundary.
      truncated = true;
      log.fill(0, committed, used);
      producerLost();
    } finally {
      pushing = false;
    }
  }

  function end(id) {
    if (closed) return;
    if (id !== writer || eof) return producerLost();
    eof = true;
    if (used !== committed || !rows.terminal) {
      truncated = true;
      producerLost();
    }
    terminalCut();
  }

  function reap(child, code) {
    if (closed) return;
    if ((child !== gateway && child !== bootstrap) || reaped.has(child)) return producerLost();
    reaped.add(child);
    // The gateway owns the journal. A zero exit without its terminal is
    // already a loss; still drain queued bytes and await independent EOF.
    if (code !== 0 || cut === 'A' || cut === 'P' || (!cut && !eof) ||
        (child === gateway && !rows.terminal)) producerLost();
    terminalCut();
  }

  function fault(id) {
    if (closed) return;
    if (id === supervisor) custodyLost();
    else producerLost();
  }

  function close(id, checks) {
    if (closed) return false;
    if (id !== supervisor || !checks || checks.collected !== true || checks.editorClosed !== true ||
        checks.panelClosed !== true || cut || !eof || reaped.size !== 2) custodyLost();
    closed = true;
    log.fill(0);
    // Missing producer evidence prevents handoff without implying custody loss.
    return rows.terminal && faults.size === 0;
  }

  const start = now();
  requireEvidence(Number.isFinite(startupUntil) && startupUntil > start && startupUntil <= start + 120000);
  schedule(startupUntil);
  return Object.freeze({ preflight, attempt, push, end, reap, fault, close });
}

module.exports = { leafPin, start, forwardSignals, kiosk, startOwnedBridge,
  startOwnedPrivateGateway, startOwnedReceiver, createLoginDelays, createRevocations, createEvidenceStore, createBCustody };
