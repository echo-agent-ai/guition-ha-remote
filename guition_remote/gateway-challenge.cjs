'use strict';

function challenge({ clock, admitUntil, check, writePong, onLease, fail, onValidated }) {
  let deadline = admitUntil;
  let lastTime = -Infinity;
  let readyAt = null;
  let expected = 1;
  let pending = false;
  let stopped = false;
  let alarm = null;

  function disarm() {
    const old = alarm;
    alarm = null;
    old?.cancel();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    try { disarm(); } catch { /* Already fenced, including queued callbacks. */ }
  }

  function revoke() {
    if (!stopped) {
      stop();
      fail('challenge_failed');
    }
    return false;
  }

  function live(until = deadline) {
    if (stopped) return false;
    let now;
    try { now = clock.now(); } catch { return revoke(); }
    if (!Number.isFinite(now) || !Number.isFinite(until) || now < lastTime || now >= until) {
      return revoke();
    }
    lastTime = now;
    return !stopped;
  }

  // Keep the nearest cutoff armed even while an owner callback is blocked.
  function arm(until) {
    if (!live(until)) return false;
    if (alarm && deadline === until) return true;
    try {
      disarm();
      deadline = until;
      const current = {};
      alarm = current;
      current.cancel = clock.at(until, () => {
        if (alarm !== current) return;
        alarm = null;
        arm(until); // An early wake must not leave the deadline unguarded.
      });
      if (typeof current.cancel !== 'function') return revoke();
      return live();
    } catch {
      return revoke();
    }
  }

  function baselineWritten() {
    if (readyAt !== null || !live()) return revoke();
    readyAt = lastTime;
    return true;
  }

  function canPing() {
    return live() && readyAt !== null && !pending && expected <= 0xffffffff;
  }

  async function ping(payload, receivedAt) {
    if (!canPing() || !Number.isFinite(receivedAt) || receivedAt < readyAt || receivedAt > lastTime ||
        !Buffer.isBuffer(payload) || payload.length !== 20 || payload.readUInt32BE(0) !== expected) {
      return revoke();
    }
    pending = true;
    const seq = expected;
    if (seq === 2) {
      try { onValidated?.(seq, receivedAt); } catch { /* Observation grants no lease. */ }
    }
    const cut = receivedAt + 2000;
    const until = Math.min(cut, deadline);
    try {
      const echo = Buffer.from(payload);
      if (!arm(until)) return false;
      if (await check(seq, until) !== true || !live()) return revoke();
      if (await writePong(echo, until) !== true || !live()) return revoke();

      // Replacing the timer is not permission to cross the previous deadline.
      if (!arm(cut) || !live(until)) return false;
      readyAt = lastTime;
      expected++;
      pending = false;
      onLease(seq, cut);
      return !stopped;
    } catch {
      return revoke();
    }
  }

  arm(admitUntil);
  return { baselineWritten, canPing, ping, stop };
}

module.exports = { challenge };
