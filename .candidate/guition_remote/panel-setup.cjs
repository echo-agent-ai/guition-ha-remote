'use strict';

const { randomBytes } = require('node:crypto');
const claimed = new WeakSet();
const keys = ['Tab', 'Enter', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'Home', 'End'];

// Runs only inside the Ingress document. No keyboard listener outside the view.
function showPanel(origin, allowedKeys) {
  const view = document.getElementById('screen');
  const start = document.getElementById('start');
  const finish = document.getElementById('finish');
  const status = document.getElementById('status');
  const context = view.getContext('2d');
  if (location.origin !== origin) return;
  let operator, ended = false, timer, stale, pending = Promise.resolve();
  async function post(action, input) {
    const headers = { 'content-type': 'application/json' };
    if (operator) headers['x-panel-operator'] = operator;
    const response = await fetch('./' + action, {
      method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      keepalive: action === 'close' || action === 'finish',
      headers, body: input ? JSON.stringify(input) : undefined
    });
    if (!response.ok) throw Error();
    return response;
  }
  async function end(action) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    clearTimeout(stale);
    view.hidden = true;
    context.clearRect(0, 0, 1280, 800);
    finish.disabled = true;
    status.textContent = 'Setup closed.';
    if (!operator) return;
    try {
      await post(action);
      if (action === 'finish') status.textContent = 'Setup finished. Close this view.';
    } catch { status.textContent = 'Setup stopped. Completion was not confirmed.'; }
    operator = undefined;
  }
  function enqueue(task) {
    pending = pending.then(() => {
      if (!ended && operator) return task();
    }).catch(() => end('close'));
  }
  function frame() {
    enqueue(async () => {
      const response = await post('frame');
      const image = await createImageBitmap(await response.blob());
      try {
        if (ended) return;
        context.drawImage(image, 0, 0, 1280, 800);
        clearTimeout(stale);
        stale = setTimeout(() => end('close'), 15000);
        if (view.hidden) {
          view.hidden = false;
          finish.disabled = false;
          status.textContent = 'Panel connected.';
          view.focus();
        }
        timer = setTimeout(frame, 300);
      } finally { image.close(); }
    });
  }
  start.disabled = false;
  start.addEventListener('click', async () => {
    start.disabled = true;
    try {
      operator = await (await post('open')).text();
      if (ended) { await post('close'); return; }
      frame();
    } catch { status.textContent = 'Setup unavailable. Close this view.'; }
  });
  view.addEventListener('click', event => {
    view.focus();
    const box = view.getBoundingClientRect();
    const x = Math.floor((event.clientX - box.left) * 1280 / box.width);
    const y = Math.floor((event.clientY - box.top) * 800 / box.height);
    enqueue(() => post('input', ['click', x, y]));
  });
  view.addEventListener('keydown', event => {
    const key = event.key;
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (key === 'Escape' || (key === 'Tab' && event.shiftKey)) {
      event.preventDefault();
      finish.focus();
      return;
    }
    if (!allowedKeys.includes(key) && !/^[^\p{C}]$/u.test(key)) return;
    event.preventDefault();
    enqueue(() => post('input', ['key', key]));
  });
  finish.addEventListener('click', () => end('finish'));
  window.addEventListener('pagehide', () => end('close'));
}

function shell(res, origin) {
  const nonce = randomBytes(18).toString('base64');
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; ` +
    `style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Panel setup</title>
<style nonce="${nonce}">
body{color-scheme:light dark;font:1rem/1.5 system-ui;margin:1rem auto;max-width:1280px;padding:0 1rem}
h1{font-size:1.4rem}button{font:inherit;padding:.5rem 1rem;margin-right:.6rem}
canvas{width:100%;height:auto;cursor:pointer} :focus-visible{outline:3px solid #009ac4;outline-offset:3px}
</style>
<main><h1>Panel setup</h1>
<p>Sign in on the panel as the dedicated <strong>non-admin panel user</strong>.
Choose <strong>Keep me logged in</strong>, then select <strong>Finish setup</strong>.</p>
<p id="help">Click the panel or focus it to type. Tab moves between panel fields.
Escape returns to Finish setup. Closing this view cancels setup.</p>
<button id="start" disabled>Start setup</button><button id="finish" disabled>Finish setup</button>
<p id="status" role="status"></p>
<canvas id="screen" hidden width="1280" height="800" tabindex="0" role="application"
 aria-label="Home Assistant panel" aria-describedby="help"></canvas></main>
<script nonce="${nonce}">(${showPanel})(${JSON.stringify(origin)},${JSON.stringify(keys)})</script></html>`;
}

async function readInput(req, page) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128) return;
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { return; }
  if (!Array.isArray(input)) return;
  const [type, x, y] = input;
  if (type === 'click' && input.length === 3 && Number.isInteger(x) && x >= 0 && x < 1280 &&
      Number.isInteger(y) && y >= 0 && y < 800) return () => page.mouse.click(x, y);
  if (type !== 'key' || input.length !== 2 || typeof x !== 'string') return;
  if (keys.includes(x)) return () => page.keyboard.press(x);
  if (/^[^\p{C}]$/u.test(x)) return () => page.keyboard.insertText(x);
}

function local(frame) {
  try {
    const url = new URL(frame.url());
    return url.protocol === 'http:' && url.origin === 'http://homeassistant:8123' &&
      !url.username && !url.password;
  } catch { return false; }
}

// Only the dedicated setup owner may mount handle on the private IPv4 listener.
// The launcher must wait for done and independently verify the panel account.
function activatePanelSetup({ mode, browserOrigin, original }) {
  const page = original?.page;
  if (mode !== 'setup' || typeof browserOrigin !== 'string' ||
      !/^https?:\/\//.test(browserOrigin) || new URL(browserOrigin).origin !== browserOrigin ||
      typeof original?.verify !== 'function' || !local(page) || claimed.has(page))
    throw Error('setup unavailable');
  claimed.add(page);
  let operator, admin, running, idle, closing, failed = false, navigations = 0, resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const deadline = setTimeout(shutdown, 15 * 60 * 1000);
  function renew() {
    clearTimeout(idle);
    idle = setTimeout(shutdown, 15000);
  }
  function navigate(frame) {
    navigations++;
    if (!local(frame)) shutdown();
  }
  const listeners = { framenavigated: navigate, popup: shutdown, close: shutdown, crash: shutdown };
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener);

  // During a navigation the page's and the target's address differ for a
  // moment. Only that may settle, within 3 s; all else is refused at once.
  async function verified(ended = () => closing) {
    const trusted = () => local(page) && page.frames().every(local);
    for (let i = 0; trusted(); i++) {
      const agreed = await original.verify() === true;
      if (agreed || !trusted()) return agreed && trusted();
      if (ended() || i === 30 || await original.owned?.() !== true) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
  function shutdown() {
    failed = true;
    return revoke();
  }
  function revoke() {
    if (closing) return done;
    closing = true;
    operator = undefined;
    clearTimeout(idle);
    void (async () => {
      try {
        running?.cancel?.();
        await running?.task;
        if (!failed && !await verified(() => failed)) failed = true;
      } catch { failed = true; }
      clearTimeout(deadline);
      for (const [event, listener] of Object.entries(listeners)) page.off(event, listener);
      claimed.delete(page);
      resolveDone(failed ? 'closed' : 'finished');
    })();
    return done;
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    function reply(status, body) {
      if (res.destroyed) return;
      res.statusCode = status;
      res.end(body);
    }
    const headers = req.headers;
    const user = headers['x-remote-user-id'];
    const entry = req.method === 'GET' && req.url === '/';
    // Browser iframe navigations can omit Origin. Only the inert shell is
    // available that way. Never use Host or forwarding headers as a grant.
    if (req.socket.remoteAddress !== '172.30.32.2' || !/^[a-f0-9]{32}$/.test(user) ||
        !headers['x-remote-user-groups']?.split(',').includes('system-admin') ||
        (!(entry && headers.origin === undefined) && headers.origin !== browserOrigin))
      return reply(403);
    if (closing) return reply(410);
    if (entry) return reply(200, shell(res, browserOrigin));
    if (req.method !== 'POST' || headers['content-type'] !== 'application/json' ||
        !['/open', '/frame', '/input', '/finish', '/close'].includes(req.url))
      return reply(404);
    if (req.url === '/open') {
      if (operator || running) return reply(409);
    } else if (!operator || user !== admin || headers['x-panel-operator'] !== operator) {
      return reply(403);
    }
    if (req.url === '/close') {
      await shutdown();
      return reply(204);
    }
    if (req.url === '/finish') {
      const result = await revoke();
      return reply(result === 'finished' ? 204 : 410);
    }
    if (running) return reply(409);
    res.once('close', () => { if (!closing && !res.writableFinished) shutdown(); });
    const job = {};
    running = job;
    job.task = Promise.resolve().then(async () => {
      if (closing) return reply(410);
      let input, before = navigations;
      if (req.url === '/input') {
        job.cancel = () => req.destroy();
        input = await readInput(req, page);
        job.cancel = undefined;
        if (!input) return reply(400);
      }
      if (closing) return reply(410);
      const allowed = await verified();
      if (closing) return reply(410);
      if (!allowed) throw Error();
      renew();
      if (req.url === '/open') {
        admin = user;
        operator = randomBytes(32).toString('hex');
        res.setHeader('Content-Type', 'text/plain');
        return reply(200, operator);
      }
      if (input) {
        // It was meant for the page before a navigation, not for the next one.
        if (navigations === before) await input();
        return reply(closing ? 410 : 204);
      }
      // A navigation can cut an image off or leave it out of date: take another.
      let frame;
      for (let i = 0; !frame; i++) {
        before = navigations;
        frame = await page.screenshot({ type: 'jpeg', quality: 80, scale: 'css',
          fullPage: false, timeout: 5000 }).catch(() => undefined);
        if (closing) return reply(410);
        const same = await verified();
        if (closing) return reply(410);
        if (!same || (navigations === before ? !frame : i === 10)) throw Error();
        if (navigations !== before) frame = undefined;
      }
      res.setHeader('Content-Type', 'image/jpeg');
      // end() may only enqueue bytes. Hold the lease through flush or abort.
      await new Promise(resolve => {
        job.cancel = () => { if (!res.writableFinished) res.destroy(); };
        res.once('finish', resolve);
        res.once('close', resolve);
        reply(200, frame);
      });
    });
    try { await job.task; }
    catch {
      shutdown();
      reply(410);
    } finally { running = undefined; }
  }
  return Object.freeze({ handle, shutdown, done });
}

module.exports = { activatePanelSetup };
