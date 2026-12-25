'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createXAuthority } = require('./x11-authority.cjs');

const inspect = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The parent owns a fresh, mode-0700 directory for this one renderer epoch.
// `signal` cancels startup only. A cancelled start is not a display loss.
async function startOwnedXvfb({ directory, executable = '/usr/bin/Xvfb', onLoss, signal }) {
  if (typeof onLoss !== 'function') throw Error('display loss callback required');
  if (signal?.aborted) throw Error('display startup rejected');
  let authority, child, exited, fb, closePromise, stopping = false, notified = false;
  const loss = error => {
    if (stopping || notified) return;
    notified = true;
    try { onLoss(error); } catch { /* An owner callback cannot hide display loss. */ }
  };
  let cancel;
  const cancelled = new Promise(resolve => { cancel = resolve; });
  const abort = () => { stopping = true; cancel(); };
  signal?.addEventListener('abort', abort, { once: true });
  // At most 1.2 s for TERM and 1 s for KILL.
  async function reap() {
    const running = () => child.exitCode === null && child.signalCode === null;
    if (running()) {
      child.kill('SIGTERM');
      await Promise.race([exited, wait(1200)]);
      if (running()) child.kill('SIGKILL');
    }
    return Promise.race([exited.then(() => true), wait(1000).then(() => false)]);
  }
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o700 || fs.readdirSync(directory).length)
      throw Error('display directory rejected');
    fb = directory;
    authority = createXAuthority(directory);
    // Without -noreset, Xvfb restarts itself when the readiness check leaves,
    // and drops a window manager that is just connecting.
    child = spawn(executable, [':99', '-screen', '0', '1280x800x24',
      '-fbdir', fb, '-auth', authority.path, '-nocursor', '-nolisten', 'tcp',
      '+extension', 'RANDR', '-noreset'], {
      env: { PATH: '/usr/bin:/bin', DISPLAY: ':99', XAUTHORITY: authority.path },
      stdio: 'ignore'
    });
    exited = new Promise(resolve => {
      child.once('error', error => { loss(error); resolve(); });
      child.once('exit', (code, signal) => {
        loss(Error(`display stopped: ${code ?? signal}`));
        resolve();
      });
    });
    const expected = path.join(fb, 'Xvfb_screen0');
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null || notified || stopping) break;
      try {
        await Promise.race([inspect('/usr/bin/xdpyinfo', [], {
          env: { PATH: '/usr/bin:/bin', DISPLAY: ':99', XAUTHORITY: authority.path },
          timeout: 500, maxBuffer: 128 * 1024
        }), cancelled]);
        if (!stopping && fs.existsSync(expected) && child.exitCode === null && !notified) {
          ready = true;
          break;
        }
      } catch { /* X is not yet accepting authenticated clients. */ }
      await Promise.race([wait(100), cancelled]);
    }
    if (!ready || stopping) throw Error('display startup rejected');
    function close() {
      if (!closePromise) closePromise = (async () => {
        stopping = true;
        const gone = await reap();
        authority.close();
        const current = fs.lstatSync(expected, { throwIfNoEntry: false });
        if (current?.isFile()) fs.unlinkSync(expected);
        if (!gone) throw Error('display shutdown rejected');
      })();
      return closePromise;
    }
    return Object.freeze({ pid: child.pid, display: ':99', authority: authority.path,
      framebuffer: expected, loss: () => notified, close });
  } catch (error) {
    const unwanted = stopping;
    let gone = true;
    if (child) {
      stopping = true;
      gone = await reap();
    }
    authority?.close();
    if (fb && child) {
      const expected = path.join(fb, 'Xvfb_screen0');
      if (fs.lstatSync(expected, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(expected);
    }
    if (!unwanted) {
      stopping = false;
      loss(error);
    }
    if (!gone) throw Error('display shutdown rejected');
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

module.exports = Object.freeze({ startOwnedXvfb });
