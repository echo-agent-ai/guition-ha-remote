'use strict';

const WIDTH = 1280;
const HEIGHT = 800;
const STRIDE = WIDTH * 4;
const PLANE_BYTES = STRIDE * HEIGHT;
const MAX_HEADER = 4096;
const MAX_COLORS = 256;
const snapshots = new WeakMap();

function parsePlane(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < PLANE_BYTES + 101 ||
      bytes.length > PLANE_BYTES + MAX_HEADER + 12 * MAX_COLORS) return null;

  // Own the bytes before validating them. A later positional read may reuse the input.
  const file = Buffer.from(bytes);
  const word = index => file.readUInt32BE(index * 4);
  const header = word(0);
  const colors = word(19);
  const pixelOffset = header + 12 * colors;
  if (header < 101 || header > MAX_HEADER || file[header - 1] !== 0 ||
      colors > MAX_COLORS || pixelOffset !== file.length - PLANE_BYTES) return null;
  // XWD v7 ZPixmap, LSBFirst, TrueColor BGRX. No padded stride or shifted window.
  if (word(1) !== 7 || word(2) !== 2 || word(3) !== 24 ||
      word(4) !== WIDTH || word(5) !== HEIGHT || word(6) !== 0 ||
      word(7) !== 0 || word(8) !== 32 || word(9) !== 0 || word(10) !== 32 ||
      word(11) !== 32 || word(12) !== STRIDE || word(13) !== 4 ||
      word(14) !== 0xff0000 || word(15) !== 0xff00 || word(16) !== 0xff ||
      word(17) !== 8 || word(18) !== MAX_COLORS ||
      word(20) !== WIDTH || word(21) !== HEIGHT ||
      word(22) !== 0 || word(23) !== 0 || word(24) !== 0) return null;

  function rgb() {
    const result = Buffer.alloc(WIDTH * HEIGHT * 3);
    for (let i = pixelOffset, j = 0; i < file.length; i += 4) {
      result[j++] = file[i + 2];
      result[j++] = file[i + 1];
      result[j++] = file[i];
    }
    return result;
  }
  const plane = Object.freeze({ pixelOffset, stride: STRIDE, rgb });
  snapshots.set(plane, file);
  return plane;
}

function samePlane(a, b) {
  // Include header, color table and every X byte, not just the visible channels.
  return snapshots.has(a) && snapshots.has(b) && snapshots.get(a).equals(snapshots.get(b));
}

// Everything before the pixels: header, window name and colour table.
function sameFormat(a, b) {
  return snapshots.has(a) && snapshots.has(b) && a.pixelOffset === b.pixelOffset &&
    snapshots.get(a).subarray(0, a.pixelOffset).equals(snapshots.get(b).subarray(0, b.pixelOffset));
}

function fullRoot(buffer, offset) {
  return buffer.readUInt32LE(offset) === 0 &&
    buffer.readUInt16LE(offset + 4) === WIDTH && buffer.readUInt16LE(offset + 6) === HEIGHT;
}

// One private, contiguous request sequence per connection. The owner registers
// Subtract, FetchRegion, GetInputFocus before feeding any replies for that cut.
function createDamageTracker({ byteOrder, root, damage, parts, notifyType, level, createSeq }) {
  const ids = [root, damage, parts];
  const valid = byteOrder === 'LE' && level === 3 &&
    ids.every(id => Number.isInteger(id) && id > 0 && id <= 0x1fffffff) &&
    new Set(ids).size === 3 && Number.isInteger(notifyType) && notifyType >= 64 && notifyType < 128 &&
    Number.isInteger(createSeq) && createSeq > 0 && createSeq <= 0xffff;
  let state = valid ? 'new' : 'fault';
  let lastSeq = createSeq;
  let expected;
  // Only the initial full-root reply has a body: one 8-byte rectangle.
  const packet = Buffer.alloc(40);
  let used = 0;

  function disconnect() {
    state = 'fault';
    return state;
  }

  function beginCut(seqs) {
    if (state === 'fault' || state === 'pending' || !Array.isArray(seqs) || seqs.length !== 3 ||
        lastSeq > 0xffff - 3 || seqs[0] !== lastSeq + 1 ||
        seqs[1] !== lastSeq + 2 || seqs[2] !== lastSeq + 3) return disconnect();
    expected = state === 'new' ? 'creation' : 'region';
    state = 'pending';
    return state;
  }

  function consume() {
    const seq = packet.readUInt16LE(2);
    if (expected === 'creation') {
      if (seq !== createSeq || packet[1] !== level || packet.readUInt32LE(4) !== root ||
          packet.readUInt32LE(8) !== damage || !fullRoot(packet, 16) || !fullRoot(packet, 24)) {
        return disconnect();
      }
      expected = 'region';
      return;
    }
    const length = packet.readUInt32LE(4);
    if (expected === 'region') {
      if (seq !== lastSeq + 2) return disconnect();
      if (lastSeq === createSeq) {
        if (length !== 2 || !fullRoot(packet, 8) || !fullRoot(packet, 32)) return disconnect();
      } else if (length !== 0 || packet.readBigUInt64LE(8) !== 0n) {
        return disconnect();
      }
      expected = 'focus';
      return;
    }
    if (seq !== lastSeq + 3 || length !== 0 || packet[1] > 2) return disconnect();
    state = lastSeq === createSeq ? 'armed' : 'clean';
    lastSeq = seq;
  }

  function feed(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) return disconnect();
    for (let offset = 0; offset < bytes.length;) {
      // Outside creation every event (including DamageNotify) and error poisons
      // the interval. Never publish a barrier with unexamined trailing bytes.
      if (state !== 'pending' ||
          (used === 0 && bytes[offset] !== (expected === 'creation' ? notifyType : 1))) {
        return disconnect();
      }
      const size = expected === 'region' && lastSeq === createSeq ? 40 : 32;
      const count = Math.min(size - used, bytes.length - offset);
      bytes.copy(packet, used, offset, offset + count);
      used += count;
      offset += count;
      if (used === size) {
        consume();
        used = 0;
      }
    }
    return state;
  }

  return { beginCut, feed, disconnect };
}

// Events are already validated owner facts, not wire commands. A/B are distinct
// paint samples; C includes the new sample and live page check after both D facts.
function createCheckpoints() {
  const steps = ['A', 'B', 'cut', 'openD', 'promoted', 'configured', 'LAST',
    'cut', 'C', 'cut', '101', 'ping1', 'challengePage', 'cut', 'pongWritten'];
  let index = 0;
  let state = 'pending';
  function advance(event) {
    if (state !== 'pending') return 'fault';
    if (steps[index] === 'configured' && event === 'LAST' && steps[index + 1] === 'LAST') {
      steps[index] = 'LAST';
      steps[index + 1] = 'configured';
    }
    if (event !== steps[index]) state = 'fault';
    else if (++index === steps.length) state = 'complete';
    return state;
  }
  return { advance };
}

module.exports = { parsePlane, samePlane, sameFormat, createDamageTracker, createCheckpoints };
