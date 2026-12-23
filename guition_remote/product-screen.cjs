'use strict';

const fs = require('node:fs');
const { inflateSync } = require('node:zlib');
const { parsePlane, samePlane } = require('./surface.cjs');

const WIDTH = 1280, HEIGHT = 800;
const PIXELS = WIDTH * HEIGHT * 4;
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function check(ok) {
  if (!ok) throw Error('product screen rejected');
}

// Buffer adaptation of paint-pair.cjs's bounded, opaque native PNG decoder.
function decode(png) {
  check(Buffer.isBuffer(png) && png.length <= 5 * 1024 * 1024 && png.subarray(0, 8).equals(signature));
  const parts = [];
  let channels, srgb = false, ended = false, count = 0;
  for (let pos = 8; pos < png.length;) {
    check(++count <= 256 && pos + 12 <= png.length);
    const length = png.readUInt32BE(pos);
    const end = pos + 8 + length;
    check(end + 4 <= png.length);
    const type = png.toString('latin1', pos + 4, pos + 8);
    let crc = 0xffffffff;
    for (let i = pos + 4; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ png[i]) & 255];
    check((~crc >>> 0) === png.readUInt32BE(end));
    const body = png.subarray(pos + 8, end);
    pos = end + 4;
    if (count === 1) {
      check(type === 'IHDR' && length === 13 && body.readUInt32BE(0) === WIDTH &&
        body.readUInt32BE(4) === HEIGHT && body[8] === 8 && (body[9] === 2 || body[9] === 6) &&
        body[10] === 0 && body[11] === 0 && body[12] === 0);
      channels = body[9] === 2 ? 3 : 4;
    } else if (type === 'sRGB') {
      check(!srgb && !parts.length && length === 1 && body[0] <= 3);
      srgb = true;
    } else if (type === 'IDAT') {
      parts.push(body);
    } else {
      check(type === 'IEND' && length === 0 && pos === png.length);
      ended = true;
    }
  }
  check(ended && parts.length);
  const compressed = Buffer.concat(parts);
  const stride = 1 + WIDTH * channels;
  const size = stride * HEIGHT;
  const decoded = inflateSync(compressed, { info: true, maxOutputLength: size });
  const raw = decoded.buffer;
  check(raw.length === size && decoded.engine.bytesWritten === compressed.length);
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3);
  for (let y = 0, out = 0; y < HEIGHT; y++) {
    const filter = raw[y * stride];
    check(filter <= 4);
    for (let x = 0, i = y * stride + 1; x < stride - 1; x++, i++) {
      const a = x >= channels ? raw[i - channels] : 0;
      const b = y ? raw[i - stride] : 0;
      if (filter === 1) raw[i] += a;
      if (filter === 2) raw[i] += b;
      if (filter === 3) raw[i] += (a + b) >>> 1;
      if (filter === 4) {
        const c = y && x >= channels ? raw[i - stride - channels] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        raw[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      if (channels === 4 && x % 4 === 3) check(raw[i] === 255);
      else rgb[out++] = raw[i];
    }
  }
  return rgb;
}

// One comparison on the launcher's owned display, not a continuous X11 guard.
function sameBacking(a, b) {
  return b && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.uid === b.uid;
}

async function checkProductScreen({ original, dashboard, display, backing, onBacking, onFailure,
  epoch, paint, current = () => true }) {
  let fd, reason, operation = 'screen-refused';
  function predicate(ok, code) {
    if (!ok) reason ??= code;
    check(ok);
  }
  try {
    const { page } = original;
    const { framebuffer } = display;
    const live = () => {
      predicate(original.page === page && display.framebuffer === framebuffer, 'identity-refused');
      predicate(current() === true && (epoch ? dashboard.current(epoch) : dashboard.ready()) === true,
        'dashboard-refused');
      if (paint !== undefined) predicate(paint() === true, 'dashboard-refused');
      predicate(display.loss() === false, 'screen-refused');
    };
    async function verify() {
      live();
      predicate(await original.verify() === true, 'identity-refused');
      live();
      predicate(await dashboard.check(epoch) === true, 'dashboard-refused');
      live();
      if (paint !== undefined) {
        predicate(await paint.verify() === true, 'dashboard-refused');
        live();
      }
    }

    live();
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    operation = 'screen-backing';
    fd = fs.openSync(framebuffer, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const source = fs.fstatSync(fd, { bigint: true });
    predicate(source.isFile() && source.nlink === 1n && source.uid === BigInt(process.getuid()) &&
      source.size >= BigInt(PIXELS + 101) && source.size <= BigInt(PIXELS + 4096 + 12 * 256),
    'screen-backing');
    if (backing) predicate(sameBacking(source, backing), 'screen-backing');
    function identity() {
      const current = fs.lstatSync(framebuffer, { bigint: true });
      predicate(current.isFile() && current.nlink === 1n && current.dev === source.dev &&
        current.ino === source.ino && current.size === source.size, 'screen-backing');
    }
    const bytes = Buffer.alloc(Number(source.size));
    function snapshot() {
      live();
      operation = 'screen-backing';
      identity();
      predicate(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length, 'screen-backing');
      identity();
      operation = 'screen-format';
      const plane = parsePlane(bytes);
      predicate(plane, 'screen-format');
      operation = 'screen-refused';
      return plane;
    }

    await verify();
    const before = snapshot();
    operation = 'screen-refused';
    const png = await page.screenshot({ type: 'png', fullPage: false, scale: 'device', timeout: 5000 });
    live();
    operation = 'screen-format';
    const rgb = decode(png);
    operation = 'screen-refused';
    predicate(rgb.equals(before.rgb()), 'screen-mismatch');
    await verify();
    predicate(samePlane(before, snapshot()), 'screen-changed');
    live();
    onBacking?.(Object.freeze({ dev: source.dev, ino: source.ino,
      size: source.size, uid: source.uid }));
    return true;
  } catch {
    try { onFailure?.(reason ?? operation); } catch { /* Reporting cannot affect refusal. */ }
    throw Error('product screen rejected');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Lightweight continuity after the original and first post-write screen
// proofs. Never use a cached ready bit alone: sample the same file identity,
// current owned target, and live HA page/account on every call.
async function checkProductContinuity({ original, dashboard, display, binding, backing, onFailure,
  epoch, current: owns = () => true }) {
  let fd, reason = 'screen-refused';
  function predicate(ok, code) {
    if (!ok) {
      reason = code;
      check(false);
    }
  }
  try {
    const page = original.page, framebuffer = display.framebuffer;
    const expectedUrl = epoch ? epoch.url : 'http://homeassistant:8123' + binding.dashboard_path;
    predicate(!!backing, 'screen-backing');
    predicate(typeof page?.evaluate === 'function' &&
      typeof page.url === 'function' && typeof binding.user_id === 'string',
    'identity-refused');
    async function owner() {
      reason = 'identity-refused';
      predicate(owns() === true && original.page === page && display.framebuffer === framebuffer &&
        page.url() === expectedUrl && await original.verify() === true, 'identity-refused');
      reason = 'dashboard-refused';
      predicate(owns() === true && (epoch ? dashboard.current(epoch) : dashboard.ready()) === true,
        'dashboard-refused');
      reason = 'screen-refused';
      predicate(display.loss() === false, 'screen-refused');
    }
    await owner();
    reason = 'screen-backing';
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(framebuffer, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const source = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(framebuffer, { bigint: true });
    predicate(source.isFile() && source.nlink === 1n &&
      source.uid === BigInt(process.getuid()) && sameBacking(source, backing) &&
      current.isFile() && current.nlink === 1n && sameBacking(source, current),
    'screen-backing');
    reason = 'dashboard-refused';
    const pageState = epoch ? await dashboard.read(epoch, 'snapshot1').then(state =>
      state.url === expectedUrl && state.user.id === binding.user_id) :
      await page.evaluate(({ expectedUrl: url, userId }) => {
      const root = document.querySelector('home-assistant');
      const hass = root?.hass, connection = hass?.connection, socket = connection?.socket;
      if (window.location.href !== url || window.innerWidth !== 1280 ||
          window.innerHeight !== 800 || document.visibilityState !== 'visible')
        return 'identity-refused';
      if (hass?.connected !== true || connection?.connected !== true ||
          socket?.readyState !== 1 || socket.url !== 'ws://homeassistant:8123/api/websocket' ||
          typeof hass.callWS !== 'function' || hass.user?.id !== userId ||
          hass.user.is_admin !== false || hass.user.is_owner !== false)
        return 'dashboard-refused';
      return true;
    }, { expectedUrl, userId: binding.user_id });
    predicate(pageState === true, pageState === 'identity-refused' ?
      'identity-refused' : 'dashboard-refused');
    await owner();
    reason = 'screen-backing';
    const after = fs.fstatSync(fd, { bigint: true });
    const path = fs.lstatSync(framebuffer, { bigint: true });
    predicate(after.isFile() && after.nlink === 1n && sameBacking(after, backing) &&
      path.isFile() && path.nlink === 1n && sameBacking(after, path),
    'screen-backing');
    return true;
  } catch {
    try { onFailure?.(reason); } catch { /* Reporting cannot affect refusal. */ }
    throw Error('product screen rejected');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { checkProductScreen, checkProductContinuity };
