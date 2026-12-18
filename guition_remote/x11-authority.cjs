'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');

function createXAuthority(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o777) !== 0o700) throw Error('x11 authority directory');
  const cookie = randomBytes(16);
  const number = Buffer.from('99', 'ascii');
  const record = Buffer.alloc(2 + 2 + 2 + number.length + 2 + name.length + 2 + cookie.length);
  let at = 0;
  const word = value => { record.writeUInt16BE(value, at); at += 2; };
  word(0xffff); // FamilyWild: the cookie, not a hostname, authenticates the local X client.
  word(0); // No address.
  word(number.length);
  number.copy(record, at); at += number.length;
  word(name.length);
  name.copy(record, at); at += name.length;
  word(cookie.length);
  cookie.copy(record, at);
  const filename = path.join(directory, 'xauth');
  let fd;
  try {
    fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, record);
    const identity = fs.fstatSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return Object.freeze({
      path: filename, cookie,
      close() {
        cookie.fill(0);
        const current = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (current && current.dev === identity.dev && current.ino === identity.ino)
          fs.unlinkSync(filename);
      }
    });
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    cookie.fill(0);
    throw error;
  } finally { record.fill(0); }
}

module.exports = Object.freeze({ createXAuthority });
