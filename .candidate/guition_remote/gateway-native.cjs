'use strict';

const { isUtf8 } = require('node:buffer');

const origin = 'http://homeassistant:8123';
const path = '/guition-proof/proof';
const root = Buffer.from(origin + '/');
const proof = Buffer.from(origin + path);
const info = Buffer.from('{"schema_version":1,"server_version":"unknown","settings":{}}');
const allTiles = 0xfffff;

// Match protocol.h's structural preflight. Only the client decodes the scan.
function scan(jpeg, pos) {
  let data = false;
  while (pos < jpeg.length) {
    if (jpeg[pos++] !== 0xff) {
      data = true;
      continue;
    }
    while (jpeg[pos] === 0xff) ++pos;
    if (pos === jpeg.length) return false;
    const marker = jpeg[pos++];
    if (marker === 0xd9) return data && pos === jpeg.length;
    if (marker === 0) data = true;
    else if (!data || marker < 0xd0 || marker > 0xd7) return false;
  }
  return false;
}

function validJpeg(jpeg, height) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return false;
  let sof;
  let pos = 2;
  while (pos < jpeg.length) {
    if (jpeg[pos++] !== 0xff) return false;
    while (jpeg[pos] === 0xff) ++pos;
    if (jpeg.length - pos < 3) return false;
    const marker = jpeg[pos++];
    const size = jpeg.readUInt16BE(pos);
    if (size < 2 || size > jpeg.length - pos) return false;
    const segment = jpeg.subarray(pos, pos + size);
    pos += size;
    if (marker === 0xc0) {
      if (sof || size !== 17 || segment[2] !== 8 || segment.readUInt16BE(3) !== height ||
          segment.readUInt16BE(5) !== 256 || segment[7] !== 3 ||
          segment[9] !== 0x22 || segment[12] !== 0x11 || segment[15] !== 0x11 ||
          segment[8] === segment[11] || segment[8] === segment[14] || segment[11] === segment[14] ||
          segment[10] > 3 || segment[13] > 3 || segment[16] > 3) return false;
      sof = segment;
    } else if (marker === 0xda) {
      if (!sof || size !== 12 || segment[2] !== 3 || segment[3] !== sof[8] ||
          segment[5] !== sof[11] || segment[7] !== sof[14] || segment[9] !== 0 ||
          segment[10] !== 63 || segment[11] !== 0 ||
          ((segment[4] | segment[6] | segment[8]) & 0xee)) return false;
      return scan(jpeg, pos);
    } else if (marker !== 0xdb && marker !== 0xc4 && marker !== 0xfe &&
               !(marker === 0xdd && size === 4) && !(marker >= 0xe0 && marker <= 0xef)) {
      return false;
    }
  }
  return false;
}

function display(bytes, previous, leg, baselineComplete, supervised) {
  if (bytes.length < 11 || bytes[1] !== 1 || bytes[6] !== 2) return null;
  const id = bytes.readUInt32LE(2);
  const count = bytes.readUInt16LE(7);
  const flags = bytes.readUInt16LE(9);
  if (!count || count > 20 || flags > 3) return null;
  const last = Boolean(flags & 1);
  const full = Boolean(flags & 2);
  if (leg === 'D' && !baselineComplete && !full) return null;
  let mask = 0;
  if (previous) {
    if (previous.last) {
      if (id !== ((previous.id + 1) >>> 0)) return null;
    } else {
      if (id !== previous.id || full !== previous.full) return null;
      mask = previous.mask;
    }
  }

  let pos = 11;
  for (let i = 0; i < count; ++i) {
    if (bytes.length - pos < 12) return null;
    const x = bytes.readUInt16LE(pos);
    const y = bytes.readUInt16LE(pos + 2);
    const width = bytes.readUInt16LE(pos + 4);
    const height = bytes.readUInt16LE(pos + 6);
    const size = bytes.readUInt32LE(pos + 8);
    pos += 12;
    if (x >= 1280 || y >= 800 || x % 256 || y % 256 || width !== 256 ||
        height !== (y === 768 ? 32 : 256) || size > bytes.length - pos) return null;
    const bit = 1 << (5 * (y / 256) + x / 256);
    if ((mask & bit) || !validJpeg(bytes.subarray(pos, pos + size), height)) return null;
    mask |= bit;
    pos += size;
  }
  // Grovety 1.2.5 can repaint just the top 768 rows with FULL still set.
  const redraw = leg === 'D' && baselineComplete && (supervised || mask === 0x7fff);
  if (pos !== bytes.length || (last && full && mask !== allTiles && !redraw) ||
      (!last && mask === allTiles)) return null;
  return { id, full, last, mask };
}

function validClose(bytes) {
  if (!bytes.length) return true;
  if (bytes.length < 2) return false;
  const code = bytes.readUInt16BE();
  return ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
          (code >= 3000 && code <= 4999)) && isUtf8(bytes.subarray(2));
}

function productRoute(url) {
  try {
    const parsed = new URL(url);
    if (parsed.href !== url || parsed.origin !== origin || parsed.username || parsed.password ||
        !url.startsWith(origin + '/') || parsed.pathname.startsWith('//') ||
        /^\/auth(?:\/|$)/i.test(decodeURIComponent(parsed.pathname))) return null;
    return url.slice(origin.length);
  } catch { return null; }
}

function nativeReader(leg, binding, emit, taps = undefined, onDeparture = undefined) {
  const product = binding?.profile === 'product-display-v1';
  const supervised = product && leg === 'D' && typeof onDeparture === 'function';
  if ((leg !== 'B' && leg !== 'D') || binding?.origin !== origin ||
      (product ? typeof binding.path !== 'string' || productRoute(origin + binding.path) !== binding.path :
        binding.path !== path) || typeof emit !== 'function') throw { reason: 'bad_binding' };
  const expected = product ? Buffer.from(origin + binding.path) : proof;

  let metadata, gap;
  if (leg === 'B' && taps !== undefined) {
    try {
      ({ metadata, gap } = taps);
    } catch {
      throw { reason: 'bad_binding' };
    }
    if (typeof metadata !== 'function' || typeof gap !== 'function') throw { reason: 'bad_binding' };
  }

  const header = Buffer.alloc(4);
  const assembly = Buffer.alloc(32768);
  let headerUsed = 0;
  let remaining = 0;
  let fragments = 0;
  let ordinal = 0;
  let used = 0;
  let previous;
  let baselineComplete = false;
  let retired = false;
  let seenInfo = false;
  let frozen = leg === 'D' && !product;
  let active = true;
  let pushing = false;
  let closing = false;
  let closed = false;

  function reject(fault, kind) {
    if (active) {
      active = false; // Neither observer reentry nor an observer error can replace the veto.
      try {
        if (metadata && kind !== undefined) {
          if (kind === null) gap(); // No representable ordinal.
          else metadata(ordinal, kind);
        }
      } catch {
        if (kind !== null) {
          try { gap(); } catch { /* Preserve the native fault. */ }
        }
      } finally {
        assembly.fill(0, 0, used);
      }
    }
    throw fault;
  }

  function fail(reason = 'bad_framing', kind) {
    reject({ reason }, kind);
  }

  function message(bytes) {
    if (!bytes.length) fail('bad_framing', 'empty');
    if (bytes[0] === 1) {
      previous = display(bytes, previous, leg, baselineComplete, supervised);
      if (!previous) fail('bad_display');
      if (leg === 'D') {
        if (!baselineComplete && previous.last && previous.full && previous.mask === allTiles)
          baselineComplete = true;
        const owned = Buffer.alloc(bytes.length);
        bytes.copy(owned);
        try {
          emit({ ...previous, bytes: owned });
        } catch {
          fail();
        }
        if (!active) fail();
      }
      return;
    }

    const kind = bytes[0] === 8 ? 'info' : bytes[0] === 6 ? 'url' : 'unknown';
    if (bytes.length < 6 || bytes[1] !== 1 || bytes.readUInt32LE(2) !== bytes.length - 6) {
      fail('bad_metadata', kind);
    }
    const body = bytes.subarray(6);
    if (bytes[0] === 8) {
      if (seenInfo || !body.equals(info)) fail('bad_metadata', kind);
      seenInfo = true;
      return;
    }
    if (bytes[0] !== 6) fail('bad_metadata', kind);
    const match = body.equals(expected);
    if (supervised && baselineComplete) {
      if (match) return;
      if (frozen && isUtf8(body) && productRoute(body.toString())) {
        retired = true;
        active = false;
        bytes.fill(0);
        onDeparture();
        return;
      }
    }
    if (!frozen && match && !(product && baselineComplete)) return;
    const classification = match ? 'proof_path' : body.equals(root) ? 'origin_root' : 'other';
    reject({ leg, frozen, reason: 'rejected_url', class: classification }, kind);
  }

  // Length 127 can never fit. Reject invalid opcodes at the first byte,
  // including controls between fragments; no private heartbeat is defined.
  function readHeader(byte) {
    header[headerUsed++] = byte;
    if (headerUsed === 1) {
      // Reserve on the first data opcode only. FIN, continuation, transport
      // splits and freeze never change the ordinal of an in-flight message.
      const opcode = byte & 0x7f;
      if (leg === 'B' && !fragments && (opcode === 1 || opcode === 2)) {
        if (ordinal === 0xffffffff) fail('bad_framing', null);
        ++ordinal;
        if (opcode === 1) fail('bad_framing', 'text');
      }
      if (byte === 0x88) {
        if (!closing || fragments || (previous && !previous.last)) fail();
      } else if (opcode !== (fragments ? 0 : 2) || ++fragments > 256) {
        fail();
      }
      return false;
    }
    if (headerUsed === 2) {
      if (byte > 126 || (header[0] === 0x88 && byte > 125)) fail();
      if (byte === 126) return false;
      remaining = byte;
    } else {
      if (headerUsed < 4) return false;
      remaining = header.readUInt16BE(2);
      if (remaining < 126) fail();
    }
    if (remaining > assembly.length - used) fail();
    headerUsed = 0;
    return true;
  }

  function push(bytes) {
    if (retired) return 'retired';
    if (!active || closed || pushing || !Buffer.isBuffer(bytes)) fail();
    pushing = true;
    let pos = 0;
    while (pos < bytes.length) {
      if (!remaining && !readHeader(bytes[pos++])) continue;
      const count = Math.min(remaining, bytes.length - pos);
      bytes.copy(assembly, used, pos, pos + count);
      used += count;
      pos += count;
      remaining -= count;
      if (remaining || !(header[0] & 0x80)) continue;

      const payload = assembly.subarray(0, used);
      if (header[0] === 0x88) {
        if (pos !== bytes.length || !validClose(payload)) fail();
        closed = true;
        pushing = false;
        payload.fill(0);
        used = 0;
        throw { reason: 'native_close' };
      }
      message(payload);
      payload.fill(0);
      fragments = used = 0;
      if (retired) return 'retired';
    }
    pushing = false;
  }

  function freeze() {
    if (!active || pushing || frozen) fail();
    frozen = true;
  }

  // Only display() establishes previous. The owner must still drain and guard B.
  function sawBDisplay() {
    return leg === 'B' && active && !pushing && !closing && Boolean(previous);
  }

  function requireBoundary() {
    if (!active || pushing || headerUsed || remaining || fragments || (previous && !previous.last)) fail();
  }

  // W4 calls this after its guarded drain, immediately before initiating local close.
  function beginClose() {
    requireBoundary();
    if (!frozen || closing) fail();
    closing = true;
  }

  function finish() {
    requireBoundary();
    if (closing && !closed) fail();
    active = false;
  }

  return { push, sawBDisplay, freeze, beginClose, finish };
}

module.exports = { nativeReader, productRoute };
