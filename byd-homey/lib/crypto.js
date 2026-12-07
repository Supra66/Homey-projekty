'use strict';

/*
 * Hashing, signing and AES helpers for the BYD cloud API.
 * Same algorithms as pyBYD (_crypto/hashing.py, aes.py) and ioBroker.byd.
 */

const crypto = require('crypto');

/** MD5 of a UTF-8 string as uppercase hex. */
function md5Hex(value) {
  return crypto.createHash('md5').update(String(value), 'utf8').digest('hex').toUpperCase();
}

/** AES key used for the login request/response. */
function pwdLoginKey(password) {
  return md5Hex(md5Hex(password));
}

/** SHA1 with alternating-case hex and zero filtering (BYD request signature). */
function sha1Mixed(value) {
  const digest = crypto.createHash('sha1').update(String(value), 'utf8').digest();
  const mixed = Array.from(digest)
    .map((byte, i) => {
      const hex = byte.toString(16).padStart(2, '0');
      return i % 2 === 0 ? hex.toUpperCase() : hex.toLowerCase();
    })
    .join('');
  let out = '';
  for (let i = 0; i < mixed.length; i += 1) {
    if (mixed[i] === '0' && i % 2 === 0) continue;
    out += mixed[i];
  }
  return out;
}

/** "k1=v1&k2=v2...&password=<key>" with keys sorted. */
function buildSignString(fields, password) {
  const joined = Object.keys(fields)
    .sort()
    .map((key) => `${key}=${String(fields[key])}`)
    .join('&');
  return `${joined}&password=${password}`;
}

/** MD5 of the compact JSON payload with the four 8-char chunks reordered. */
function computeCheckcode(payload) {
  const md5 = crypto.createHash('md5').update(JSON.stringify(payload), 'utf8').digest('hex');
  return `${md5.slice(24, 32)}${md5.slice(8, 16)}${md5.slice(16, 24)}${md5.slice(0, 8)}`;
}

function aesEncryptHex(plaintext, keyHex) {
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(keyHex, 'hex'), Buffer.alloc(16, 0));
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('hex').toUpperCase();
}

function aesDecryptUtf8(cipherHex, keyHex) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', Buffer.from(keyHex, 'hex'), Buffer.alloc(16, 0));
  return Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]).toString('utf8');
}

function randomHex16() {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

module.exports = {
  md5Hex,
  pwdLoginKey,
  sha1Mixed,
  buildSignString,
  computeCheckcode,
  aesEncryptHex,
  aesDecryptUtf8,
  randomHex16,
};
