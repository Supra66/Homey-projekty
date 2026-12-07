'use strict';

const Homey = require('homey');
const { BydClient } = require('./lib/BydClient');
const { generateDeviceProfile, isValidProfile } = require('./lib/deviceProfile');

/**
 * One BydClient per BYD account, shared by all cars of that account.
 * BYD allows only one active login per account, so every device of the
 * same account must use the same session.
 */
class BydApp extends Homey.App {

  async onInit() {
    this.clients = new Map();
    this.log('BYD app started');
  }

  static accountKey(store) {
    return `${String(store.username).trim().toLowerCase()}|${store.countryCode}`;
  }

  timeZone() {
    try {
      return this.homey.clock.getTimezone() || 'Europe/Prague';
    } catch (err) {
      return 'Europe/Prague';
    }
  }

  /**
   * Returns the shared client for the account in a device store.
   * @param {object} store {username, password, countryCode, language, baseUrl, device}
   */
  getClient(store) {
    if (!store || !store.username || !store.password) throw new Error('Missing BYD credentials, please repair the device');
    const key = BydApp.accountKey(store);
    const existing = this.clients.get(key);
    if (existing && existing.password === store.password) return existing;

    const device = isValidProfile(store.device) ? store.device : generateDeviceProfile();
    const client = new BydClient({
      username: store.username,
      password: store.password,
      countryCode: store.countryCode,
      language: store.language,
      baseUrl: store.baseUrl,
      device,
      timeZone: this.timeZone(),
      log: this._accountLogger(store.username),
    });
    this.clients.set(key, client);
    return client;
  }

  _accountLogger(username) {
    const masked = String(username).replace(/^(.{2}).*(@.*)$/, '$1***$2');
    return (...args) => this.log(`[${masked}]`, ...args);
  }

  /** Register a freshly logged-in client (used by pairing/repair). */
  setClient(store, client) {
    this.clients.set(BydApp.accountKey(store), client);
  }

  createClient(opts) {
    return new BydClient({ ...opts, timeZone: this.timeZone(), log: this._accountLogger(opts.username) });
  }

}

module.exports = BydApp;
