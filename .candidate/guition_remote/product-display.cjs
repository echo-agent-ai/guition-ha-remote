'use strict';

const { nativeReader: checkedNativeReader } = require('./gateway-native.cjs');
const { checkProductScreen, checkProductContinuity } = require('./product-screen.cjs');
const { requestReader, upgradePublic } = require('./gateway-upgrade.cjs');
const { challenge } = require('./gateway-challenge.cjs');
const { createProductInput } = require('./product-input.cjs');
const { privateIPv4, validRemoteHost } = require('./app-options.cjs');
const { performance } = require('node:perf_hooks');

// A flowing push can finish a partial 32 KiB packet and add another 64 KiB.
const updateBudget = 256 * 1024;
const pauseAt = updateBudget - 32768 - 65536;
const resumeAt = 128 * 1024;
const startupQuietMs = 300;
const updateGapMs = 20;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// One negotiated wire owner. Only a single message from the baseline/update
// pump, one challenge and one transition control can be waiting at a time.
// Neither the input serializer nor a private proof owns the public writer.
function navigationChannel({ session, clock, upgrade, ws, external, key, initial }) {
  let child = initial, peer, lease, stopped = false, admitted = false;
  let n = 1, phase = 'baseline', retiring, barrier, candidate, echoed, outstanding = false;
  let arriving = false;
  let tail = Promise.resolve();
  const current = () => !stopped && session.current();
  const owns = owner => current() && child === owner;
  function close() {
    if (stopped) return;
    stopped = true;
    barrier?.resolve(false);
    lease?.stop();
    peer?.abort();
  }
  function fail(reason = 'websocket-refused') {
    if (stopped) return;
    // The panel did nothing wrong when its message met a display already refused.
    if (reason === 'websocket-refused') reason = child?.failure() ?? reason;
    close();
    session.loss(reason);
  }
  function write(bytes, guard, pong = false) {
    const result = tail.then(async () => {
      if (!current() || !guard()) return false;
      return pong ? peer.pong(bytes, guard) : peer.sendBinary(bytes, guard);
    });
    tail = result.catch(() => fail());
    return result;
  }
  function control(type, frame) {
    const bytes = Buffer.alloc(frame === undefined ? 5 : 9);
    bytes[0] = type;
    bytes.writeUInt32BE(n, 1);
    if (frame !== undefined) bytes.writeUInt32BE(frame, 5);
    return bytes;
  }
  function pause() {
    if (!current() || !admitted || !child || barrier || n === 0xffffffff) throw Error();
    retiring = { child, phase, confirmed: child.confirmed() };
    child = candidate = undefined;
    phase = 'pausing';
    n++;
    barrier = deferred();
    // Queued pixels and unissued Pongs are fenced by their original guard.
    // A crossing Pong can only be reissued after this whole PAUSE.
    void write(control(0x80), current).then(ok => {
      if (!ok) return fail('pause');
      phase = 'pause';
    }, () => fail('pause'));
    return barrier.promise;
  }
  async function refresh(next) {
    if (!current() || phase !== 'paused' || child) throw Error();
    child = next;
    phase = 'requesting';
    const ok = await write(control(0x81), () => owns(next) && next.active());
    if (owns(next)) {
      if (!ok) throw Error();
      phase = 'auth';
    } else if (ok && retiring?.child === next) retiring.phase = 'auth';
  }
  async function baseline(owner) {
    const guard = () => owns(owner) && owner.live();
    if (n !== 1 && !await write(control(0x82, owner.frame()), guard)) throw Error();
    // Withdrawal clears the array. Only a completed original LAST permits
    // the retiring panel to report COVERED before its PAUSED barrier.
    const count = owner.baseline.length;
    for (const [index, packet] of owner.baseline.entries()) {
      if (!guard() || !await write(packet, guard)) throw Error();
      if (!guard()) {
        if (index + 1 === count && retiring?.child === owner) retiring.phase = 'drawn';
        throw Error();
      }
    }
    if (!count) throw Error();
    owner.baseline.length = 0;
    phase = 'drawn';
  }
  async function resume(owner) {
    const guard = () => owns(owner) && owner.confirmed() && owner.live();
    if (!guard() || !await owner.check() || !guard() ||
        !await write(control(0x83), guard)) throw Error();
    if (!guard()) {
      if (retiring?.child === owner) retiring.phase = 'live';
      throw Error();
    }
    phase = 'live';
    admitted = true;
    session.resumed();
    owner.published();
  }
  function record(bytes) {
    const type = bytes[0], number = bytes.readUInt32BE(1), body = bytes.subarray(5);
    try {
      if (!current()) return false;
      if (retiring && number === n - 1) {
        if (type === 0x94 && retiring.phase === 'live') return retiring.child.discard(body);
        if ((type === 0x91 && retiring.phase === 'auth') ||
            (type === 0x92 && retiring.phase === 'drawn') ||
            (type === 0x93 && retiring.phase === 'covered' && retiring.confirmed)) {
          retiring.phase = 'discarded';
          return true;
        }
        return false;
      }
      if (number !== n) return false;
      if (type === 0x90 && phase === 'pause') {
        retiring = undefined;
        phase = 'paused';
        barrier.resolve(true);
        barrier = undefined;
        return true;
      }
      const owner = child;
      if (!owner?.active()) return false;
      if (type === 0x91 && phase === 'auth') {
        phase = 'refresh';
        owner.authenticate(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
        return true;
      }
      if (type === 0x92 && phase === 'drawn' && !outstanding && owner.live()) {
        if (n === 1 && !lease.baselineWritten()) return false;
        phase = 'covered';
        return true;
      }
      if (type === 0x93 && phase === 'covered' && owner.live() && owner.confirmed()) {
        phase = 'visible';
        session.visible();
        void resume(owner).catch(() => { if (owns(owner)) fail(owner.failure() ?? 'visibility'); });
        return true;
      }
      return type === 0x94 && phase === 'live' && owner.contact(body);
    } finally {
      if (type === 0x91) body.fill(0);
    }
  }
  async function check(_seq, until) {
    const owner = candidate;
    if (!owner) return current();
    const cancelled = deferred();
    const interrupt = () => cancelled.resolve(false);
    owner.signal.addEventListener('abort', interrupt, { once: true });
    try {
      const checked = await Promise.race([owner.check(), cancelled.promise]);
      return current() && clock.now() < until &&
        (owner !== child || (checked === true && owner.live()));
    } catch { return current() && owner !== child; }
    finally { owner.signal.removeEventListener('abort', interrupt); }
  }
  async function writePong(bytes, until) {
    while (current() && clock.now() < until) {
      const number = n, owner = candidate;
      const guard = () => current() && number === n && clock.now() < until &&
        (!candidate || candidate.live());
      if (await write(bytes, guard, true)) {
        echoed = owner;
        return current() && clock.now() < until;
      }
      // Only a proved pre-issue cancellation by PAUSE can be retried.
      if (number === n) return false;
    }
    return false;
  }
  function start() {
    lease = challenge({
      clock, admitUntil: clock.now() + 30000, check, writePong,
      // Only the panel's own message can be refused while it is being read.
      fail: () => fail(child?.failure() ?? (arriving ? 'panel-protocol' : 'deadline-post-pong')),
      onValidated: (_seq, at) => child?.observe('ping-valid', at),
      onLease(_seq, cut) {
        outstanding = false;
        const owner = echoed;
        echoed = candidate = undefined;
        if (!owner) return;
        if (!owns(owner) || !owner.live()) {
          // A second checked echo issued before PAUSE can solicit VISIBLE.
          // Record only discard permission, never a retired display credit.
          if (retiring?.child !== owner) return fail();
          if (owner.secondPending()) retiring.confirmed = true;
          return;
        }
        owner.credit(cut);
      }
    });
    peer = upgrade(ws, external, key, child.frame(), {
      navigation: true, current, now: clock.now, record,
      observe: (...args) => child?.observe(...args),
      fail: reason => fail(reason === 'transport-closed' ? reason : 'websocket-refused'),
      canPing: () => current() && lease.canPing(),
      ping(payload, at) {
        outstanding = true;
        candidate = ['covered', 'visible', 'live'].includes(phase) ? child : undefined;
        candidate?.renewing();
        arriving = true;
        const answered = lease.ping(payload, at);
        arriving = false;
        answered.catch(() => fail());
      }
    });
    return baseline(child);
  }
  return Object.freeze({ start, close, pause, refresh, baseline, open: current,
    admitted: () => admitted, published: () => phase === 'live',
    resumed: owner => child === owner && phase === 'live',
    drained: () => peer?.drained(), update: (owner, bytes) =>
      write(bytes, () => owns(owner) && phase === 'live' && owner.live() && owner.confirmed()) });
}

function createProductDisplay({ binding, profile = 'product-display-v1', sustained = false,
  attempt, configured, original, dashboard, display, remoteHost, epoch, current, session,
  checkScreen = checkProductScreen, checkContinuity = checkProductContinuity,
  nativeReader = checkedNativeReader, onLoss,
  retireExpectedReceiver, onAuthenticatedRequest, onRefused = () => {},
  backing, onBacking = () => {}, accepted,
  authenticate, createWitness, ws, upgrade = upgradePublic, clock = {
    now: () => performance.now(),
    at: (until, callback) => {
      const timer = setTimeout(callback, Math.max(0, until - performance.now()));
      return () => clearTimeout(timer);
    }
  }, onPong = () => {} }) {
  const lan = remoteHost !== undefined;
  const supervised = !!session && lan && sustained && profile === 'product-interactive-v1';
  const channel = () => session?.channel;
  let paint;
  if ((current !== undefined && typeof current !== 'function') ||
      ((epoch !== undefined || (lan && current !== undefined)) &&
       (typeof epoch?.route !== 'string' || !epoch.route || typeof current !== 'function')) ||
      (lan && (!sustained || !validRemoteHost(remoteHost))) ||
      !['product-display-v1', 'product-interactive-v1'].includes(profile) ||
      typeof sustained !== 'boolean' ||
      (sustained && (profile !== 'product-interactive-v1' ||
        typeof onAuthenticatedRequest !== 'function')) ||
      typeof attempt !== 'function' || typeof configured !== 'function' ||
      typeof original?.verify !== 'function' || typeof dashboard?.check !== 'function' ||
      typeof dashboard?.ready !== 'function' || typeof display?.loss !== 'function' ||
       typeof checkScreen !== 'function' || typeof checkContinuity !== 'function' ||
       typeof onLoss !== 'function' ||
       (onAuthenticatedRequest !== undefined && typeof onAuthenticatedRequest !== 'function') ||
       typeof retireExpectedReceiver !== 'function')
    throw Error('product display rejected');
  if (profile === 'product-interactive-v1' &&
      (typeof original.touch !== 'function' ||
       typeof original.touchCancel !== 'function')) throw Error('product display rejected');
  let stopped = false, faulted = false, full = false, frozen = false, frame, closing;
  let cleanupSafe = true, closeFailure;
  const active = () => !stopped && !faulted && !receiverClosed && (!current || current() === true);
  let expectedClose = false, receiverClosed = false, receiverRetired = false;
  let phase = 'setup', admissionFailure;
  let firstFailure, prepareFailure, pongCompleted = false, renewalUntil;
  let terminalCheck, settleTerminal;
  const codes = new Set(['deadline-pre-pong', 'deadline-post-pong',
    'dashboard-refused', 'identity-refused', 'screen-refused', 'screen-changed',
    'screen-mismatch', 'screen-timeout', 'screen-backing', 'screen-format', 'transport-closed',
    'native-parse', 'native-queue', 'invalid-url', 'invalid-display',
    'input-refused', 'product-refused']);
  let baselineBytes = 0;
  const baseline = [], updates = [];
  let paused = false;
  let renewalPending = false, updateWake, nextUpdate;
  let peak = 0, pauseCount = 0, pausedAt, pauseMs = 0;
  let inflight = 0, writeStart, lastWrite, failedCheck, failureSnapshot, issuing = false;
  let updateBytes = 0, pending, login, proof, external, peer, lease, wake, timer, pumping = false;
  let confirmations = 0;
  let confirmedUntil = -Infinity;
  const controller = new AbortController();
  // Connection-local observations only. The App's ingress uses performance.now;
  // sampling it directly here leaves the challenge's policy clock untouched.
  let pong1, seen, valid, firstEvent;
  let messages = 0, bytesWritten = 0;
  function observedAt() {
    try { return performance.now(); } catch { return NaN; }
  }
  function observe(kind, value) {
    if (!lan || stopped || faulted || receiverClosed || firstEvent) return;
    if (kind === 'pong-written') {
      // Challenge writes strictly in sequence, starting at 1.
      pong1 ??= observedAt();
    } else if (kind === 'binary-written') {
      // The baseline finishes before the first Ping can be accepted.
      if (pong1 === undefined) return;
      messages = Math.min(0xffffffff, messages + 1);
      bytesWritten = Math.min(0xffffffff, bytesWritten + value);
      if (inflight) lastWrite = observedAt() - writeStart;
    } else if (kind === 'ping-frame') {
      if (pong1 !== undefined) seen ??= value;
    } else if (kind === 'ping-valid') {
      if (value === seen) valid ??= value;
    } else {
      firstEvent = { kind, source: value, at: observedAt() };
      if (kind === 'error' && value === 'write' && inflight) failedCheck ??= 'update-completion';
      if (kind === 'shutdown' && value === 'upgrade' && issuing) failedCheck ??= 'update-submission';
      // The public adapter observes loss just before aborting its socket.
      failureSnapshot = pressure();
    }
  }
  function pressure() {
    if (!external) return undefined;
    const now = observedAt();
    let unread;
    try { unread = attempt()?.unread?.(); } catch { /* Optional evidence. */ }
    return { queued: updateBytes, peak, inflight, unread, paused: Number(paused), pauseCount,
      pauseMs: pauseMs + (paused ? now - pausedAt : 0),
      writeMs: inflight ? now - writeStart : lastWrite };
  }
  function observations() {
    return { pong1, messages, bytesWritten, seen, valid, firstEvent,
      check: failedCheck, pressure: failureSnapshot ?? pressure() };
  }
  function signalReady() {
    const resume = wake;
    wake = undefined;
    resume?.();
  }
  function privateFailure(link, fallback) {
    try { failedCheck ??= link?.failedCheck?.() ?? fallback; }
    catch { failedCheck ??= fallback; }
  }
  function live(identify = false, waiting = false) {
    if (!active()) return false;
    if (paint && !paint()) {
      // An ordinary view change at the same address. Whoever stops here
      // reports this reason: it costs the connection, never the App.
      failedCheck ??= 'dashboard-refused';
      prepareFailure ??= 'dashboard-refused';
      return false;
    }
    const link = attempt();
    if (link?.verified() !== true) {
      if (!waiting) privateFailure(link, 'identity-refused');
      if (identify) prepareFailure ??= 'identity-refused';
      return false;
    }
    const configuredNow = configured() === true;
    if (!configuredNow || dashboard.ready() !== true) {
      if (!waiting) failedCheck ??= configuredNow ? 'dashboard-refused' : 'configuration';
      if (identify) prepareFailure ??= 'dashboard-refused';
      return false;
    }
    if (display.loss() !== false) {
      if (!waiting) failedCheck ??= 'display-loss';
      if (identify) prepareFailure ??= 'screen-refused';
      return false;
    }
    return true;
  }
  function inputCurrent() {
    if (channel() && !channel().resumed(child)) return false;
    if (!live() || confirmations < 2) return false;
    if (clock.now() < confirmedUntil) return true;
    failedCheck ??= 'expired-credit';
    return false;
  }
  const input = profile === 'product-interactive-v1' ? createProductInput({
    current: inputCurrent,
    check: () => prepare(false),
    dispatch: (kind, x, y, allowed, handed) => original.touch(kind, x, y, allowed, handed),
    cancel: () => original.touchCancel(),
    onLoss: () => fault('input-refused')
  }) : null;
  const child = {
    live, active, baseline, observe, frame: () => frame, signal: controller.signal,
    contact: bytes => input.accept(bytes), discard: bytes => input.discard(bytes),
    check: () => input.serialize(() => prepare(false)),
    confirmed: () => confirmations >= 2 && clock.now() < confirmedUntil,
    secondPending: () => confirmations === 1, failure: () => prepareFailure,
    renewing() { renewalPending = true; },
    credit(until) {
      confirmedUntil = until;
      renewalPending = false;
      if (++confirmations === 2) nextUpdate = clock.now() + startupQuietMs;
      phase = confirmations === 1 ? 'confirmed-1' : confirmations === 2 ? 'confirmed-2' : 'renewed';
      onPong(confirmations);
      serviceUpdates();
    },
    published() {
      // Scrolling can replace visible cards on the same live epoch.
      // The paint witness proves publication, not steady-state continuity.
      paint = undefined;
      serviceUpdates();
    },
    authenticate(password) {
      pending = admit({ username: binding.login, password }, true)
        .catch(() => fault(undefined, false, admissionFailure));
    }
  };
  // A local fault stays without detail. These three name the panel's part.
  function panelDetail() {
    if (['update-submission', 'update-completion'].includes(failedCheck)) return 'websocket-refused';
    if (failedCheck === 'expired-credit') return 'deadline-pre-pong';
    if (failedCheck === 'challenge') return 'panel-protocol';
  }
  function dropProof() {
    const old = proof;
    proof = undefined;
    try { old?.discard(); } catch { cleanupSafe = false; }
  }
  function finishReceiver() {
    if (receiverClosed) return;
    receiverClosed = true;
    cancelUpdate();
    input?.withdraw();
    lease?.stop();
    peer?.abort();
    try {
      // Start controller retirement synchronously: it withdraws its listener
      // before the private connection is closed by the owner.
      const retirement = retireExpectedReceiver();
      Promise.all([retirement, input?.close()]).then(() => {
        receiverRetired = true;
        if (!firstFailure) phase = 'receiver-stopped';
        signalReady();
      }, fault);
    } catch { fault(); }
    signalReady();
  }
  function fault(code, verifiedClose = false, detail) {
    if (stopped || faulted) return;
    observe('shutdown', 'display');
    firstFailure = codes.has(code) ? code :
      codes.has(prepareFailure) ? prepareFailure : 'product-refused';
    failedCheck ??= firstFailure === 'product-refused' ? detail ?? firstFailure : firstFailure;
    failureSnapshot ??= pressure();
    faulted = true;
    cancelUpdate();
    input?.withdraw();
    void input?.close();
    baseline.length = 0;
    updates.length = 0;
    updateBytes = 0;
    controller.abort();
    dropProof();
    clearTimeout(timer);
    lease?.stop();
    peer?.abort();
    external?.destroy();
    channel()?.close();
    signalReady();
    settleTerminal?.(verifiedClose);
    // Keep the existing retirement decision independent of diagnostic detail.
    onLoss(firstFailure, verifiedClose, firstFailure === 'product-refused' ? detail : undefined);
  }
  function publicLoss(reason) {
    if (stopped || faulted) return;
    if (expectedClose) return finishReceiver();
    if (reason !== 'transport-closed') {
      const detail = phase === 'public-101' ? 'upgrade-refused' : 'websocket-refused';
      return fault('product-refused', false, reason === 'public_transport' ? detail : undefined);
    }
    if (!input || confirmations !== 1 || !pongCompleted) return fault('transport-closed');
    if (external.errored) {
      failedCheck ??= 'terminal-error';
      return fault('product-refused', false, 'transport-closed');
    }
    if (external.readableLength !== 0) {
      failedCheck ??= 'terminal-unread';
      return fault('product-refused', false, 'panel-protocol');
    }
    // Pong 2 reached the wire, but its continuity check still owns the original
    // deadline. Fence the peer now; only the challenge may finish that proof.
    if (terminalCheck) return;
    terminalCheck = new Promise(resolve => { settleTerminal = resolve; });
    // The verified terminal decision can be delayed by the continuity check.
    failureSnapshot = undefined;
    cancelUpdate();
    input.withdraw();
    try { pausePrivate(); } catch { fault('identity-refused'); }
  }
  function receiverGone(kind) {
    observe(kind, 'stream');
    publicLoss('transport-closed');
  }
  const receiverError = () => receiverGone('error');
  const receiverEnd = () => receiverGone('end');
  const receiverClose = () => receiverGone('close');
  function releaseHead() {
    updateBytes -= updates.shift().length;
  }
  function pausePrivate() {
    if (paused) return;
    const link = attempt();
    paused = true;
    pauseCount++;
    pausedAt = observedAt();
    try { link.pause(); }
    catch (error) { privateFailure(link, 'pause-io'); throw error; }
  }
  function completeUpdate() {
    lastWrite ??= observedAt() - writeStart;
    inflight = 0;
    releaseHead();
    if (paused && updateBytes <= resumeAt && !terminalCheck) {
      // resume() may synchronously deliver enough packets to pause again.
      const link = attempt();
      pauseMs += observedAt() - pausedAt;
      paused = false;
      try { link.resume({ buffered: true }); }
      catch (error) { privateFailure(link, 'resume-io'); throw error; }
    }
  }
  function cancelUpdate() {
    const old = updateWake;
    updateWake = undefined;
    old?.cancel?.();
  }
  function eligible() {
    return active() && !terminalCheck && !expectedClose &&
      (!channel() || channel().resumed(child)) &&
      confirmations >= 2 && !renewalPending && updates.length > 0;
  }
  function leaseTime() {
    const now = clock.now();
    if (!Number.isFinite(now) || now >= confirmedUntil) {
      failedCheck ??= 'expired-credit';
      throw Error();
    }
    return now;
  }
  async function writeUpdate() {
    // A Ping may have been dispatched after this turn joined the serializer.
    if (!eligible() || leaseTime() < nextUpdate) return;
    if (!live()) throw Error();
    const packet = updates[0];
    inflight = packet.length;
    writeStart = observedAt();
    lastWrite = undefined;
    let submission;
    issuing = true;
    try { submission = channel() ? channel().update(child, packet) : peer.sendBinary(packet); }
    catch (error) { failedCheck ??= 'update-submission'; throw error; }
    finally { issuing = false; }
    let success;
    try { success = await submission; }
    catch (error) { failedCheck ??= 'update-completion'; throw error; }
    if (!active() || terminalCheck) return;
    if (success !== true) {
      failedCheck ??= 'update-completion';
      throw Error();
    }
    if (!live()) throw Error();
    nextUpdate = leaseTime() + updateGapMs;
    completeUpdate();
  }
  function serviceUpdates() {
    if (pumping || updateWake || !eligible()) return;
    try {
      if (leaseTime() < nextUpdate) {
        const alarm = {};
        updateWake = alarm;
        alarm.cancel = clock.at(nextUpdate, () => {
          if (updateWake !== alarm) return;
          updateWake = undefined;
          serviceUpdates();
        });
        return;
      }
      pumping = true;
      void runUpdate();
    } catch { fault(undefined, false, panelDetail()); }
  }
  async function runUpdate() {
    try { await input.serialize(writeUpdate); }
    catch { fault(undefined, false, panelDetail()); }
    finally {
      pumping = false;
      // Recheck the real queue, including intake during resume or finalization.
      serviceUpdates();
    }
  }
  async function pumpLocal() {
    if (pumping || !peer || !lease || !confirmations || stopped || faulted || terminalCheck) return;
    pumping = true;
    try {
      if (!input && updates.length === 0) {
        if (!live()) throw Error();
        attempt().resume();
        return;
      }
      const perform = async () => {
        if (terminalCheck) return; // Queued behind the second Pong.
        while (updates.length && live()) {
          const packet = updates[0];
          releaseHead();
          if (await peer.sendBinary(packet) !== true || !live()) throw Error();
        }
        if (!live()) throw Error();
        attempt().resume();
      };
      if (input) await input.serialize(perform);
      else await perform();
    } catch { fault(); }
    finally { pumping = false; }
  }
  const parser = nativeReader('D', { profile: 'product-display-v1',
    origin: 'http://homeassistant:8123', path: epoch ? epoch.route : binding.dashboard_path }, packet => {
    if (!active()) throw Error('product display rejected');
    if (!full) {
      frame ??= packet.id;
      baselineBytes += packet.bytes.length;
      if (!packet.full || packet.id !== frame || baseline.length >= 20 ||
          baselineBytes > 655360) {
        failedCheck ??= 'baseline-limit';
        phase = 'native-limit';
        throw Error('product display rejected');
      }
      baseline.push(packet.bytes);
      if (packet.last) {
        if (packet.mask !== 0xfffff) {
          failedCheck ??= 'baseline-mask';
          throw Error('product display rejected');
        }
        full = true;
        phase = 'native-covered';
        signalReady();
      }
    } else {
      if (packet.bytes.length > 32768) {
        failedCheck ??= 'packet-limit';
        phase = 'native-limit';
        throw Error('product display rejected');
      }
      if (packet.bytes.length > (lan ? updateBudget : 32768) - updateBytes) {
        failedCheck ??= 'update-budget';
        phase = 'native-limit';
        throw Error('product display rejected');
      }
      if (supervised && packet.full && packet.bytes.length >= 11)
        packet.bytes.writeUInt16LE(packet.last ? 1 : 0, 9);
      updates.push(packet.bytes);
      updateBytes += packet.bytes.length;
      peak = Math.max(peak, updateBytes);
    }
  }, undefined, supervised ? () => dashboard.depart(epoch) : undefined);
  function onNative(bytes) {
    if (supervised && stopped) return;
    if (stopped || faulted) throw Error('product display rejected');
    if (terminalCheck || receiverClosed) return;
    if (!active()) throw Error('product display rejected');
    if (!full) phase = 'native-stream';
    try {
      if (parser.push(bytes) === 'retired' || stopped) return;
      if (full && !frozen) {
        parser.freeze();
        frozen = true;
      }
      if (lan) {
        if (updateBytes >= pauseAt) pausePrivate();
        serviceUpdates();
      } else if (full && peer) {
        attempt().pause();
        if (confirmations) void pumpLocal();
      }
    }
    catch (error) {
      const code = phase === 'native-limit' ? 'native-queue' :
        supervised && error?.reason === 'rejected_url' ? 'invalid-url' :
        supervised && error?.reason === 'bad_display' ? 'invalid-display' : 'native-parse';
      if (phase !== 'native-limit') phase = 'native-parse';
      fault(code);
      throw Error('product display rejected');
    }
  }
  async function prepare(fullScreen = true) {
    prepareFailure = undefined;
    async function requireCheck(code, action) {
      try {
        if (await action() === true) return;
      } catch { /* Preserve the original generic rejection below. */ }
      prepareFailure ??= code;
      failedCheck ??= prepareFailure;
      throw Error();
    }
    try {
      if (!full || !live(true)) throw Error();
      if (fullScreen) {
        await requireCheck('identity-refused', () => original.verify());
        if (!live(true)) throw Error();
        await requireCheck('dashboard-refused', () => epoch ? dashboard.check(epoch) : dashboard.check());
        if (!live(true)) throw Error();
      }
      const screen = fullScreen ? checkScreen : checkContinuity;
      await requireCheck('screen-refused', () => screen({
        original, dashboard, display, binding, backing, epoch, current: active,
        ...(fullScreen && paint ? { paint } : {}),
        ...(fullScreen && accepted ? { accepted } : {}),
        onBacking: value => {
          if (!active() || backing) return;
          backing = value;
          onBacking(value);
        },
        onFailure: code => { if (codes.has(code)) prepareFailure ??= code; }
      }));
      if (!live(true)) throw Error();
      prepareFailure = undefined;
      return true;
    } catch { throw Error('product display rejected'); }
  }
  async function awaitReady() {
    while (active()) {
      if (full && live(false, true)) return;
      if (prepareFailure) break; // A lost paint proof never comes back.
      await new Promise(resolve => { wake = resolve; });
    }
    throw Error('product display rejected');
  }
  function accept(socket) {
    if (!active() || external || typeof authenticate !== 'function' ||
        typeof createWitness !== 'function' || typeof upgrade !== 'function' ||
        (!ws && upgrade === upgradePublic) ||
        !socket?.encrypted ||
        (lan ? !privateIPv4(socket.remoteAddress) : socket.remoteAddress !== '127.0.0.1') ||
        socket.isSessionReused?.() !== false || socket.destroyed)
      throw Error('product display rejected');
    external = socket;
    if (lan) phase = 'receiver-request';
    const reader = requestReader({ authority: lan ? remoteHost + ':3000' : '127.0.0.1:3000',
      panelId: binding.panel_id, username: binding.login, navigation: supervised });
    // Until a complete, valid request arrives nothing else has started. The
    // supervised listener then keeps this owner for the next connection.
    let release;
    function attach() {
      socket.on('error', receiverError);
      socket.on('end', receiverEnd);
      socket.on('close', receiverClose);
    }
    if (supervised) {
      const failed = () => release('transport-closed');
      release = reason => {
        if (external !== socket) return;
        clearTimeout(timer);
        socket.removeListener('readable', readRequest);
        for (const event of ['end', 'close']) socket.off(event, failed);
        external = undefined;
        phase = 'setup';
        socket.destroy(); // The error listener stays for its last event.
        onRefused(reason);
      };
      for (const event of ['error', 'end', 'close']) socket.on(event, failed);
      timer = setTimeout(() => release('request-timeout'), 5000);
      release.done = () => {
        clearTimeout(timer);
        for (const event of ['error', 'end', 'close']) socket.off(event, failed);
        attach();
      };
    } else {
      attach();
      timer = setTimeout(() => fault('deadline-pre-pong'), 30000);
    }
    function readRequest() {
      try {
        if (!active() || socket.readableLength > 4096 ||
            socket.readableLength === 0) return;
        const request = socket.read(socket.readableLength);
        let submission;
        try { submission = reader.push(request); } finally { request.fill(0); }
        if (!submission) return;
        if (submission.navigation === true) {
          if (!supervised) throw Error();
          session.negotiated = true;
        }
        release?.done();
        phase = 'receiver-request';
        socket.removeListener('readable', readRequest);
        pending = admit(submission).catch(() => fault(undefined, false, admissionFailure));
      } catch {
        if (release) return release('request-refused');
        if (!lan) return fault(undefined, false, 'request-refused');
        clearTimeout(timer);
        detach();
        socket.removeListener('readable', readRequest);
        socket.on('error', () => {});
        external = undefined;
        socket.destroy();
        onRefused('request-refused');
      }
    }
    socket.on('readable', readRequest);
  }
  async function admit(submission, refresh = false) {
    try { await authorize(submission, refresh); }
    finally { submission.password = undefined; }
    admissionFailure = undefined;
    await awaitReady();
    if (!active()) throw Error();
    phase = 'receiver-screen';
    await prepare();
    if (!live()) throw Error();
    if (refresh) return channel().baseline(child);
    admissionFailure = 'upgrade-refused';
    if (external.readableLength !== 0 || external.readableFlowing === true) throw Error();
    clearTimeout(timer);
    if (submission.navigation === true) {
      phase = 'public-101';
      session.channel = navigationChannel({ session, clock, upgrade, ws, external,
        key: submission.key, initial: child });
      const started = channel().start();
      detach();
      await started;
      phase = 'baseline-written';
      return;
    }
    await admitLegacy(submission.key);
  }
  // The only step that owns something outside the page: a token that must be
  // revoked. Retirement joins it, but none of the page checks that follow.
  async function signIn(submission) {
    let outcome;
    try {
      const result = await authenticate({ username: submission.username,
        password: submission.password, signal: controller.signal,
        report: value => { outcome = value; } });
      if (typeof result?.witness === 'function' && typeof result.discard === 'function')
        proof = result;
    } finally {
      // Without a proof or an outcome nobody knows whether a token was left behind.
      if (!proof && !outcome) cleanupSafe = false;
      if (!active()) dropProof();
    }
    if (proof) return;
    if (outcome) admissionFailure = outcome.code === 'password-refused' ? 'login-refused' : 'login-interrupted';
    throw Error();
  }
  async function authorize(submission, refresh) {
    let witness;
    try {
      phase = 'receiver-proof';
      if (!onAuthenticatedRequest && !attempt()?.active()) throw Error();
      if (!dashboard.ready()) {
        admissionFailure = 'dashboard-refused';
        throw Error();
      }
      if (!active() || controller.signal.aborted) throw Error();
      admissionFailure = 'auth-refused';
      await (login = signIn(submission));
      if (!active() || !cleanupSafe) throw Error();
      if (lan) phase = 'receiver-witness';
      admissionFailure = 'witness-refused';
      witness = await createWitness();
      if (!active() || await proof.witness(witness) !== true || !active()) throw Error();
      admissionFailure = 'proof-cleanup';
    } finally {
      dropProof();
      try { await witness?.close(); } catch { cleanupSafe = false; }
      if (!cleanupSafe) {
        closeFailure ??= 'display-cleanup';
        throw Error();
      }
    }
    if (!active()) throw Error();
    if (onAuthenticatedRequest) {
      try {
        // Every image starts with this proof, not only a connected page change.
        if (refresh || (epoch && typeof dashboard.paint === 'function')) {
          if (refresh) phase = 'private-refresh';
          admissionFailure = 'dashboard-refused';
          paint = await dashboard.paint(epoch);
          if (!active() || paint() !== true) throw Error();
        }
        if (lan) phase = 'private-open';
        admissionFailure = 'private-open-refused';
        await onAuthenticatedRequest(submission.password, paint);
      } catch (error) {
        if (codes.has(error?.reason)) admissionFailure = error.reason;
        throw error;
      }
      if (!active()) throw Error();
      if (lan && phase === 'private-open') phase = 'await-frame';
    }
  }
  function detach() {
    admissionFailure = undefined;
    external.off('error', receiverError);
    external.off('end', receiverEnd);
    external.off('close', receiverClose);
  }
  async function admitLegacy(key) {
    const firstLease = { phase: 'pending', credited: false };
    const deadline = clock.now() + 30000;
    phase = 'public-101';
    lease = challenge({
      onValidated: (_seq, receivedAt) => observe('ping-valid', receivedAt),
      clock, admitUntil: deadline, fail: () => {
        let expired = false;
        try {
          const now = clock.now();
          expired = now >= (renewalUntil ?? deadline);
          if (!expired && confirmations >= 2 && now >= confirmedUntil) failedCheck ??= 'expired-credit';
        } catch { /* Fixed fallback. */ }
        if (!expired) failedCheck ??= prepareFailure ?? 'challenge';
        fault(prepareFailure ?? (expired ?
          (pongCompleted ? 'deadline-post-pong' : 'deadline-pre-pong') :
          'product-refused'), false, panelDetail());
      },
      async check(number, until) {
        phase = 'renewal-check';
        renewalUntil = until;
        pongCompleted = false;
        if (!active() || (!sustained && number > 30) || clock.now() >= until) return false;
        if (input) await input.serialize(() => prepare(false));
        else await prepare(false);
        return live() && clock.now() < until;
      },
      async writePong(bytes, until) {
        const perform = async () => {
          if (!live() || clock.now() >= until || await peer.pong(bytes) !== true || !active()) return false;
          pongCompleted = true;
          if (!live() || clock.now() >= until) return false;
          phase = 'post-pong-check';
          if (bytes.readUInt32BE(0) === 1) firstLease.phase = 'postcheck';
          await prepare(bytes.readUInt32BE(0) === 1);
          // Especially the first Pong: its write alone grants no readiness.
          if (!live() || clock.now() >= until) return false;
          if (bytes.readUInt32BE(0) === 1) firstLease.phase = 'committed';
          return true;
        };
        return input ? input.serialize(perform) : perform();
      },
      onLease(number, until) {
        if (!active()) return;
        if (terminalCheck) {
          if (number !== 2 || !live(true)) return fault();
          return fault('transport-closed', true);
        }
        if (number === 1) {
          if (firstLease.phase !== 'committed') return fault();
          firstLease.credited = true;
        }
        confirmations = number;
        pongCompleted = false;
        renewalUntil = undefined;
        if (number >= 2) {
          confirmedUntil = until;
          paint = undefined; // As in published(): this image is live now.
        }
        phase = number === 1 ? 'confirmed-1' : number === 2 ? 'confirmed-2' : 'renewed';
        onPong(number);
        if (!active()) return;
        if (lan) {
          renewalPending = false;
          if (number === 2) nextUpdate = clock.now() + startupQuietMs;
          serviceUpdates();
        } else void pumpLocal();
      }
    });
    peer = upgrade(ws, external, key, frame, {
      current: () => active() && !terminalCheck,
      now: clock.now, fail: publicLoss, firstLease, observe,
      canPing: () => !terminalCheck && !stopped && !faulted && lease.canPing() && live(),
      ping: (payload, receivedAt) => {
        if (!active() || terminalCheck) return;
        if (lan) renewalPending = true;
        void lease.ping(payload, receivedAt).catch(fault);
      },
      ...(input ? {
        canContact: inputCurrent,
        contact: bytes => input.accept(bytes)
      } : {})
    });
    // The upgrade now owns terminal classification, including partial ingress.
    // An earlier raw listener would preempt its protocol refusal on the same EOF.
    detach();
    phase = 'public-admitted';
    for (const packet of baseline) {
      if (!live() || await peer.sendBinary(packet) !== true) throw Error();
    }
    baseline.length = 0;
    if (!live() || !lease.baselineWritten()) throw Error();
    phase = 'baseline-written';
    if (!lan) attempt().pause();
  }
  function withdrawDisplay() {
    if (stopped) return;
    stopped = true;
    settleTerminal?.(false);
    cancelUpdate();
    input?.withdraw();
    controller.abort();
    dropProof();
    clearTimeout(timer);
    signalReady();
    baseline.length = 0;
    updates.length = 0;
    updateBytes = 0;
  }
  function withdraw() {
    withdrawDisplay();
    channel()?.close();
    lease?.stop();
    peer?.abort();
    external?.destroy();
  }
  async function join(displayOnly) {
    let timeout, step = 'display-terminal';
    try {
      // The App retires a connection from any phase, so it needs no such proof.
      const verified = !terminalCheck || await terminalCheck || !!epoch;
      if (!verified) closeFailure ??= step;
      step = 'withdraw';
      if (displayOnly) withdrawDisplay();
      else withdraw();
      step = 'display-writes';
      const writes = Promise.race([
        Promise.resolve(channel() ? channel().drained() : peer?.drained?.()).then(() => true),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 750); })
      ]).then(written => {
        if (!written) closeFailure ??= 'display-writes';
        return written;
      }, error => {
        closeFailure ??= 'display-writes';
        throw error;
      });
      step = 'display-input';
      const contacts = input?.close().then(safe => {
        if (!safe) closeFailure ??= input.closeFailure() ?? 'display-input';
        return safe;
      }, error => {
        closeFailure ??= 'display-input';
        throw error;
      });
      step = 'display-drain';
      const [inputSafe, written] = await Promise.all([contacts, writes,
        epoch ? login?.catch(() => {}) : pending]);
      return verified && inputSafe !== false && written && cleanupSafe;
    } catch (error) {
      closeFailure ??= step;
      throw error;
    } finally { clearTimeout(timeout); }
  }
  function close() {
    return closing ??= join();
  }
  function allowReceiverClose() {
    if (!live() || confirmations < 2 || !peer || expectedClose ||
        pumping || updateWake || renewalPending || updates.length || (input && !input.quiet()))
      throw Error('product display rejected');
    expectedClose = true;
  }
  return Object.freeze({ onNative, onConfigured: signalReady, accept, prepare, withdraw, close, observations,
    withdrawDisplay, joinDisplay: () => closing ??= join(true),
    refresh: () => channel().refresh(child),
    // A reload waits for a touch that Chromium may still hold, and only for that.
    releaseTouch: () => input ? input.close() : Promise.resolve(true),
    closeFailure: () => closeFailure,
    allowReceiverClose, receiverStopped: () => receiverRetired,
    frame: () => frame, phase: () => phase, stage: () => firstFailure ?? phase, baseline: () => baseline.slice(),
    updates: () => updates.slice(), live: () => !terminalCheck && live(),
    get terminalCheck() { return terminalCheck; } });
}

module.exports = { createProductDisplay };
