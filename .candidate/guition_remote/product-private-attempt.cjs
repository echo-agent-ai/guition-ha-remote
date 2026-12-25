'use strict';

const tls = require('node:tls');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { validateProductBinding } = require('./product-binding.cjs');

const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function parsePrivateUpgrade(bytes, key) {
  const end = bytes.indexOf('\r\n\r\n');
  if (end < 0 || end + 4 > 16384) return 'header';
  const lines = bytes.subarray(0, end).toString('latin1').split('\r\n');
  const status = /^HTTP\/1\.1 (\d{3}) [^\r\n]*$/.exec(lines.shift());
  if (!status) return 'header';
  if (status[1] !== '101') {
    return ['400', '401', '403', '404', '429', '500', '502', '503'].includes(status[1]) ?
      'http-' + status[1] : 'http-other';
  }
  const fields = new Map();
  for (const line of lines) {
    const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/.exec(line);
    if (!field || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(field[2])) return 'header';
    const name = field[1].toLowerCase();
    if (fields.has(name)) return 'header';
    fields.set(name, field[2].trim());
  }
  const expected = createHash('sha1').update(key + guid).digest('base64');
  if (fields.get('upgrade')?.toLowerCase() !== 'websocket' ||
      !fields.get('connection')?.toLowerCase().split(',').some(token =>
        token.trim() === 'upgrade') || fields.get('sec-websocket-accept') !== expected)
    return 'header';
  return 'accepted';
}

// Bound to one provisioned identity before a socket exists. Only bytes read
// from its own pinned TLS socket can mark the attempt accepted by stock.
function beginProductAttempt({ binding, pin, connect = tls.connect, onNative, onLoss,
  current = () => true }) {
  validateProductBinding(binding);
  if (typeof pin !== 'string' || !/^[0-9a-f]{64}$/.test(pin) ||
      typeof connect !== 'function' || typeof onNative !== 'function' ||
      typeof onLoss !== 'function')
    throw Error('product attempt rejected');
  const expected = Buffer.from(pin, 'hex');
  const listeners = new Set();
  let started = false, requested = false, lost = false, stopping = false, accepted = false, socket;
  let cancel, finalUnread, failedCheck;
  function unread() {
    if (lost || stopping) return finalUnread;
    try { return socket?.readableLength; } catch { return undefined; }
  }
  function invalidate(reason) {
    if (lost || stopping) return;
    finalUnread = unread();
    lost = true;
    const wasAccepted = accepted;
    accepted = false;
    cancel?.(Error(reason));
    socket?.destroy();
    onLoss(reason, wasAccepted);
    for (const listener of listeners) listener();
  }
  function close() {
    if (stopping) return;
    finalUnread = unread();
    stopping = true;
    accepted = false;
    cancel?.(Error('product-upgrade-closed'));
    socket?.destroy();
    listeners.clear();
  }
  function active() {
    return !stopping && !lost && started && socket &&
      socket.destroyed !== true && socket.readableEnded !== true &&
      socket.writableEnded !== true;
  }
  function verified() {
    failedCheck = !active() ? 'private-inactive' : !accepted ? 'private-unaccepted' : undefined;
    return !failedCheck;
  }
  function feed(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length > 65536) return invalidate('product-native');
    if (!bytes.length) return;
    try { onNative(bytes); }
    catch { invalidate('product-native'); }
  }
  async function open(password) {
    if (started || stopping || lost || typeof password !== 'string' ||
        !password || !password.isWellFormed() || Buffer.byteLength(password) > 1024)
      throw Error('product attempt rejected');
    started = true;
    const key = randomBytes(16).toString('base64');
    let header = Buffer.alloc(0), secured = false, timer;
    return new Promise((resolve, reject) => {
      let completed = false;
      function finish(error) {
        if (completed) return;
        completed = true;
        password = undefined;
        clearTimeout(timer);
        cancel = undefined;
        if (error) reject(error);
        else resolve(Object.freeze({ lost: () => !active(), close }));
      }
      cancel = finish;
      function fail(stage) { invalidate(stage); }
      try {
        socket = connect({ host: '127.0.0.1', port: 13001,
          rejectUnauthorized: false });
        if (!socket?.on || !socket?.destroy || !socket?.write) throw Error();
        socket.on('error', () => fail(secured ? 'product-upgrade-transport' : 'product-tls-connect'));
        socket.on('end', () => fail(secured ? 'product-upgrade-eof' : 'product-tls-eof'));
        socket.on('close', () => fail(accepted ? 'product-upgrade-closed' :
          secured ? 'product-upgrade-eof' : 'product-tls-eof'));
        socket.once('secureConnect', () => {
          if (!active()) return;
          try {
            const raw = socket.getPeerCertificate()?.raw;
            const actual = raw && createHash('sha256').update(raw).digest();
            if (!socket.encrypted || !actual || actual.length !== expected.length ||
                !timingSafeEqual(actual, expected)) return fail('product-tls-pin');
            secured = true;
            clearTimeout(timer);
            timer = setTimeout(() => fail('product-upgrade-timeout'), 30000);
            const query = new URLSearchParams({ screen: '1', id: binding.panel_id,
              w: '1280', h: '800', u: binding.login, p: password });
            password = undefined;
            const request = Buffer.from(`GET /?${query} HTTP/1.1\r\nHost: 127.0.0.1:13001\r\n` +
              'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
              `Sec-WebSocket-Key: ${key}\r\n\r\n`);
            try {
              if (!current() || !active()) throw Error();
              requested = true;
              socket.write(request, error => {
                request.fill(0);
                if (error) fail('product-upgrade-write');
              });
            } catch {
              request.fill(0);
              fail('product-upgrade-write');
            }
          } catch { fail('product-tls-pin'); }
        });
        socket.on('data', chunk => {
          if (!active()) return;
          if (!Buffer.isBuffer(chunk)) return fail('product-upgrade-header');
          if (chunk.length > 65536) {
            const end = chunk.subarray(0, 16384).indexOf('\r\n\r\n');
            return fail(accepted || (secured && end >= 0 &&
              parsePrivateUpgrade(chunk.subarray(0, end + 4), key) === 'accepted') ?
              'product-native' : 'product-upgrade-header');
          }
          if (accepted) return feed(chunk);
          if (!secured) return fail('product-upgrade-header');
          const combined = Buffer.concat([header, chunk]);
          const end = combined.indexOf('\r\n\r\n');
          if ((end < 0 && combined.length > 16384) || end + 4 > 16384)
            return fail('product-upgrade-header');
          if (end < 0) { header = combined; return; }
          const code = parsePrivateUpgrade(combined.subarray(0, end + 4), key);
          header = Buffer.alloc(0);
          if (code !== 'accepted') return fail(code === 'header' ?
            'product-upgrade-header' : 'product-upgrade-' + code);
          accepted = true;
          feed(combined.subarray(end + 4));
          if (!active()) return;
          finish();
        });
        timer = setTimeout(() => fail('product-tls-timeout'), 10000);
      } catch { fail('product-tls-connect'); }
    });
  }
  return Object.freeze({
    binding, open, active: () => !!active(), verified, unread,
    failedCheck: () => failedCheck,
    // From here on the bridge may open this link, even if we close it at once.
    requested: () => requested,
    pause() {
      if (!verified()) throw Error('product attempt rejected');
      try { socket.pause(); }
      catch { failedCheck = 'pause-io'; throw Error('product attempt rejected'); }
    },
    resume({ buffered = false } = {}) {
      if (!verified() || (buffered !== true && socket.readableLength > 32768))
        throw Error('product attempt rejected');
      try { socket.resume(); }
      catch { failedCheck = 'resume-io'; throw Error('product attempt rejected'); }
    },
    watch(listener) {
      if (typeof listener !== 'function' || stopping || lost)
        throw Error('product attempt rejected');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close
  });
}

module.exports = { beginProductAttempt, parsePrivateUpgrade };
