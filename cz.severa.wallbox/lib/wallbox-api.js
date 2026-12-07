'use strict';

const https = require('https');
const zlib = require('zlib');

const AUTH_HOST = 'user-api.wall-box.com';
const API_HOST = 'api.wall-box.com';
const TOKEN_MARGIN_MS = 5 * 60 * 1000; // renew 5 min before expiry
const TIMEOUT_MS = 20000;

class WallboxError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.name = 'WallboxError';
    this.status = status;
    this.body = body;
  }
}

class AuthError extends WallboxError {
  constructor(message, status = 0, detail = '') {
    super(message, status);
    this.name = 'AuthError';
    this.detail = detail;
  }
}

class RateLimitError extends WallboxError {
  constructor(message) {
    super(message, 429);
    this.name = 'RateLimitError';
  }
}

/** Readable message from a Wallbox error response */
function errorDetail(res) {
  const j = res && res.json;
  let msg = '';
  if (j) {
    if (Array.isArray(j.errors) && j.errors[0]) msg = j.errors[0].detail || j.errors[0].title || j.errors[0].code || '';
    msg = msg || j.msg || j.message || j.error_description || (typeof j.error === 'string' ? j.error : '');
  }
  if (!msg && res && res.text) msg = res.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return String(msg).slice(0, 160);
}

/** ttl from the API is an epoch timestamp, normally in ms; accept seconds too */
function toMs(ttl) {
  const n = Number(ttl) || 0;
  return n > 0 && n < 1e12 ? n * 1000 : n;
}

function request({ host, path, method = 'GET', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = https.request({
      host,
      path,
      method,
      headers: {
        'Accept-Encoding': 'gzip, deflate',
        ...headers,
        ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: TIMEOUT_MS,
    }, (res) => {
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = [];
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', (err) => reject(new WallboxError(`Bad response: ${err.message}`)));
      stream.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new WallboxError('Timeout')));
    req.on('error', (err) => reject(err instanceof WallboxError ? err : new WallboxError(err.message)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

class WallboxApi {

  /**
   * @param {object} opts
   * @param {string} opts.user
   * @param {string} opts.pass
   * @param {string} [opts.userAgent]
   * @param {function} [opts.log]
   */
  constructor({ user, pass, userAgent = 'Homey-WallBox (cz.severa.wallbox)', log = () => {} }) {
    this._user = user || '';
    this._pass = pass || '';
    this._log = log;
    this._token = null;
    this._tokenExp = 0;
    this._refreshToken = null;
    this._refreshExp = 0;
    this._authPromise = null;
    this._baseHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8',
      Partner: 'wallbox',
      'User-Agent': userAgent,
    };
  }

  // ---------- authentication ----------

  _storeTokens(json) {
    const a = json && json.data && json.data.attributes;
    if (!a || !a.token) throw new WallboxError('Unexpected sign-in response');
    this._token = a.token;
    this._tokenExp = toMs(a.ttl) || (Date.now() + 15 * 60 * 1000);
    this._refreshToken = a.refresh_token || null;
    this._refreshExp = toMs(a.refresh_token_ttl);
  }

  /**
   * Basic-auth variants: UTF-8 first; if the e-mail/password contains accented
   * characters also Latin-1, which is how the original Wallbox app encodes them.
   */
  _basicVariants() {
    const creds = `${this._user}:${this._pass}`;
    const variants = [Buffer.from(creds, 'utf8').toString('base64')];
    // eslint-disable-next-line no-control-regex
    if (/[^\x00-\x7f]/.test(creds) && /^[\x00-\xff]*$/.test(creds)) {
      variants.push(Buffer.from(creds, 'latin1').toString('base64'));
    }
    return variants;
  }

  async _signIn() {
    if (!this._user || !this._pass) throw new AuthError('Missing e-mail or password', 0);
    let last = null;
    for (const basic of this._basicVariants()) {
      const res = await request({
        host: AUTH_HOST,
        path: '/users/signin',
        headers: { ...this._baseHeaders, Authorization: `Basic ${basic}` },
      });
      this._log(`Sign-in response: HTTP ${res.status}`);
      if (res.status === 429) throw new RateLimitError('Too many requests (sign-in)');
      if (res.status >= 200 && res.status < 300) {
        this._storeTokens(res.json);
        this._log('Signed in to Wallbox');
        return;
      }
      last = res;
      if (res.status !== 401 && res.status !== 403) break;
    }
    const detail = errorDetail(last);
    if (last.status === 401 || last.status === 403) {
      throw new AuthError(`Wallbox login rejected (HTTP ${last.status})${detail ? `: ${detail}` : ''}`, last.status, detail);
    }
    throw new WallboxError(`Wallbox sign-in failed (HTTP ${last.status})${detail ? `: ${detail}` : ''}`, last.status, last.text);
  }

  async _refresh() {
    const res = await request({
      host: AUTH_HOST,
      path: '/users/refresh-token',
      headers: { ...this._baseHeaders, Authorization: `Bearer ${this._refreshToken}` },
    });
    if (res.status < 200 || res.status >= 300) return false;
    try {
      this._storeTokens(res.json);
    } catch (e) {
      return false;
    }
    this._log('Wallbox token refreshed');
    return true;
  }

  async _authenticate() {
    const now = Date.now();
    if (this._token && this._tokenExp - TOKEN_MARGIN_MS > now) return;
    if (this._refreshToken && this._refreshExp - TOKEN_MARGIN_MS > now) {
      if (await this._refresh()) return;
    }
    await this._signIn();
  }

  /** Single in-flight authentication even when several calls run at once */
  async authenticate(force = false) {
    if (force) {
      this._token = null;
      this._tokenExp = 0;
    }
    if (!this._authPromise) {
      this._authPromise = this._authenticate().finally(() => { this._authPromise = null; });
    }
    return this._authPromise;
  }

  /** Sign in with the credentials, used when pairing */
  async login() {
    await this.authenticate(true);
  }

  // ---------- generic call ----------

  async _call(method, path, body = null, retried = false) {
    await this.authenticate();
    const res = await request({
      host: API_HOST,
      path,
      method,
      body,
      headers: { ...this._baseHeaders, Authorization: `Bearer ${this._token}` },
    });

    if (res.status === 401 && !retried) {
      // Token no longer accepted: sign in again and retry once
      this._token = null;
      this._refreshToken = null;
      return this._call(method, path, body, true);
    }
    if (res.status === 429) throw new RateLimitError('Too many requests');
    if (res.status < 200 || res.status >= 300) {
      throw new WallboxError(`Wallbox API ${method} ${path} failed (${res.status})`, res.status, res.text);
    }
    return res.json;
  }

  // ---------- endpoints ----------

  async getChargers() {
    const json = await this._call('GET', '/v3/chargers/groups');
    const groups = (json && json.result && json.result.groups) || [];
    const chargers = [];
    for (const group of groups) {
      for (const charger of group.chargers || []) {
        chargers.push({ id: charger.id, name: charger.name || `Wallbox ${charger.id}` });
      }
    }
    return chargers;
  }

  async getChargerStatus(chargerId) {
    return this._call('GET', `/chargers/status/${chargerId}`);
  }

  async setLocked(chargerId, locked) {
    return this._call('PUT', `/v2/charger/${chargerId}`, { locked: locked ? 1 : 0 });
  }

  async setMaxChargingCurrent(chargerId, amps) {
    return this._call('PUT', `/v2/charger/${chargerId}`, { maxChargingCurrent: amps });
  }

  async resumeCharging(chargerId) {
    return this._call('POST', `/v3/chargers/${chargerId}/remote-action`, { action: 1 });
  }

  async pauseCharging(chargerId) {
    return this._call('POST', `/v3/chargers/${chargerId}/remote-action`, { action: 2 });
  }

  /**
   * @param {'off'|'eco'|'full_solar'} mode
   */
  async setEcoSmart(chargerId, mode) {
    const enabled = mode === 'off' ? 0 : 1;
    const ecoMode = mode === 'full_solar' ? 1 : 0;
    return this._call('PUT', `/v4/chargers/${chargerId}/eco-smart`, {
      data: { attributes: { enabled, mode: ecoMode }, type: 'eco_smart' },
    });
  }
}

module.exports = {
  WallboxApi, WallboxError, AuthError, RateLimitError,
};
