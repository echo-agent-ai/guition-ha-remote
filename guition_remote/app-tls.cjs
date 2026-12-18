'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash, createPrivateKey, X509Certificate } = require('node:crypto');

const directory = '/data/tls';
const inspect = name => fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });

function readPem(name) {
  const before = inspect(name);
  if (!before?.isFile() || before.uid !== BigInt(process.getuid()) || before.nlink !== 1n ||
      ![0o100400n, 0o100600n].includes(before.mode) || before.size < 1n || before.size > 16384n)
    throw Error();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const same = stat => stat?.dev === before.dev && stat.ino === before.ino &&
      stat.ctimeNs === before.ctimeNs && stat.size === before.size && stat.mode === before.mode;
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw Error();
    const bytes = fs.readFileSync(fd);
    if (!same(inspect(name)) || bytes.length !== Number(before.size)) throw Error();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function validatePair(dir) {
  const pem = readPem(dir + '/cert.pem');
  const secret = readPem(dir + '/key.pem');
  try {
    // The parsers accept trailing PEM objects. Require one leaf and one key.
    if (!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(pem) ||
        !/^-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----\r?\n?$/.test(secret))
      throw Error();
    const leaf = new X509Certificate(pem);
    const key = createPrivateKey(secret);
    const now = Date.now();
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048 ||
        !leaf.checkPrivateKey(key) || leaf.issuer !== leaf.subject || !leaf.verify(leaf.publicKey) ||
        !(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo))) throw Error();
    return createHash('sha256').update(leaf.raw).digest('hex');
  } finally {
    secret.fill(0);
  }
}

function generatePair() {
  // OpenSSL never gets a final pathname. Publish only validated files with
  // exclusive links; a concurrent creator or interrupted pair is not repaired.
  const temp = fs.mkdtempSync(directory + '/.new-');
  const cert = temp + '/cert.pem', key = temp + '/key.pem';
  try {
    const fd = fs.openSync(cert, 'wx', 0o600);
    try {
      execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048',
        '-nodes', '-sha256', '-days', '3650', '-keyout', 'key.pem',
        '-subj', '/CN=crow-ws-server', '-addext', 'basicConstraints=critical,CA:FALSE'],
      { cwd: temp, env: {}, stdio: ['ignore', fd, 'ignore'], timeout: 10000 });
    } finally {
      fs.closeSync(fd);
    }
    validatePair(temp);
    fs.linkSync(key, directory + '/key.pem');
    fs.linkSync(cert, directory + '/cert.pem');
  } finally {
    if (inspect(key)) fs.unlinkSync(key);
    if (inspect(cert)) fs.unlinkSync(cert);
    fs.rmdirSync(temp);
  }
}

function provisionAppTls(setup) {
  try {
    const uid = BigInt(process.getuid());
    const data = inspect('/data');
    if (typeof setup !== 'boolean' || !data?.isDirectory() || data.uid !== uid ||
        (data.mode & 0o022n) !== 0n) throw Error();
    if (!inspect(directory)) {
      if (!setup) return null;
      fs.mkdirSync(directory, { mode: 0o700 });
    }
    const dir = inspect(directory);
    if (dir.mode !== 0o40700n || dir.uid !== uid) throw Error();
    if (!inspect(directory + '/cert.pem') && !inspect(directory + '/key.pem')) {
      if (!setup) return null;
      generatePair();
    }
    return validatePair(directory);
  } catch {
    throw Error('panel TLS rejected');
  }
}

module.exports = Object.freeze({ provisionAppTls });
