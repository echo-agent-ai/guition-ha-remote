'use strict';

const fs = require('node:fs');
const path = require('node:path');

const productFile = '/data/guition-panel-binding.json';
const fields = ['panel_id', 'login', 'user_id', 'dashboard_path'];

function validateProductBinding(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== fields.length ||
      !fields.every(key => Object.hasOwn(value, key)) ||
      typeof value.panel_id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(value.panel_id) ||
      typeof value.login !== 'string' || value.login.length === 0 ||
      !value.login.isWellFormed() || value.login !== value.login.trim() ||
      Buffer.byteLength(value.login) > 128 ||
      /[\u0000-\u001f\u007f]/u.test(value.login) ||
      typeof value.user_id !== 'string' || !/^[0-9a-f]{32}$/.test(value.user_id) ||
      value.panel_id === value.user_id ||
      typeof value.dashboard_path !== 'string' ||
      !/^\/(?!\/)[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(value.dashboard_path))
    throw Error('product binding rejected');
  return Object.freeze({ ...value });
}

function readProductBinding(file = productFile) {
  let fd;
  try {
    const uid = BigInt(process.getuid());
    const directory = fs.lstatSync(path.dirname(file), { bigint: true });
    const before = fs.lstatSync(file, { bigint: true });
    if (!directory.isDirectory() || directory.uid !== uid ||
        (directory.mode & 0o022n) !== 0n ||
        !before.isFile() || before.uid !== uid || before.nlink !== 1n ||
        (before.mode & 0o7777n) !== 0o400n || before.size < 1n || before.size > 4096n)
      throw Error();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.ctimeNs !== before.ctimeNs || opened.mtimeNs !== before.mtimeNs ||
        opened.size !== before.size || opened.mode !== before.mode) throw Error();
    const bytes = Buffer.alloc(Number(before.size));
    if (fs.readSync(fd, bytes) !== bytes.length || fs.readSync(fd, Buffer.alloc(1)) !== 0)
      throw Error();
    const after = fs.lstatSync(file, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino ||
        after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
        after.size !== before.size || after.mode !== before.mode) throw Error();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let count = 0;
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) if (token[1]) count++;
    const value = JSON.parse(text);
    if (count !== fields.length) throw Error();
    return validateProductBinding(value);
  } catch {
    throw Error('product binding rejected');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { readProductBinding, validateProductBinding };
