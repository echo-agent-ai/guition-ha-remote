'use strict';

const { install, evaluations, validateResult } = require('./ha-page.cjs');

function createProductPage({ original, binding, origin, onLoss = () => {} }) {
  const { page } = original ?? {};
  const expected = origin + binding.dashboard_path;
  if (origin !== 'http://homeassistant:8123' || typeof original?.verify !== 'function' ||
      typeof page?.evaluateHandle !== 'function' || typeof page?.evaluate !== 'function' ||
      typeof page?.on !== 'function' || typeof page?.off !== 'function' ||
      typeof page?.url !== 'function' || typeof onLoss !== 'function')
    throw Error('product page rejected');
  let handle, monitor, scan, seekUntil, started = false, autoAttempted = false;
  let ready = false, lost = false;
  let closed = false, checking = false;
  function fault() {
    if (lost || closed) return;
    lost = true;
    ready = false;
    clearTimeout(scan);
    onLoss();
  }
  function navigation() {
    if (ready || checking) fault();
  }
  function attempt() {
    if (!started || autoAttempted || closed || lost || checking || ready ||
        Date.now() >= seekUntil ||
        page.url() !== expected) return;
    autoAttempted = true;
    clearTimeout(scan);
    check().catch(() => {});
  }
  function start() {
    if (started || closed || lost) throw Error('product page rejected');
    started = true;
    seekUntil = Date.now() + 15 * 60 * 1000;
    function seek() {
      if (closed || lost || ready || checking || autoAttempted) return;
      if (page.url() === expected) { attempt(); return; }
      if (Date.now() >= seekUntil) return;
      scan = setTimeout(seek, 100);
    }
    seek();
  }
  page.on('framenavigated', navigation);
  page.on('close', fault);
  page.on('crash', fault);
  page.on('load', attempt);

  async function check() {
    if (closed || lost || checking || page.url() !== expected)
      throw Error('product page rejected');
    if (started) {
      autoAttempted = true;
      clearTimeout(scan);
    }
    checking = true;
    try {
      const deadline = Date.now() + 30000;
      if (await original.verify() !== true) throw Error('product page rejected');
      while (!await page.evaluate(() =>
        !!document.querySelector('home-assistant')?.hass?.connection?.socket)) {
        if (closed || lost || Date.now() >= deadline || page.url() !== expected)
          throw Error('product page rejected');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (closed || lost || Date.now() >= deadline || page.url() !== expected)
        throw Error('product page rejected');
      if (!handle) {
        handle = await page.evaluateHandle(install,
          { userId: binding.user_id, expectedUrl: expected });
        if (!handle || await handle.evaluate(evaluations.active) !== true)
          throw Error('product page rejected');
        monitor = handle.evaluate(evaluations.monitor).then(value => {
          if (value !== true) fault();
        }, fault);
      }
      for (;;) {
        if (closed || lost || page.url() !== expected || Date.now() >= deadline)
          throw Error('product page rejected');
        const status = await handle.evaluate(evaluations.presentation);
        if (status === 'absent') break;
        if (status !== 'present') throw Error('product page rejected');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      for (const probe of ['snapshot1', 'user', 'snapshot2']) {
        if (closed || lost || Date.now() >= deadline) throw Error('product page rejected');
        const result = await handle.evaluate(evaluations.read, probe);
        validateResult(probe, result, binding.user_id, expected);
        if (closed || lost || Date.now() >= deadline || page.url() !== expected ||
            await original.verify() !== true || closed || lost || Date.now() >= deadline)
          throw Error('product page rejected');
      }
      ready = true;
      return true;
    } catch {
      ready = false;
      throw Error('product page rejected');
    } finally {
      checking = false;
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    ready = false;
    clearTimeout(scan);
    page.off('framenavigated', navigation);
    page.off('close', fault);
    page.off('crash', fault);
    page.off('load', attempt);
    if (handle) {
      try { await handle.evaluate(evaluations.close); }
      finally {
        await monitor;
        await handle.dispose();
      }
    }
  }
  return Object.freeze({ check, start,
    ready: () => ready && !lost && !closed, close });
}

module.exports = { createProductPage };
