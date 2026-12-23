'use strict';

const { createHash, timingSafeEqual, X509Certificate } = require('node:crypto');
const { Duplex } = require('node:stream');
const { isUtf8 } = require('node:buffer');

const REQUEST = 4096;
const RESPONSE = 16384;
const MAX_READ = 32768;
const NAVIGATION = 'Guition-Navigation: 1';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const failure = () => new Error('gateway upgrade rejected');

function check(ok) {
  if (!ok) throw failure();
}

function validKey(key) {
  return typeof key === 'string' && key.length === 24 && key.endsWith('==') &&
    Buffer.from(key, 'base64').toString('base64') === key;
}

function accept(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

function encode(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= REQUEST);
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function decode(value) {
  const text = decodeURIComponent(value);
  check(encode(text) === value);
  return text;
}

// Keep only the header, never an arbitrarily large backing store or a list of fragments.
function headerReader(limit) {
  const bytes = Buffer.alloc(limit);
  let used = 0;
  return chunk => {
    check(Buffer.isBuffer(chunk));
    for (let i = 0; i < chunk.length; i++) {
      bytes[used++] = chunk[i];
      if (used >= 4 && bytes.readUInt32BE(used - 4) === 0x0d0a0d0a) {
        const lines = bytes.toString('latin1', 0, used - 4).split('\r\n');
        bytes.fill(0);
        return { lines, offset: i + 1 };
      }
      check(used < limit);
    }
    return null;
  };
}

function fields(lines, strict) {
  const result = new Map();
  for (const line of lines) {
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):([\t -~]*)$/.exec(line);
    check(match);
    const name = match[1].toLowerCase();
    const value = match[2].trim();
    check(!result.has(name) && (!strict || match[2] === ' ' + value));
    result.set(name, value);
  }
  return result;
}

// W4 owns transport loss and any additional bytes after this one submission.
function requestReader({ authority, panelId, username, navigation }) {
  const read = headerReader(REQUEST);
  let done = false;
  return {
    push(bytes) {
      try {
        check(!done);
        const header = read(bytes);
        if (!header) return null;
        done = true;
        check(header.offset === bytes.length && /^[!-~]+:3000$/.test(authority));
        const target = /^GET \/\?screen=1&id=([^& ]+)&w=1280&h=800&u=([^& ]+)&p=([^& ]+) HTTP\/1\.1$/
          .exec(header.lines.shift());
        check(target && decode(target[1]) === panelId && decode(target[2]) === username);
        const h = fields(header.lines, true);
        const offered = h.delete('guition-navigation');
        if (offered) check(navigation === true && header.lines.includes(NAVIGATION));
        const key = h.get('sec-websocket-key');
        check(h.size === 5 && h.get('host') === authority && h.get('upgrade') === 'websocket' &&
          h.get('connection') === 'Upgrade' && h.get('sec-websocket-version') === '13' && validKey(key));
        const submission = { key, id: panelId, username, password: decode(target[3]) };
        if (offered) submission.navigation = true;
        return submission;
      } catch {
        done = true;
        throw failure();
      }
    }
  };
}

function privateRequest({ host, port }, { id, username, password, key: external }, key) {
  check(host === '127.0.0.1' && Number.isInteger(port) && port > 0 && port <= 65535);
  check(validKey(external) && validKey(key) && external !== key);
  const request = Buffer.from(`GET /?screen=1&id=${encode(id)}&w=1280&h=800&u=${encode(username)}` +
    `&p=${encode(password)} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\n` +
    `Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`);
  check(request.length <= REQUEST);
  return request;
}

function validateResponse(lines, key) {
  check(/^HTTP\/1\.1 101 [\t -~]*$/.test(lines.shift()));
  const h = fields(lines, false);
  const tokens = h.get('connection')?.toLowerCase().split(',').map(s => s.trim());
  check(h.get('upgrade')?.toLowerCase() === 'websocket' && h.get('sec-websocket-accept') === accept(key));
  check(tokens?.includes('upgrade') && tokens.every(t => /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(t)));
  for (const name of ['sec-websocket-extensions', 'sec-websocket-protocol', 'guition-fence',
    'guition-navigation', 'content-length', 'transfer-encoding']) check(!h.has(name));
}

function queued(stream) {
  const n = stream.readableLength;
  check(stream.readableFlowing !== true && !stream.readableObjectMode && !stream.readableEncoding &&
    Number.isInteger(n) && n >= 0 && n <= MAX_READ);
  return n;
}

function live(stream) {
  // Node can queue EOF behind bytes before emitting 'end'.
  return stream.readable && stream.writable && !stream.errored && !stream.destroyed &&
    !stream.readableEnded && !stream._readableState?.ended && !stream.writableEnded;
}

function pull(stream, n) {
  const bytes = stream.read(n);
  check(Buffer.isBuffer(bytes) && bytes.length === n);
  return bytes;
}

// One fresh W4-owned guard {fail} per budget. dial calls guard.attach(stream)
// immediately, then resolves that same TLS stream on secureConnect. No listener
// is replaced when the HTTP consumer gives way to the private frame consumer.
function privateReader(guard, signal, reject) {
  const fail = guard.fail;
  check(typeof fail === 'function' && !guard.attach);
  let stream, handoff, push, notify;
  let lost = false, closing = false, reading = false;

  function abort() {
    if (lost) return;
    lost = true;
    signal.removeEventListener('abort', abort);
    stream?.destroy();
    reject(failure());
    fail('private_transport');
  }

  function available() {
    check(!lost && (closing || live(stream)));
    return queued(stream);
  }

  function readable() {
    if (lost) return;
    try {
      if (available() && !reading) notify?.();
    } catch {
      abort();
    }
  }

  function terminal() {
    if (!closing || stream.errored || stream.readableLength !== 0 || reading) abort();
  }

  function attach(socket) {
    if (stream || lost) {
      socket.destroy();
      abort();
      throw failure();
    }
    stream = socket;
    stream.on('error', abort);
    stream.on('end', terminal);
    stream.once('close', () => {
      signal.removeEventListener('abort', abort);
      terminal();
    });
    stream.on('readable', readable);
  }

  // W4 adopts the exact result. The first notification is synchronous if
  // plaintext accumulated during the promise gap. Only notify calls drain
  // on readiness; W4 also calls it before release with its remaining budget.
  function adopt(result, consume, onReadable) {
    try {
      check(handoff && result === handoff && result.stream === stream && !reading &&
        typeof consume === 'function' && typeof onReadable === 'function');
      available();
      handoff = null;
      push = consume;
      const tail = result.tail;
      result.tail = Buffer.alloc(0);
      reading = true;
      if (tail.length) push(tail);
      reading = false;
      notify = onReadable;
      if (available()) notify();
      available();
    } catch {
      abort();
      throw failure();
    }
  }

  function drain(limit) {
    try {
      check(push && !reading && Number.isInteger(limit) && limit >= 0 && limit <= MAX_READ);
      reading = true;
      let total = 0;
      for (let n; (n = available()) > 0;) {
        check(n <= limit - total);
        const bytes = pull(stream, n);
        available();
        total += n;
        push(bytes);
      }
      return total;
    } catch {
      abort();
      throw failure();
    } finally {
      reading = false;
    }
  }

  // Only W4, immediately before initiating an owner-authorized close.
  function expectClose() {
    check(push && !closing && !reading && available() === 0);
    closing = true;
  }

  Object.assign(guard, { attach, adopt, drain, expectClose });
  signal.addEventListener('abort', abort, { once: true });
  return {
    abort,
    start(socket, consume) {
      if (stream !== socket) {
        socket?.destroy();
        throw failure();
      }
      check(available() === 0 && stream.encrypted === true && stream.secureConnecting === false &&
        stream.isSessionReused() === false);
      notify = consume;
    },
    handshake(read, key) {
      check(!reading);
      reading = true;
      try {
        for (let n; (n = available()) > 0;) {
          const bytes = pull(stream, n);
          available();
          const header = read(bytes);
          if (!header) continue;
          validateResponse(header.lines, key);
          notify = null;
          handoff = { stream, tail: Buffer.from(bytes.subarray(header.offset)) };
          return handoff;
        }
      } finally {
        reading = false;
      }
    }
  };
}

function openPinned(dial, endpoint, pin, submission, key, budget) {
  return openPrivate(dial, endpoint, pin, submission, key, budget, null);
}

async function openPrivate(dial, endpoint, pin, submission, key, budget, taps) {
  let reader, timer;
  try {
    const request = privateRequest(endpoint, submission, key);
    const { guard, signal, deadline } = budget;
    const now = budget.clock ? () => budget.clock.now() : () => performance.now();
    const valid = () => !signal.aborted && now() < deadline && !signal.aborted && (!taps || taps.active());
    check(Buffer.isBuffer(pin) && pin.length === 32 && Number.isFinite(deadline) && valid());
    const handoff = await new Promise((resolve, reject) => {
      reader = privateReader(guard, signal, reject);
      timer = setTimeout(reader.abort, Math.ceil(deadline - now()));
      const read = headerReader(RESPONSE);
      let result, returned = false, written = false;
      function join() {
        check(valid());
        if (result && returned && written) {
          check(live(result.stream));
          resolve(result);
        }
      }
      function receive() {
        check(valid());
        result = reader.handshake(read, key);
        join();
      }
      Promise.resolve(dial(endpoint, budget)).then(stream => {
        check(valid());
        reader.start(stream, null);
        const raw = stream.getPeerCertificate()?.raw;
        check(Buffer.isBuffer(raw) && raw.length);
        if (!timingSafeEqual(createHash('sha256').update(raw).digest(), pin)) {
          // An unreadable or malformed source cannot attest a pin refusal.
          // Recheck the attached peer and cut after the certificate accessor.
          check(taps?.mismatch && new X509Certificate(raw).raw.equals(raw));
          reader.start(stream, null);
          check(valid() && live(stream));
          try { taps.mismatch(); }
          finally { reader.abort(); }
          return;
        }
        check(valid());
        taps?.pin(stream);
        check(valid());
        reader.start(stream, receive);
        function completed(error) {
          try {
            check(!error && !written && live(stream));
            written = true;
            join();
          } catch { reader.abort(); }
        }
        check(valid());
        if (taps) taps.write('private', done => stream.write(request, done), completed);
        else stream.write(request, completed);
        returned = true;
        join();
      }).catch(reader.abort);
    });
    check(valid() && live(handoff.stream));
    return handoff;
  } catch {
    reader?.abort();
    throw failure();
  } finally {
    clearTimeout(timer);
  }
}

// Only a complete, eligible Ping may reach ws. In particular it cannot buffer
// an initial data fragment waiting for FIN, or auto-reply during a page check.
function publicIngress(stream, socket, hooks, fail, transportLost) {
  const frame = Buffer.alloc(26);
  let used = 0, receivedAt;
  function readable() {
    try {
      if (!live(stream)) {
        if (!used && !queued(stream) &&
            (stream.readableEnded || stream._readableState?.ended ||
              stream.destroyed || stream.errored)) return transportLost();
        return fail();
      }
      const n = queued(stream);
      if (!n) return;
      check(receivedAt === undefined && n <= frame.length - used);
      // The first Pong is not display authority until its acknowledgment and
      // postcheck finish. A partial next Ping is already a readiness loss:
      // draining the socket later cannot see bytes held in this frame buffer.
      const first = hooks.firstLease;
      check(!first || first.credited || first.phase === 'pending');
      const chunk = pull(stream, n);
      if (!used) check(chunk[0] === 0x89 && hooks.canPing() === true);
      chunk.copy(frame, used);
      used += n;
      if (used >= 2) check(frame[1] === 0x94);
      if (used === frame.length) {
        receivedAt = hooks.now();
        check(Number.isFinite(receivedAt) && hooks.canPing() === true && live(stream));
        socket.push(Buffer.from(frame));
      }
    } catch {
      fail();
    }
  }
  stream.on('readable', readable);
  const ping = payload => {
    try {
      check(receivedAt !== undefined && live(stream) && hooks.canPing() === true);
      const at = receivedAt;
      receivedAt = undefined;
      used = 0;
      hooks.ping(payload, at);
    } catch {
      fail();
    }
  };
  return { ping, clean: () => used === 0 };
}

function report(hooks, kind, value) {
  try { hooks.observe?.(kind, value); } catch { /* Never interrupt transport handling. */ }
}

// Interactive profile only. Keep the display-only Ping parser unchanged.
// Frame boundaries are independent of TCP read boundaries; never hand ws a
// partial contact or buffer more than one bounded frame here.
function interactiveIngress(stream, socket, hooks, fail, transportLost) {
  const frame = Buffer.alloc(26);
  let used = 0, size = 0, receivedAt;
  function eligible(kind) {
    const first = hooks.firstLease;
    check(!first || first.credited || first.phase === 'pending');
    check(kind === 0x89 ? hooks.canPing() === true : hooks.canContact() === true);
  }
  function readable() {
    try {
      if (!live(stream)) {
        if (!used && !queued(stream) &&
            (stream.readableEnded || stream._readableState?.ended ||
              stream.destroyed || stream.errored)) return transportLost();
        return fail();
      }
      const n = queued(stream);
      if (!n) return;
      check(receivedAt === undefined);
      const chunk = pull(stream, n);
      for (const byte of chunk) {
        check(live(stream));
        if (!used) {
          check(byte === 0x89 || byte === 0x82);
          eligible(byte);
          size = byte === 0x89 ? 26 : 14;
        }
        frame[used++] = byte;
        if (used === 2) check(frame[1] === (size === 26 ? 0x94 : 0x88));
        if (used === size) {
          eligible(frame[0]);
          if (size === 26) {
            receivedAt = hooks.now();
            check(Number.isFinite(receivedAt));
            report(hooks, 'ping-frame', receivedAt);
          }
          socket.push(Buffer.from(frame.subarray(0, size)));
          used = size = 0;
        }
      }
    } catch { fail(); }
  }
  stream.on('readable', readable);
  const ping = payload => {
    try {
      check(receivedAt !== undefined && live(stream));
      eligible(0x89);
      const at = receivedAt;
      receivedAt = undefined;
      hooks.ping(payload, at);
    } catch { fail(); }
  };
  return { ping, clean: () => used === 0 };
}

// Negotiated ingress owns exactly one partial frame. Decode here, synchronously:
// deferring a ws callback could reorder PAUSED and an earlier retiring CONTACT.
function navigationIngress(stream, hooks, current, fail, transportLost) {
  const frame = Buffer.alloc(8 + 5 + 1024);
  let used = 0, size = 0, reading = false;

  function dispatch() {
    const offset = frame[1] === 0xfe ? 8 : 6;
    const data = frame.subarray(offset, used);
    for (let i = 0; i < data.length; i++) data[i] ^= frame[offset - 4 + i % 4];
    if (frame[0] === 0x89) {
      const at = hooks.now();
      check(Number.isFinite(at));
      report(hooks, 'ping-frame', at);
      check(current() && live(stream) && hooks.canPing() === true);
      hooks.ping(Buffer.from(data), at);
      return;
    }
    check(data.readUInt32BE(1) !== 0);
    switch (data[0]) {
      case 0x90: case 0x92: case 0x93: check(data.length === 5); break;
      case 0x91: check(data.length > 5 && isUtf8(data.subarray(5))); break;
      case 0x94: check(data.length === 13); break;
      default: throw failure();
    }
    // Only AUTH_REPLY is borrowed for this call and wiped on return. A queued
    // contact must retain its own number and coordinates after the next frame.
    const record = data[0] === 0x91 ? data : Buffer.from(data);
    check(current() && live(stream) && hooks.record(record) === true);
  }

  function readable() {
    let chunk;
    try {
      check(!reading && current());
      const n = queued(stream);
      if (!live(stream)) {
        if (!used && !n) return transportLost();
        return fail();
      }
      if (!n) return;
      reading = true;
      chunk = pull(stream, n);
      for (const byte of chunk) {
        if (!used) {
          check(current() && live(stream));
          check(byte === 0x82 || (byte === 0x89 && hooks.canPing() === true));
        }
        frame[used++] = byte;
        if (used === 2) {
          if (frame[0] === 0x89) check(byte === 0x94);
          check(byte >= 0x85 && byte <= 0xfe);
          if (byte !== 0xfe) size = 6 + (byte & 127);
        } else if (used === 4 && frame[1] === 0xfe) {
          size = 8 + frame.readUInt16BE(2);
          check(size >= 8 + 126 && size <= frame.length);
        }
        if (used === size) {
          dispatch();
          frame.fill(0, 0, used);
          used = size = 0;
        }
      }
    } catch { fail(); }
    finally {
      chunk?.fill(0);
      reading = false;
    }
  }
  stream.on('readable', readable);
  return { clean: () => !used, clear: () => frame.fill(0) };
}

function upgradePublic(ws, stream, key, F, hooks) {
  return openPublic(ws, stream, key, F, hooks, null);
}

function openPublic(ws, stream, key, F, hooks, taps) {
  const navigation = hooks.navigation === true;
  let peer, socket, pending, operation, clearIngress;
  let stopped = false;
  let writing, sending;
  function current() {
    try { return !stopped && (hooks.current === undefined || hooks.current() === true); }
    catch { return false; }
  }
  // Aborting a logical send does not join the underlying stream callback.
  // Duplex serializes _write, so only one such callback can be outstanding.
  function issueRaw(bytes, done) {
    if (!current() || !live(stream)) return done(failure());
    // ws may submit a header and payload separately, both queued behind 101.
    // Cancel both before the first byte, or finish the entire issued message.
    if (operation && !operation.issued) {
      try {
        if (operation.cancelled || operation.guard() !== true) {
          operation.cancelled = true;
          return done();
        }
        check(current() && live(stream));
        operation.issued = true;
      } catch { return done(failure()); }
    }
    let drained;
    writing = new Promise(resolve => { drained = resolve; });
    const finish = error => {
      drained();
      writing = undefined;
      done(error);
    };
    try { stream.write(bytes, finish); }
    catch { finish(failure()); }
  }
  let ingressClean = () => true;
  function abort() {
    if (stopped) return;
    stopped = true;
    clearIngress?.();
    pending?.(false);
    socket?.destroy();
    stream.destroy();
  }
  // Node may expose queued EOF or a stream error to readable() before
  // delivering the corresponding event. Observe it before abort destroys both ends.
  function observeLoss(event, source) {
    try {
      if (!hooks.observe) return;
      if (event) return report(hooks, event, source);
      if (stream.errored) return report(hooks, 'error', 'stream');
      if (stream.readableEnded || stream._readableState?.ended) return report(hooks, 'end', 'stream');
      if (stream.destroyed) return report(hooks, 'close', 'stream');
      report(hooks, 'shutdown', 'upgrade');
    } catch { /* Even an unavailable stream must be aborted. */ }
  }
  function fail(event, source) {
    if (stopped) return;
    observeLoss(event, source);
    abort();
    hooks.fail('public_transport');
  }
  function transportLost(event) {
    if (stopped) return;
    if (!ingressClean() || (navigation && (writing || operation?.issued))) return fail(event, 'stream');
    observeLoss(event, 'stream');
    abort();
    hooks.fail('transport-closed');
  }
  try {
    stream.on('error', () => transportLost('error'));
    stream.on('end', () => transportLost('end'));
    stream.on('close', () => transportLost('close'));
    check(validKey(key) && Number.isInteger(F) && F >= 0 && F <= 0xffffffff);
    check(current() && live(stream) && queued(stream) === 0);
    const server = new ws.WebSocketServer({
      noServer: true, autoPong: false, perMessageDeflate: false,
      maxPayload: MAX_READ, maxFragments: 256, maxBufferedChunks: 256
    });
    const headers = [
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept(key)}`,
      `Guition-Fence: v1.${key}.${F.toString(16).padStart(8, '0')}`
    ];
    if (navigation) {
      check(typeof hooks.record === 'function');
      headers.push(NAVIGATION);
    }
    const expected = Buffer.from(headers.join('\r\n') + '\r\n\r\n');
    let upgraded = false;
    socket = new Duplex({
      read() {},
      write(bytes, encoding, done) {
        if (!current() || !live(stream)) return done(failure());
        const first = !upgraded;
        if (first) {
          if (!bytes.equals(expected) || queued(stream)) return done(failure());
          upgraded = true;
        }
        if (!taps) return issueRaw(bytes, done);
        try {
          taps.write(first ? 'upgrade' : 'transport', cb => issueRaw(bytes, cb), done);
        } catch { done(failure()); }
      }
    });
    socket.on('error', () => fail('error', 'socket'));
    socket.on('close', () => fail('close', 'socket'));
    server.once('headers', lines => lines.push(...headers.slice(4)));
    const req = { method: 'GET', url: '/', headers: {
      upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': key, 'sec-websocket-version': '13'
    } };
    server.handleUpgrade(req, socket, Buffer.alloc(0), accepted => {
      peer = accepted;
      peer.on('error', () => fail('error', 'websocket'));
      peer.on('close', () => fail('close', 'websocket'));
      if (navigation) {
        const ingress = navigationIngress(stream, hooks, current, fail, transportLost);
        ingressClean = ingress.clean;
        clearIngress = ingress.clear;
        return;
      }
      const ingress = typeof hooks.contact === 'function' ?
        interactiveIngress(stream, socket, hooks, fail, transportLost) :
        publicIngress(stream, socket, hooks, fail, transportLost);
      ingressClean = ingress.clean;
      peer.on('ping', ingress.ping);
      if (typeof hooks.contact === 'function') peer.on('message', (bytes, binary) => {
        try {
          check(binary && Buffer.isBuffer(bytes) && bytes.length === 8 &&
            live(stream) && hooks.canContact() === true &&
            hooks.contact(bytes) === true);
        } catch { fail(); }
      });
    });
    check(peer && upgraded && current() && live(stream));
  } catch {
    fail();
    throw failure();
  }

  function write(bytes, pong, guard = current) {
    if (!current()) return Promise.resolve(false);
    return new Promise(resolve => {
      try {
        check(!pending && live(stream) && Buffer.isBuffer(bytes) &&
          (pong ? bytes.length === 20 : bytes.length > 0 && bytes.length <= MAX_READ));
        if (guard() !== true) return resolve(false);
        if (navigation && !pong && bytes[0] !== 0x01) {
          check(bytes[0] >= 0x80 && bytes[0] <= 0x83 &&
            bytes.length === (bytes[0] === 0x82 ? 9 : 5) && bytes.readUInt32BE(1) !== 0);
        }
        // ws can queue a separate payload behind its frame header. Do not
        // borrow mutable display storage across withdrawal of the child.
        if (navigation) bytes = Buffer.from(bytes);
        const work = { guard, issued: false, cancelled: false };
        operation = work;
        pending = resolve;
        let completed;
        sending = new Promise(resolve => { completed = resolve; });
        const done = error => {
          completed();
          sending = undefined;
          operation = undefined;
          // A queued EOF can revoke the connection after a successful write.
          if (!error && !work.cancelled && current() && pending === resolve) {
            if (pong) report(hooks, 'pong-written');
            else report(hooks, 'binary-written', bytes.length);
          }
          if (error) fail('error', 'write');
          else if (!current() || !live(stream)) fail();
          pending = null;
          resolve(!stopped && !work.cancelled);
        };
        function issue(cb) {
          if (!current() || !live(stream)) return cb(failure());
          try {
            if (guard() !== true) {
              work.cancelled = true;
              return cb();
            }
          } catch { return cb(failure()); }
          if (pong) peer.pong(bytes, false, cb);
          else peer.send(bytes, { binary: true, compress: false, fin: true, mask: false }, cb);
        }
        if (taps) taps.write(pong ? 'pong' : 'binary', issue, done);
        else issue(done);
      } catch {
        fail();
        resolve(false);
      }
    });
  }
  return { sendBinary: (bytes, guard) => write(bytes, false, guard),
    pong: (bytes, guard) => write(bytes, true, guard),
    abort, drained: () => Promise.all([writing, sending]) };
}

// One private owner per attempt, bound before traffic. These observations
// confer no authority. The outer owner still controls admission and teardown.
function createUpgradeTaps({ requestBound, pinned, publicWrites, lose, pinMismatch }) {
  check([requestBound, pinned, publicWrites, lose].every(fn => typeof fn === 'function'));
  check(pinMismatch === undefined || typeof pinMismatch === 'function');
  let lost = false, sealed = false, reading = false, opening = false, upgrading = false;
  let pending = 0, wake, upgrades = 0, pongs = 0;
  const active = () => !lost && !sealed;

  function gap() {
    if (lost) return;
    lost = true;
    try { lose(); } catch { /* Loss is already sticky. */ }
  }

  function requireActive(ok = true) {
    if (!active() || !ok) {
      gap();
      throw failure();
    }
  }

  function observe(fn, ...args) {
    try {
      const result = fn(...args);
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(gap);
        throw failure();
      }
    } catch {
      gap();
      throw failure();
    }
  }

  // The control promise can settle false on abort before the write callback.
  // Keep the reservation until the underlying completion, even after loss.
  function write(kind, issue, done) {
    requireActive();
    pending++;
    let called = false;
    try {
      issue(error => {
        if (called) return gap();
        called = true;
        if (!error) {
          if (kind === 'upgrade') upgrades++;
          if (kind === 'pong') pongs++;
        }
        try { done(error); }
        finally {
          if (--pending === 0) wake?.();
        }
      });
    } catch {
      // A throw cannot prove that the writer did not take ownership.
      gap();
      throw failure();
    }
  }

  // openPinned reserves the only B opening before the dial, including reentry.
  const taps = { active, write, pin: stream => observe(pinned, stream),
    mismatch: pinMismatch && (() => observe(pinMismatch)) };

  // Only after withdrawal/refusal or retirement. The outer owner bounds this
  // join with its cleanup signal, not the already cancelled traffic signal.
  async function finish(signal) {
    try {
      check(!sealed && signal instanceof AbortSignal && !signal.aborted);
      sealed = true;
      if (pending) {
        try {
          await new Promise(resolve => {
            wake = resolve;
            signal.addEventListener('abort', wake, { once: true });
          });
        } finally {
          signal.removeEventListener('abort', wake);
          wake = null;
        }
      }
      check(!lost && !signal.aborted && pending === 0);
      observe(publicWrites, upgrades, pongs);
      check(!lost && !signal.aborted);
    } catch {
      gap();
      throw failure();
    }
  }

  return Object.freeze({
    requestReader(options) {
      requireActive(!reading);
      reading = true;
      const { panelId, username } = options;
      const reader = requestReader(options);
      let submission;
      return {
        push(bytes) {
          requireActive();
          submission = null;
          submission = reader.push(bytes);
          return submission;
        },
        accept(result, scope) {
          requireActive(!!submission && result === submission);
          submission = null;
          requireActive(result.id === panelId && result.username === username);
          if (scope.accept(panelId, username) !== true) return false;
          requireActive();
          observe(requestBound);
          requireActive();
          return true;
        }
      };
    },
    openPinned(dial, endpoint, pin, submission, key, budget) {
      requireActive(!opening && budget.leg === 'B');
      opening = true;
      return openPrivate(dial, endpoint, pin, submission, key, budget, taps);
    },
    upgradePublic(ws, stream, key, F, hooks) {
      requireActive(!upgrading);
      upgrading = true;
      return openPublic(ws, stream, key, F, hooks, taps);
    },
    finish
  });
}

module.exports = { requestReader, openPinned, upgradePublic, createUpgradeTaps };
