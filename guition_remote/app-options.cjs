'use strict';

const fs = require('node:fs');
const { isIPv4 } = require('node:net');
const { validateProductBinding, readProductBinding } = require('./product-binding.cjs');

const file = '/data/guition-panel-binding.json';

function privateIPv4(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Match the firmware's DNS labels verbatim. Numeric hosts must be RFC 1918.
function validRemoteHost(value) {
  if (typeof value !== 'string' || value.length > 253) return false;
  if (/^[0-9.]+$/.test(value)) return privateIPv4(value);
  return value.split('.').every(label =>
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

function parseAppOptions(text) {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 8192) throw Error();
    const options = JSON.parse(text);
    if (!options || Object.getPrototypeOf(options) !== Object.prototype ||
        !Object.hasOwn(options, 'setup') || typeof options.setup !== 'boolean') throw Error();

    // The options are flat scalars. Reject duplicate keys, including escaped
    // spellings, before allowing a last-wins value to select setup mode.
    let count = 0;
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) if (token[1]) count++;
    if (count !== Object.keys(options).length) throw Error();
    const { setup, browser_origin: browserOrigin, remote_host: remoteHost, ...identity } = options;
    if (!Object.hasOwn(options, 'remote_host') || !validRemoteHost(remoteHost)) throw Error();
    const binding = validateProductBinding(identity);
    if (/[/\\]/.test(binding.login)) throw Error();
    if (setup || Object.hasOwn(options, 'browser_origin')) {
      if (typeof browserOrigin !== 'string') throw Error();
      const url = new URL(browserOrigin);
      if (!['https:', 'http:'].includes(url.protocol) || url.origin !== browserOrigin ||
          url.hostname.includes('*') || url.port === '0') throw Error();
    }
    return Object.freeze(setup ? { binding, setup: Object.freeze({ browserOrigin }) } :
      { binding, remoteHost });
  } catch {
    throw Error('app options rejected');
  }
}

function provisionAppBinding(text) {
  const { binding, setup } = parseAppOptions(text);
  function readBinding() {
    const current = readProductBinding();
    if (Object.keys(binding).some(key => binding[key] !== current[key]))
      throw Error('app binding rejected');
    return current;
  }

  try {
    const directory = fs.lstatSync('/data');
    if (!directory.isDirectory() || directory.uid !== process.getuid() ||
        (directory.mode & 0o022) !== 0) throw Error();
    if (setup && !fs.lstatSync(file, { throwIfNoEntry: false })) {
      // Never truncate, repair or remove an existing entry, even on a race.
      const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
      const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o400);
      try {
        fs.writeFileSync(fd, JSON.stringify(binding));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    readBinding();
    // Presence of setup (even undefined) selects the launcher's setup branch.
    return Object.freeze(setup ? { readBinding, setup } : { readBinding });
  } catch {
    throw Error('app binding rejected');
  }
}

module.exports = Object.freeze({ parseAppOptions, provisionAppBinding, privateIPv4, validRemoteHost });
