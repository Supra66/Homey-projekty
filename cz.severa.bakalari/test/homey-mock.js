'use strict';

/**
 * Tiny stand-in for the Homey runtime, just enough to run driver.js and
 * device.js in Node for tests. Trigger cards validate their tokens against the
 * built app.json the same way Homey rejects missing/extra/mistyped tokens.
 */

const path = require('path');

const manifest = require(path.join(__dirname, '..', 'app.json'));
const locale = require(path.join(__dirname, '..', 'locales', 'en.json'));

function translate(key, vars = {}) {
  let value = key.split('.').reduce((obj, k) => (obj ? obj[k] : undefined), locale);
  if (typeof value !== 'string') return key;
  for (const [k, v] of Object.entries(vars)) value = value.replace(new RegExp(`__${k}__`, 'g'), v);
  return value;
}

function cardDef(type, id) {
  return manifest.flow[type].find((c) => c.id === id);
}

class FlowCard {
  constructor(type, id) {
    this.type = type;
    this.id = id;
    this.def = cardDef(type, id);
    if (!this.def) throw new Error(`Unknown ${type} card ${id}`);
    this.fired = [];
    this.runListener = null;
    this.autocompleteListeners = {};
  }

  registerRunListener(fn) {
    this.runListener = fn;
    return this;
  }

  registerArgumentAutocompleteListener(name, fn) {
    this.autocompleteListeners[name] = fn;
    return this;
  }

  async trigger(...args) {
    // device cards: trigger(device, tokens, state); app cards: trigger(tokens, state)
    const isDevice = args[0] && typeof args[0].getName === 'function';
    const [device, tokens = {}, state = {}] = isDevice ? args : [null, ...args];
    const declared = (this.def.tokens || []);
    const names = declared.map((t) => t.name).sort();
    const given = Object.keys(tokens).sort();
    if (JSON.stringify(names) !== JSON.stringify(given)) {
      throw new Error(`Card ${this.id}: tokens ${given} do not match declared ${names}`);
    }
    for (const t of declared) {
      const v = tokens[t.name];
      if (typeof v !== t.type) throw new Error(`Card ${this.id}: token ${t.name} should be ${t.type}, got ${typeof v}`);
    }
    this.fired.push({ device, tokens, state });
  }
}

function createHomey() {
  const cards = {};
  const getCard = (type, id) => {
    const key = `${type}:${id}`;
    if (!cards[key]) cards[key] = new FlowCard(type, id);
    return cards[key];
  };
  const timers = [];
  const settingsStore = {};
  const settingsListeners = [];
  const drivers = {};
  return {
    cards,
    timers,
    drivers: {
      register: (id, driver) => { drivers[id] = driver; },
      getDriver: (id) => {
        if (!drivers[id]) throw new Error(`Driver ${id} not initialized`);
        return drivers[id];
      },
    },
    settings: {
      get: (k) => (k in settingsStore ? settingsStore[k] : null),
      set: (k, v) => { settingsStore[k] = v; settingsListeners.forEach((fn) => fn(k)); },
      on: (event, fn) => { if (event === 'set') settingsListeners.push(fn); },
    },
    cloud: { getLocalAddress: async () => '127.0.0.1:80' },
    __: translate,
    clock: { getTimezone: () => 'Europe/Prague' },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    flow: {
      getDeviceTriggerCard: (id) => getCard('triggers', id),
      getTriggerCard: (id) => getCard('triggers', id),
      getConditionCard: (id) => getCard('conditions', id),
      getActionCard: (id) => getCard('actions', id),
    },
  };
}

class App {
  constructor(homey) { this.homey = homey; }

  log(...a) { if (process.env.VERBOSE) console.log('[app]', ...a); }

  error(...a) { console.error('[app:error]', ...a); }
}

class Driver {
  constructor(homey) { this.homey = homey; this._devices = []; }

  getDevices() { return this._devices; }

  log(...a) { if (process.env.VERBOSE) console.log('[driver]', ...a); }

  error(...a) { if (process.env.VERBOSE) console.error('[driver:error]', ...a); }
}

class Device {
  constructor({
    homey, driver, name, data, store, settings, capabilities,
  }) {
    this.homey = homey;
    this.driver = driver;
    this._name = name;
    this._data = data;
    this._store = JSON.parse(JSON.stringify(store || {}));
    this._settings = { ...settings };
    this._caps = {};
    for (const c of capabilities || []) this._caps[c] = null;
    this._available = true;
    this._warning = null;
    this._unavailableMessage = null;
    this.errors = [];
  }

  getName() { return this._name; }

  getData() { return this._data; }

  getStore() { return this._store; }

  getStoreValue(k) { return this._store[k]; }

  async setStoreValue(k, v) {
    // Homey serializes the store; catch non-JSON values early
    this._store[k] = v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }

  getSetting(k) { return this._settings[k]; }

  getSettings() { return { ...this._settings }; }

  async setSettings(obj) { Object.assign(this._settings, obj); }

  hasCapability(c) { return Object.prototype.hasOwnProperty.call(this._caps, c); }

  async addCapability(c) { if (!this.hasCapability(c)) this._caps[c] = null; }

  getCapabilityValue(c) { return this._caps[c]; }

  async setCapabilityValue(c, v) {
    if (!this.hasCapability(c)) throw new Error(`Missing capability ${c}`);
    const def = manifest.capabilities[c];
    if (v !== null && typeof v !== def.type) throw new Error(`Capability ${c} expects ${def.type}, got ${typeof v} (${v})`);
    this._caps[c] = v;
  }

  getAvailable() { return this._available; }

  async setAvailable() { this._available = true; this._unavailableMessage = null; }

  async setUnavailable(msg) { this._available = false; this._unavailableMessage = msg; }

  async setWarning(msg) { this._warning = msg; }

  async unsetWarning() { this._warning = null; }

  log(...a) { if (process.env.VERBOSE) console.log(`[${this._name}]`, ...a); }

  error(...a) { this.errors.push(a.join(' ')); if (process.env.VERBOSE) console.error(`[${this._name}:error]`, ...a); }
}

module.exports = {
  App, Driver, Device, createHomey, manifest,
};
