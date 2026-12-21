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

function createProductDisplay({ binding, profile = 'product-display-v1', sustained = false,
  attempt, configured, original, dashboard, display, remoteHost, epoch, current,
  checkScreen = checkProductScreen, checkContinuity = checkProductContinuity,
  nativeReader = checkedNativeReader, onLoss,
  retireExpectedReceiver, onAuthenticatedRequest,
  authenticate, createWitness, ws, upgrade = upgradePublic, clock = {
    now: () => performance.now(),
    at: (until, callback) => {
      const timer = setTimeout(callback, Math.max(0, until - performance.now()));
      return () => clearTimeout(timer);
    }
  }, onPong = () => {} }) {
  const lan = remoteHost !== undefined;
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
  let backing;
  const codes = new Set(['deadline-pre-pong', 'deadline-post-pong',
    'dashboard-refused', 'identity-refused', 'screen-refused', 'screen-changed',
    'screen-mismatch', 'screen-backing', 'screen-format', 'transport-closed',
    'native-parse', 'native-queue', 'input-refused', 'product-refused']);
  let baselineBytes = 0;
  const baseline = [], updates = [];
  let paused = false;
  let renewalPending = false, updateWake, nextUpdate;
  let peak = 0, pauseCount = 0, pausedAt, pauseMs = 0;
  let inflight = 0, writeStart, lastWrite, failedCheck, failureSnapshot, issuing = false;
  let updateBytes = 0, pending, external, peer, lease, wake, timer, pumping = false;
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
    if (!live() || confirmations < 2) return false;
    if (clock.now() < confirmedUntil) return true;
    failedCheck ??= 'expired-credit';
    return false;
  }
  const input = profile === 'product-interactive-v1' ? createProductInput({
    current: inputCurrent,
    check: () => prepare(false),
    dispatch: (kind, x, y, allowed) => current ?
      original.touch(kind, x, y, allowed) : original.touch(kind, x, y),
    cancel: () => original.touchCancel(),
    onLoss: () => fault('input-refused')
  }) : null;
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
    clearTimeout(timer);
    lease?.stop();
    peer?.abort();
    external?.destroy();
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
      return fault('product-refused');
    }
    if (external.readableLength !== 0) {
      failedCheck ??= 'terminal-unread';
      return fault('product-refused');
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
    try { submission = peer.sendBinary(packet); }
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
    } catch { fault(); }
  }
  async function runUpdate() {
    try { await input.serialize(writeUpdate); }
    catch { fault(); }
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
      updates.push(packet.bytes);
      updateBytes += packet.bytes.length;
      peak = Math.max(peak, updateBytes);
    }
  });
  function onNative(bytes) {
    if (stopped || faulted) throw Error('product display rejected');
    if (terminalCheck || receiverClosed) return;
    if (!active()) throw Error('product display rejected');
    if (!full) phase = 'native-stream';
    try {
      parser.push(bytes);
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
    catch {
      const code = phase === 'native-limit' ? 'native-queue' : 'native-parse';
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
        onBacking: value => { if (active() && !backing) backing = value; },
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
      panelId: binding.panel_id, username: binding.login });
    socket.on('error', receiverError);
    socket.on('end', receiverEnd);
    socket.on('close', receiverClose);
    timer = setTimeout(() => fault('deadline-pre-pong'), 30000);
    function readRequest() {
      try {
        if (!active() || socket.readableLength > 4096 ||
            socket.readableLength === 0) return;
        const submission = reader.push(socket.read(socket.readableLength));
        if (!submission) return;
        phase = 'receiver-request';
        socket.removeListener('readable', readRequest);
        pending = admit(submission).catch(() => fault(undefined, false, admissionFailure));
      } catch { fault(undefined, false, 'request-refused'); }
    }
    socket.on('readable', readRequest);
  }
  async function admit(submission) {
    let proof, witness;
    try {
      phase = 'receiver-proof';
      if (!onAuthenticatedRequest && !attempt()?.active()) throw Error();
      if (!dashboard.ready()) {
        admissionFailure = 'dashboard-refused';
        throw Error();
      }
      if (!active() || controller.signal.aborted) throw Error();
      admissionFailure = 'auth-refused';
      try {
        proof = await authenticate({ username: submission.username,
          password: submission.password, signal: controller.signal });
      } finally {
        // A missing proof cannot distinguish refused credentials from failed revocation.
        if (typeof proof?.witness !== 'function' || typeof proof.discard !== 'function')
          cleanupSafe = false;
      }
      if (!active() || !cleanupSafe) throw Error();
      if (lan) phase = 'receiver-witness';
      admissionFailure = 'witness-refused';
      witness = await createWitness();
      if (!active() || await proof.witness(witness) !== true || !active()) throw Error();
      admissionFailure = 'proof-cleanup';
    } finally {
      try { proof?.discard(); } catch { cleanupSafe = false; }
      try { await witness?.close(); } catch { cleanupSafe = false; }
      if (!cleanupSafe) {
        closeFailure ??= 'display-cleanup';
        throw Error();
      }
    }
    if (!active()) throw Error();
    if (onAuthenticatedRequest) {
      if (lan) phase = 'private-open';
      admissionFailure = 'private-open-refused';
      await onAuthenticatedRequest(submission.password);
      if (!active()) throw Error();
      if (lan && phase === 'private-open') phase = 'await-frame';
    }
    admissionFailure = undefined;
    await awaitReady();
    if (!active()) throw Error();
    phase = 'receiver-screen';
    await prepare();
    if (!live()) throw Error();
    admissionFailure = 'upgrade-refused';
    if (external.readableLength !== 0 || external.readableFlowing === true) throw Error();
    clearTimeout(timer);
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
          'product-refused'));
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
        if (number >= 2) confirmedUntil = until;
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
    peer = upgrade(ws, external, submission.key, frame, {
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
    admissionFailure = undefined;
    external.off('error', receiverError);
    external.off('end', receiverEnd);
    external.off('close', receiverClose);
    phase = 'public-admitted';
    for (const packet of baseline) {
      if (!live() || await peer.sendBinary(packet) !== true) throw Error();
    }
    baseline.length = 0;
    if (!live() || !lease.baselineWritten()) throw Error();
    phase = 'baseline-written';
    if (!lan) attempt().pause();
  }
  function withdraw() {
    if (stopped) return;
    stopped = true;
    settleTerminal?.(false);
    cancelUpdate();
    input?.withdraw();
    controller.abort();
    clearTimeout(timer);
    lease?.stop();
    peer?.abort();
    external?.destroy();
    signalReady();
    baseline.length = 0;
    updates.length = 0;
    updateBytes = 0;
  }
  async function join() {
    let timeout, step = 'display-terminal';
    try {
      const verified = !terminalCheck || await terminalCheck;
      if (!verified) closeFailure ??= step;
      step = 'withdraw';
      withdraw();
      step = 'display-writes';
      const writes = Promise.race([
        Promise.resolve(peer?.drained?.()).then(() => true),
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
      const [inputSafe, written] = await Promise.all([contacts, writes, pending]);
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
    closeFailure: () => closeFailure,
    allowReceiverClose, receiverStopped: () => receiverRetired,
    frame: () => frame, phase: () => phase, stage: () => firstFailure ?? phase, baseline: () => baseline.slice(),
    updates: () => updates.slice(), live: () => !terminalCheck && live(),
    get terminalCheck() { return terminalCheck; } });
}

module.exports = { createProductDisplay };
