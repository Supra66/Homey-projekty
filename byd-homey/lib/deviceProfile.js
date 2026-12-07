'use strict';

/*
 * Generates a realistic, random Android device fingerprint that is sent with
 * every BYD API request. It is generated once per account at pairing time and
 * stored, so the BYD cloud always sees the same "phone".
 * Based on ioBroker.byd lib/devicegen.js (MIT).
 */

const crypto = require('crypto');
const DEVICE_POOL = require('./device_pool.json');

function randomInt(max) {
  return crypto.randomInt(0, max);
}

function luhnCheckDigit(partial) {
  let total = 0;
  partial.split('').map(Number).forEach((digit, i) => {
    let d = digit;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  });
  return String((10 - (total % 10)) % 10);
}

function generateImei(tacPrefix) {
  let serial = '';
  for (let i = 0; i < 6; i += 1) serial += String(randomInt(10));
  const partial = tacPrefix + serial;
  return partial + luhnCheckDigit(partial);
}

function generateMac() {
  const octets = [(randomInt(256) | 0x02) & 0xfe];
  for (let i = 0; i < 5; i += 1) octets.push(randomInt(256));
  return octets.map((b) => b.toString(16).padStart(2, '0')).join(':');
}

function generateDeviceProfile() {
  const device = DEVICE_POOL[randomInt(DEVICE_POOL.length)];
  const idx = randomInt(device.sdk_options.length);
  const sdk = device.sdk_options[idx];
  const imei = generateImei(device.tac_prefix);
  return {
    ostype: 'and',
    imei,
    mac: generateMac(),
    model: device.model,
    sdk,
    mod: device.mod,
    imeiMd5: crypto.createHash('md5').update(imei, 'utf8').digest('hex'),
    mobileBrand: device.mobile_brand,
    mobileModel: device.mobile_model,
    deviceType: '0',
    networkType: 'wifi',
    osType: device.os_options[idx],
    osVersion: sdk,
  };
}

function isValidProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return ['ostype', 'imei', 'mac', 'model', 'sdk', 'mod', 'imeiMd5', 'mobileBrand', 'mobileModel',
    'deviceType', 'networkType', 'osType', 'osVersion'].every((k) => typeof profile[k] === 'string' && profile[k]);
}

module.exports = { generateDeviceProfile, isValidProfile, luhnCheckDigit };
