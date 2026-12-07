'use strict';

/*
 * Minimal client for the (unofficial) BYD overseas cloud API used by the
 * official BYD smartphone app.
 *
 * Protocol knowledge comes from pyBYD (https://github.com/jkaberg/pyBYD, MIT)
 * and ioBroker.byd (https://github.com/TA2k/ioBroker.byd, MIT).
 *
 * Every request is: JSON "outer" payload (signed, with AES-encrypted "inner"
 * payload in encryData) -> Bangcle white-box envelope -> POST {"request": ...}.
 * Responses come back as {"response": <Bangcle envelope>} and contain an
 * AES-encrypted respondData.
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const bangcle = require('./bangcle');
const {
  md5Hex, pwdLoginKey, sha1Mixed, buildSignString, computeCheckcode, aesEncryptHex, aesDecryptUtf8, randomHex16,
} = require('./crypto');

const USER_AGENT = 'okhttp/4.12.0';
const APP_VERSION = '3.5.1';
const APP_INNER_VERSION = '351';
const APP_NAME = 'HomeyBYD+1.0.0';
const TBOX_VERSION = '3';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30 * 1000;

const SESSION_EXPIRED_CODES = new Set(['1002', '1005', '1010']);

// userType handling for shared cars (pyBYD _api/_common.py).
const USER_TYPE_GUEST = '1';
const GUEST_NOT_DECLARED_CODE = '1001';
const NOT_A_GUEST_CODE = '8003';
// "Vehicle authorization modified": seen on GPS for a shared car (2026-11-18),
// also what a guest gets when it sends userType to smartCharge (pyBYD).
const AUTH_MODIFIED_CODE = '8002';
const AUTH_RECOVERY_INTERVAL_MS = 6 * 60 * 60 * 1000;

const ERROR_MESSAGES = {
  1001: 'Not supported for this vehicle',
  1008: 'BYD server busy, try again later',
  1009: 'BYD remote control service error',
  8002: 'Vehicle authorization changed or not granted to this account (check the sharing in the BYD app)',
  5005: 'Wrong control PIN (must match the PIN set in the BYD app)',
  5006: 'Control PIN locked for today (too many wrong attempts)',
  5011: 'No control PIN set in the BYD app (BYD app > Settings > Security)',
  6002: 'Vehicle not reachable (weak signal or deep sleep)',
  6024: 'Another command is still running, try again in a moment',
};

class BydApiError extends Error {

  constructor(message, { code = null, endpoint = null } = {}) {
    super(message);
    this.name = 'BydApiError';
    this.code = code === null || code === undefined ? null : String(code);
    this.endpoint = endpoint;
  }

  get isAuthError() {
    return this.endpoint === '/app/account/login';
  }

}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Trigger and result endpoints share one key (getGpsInfo + getGpsInfoResult). */
function userTypeKey(vin, endpoint) {
  return `${vin}|${String(endpoint).replace(/(Result|Request)$/, '')}`;
}

function errorFor(endpoint, code, message) {
  const known = ERROR_MESSAGES[String(code)];
  const text = known || `BYD API error ${code}${message ? `: ${message}` : ''}`;
  return new BydApiError(text, { code, endpoint });
}

class BydClient {

  /**
   * @param {object} opts
   * @param {string} opts.username BYD account e-mail / phone
   * @param {string} opts.password BYD account password
   * @param {string} opts.countryCode e.g. "CZ"
   * @param {string} opts.language e.g. "en"
   * @param {string} opts.baseUrl regional API server
   * @param {object} opts.device fingerprint from deviceProfile.generateDeviceProfile()
   * @param {string} [opts.timeZone] IANA time zone
   * @param {function} [opts.log] debug logger
   */
  constructor(opts) {
    this.username = opts.username;
    this.password = opts.password;
    this.countryCode = opts.countryCode;
    this.language = opts.language || 'en';
    this.baseUrl = opts.baseUrl;
    this.device = opts.device;
    this.timeZone = opts.timeZone || 'Europe/Amsterdam';
    this.log = opts.log || (() => {});

    this.session = null;
    this.sessionCreatedAt = 0;
    this.cookies = new Map();
    this.verifiedPins = new Map(); // vin -> md5 of verified PIN
    // Cars shared with this account ("Family and friends") must send userType=1
    // on requests that reach the car (BYD cloud change of 2026-11-12, see pyBYD #81).
    this.guestVins = new Map(); // vin -> boolean, survives re-logins
    this.userTypeSettled = new Set(); // "vin|endpoint" refused both ways
    this.noUserTypeEndpoints = new Set(); // "vin|endpoint" a guest must send WITHOUT userType
    this._authRecoveryAt = new Map(); // "vin|endpoint" -> last 8002 recovery attempt
    this._chain = Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  /** Run fn exclusively: BYD rejects overlapping requests on one account. */
  _exclusive(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  _cookieHeader() {
    return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  _storeCookies(setCookie) {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const raw of list) {
      const pair = String(raw).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }

  _httpPost(endpoint, bodyText) {
    const url = new URL(endpoint, this.baseUrl);
    const headers = {
      'accept-encoding': 'identity',
      'content-type': 'application/json; charset=UTF-8',
      'user-agent': USER_AGENT,
      'content-length': Buffer.byteLength(bodyText),
    };
    const cookie = this._cookieHeader();
    if (cookie) headers.cookie = cookie;

    // Plain http is only used by the offline test server.
    const transport = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const req = transport.request(url, { method: 'POST', headers, timeout: HTTP_TIMEOUT_MS }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          this._storeCookies(res.headers['set-cookie']);
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            reject(new BydApiError(`HTTP ${res.statusCode} from BYD server`, { endpoint }));
            return;
          }
          resolve(text);
        });
      });
      req.on('timeout', () => req.destroy(new Error('BYD server did not answer in time')));
      req.on('error', (err) => reject(new BydApiError(`Network error: ${err.message}`, { endpoint })));
      req.end(bodyText);
    });
  }

  /** POST an outer payload through the Bangcle envelope, return decoded outer response. */
  async _postSecure(endpoint, outer) {
    const body = JSON.stringify({ request: bangcle.encodeEnvelope(JSON.stringify(outer)) });
    const text = await this._httpPost(endpoint, body);
    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new BydApiError('Invalid response from BYD server', { endpoint });
    }
    if (!json || typeof json.response !== 'string' || !json.response.trim()) {
      throw new BydApiError('Empty response from BYD server', { endpoint });
    }
    let decoded = bangcle.decodeEnvelope(json.response).toString('utf8').trim();
    if (decoded.startsWith('F{') || decoded.startsWith('F[')) decoded = decoded.slice(1);
    try {
      return JSON.parse(decoded);
    } catch (err) {
      throw new BydApiError('Could not decode BYD response', { endpoint });
    }
  }

  _commonOuter() {
    const d = this.device;
    return {
      ostype: d.ostype, imei: d.imei, mac: d.mac, model: d.model, sdk: d.sdk, mod: d.mod,
    };
  }

  _innerBase(vin, requestSerial) {
    const inner = {
      deviceType: this.device.deviceType,
      imeiMD5: this.device.imeiMd5,
      networkType: this.device.networkType,
      random: randomHex16(),
      timeStamp: String(Date.now()),
      version: APP_INNER_VERSION,
    };
    if (vin) inner.vin = String(vin);
    if (requestSerial) inner.requestSerial = String(requestSerial);
    return inner;
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  async login() {
    const endpoint = '/app/account/login';
    const reqTimestamp = String(Date.now());
    const d = this.device;
    const inner = {
      agreeStatus: '0',
      agreementType: '[1,2]',
      appInnerVersion: APP_INNER_VERSION,
      appVersion: APP_VERSION,
      deviceName: `${d.mobileBrand}${d.mobileModel}`,
      deviceType: d.deviceType,
      imeiMD5: d.imeiMd5,
      isAuto: '1',
      mobileBrand: d.mobileBrand,
      mobileModel: d.mobileModel,
      networkType: d.networkType,
      osType: d.osType,
      osVersion: d.osVersion,
      random: randomHex16(),
      softType: '0',
      timeStamp: reqTimestamp,
      timeZone: this.timeZone,
    };
    const loginKey = pwdLoginKey(this.password);
    const signFields = {
      ...inner,
      appName: APP_NAME,
      countryCode: this.countryCode,
      functionType: 'pwdLogin',
      identifier: this.username,
      identifierType: '0',
      language: this.language,
      reqTimestamp,
    };
    const outer = {
      appName: APP_NAME,
      countryCode: this.countryCode,
      encryData: aesEncryptHex(JSON.stringify(inner), loginKey),
      functionType: 'pwdLogin',
      identifier: this.username,
      identifierType: '0',
      imeiMD5: d.imeiMd5,
      isAuto: '1',
      language: this.language,
      reqTimestamp,
      sign: sha1Mixed(buildSignString(signFields, md5Hex(this.password))),
      signKey: this.password,
      ...this._commonOuter(),
      serviceTime: String(Date.now()),
    };
    outer.checkcode = computeCheckcode(outer);

    const res = await this._postSecure(endpoint, outer);
    if (String(res.code) !== '0') {
      const msg = res.message ? `Login failed: ${res.message}` : `Login failed (code ${res.code})`;
      throw new BydApiError(msg, { code: res.code, endpoint });
    }
    if (!res.respondData) throw new BydApiError('Login response without data', { endpoint });
    const data = JSON.parse(aesDecryptUtf8(res.respondData, loginKey));
    const token = (data && data.token) || {};
    if (!token.userId || !token.signToken || !token.encryToken) {
      throw new BydApiError('Login response without token', { endpoint });
    }
    this.session = {
      userId: String(token.userId),
      signToken: String(token.signToken),
      encryToken: String(token.encryToken),
      contentKey: md5Hex(token.encryToken),
      signKey: md5Hex(token.signToken),
    };
    this.sessionCreatedAt = Date.now();
    this.verifiedPins.clear();
    this.log('BYD login successful');
    return data;
  }

  async _ensureSession() {
    if (!this.session || Date.now() - this.sessionCreatedAt > SESSION_TTL_MS) {
      await this.login();
    }
  }

  /**
   * Signed + encrypted request with an authenticated session.
   * @param {string} endpoint
   * @param {function(): object} innerFactory builds a fresh inner payload (new timestamp/random)
   * @returns {Promise<{code: string, message: string, data: any}>}
   */
  async _tokenRequest(endpoint, innerFactory, { reloginOnExpiry = true, userType = null } = {}) {
    await this._ensureSession();
    const s = this.session;
    const inner = innerFactory();
    const reqTimestamp = String(Date.now());
    const signFields = {
      ...inner,
      countryCode: this.countryCode,
      identifier: s.userId,
      imeiMD5: this.device.imeiMd5,
      language: this.language,
      reqTimestamp,
    };
    // userType must be signed when it is sent (unsigned -> code 1007).
    if (userType !== null) signFields.userType = userType;
    const outer = {
      countryCode: this.countryCode,
      encryData: aesEncryptHex(JSON.stringify(inner), s.contentKey),
      identifier: s.userId,
      imeiMD5: this.device.imeiMd5,
      language: this.language,
      reqTimestamp,
      sign: sha1Mixed(buildSignString(signFields, s.signKey)),
      ...this._commonOuter(),
      serviceTime: String(Date.now()),
    };
    if (userType !== null) outer.userType = userType;
    outer.checkcode = computeCheckcode(outer);

    const res = await this._postSecure(endpoint, outer);
    const code = String(res.code);
    if (SESSION_EXPIRED_CODES.has(code)) {
      this.log(`Session expired (code ${code}) on ${endpoint}`);
      this.session = null;
      if (reloginOnExpiry) return this._tokenRequest(endpoint, innerFactory, { reloginOnExpiry: false, userType });
      throw new BydApiError('BYD session expired', { code, endpoint });
    }
    let data = null;
    if (code === '0' && typeof res.respondData === 'string' && res.respondData) {
      const plain = aesDecryptUtf8(res.respondData, s.contentKey);
      data = plain && plain.trim() ? JSON.parse(plain) : null;
    }
    return { code, message: res.message || '', data };
  }

  /**
   * Request that reaches the car, sent with this account's userType.
   * Guests (shared cars) must send userType "1": without it the cloud answers
   * 1001; an owner that sends it gets 8003. The first guess comes from the
   * vehicle list, the cloud's answer corrects it once and it is remembered.
   */
  async _vehicleRequest(endpoint, vin, innerFactory) {
    const key = `${vin}|${endpoint}`;
    const guest = this.guestVins.get(vin) === true;
    const sendAsGuest = guest && !this.noUserTypeEndpoints.has(userTypeKey(vin, endpoint));
    const first = await this._tokenRequest(endpoint, innerFactory, { userType: sendAsGuest ? USER_TYPE_GUEST : null });
    if (first.code === AUTH_MODIFIED_CODE) return this._recoverAuthModified(endpoint, vin, innerFactory, first, sendAsGuest);
    const wrongCode = guest ? NOT_A_GUEST_CODE : GUEST_NOT_DECLARED_CODE;
    if (first.code !== wrongCode || this.userTypeSettled.has(key)) return first;

    const second = await this._tokenRequest(endpoint, innerFactory, { userType: guest ? null : USER_TYPE_GUEST });
    const refusedBothWays = guest ? GUEST_NOT_DECLARED_CODE : NOT_A_GUEST_CODE;
    if (second.code === refusedBothWays) {
      this.userTypeSettled.add(key);
      return first; // not a userType problem after all
    }
    if (second.code === AUTH_MODIFIED_CODE) {
      this.guestVins.set(vin, !guest);
      return this._recoverAuthModified(endpoint, vin, innerFactory, second, !guest);
    }
    this.guestVins.set(vin, !guest);
    this.log(`userType corrected on ${endpoint}: ${!guest ? 'shared (guest) car' : 'owner'}`);
    return second;
  }

  /**
   * 8002 "Vehicle authorization modified". Two things can help:
   * a fresh login + vehicle list (the share was changed by the owner), and,
   * for a guest, sending the request without userType (like smartCharge).
   * If neither works the share most likely does not grant this function.
   */
  async _recoverAuthModified(endpoint, vin, innerFactory, failed, sentAsGuest) {
    const key = userTypeKey(vin, endpoint);
    // At most one recovery every few hours, so a share without this function
    // does not cause a login on every poll.
    if (Date.now() - (this._authRecoveryAt.get(key) || 0) < AUTH_RECOVERY_INTERVAL_MS) return failed;
    this._authRecoveryAt.set(key, Date.now());
    this.log(`Code 8002 on ${endpoint}: logging in again and reloading the vehicle list`);
    try {
      this.session = null;
      await this.login();
      await this._loadVehicles(); // also logs what the share grants
    } catch (err) {
      this.log(`Re-login after 8002 failed: ${err.message}`);
      return failed;
    }
    const guestNow = this.guestVins.get(vin) === true && !this.noUserTypeEndpoints.has(key);
    const last = await this._tokenRequest(endpoint, innerFactory, { userType: guestNow ? USER_TYPE_GUEST : null });
    if (last.code === '0') {
      this.log(`${endpoint} works again after the re-login`);
      return last;
    }
    if ((guestNow || sentAsGuest) && last.code === AUTH_MODIFIED_CODE) {
      const plain = await this._tokenRequest(endpoint, innerFactory, { userType: null });
      if (plain.code === '0') {
        this.noUserTypeEndpoints.add(key);
        this.log(`${endpoint} works for this shared car without userType`);
        return plain;
      }
      this.log(`${endpoint} without userType: code ${plain.code}`);
    }
    return last;
  }

  async _vehicleJson(endpoint, vin, innerFactory) {
    const res = await this._vehicleRequest(endpoint, vin, innerFactory);
    if (res.code !== '0') throw errorFor(endpoint, res.code, res.message);
    return res.data;
  }

  /** Like _tokenRequest but throws on a non-zero code. */
  async _tokenJson(endpoint, innerFactory) {
    const res = await this._tokenRequest(endpoint, innerFactory);
    if (res.code !== '0') throw errorFor(endpoint, res.code, res.message);
    return res.data;
  }

  // -------------------------------------------------------------------------
  // Data endpoints
  // -------------------------------------------------------------------------

  /** List of vehicles on the account. */
  getVehicles() {
    return this._exclusive(() => this._loadVehicles());
  }

  async _loadVehicles({ force = false } = {}) {
    const data = await this._tokenJson('/app/account/getAllListByUserId', () => this._innerBase());
    let list = null;
    if (Array.isArray(data)) list = data;
    else if (data && typeof data === 'object') {
      // Be tolerant if the list ever comes wrapped in an object.
      list = Object.values(data).find((v) => Array.isArray(v) && v.some((x) => x && x.vin)) || (data.vin ? [data] : null);
    }
    if (!list) {
      this.log(`Unexpected vehicle list format: ${JSON.stringify(data).slice(0, 300)}`);
      return [];
    }
    for (const v of list) {
      if (!v || !v.vin) continue;
      const shared = BydClient.isSharedVehicle(v);
      if (force || !this.guestVins.has(v.vin)) this.guestVins.set(v.vin, shared);
      if (shared) this.log(`Shared car …${String(v.vin).slice(-6)}: ${BydClient.describeShare(v)}`);
    }
    return list;
  }

  /** Short text with what the owner granted to this shared account (no personal data). */
  static describeShare(v) {
    const names = [];
    const walk = (items) => {
      if (!Array.isArray(items)) return;
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const label = it.name || it.code;
        if (label) names.push(it.code && it.name ? `${it.name} (${it.code})` : String(label));
        walk(it.children || it.childList);
      }
    };
    walk(v.rangeDetailList);
    const head = `empowerType=${v.empowerType}, permissionStatus=${v.permissionStatus}`;
    return names.length ? `${head}, granted: ${names.join(', ')}` : `${head}, no permission list`;
  }

  /**
   * Trigger + poll pattern used by realtime/GPS: the first call asks the cloud
   * to fetch fresh data from the car, the result endpoint is polled until the
   * data is there.
   */
  async _triggerAndPoll({
    vin, triggerEndpoint, pollEndpoint, innerFactory, isReady, isFinal = () => false, attempts = 10, intervalMs = 1500,
  }) {
    const first = await this._vehicleJson(triggerEndpoint, vin, () => innerFactory(null));
    const firstData = first && typeof first === 'object' ? first : {};
    if (isReady(firstData) || isFinal(firstData)) return firstData;
    const serial = firstData.requestSerial;
    if (!serial) return firstData;

    let latest = firstData;
    for (let i = 0; i < attempts; i += 1) {
      await sleep(intervalMs);
      try {
        const data = await this._vehicleJson(pollEndpoint, vin, () => innerFactory(serial));
        if (data && typeof data === 'object') {
          latest = data;
          if (isReady(data)) return data;
        }
      } catch (err) {
        if (err.code && SESSION_EXPIRED_CODES.has(err.code)) throw err;
        this.log(`Poll ${pollEndpoint} attempt ${i + 1} failed: ${err.message}`);
      }
    }
    latest.__notReady = true;
    return latest;
  }

  /** Realtime vehicle status (SoC, range, doors, locks, charging, ...). */
  getRealtime(vin, energyType = '0') {
    return this._exclusive(() => this._triggerAndPoll({
      vin,
      triggerEndpoint: '/vehicleInfo/vehicle/vehicleRealTimeRequest',
      pollEndpoint: '/vehicleInfo/vehicle/vehicleRealTimeResult',
      innerFactory: (serial) => ({
        ...this._innerBase(vin, serial),
        energyType: String(energyType || '0'),
        tboxVersion: TBOX_VERSION,
      }),
      isReady: BydClient.isRealtimeReady,
      // Sleeping car: the cloud answers immediately with cached data.
      isFinal: (d) => Number(d.onlineState) === 2,
    }));
  }

  /** GPS position. Returns the flattened GPS object. */
  getGps(vin) {
    return this._exclusive(async () => {
      const data = await this._triggerAndPoll({
        vin,
        triggerEndpoint: '/control/getGpsInfo',
        pollEndpoint: '/control/getGpsInfoResult',
        innerFactory: (serial) => this._innerBase(vin, serial),
        isReady: BydClient.isGpsReady,
      });
      const nested = data && typeof data.data === 'object' && data.data ? data.data : {};
      return { ...data, ...nested };
    });
  }

  /**
   * Smart-charging home page: live charging state incl. a reliable connectState
   * (cable plugged in) on cars like the Sealion 7 whose realtime data report -1.
   */
  getChargingStatus(vin) {
    return this._exclusive(async () => {
      const data = await this._tokenJson('/control/smartCharge/homePage', () => this._innerBase(vin));
      return data && typeof data === 'object' ? data : {};
    });
  }

  /** Current HVAC status (only meaningful while the car is awake). */
  getHvacStatus(vin) {
    return this._exclusive(async () => {
      const data = await this._vehicleJson('/control/getStatusNow', vin, () => this._innerBase(vin));
      return (data && data.statusNow) || data || {};
    });
  }

  // -------------------------------------------------------------------------
  // Remote control
  // -------------------------------------------------------------------------

  async _verifyPin(vin, pinMd5) {
    if (this.verifiedPins.get(vin) === pinMd5) return;
    await this._tokenJson('/vehicle/vehicleswitch/verifyControlPassword', () => ({
      ...this._innerBase(vin),
      commandPwd: pinMd5,
      functionType: 'remoteControl',
    }));
    this.verifiedPins.set(vin, pinMd5);
  }

  /** Check the control PIN against the BYD cloud (throws on a wrong PIN). */
  verifyPin(vin, pin) {
    return this._exclusive(async () => {
      this.verifiedPins.delete(vin);
      await this._verifyPin(vin, md5Hex(String(pin).trim()));
    });
  }

  /** Car shared with this account through "Family and friends". */
  static isSharedVehicle(v) {
    const empowerId = v && v.empowerId;
    const empowerType = v && v.empowerType !== undefined && v.empowerType !== null ? Number(v.empowerType) : null;
    return Boolean(empowerId) || (empowerType !== null && empowerType < 0);
  }

  static isRemoteControlDone(data) {
    if (!data || typeof data !== 'object') return false;
    if (data.controlState !== undefined && data.controlState !== null && Number(data.controlState) !== 0) return true;
    if (data.res !== undefined && data.res !== null) return Number(data.res) >= 2;
    return data.result !== undefined;
  }

  /**
   * Send a remote command and wait for the car to confirm it.
   * @param {string} vin
   * @param {string} commandType LOCKDOOR, OPENDOOR, OPENAIR, CLOSEAIR, FLASHLIGHTNOWHISTLE, FINDCAR, CLOSEWINDOW, ...
   * @param {object|null} params controlParamsMap
   * @param {string} pin control PIN as set in the BYD app
   */
  remoteControl(vin, commandType, params, pin) {
    if (!pin) return Promise.reject(new BydApiError('No control PIN set in the device settings'));
    const pinMd5 = md5Hex(String(pin).trim());
    const controlParamsMap = params ? JSON.stringify(sortKeys(params)) : null;

    return this._exclusive(async () => {
      await this._verifyPin(vin, pinMd5);

      const commandInner = (serial, withPin) => {
        const inner = this._innerBase(vin, serial);
        inner.commandPwd = withPin ? pinMd5 : '';
        inner.commandType = commandType;
        if (controlParamsMap && withPin) inner.controlParamsMap = controlParamsMap;
        return inner;
      };

      // Trigger, retrying while a previous command is still running (6024).
      let trigger = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const res = await this._vehicleRequest('/control/remoteControl', vin, () => commandInner(null, true));
        if (res.code === '6024' && attempt < 3) {
          await sleep(5000);
          continue;
        }
        if (res.code !== '0') throw errorFor('/control/remoteControl', res.code, res.message);
        trigger = res.data || {};
        break;
      }

      let latest = trigger;
      if (!BydClient.isRemoteControlDone(latest)) {
        const serial = trigger.requestSerial;
        if (!serial) throw new BydApiError('Command could not be confirmed (no request serial)');
        let done = false;
        for (let i = 0; i < 10 && !done; i += 1) {
          await sleep(1500);
          try {
            const data = await this._vehicleJson('/control/remoteControlResult', vin, () => commandInner(serial, false));
            if (data && typeof data === 'object') {
              latest = data;
              done = BydClient.isRemoteControlDone(data);
            }
          } catch (err) {
            if (err.code && SESSION_EXPIRED_CODES.has(err.code)) throw err;
            this.log(`remoteControlResult attempt ${i + 1} failed: ${err.message}`);
          }
        }
        if (!done) throw new BydApiError('Command not confirmed in time (car asleep or offline?)', { code: 'timeout' });
      }

      if (Number(latest.controlState) === 2 || (latest.res !== undefined && Number(latest.res) > 2)) {
        const msg = latest.message || latest.msg;
        throw new BydApiError(`Car rejected the command${msg ? `: ${msg}` : ''}`, { code: 'rejected' });
      }
      return latest;
    });
  }

  /**
   * Start or stop charging (smart charging toggle). Experimental: only works
   * on vehicles/regions that support it, and only while plugged in.
   */
  changeCharging(vin, start) {
    return this._exclusive(async () => {
      const trigger = await this._tokenJson('/control/smartCharge/changeChargeStatue', () => ({
        ...this._innerBase(vin),
        timeZone: '',
        status: start ? '1' : '0',
      }));
      const serial = trigger && trigger.requestSerial;
      if (!serial) return trigger || {};
      for (let i = 0; i < 6; i += 1) {
        await sleep(2000);
        const data = await this._tokenJson('/control/smartCharge/changeResult', () => this._innerBase(vin, serial));
        const res = data && data.res !== undefined ? Number(data.res) : null;
        if (res === 2) return data;
        if (res !== null && res !== 1) {
          throw new BydApiError(`Charging change rejected${data.message ? `: ${data.message}` : ''}`, { code: 'rejected' });
        }
      }
      throw new BydApiError('Charging change not confirmed in time', { code: 'timeout' });
    });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  static isRealtimeReady(info) {
    if (!info || typeof info !== 'object') return false;
    if (Number(info.onlineState) === 2) return false;
    const tires = ['leftFrontTirepressure', 'rightFrontTirepressure', 'leftRearTirepressure', 'rightRearTirepressure'];
    if (tires.some((f) => Number(info[f]) > 0)) return true;
    if (Number(info.time) > 0) return true;
    return Number(info.enduranceMileage) > 0;
  }

  static isGpsReady(info) {
    if (!info || typeof info !== 'object') return false;
    const keys = Object.keys(info).filter((k) => k !== 'requestSerial');
    return keys.length > 0;
  }

}

function sortKeys(obj) {
  return Object.keys(obj).sort().reduce((acc, key) => {
    acc[key] = obj[key];
    return acc;
  }, {});
}

module.exports = { BydClient, BydApiError, SESSION_EXPIRED_CODES };
