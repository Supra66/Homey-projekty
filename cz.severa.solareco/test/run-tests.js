'use strict';

/* eslint-disable no-console */
// Offline tests: parser, energy counter, TCP client against a mock regulator,
// and the Homey device logic against a minimal Homey SDK mock.

const assert = require('assert');
const net = require('net');
const Module = require('module');
const path = require('path');

const { parseLine } = require('../lib/parser');
const EnergyCounter = require('../lib/EnergyCounter');
const SolarEcoClient = require('../lib/SolarEcoClient');

// Real lines captured from the user's regulator (OPL9AC3PUIT, 2026-11-03).
const REAL_LINES = [
  'M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 2Wh',
  'M:4 P:1:3 R:0 F:0 U:222 226V 388mA 87W 50Hz 25C 347us 2Wh',
  'M:4 P:1:3 R:0 F:0 U:223 225V 413mA 92W 50Hz 25C 347us 2Wh',
];

let passed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.stack.split('\n').slice(0, 3).join('\n       ')}`);
    process.exitCode = 1;
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function mockRegulator({ lines, intervalMs = 50 }) {
  const sockets = new Set();
  const state = { lines, sending: true, connections: 0 };
  const server = net.createServer(socket => {
    state.connections += 1;
    sockets.add(socket);
    let i = 0;
    const timer = setInterval(() => {
      if (!state.sending) return;
      socket.write(`${state.lines[i % state.lines.length]}\n`);
      i += 1;
    }, intervalMs);
    socket.on('close', () => { clearInterval(timer); sockets.delete(socket); });
    socket.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    resolve({
      port: server.address().port,
      state,
      dropAll() { for (const s of sockets) s.destroy(); },
      close() { for (const s of sockets) s.destroy(); return new Promise(r => server.close(r)); },
    });
  }));
}

(async () => {
  // ------------------------------------------------------------- parser
  await test('parser: real line from the user\'s regulator', () => {
    const d = parseLine(REAL_LINES[0]);
    assert.deepStrictEqual({ ...d, raw: undefined }, {
      raw: undefined,
      mode: 4,
      p: '1:3',
      relay: false,
      fan: false,
      targetVoltage: 223,
      voltage: 225,
      current: 0.388,
      power: 87,
      frequency: 50,
      temperature: 25,
      pulseWidth: 347,
      energyWh: 2,
    });
  });

  await test('parser: sample from the HA integration, CRLF, relay on', () => {
    const d = parseLine('M:4 P:1:1 R:1 F:1 U:168 168V 838mA 140W 50Hz 30C 594us 252Wh\r');
    assert.strictEqual(d.relay, true);
    assert.strictEqual(d.fan, true);
    assert.strictEqual(d.power, 140);
    assert.strictEqual(d.energyWh, 252);
  });

  await test('parser: rejects garbage and partial lines', () => {
    assert.strictEqual(parseLine(''), null);
    assert.strictEqual(parseLine('M:4 P:1:3 R:0'), null);
    assert.strictEqual(parseLine('\u0000ÿ garbage'), null);
    assert.strictEqual(parseLine(undefined), null);
  });

  // ------------------------------------------------------ energy counter
  await test('energy: first sample is only a baseline', () => {
    const e = new EnergyCounter();
    assert.strictEqual(e.update(1500, 0), 0);
    assert.strictEqual(e.totalWh, 0);
  });

  await test('energy: normal increases accumulate', () => {
    const e = new EnergyCounter();
    e.update(100, 0);
    e.update(101, 1000);
    e.update(103, 4000);
    assert.strictEqual(e.totalWh, 3);
  });

  await test('energy: impossible jump inside a session is ignored', () => {
    const e = new EnergyCounter();
    e.update(100, 0);
    e.markDiscontinuity();
    e.update(100, 1000); // reconnected
    assert.strictEqual(e.update(9999, 2000), 0);
    assert.strictEqual(e.update(101, 3000), 1);
    assert.strictEqual(e.totalWh, 1);
  });

  await test('energy: single drop inside a session is not a reset', () => {
    const e = new EnergyCounter();
    e.update(500, 0);
    e.update(501, 1000);
    assert.strictEqual(e.update(0, 2000), 0); // glitch
    assert.strictEqual(e.update(502, 3000), 1);
    assert.strictEqual(e.totalWh, 2);
  });

  await test('energy: persistent drop inside a session is a reset', () => {
    const e = new EnergyCounter();
    e.update(500, 0);
    e.update(3, 1000);
    e.update(3, 2000);
    assert.strictEqual(e.update(4, 3000), 4);
    assert.strictEqual(e.totalWh, 4);
  });

  await test('energy: new day after reconnect is counted at once', () => {
    const e = new EnergyCounter({ totalWh: 10000, lastWh: 4200 });
    e.markDiscontinuity();
    assert.strictEqual(e.update(2, 0), 2);
    assert.strictEqual(e.update(5, 10000), 3);
    assert.strictEqual(e.totalWh, 10005);
  });

  await test('energy: state survives a restart (toJSON)', () => {
    const e = new EnergyCounter();
    e.update(10, 0);
    e.update(20, 60000);
    const e2 = new EnergyCounter(JSON.parse(JSON.stringify(e)));
    e2.markDiscontinuity();
    e2.update(25, 0);
    assert.strictEqual(e2.totalWh, 15);
  });

  // ---------------------------------------------------------- tcp client
  await test('client: receives and parses lines, also split across packets', async () => {
    const received = [];
    const server = net.createServer(socket => {
      socket.write('M:4 P:1:3 R:0 F:0 U:223 225V 38');
      setTimeout(() => socket.write('8mA 87W 50Hz 25C 347us 2Wh\nM:4 P:1:3 R:0 F:0 U:222 226V 388mA 87W 50Hz 25C 347us 2Wh\n'), 30);
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const client = new SolarEcoClient({ host: '127.0.0.1', port: server.address().port });
    client.on('data', d => received.push(d));
    client.start();
    await sleep(200);
    client.stop();
    server.close();
    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[0].current, 0.388);
    assert.strictEqual(received[1].voltage, 226);
  });

  await test('client: reconnects after the module drops the connection', async () => {
    const mock = await mockRegulator({ lines: REAL_LINES });
    const client = new SolarEcoClient({ host: '127.0.0.1', port: mock.port, minBackoff: 100 });
    let data = 0;
    let connects = 0;
    client.on('connected', () => { connects += 1; });
    client.on('data', () => { data += 1; });
    client.start();
    await sleep(300);
    mock.dropAll();
    const before = data;
    await sleep(500);
    client.stop();
    await mock.close();
    assert.strictEqual(connects, 2);
    assert.ok(data > before, 'data after reconnect');
  });

  await test('client: silent connection is recycled after idle timeout', async () => {
    const mock = await mockRegulator({ lines: REAL_LINES });
    mock.state.sending = false;
    const client = new SolarEcoClient({ host: '127.0.0.1', port: mock.port, idleTimeout: 200, minBackoff: 100 });
    client.start();
    await sleep(900);
    client.stop();
    await mock.close();
    assert.ok(mock.state.connections >= 2, `connections=${mock.state.connections}`);
  });

  await test('client: probe returns data from a live regulator', async () => {
    const mock = await mockRegulator({ lines: REAL_LINES });
    const d = await SolarEcoClient.probe({ host: '127.0.0.1', port: mock.port, timeout: 2000 });
    await mock.close();
    assert.strictEqual(d.power, 87);
  });

  await test('client: probe fails fast on a closed port', async () => {
    const t0 = Date.now();
    await assert.rejects(SolarEcoClient.probe({ host: '127.0.0.1', port: 1, timeout: 5000 }), /ECONNREFUSED/);
    assert.ok(Date.now() - t0 < 2000);
  });

  await test('client: probe reports unknown data format', async () => {
    const server = net.createServer(s => { const t = setInterval(() => s.write('HELLO WORLD\n'), 50); s.on('close', () => clearInterval(t)); s.on('error', () => {}); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    await assert.rejects(SolarEcoClient.probe({ host: '127.0.0.1', port: server.address().port, timeout: 500 }), /Unknown data format/);
    server.close();
  });

  // ------------------------------------------- device logic (Homey mock)
  await test('device: full day cycle against mock regulator (~25 s)', async () => {
    const triggers = [];
    const card = id => ({ trigger: async (device, tokens) => { triggers.push({ id, tokens }); } });

    class MockDevice {
      constructor(settings) {
        this._settings = { ...settings };
        this._caps = {};
        this._store = {};
        this.warning = null;
        this.homey = {
          __: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}`,
          setInterval: (fn, ms) => setInterval(fn, ms),
          clearInterval: t => clearInterval(t),
        };
        this.driver = {
          relayTurnedOn: card('relay_turned_on'),
          relayTurnedOff: card('relay_turned_off'),
          regulatorStarted: card('regulator_started'),
          regulatorStopped: card('regulator_stopped'),
        };
        this.log = () => {};
        this.error = err => { throw err; };
      }
      getSettings() { return { ...this._settings }; }
      getSetting(k) { return this._settings[k]; }
      async setSettings(v) { Object.assign(this._settings, v); }
      getStoreValue(k) { return this._store[k]; }
      async setStoreValue(k, v) { this._store[k] = JSON.parse(JSON.stringify(v)); }
      hasCapability(c) { return c in this._caps; }
      async addCapability(c) { this._caps[c] = null; }
      getCapabilityValue(c) { return this._caps[c] === undefined ? null : this._caps[c]; }
      async setCapabilityValue(c, v) { this._caps[c] = v; }
      async setWarning(m) { this.warning = m; }
      async unsetWarning() { this.warning = null; }
    }

    const origLoad = Module._load;
    Module._load = function load(request, ...rest) {
      if (request === 'homey') return { Device: MockDevice, Driver: class {}, App: class {} };
      return origLoad.call(this, request, ...rest);
    };
    const RegulatorDevice = require(path.join(__dirname, '..', 'drivers', 'regulator', 'device.js'));
    Module._load = origLoad;

    const mock = await mockRegulator({
      lines: [
        'M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 100Wh',
        'M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 100Wh',
      ],
      intervalMs: 100,
    });

    const device = new RegulatorDevice({
      host: '127.0.0.1', port: mock.port, update_interval: 1, offline_timeout: 10,
    });
    await device.onInit();
    await sleep(1600);

    assert.strictEqual(device.getCapabilityValue('measure_power'), 87);
    assert.strictEqual(device.getCapabilityValue('measure_voltage'), 225);
    assert.strictEqual(device.getCapabilityValue('measure_current'), 0.388);
    assert.strictEqual(device.getCapabilityValue('measure_temperature'), 25);
    assert.strictEqual(device.getCapabilityValue('solareco_target_voltage'), 223);
    assert.strictEqual(device.getCapabilityValue('solareco_energy_today'), 0.1);
    assert.strictEqual(device.getCapabilityValue('solareco_running'), true);
    assert.strictEqual(device.getCapabilityValue('solareco_relay'), false);
    assert.strictEqual(device.getCapabilityValue('meter_power'), 0); // baseline only
    assert.strictEqual(triggers.length, 0, 'no flows on first data of a fresh device');

    // Production rises, relay switches on.
    mock.state.lines = ['M:4 P:1:3 R:1 F:1 U:240 241V 4100mA 990W 50Hz 41C 800us 101Wh'];
    await sleep(1600);
    assert.strictEqual(device.getCapabilityValue('measure_power'), 990);
    assert.strictEqual(device.getCapabilityValue('solareco_fan'), true);
    assert.strictEqual(device.getCapabilityValue('meter_power'), 0.001);
    assert.deepStrictEqual(triggers.map(t => t.id), ['relay_turned_on']);

    // Evening: regulator goes silent -> switched off after offline_timeout (10 s).
    mock.state.sending = false;
    await sleep(12500);
    assert.strictEqual(device.getCapabilityValue('solareco_running'), false);
    assert.strictEqual(device.getCapabilityValue('measure_power'), 0);
    const stopped = triggers.find(t => t.id === 'regulator_stopped');
    assert.ok(stopped, 'regulator_stopped fired');
    assert.strictEqual(stopped.tokens.energy_today, 0.101);
    assert.strictEqual(device.warning, null, 'no warning while module is reachable');

    // Next morning: counter restarted from 0.
    mock.state.lines = ['M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 3Wh'];
    mock.state.sending = true;
    await sleep(6000); // reconnect backoff may be up to a few seconds
    assert.strictEqual(device.getCapabilityValue('solareco_running'), true);
    assert.ok(triggers.some(t => t.id === 'regulator_started'), 'regulator_started fired');
    assert.ok(triggers.some(t => t.id === 'relay_turned_off'), 'relay_turned_off fired');
    assert.strictEqual(device.getCapabilityValue('solareco_energy_today'), 0.003);
    assert.strictEqual(device.getCapabilityValue('meter_power'), 0.004); // 1 Wh yesterday + 3 Wh today

    await device.onUninit();
    assert.deepStrictEqual(device._store.energy, { totalWh: 4, lastWh: 3 });
    await mock.close();
  });

  console.log(results.join('\n'));
  console.log(`\n${passed}/${results.length} tests passed`);
})();
