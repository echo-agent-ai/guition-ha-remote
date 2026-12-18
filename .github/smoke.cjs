'use strict';

// CI only. The setup App runs separately, with its normal entrypoint.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const core = 'http://homeassistant:8123';
const app = '172.30.32.3';
const options = {
  setup: true, browser_origin: core, remote_host: 'panel.invalid',
  panel_id: 'test-panel', login: 'test-user', user_id: 'a'.repeat(32),
  dashboard_path: '/test/home'
};

function checkConfig(config, labels) {
  assert.equal(config.slug, 'guition_remote');
  assert.deepEqual(config.arch, ['amd64']);
  assert.match(config.version, /^\d+\.\d+\.\d+$/);
  assert.equal(Object.hasOwn(config, 'image'), false);
  assert.equal(config.init, false);
  assert.deepEqual(config.options, { setup: false });
  assert.deepEqual(config.ports, { '3000/tcp': 3000 });
  assert.deepEqual([config.ingress, config.ingress_port, config.panel_admin], [true, 8099, true]);
  assert.deepEqual(labels, {
    'io.hass.name': config.name, 'io.hass.type': 'addon',
    'io.hass.arch': 'amd64', 'io.hass.version': config.version
  });
}

function checkOptions(parse) {
  assert.equal(parse(JSON.stringify(options)).setup.browserOrigin, core);
  for (const change of [{ setup: 'true' }, { browser_origin: undefined },
    { remote_host: '127.0.0.1' }, { user_id: 'invalid' }, { unknown: true }]) {
    assert.throws(() => parse(JSON.stringify({ ...options, ...change })), /app options rejected/);
  }
}

function prepare() {
  const config = JSON.parse(fs.readFileSync('/candidate/config.yaml', 'utf8'));
  checkConfig(config, JSON.parse(process.argv[3]));
  const modules = fs.readdirSync('/candidate').filter(name => name.endsWith('.cjs')).sort();
  assert.equal(modules.length, 22);
  assert.deepEqual(fs.readdirSync('/opt/guition').sort(), [...modules, 'stock-run'].sort());
  for (const name of modules) {
    const file = '/opt/guition/' + name;
    assert.ok(fs.readFileSync(file).equals(fs.readFileSync('/candidate/' + name)));
    execFileSync(process.execPath, ['--check', file], { stdio: 'ignore', timeout: 5000 });
  }
  assert.equal(fs.realpathSync('/opt/guition/stock-run'), '/app/run.sh');
  fs.accessSync('/app/bridge', fs.constants.X_OK);
  for (const [file, pin] of Object.entries({
    'run.sh': '745679c6b1fde12b04acb56ab4479a7a5ea9626ce935115c94dbc7da67d75997',
    bridge: '30f5848d9c611731e2868590b8b0c7d5a8ad019fd09ded3b489c21f03eb88139',
    'screen_gateway.js': 'f7db8da70721169d54630831b2e4de6243f19ed6fbded2acc86cf661af4dc5d8'
  })) {
    assert.equal(createHash('sha256').update(fs.readFileSync('/app/' + file)).digest('hex'), pin);
  }
  checkOptions(require('/opt/guition/app-options.cjs').parseAppOptions);
  fs.chmodSync('/data', 0o700);
  fs.writeFileSync('/data/options.json', JSON.stringify(options), { flag: 'wx', mode: 0o600 });
}

function fixture() {
  let navigated = false;
  http.createServer((req, res) => {
    if (req.socket.remoteAddress === '127.0.0.1') {
      res.writeHead(navigated ? 200 : 204).end();
      return;
    }
    if (req.socket.remoteAddress === app && req.headers.host === 'homeassistant:8123') {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><title>Setup test</title><script>fetch("/loaded",{method:"POST"})</script>');
        return;
      }
      if (req.method === 'POST' && req.url === '/loaded' && req.headers.origin === core &&
          /Chrome\//.test(req.headers['user-agent'])) {
        navigated = true;
        res.writeHead(204).end();
        return;
      }
    }
    res.writeHead(404).end();
  }).listen(8123, '0.0.0.0');
}

async function waitFor(url, headers, status) {
  for (;;) {
    try {
      const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (response.status === status) return response;
      assert.equal(response.status, 204); // Fixture listening, awaiting Chromium's callback.
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
    }
    await delay(250);
  }
}

async function probe() {
  await waitFor('http://127.0.0.1:8123/', {}, 200);
  const headers = { 'X-Remote-User-Id': 'b'.repeat(32), 'X-Remote-User-Groups': 'system-admin' };
  const url = `http://${app}:8099/`;
  const page = await waitFor(url, headers, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await page.text(), /<canvas id="screen" hidden width="1280" height="800"/);
  const denied = await fetch(url, {
    headers: { ...headers, 'X-Remote-User-Groups': 'system-users' },
    redirect: 'error', signal: AbortSignal.timeout(3000)
  });
  assert.equal(denied.status, 403);
  await new Promise((resolve, reject) => {
    const socket = net.connect(3000, app);
    socket.setTimeout(3000, () => socket.destroy(Error('timeout')));
    socket.once('connect', () => socket.destroy(Error('unexpected listener')));
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
  });
}

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  switch (process.argv[2]) {
    case 'prepare': return prepare();
    case 'fixture': return fixture();
    case 'ready': return waitFor('http://127.0.0.1:8123/', {}, 204);
    case 'probe': return probe();
    case 'stopped': {
      const profile = '/data/guition-panel-profile';
      assert.ok(fs.statSync(profile + '/chromium').isDirectory());
      assert.equal(fs.lstatSync(profile + '/in-use', { throwIfNoEntry: false }), undefined);
      return;
    }
    default: throw Error('unknown step');
  }
}

if (require.main === module) main().catch(() => {
  console.error('App smoke check failed');
  process.exitCode = 1;
});
