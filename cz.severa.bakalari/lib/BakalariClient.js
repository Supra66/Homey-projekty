'use strict';

const http = require('http');
const https = require('https');

/**
 * Minimal client for the (unofficial) Bakaláři API v3 that the Bakaláři OnLine
 * mobile app uses. Documentation: https://github.com/bakalari-api/bakalari-api-v3
 *
 * Login is OAuth-like: POST /api/login with client_id=ANDR returns an access
 * token (~1 h) and a refresh token. Every refresh returns a NEW refresh token,
 * so the latest pair must always be persisted (onTokens callback).
 */

class BakalariError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, code?: 'auth'|'url'|'network'|'server'|'unavailable', body?: any}} [info]
   */
  constructor(message, { status = 0, code = 'server', body = null } = {}) {
    super(message);
    this.name = 'BakalariError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * Accepts whatever the user copies from the browser (".../login",
 * ".../next/prehled.aspx", "bakalari.skola.cz") and returns the base URL the
 * API lives under, e.g. "https://www.skola.cz/bakaweb".
 */
function normalizeBaseUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new BakalariError('Missing school address', { code: 'url' });
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch (err) {
    throw new BakalariError('Invalid school address', { code: 'url' });
  }
  let path = u.pathname || '/';
  const cut = path.search(/\/(login|next|dashboard|api|timetable)(\/|\.|$)/i);
  if (cut >= 0) path = path.slice(0, cut);
  if (/\.aspx$/i.test(path)) path = path.replace(/\/[^/]*$/, '');
  path = path.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path}`;
}

function httpRequest(urlStr, {
  method = 'GET', headers = {}, body = null, timeout = 20000,
} = {}, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (err) {
      reject(new BakalariError(`Invalid URL ${urlStr}`, { code: 'url' }));
      return;
    }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(u, { method, headers }, (res) => {
      const { statusCode, headers: resHeaders } = res;
      if ([301, 302, 307, 308].includes(statusCode) && resHeaders.location && redirects < 3) {
        res.resume();
        const next = new URL(resHeaders.location, u).toString();
        httpRequest(next, {
          method, headers, body, timeout,
        }, redirects + 1).then(resolve, reject);
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: statusCode, headers: resHeaders, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (err) => reject(new BakalariError(err.message, { code: 'network' })));
    });
    req.setTimeout(timeout, () => req.destroy(new BakalariError('Request timed out', { code: 'network' })));
    req.on('error', (err) => reject(err instanceof BakalariError ? err : new BakalariError(err.message, { code: 'network' })));
    if (body) req.write(body);
    req.end();
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return undefined;
  }
}

class BakalariClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl  school address (any form, gets normalized)
   * @param {string} opts.username
   * @param {string} [opts.password]  used for the first login and as a fallback
   * @param {{accessToken: string, refreshToken: string, expiresAt: number}} [opts.tokens]
   * @param {(tokens: object) => Promise<void>} [opts.onTokens]  persist new tokens
   * @param {(...args: any[]) => void} [opts.log]
   */
  constructor({
    baseUrl, username, password, tokens, onTokens, log,
  }) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.username = username;
    this.password = password || null;
    this.tokens = tokens || null;
    this.onTokens = onTokens || (async () => {});
    this.log = log || (() => {});
    this._tokenPromise = null;
  }

  async _tokenRequest(params) {
    const body = new URLSearchParams({ client_id: 'ANDR', ...params }).toString();
    const res = await httpRequest(`${this.baseUrl}/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        Accept: 'application/json',
      },
      body,
    });
    const data = parseJson(res.text);

    if (res.status === 200 && data && data.access_token) {
      this.tokens = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        // refresh a minute before the server-side expiry
        expiresAt: Date.now() + ((Number(data.expires_in) || 3600) - 60) * 1000,
      };
      await this.onTokens(this.tokens);
      return this.tokens;
    }
    if (data && (data.error === 'invalid_grant' || data.error === 'invalid_client' || data.error === 'invalid_request')) {
      throw new BakalariError(data.error_description || data.error, { status: res.status, code: 'auth', body: data });
    }
    if (res.status === 404 || (res.status === 200 && data === undefined)) {
      throw new BakalariError('Bakaláři API not found at this address', { status: res.status, code: 'url' });
    }
    if (res.status >= 500) {
      throw new BakalariError(`School server error (HTTP ${res.status})`, { status: res.status, code: 'server' });
    }
    throw new BakalariError(`Login failed (HTTP ${res.status})`, { status: res.status, code: 'auth', body: data });
  }

  /** Full login with username + password. */
  async loginWithPassword() {
    if (!this.password) throw new BakalariError('Password not available', { code: 'auth' });
    return this._tokenRequest({ grant_type: 'password', username: this.username, password: this.password });
  }

  async _renewTokens() {
    if (this.tokens && this.tokens.refreshToken) {
      try {
        return await this._tokenRequest({ grant_type: 'refresh_token', refresh_token: this.tokens.refreshToken });
      } catch (err) {
        if (err.code !== 'auth' || !this.password) throw err;
        this.log('Refresh token rejected, logging in with password again');
      }
    }
    return this.loginWithPassword();
  }

  async getAccessToken(force = false) {
    if (!force && this.tokens && this.tokens.accessToken && Date.now() < this.tokens.expiresAt) {
      return this.tokens.accessToken;
    }
    if (!this._tokenPromise) {
      this._tokenPromise = this._renewTokens().finally(() => {
        this._tokenPromise = null;
      });
    }
    const tokens = await this._tokenPromise;
    return tokens.accessToken;
  }

  async request(method, path, { query } = {}) {
    let url = `${this.baseUrl}${path}`;
    if (query) url += `?${new URLSearchParams(query).toString()}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getAccessToken(attempt > 0);
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      if (method !== 'GET') headers['Content-Length'] = 0;
      const res = await httpRequest(url, { method, headers });

      if (res.status === 401) {
        if (attempt === 0) continue;
        throw new BakalariError('Unauthorized', { status: 401, code: 'auth' });
      }
      if (res.status === 204) return null;
      if (res.status < 200 || res.status >= 300) {
        const code = [403, 404, 405].includes(res.status) ? 'unavailable' : 'server';
        throw new BakalariError(`HTTP ${res.status} for ${path}`, { status: res.status, code });
      }
      const data = parseJson(res.text);
      if (data === undefined) throw new BakalariError(`Invalid JSON from ${path}`, { status: res.status, code: 'server' });
      return data;
    }
    return null; // not reached
  }

  // ---- endpoints -----------------------------------------------------------

  getUser() {
    return this.request('GET', '/api/3/user');
  }

  /** @param {string} date YYYY-MM-DD, returns the whole week containing it */
  getTimetable(date) {
    return this.request('GET', '/api/3/timetable/actual', { query: { date } });
  }

  getMarks() {
    return this.request('GET', '/api/3/marks');
  }

  async getUnreadMessageCount() {
    const res = await this.request('GET', '/api/3/komens/messages/received/unread');
    return Number(res) || 0;
  }

  async getReceivedMessages() {
    const res = await this.request('POST', '/api/3/komens/messages/received');
    return (res && Array.isArray(res.Messages)) ? res.Messages : [];
  }

  /** School events (trips, meetings…) for this student, from `from` on. */
  async getEvents(from) {
    const res = await this.request('GET', '/api/3/events/my', { query: from ? { from } : undefined });
    return (res && Array.isArray(res.Events)) ? res.Events : [];
  }

  /** @param {string} [from] YYYY-MM-DD */
  async getHomeworks(from) {
    const res = await this.request('GET', '/api/3/homeworks', { query: from ? { from } : undefined });
    return (res && Array.isArray(res.Homeworks)) ? res.Homeworks : [];
  }
}

module.exports = { BakalariClient, BakalariError, normalizeBaseUrl };
