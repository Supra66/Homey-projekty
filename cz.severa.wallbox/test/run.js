'use strict';

/* Offline tests: status mapping, energy meter and the device logic with a fake Homey. */

const assert = require('assert');
const Module = require('module');
const path = require('path');

// ---- fake "homey" module -------------------------------------------------
class FakeDevice {
  constructor() {
    this._caps = {};
    this._store = {};
    this._settings = { user: 'a@b.c', pass: 'x', poll_interval: 60 };
    this._available = true;
    this.warning = null;
    this.triggers = [];
    this.options = {};
    const self = this;
    // Like the real SDK: log/error are read-only and already bound
    Object.defineProperty(this, 'log', { value: () => {}, writable: false });
    Object.defineProperty(this, 'error', { value: (...a) => console.error('  device.error:', ...a), writable: false });
    this.homey = {
      manifest: { id: 'cz.severa.wallbox', version: '1.0.0' },
      __: (k, t) => (t ? `${k}:${JSON.stringify(t)}` : k),
      setTimeout: () => 1,
      clearTimeout: () => {},
      flow: {
        getDeviceTriggerCard: (id) => ({
          trigger: async (dev, tokens) => { self.triggers.push({ id, tokens }); },
        }),
      },
    };
  }
  getData() { return { id: 12345 }; }
  getName() { return 'Pulsar Max'; }
  hasCapability(c) { return c in this._caps; }
  async addCapability(c) { this._caps[c] = null; }
  getCapabilityValue(c) { return c in this._caps ? this._caps[c] : null; }
  async setCapabilityValue(c, v) { this._caps[c] = v; }
  async setCapabilityOptions(c, o) { this.options[c] = o; }
  registerCapabilityListener(c, fn) { (this._listeners = this._listeners || {})[c] = fn; }
  async triggerCapabilityListener(c, v) { await this._listeners[c](v); this._caps[c] = v; }
  getStoreValue(k) { return k in this._store ? this._store[k] : null; }
  async setStoreValue(k, v) { this._store[k] = v; }
  getSettings() { return this._settings; }
  getSetting(k) { return this._settings[k]; }
  getAvailable() { return this._available; }
  async setAvailable() { this._available = true; }
  async setUnavailable(m) { this._available = false; this.unavailableMsg = m; }
  async setWarning(m) { this.warning = m; }
  async unsetWarning() { this.warning = null; }
}
const fakeHomey = { Device: FakeDevice, Driver: class {}, App: class {} };
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'homey') return fakeHomey;
  return origLoad.call(this, req, ...rest);
};

const { resolveStatus, STATUS_IDS, STATUS_INFO } = require('../lib/status');
const { accumulate } = require('../lib/energy');
const { AuthError, RateLimitError } = require('../lib/wallbox-api');
const PulsarDevice = require(path.join('..', 'drivers', 'pulsar', 'device.js'));

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.log(`FAIL ${name}\n     ${e.stack}`);
    process.exitCode = 1;
  }
}

function stats(statusId, extra = {}) {
  return {
    status_id: statusId,
    charging_power: extra.kw || 0,
    added_energy: extra.kwh || 0,
    config_data: { locked: extra.locked ? 1 : 0, max_available_current: 32, max_charging_current: extra.amp || 16 },
  };
}

async function newDevice() {
  const d = new PulsarDevice();
  await d.onInit();
  d.api = { calls: [] };
  return d;
}

(async () => {
  // ---- status table ----
  await test('every mapped code resolves to a defined status', () => {
    for (const code of Object.keys(STATUS_IDS)) {
      const s = resolveStatus(Number(code), 0);
      assert.ok(STATUS_INFO[s.id], `code ${code}`);
    }
  });

  await test('car connected for all "car present" codes', () => {
    for (const code of [164, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 193, 194, 195, 210]) {
      assert.strictEqual(resolveStatus(code, 0).car, true, `code ${code}`);
    }
  });

  await test('no car for ready / locked without car', () => {
    for (const code of [161, 162, 165, 209]) assert.strictEqual(resolveStatus(code, 0).car, false, `code ${code}`);
  });

  await test('offline / error / updating / null keep last car value', () => {
    for (const code of [0, 163, 14, 15, 166, null, undefined]) assert.strictEqual(resolveStatus(code, 0).car, null, `code ${code}`);
  });

  await test('unknown code with power counts as charging', () => {
    const s = resolveStatus(999, 7.2);
    assert.strictEqual(s.id, 'charging');
    assert.strictEqual(s.car, true);
    assert.strictEqual(resolveStatus(999, 0).id, 'unknown');
  });

  await test('status codes come as strings too', () => {
    assert.strictEqual(resolveStatus('194', 0).id, 'charging');
  });

  // ---- energy ----
  await test('energy: first reading is only a baseline', () => {
    assert.deepStrictEqual(accumulate(0, null, 5.5), { total: 0, lastSession: 5.5 });
  });
  await test('energy: grows within a session and over a session reset', () => {
    let r = accumulate(0, null, 0);
    r = accumulate(r.total, r.lastSession, 2.5);
    r = accumulate(r.total, r.lastSession, 10);
    assert.strictEqual(r.total, 10);
    r = accumulate(r.total, r.lastSession, 0); // unplug, session reset
    assert.strictEqual(r.total, 10);
    r = accumulate(r.total, r.lastSession, 1.2); // new session
    assert.strictEqual(r.total, 11.2);
    r = accumulate(r.total, r.lastSession, 0.4); // new session without a 0 reading in between
    assert.strictEqual(r.total, 11.6);
  });

  // ---- device behaviour ----
  await test('device: plug in -> charging -> finished -> unplug fires the right cards', async () => {
    const d = await newDevice();
    await d._apply(stats(161)); // ready, no car (first poll, no trigger)
    assert.strictEqual(d.getCapabilityValue('car_connected'), false);
    assert.strictEqual(d.getCapabilityValue('evcharger_charging_state'), 'plugged_out');
    assert.strictEqual(d.triggers.length, 0);

    await d._apply(stats(194, { kw: 7.4, kwh: 0.3 })); // plugged in, charging directly
    assert.ok(d.triggers.find((t) => t.id === 'car_plugged_in'), 'plugged in trigger');
    assert.strictEqual(d.getCapabilityValue('evcharger_charging_state'), 'plugged_in_charging');
    assert.strictEqual(d.getCapabilityValue('evcharger_charging'), true);
    assert.strictEqual(d.getCapabilityValue('measure_power'), 7400);

    d.triggers = [];
    await d._apply(stats(181, { kw: 7.4, kwh: 12.4 })); // car full, stale power
    assert.ok(d.triggers.find((t) => t.id === 'charging_finished' && t.tokens.session_energy === 12.4));
    assert.ok(!d.triggers.find((t) => t.id === 'car_plugged_in'), 'no second plugged in');
    assert.strictEqual(d.getCapabilityValue('measure_power'), 0);
    assert.strictEqual(d.getCapabilityValue('meter_power'), 12.4);

    d.triggers = [];
    await d._apply(stats(161, { kwh: 12.4 }));
    assert.ok(d.triggers.find((t) => t.id === 'car_unplugged'));
    assert.strictEqual(d.getCapabilityValue('car_connected'), false);
  });

  await test('device: plug in while charger is paused/locked/scheduled still fires "plugged in"', async () => {
    for (const code of [178, 210, 177, 189, 164]) {
      const d = await newDevice();
      await d._apply(stats(161));
      await d._apply(stats(code));
      assert.ok(d.triggers.find((t) => t.id === 'car_plugged_in'), `code ${code}`);
    }
  });

  await test('device: charger offline keeps car state and shows a warning, no unplug trigger', async () => {
    const d = await newDevice();
    await d._apply(stats(161));
    await d._apply(stats(194, { kw: 7 }));
    d.triggers = [];
    await d._apply(stats(0));
    assert.strictEqual(d.getCapabilityValue('car_connected'), true);
    assert.strictEqual(d.warning, 'warning.offline');
    assert.ok(!d.triggers.find((t) => t.id === 'car_unplugged'));
    assert.strictEqual(d._available, true);
    await d._apply(stats(194, { kw: 7 }));
    assert.strictEqual(d.warning, null);
    assert.ok(!d.triggers.find((t) => t.id === 'car_plugged_in'), 'no re-trigger after offline');
  });

  await test('device: first poll after restart does not re-fire when state is unchanged', async () => {
    const d = await newDevice();
    d._caps.car_connected = true;
    d._caps.wallbox_status = 'charging';
    d._lastStatus = 'charging';
    await d._apply(stats(194, { kw: 7 }));
    assert.strictEqual(d.triggers.length, 0);
  });

  await test('device: status changed trigger carries text and code', async () => {
    const d = await newDevice();
    await d._apply(stats(161));
    await d._apply(stats(178));
    const t = d.triggers.find((x) => x.id === 'wallbox_status_changed');
    assert.deepStrictEqual(t.tokens, { status: 'status.paused', status_code: 178 });
  });

  await test('device: locked + current limit + options are read', async () => {
    const d = await newDevice();
    await d._apply(stats(209, { locked: true, amp: 20 }));
    assert.strictEqual(d.getCapabilityValue('locked'), true);
    assert.strictEqual(d.getCapabilityValue('charge_current_limit'), 20);
    assert.strictEqual(d.options.charge_current_limit.max, 32);
  });

  await test('device: start charging refused without car, current range is checked', async () => {
    const d = await newDevice();
    await d._apply(stats(161));
    await assert.rejects(() => d._onCharging(true), /errors.no_car/);
    await assert.rejects(() => d._onChargeCurrent(40), /errors.current_range/);
    await assert.rejects(() => d._onChargeCurrent(3), /errors.current_range/);
    let sent = null;
    d.api.setMaxChargingCurrent = async (id, a) => { sent = [id, a]; };
    await d.setChargeCurrent(10);
    assert.deepStrictEqual(sent, [12345, 10]);
    assert.strictEqual(d.getCapabilityValue('charge_current_limit'), 10);
  });

  await test('device: start/stop call the API', async () => {
    const d = await newDevice();
    await d._apply(stats(178));
    const calls = [];
    d.api.resumeCharging = async (id) => calls.push(['resume', id]);
    d.api.pauseCharging = async (id) => calls.push(['pause', id]);
    await d._onCharging(true);
    await d._onCharging(false);
    assert.deepStrictEqual(calls, [['resume', 12345], ['pause', 12345]]);
  });

  await test('device: poll errors -> auth makes unavailable, rate limit backs off', async () => {
    const d = await newDevice();
    let next = await d._handlePollError(new AuthError('x', 401));
    assert.strictEqual(d._available, false);
    assert.strictEqual(next, 900);
    next = await d._handlePollError(new RateLimitError('x'));
    assert.strictEqual(next, 120);
    next = await d._handlePollError(new RateLimitError('x'));
    assert.strictEqual(next, 240);
    assert.strictEqual(d.warning, 'warning.rate_limit');
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
