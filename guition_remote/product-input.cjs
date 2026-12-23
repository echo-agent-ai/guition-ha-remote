'use strict';

// One serial, bounded contact owner. The 8-byte wire message comes from the
// firmware encoder; transport admission and the confirmed lease live outside.
function createProductInput({ current, check, dispatch, cancel, onLoss }) {
  if ([current, check, dispatch, cancel, onLoss].some(fn => typeof fn !== 'function'))
    throw Error('product input rejected');
  let lost = false, logicalHeld = false, mayHold = false, cancelled = false;
  let x = 0, y = 0, queued = 0, tail = Promise.resolve(), closing, closeFailure;
  const active = () => !lost && current() === true;
  // Keep the reverse wire order until PAUSED, without retaining dispatch
  // permission. The panel may have already issued part of one more edge.
  function gesture(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length !== 8 || bytes[0] !== 2 ||
        bytes[1] !== 1 || bytes[3] !== 1 || ![1, 2, 3].includes(bytes[2])) return false;
    const kind = bytes[2], nextX = bytes.readUInt16LE(4), nextY = bytes.readUInt16LE(6);
    if (nextX >= 1280 || nextY >= 800 ||
        (kind === 1 ? logicalHeld : !logicalHeld) ||
        (kind === 3 && (nextX !== x || nextY !== y)) ||
        (kind === 2 && nextX === x && nextY === y)) return false;
    logicalHeld = kind !== 3;
    x = nextX; y = nextY;
    return true;
  }
  function withdraw(notify = false) {
    if (lost) return;
    lost = true;
    if (notify) onLoss();
  }
  function serialize(work) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }
  function serial(work) {
    return serialize(async () => {
      if (lost || current() !== true) throw Error('product input rejected');
      const value = await work();
      if (lost || current() !== true) throw Error('product input rejected');
      return value;
    });
  }
  function accept(bytes) {
    if (lost) return false;
    try {
      if (queued >= 32 || current() !== true || !gesture(bytes)) throw Error();
      const kind = bytes[2], nextX = x, nextY = y;
      queued++;
      void serial(async () => {
        if (await check() !== true || !active()) throw Error();
        // Track the gesture at dispatch, not at admission: a previous queued
        // up must not clear a later down that has since reached this target.
        if (kind === 1) mayHold = true;
        await dispatch(kind === 1 ? 'down' : kind === 2 ? 'move' : 'up', nextX, nextY, active);
        // An issued up can be acknowledged after withdrawal, before close joins us.
        if (kind === 3) mayHold = false;
      }).catch(() => withdraw(true)).finally(() => { queued--; });
      return true;
    } catch {
      withdraw(true);
      return false;
    }
  }
  function close() {
    if (closing) return closing;
    withdraw();
    async function bounded(work) {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve(work).then(() => true, () => false),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 750); })
        ]);
      } finally { clearTimeout(timer); }
    }
    closing = (async () => {
      // Join an issued CDP operation before cancelling on the same target.
      // A stalled operation must not hold renderer shutdown indefinitely.
      let safe = await bounded(tail);
      if (!safe) closeFailure = 'input-join';
      if (mayHold && !cancelled) {
        cancelled = true;
        if (!await bounded(Promise.resolve().then(cancel))) {
          closeFailure ??= 'input-cancel';
          safe = false;
        }
      }
      return safe;
    })();
    return closing;
  }
  return Object.freeze({ accept, discard: bytes => lost && gesture(bytes), serialize, idle: () => tail,
    quiet: () => !logicalHeld && queued === 0, withdraw, close, closeFailure: () => closeFailure });
}

module.exports = { createProductInput };
