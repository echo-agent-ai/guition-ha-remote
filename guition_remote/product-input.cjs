'use strict';

// One serial, bounded contact owner. The 8-byte wire message comes from the
// firmware encoder; transport admission and the confirmed lease live outside.
function createProductInput({ current, check, dispatch, cancel, onLoss }) {
  if ([current, check, dispatch, cancel, onLoss].some(fn => typeof fn !== 'function'))
    throw Error('product input rejected');
  let lost = false, logicalHeld = false, mayHold = false, cancelled = false;
  let x = 0, y = 0, queued = 0, tail = Promise.resolve(), issued, waiting, closing, closeFailure;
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
      if (current() !== true || !gesture(bytes)) throw Error();
      const kind = bytes[2];
      // The panel moves faster than a busy browser answers. The last contact
      // is a move that has not started: let it carry this newer position.
      if (kind === 2 && waiting) {
        waiting.x = x; waiting.y = y;
        return true;
      }
      if (queued >= 32) throw Error();
      const contact = { x, y };
      waiting = kind === 2 ? contact : undefined;
      queued++;
      void serial(async () => {
        if (waiting === contact) waiting = undefined;
        if (await check() !== true || !active()) throw Error();
        // Track the gesture when Chromium receives it, not at admission or
        // while its target is still being checked: Chromium refuses a cancel
        // without a touch, and a queued up must not clear a later down.
        const work = { sent: false };
        issued = work;
        const handed = () => {
          work.sent = true;
          if (kind === 1) mayHold = true;
        };
        const sending = Promise.resolve(dispatch(kind === 1 ? 'down' : kind === 2 ? 'move' : 'up',
          contact.x, contact.y, active, handed)).then(() => {
          if (!work.sent) handed();
          // An issued up can be acknowledged after withdrawal, before close joins us.
          if (kind === 3) mayHold = false;
        }).finally(() => { if (issued === work) issued = undefined; });
        work.settled = sending.catch(() => {});
        await sending;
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
    closing = (async () => {
      // Only a touch that Chromium may already have can hold up retirement.
      // Checks and contacts still waiting are dropped with this owner.
      let timer, safe = true;
      const limit = new Promise(resolve => { timer = setTimeout(() => resolve('late'), 10000); });
      try {
        const work = issued;
        if (work && await Promise.race([work.settled, limit]) === 'late' && work.sent) {
          closeFailure = 'input-join';
          return false;
        }
        if (mayHold && !cancelled) {
          cancelled = true;
          const done = Promise.resolve().then(cancel).then(() => true, () => false);
          safe = await Promise.race([done, limit]) === true;
          if (!safe) closeFailure = 'input-cancel';
        }
        return safe;
      } finally { clearTimeout(timer); }
    })();
    return closing;
  }
  return Object.freeze({ accept, discard: bytes => lost && gesture(bytes), serialize, idle: () => tail,
    quiet: () => !logicalHeld && queued === 0, withdraw, close, closeFailure: () => closeFailure });
}

module.exports = { createProductInput };
