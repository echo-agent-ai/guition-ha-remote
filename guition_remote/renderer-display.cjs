'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createXAuthority } = require('./x11-authority.cjs');

const inspect = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The parent owns a fresh, mode-0700 directory for this one renderer epoch.
async function startOwnedXvfb({ directory, executable = '/usr/bin/Xvfb', onLoss }) {
  if (typeof onLoss !== 'function') throw Error('display loss callback required');
  let authority, child, exited, fb, closePromise, stopping = false, notified = false;
  const loss = error => {
    if (stopping || notified) return;
    notified = true;
    try { onLoss(error); } catch { /* An owner callback cannot hide display loss. */ }
  };
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o700 || fs.readdirSync(directory).length)
      throw Error('display directory rejected');
    fb = directory;
    authority = createXAuthority(directory);
    child = spawn(executable, [':99', '-screen', '0', '1280x800x24',
      '-fbdir', fb, '-auth', authority.path, '-nocursor', '-nolisten', 'tcp',
      '+extension', 'RANDR'], {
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
      if (child.exitCode !== null || notified) break;
      try {
        await inspect('/usr/bin/xdpyinfo', [], {
          env: { PATH: '/usr/bin:/bin', DISPLAY: ':99', XAUTHORITY: authority.path },
          timeout: 500, maxBuffer: 128 * 1024
        });
        if (fs.existsSync(expected) && child.exitCode === null && !notified) {
          ready = true;
          break;
        }
      } catch { /* X is not yet accepting authenticated clients. */ }
      await wait(100);
    }
    if (!ready) throw Error('display startup rejected');
    function close() {
      if (!closePromise) closePromise = (async () => {
        stopping = true;
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await Promise.race([exited, wait(2000)]);
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        await exited;
        authority.close();
        const current = fs.lstatSync(expected, { throwIfNoEntry: false });
        if (current?.isFile()) fs.unlinkSync(expected);
      })();
      return closePromise;
    }
    return Object.freeze({ pid: child.pid, display: ':99', authority: authority.path,
      framebuffer: expected, loss: () => notified, close });
  } catch (error) {
    if (child) {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await exited;
    }
    authority?.close();
    if (fb && child) {
      const expected = path.join(fb, 'Xvfb_screen0');
      if (fs.lstatSync(expected, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(expected);
    }
    stopping = false;
    loss(error);
    throw error;
  }
}

module.exports = Object.freeze({ startOwnedXvfb });
