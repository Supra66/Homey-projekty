'use strict';

/* End-to-end test: real MQTT broker, simulated openHASP plates, fake Homey devices. */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const { PanelBroker } = require('../lib/broker');
const { PanelManager } = require('../lib/manager');
const { isSupportedChar } = require('../lib/text');
const { Layout, LINE, ICON } = require('../lib/layout');
const M = require('../lib/model');
const { MockAccess } = require('./mock-access');

const PORT = 18830 + Math.floor(Math.random() * 100);
const OUT = process.env.PREVIEW_DIR || path.join(__dirname, 'out');
const { PicServer } = require('../lib/picserver');
const P = require('../lib/picture');
const PIC_PORT = 18199;

/** A JPEG or PNG of one colour (with a white square in the middle). */
function testPicture(kind, w, h, rgb) {
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const mid = Math.abs(x - w / 2) < w / 8 && Math.abs(y - h / 2) < h / 8;
      data[o] = mid ? 255 : rgb[0];
      data[o + 1] = mid ? 255 : rgb[1];
      data[o + 2] = mid ? 255 : rgb[2];
      data[o + 3] = 255;
    }
  }
  if (kind === 'png') {
    const { PNG } = require('pngjs');
    const png = new PNG({ width: w, height: h });
    data.copy(png.data);
    return PNG.sync.write(png);
  }
  return require('jpeg-js').encode({ data, width: w, height: h }, 90).data;
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    require('http').get(url, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, length: Number(res.headers['content-length']), body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

/** w, h, colour format of an LVGL image from its 4-byte header. */
function lvglHeader(buf) {
  const v = buf.readUInt32LE(0);
  return { cf: v & 31, w: (v >> 10) & 2047, h: (v >> 21) & 2047 };
}

const { WeatherService, describe: wxDescribe, windText } = require('../lib/weather');

/** An answer of Open-Meteo for Nejdek (shape as on 2026-12-06), days from today. */
function WX_SAMPLE() {
  const day = n => {
    const d = new Date(Date.now() + n * 86400000);
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Europe/Prague' }).format(d);
  };
  return {
    current: {
      temperature_2m: -2.4, apparent_temperature: -6.1, relative_humidity_2m: 88, pressure_msl: 1031.2, wind_speed_10m: 9.4,
      wind_direction_10m: 290, wind_gusts_10m: 22.3, precipitation: 0, weather_code: 3, is_day: 1,
    },
    daily: {
      time: [day(-1), day(0), day(1), day(2), day(3), day(4)],
      weather_code: [0, 3, 71, 61, 95, 2],
      temperature_2m_max: [1, 5.9, 1.6, 2.2, 3, 4],
      temperature_2m_min: [-6, -3.8, -2, -1.2, 0.4, -1],
      precipitation_sum: [0, 0, 2.4, 0.04, 12.6, 0],
      precipitation_probability_max: [0, 5, 80, 35, 90, 10],
    },
  };
}

const KNOWN = new Set(['img', 'btn', 'label', 'obj', 'bar', 'slider', 'msgbox']);

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;

async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (err) {
    console.log(`  FAIL ${name}\n${err.stack}`);
    process.exitCode = 1;
    throw err;
  }
}

async function waitFor(fn, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(15);
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** How the fake plates answer "statusupdate" (uptime in seconds, from the info page below). */
const FAKE = { answer: true, uptime: () => 1, page: 1 };

/** A simulated openHASP plate on MQTT. */
class FakePlate {
  constructor(node, password) {
    this.node = node;
    this.password = password;
    this.received = [];
  }

  connect(password = this.password) {
    return new Promise((resolve, reject) => {
      this.client = mqtt.connect(`mqtt://127.0.0.1:${PORT}`, {
        clientId: `plate_${this.node}`, username: 'panel', password, reconnectPeriod: 0, connectTimeout: 2000,
        will: { topic: `hasp/${this.node}/LWT`, payload: 'offline', retain: true },
      });
      this.client.once('connect', () => {
        this.client.subscribe(`hasp/${this.node}/command/#`, () => {
          this.client.publish(`hasp/${this.node}/LWT`, 'online', { retain: true });
          resolve();
        });
      });
      this.client.once('error', reject);
      this.client.on('message', (topic, payload) => {
        const cmd = topic.replace(`hasp/${this.node}/command/`, '');
        this.received.push({ cmd, payload: payload.toString('utf8'), bytes: payload.length });
        // like openHASP: its status with the uptime (a frozen plate does not answer)
        if (cmd === 'statusupdate' && FAKE.answer) {
          this.client.publish(`hasp/${this.node}/state/statusupdate`, JSON.stringify({ node: this.node, idle: 'off', uptime: FAKE.uptime(), page: FAKE.page }));
        }
      });
    });
  }

  event(obj, event, val) {
    const body = val === undefined ? { event } : { event, val };
    this.client.publish(`hasp/${this.node}/state/${obj}`, JSON.stringify(body));
  }

  state(sub, payload) {
    this.client.publish(`hasp/${this.node}/state/${sub}`, payload);
  }

  mark() {
    return this.received.length;
  }

  since(mark) {
    return this.received.slice(mark);
  }

  /** Objects (parsed jsonl lines) sent since mark. */
  objects(mark = 0) {
    return this.since(mark).filter(m => m.cmd === 'jsonl').flatMap(m => m.payload.split('\n').map(l => JSON.parse(l)));
  }

  /** The last full drawing: everything after the last "clearpage all". */
  lastDrawing() {
    let start = -1;
    this.received.forEach((m, i) => { if (m.cmd === 'clearpage' && m.payload === 'all') start = i; });
    assert(start >= 0, 'no clearpage all received');
    return { start, msgs: this.received.slice(start) };
  }

  end() {
    return new Promise(r => this.client.end(true, {}, r));
  }
}

/** Checks a full drawing like the plate would: ids, parents, bounds, sizes, characters. */
function validateDrawing(msgs) {
  const created = new Map();
  for (const m of msgs) {
    assert(m.bytes <= 2048, `payload of ${m.bytes} bytes is over the 2 kB MQTT buffer`);
    if (m.cmd !== 'jsonl') continue;
    for (const line of m.payload.split('\n')) {
      const o = JSON.parse(line);
      assert(Number.isInteger(o.page) && o.page >= 0 && o.page <= 12, `bad page in ${line}`);
      assert(Number.isInteger(o.id) && o.id >= 0 && o.id <= 254, `bad id in ${line}`);
      const key = `p${o.page}b${o.id}`;
      for (const v of Object.values(o)) {
        if (typeof v !== 'string') continue;
        for (const ch of v) assert(isSupportedChar(ch.codePointAt(0)), `unsupported character U+${ch.codePointAt(0).toString(16)} in ${key}`);
      }
      if (o.obj) {
        assert(KNOWN.has(o.obj), `unknown obj ${o.obj}`);
        // openHASP cuts the last letters off a label that is lower than one line of its font
        if (o.obj === 'label' && o.text_font && o.h !== undefined) {
          assert(o.h >= LINE[o.text_font], `${key} is ${o.h} px high, font ${o.text_font} needs ${LINE[o.text_font]}`);
        }
        // the openHASP theme paints buttons with a gradient unless it is switched off
        if ((o.obj === 'btn' || o.obj === 'obj') && o.bg_color && o.bg_opa !== 0) {
          assert.strictEqual(o.bg_grad_dir, 0, `${key} keeps the theme gradient`);
        }
        assert(!created.has(key), `${key} created twice`);
        let ax = o.x || 0;
        let ay = o.y || 0;
        if (o.parentid) {
          const parent = created.get(`p${o.page}b${o.parentid}`);
          assert(parent, `${key} has missing parent ${o.parentid}`);
          assert((o.x || 0) >= 0 && (o.x || 0) + (o.w || 0) <= parent.w + 1, `${key} sticks out of its parent horizontally`);
          assert((o.y || 0) >= 0 && (o.y || 0) + (o.h || 0) <= parent.h + 1, `${key} sticks out of its parent vertically`);
          ax += parent.ax;
          ay += parent.ay;
        }
        if (o.obj !== 'msgbox') {
          assert(ax >= 0 && ay >= 0 && ax + (o.w || 0) <= 480 && ay + (o.h || 0) <= 480, `${key} outside the screen: ${JSON.stringify(o)}`);
        }
        created.set(key, { ...o, ax, ay });
      } else if (o.id !== 0) {
        assert(created.has(key), `update for ${key} before it was created`);
        Object.assign(created.get(key), o);
      }
    }
  }
  return created;
}

function dumpPreview(node, msgs) {
  fs.mkdirSync(OUT, { recursive: true });
  const lines = msgs.filter(m => m.cmd === 'jsonl').flatMap(m => m.payload.split('\n'));
  fs.writeFileSync(path.join(OUT, `${node}.jsonl`), `${lines.join('\n')}\n`);
}

async function main() {
  const store = new Map();
  const settings = { get: k => store.get(k), set: (k, v) => store.set(k, v) };
  const access = new MockAccess();
  const logs = [];
  const broker = new PanelBroker({ log: m => logs.push(m), error: (...a) => logs.push(a.join(' ')) });
  // openHASP's /api/info/ for the restart log (all fake plates connect from 127.0.0.1)
  // a new fake plate is a freshly started panel (it gets the whole drawing) unless a test says otherwise
  const panelInfo = { uptime: '0m 1s', reason: 'CPU0: POWERON_RESET / CPU1: POWERON_RESET' };
  FAKE.uptime = () => require('../lib/panelinfo').parseUptime(panelInfo.uptime);
  const infoServer = require('http').createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      openHASP: { Version: '0.7.0-rc12', Uptime: panelInfo.uptime, Idle: 'off' },
      'LVGL Memory': { Total: '64.00 KiB', Free: '33.68 KiB' },
      Wifi: { 'Signal Strength': '-72dBm (Weak)' },
      Module: { 'Reset Reason': panelInfo.reason },
    }));
  });
  await new Promise(r => infoServer.listen(0, '127.0.0.1', r));
  infoServer.unref();
  const pics = new PicServer({ port: PIC_PORT });
  const wxCalls = [];
  const weatherService = new WeatherService({
    location: async () => ({ lat: 50.3227, lon: 12.7301 }),
    fetch: async url => { wxCalls.push(url); return { ok: true, json: async () => WX_SAMPLE() }; },
  });
  const manager = new PanelManager({
    broker, access, store: settings, timezone: 'Europe/Prague', log: () => {}, error: (...a) => logs.push(a.join(' ')),
    infoPort: infoServer.address().port, restartCheckDelay: 50,
    pics, picHost: async () => '127.0.0.1', cameraSecondMs: 200, weatherService,
  });
  store.set('broker', { port: PORT });

  const devices = {};
  const fakeDevice = name => ({
    name, online: null, backlight: null,
    getName() { return this.name; },
    onPanelOnline(v) { this.online = v; },
    onBacklight(s) { this.backlight = s; },
  });

  console.log('Nástěnné panely – test');
  await manager.start();
  const { password } = manager.brokerSettings();

  await step('broker settings: generated password, port', async () => {
    assert(/^[0-9a-f]{12}$/.test(password));
    assert.strictEqual(manager.brokerSettings().port, PORT);
    assert(broker.running);
  });

  // kitchen: two pages of mixed tiles; the other panels still have settings of 1.0.4 (one light list)
  const dev = id => ({ type: 'device', id });
  await manager.setConfig('kuchyn', {
    zoneId: 'kitchen',
    pages: [
      {
        name: 'Hlavní',
        tiles: [dev('k4'), dev('k2'), dev('k1'), dev('k3'), { type: 'radio' }, { type: 'preset', preset: '3' },
          { type: 'button', id: 'btv', name: 'Televize', icon: 'television' }, dev('kthermo'), dev('ksensor')],
      },
      {
        name: 'Ostatní',
        tiles: [dev('k5'), { ...dev('k1'), label: 'Hlavní světlo', color: 'cyan' }, dev('okno'),
          { type: 'lights' }, { type: 'source', source: 'line-in' }, { type: 'volume' }, { type: 'mute' }],
      },
    ],
  });
  await manager.setConfig('wc', { lights: ['w1'] }); // no room chosen in the app: the panel's own Homey zone is used
  await manager.setConfig('koupelna', { zoneId: 'bath', radioId: 'none', lights: ['b1', 'b2'] });
  await manager.setConfig('obyvak', {
    zoneId: 'living', radioId: 'cradio', title: 'Obývák',
    pages: [
      { name: 'Světla', tiles: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'].map(dev) },
      { name: 'Rádio', tiles: [{ type: 'radio' }] },
    ],
  });
  const pressed = [];
  manager.onButton = async info => { pressed.push(info); };
  for (const n of ['kuchyn', 'wc', 'koupelna', 'obyvak']) {
    devices[n] = fakeDevice(`Panel ${n}`);
    await manager.attachDevice(n, devices[n]);
  }

  const k = new FakePlate('kuchyn', password);

  await step('wrong MQTT password is refused', async () => {
    const bad = new FakePlate('kuchyn', 'wrong');
    await assert.rejects(() => bad.connect('wrong'));
  });

  await step('settings of 1.0.4 become one page "Světla" with the radio as a tile', async () => {
    assert.deepStrictEqual(manager.getConfig('wc').pages, [{ name: 'Světla', tiles: [dev('w1'), { type: 'radio' }] }]);
    assert.deepStrictEqual(manager.getConfig('koupelna').pages, [{ name: 'Světla', tiles: [dev('b1'), dev('b2')] }]);
    assert.strictEqual(manager.getConfig('wc').lights, undefined);
  });

  await step('kitchen plate connects and gets its pages', async () => {
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page command');
    const { msgs } = k.lastDrawing();
    const created = validateDrawing(msgs);
    dumpPreview('kuchyn', msgs);
    assert.strictEqual(devices.kuchyn.online, true);
    // header
    assert.strictEqual(created.get('p0b2').text, 'Kuchyň');
    assert(/^\d\d:\d\d$/.test(created.get('p0b3').text), 'clock text');
    // page 1: four lights in the picked order, names without the room name
    const names = [0, 1, 2, 3].map(i => created.get(`p1b${80 + i}`).text);
    assert.deepStrictEqual(names, ['Lampička', 'Strop', 'Světlo linka', 'Světlo nad ostrůvkem']);
    assert.strictEqual(created.get('p1b102').text, '60 %');
    assert.strictEqual(created.get('p1b100').text, 'Vyp');
    // radio tile "Rádia": what plays below, blue while playing; preset tile; flow button; thermostat; sensor
    assert.strictEqual(created.get('p1b84').text, 'Rádia');
    assert.strictEqual(created.get('p1b104').text, 'Hitrádio Milénium');
    assert.strictEqual(created.get('p1b24').bg_color, '#3D8BFD');
    assert.strictEqual(created.get('p1b85').text, 'Český rozhlas Dvojka');
    assert.strictEqual(created.get('p1b25').bg_color, '#1E252E');
    assert.strictEqual(created.get('p1b86').text, 'Televize');
    assert.strictEqual(created.get('p1b87').text, 'Hlavice');
    assert.strictEqual(created.get('p1b107').text, '20,5 °C, cíl 21');
    assert.strictEqual(created.get('p1b88').text, 'Teploměr');
    assert.strictEqual(created.get('p1b108').text, '22,4 °C • 48 %');
    // tiles are plain objects with centred labels inside (a button would stack them by itself)
    assert.strictEqual(created.get('p1b20').obj, 'obj');
    for (const id of [60, 80, 100]) {
      const o = created.get(`p1b${id}`);
      assert.strictEqual(o.parentid, 20);
      assert.strictEqual(o.align, 'center', `p1b${id} centred`);
      assert.strictEqual(o.click, 0);
    }
    // the same rows on every tile of a page
    for (let i = 1; i < 9; i++) {
      assert.strictEqual(created.get(`p1b${60 + i}`).y, created.get('p1b60').y, 'icons in one row');
    }
    assert(!created.has('p1b29'));
    // page 2: socket, the same light again, a window contact
    assert.deepStrictEqual([0, 1, 2].map(i => created.get(`p2b${80 + i}`).text), ['Lednice zásuvka', 'Hlavní světlo', 'Okno kuchyň']);
    // all lights, LINE, volume - / +, mute
    assert.strictEqual(created.get('p2b83').text, 'Všechna světla');
    assert.strictEqual(created.get('p2b103').text, 'Svítí 1 z 4', 'each light counted once');
    assert.strictEqual(created.get('p2b84').text, 'LINE');
    assert.strictEqual(created.get('p2b85').text, 'Hlasitost');
    assert.strictEqual(created.get('p2b105').text, '35 %');
    assert.strictEqual(created.get('p2b145').parentid, 25);
    assert.strictEqual(created.get('p2b165').parentid, 25);
    assert.strictEqual(created.get('p2b86').text, 'Ztlumit');
    assert.strictEqual(created.get('p2b106').text, '35 %', 'the mute tile shows the level');
    assert.strictEqual(created.get('p2b101').text, '60 %');
    assert.strictEqual(created.get('p2b102').text, 'Zavřeno');
    // radio page (5): presets without numbers, preset 2 active, speaker controls, back button
    assert.strictEqual(created.get('p5b21').text, 'Hitrádio Milénium');
    assert.strictEqual(created.get('p5b21').bg_color, '#3D8BFD');
    assert.strictEqual(created.get('p5b20').bg_color, '#1E252E');
    assert(created.has('p5b5') && created.has('p5b40') && created.has('p5b41') && created.has('p5b44'));
    assert.strictEqual(created.get('p5b43').text, 'Hlasitost 35 %');
    assert.strictEqual(created.get('p5b3').text, 'Hitrádio Milénium');
    assert.strictEqual(created.get('p5b4').text, 'Hraje');
    // input button next to the now-playing card
    assert.strictEqual(created.get('p5b6').text, 'Wi-Fi');
    assert.strictEqual(created.get('p5b6').x + created.get('p5b6').w, 468);
    assert(created.get('p5b1').x + created.get('p5b1').w <= created.get('p5b6').x, 'card leaves room for the input button');
    // dimmer (6) and thermostat (7) pages exist
    assert(created.has('p6b4') && created.has('p7b5') && created.has('p7b6'));
    // tabs with the page names
    assert.strictEqual(created.get('p0b11').text, 'Hlavní');
    assert.strictEqual(created.get('p0b12').text, 'Ostatní');
    assert.deepStrictEqual(created.get('p0b12').action, { up: 'page 2' });
    assert(!created.has('p0b13'));
    assert(msgs.some(m => m.cmd === 'page' && m.payload === '1'), 'shows page 1');
  });

  await step('tap on a light toggles it in Homey and recolours the tile at once', async () => {
    const mark = k.mark();
    access.calls.length = 0;
    k.event('p1b20', 'down');
    k.event('p1b20', 'up');
    await waitFor(() => access.calls.length, 2000, 'setCapability');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'k4', cap: 'onoff', value: true });
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 100 && o.text === 'Zap'), 2000, 'state text');
    const tile = k.objects(mark).find(o => o.page === 1 && o.id === 20 && o.bg_color);
    assert.strictEqual(tile.bg_color, '#F2B33D');
  });

  await step('light switched elsewhere in Homey updates the panel', async () => {
    await sleep(30);
    const mark = k.mark();
    access.trigger('k2', 'onoff', true);
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 21 && o.bg_color === '#F2B33D'), 2000, 'tile update');
  });

  await step('failed switch puts the tile back', async () => {
    const mark = k.mark();
    access.failNext = new Error('Zařízení nedostupné');
    k.event('p1b23', 'up');
    await waitFor(() => k.objects(mark).filter(o => o.page === 1 && o.id === 23 && o.bg_color).length >= 2, 2000, 'revert');
    const tiles = k.objects(mark).filter(o => o.page === 1 && o.id === 23 && o.bg_color);
    assert.strictEqual(tiles[0].bg_color, '#F2B33D');
    assert.strictEqual(tiles[tiles.length - 1].bg_color, '#1E252E');
  });

  await step('holding a dimmable light opens the dimmer; the light updates on both pages', async () => {
    let mark = k.mark();
    k.event('p1b22', 'down');
    k.event('p1b22', 'long');
    k.event('p1b22', 'release');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '6'), 2000, 'page 6');
    const objs = k.objects(mark);
    assert(objs.find(o => o.page === 6 && o.id === 2 && o.text === 'Světlo linka'));
    assert(objs.find(o => o.page === 6 && o.id === 4 && o.val === 60 && o.hidden === false));
    assert(!access.calls.find(c => c.deviceId === 'k1'), 'holding must not toggle');
    mark = k.mark();
    access.calls.length = 0;
    k.event('p6b4', 'down', 60);
    k.event('p6b4', 'changed', 41);
    k.event('p6b4', 'up', 40);
    await waitFor(() => access.calls.find(c => c.cap === 'dim'), 2000, 'dim');
    assert.deepStrictEqual(access.calls.find(c => c.cap === 'dim'), { deviceId: 'k1', cap: 'dim', value: 0.4 });
    await waitFor(() => k.objects(mark).find(o => o.page === 6 && o.id === 3 && o.text === '41 %'), 2000, 'percent');
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 102 && o.text === '40 %'), 2000, 'tile percent');
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 101 && o.text === '40 %'), 2000, 'same light on page 2');
  });

  await step('dimmer on/off button and back button', async () => {
    access.calls.length = 0;
    k.event('p6b5', 'up');
    await waitFor(() => access.calls.length, 2000, 'onoff');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'k1', cap: 'onoff', value: false });
    const mark = k.mark();
    k.event('p6b1', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');
  });

  await step('holding a light that cannot dim shows the page without slider', async () => {
    const mark = k.mark();
    k.event('p1b21', 'long');
    await waitFor(() => k.objects(mark).find(o => o.page === 6 && o.id === 4), 2000, 'dimmer');
    assert.strictEqual(k.objects(mark).find(o => o.page === 6 && o.id === 4).hidden, true);
    k.event('p6b1', 'up');
    await sleep(50);
  });

  await step('all-lights button: some on -> all off, then all on (sockets stay)', async () => {
    await sleep(30);
    access.calls.length = 0;
    k.event('p0b4', 'up');
    await waitFor(() => access.calls.length >= 1, 2000, 'all off');
    await sleep(50);
    assert(access.calls.every(c => c.cap === 'onoff' && c.value === false));
    ['k1', 'k2', 'k3', 'k4'].forEach(id => assert.strictEqual(access.devices()[id].capabilitiesObj.onoff.value, false, id));
    assert(!access.calls.find(c => c.deviceId === 'k5'), 'the fridge socket is not a light');
    access.calls.length = 0;
    k.event('p0b4', 'up');
    await waitFor(() => access.calls.length === 4, 2000, 'all on');
    assert(access.calls.every(c => c.value === true));
  });

  await step('page change from the plate moves the tab highlight', async () => {
    let mark = k.mark();
    k.state('page', '2');
    await waitFor(() => k.objects(mark).find(o => o.page === 0 && o.id === 15 && o.x === 300), 2000, 'tab');
    assert(k.objects(mark).find(o => o.page === 0 && o.id === 12 && o.text_color === '#F2B33D'));
    mark = k.mark();
    k.event('p0b11', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 0 && o.id === 15 && o.x === 60), 2000, 'tab 1');
  });

  await step('radio tile opens the radio page, the tab stays on its page', async () => {
    const mark = k.mark();
    k.event('p1b24', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '5'), 2000, 'page 5');
    assert(k.objects(mark).find(o => o.page === 0 && o.id === 11 && o.text_color === '#F2B33D'));
  });

  await step('preset on the radio page plays it; the radio and preset tiles follow', async () => {
    const mark = k.mark();
    access.calls.length = 0;
    k.event('p5b22', 'up');
    await waitFor(() => access.calls.length, 2000, 'preset');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_preset', value: '3' });
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 3 && o.text === 'Český rozhlas Dvojka'), 2000, 'preset title');
    const objs = k.objects(mark);
    assert(objs.find(o => o.page === 5 && o.id === 22 && o.bg_color === '#3D8BFD'));
    assert(objs.find(o => o.page === 5 && o.id === 21 && o.bg_color === '#1E252E'));
    assert(objs.find(o => o.page === 1 && o.id === 25 && o.bg_color === '#3D8BFD'), 'preset tile lights up');
    assert(objs.find(o => o.page === 1 && o.id === 104 && o.text === 'Český rozhlas Dvojka'), 'radio tile shows the station');
  });

  await step('volume buttons change volume_set in 5 % steps, holding repeats', async () => {
    await sleep(30);
    access.calls.length = 0;
    k.event('p5b44', 'up');
    await waitFor(() => access.calls.length, 2000, 'vol+');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kspeaker', cap: 'volume_set', value: 0.4 });
    await sleep(30);
    k.event('p5b41', 'long');
    k.event('p5b41', 'hold');
    await waitFor(() => access.calls.length >= 3, 2000, 'vol hold');
    assert.strictEqual(access.calls[2].value, 0.34);
  });

  await step('play/pause button toggles speaker_playing', async () => {
    access.calls.length = 0;
    const mark = k.mark();
    k.event('p5b40', 'up');
    await waitFor(() => access.calls.length, 2000, 'pause');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kspeaker', cap: 'speaker_playing', value: false });
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 4 && o.text === 'Pozastaveno'), 2000, 'paused text');
    assert(k.objects(mark).find(o => o.page === 1 && o.id === 24 && o.bg_color === '#1E252E'), 'radio tile no longer blue');
  });

  await step('track info from the speaker shows on the radio page', async () => {
    const mark = k.mark();
    access.trigger('kspeaker', 'speaker_playing', true);
    access.trigger('kspeaker', 'speaker_track', 'Holky z naší školky');
    access.trigger('kspeaker', 'speaker_artist', 'Sestry Allanovy 🎵');
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 4 && o.text === 'Sestry Allanovy'), 2000, 'artist');
    assert(k.objects(mark).find(o => o.page === 5 && o.id === 3 && o.text === 'Holky z naší školky'));
  });

  await step('input button switches the radio to LINE and back; presets stop being active on LINE', async () => {
    let mark = k.mark();
    access.calls.length = 0;
    k.event('p5b6', 'up');
    await waitFor(() => access.calls.length, 2000, 'input');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_source', value: 'line-in' });
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 6 && o.text === 'LINE'), 2000, 'button text');
    let objs = k.objects(mark);
    assert(objs.find(o => o.page === 5 && o.id === 3 && o.text === 'LINE'), 'now playing says LINE');
    assert(objs.find(o => o.page === 5 && o.id === 22 && o.bg_color === '#1E252E'), 'no preset active on LINE');
    assert(objs.find(o => o.page === 1 && o.id === 104 && o.text === ''), 'radio tile: nothing of its own plays');
    assert(objs.find(o => o.page === 1 && o.id === 24 && o.bg_color === '#1E252E'), 'radio tile dark while LINE plays');
    assert(objs.find(o => o.page === 1 && o.id === 25 && o.bg_color === '#1E252E'), 'preset tile not active');
    // LINE IN fed by the central radio: Arylic Plus passes on what it plays
    mark = k.mark();
    access.trigger('kspeaker', 'speaker_track', 'Evropa 2 - Flashback');
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 3 && o.text === 'Evropa 2 - Flashback'), 2000, 'central radio song');
    access.trigger('kspeaker', 'speaker_track', 'Holky z naší školky');
    // changed elsewhere (4STREAM, remote): back to Wi-Fi
    mark = k.mark();
    access.trigger('kradio', 'arylic_source', 'wifi');
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 6 && o.text === 'Wi-Fi'), 2000, 'wifi again');
    objs = k.objects(mark);
    assert(objs.find(o => o.page === 5 && o.id === 22 && o.bg_color === '#3D8BFD'), 'preset active again');
    // a failed switch puts the button back
    mark = k.mark();
    access.failNext = new Error('Zařízení nedostupné');
    k.event('p5b6', 'up');
    await waitFor(() => k.objects(mark).filter(o => o.page === 5 && o.id === 6 && o.text).length >= 2, 2000, 'revert');
    const texts = k.objects(mark).filter(o => o.page === 5 && o.id === 6 && o.text).map(o => o.text);
    assert.deepStrictEqual([texts[0], texts[texts.length - 1]], ['LINE', 'Wi-Fi']);
  });

  await step('back from the radio page returns to the page it was opened from', async () => {
    const mark = k.mark();
    k.event('p5b5', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');
  });

  await step('preset tile plays its preset', async () => {
    access.calls.length = 0;
    k.event('p1b25', 'up');
    await waitFor(() => access.calls.length, 2000, 'preset tile');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_preset', value: '3' });
  });

  await step('flow button fires the flow card and lights up for a moment', async () => {
    const mark = k.mark();
    k.event('p1b26', 'up');
    await waitFor(() => pressed.length, 2000, 'button');
    assert.deepStrictEqual(pressed[0], { node: 'kuchyn', id: 'btv', name: 'Televize', panel: 'Panel kuchyn' });
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 26 && o.bg_color === '#3D8BFD'), 2000, 'flash');
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 26 && o.bg_color === '#1E252E'), 2000, 'flash ends');
    assert.deepStrictEqual(manager.buttonList(), [{ id: 'btv', name: 'Televize', description: 'Panel kuchyn · Hlavní', node: 'kuchyn' }]);
  });

  await step('thermostat tile opens the thermostat; + / - waits and sends one value', async () => {
    let mark = k.mark();
    k.event('p1b27', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '7'), 2000, 'page 7');
    let objs = k.objects(mark);
    assert(objs.find(o => o.page === 7 && o.id === 2 && o.text === 'Hlavice'));
    assert(objs.find(o => o.page === 7 && o.id === 3 && o.text === 'V místnosti 20,5 °C'));
    assert(objs.find(o => o.page === 7 && o.id === 4 && o.text === '21 °C'));
    mark = k.mark();
    access.calls.length = 0;
    k.event('p7b6', 'up');
    k.event('p7b6', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 7 && o.id === 4 && o.text === '22 °C'), 2000, 'target shown');
    assert.strictEqual(access.calls.length, 0, 'not sent yet');
    await waitFor(() => access.calls.length, 2000, 'target sent');
    await sleep(100);
    assert.deepStrictEqual(access.calls, [{ deviceId: 'kthermo', cap: 'target_temperature', value: 22 }]);
    // the room warms up
    mark = k.mark();
    access.trigger('kthermo', 'measure_temperature', 21);
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 107 && o.text === '21 °C, cíl 22'), 2000, 'tile temperature');
    assert(k.objects(mark).find(o => o.page === 7 && o.id === 3 && o.text === 'V místnosti 21 °C'));
    // never above the maximum of the valve (28 °C)
    for (let i = 0; i < 20; i++) k.event('p7b6', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 7 && o.id === 4 && o.text === '28 °C'), 2000, 'max');
    assert(!k.objects(mark).find(o => o.page === 7 && o.id === 4 && o.text === '28,5 °C'));
    mark = k.mark();
    k.event('p7b1', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');
    await waitFor(() => access.calls.find(c => c.value === 28), 2000, 'max sent');
  });

  await step('sensor values update on their tiles', async () => {
    const mark = k.mark();
    access.trigger('ksensor', 'measure_temperature', 23.04);
    access.trigger('okno', 'alarm_contact', true);
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 108 && o.text === '23,0 °C • 48 %'), 2000, 'temperature');
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 102 && o.text === 'Otevřeno'), 2000, 'window');
    access.calls.length = 0;
    k.event('p1b28', 'up');
    await sleep(100);
    assert.strictEqual(access.calls.length, 0, 'a sensor tile does nothing');
  });

  await step('page 2: LINE tile, volume - / +, mute, all-lights tile', async () => {
    k.state('page', '2');
    await sleep(50);
    // LINE on, again back to Wi-Fi
    let mark = k.mark();
    access.calls.length = 0;
    k.event('p2b24', 'up');
    await waitFor(() => access.calls.length, 2000, 'line');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_source', value: 'line-in' });
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 24 && o.bg_color === '#3D8BFD'), 2000, 'LINE active');
    access.calls.length = 0;
    k.event('p2b24', 'up');
    await waitFor(() => access.calls.length, 2000, 'wifi');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_source', value: 'wifi' });
    // volume
    const vol = access.devices().kspeaker.capabilitiesObj.volume_set.value;
    access.calls.length = 0;
    mark = k.mark();
    k.event('p2b165', 'up');
    await waitFor(() => access.calls.length, 2000, 'vol+');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kspeaker', cap: 'volume_set', value: Math.round((vol + 0.05) * 100) / 100 });
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 105 && o.text === `${Math.round((vol + 0.05) * 100)} %`), 2000, 'vol text');
    k.event('p2b145', 'long');
    await waitFor(() => access.calls.length >= 2, 2000, 'vol- hold');
    assert.strictEqual(access.calls[1].value, Math.round((vol + 0.02) * 100) / 100);
    // mute
    access.calls.length = 0;
    mark = k.mark();
    k.event('p2b26', 'up');
    await waitFor(() => access.calls.length, 2000, 'mute');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kspeaker', cap: 'volume_mute', value: true });
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 26 && o.bg_color === '#F25C54'), 2000, 'muted red');
    assert(k.objects(mark).find(o => o.page === 2 && o.id === 105 && o.text === 'Ztlumeno'), 'volume tile says muted');
    mark = k.mark();
    access.trigger('kspeaker', 'volume_mute', false);
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 106 && /^\d+ %$/.test(o.text)), 2000, 'unmuted elsewhere');
    // all lights: some on -> all off; the counter follows
    access.calls.length = 0;
    mark = k.mark();
    k.event('p2b23', 'up');
    await waitFor(() => access.calls.length, 2000, 'all lights');
    await sleep(50);
    assert(access.calls.every(c => c.cap === 'onoff' && c.value === false && ['k1', 'k2', 'k3', 'k4'].includes(c.deviceId)), JSON.stringify(access.calls));
    assert(k.objects(mark).find(o => o.page === 2 && o.id === 103 && o.text === 'Zhasnuto'));
    assert(k.objects(mark).find(o => o.page === 0 && o.id === 4), 'header button follows');
  });

  await step('screen saver while dimmed (clock, date, temperature); touch returns; after a long pause page 1', async () => {
    k.state('page', '2');
    await sleep(50);
    let mark = k.mark();
    k.state('idle', 'short');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '8'), 2000, 'saver page');
    let objs = k.objects(mark);
    assert(objs.some(o => o.page === 0 && o.id === 2 && o.hidden === true), 'title hidden');
    assert(objs.some(o => o.page === 0 && o.id === 11 && o.hidden === true), 'tabs hidden');
    assert(/^\d\d:\d\d$/.test(objs.find(o => o.page === 8 && o.id === 1).text), 'clock');
    assert(/^(pondělí|úterý|středa|čtvrtek|pátek|sobota|neděle) \d+\. [a-zř]+$/.test(objs.find(o => o.page === 8 && o.id === 2).text), 'Czech date');
    // the first thermometer on the panel: the thermostat (no humidity), its value in the middle
    const temp = objs.filter(o => o.page === 8 && o.id === 4).pop();
    assert.strictEqual(temp.text, '21 °C', 'an earlier step set 21');
    assert.strictEqual(temp.x, 145);
    assert.strictEqual(objs.filter(o => o.page === 8 && o.id === 6).pop().hidden, true, 'no humidity');
    // a new value shows on the saver
    mark = k.mark();
    access.trigger('kthermo', 'measure_temperature', 22.4);
    await waitFor(() => k.objects(mark).some(o => o.page === 8 && o.id === 4 && o.text === '22,4 °C'), 2000, 'new temperature');
    // touched: back to page 2 with the header
    mark = k.mark();
    k.state('idle', 'off');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '2'), 2000, 'back to page 2');
    assert(k.objects(mark).some(o => o.page === 0 && o.id === 2 && o.hidden === false), 'title back');
    // dimmed, then off: woken on page 1
    mark = k.mark();
    k.state('idle', 'short');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '8'), 2000, 'saver again');
    k.state('idle', 'long');
    await sleep(100);
    // settings saved while dimmed: the redraw goes back to the saver, not to a bright page
    mark = k.mark();
    await manager.controller('kuchyn').refresh({ force: true });
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 2000, 'redraw');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page'), 2000, 'page after redraw');
    assert.deepStrictEqual(k.since(mark).filter(m => m.cmd === 'page').map(m => m.payload), ['8'], 'saver after the redraw');
    assert(k.objects(mark).some(o => o.page === 0 && o.id === 2 && o.hidden === true), 'header hidden again');
    mark = k.mark();
    k.state('idle', 'off');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'page 1');
    // awake: a redraw shows the page as before
    mark = k.mark();
    await manager.controller('kuchyn').refresh({ force: true });
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page'), 2000, 'page after redraw');
    assert.deepStrictEqual(k.since(mark).filter(m => m.cmd === 'page').map(m => m.payload), ['1']);
  });

  await step('without the screen saver a long pause still returns to page 1', async () => {
    const before = manager.getConfig('kuchyn');
    await manager.setConfig('kuchyn', { ...before, saverId: 'none' });
    await waitFor(() => k.received.slice(-30).find(m => m.cmd === 'page'), 2000, 'redraw');
    await sleep(100);
    assert(!k.lastDrawing().msgs.some(m => m.cmd === 'jsonl' && m.payload.includes('"page":8')), 'no saver page drawn');
    k.state('page', '2');
    await sleep(50);
    const mark = k.mark();
    k.state('idle', 'short');
    k.state('idle', 'long');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'page 1');
    assert(!k.since(mark).find(m => m.cmd === 'page' && m.payload === '8'));
    await manager.setConfig('kuchyn', before);
    await sleep(200);
  });

  await step('changed presets in Homey redraw the panel', async () => {
    const mark = k.mark();
    access.devices().kradio.capabilitiesObj.arylic_preset.values.push({ id: '5', title: { en: '5 · Kiss' } });
    access.emit('changed', 'kradio');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw');
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 24 && o.text === 'Kiss'), 2000, 'new preset');
    const { msgs } = k.lastDrawing();
    validateDrawing(msgs);
    dumpPreview('kuchyn', msgs);
  });

  await step('unrelated device change does not redraw and keeps the subscriptions', async () => {
    const mark = k.mark();
    const before = new Set(Object.values(access.listeners).flatMap(s => [...s]));
    access.emit('changed', 'w1');
    await sleep(1800);
    assert(!k.since(mark).find(m => m.cmd === 'clearpage'));
    const after = new Set(Object.values(access.listeners).flatMap(s => [...s]));
    assert.strictEqual(after.size, before.size);
    for (const l of after) assert(before.has(l), 'listener was replaced');
  });

  await step('changes of devices no panel uses are ignored', async () => {
    access.add({ id: 's1', name: 'Teploměr', zone: 'kitchen', class: 'sensor', capabilities: ['measure_temperature'], capabilitiesObj: {} });
    let refreshed = 0;
    const orig = manager.refreshAll.bind(manager);
    manager.refreshAll = async () => { refreshed++; return orig(); };
    access.emit('changed', 's1');
    await sleep(1700);
    assert.strictEqual(refreshed, 0);
    access.emit('changed', 'k1');
    await sleep(1700);
    assert.strictEqual(refreshed, 1);
    manager.refreshAll = orig;
  });

  await step('panel goes offline and comes back with a fresh drawing', async () => {
    await k.end();
    await waitFor(() => devices.kuchyn.online === false, 2000, 'offline');
    const k2 = new FakePlate('kuchyn', password);
    await k2.connect();
    await waitFor(() => k2.received.find(m => m.cmd === 'page'), 2000, 'redraw after reconnect');
    assert.strictEqual(devices.kuchyn.online, true);
    validateDrawing(k2.lastDrawing().msgs);
    await k2.end();
  });

  await step('WC: room taken from the Homey zone of the panel; one light, no radio -> no tab bar, one big tile', async () => {
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const { msgs } = w.lastDrawing();
    const created = validateDrawing(msgs);
    dumpPreview('wc', msgs);
    assert.strictEqual(created.get('p0b2').text, 'WC');
    assert(!created.has('p0b11') && !created.has('p0b4') && !created.has('p5b20') && !created.has('p1b21'), 'no radio in the WC: one tile');
    const t = created.get('p1b20');
    assert.strictEqual(t.w, 456);
    assert(t.h > 350);
    await w.end();
  });

  await step('Koupelna: radio switched off in the settings', async () => {
    const b = new FakePlate('koupelna', password);
    await b.connect();
    await waitFor(() => b.received.find(m => m.cmd === 'page'), 2000, 'page');
    const { msgs } = b.lastDrawing();
    const created = validateDrawing(msgs);
    dumpPreview('koupelna', msgs);
    assert.deepStrictEqual([created.get('p1b80').text, created.get('p1b81').text], ['Strop', 'Zrcadlo']);
    assert(!created.has('p5b20'));
    await b.end();
  });

  await step('Obývák: 9 lights in a 3x3 grid, a radio page with one big radio tile, power button', async () => {
    const o = new FakePlate('obyvak', password);
    await o.connect();
    await waitFor(() => o.received.find(m => m.cmd === 'page'), 2000, 'page');
    const { msgs } = o.lastDrawing();
    const created = validateDrawing(msgs);
    dumpPreview('obyvak', msgs);
    assert.strictEqual(created.get('p0b2').text, 'Obývák');
    for (let i = 0; i < 9; i++) assert(created.has(`p1b${20 + i}`), `tile ${i}`);
    assert.strictEqual(created.get('p1b20').w, 145);
    assert.strictEqual(created.get('p2b20').w, 456, 'radio tile fills the page');
    assert.strictEqual(created.get('p2b80').text, 'Rádia');
    assert.strictEqual(created.get('p2b100').text, 'Vyp', 'radio is off');
    for (let i = 0; i < 9; i++) assert(created.has(`p5b${20 + i}`), `preset ${i}`);
    assert(created.has('p5b40') && !created.has('p5b41'), 'power button only, no volume');
    assert.strictEqual(created.get('p5b4').text, 'Vypnuto');
    o.state('page', '2'); // the user swiped to the radio tab
    await sleep(50);
    o.event('p2b20', 'up');
    await waitFor(() => o.received.find(m => m.cmd === 'page' && m.payload === '5'), 2000, 'radio page');
    access.calls.length = 0;
    o.event('p5b24', 'up');
    await waitFor(() => access.calls.length >= 2, 2000, 'power on + preset');
    assert.deepStrictEqual(access.calls.slice(0, 2), [
      { deviceId: 'cradio', cap: 'onoff', value: true },
      { deviceId: 'cradio', cap: 'arylic_preset', value: '5' },
    ]);
    const mark = o.mark();
    o.event('p5b5', 'up');
    await waitFor(() => o.since(mark).find(m => m.cmd === 'page' && m.payload === '2'), 2000, 'back to the radio tab');
    await o.end();
  });

  await step('identify shows a message box, backlight command is JSON', async () => {
    const k3 = new FakePlate('kuchyn', password);
    await k3.connect();
    await waitFor(() => k3.received.find(m => m.cmd === 'page'), 2000, 'page');
    const mark = k3.mark();
    assert.strictEqual(await manager.controller('kuchyn').identify('Toto je Panel kuchyn'), true);
    await manager.setBrightness('kuchyn', 50);
    await waitFor(() => k3.since(mark).find(m => m.cmd === 'backlight'), 2000, 'backlight');
    const box = k3.objects(mark).find(x => x.obj === 'msgbox');
    assert.strictEqual(box.text, 'Toto je Panel kuchyn');
    assert.deepStrictEqual(JSON.parse(k3.since(mark).find(m => m.cmd === 'backlight').payload), { state: 'on', brightness: 128 });
    k3.state('backlight', '{"state":"off","brightness":40}');
    await waitFor(() => devices.kuchyn.backlight, 2000, 'backlight state');
    assert.deepStrictEqual(devices.kuchyn.backlight, { state: 'off', brightness: 40 });
    await manager.setBrightness('kuchyn', 100);
    await k3.end();
  });

  await step('unknown plate shows up for pairing; settings page data', async () => {
    const x = new FakePlate('chodba', password);
    await x.connect();
    await waitFor(() => manager.unpairedPlates().length, 2000, 'unpaired');
    assert.deepStrictEqual(manager.unpairedPlates().map(p => p.node), ['chodba']);
    const s = manager.settingsState('192.168.0.50');
    assert.strictEqual(s.broker.address, '192.168.0.50');
    assert.strictEqual(s.broker.username, 'panel');
    assert.strictEqual(s.panels.length, 4);
    const kp = s.panels.find(p => p.node === 'kuchyn');
    assert.strictEqual(kp.resolved.radio, 'Kuchyň rádio presety');
    assert.strictEqual(kp.resolved.speaker, 'Kuchyň rádio');
    assert.deepStrictEqual(s.radios.map(r => r.id), ['cradio', 'kradio']);
    // picker: the room's devices by kind (lights, switches, thermostats, sensors), then the rest of the house by room;
    // never panels, radios, speakers; plus the presets of the radio the panel would use
    const kz = manager.zoneLights('kitchen', false, 'kuchyn');
    assert.strictEqual(kz.zone, 'Kuchyň');
    assert.strictEqual(kz.max, 12);
    assert.strictEqual(kz.maxPages, 4);
    assert(kz.icons.find(i => i.id === 'television' && i.name === 'Televize'));
    const ids = kz.devices.map(d => d.id);
    assert.deepStrictEqual(ids.slice(0, 8), ['k2', 'k1', 'k4', 'k5', 'kthermo', 'ksensor', 'okno', 's1']);
    assert.deepStrictEqual(kz.devices.slice(0, 8).map(d => d.kind), ['light', 'light', 'light', 'switch', 'thermostat', 'sensor', 'sensor', 'sensor']);
    assert(kz.devices.slice(0, 8).every(d => d.inRoom) && !kz.devices[8].inRoom);
    for (const no of ['pkuchyn', 'pwc', 'kradio', 'kspeaker', 'cradio']) assert(!ids.includes(no), `${no} is not offered`);
    assert.deepStrictEqual(kz.devices.filter(d => !d.inRoom).map(d => d.zone).filter((z, i, a) => a.indexOf(z) === i),
      ['Koupelna', 'Obývací pokoj', 'Ostrůvek', 'WC'], 'other rooms alphabetically');
    assert.strictEqual(manager.zoneLights('kitchen', true, 'kuchyn').devices.filter(d => d.inRoom).length, 9, 'with the island');
    assert.strictEqual(kz.radio.name, 'Kuchyň rádio presety');
    assert.deepStrictEqual(kz.radio.presets.map(p => p.id), ['1', '2', '3', '4', '5']);
    assert.strictEqual(manager.zoneLights('kitchen', false, 'kuchyn', 'cradio').radio.presets.length, 9, 'radio chosen on the page');
    assert.strictEqual(manager.zoneLights('kitchen', false, 'kuchyn', 'none').radio, null);
    assert.deepStrictEqual(kp.resolved.pages.map(p => p.name), ['Hlavní', 'Ostatní']);
    assert.strictEqual(kp.resolved.pages[0].tiles.length, 9);
    const wz = manager.zoneLights(null, true, 'wc');
    assert.strictEqual(wz.zone, 'WC');
    assert.deepStrictEqual(wz.devices.filter(d => d.inRoom).map(d => d.id), ['w1', 'w2', 'wpohyb']);
    assert.strictEqual(manager.zoneLights(null, true, 'chodba').zone, null);
    const wp = s.panels.find(p => p.node === 'wc');
    assert.strictEqual(wp.deviceZone, 'WC');
    assert.strictEqual(wp.resolved.zone, 'WC');
    assert.strictEqual(wp.resolved.zoneSource, 'device');
    assert.strictEqual(kp.resolved.zoneSource, 'settings');
    await x.end();
  });

  await step('removing a light and renaming the panel redraws with the new settings', async () => {
    const k4 = new FakePlate('kuchyn', password);
    await k4.connect();
    await waitFor(() => k4.received.find(m => m.cmd === 'page'), 2000, 'page');
    const mark = k4.mark();
    const pages = manager.getConfig('kuchyn').pages;
    pages[0].tiles = pages[0].tiles.filter(t => t.id !== 'k4');
    await manager.setConfig('kuchyn', { ...manager.getConfig('kuchyn'), pages, title: 'Kuchyně' });
    await waitFor(() => k4.since(mark).find(m => m.cmd === 'clearpage'), 2000, 'redraw');
    await waitFor(() => k4.since(mark).find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(k4.lastDrawing().msgs);
    assert.strictEqual(created.get('p0b2').text, 'Kuchyně');
    assert.strictEqual(created.get('p1b80').text, 'Strop');
    assert.strictEqual(created.get('p1b27').w, 145, 'eight tiles stay in the 3 x 3 grid');
    assert(!created.has('p1b28'));
    await k4.end();
  });

  await step('a switch (fan) and a light from another room, in the picked order', async () => {
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const mark = w.mark();
    await manager.setConfig('wc', { ...manager.getConfig('wc'), pages: [{ name: '', tiles: ['w2', 'w1', 'b2', 'w2', 'gone'].map(dev) }] });
    assert.deepStrictEqual(manager.getConfig('wc').pages, [{ name: 'Stránka 1', tiles: ['w2', 'w1', 'b2', 'gone'].map(dev) }], 'duplicates dropped');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'page'), 2000, 'redraw');
    const created = validateDrawing(w.lastDrawing().msgs);
    assert.deepStrictEqual([0, 1, 2].map(i => created.get(`p1b${80 + i}`).text), ['Ventilátor', 'Světlo', 'Koupelna zrcadlo']);
    assert(!created.has('p1b23'), 'a deleted device is skipped');
    access.calls.length = 0;
    w.event('p1b20', 'down');
    w.event('p1b20', 'up');
    await waitFor(() => access.calls.length, 2000, 'switch call');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'w2', cap: 'onoff', value: true });
    await w.end();
  });

  await step('panel moved to another zone in Homey takes that room name, keeps its lights', async () => {
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const mark = w.mark();
    access.devices().pwc.zone = 'bath';
    access.emit('changed', 'pwc');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(w.lastDrawing().msgs);
    assert.strictEqual(created.get('p0b2').text, 'Koupelna');
    assert.strictEqual(created.get('p1b80').text, 'WC ventilátor');
    access.devices().pwc.zone = 'wc';
    await w.end();
  });

  await step('panel without tiles says where to pick them', async () => {
    await manager.attachDevice('chodba', fakeDevice('Panel chodba'));
    const x = new FakePlate('chodba', password);
    await x.connect();
    await waitFor(() => x.received.find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(x.lastDrawing().msgs);
    assert(/Vyber dlaždice/.test(created.get('p1b19').text));
    await x.end();
    await manager.detachDevice('chodba');
  });

  await step('header and names are never cut short (Tomáš\'s kitchen: 9 lights, no radio)', async () => {
    const names = ['Skupina světel', 'Světlo kávovar', 'Světlo kuchyň', 'Světlo pod linkou', 'Světlo spíž',
      'Světlo šuplík', 'Světlo trouba', 'Světlo u konvice', 'Světlo u koření'];
    const lights = (list, on = () => false) => list.map((n, i) => ({ kind: 'light', key: `x${i}`, name: n, on: on(i), dim: null, dimmable: false }));
    const layout = new Layout({ title: 'Kuchyň', clock: '16:33', pages: [{ name: '', tiles: lights(names, i => i === 1) }] });
    const lines = layout.build();
    const msgs = [{ cmd: 'clearpage', payload: 'all', bytes: 9 }, { cmd: 'jsonl', payload: lines.map(o => JSON.stringify(o)).join('\n'), bytes: 0 }];
    const created = validateDrawing(msgs);
    const title = created.get('p0b2');
    assert.strictEqual(title.text, 'Kuchyň');
    assert.strictEqual(title.text_font, 32);
    assert.strictEqual(title.h, LINE[32]);
    assert(title.x + title.w <= created.get('p0b4').x, 'title stays left of the all-lights button');
    // in the 3 x 3 grid the names fit on one line, centred under the icon, all on the same row
    for (let i = 0; i < 9; i++) {
      const n = created.get(`p1b${80 + i}`);
      assert.strictEqual(n.h, LINE[16], `${names[i]}: one line`);
      assert.strictEqual(n.y, created.get('p1b80').y);
      assert.strictEqual(n.align, 'center');
      const st = created.get(`p1b${100 + i}`);
      assert(st.y >= n.y + n.h && st.y + st.h <= created.get(`p1b${20 + i}`).h, 'state under the name, inside the tile');
    }
    // a really long name gets two lines; a short one on that page sits in the middle of the box
    const longNames = [...names.slice(0, 8), 'Světlo nad kuchyňskou linkou'];
    const two = validateDrawing([{ cmd: 'clearpage', payload: 'all', bytes: 9 }, { cmd: 'jsonl', payload: new Layout({ title: 'Kuchyň', pages: [{ name: '', tiles: lights(longNames) }] }).build().map(o => JSON.stringify(o)).join('\n'), bytes: 0 }]);
    assert.strictEqual(two.get('p1b88').h, 2 * LINE[16]);
    assert.strictEqual(two.get('p1b80').h, LINE[16]);
    assert(two.get('p1b80').y > two.get('p1b88').y, 'one-line name centred in the two-line box');
    assert.strictEqual(two.get('p1b100').y, two.get('p1b108').y, 'states on one row');
    // with the tab bar the tiles are lower: a long name stays on one line (with dots) so the state fits
    const withRadio = new Layout({ title: 'Kuchyň', pages: [{ name: 'Světla', tiles: lights(longNames) }, { name: 'Rádio', tiles: [{ kind: 'radio', key: 'r', name: 'Rádio' }] }], radio: { presets: [{ id: '1', title: 'Evropa 2' }], current: null, power: true } });
    const created2 = validateDrawing([{ cmd: 'clearpage', payload: 'all', bytes: 9 }, { cmd: 'jsonl', payload: withRadio.build().map(o => JSON.stringify(o)).join('\n'), bytes: 0 }]);
    const tile = created2.get('p1b28');
    const name = created2.get('p1b88');
    const state = created2.get('p1b108');
    assert.strictEqual(name.h, LINE[16]);
    assert(state.y >= name.y + name.h && state.y + state.h <= tile.h, `state below the name inside the tile (${state.y}+${state.h} of ${tile.h})`);
    // tile colours: a red light is red when on, with readable text; a yellow one gets dark text
    const colored = new Layout({ title: 'T', pages: [{ name: '', tiles: [
      { kind: 'light', key: 'a', name: 'A', on: true, color: 'red' }, { kind: 'light', key: 'b', name: 'B', on: true, color: 'white' },
      { kind: 'light', key: 'c', name: 'C', on: false, color: 'green' }, { kind: 'button', key: 'd', name: 'D', icon: 'television', color: 'purple' },
    ] }] });
    const cobj = validateDrawing([{ cmd: 'clearpage', payload: 'all', bytes: 9 }, { cmd: 'jsonl', payload: colored.build().map(o => JSON.stringify(o)).join('\n'), bytes: 0 }]);
    assert.strictEqual(cobj.get('p1b20').bg_color, '#F25C54');
    assert.strictEqual(cobj.get('p1b21').bg_color, '#E6EAF0');
    assert.notStrictEqual(cobj.get('p1b81').text_color, '#FFFFFF', 'dark text on white');
    assert.strictEqual(cobj.get('p1b22').bg_color, '#1E252E', 'off stays dark');
    assert.strictEqual(cobj.get('p1b62').text_color, '#4CC38A', 'icon in the tile colour while off');
    assert.strictEqual(cobj.get('p1b63').text_color, '#A77BF3');
    // a long room name switches to the smaller font instead of dots
    const long = new Layout({ title: 'Kuchyň a jídelna u okna', pages: [{ name: '', tiles: lights(names.slice(0, 2)) }] });
    assert.strictEqual(long.build().find(o => o.page === 0 && o.id === 2).text_font, 24);
  });

  await step('Arylic Presety with its own player controls: it is the speaker too (not an Echo named Kuchyn); NET is Wi-Fi', async () => {
    const zones = { z: { id: 'z', name: 'Kuchyně', parent: null } };
    const ar = {
      id: 'ar', name: 'Kuchyně', zone: 'z', class: 'speaker', driverId: 'homey:app:cz.severa.arylicpresets:preset_player',
      capabilities: ['onoff', 'speaker_playing', 'volume_set', 'volume_mute', 'arylic_source', 'arylic_preset'],
      capabilitiesObj: {
        onoff: { value: true, setable: true }, speaker_playing: { value: true, setable: true },
        volume_set: { value: 0.54, setable: true }, volume_mute: { value: false, setable: true },
        arylic_source: { value: 'LINE-IN', setable: true, values: [{ id: 'NET', title: { en: 'Wi-Fi / network' } }, { id: 'LINE-IN', title: { en: 'LINE IN' } }, { id: 'BT', title: { en: 'Bluetooth' } }] },
        arylic_preset: { value: '1', setable: true, values: [{ id: '1', title: { en: '1 · Sunshine Live' } }, { id: '2', title: { en: '2 · Evropa 2' } }] },
      },
    };
    const echo = { id: 'echo', name: 'Kuchyn', zone: 'z', class: 'speaker', driverId: 'homey:app:com.amazon.alexa:alexa',
      capabilities: ['onoff', 'volume_set', 'speaker_playing'], capabilitiesObj: { volume_set: { value: 0.2, setable: true }, speaker_playing: { value: false, setable: true } } };
    const devs = { ar, echo };
    const cfg = { zoneId: 'z', pages: [{ name: 'Hudba', tiles: [{ type: 'source', source: 'LINE-IN' }, { type: 'preset', preset: '1' }, { type: 'volume' }, { type: 'mute', label: 'MUTE' }] }] };
    const b = M.resolvePanel(cfg, devs, zones, 'kuchyn');
    assert.strictEqual(b.radioId, 'ar');
    assert.strictEqual(b.speakerId, 'ar', 'the radio itself, not the Echo');
    assert.deepStrictEqual(b.pages[0].tiles.map(t => t.kind), ['source', 'preset', 'volume', 'mute']);
    assert.strictEqual(b.pages[0].tiles[3].name, 'MUTE');
    assert.strictEqual(M.networkSourceId(M.sourcesOf(ar)), 'NET');
    const draw = (source) => {
      const radio = { ...M.radioState(ar, {}), source };
      const pages = b.pages.map(p => ({ name: p.name, tiles: p.tiles.map(t => ({ ...t, key: `${t.kind}:${t.preset || t.source || ''}` })) }));
      const l = new Layout({ title: 'Kuchyně', pages, radio, speaker: M.speakerState(ar, {}) });
      return validateDrawing([{ cmd: 'clearpage', payload: 'all', bytes: 9 }, { cmd: 'jsonl', payload: l.build().map(o => JSON.stringify(o)).join('\n'), bytes: 0 }]);
    };
    let c = draw('LINE-IN');
    assert.strictEqual(c.get('p1b20').bg_color, '#3D8BFD', 'LINE active');
    assert.strictEqual(c.get('p1b21').bg_color, '#1E252E', 'no preset plays on LINE');
    assert.strictEqual(c.get('p1b102').text, '54 %');
    c = draw('NET');
    assert.strictEqual(c.get('p1b20').bg_color, '#1E252E');
    assert.strictEqual(c.get('p1b21').bg_color, '#3D8BFD', 'preset 1 plays on NET');
    // a radio without player controls: an Arylic speaker in the room, never an Echo
    const plain = { ...ar, capabilities: ['onoff', 'arylic_preset'] };
    assert.strictEqual(M.resolvePanel(cfg, { ar: plain, echo }, zones, 'kuchyn').speakerId, null, 'no Echo');
    const official = { ...echo, id: 'off', name: 'Kuchyně', driverId: 'homey:app:com.rakoit.stream:a31' };
    assert.strictEqual(M.resolvePanel(cfg, { ar: plain, echo, off: official }, zones, 'kuchyn').speakerId, 'off');
  });

  await step('very deep topics (the aedes crash bug) do not take the broker down', async () => {
    const deep = `hasp/x/${'a/'.repeat(20000)}b`;
    const evil = mqtt.connect(`mqtt://127.0.0.1:${PORT}`, {
      username: 'panel', password, clientId: 'evil', reconnectPeriod: 0,
      will: { topic: deep, payload: 'x' },
    });
    await new Promise((resolve, reject) => { evil.once('connect', resolve); evil.once('error', reject); });
    evil.publish(deep, 'x');
    evil.subscribe(`${'+/'.repeat(20000)}#`);
    await sleep(300);
    evil.stream.destroy(); // ungraceful disconnect fires the will
    await sleep(300);
    assert(broker.running, 'broker still running');
    const p = new FakePlate('kuchyn', password);
    await p.connect();
    await waitFor(() => p.received.find(m => m.cmd === 'page'), 2000, 'panel still served');
    await p.end();
  });

  await step('port in use gives a clear message', async () => {
    const other = new PanelBroker();
    await assert.rejects(() => other.start({ port: PORT, username: 'a', password: 'b' }));
    assert(/používá jiná aplikace/.test(other.lastError));
  });

  await step('groups: one tile for several lights, 100 % mode, light page with colours; all off in the room', async () => {
    const before = manager.getConfig('obyvak');
    await manager.setConfig('obyvak', {
      ...before,
      pages: [{
        name: 'Světla',
        tiles: [
          { type: 'group', id: 'glustr', name: 'Lustr', ids: ['l1', 'l3', 'l5'] },
          { type: 'group', id: 'gvse', name: 'Světla 100 %', ids: ['l1', 'l3', 'l5', 'l9'], mode: 'full' },
          { type: 'group', id: 'gdek', name: 'Dekorace', ids: ['l2', 'l4', 'gone'], color: 'purple' },
          { type: 'alloff' },
          dev('l7'),
          dev('l9'),
        ],
      }],
    });
    const o = new FakePlate('obyvak', password);
    await o.connect();
    await waitFor(() => o.received.find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(o.lastDrawing().msgs);
    dumpPreview('obyvak-skupiny', o.lastDrawing().msgs);
    assert.deepStrictEqual([0, 1, 2, 3, 4, 5].map(i => created.get(`p1b${80 + i}`).text), ['Lustr', 'Světla 100 %', 'Dekorace', 'Zhasnout vše', 'Okno vpravo', 'Vitrína']);
    // l1 on at 50 %, l3 and l5 off; l4 on (no dim); the device group and other rooms do not count
    assert.strictEqual(created.get('p1b100').text, '1 z 3 • 50 %');
    assert.strictEqual(created.get('p1b102').text, '1 z 2');
    assert.strictEqual(created.get('p1b22').bg_color, '#A77BF3', 'own colour when on');
    assert.strictEqual(created.get('p1b103').text, 'Svítí 3', 'l1, l4, l7');
    assert(created.has('p0b4'), 'header button for the lights and groups');
    assert(created.has('p6b10') && created.get('p6b10').hidden === true && created.has('p6b20'), 'colours on the light page');

    // tap the group: something is on -> all off; again -> all on
    access.calls.length = 0;
    o.event('p1b20', 'up');
    await waitFor(() => access.calls.length >= 1, 2000, 'group off');
    assert.deepStrictEqual(access.calls, [{ deviceId: 'l1', cap: 'onoff', value: false }]);
    await waitFor(() => o.objects().some(x => x.page === 1 && x.id === 100 && x.text === 'Vyp'), 2000, 'group shows Vyp');
    access.calls.length = 0;
    o.event('p1b20', 'up');
    await waitFor(() => access.calls.length >= 3, 2000, 'group on');
    assert.deepStrictEqual(access.calls.map(c => [c.deviceId, c.value]).sort(), [['l1', true], ['l3', true], ['l5', true]]);
    await sleep(50);

    // 100 % mode: everything on -> off; then on again at full brightness
    access.calls.length = 0;
    o.event('p1b21', 'up');
    await waitFor(() => access.calls.length >= 3, 2000, 'full group off');
    assert(access.calls.every(c => c.cap === 'onoff' && c.value === false));
    assert(!access.calls.find(c => c.deviceId === 'l9'), 'l9 was off already');
    await sleep(50);
    access.calls.length = 0;
    o.event('p1b21', 'up');
    await waitFor(() => access.calls.length >= 7, 2000, 'full group on');
    for (const id of ['l1', 'l3', 'l5', 'l9']) {
      assert(access.calls.find(c => c.deviceId === id && c.cap === 'onoff' && c.value === true), `${id} on`);
      assert(access.calls.find(c => c.deviceId === id && c.cap === 'dim' && c.value === 1), `${id} at 100 %`);
    }
    await sleep(50);

    // hold the group: the light page with colours and whites
    let mark = o.mark();
    o.event('p1b20', 'long');
    await waitFor(() => o.since(mark).find(m => m.cmd === 'page' && m.payload === '6'), 2000, 'light page');
    const lp = o.objects(mark).filter(x => x.page === 6);
    assert.strictEqual(lp.find(x => x.id === 2).text, 'Lustr');
    assert.strictEqual(lp.find(x => x.id === 3).text, '100 %');
    assert.strictEqual(lp.find(x => x.id === 10).hidden, false, 'colours shown');
    assert.strictEqual(lp.find(x => x.id === 18).hidden, false, 'whites shown');
    access.calls.length = 0;
    o.event('p6b15', 'up'); // blue
    await waitFor(() => access.calls.filter(c => c.cap === 'light_mode').length >= 2, 2000, 'colour');
    for (const id of ['l1', 'l3']) {
      assert(access.calls.find(c => c.deviceId === id && c.cap === 'light_hue' && c.value === 0.64));
      assert(access.calls.find(c => c.deviceId === id && c.cap === 'light_saturation' && c.value === 1));
      assert(access.calls.find(c => c.deviceId === id && c.cap === 'light_mode' && c.value === 'color'));
    }
    assert(!access.calls.find(c => c.deviceId === 'l5'), 'l5 has no colours');
    access.calls.length = 0;
    o.event('p6b18', 'up'); // warm white
    await waitFor(() => access.calls.filter(c => c.cap === 'light_mode').length >= 2, 2000, 'white');
    assert(access.calls.find(c => c.deviceId === 'l1' && c.cap === 'light_temperature' && c.value === 1));
    access.calls.length = 0;
    o.event('p6b4', 'changed', 30);
    o.event('p6b4', 'up', 30);
    await waitFor(() => access.calls.length >= 3, 2000, 'group dim');
    assert.deepStrictEqual(access.calls.map(c => [c.deviceId, c.cap, c.value]).sort(), [['l1', 'dim', 0.3], ['l3', 'dim', 0.3], ['l5', 'dim', 0.3]]);
    await waitFor(() => o.objects().some(x => x.page === 1 && x.id === 100 && x.text === '30 %'), 2000, 'tile shows 30 %');
    mark = o.mark();
    o.event('p6b1', 'up');
    await waitFor(() => o.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');

    // a colour-only strip on its own tile: the light page has colours, white means no saturation
    mark = o.mark();
    o.event('p1b25', 'long');
    await waitFor(() => o.since(mark).find(m => m.cmd === 'page' && m.payload === '6'), 2000, 'strip light page');
    assert.strictEqual(o.objects(mark).find(x => x.page === 6 && x.id === 10).hidden, false);
    access.calls.length = 0;
    o.event('p6b19', 'up');
    await waitFor(() => access.calls.find(c => c.cap === 'light_mode'), 2000, 'strip white');
    assert.deepStrictEqual(access.calls.slice(0, 2).map(c => [c.deviceId, c.cap, c.value]), [['l9', 'light_saturation', 0], ['l9', 'light_mode', 'color']]);
    mark = o.mark();
    o.event('p6b1', 'up');
    await waitFor(() => o.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');
    // a group without dimming or colours does not open the light page
    mark = o.mark();
    o.event('p1b22', 'long');
    await sleep(200);
    assert(!o.since(mark).find(m => m.cmd === 'page' && m.payload === '6'), `no light page for sockets: ${JSON.stringify(o.since(mark)).slice(0, 600)}`);

    // all off with an exception: l4 stays on
    const cfg = manager.getConfig('obyvak');
    cfg.pages[0].tiles[3] = { type: 'alloff', except: ['l4'] };
    await manager.setConfig('obyvak', cfg);
    assert.deepStrictEqual(manager.getConfig('obyvak').pages[0].tiles[3], { type: 'alloff', except: ['l4'] });
    await sleep(300);
    // all off: every light of the room that is on, not the group device
    access.calls.length = 0;
    o.event('p1b23', 'up');
    await waitFor(() => access.calls.length >= 5, 2000, 'all off');
    await sleep(50);
    assert(access.calls.every(c => c.cap === 'onoff' && c.value === false));
    assert.deepStrictEqual(access.calls.map(c => c.deviceId).sort(), ['l1', 'l3', 'l5', 'l7', 'l9'], 'l4 is left on');
    await waitFor(() => o.objects().some(x => x.page === 1 && x.id === 103 && x.text === 'Zhasnuto'), 2000, 'Zhasnuto');
    // a light switched on in Homey shows on the group and the all-off tile
    mark = o.mark();
    access.trigger('l3', 'onoff', true);
    await waitFor(() => o.objects(mark).some(x => x.page === 1 && x.id === 103 && x.text === 'Svítí 1'), 2000, 'Svítí 1');
    assert(o.objects(mark).some(x => x.page === 1 && x.id === 100 && x.text === '1 z 3 • 30 %'));
    // settings page data and the picker know groups and colours
    const sp = manager.settingsState('').panels.find(p => p.node === 'obyvak');
    assert.deepStrictEqual(sp.resolved.pages[0].tiles, ['Lustr', 'Světla 100 %', 'Dekorace', 'Zhasnout vše', 'Okno vpravo', 'Vitrína']);
    assert.strictEqual(manager.zoneLights('living', true, 'obyvak').devices.find(d => d.id === 'l1').color, true);
    await o.end();
    await manager.setConfig('obyvak', before);
  });

  await step('scenes (warm white 10 % / 100 %, again = off), a light relay shown as a fan switch', async () => {
    assert(M.isLight(access.devices().bpasek), 'a socket with colours is a light');
    const before = manager.getConfig('koupelna');
    const scene = (id, level) => ({ type: 'group', id, name: `Bílá ${level * 100} %`, mode: 'scene', level, white: 'warm', ids: ['bpasek'] });
    await manager.setConfig('koupelna', {
      ...before,
      pages: [{ name: 'WC', tiles: [dev('bpasek'), scene('s10', 0.1), scene('s100', 1), { ...dev('b1'), icon: 'fan' }] }],
    });
    assert.deepStrictEqual(manager.getConfig('koupelna').pages[0].tiles[1], { type: 'group', id: 's10', name: 'Bílá 10 %', ids: ['bpasek'], mode: 'scene', level: 0.1, white: 'warm' });
    const b = new FakePlate('koupelna', password);
    await b.connect();
    await waitFor(() => b.received.find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(b.lastDrawing().msgs);
    assert.deepStrictEqual([0, 1, 2, 3].map(i => created.get(`p1b${80 + i}`).text), ['Pásek vana', 'Bílá 10 %', 'Bílá 100 %', 'Strop']);
    assert.strictEqual(created.get('p1b101').text, '', 'scene not shown');
    assert.strictEqual(created.get('p1b63').text, ICON.fan, 'fan icon');
    assert.strictEqual(created.get('p1b103').text, 'Zap', 'b1 is on, shown as a switch');
    assert(!created.has('p0b4'), 'b1 is a switch now: one light only, no header button');
    // the scene: brightness first (switches on at that level), then the white
    access.calls.length = 0;
    b.event('p1b21', 'up');
    await waitFor(() => access.calls.find(c => c.cap === 'light_mode'), 2000, 'scene');
    assert.deepStrictEqual(access.calls.map(c => [c.cap, c.value]), [['dim', 0.1], ['light_temperature', 1], ['onoff', true], ['light_mode', 'temperature']]);
    await waitFor(() => b.objects().some(x => x.page === 1 && x.id === 101 && x.text === 'Svítí'), 2000, '10 % active');
    await sleep(50);
    const last = id => b.objects().filter(x => x.page === 1 && x.id === id && x.text !== undefined).pop().text;
    assert.strictEqual(last(102), '', '100 % is not active');
    assert.strictEqual(last(100), '10 %');
    // the other scene, then the same again: off
    access.calls.length = 0;
    b.event('p1b22', 'up');
    await waitFor(() => access.calls.length >= 2, 2000, '100 %');
    await sleep(50);
    assert.deepStrictEqual(access.calls.map(c => [c.cap, c.value]), [['dim', 1], ['light_temperature', 1], ['light_mode', 'temperature']]);
    assert.strictEqual(last(102), 'Svítí');
    assert.strictEqual(last(101), '');
    access.calls.length = 0;
    b.event('p1b22', 'up');
    await waitFor(() => access.calls.length, 2000, 'off');
    assert.deepStrictEqual(access.calls, [{ deviceId: 'bpasek', cap: 'onoff', value: false }]);
    // a colour picked on the light page ends the scene
    await sleep(50);
    b.event('p1b20', 'long');
    await waitFor(() => b.received.find(m => m.cmd === 'page' && m.payload === '6'), 2000, 'light page');
    b.event('p6b13', 'up');
    await waitFor(() => access.devices().bpasek.capabilitiesObj.light_mode.value === 'color', 2000, 'colour');
    await sleep(50);
    assert.strictEqual(last(101), '');
    // the fan switch does not open the light page
    const mark = b.mark();
    b.event('p6b1', 'up');
    await sleep(50);
    b.event('p1b23', 'long');
    await sleep(200);
    assert(!b.since(mark).find(m => m.cmd === 'page' && m.payload === '6'));
    await b.end();
    await manager.setConfig('koupelna', before);
  });

  await step('a colour scene (deep blue to violet at 30 %); one sensor as two tiles (temperature, humidity)', async () => {
    const before = manager.getConfig('koupelna');
    await manager.setConfig('koupelna', {
      ...before,
      pages: [{
        name: 'K',
        tiles: [
          { type: 'group', id: 'sv', name: 'Fialový pásek', mode: 'scene', level: 0.3, white: 'indigo', ids: ['bpasek'], color: 'purple' },
          { ...dev('ksensor'), caps: ['measure_temperature'], label: 'Teplota' },
          { ...dev('ksensor'), caps: ['measure_humidity'], label: 'Vlhkost' },
          { ...dev('ksensor'), caps: ['measure_humidity'] }, // the same again: dropped
        ],
      }],
    });
    assert.strictEqual(manager.getConfig('koupelna').pages[0].tiles.length, 3);
    assert.strictEqual(manager.getConfig('koupelna').pages[0].tiles[0].white, 'indigo');
    const b = new FakePlate('koupelna', password);
    await b.connect();
    await waitFor(() => b.received.find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(b.lastDrawing().msgs);
    assert.strictEqual(created.get('p1b101').text, '23,0 °C', 'an earlier step set 23.04');
    assert.strictEqual(created.get('p1b102').text, '48 %');
    assert.strictEqual(created.get('p1b62').text, ICON['water-percent']);
    // the scene sets the colour
    access.calls.length = 0;
    b.event('p1b20', 'up');
    await waitFor(() => access.calls.find(c => c.cap === 'light_mode'), 2000, 'colour scene');
    const calls = access.calls.map(c => [c.cap, c.value]);
    assert.deepStrictEqual(calls.filter(([c]) => c !== 'onoff'), [['dim', 0.3], ['light_hue', 0.71], ['light_saturation', 1], ['light_mode', 'color']]);
    const last = id => b.objects().filter(x => x.page === 1 && x.id === id && x.text !== undefined).pop().text;
    await sleep(50);
    assert.strictEqual(last(100), 'Svítí');
    // a sensor update changes both tiles of that sensor, each its own value
    const mark = b.mark();
    access.trigger('ksensor', 'measure_humidity', 61);
    await waitFor(() => b.objects(mark).some(x => x.page === 1 && x.id === 102 && x.text === '61 %'), 2000, 'humidity');
    await b.end();
    await manager.setConfig('koupelna', before);
  });

  await step('an Echo picked by hand: volume and play / pause (held: next track), no mute', async () => {
    const before = manager.getConfig('koupelna');
    assert.strictEqual(M.resolvePanel({ ...before, radioId: 'none' }, access.devices(), access.zones(), 'koupelna').speakerId, null, 'never automatic');
    await manager.setConfig('koupelna', { ...before, speakerId: 'becho', pages: [{ name: 'E', tiles: [{ type: 'play', label: 'Echo' }, { type: 'volume' }, { type: 'mute' }, { type: 'volup' }, { type: 'voldown' }] }] });
    const st = manager.settingsState('');
    assert(st.speakers.some(x => x.id === 'becho' && x.arylic === false), 'Echo offered by hand');
    assert.deepStrictEqual(st.panels.find(p => p.node === 'koupelna').resolved.pages[0].tiles, ['Echo', 'Hlasitost', 'Zesílit', 'Ztišit'], 'no mute on an Echo');
    const b = new FakePlate('koupelna', password);
    await b.connect();
    await waitFor(() => b.received.find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(b.lastDrawing().msgs);
    assert.strictEqual(created.get('p1b80').text, 'Echo');
    assert.strictEqual(created.get('p1b100').text, 'Pauza');
    assert.strictEqual(created.get('p1b101').text, '60 %');
    access.calls.length = 0;
    b.event('p1b20', 'up');
    await waitFor(() => access.calls.length, 2000, 'play');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'becho', cap: 'speaker_playing', value: true });
    const mark = b.mark();
    access.trigger('becho', 'speaker_track', 'Píseň');
    await waitFor(() => b.objects(mark).some(x => x.page === 1 && x.id === 100 && x.text === 'Píseň'), 2000, 'track shown');
    access.calls.length = 0;
    b.event('p1b20', 'long');
    await waitFor(() => access.calls.length, 2000, 'next');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'becho', cap: 'speaker_next', value: true });
    access.calls.length = 0;
    b.event('p1b161', 'up');
    await waitFor(() => access.calls.length, 2000, 'volume +');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'becho', cap: 'volume_set', value: 0.65 });
    // whole tiles: louder by a tap, quieter while held
    assert.strictEqual(created.get('p1b62').text, ICON.plus);
    assert.strictEqual(created.get('p1b83').text, 'Ztišit');
    await sleep(50);
    access.calls.length = 0;
    b.event('p1b22', 'up');
    await waitFor(() => access.calls.length, 2000, 'volup');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'becho', cap: 'volume_set', value: 0.7 });
    await sleep(50);
    access.calls.length = 0;
    b.event('p1b23', 'long');
    await waitFor(() => access.calls.length, 2000, 'voldown held');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'becho', cap: 'volume_set', value: 0.67 });
    await b.end();
    await manager.setConfig('koupelna', before);
  });

  await step('preset names: the channel after the dash, the station below; volume halves over the whole tile', async () => {
    assert.deepStrictEqual(M.splitPresetTitle('SUNSHINE LIVE - Eurodance'), { name: 'Eurodance', station: 'SUNSHINE LIVE' });
    assert.deepStrictEqual(M.splitPresetTitle('Hitradio Devadesatka'), { name: 'Hitradio Devadesatka', station: '' });
    assert.deepStrictEqual(M.splitPresetTitle('Radio Beat – Classic Rock'), { name: 'Classic Rock', station: 'Radio Beat' });
    const tiles = [
      { kind: 'preset', key: 'preset:1', preset: '1', name: 'Eurodance', station: 'SUNSHINE LIVE' },
      { kind: 'preset', key: 'preset:2', preset: '2', name: 'Classics', station: 'Sunshine Live' },
      { kind: 'volume', key: 'volume:', name: 'Hlasitost' },
      { kind: 'radio', key: 'radio:', name: 'Rádio' },
    ];
    const model = {
      title: 'Kuchyň', clock: '10:00', pages: [{ name: 'Hudba', tiles }],
      radio: { presets: [{ id: '1', title: 'SUNSHINE LIVE - Eurodance' }, { id: '2', title: 'Sunshine Live - Classics' }], current: '2', power: true, source: 'NET', sources: [{ id: 'NET', title: 'Wi-Fi' }] },
      speaker: { volume: 0.51, canVolume: true },
    };
    const objs = new Layout(model).build();
    const get = (pg, id) => objs.filter(o => o.page === pg && o.id === id).reduce((a, o) => Object.assign(a, o), {});
    assert.strictEqual(get(1, 80).text, 'Eurodance');
    assert.strictEqual(get(1, 100).text, 'SUNSHINE LIVE', 'station on the small line');
    assert.strictEqual(get(1, 101).text, 'Hraje', 'the playing one says so');
    const minus = get(1, 142); const plus = get(1, 162); const box = get(1, 22);
    assert.strictEqual(minus.x, 0);
    assert.strictEqual(minus.w + plus.w, box.w, 'the halves cover the whole tile');
    assert.strictEqual(minus.h, box.h);
    assert.strictEqual(get(1, 122).text, ICON.minus);
    assert.strictEqual(get(1, 182).text, ICON.plus);
    assert.strictEqual(get(1, 122).click, 0);
    assert(objs.some(o => o.page === 5 && o.text === 'Eurodance'), 'radio page uses the short names too');
    assert.strictEqual(get(1, 103).text, 'Classics', 'the radio tile shows the channel that plays');
  });

  await step('My radio stations (Arylic Plus 2.1): station tiles, the radio page lists them, presets on request', async () => {
    const radio = access.devices().kradio;
    radio.capabilities.push('arylic_station');
    radio.capabilitiesObj.arylic_station = {
      value: null, setable: true, type: 'enum',
      values: [{ id: 'r1', title: { en: 'Impuls' } }, { id: 'r2', title: { en: 'Kiss' } }, { id: 'r3', title: { en: 'Radiožurnál' } }],
    };
    assert.deepStrictEqual(M.stationsOf(radio).map(x => x.title), ['Impuls', 'Kiss', 'Radiožurnál']);
    assert.strictEqual(M.normalizeConfig({ radioList: 'x' }).radioList, 'auto');
    assert.deepStrictEqual(M.normalizeConfig({ pages: [{ tiles: [{ type: 'station', station: 'r1' }, { type: 'station', station: 'r1' }, { type: 'station', station: '_' }] }] }).pages[0].tiles, [{ type: 'station', station: 'r1' }]);
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    const before = manager.getConfig('kuchyn');
    const last = (objs, pg, id, prop) => (objs.filter(o => o.page === pg && o.id === id && o[prop] !== undefined).pop() || {})[prop];
    let mark = k.mark();
    await manager.setConfig('kuchyn', {
      ...before,
      pages: [{
        name: 'Hudba',
        tiles: [
          { type: 'source', source: 'line-in' }, { type: 'station', station: 'r1' }, { type: 'station', station: 'r3' },
          { type: 'station', station: 'gone' }, { type: 'radio' },
        ],
      }],
    });
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.text === 'Radiožurnál'), 3000, 'station tiles');
    let objs = k.objects(mark);
    assert.strictEqual(last(objs, 1, 81, 'text'), 'Impuls');
    assert.strictEqual(last(objs, 1, 82, 'text'), 'Radiožurnál');
    assert.strictEqual(last(objs, 1, 83, 'text'), 'Rádia', 'a station that is gone takes no tile');
    assert.strictEqual(last(objs, 1, 103, 'text'), 'Český rozhlas Dvojka', 'the radio tile names the preset playing');
    assert.strictEqual(last(objs, 1, 23, 'w') !== undefined && last(objs, 1, 24, 'w'), undefined);
    assert.deepStrictEqual([20, 21, 22].map(id => last(objs, 5, id, 'text')), ['Impuls', 'Kiss', 'Radiožurnál'], 'radio page: My radio stations');
    validateDrawing(k.lastDrawing().msgs);
    dumpPreview('kuchyn-stanice', k.lastDrawing().msgs);

    // tile: plays the station, lights up, the radio tile names it
    mark = k.mark();
    access.calls.length = 0;
    k.event('p1b21', 'up');
    await waitFor(() => access.calls.length, 2000, 'station');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_station', value: 'r1' });
    access.trigger('kradio', 'arylic_preset', null); // Arylic Plus ends the preset
    await waitFor(() => last(k.objects(mark), 1, 21, 'bg_color') === '#3D8BFD', 2000, 'station tile active');
    objs = k.objects(mark);
    assert.strictEqual(last(objs, 1, 101, 'text'), 'Hraje');
    assert.strictEqual(last(objs, 1, 103, 'text'), 'Impuls', 'radio tile shows the station');
    assert.strictEqual(last(objs, 5, 20, 'bg_color'), '#3D8BFD', 'radio page entry active');

    // radio page entry
    mark = k.mark();
    access.calls.length = 0;
    k.event('p5b21', 'up');
    await waitFor(() => access.calls.length, 2000, 'station from radio page');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_station', value: 'r2' });
    await waitFor(() => last(k.objects(mark), 5, 21, 'bg_color') === '#3D8BFD', 2000, 'Kiss active');
    objs = k.objects(mark);
    assert.strictEqual(last(objs, 5, 20, 'bg_color'), '#1E252E');
    assert.strictEqual(last(objs, 1, 21, 'bg_color'), '#1E252E', 'Impuls tile no longer active');

    // presets on request; a preset ends the station
    mark = k.mark();
    await manager.setConfig('kuchyn', { ...manager.getConfig('kuchyn'), radioList: 'presets' });
    await waitFor(() => k.objects(mark).find(o => o.page === 5 && o.id === 20 && o.text === 'Evropa 2'), 3000, 'presets listed');
    mark = k.mark();
    access.calls.length = 0;
    k.event('p5b22', 'up');
    await waitFor(() => access.calls.length, 2000, 'preset');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_preset', value: '3' });
    access.trigger('kradio', 'arylic_station', null);
    await waitFor(() => last(k.objects(mark), 5, 22, 'bg_color') === '#3D8BFD', 2000, 'preset active');
    assert.strictEqual(last(k.objects(mark), 1, 103, 'text'), 'Český rozhlas Dvojka');

    // settings see the stations of the radio
    const cat = manager.zoneLights('kitchen', false, 'kuchyn', 'kradio');
    assert.deepStrictEqual(cat.radio.stations.map(x => x.id), ['r1', 'r2', 'r3']);

    // the radio page: Arylic Plus names the stream after the station, so it is not said twice
    const lay = new Layout({
      title: 'Kuchyň', clock: '10:00',
      pages: [{ name: 'Hudba', tiles: [{ kind: 'radio', key: 'radio:', name: 'Rádio' }, { kind: 'station', key: 'station:r1', station: 'r1', name: 'Impuls' }] }],
      radio: {
        presets: [], stations: [{ id: 'r1', title: 'Impuls' }], station: 'r1', current: null, power: true, source: 'wifi',
        sources: [{ id: 'wifi', title: 'Wi-Fi' }, { id: 'line-in', title: 'LINE' }],
      },
      speaker: { canPlay: true, playing: true, track: 'Impuls', artist: '' },
    });
    const lo = lay.build();
    const lget = (pg, id) => lo.filter(o => o.page === pg && o.id === id).reduce((a, o) => Object.assign(a, o), {});
    assert.strictEqual(lget(5, 3).text, 'Impuls');
    // "STATION - channel" like the presets: the channel big, the station on the small line
    const dash = new Layout({
      title: 'Kuchyň', clock: '10:00',
      pages: [{ name: 'Hudba', tiles: [{ kind: 'radio', key: 'radio:', name: 'Rádio' }, { kind: 'station', key: 'station:s', station: 's', name: 'Eurodance', sub: 'SUNSHINE LIVE' }] }],
      radio: { presets: [], stations: [{ id: 's', title: 'SUNSHINE LIVE - Eurodance' }], station: null, current: null, power: true, source: 'wifi', sources: [] },
      speaker: { canPlay: true, playing: true },
    }).build();
    const dget = (pg, id) => dash.filter(o => o.page === pg && o.id === id).reduce((a, o) => Object.assign(a, o), {});
    assert.strictEqual(dget(1, 81).text, 'Eurodance');
    assert.strictEqual(dget(1, 101).text, 'SUNSHINE LIVE');
    assert.strictEqual(dget(5, 20).text, 'Eurodance', 'radio page button: the channel');
    assert.strictEqual(lget(5, 4).text, 'Hraje');
    assert.strictEqual(lget(1, 101).text, 'Hraje');
    lay.model.radio.source = 'line-in';
    lay.model.speaker.track = 'LINE';
    assert.strictEqual(lay.radioPageUpdate().find(u => u.id === 4).text, 'Stanice přepne na Wi-Fi');
    // LINE IN fed by a central radio: Arylic Plus names the input after it and passes on what it plays
    lay.model.radio.sources = [{ id: 'wifi', title: 'Wi-Fi' }, { id: 'line-in', title: 'Centrální rádio' }];
    lay.model.speaker.track = 'Evropa 2 - Flashback';
    lay.model.speaker.artist = '';
    assert.deepStrictEqual(lay.nowPlaying(), { title: 'Evropa 2 - Flashback', subtitle: 'Centrální rádio', playing: true });
    assert.strictEqual(lay.radioPageUpdate().find(u => u.id === 3).text, 'Evropa 2 - Flashback');
    lay.model.speaker.track = 'Holky z naší školky';
    lay.model.speaker.artist = 'Lucie Bílá';
    assert.deepStrictEqual(lay.nowPlaying(), { title: 'Holky z naší školky', subtitle: 'Lucie Bílá', playing: true });
    lay.model.speaker.track = 'Centrální rádio';
    lay.model.speaker.artist = '';
    assert.deepStrictEqual(lay.nowPlaying(), { title: 'Centrální rádio', subtitle: 'Hraje ze vstupu', playing: true }, 'nothing more known');
    assert.strictEqual(lay.tileView(lay.userPages[0].tiles[1]).state, '', 'not active on LINE');

    radio.capabilities = radio.capabilities.filter(c => c !== 'arylic_station');
    delete radio.capabilitiesObj.arylic_station;
    await manager.setConfig('kuchyn', before);
    await sleep(200);
    await k.end();
  });

  await step('Hudba: "now playing" a whole row wide, Rádia, bass and treble on their own page', async () => {
    const radio = access.devices().kradio;
    radio.capabilities.push('arylic_bass', 'arylic_treble');
    Object.assign(radio.capabilitiesObj, {
      arylic_bass: { value: 2, setable: true, min: -10, max: 10 },
      arylic_treble: { value: 0, setable: true, min: -10, max: 10 },
    });
    access.trigger('kspeaker', 'speaker_track', 'Holky z naší školky');
    access.trigger('kspeaker', 'speaker_artist', 'Lucie Bílá');
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    const before = manager.getConfig('kuchyn');
    let mark = k.mark();
    await manager.setConfig('kuchyn', {
      ...before,
      pages: [
        { name: 'Světla', tiles: [{ type: 'device', id: 'k1' }] },
        {
          name: 'Hudba',
          tiles: [
            { type: 'nowplaying' }, { type: 'radio' }, { type: 'source', source: 'line-in' }, { type: 'tone' },
            { type: 'voldown' }, { type: 'mute' }, { type: 'volup' },
          ],
        },
      ],
    });
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(k.lastDrawing().msgs);
    dumpPreview('kuchyn-hudba', k.lastDrawing().msgs);
    assert.strictEqual(created.get('p2b20').w, 456, 'now playing: the whole row');
    assert.strictEqual(created.get('p2b20').click, 0, 'and no action');
    assert.deepStrictEqual([21, 22, 23, 24, 25, 26].map(id => created.get(`p2b${id}`).w), [145, 145, 145, 145, 145, 145]);
    assert.strictEqual(created.get('p2b21').y, created.get('p2b20').y + created.get('p2b20').h + 10, 'the others below it');
    assert.strictEqual(created.get('p2b80').text, 'Holky z naší školky');
    assert.strictEqual(created.get('p2b100').text, 'Lucie Bílá');
    assert.strictEqual(created.get('p2b81').text, 'Rádia');
    assert.strictEqual(created.get('p2b83').text, 'Basy a výšky');
    assert.strictEqual(created.get('p2b103').text, 'B +2 • V 0');
    assert.strictEqual(created.get('p9b12').text, '+2');
    assert.strictEqual(created.get('p9b22').text, '0');
    assert(created.has('p9b30'), 'back to 0');

    // the tone page: - / + shown at once, one command after the pause
    mark = k.mark();
    k.event('p2b23', 'up');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page' && m.payload === '9'), 2000, 'page 9');
    access.calls.length = 0;
    mark = k.mark();
    k.event('p9b13', 'up');
    k.event('p9b13', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 9 && o.id === 12 && o.text === '+4'), 1000, '+4 at once');
    assert.strictEqual(access.calls.length, 0, 'not sent yet');
    await waitFor(() => access.calls.length, 2000, 'bass sent');
    await sleep(100);
    assert.deepStrictEqual(access.calls, [{ deviceId: 'kradio', cap: 'arylic_bass', value: 4 }]);
    assert(k.objects(mark).find(o => o.page === 2 && o.id === 103 && o.text === 'B +4 • V 0'), 'the tile follows');
    for (let i = 0; i < 14; i++) k.event('p9b21', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 9 && o.id === 22 && o.text === '-10'), 1000, 'stops at -10');
    await sleep(600);
    access.calls.length = 0;
    k.event('p9b30', 'up');
    await waitFor(() => access.calls.length >= 2, 2000, 'back to 0');
    assert.deepStrictEqual(access.calls.map(c => [c.cap, c.value]).sort(), [['arylic_bass', 0], ['arylic_treble', 0]]);
    // changed elsewhere (the Homey app)
    mark = k.mark();
    access.trigger('kradio', 'arylic_treble', -3);
    await waitFor(() => k.objects(mark).find(o => o.page === 9 && o.id === 22 && o.text === '-3'), 1000, 'from Homey');
    // a 2.1 board: the subwoofer crossover joins the page
    radio.capabilities.push('arylic_crossover', 'arylic_crossover_freq');
    Object.assign(radio.capabilitiesObj, {
      arylic_crossover: { value: true, setable: true },
      arylic_crossover_freq: { value: 116, setable: true, min: 50, max: 300 },
    });
    mark = k.mark();
    access.emit('changed', 'kradio');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw with the crossover');
    await waitFor(() => k.objects(mark).find(o => o.page === 9 && o.id === 52 && o.text === '116 Hz'), 2000, 'frequency shown');
    let tone = validateDrawing(k.lastDrawing().msgs);
    assert.strictEqual(tone.get('p9b31').text, 'Subwoofer filtr zap');
    assert(tone.get('p9b30').w < 220, 'reset and filter share the row');
    assert(tone.get('p9b31').y + tone.get('p9b31').h <= 406, 'fits above the tabs');
    assert(tone.get('p9b51').y + tone.get('p9b51').h <= tone.get('p9b31').y, 'rows above the buttons');
    dumpPreview('kuchyn-tone21', k.lastDrawing().msgs);
    access.calls.length = 0;
    mark = k.mark();
    k.event('p9b53', 'up');
    await waitFor(() => k.objects(mark).find(o => o.page === 9 && o.id === 52 && o.text === '120 Hz'), 1000, 'to the next 10 Hz');
    await waitFor(() => access.calls.length, 2000, 'frequency sent');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_crossover_freq', value: 120 });
    access.calls.length = 0;
    k.event('p9b31', 'up');
    await waitFor(() => access.calls.length, 2000, 'filter off');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'kradio', cap: 'arylic_crossover', value: false });
    assert(k.objects(mark).find(o => o.page === 9 && o.id === 31 && o.text === 'Subwoofer filtr vyp'));

    // the now playing tile does nothing
    access.calls.length = 0;
    k.event('p2b20', 'up');
    await sleep(200);
    assert.strictEqual(access.calls.length, 0);
    // new song
    mark = k.mark();
    access.trigger('kspeaker', 'speaker_track', 'Amerika');
    await waitFor(() => k.objects(mark).find(o => o.page === 2 && o.id === 80 && o.text === 'Amerika'), 1000, 'new song');
    // settings: offered under Rádio
    const cat = manager.zoneLights('kitchen', false, 'kuchyn');
    assert.strictEqual(cat.tone, true);

    radio.capabilities = radio.capabilities.filter(c => !/^arylic_(bass|treble|crossover)/.test(c));
    ['arylic_bass', 'arylic_treble', 'arylic_crossover', 'arylic_crossover_freq'].forEach(c => delete radio.capabilitiesObj[c]);
    access.trigger('kspeaker', 'speaker_track', '');
    access.trigger('kspeaker', 'speaker_artist', '');
    await manager.setConfig('kuchyn', before);
    await sleep(200);
    await k.end();
  });

  await step('a redraw never leaves a device without its capability instance (homey-api drops the events then)', async () => {
    const { HomeyAccess } = require('../lib/homey-access');
    const made = [];
    const fake = {
      id: 'ar', name: 'Kuchyně', alive: 0,
      makeCapabilityInstance(cap, fn) {
        const inst = { cap, fn, dead: false, destroy() { if (!this.dead) { this.dead = true; fake.alive--; } } };
        fake.alive++;
        made.push(inst);
        return inst;
      },
    };
    const acc = new HomeyAccess({ homey: {} });
    acc.releaseMs = 80;
    acc.deviceCache = { ar: fake };
    const got = [];
    const u1 = acc.subscribe('ar', 'volume_mute', v => got.push(['a', v]));
    const u2 = acc.subscribe('ar', 'volume_mute', v => got.push(['b', v]));
    assert.strictEqual(made.length, 1, 'one instance per device and capability');
    made[0].fn(true);
    assert.deepStrictEqual(got, [['a', true], ['b', true]]);
    // a redraw: everything off, everything on again at once
    u1(); u2();
    assert.strictEqual(fake.alive, 1, 'kept while the panel subscribes again');
    const u3 = acc.subscribe('ar', 'volume_mute', v => got.push(['c', v]));
    assert.strictEqual(made.length, 1, 'the same instance is reused');
    await sleep(150);
    assert.strictEqual(fake.alive, 1, 'still there: someone listens');
    made[0].fn(false);
    assert.deepStrictEqual(got.slice(-1), [['c', false]]);
    u3();
    await sleep(150);
    assert.strictEqual(fake.alive, 0, 'released a while after the last listener left');
    // device paired again: a new object, a new instance
    const fake2 = { ...fake, makeCapabilityInstance: fake.makeCapabilityInstance };
    acc.subscribe('ar', 'onoff', () => {});
    acc.deviceCache = { ar: fake2 };
    acc.subscribe('ar', 'onoff', () => {});
    assert.strictEqual(made.filter(m => m.cap === 'onoff').length, 2);
    acc.close();
    assert.strictEqual(fake.alive, 0);
  });

  await step('motion in the room wakes the screen and keeps it on while it lasts', async () => {
    const { PanelController } = require('../lib/controller');
    PanelController.WAKE_REPEAT = 150;
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const idles = mark => w.since(mark).filter(m => m.cmd === 'idle' && m.payload === 'off').length;
    // no sensor chosen: motion does nothing
    assert.strictEqual(manager.getConfig('wc').wakeId, 'none');
    let mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(400);
    assert.strictEqual(idles(mark), 0, 'not woken without a sensor');
    access.trigger('wpohyb', 'alarm_motion', false);
    // the room's motion sensors
    await manager.setConfig('wc', { ...manager.getConfig('wc'), wakeId: 'auto' });
    const state = manager.settingsState('');
    assert.deepStrictEqual(state.panels.find(p => p.node === 'wc').resolved.wake, ['WC pohyb']);
    assert.deepStrictEqual(state.panels.find(p => p.node === 'kuchyn').resolved.wake, []);
    assert(state.motions.some(m => m.id === 'wpohyb' && m.zone === 'WC'));
    mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await waitFor(() => idles(mark) >= 1, 1000, 'idle off');
    await waitFor(() => idles(mark) >= 3, 1500, 'kept awake');
    access.trigger('wpohyb', 'alarm_motion', false);
    await sleep(50);
    mark = w.mark();
    await sleep(400);
    assert.strictEqual(idles(mark), 0, 'no more wake-ups after the motion stopped');
    // flow cards
    const c = manager.controller('wc');
    mark = w.mark();
    assert.strictEqual(await c.sleep(), true);
    assert.strictEqual(await c.wake(), true);
    await waitFor(() => w.since(mark).filter(m => m.cmd === 'idle').length >= 2, 1000, 'idle commands');
    assert.deepStrictEqual(w.since(mark).filter(m => m.cmd === 'idle').map(m => m.payload), ['long', 'off']);
    // a sensor picked by id, then "none" stops watching
    await manager.setConfig('wc', { ...manager.getConfig('wc'), wakeId: 'wpohyb' });
    assert.deepStrictEqual(manager.settingsState('').panels.find(p => p.node === 'wc').resolved.wake, ['WC pohyb']);
    await manager.setConfig('wc', { ...manager.getConfig('wc'), wakeId: 'none' });
    mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(300);
    assert.strictEqual(idles(mark), 0, 'none: not watched');
    access.trigger('wpohyb', 'alarm_motion', false);
    // switching the screen on from Homey wakes it as well
    mark = w.mark();
    await c.setBacklight({ state: true });
    await waitFor(() => w.since(mark).find(m => m.cmd === 'backlight'), 1000, 'backlight');
    assert.deepStrictEqual(w.since(mark).filter(m => ['idle', 'backlight'].includes(m.cmd)).map(m => m.cmd), ['idle', 'backlight']);
    PanelController.WAKE_REPEAT = 5000;
    await w.end();
  });

  await step('presence (watching a film): wake on arrival only, or keep on for a limited time', async () => {
    const { PanelController } = require('../lib/controller');
    PanelController.WAKE_REPEAT = 100;
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const before = manager.getConfig('wc');
    assert.strictEqual(before.wakeHold, 'always', 'default: as before');
    await manager.setConfig('wc', { ...before, wakeId: 'wpohyb', wakeHold: '0' });
    assert.strictEqual(manager.getConfig('wc').wakeHold, '0');
    const idles = mark => w.since(mark).filter(m => m.cmd === 'idle' && m.payload === 'off').length;
    let mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await waitFor(() => idles(mark) >= 1, 1000, 'woken on arrival');
    await sleep(450);
    assert.strictEqual(idles(mark), 1, 'not kept on while someone sits there');
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(150);
    assert.strictEqual(idles(mark), 1, 'a repeated report is no arrival');
    access.trigger('wpohyb', 'alarm_motion', false);
    mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await waitFor(() => idles(mark) >= 1, 1000, 'the next arrival wakes again');
    access.trigger('wpohyb', 'alarm_motion', false);
    // a time limit (shortened here)
    await manager.setConfig('wc', { ...before, wakeId: 'wpohyb', wakeHold: '10' });
    manager.controller('wc').binding.wakeHold = 350;
    mark = w.mark();
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(900);
    const n = idles(mark);
    assert(n >= 3 && n <= 5, `kept on for the hold time only (${n})`);
    await sleep(400);
    assert.strictEqual(idles(mark), n, 'then left to dim');
    access.trigger('wpohyb', 'alarm_motion', false);
    await manager.setConfig('wc', before);
    await w.end();
  });

  await step('restart log: why a panel started again (power, software) or only reconnected', async () => {
    const P = require('../lib/panelinfo');
    assert.strictEqual(P.parseUptime('1d 2h 3m 4s'), 93784);
    assert.strictEqual(P.parseUptime('9m 47s'), 587);
    assert.strictEqual(P.describeReason('POWERON_RESET').kind, 'power');
    assert.strictEqual(P.describeReason('SW_CPU_RESET').kind, 'software');
    assert.strictEqual(P.describeReason('TG1WDT_SYS_RESET').kind, 'watchdog');
    store.delete('restarts');
    manager.startedAt = Date.now() - 10 * 60 * 1000;
    // a panel that just booted after losing power
    panelInfo.uptime = '0m 12s';
    panelInfo.reason = 'CPU0: POWERON_RESET / CPU1: POWERON_RESET';
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => (store.get('restarts') || {}).wc, 2000, 'restart logged');
    let r = manager.restartsOf('wc');
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].reason, 'POWERON_RESET');
    assert.strictEqual(r[0].kind, 'power');
    assert(Math.abs(r[0].at - (Date.now() - 12000)) < 3000, 'when it started');
    assert.strictEqual(r[0].rssi, '-72dBm');
    await w.end();
    await sleep(100);
    // the same panel only reconnects (long uptime): a connection drop
    panelInfo.uptime = '2h 5m 3s';
    const w2 = new FakePlate('wc', password);
    await w2.connect();
    await waitFor(() => manager.restartsOf('wc').length === 2, 2000, 'reconnect logged');
    r = manager.restartsOf('wc');
    assert.strictEqual(r[0].reason, 'RECONNECT');
    assert.strictEqual(r[0].kind, 'network');
    const st = manager.settingsState('').panels.find(p => p.node === 'wc');
    assert.strictEqual(st.restarts.length, 2);
    await w2.end();
    // right after the app started every panel connects: not a drop
    manager.startedAt = Date.now();
    const w3 = new FakePlate('wc', password);
    await w3.connect();
    await sleep(300);
    assert.strictEqual(manager.restartsOf('wc').length, 2);
    await w3.end();
    panelInfo.uptime = '0m 1s';
  });

  await step('Echo or Google instead of an Arylic: Rádia plays My radio stations on it (TuneIn by name / stream address)', async () => {
    const { echoSearch, HomeyAccess } = require('../lib/homey-access');
    assert.strictEqual(echoSearch('Evropa 2 - Flashback'), 'Evropa 2 Flashback');
    // the list comes from any Arylic Plus device
    access.add({
      id: 'arx', name: 'Centralni radio', zone: 'living', class: 'speaker', driverId: 'homey:app:cz.severa.arylicpresets:preset_player',
      capabilities: ['arylic_preset', 'arylic_station'],
      capabilitiesObj: { arylic_preset: { values: [] }, arylic_station: { value: null, setable: true, values: [{ id: 'r1', title: { en: 'Impuls' } }, { id: 'r2', title: { en: 'Evropa 2 - Flashback' } }] } },
    });
    access.add({
      id: 'echo1', name: 'Echo ložnice', zone: 'bedroom', class: 'speaker', driverId: 'homey:app:dev.schweiger.echo:echo',
      capabilities: ['speaker_playing', 'volume_set', 'speaker_track', 'speaker_artist', 'speaker_next'],
      capabilitiesObj: { speaker_playing: { value: false, setable: true }, volume_set: { value: 0.3, setable: true }, speaker_track: { value: '' }, speaker_artist: { value: '' } },
    });
    assert.strictEqual(M.castKind(access.devices().echo1), 'echo');
    await manager.attachDevice('chodba', fakeDevice('Panel chodba'));
    const before = manager.getConfig('chodba');
    const x = new FakePlate('chodba', password);
    await x.connect();
    await waitFor(() => x.received.find(m => m.cmd === 'page'), 2000, 'page');
    let mark = x.mark();
    await manager.setConfig('chodba', {
      ...before, radioId: 'none', speakerId: 'echo1',
      pages: [{ name: 'Hudba', tiles: [{ type: 'nowplaying' }, { type: 'radio' }, { type: 'play' }, { type: 'voldown' }, { type: 'volup' }, { type: 'station', station: 'r2' }] }],
    });
    await waitFor(() => x.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw');
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page'), 2000, 'page');
    const created = validateDrawing(x.lastDrawing().msgs);
    assert.strictEqual(created.get('p1b20').w, 456, 'now playing wide');
    assert.strictEqual(created.get('p1b81').text, 'Rádia');
    assert.strictEqual(created.get('p1b85').text, 'Flashback', 'a station tile of the list');
    assert.strictEqual(created.get('p5b20').text, 'Impuls', 'the radio page lists My radio stations');
    assert(!created.has('p5b6'), 'no input button');
    // a station from the radio page goes to the Echo
    x.event('p1b21', 'up');
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page' && m.payload === '5'), 2000, 'radio page');
    access.calls.length = 0;
    mark = x.mark();
    x.event('p5b21', 'up');
    await waitFor(() => access.calls.length, 2000, 'played');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'echo1', play: 'echo', station: 'r2', title: 'Evropa 2 - Flashback' });
    await waitFor(() => x.objects(mark).find(o => o.page === 5 && o.id === 21 && o.bg_color === '#3D8BFD'), 2000, 'shown as playing');
    assert(x.objects(mark).find(o => o.page === 1 && o.id === 101 && o.text === 'Flashback'), 'the Rádia tile names it');
    // the settings offer it
    const cat = manager.zoneLights('bedroom', false, 'chodba', 'none', 'echo1');
    assert.strictEqual(cat.radio.cast, 'echo');
    assert.deepStrictEqual(cat.radio.stations.map(s => s.id), ['r1', 'r2']);
    assert.strictEqual(manager.settingsState('').speakers.find(sp => sp.id === 'echo1').cast, 'echo');
    await manager.setConfig('chodba', before);
    await x.end();
    await manager.detachDevice('chodba');

    // HomeyAccess: an app may not run other apps' cards, so it fires its own trigger for a flow
    const ran = [];
    const acc = new HomeyAccess({ homey: {} });
    acc.api = {
      apps: { getApp: async ({ id }) => ({ get: async ({ path }) => (id === 'cz.severa.arylicpresets' && path === '/stations' ? [{ id: 'r1', name: 'Impuls', url: 'https://ice.impuls.cz/impuls.mp3' }] : null) }) },
    };
    await assert.rejects(acc.playOnSpeaker('echo1', 'echo', { id: 'r2', title: 'X' }), /karta/);
    acc.onCast = async c => ran.push(c);
    await acc.playOnSpeaker('echo1', 'echo', { id: 'r2', title: 'Evropa 2 - Flashback', panel: 'loznice' });
    await acc.playOnSpeaker('g1', 'google', { id: 'r1', title: 'Impuls' });
    assert.deepStrictEqual(ran, [
      { speakerId: 'echo1', kind: 'echo', station: 'Evropa 2 - Flashback', search: 'Evropa 2 Flashback', url: '', panel: 'loznice' },
      { speakerId: 'g1', kind: 'google', station: 'Impuls', search: 'Impuls', url: 'https://ice.impuls.cz/impuls.mp3', panel: '' },
    ]);
    await assert.rejects(acc.playOnSpeaker('g1', 'google', { id: 'nope', title: 'X' }), /adresu/);

    // stream addresses for Google: redirects and playlists to the real stream
    const { resolveStream } = require('../lib/stream');
    const srv = require('http').createServer((req, res) => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      if (req.url === '/vtuner') { res.writeHead(302, { Location: `${base}/list.m3u` }); res.end(); return; }
      if (req.url === '/list.m3u') { res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' }); res.end(`#EXTM3U\n#EXTINF:-1,X\n${base}/live.mp3\n`); return; }
      if (req.url === '/list.pls') { res.writeHead(200, { 'Content-Type': 'audio/x-scpls' }); res.end(`[playlist]\nFile1=${base}/live.mp3\nNumberOfEntries=1\n`); return; }
      if (req.url === '/hls.m3u8') { res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); res.end('#EXTM3U\n#EXT-X-VERSION:3\n'); return; }
      if (req.url === '/live.mp3') { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.write(Buffer.alloc(1000)); return; }
      res.writeHead(404); res.end();
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const b = `http://127.0.0.1:${srv.address().port}`;
    assert.strictEqual(await resolveStream(`${b}/vtuner`), `${b}/live.mp3`, 'redirect, then m3u');
    assert.strictEqual(await resolveStream(`${b}/list.pls`), `${b}/live.mp3`, 'pls');
    assert.strictEqual(await resolveStream(`${b}/hls.m3u8`), `${b}/hls.m3u8`, 'HLS stays');
    assert.strictEqual(await resolveStream(`${b}/live.mp3`), `${b}/live.mp3`, 'a stream stays');
    assert.strictEqual(await resolveStream('http://127.0.0.1:1/x'), 'http://127.0.0.1:1/x', 'unreachable: unchanged');
    srv.close();
  });

  await step('nobody in the room: the music is muted after a while and plays again on return', async () => {
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    const before = manager.getConfig('kuchyn');
    await manager.setConfig('kuchyn', { ...before, wakeId: 'wpohyb', muteAway: '20' });
    assert.strictEqual(manager.getConfig('kuchyn').muteAway, '20');
    const c = manager.controller('kuchyn');
    c.binding.muteAway = 250;
    access.trigger('kspeaker', 'speaker_playing', true);
    access.trigger('kspeaker', 'volume_mute', false);
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(50);
    access.calls.length = 0;
    access.trigger('wpohyb', 'alarm_motion', false);
    await sleep(120);
    access.trigger('wpohyb', 'alarm_motion', true); // back within the time: nothing
    access.trigger('wpohyb', 'alarm_motion', false);
    await sleep(150);
    assert.strictEqual(access.calls.length, 0, 'not yet');
    await waitFor(() => access.calls.length, 1000, 'muted');
    assert.deepStrictEqual(access.calls, [{ deviceId: 'kspeaker', cap: 'volume_mute', value: true }]);
    await sleep(50);
    access.calls.length = 0;
    access.trigger('wpohyb', 'alarm_motion', true);
    await waitFor(() => access.calls.length, 1000, 'unmuted');
    assert.deepStrictEqual(access.calls, [{ deviceId: 'kspeaker', cap: 'volume_mute', value: false }]);
    // muted by hand, or nothing playing: left alone
    await sleep(50);
    access.trigger('kspeaker', 'volume_mute', true);
    access.calls.length = 0;
    access.trigger('wpohyb', 'alarm_motion', false);
    await sleep(400);
    access.trigger('wpohyb', 'alarm_motion', true);
    await sleep(100);
    assert.strictEqual(access.calls.length, 0, 'a mute set by hand stays');
    access.trigger('kspeaker', 'volume_mute', false);
    access.trigger('kspeaker', 'speaker_playing', false);
    access.trigger('wpohyb', 'alarm_motion', false);
    await sleep(400);
    assert.strictEqual(access.calls.length, 0, 'nothing plays: nothing to mute');
    access.trigger('kspeaker', 'speaker_playing', true);
    await manager.setConfig('kuchyn', before);
    await k.end();
  });

  await step('holding a sensor tile asks, then starts a flow (Teplota vody: boiler on)', async () => {
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    const before = manager.getConfig('kuchyn');
    const flow = { id: '991c641a-99a2-4756-8dd5-81a4612f5a79', name: 'Zapnuti kotle 30°' };
    assert.deepStrictEqual(M.normalizeConfig({ pages: [{ tiles: [{ type: 'device', id: 'x', flow: { id: 'nope!', name: 'a' } }] }] }).pages[0].tiles[0], { type: 'device', id: 'x' });
    let mark = k.mark();
    await manager.setConfig('kuchyn', {
      ...before,
      pages: [{ name: 'Světla', tiles: [{ type: 'device', id: 'k1' }, { type: 'device', id: 'ksensor', caps: ['measure_temperature'], label: 'Teplota vody', flow }] }],
    });
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw');
    await waitFor(() => k.since(mark).find(m => m.cmd === 'page'), 2000, 'page');
    assert.strictEqual(validateDrawing(k.lastDrawing().msgs).get('p1b81').text, 'Teplota vody');
    // a tap does nothing special, holding asks
    access.calls.length = 0;
    mark = k.mark();
    k.event('p1b21', 'long');
    await waitFor(() => k.objects(mark).find(o => o.page === 0 && o.id === 251), 2000, 'question');
    const q = k.objects(mark).find(o => o.page === 0 && o.id === 251);
    assert.strictEqual(q.obj, 'msgbox');
    assert.strictEqual(q.text, 'Spustit Zapnuti kotle 30°?');
    assert.deepStrictEqual(q.options, ['Spustit', 'Zrušit']);
    // Zrušit
    k.event('p0b251', 'up', 1);
    await sleep(150);
    assert.strictEqual(access.calls.length, 0, 'cancelled');
    // Spustit
    k.event('p1b21', 'long');
    await sleep(100);
    mark = k.mark();
    k.event('p0b251', 'up', 0);
    await waitFor(() => access.calls.length, 2000, 'flow started');
    assert.deepStrictEqual(access.calls[0], { flow: flow.id, advanced: false });
    await waitFor(() => k.objects(mark).find(o => o.page === 0 && o.id === 252 && o.text === 'Spuštěno'), 1000, 'confirmed');
    // a light keeps holding for its dimmer
    assert.strictEqual(M.normalizeConfig({ pages: [{ tiles: [{ type: 'device', id: 'k1', flow }] }] }).pages[0].tiles[0].flow.id, flow.id);
    await manager.setConfig('kuchyn', before);
    await k.end();
  });

  await step('screen brightness and a dimmer (or dark) screen saver', async () => {
    const before = manager.getConfig('kuchyn');
    assert.deepStrictEqual([before.brightness, before.saverBrightness], ['100', 'same'], 'defaults: as before');
    assert.deepStrictEqual([M.cleanBrightness(0), M.cleanBrightness(2), M.cleanBrightness('37.4'), M.cleanBrightness(300)], ['100', '5', '37', '100']);
    assert.strictEqual(M.normalizeConfig({ saverBrightness: 0 }).saverBrightness, 'off');
    await manager.setConfig('kuchyn', { ...before, brightness: '60', saverBrightness: '10' });
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    const bl = mark => k.since(mark).filter(m => m.cmd === 'backlight').map(m => JSON.parse(m.payload));
    await waitFor(() => bl(0).length, 3000, 'backlight on connect');
    assert.deepStrictEqual(bl(0).pop(), { state: 'on', brightness: 153 }, '60 %');
    // idle: the saver's brightness; awake again: the screen's
    let mark = k.mark();
    k.state('idle', 'short');
    await waitFor(() => bl(mark).length, 2000, 'dimmed');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'on', brightness: 26 }, '10 %');
    mark = k.mark();
    k.state('idle', 'long');
    await sleep(150);
    assert.strictEqual(bl(mark).length, 0, 'long idle: no change');
    // the panel reports its backlight while idle: the Homey device keeps showing the screen's brightness
    const reported = [];
    const ctl = manager.controller('kuchyn');
    const oldReport = ctl.onBacklight;
    ctl.onBacklight = st => reported.push(st);
    k.state('backlight', JSON.stringify({ state: 'on', brightness: 26 }));
    await sleep(100);
    assert.strictEqual(reported.length, 0, 'not shown while idle');
    mark = k.mark();
    k.state('idle', 'off');
    await waitFor(() => bl(mark).length, 2000, 'bright');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'on', brightness: 153 });
    k.state('backlight', JSON.stringify({ state: 'on', brightness: 153 }));
    await waitFor(() => reported.length, 1000, 'shown when awake');
    ctl.onBacklight = oldReport;
    // saver "off": the screen goes dark
    await manager.setConfig('kuchyn', { ...manager.getConfig('kuchyn'), saverBrightness: 'off' });
    mark = k.mark();
    k.state('idle', 'short');
    await waitFor(() => bl(mark).length, 2000, 'off');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'off' });
    mark = k.mark();
    k.state('idle', 'off');
    await waitFor(() => bl(mark).length, 2000, 'on again');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'on', brightness: 153 });
    // the Homey device: brightness goes to the settings (no redraw), off stays off until switched on or touched
    mark = k.mark();
    assert.strictEqual(await manager.setBrightness('kuchyn', 40), 40);
    await waitFor(() => bl(mark).length, 2000, 'device brightness');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'on', brightness: 102 });
    assert.strictEqual(manager.getConfig('kuchyn').brightness, '40');
    assert(!k.since(mark).some(m => m.cmd === 'clearpage'), 'no redraw');
    mark = k.mark();
    await ctl.setBacklight({ state: false });
    await waitFor(() => bl(mark).length, 2000, 'switched off');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'off' });
    k.state('idle', 'off'); // motion wakes the panel: the screen stays off
    await sleep(150);
    assert.deepStrictEqual(bl(mark), [{ state: 'off' }]);
    k.state('backlight', JSON.stringify({ state: 'on', brightness: 102 })); // touched: openHASP lit it
    await sleep(100);
    mark = k.mark();
    k.state('idle', 'short');
    await waitFor(() => bl(mark).length, 2000, 'saver after touch');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'off' }, 'saver off again');
    await ctl.setBacklight({ state: true });
    await waitFor(() => bl(mark).length >= 2, 2000, 'switched on');
    assert.deepStrictEqual(bl(mark).pop(), { state: 'on', brightness: 102 });
    assert(k.since(mark).some(m => m.cmd === 'idle' && m.payload === 'off'), 'switched on: awake');
    await manager.setConfig('kuchyn', before);
    await k.end();
  });

  await step('pictures for the panel: JPEG / PNG to an LVGL image (RGB565), the picture server', async () => {
    const red = testPicture('jpeg', 640, 480, [255, 0, 0]);
    assert.strictEqual(P.sniff(red), 'jpeg');
    const pic = P.forPanel(red, 480, 424);
    assert.deepStrictEqual([pic.w, pic.h], [480, 360], 'keeps proportions');
    assert.deepStrictEqual(lvglHeader(pic.bin), { cf: 4, w: 480, h: 360 });
    assert.strictEqual(pic.bin.length, 4 + 480 * 360 * 2);
    const px = pic.bin.readUInt16LE(4); // top left: red
    assert(px >> 11 >= 29 && ((px >> 5) & 63) <= 4 && (px & 31) <= 2, `red pixel ${px.toString(16)}`);
    const mid = pic.bin.readUInt16LE(4 + (180 * 480 + 240) * 2); // the white square
    assert(mid >= 0xf7be, `white pixel ${mid.toString(16)}`);
    // a transparent PNG logo lies on the tile colour, cut to a square
    const { PNG } = require('pngjs');
    const logo = new PNG({ width: 200, height: 100 });
    logo.data.fill(0);
    const png = PNG.sync.write(logo);
    const sq = P.forPanel(png, 88, 88, { bg: 0x1e252e, square: true });
    assert.deepStrictEqual([sq.w, sq.h], [88, 88]);
    const t = sq.bin.readUInt16LE(4);
    assert.strictEqual(t, ((0x1e >> 3) << 11) | ((0x25 >> 2) << 5) | (0x2e >> 3), 'tile colour under a transparent logo');
    assert.throws(() => P.decode(Buffer.from('GIF89a........')), /neznámý formát/);
    // the server: Content-Length (openHASP needs it), unknown address 404
    assert(pics.server && pics.port === PIC_PORT, 'picture server started with the app');
    const url = pics.put(pic.bin);
    assert(url.startsWith(`http://127.0.0.1:${PIC_PORT}/p/`));
    const got = await httpGet(url);
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.length, pic.bin.length);
    assert(got.body.equals(pic.bin));
    assert.strictEqual((await httpGet(url.replace(/[0-9a-f]{6}\.bin$/, '000000.bin'))).status, 404);
    assert.strictEqual(pics.putKeyed('x', pic.bin), pics.putKeyed('x', Buffer.from('other')), 'same key, same address');
  });

  await step('somebody rings: the camera on all panels (awake, pictures change), then back as before', async () => {
    access.calls.length = 0;
    access.add({
      id: 'bell', name: 'Zvonek tlacitko', zone: 'home', class: 'sensor', driverId: 'homey:app:com.amazon.ring:doorbell',
      capabilities: ['alarm_generic', 'alarm_motion'],
      capabilitiesObj: { alarm_generic: { value: false }, alarm_motion: { value: false } },
      images: [{ type: 'camera', id: 'Zvonek tlacitko', imageObj: { url: '/api/image/ring' } }],
    });
    access.add({
      id: 'cam', name: 'Kamera vchod', zone: 'home', class: 'camera', driverId: 'homey:app:com.onvif:camera',
      capabilities: [], capabilitiesObj: {}, images: [{ type: 'camera', id: 'cam', imageObj: { url: '/api/image/cam' } }],
    });
    const lists = manager.cameraList();
    assert.deepStrictEqual(lists.bells.map(b => b.id), ['bell']);
    assert.deepStrictEqual(lists.cams.map(c => c.id).sort(), ['bell', 'cam']);
    assert.deepStrictEqual(manager.camEventSettings('ring'), { triggerId: 'none', cameraId: 'same', seconds: '10', frames: '1', text: 'Někdo zvoní' });
    assert.deepStrictEqual(manager.camEventSettings('motion'), { triggerId: 'none', cameraId: 'same', seconds: '10', frames: '3', text: 'Pohyb venku' });
    assert.deepStrictEqual(lists.motions.map(m => m.id), ['bell']);
    // Ring: the old snapshot is skipped, a new one comes after asking
    const old = testPicture('jpeg', 720, 720, [10, 10, 10]);
    const fresh = [testPicture('jpeg', 720, 720, [200, 30, 30]), testPicture('jpeg', 720, 720, [30, 200, 30])];
    let shot = -1;
    access.pictures = { '/api/image/ring': () => (shot < 0 ? old : fresh[Math.min(shot, 1)]) };
    access.onSnapshot = () => { shot++; };
    const k = new FakePlate('kuchyn', password);
    const w = new FakePlate('wc', password);
    await k.connect();
    await w.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page') && w.received.find(m => m.cmd === 'page'), 3000, 'pages');
    k.state('idle', 'short'); // the kitchen panel is in its screen saver
    await sleep(150);
    await manager.setCamEvent('ring', { triggerId: 'bell', seconds: '5', frames: '3' });
    const mk = k.mark();
    const mw = w.mark();
    access.trigger('bell', 'alarm_generic', true);
    await waitFor(() => k.objects(mk).find(o => o.page === 0 && o.id === 240 && o.obj === 'obj'), 2000, 'overlay');
    assert(k.since(mk).some(m => m.cmd === 'idle' && m.payload === 'off'), 'woken');
    const head = k.objects(mk).find(o => o.page === 0 && o.id === 242);
    assert(/^Někdo zvoní • \d\d:\d\d$/.test(head.text), head.text);
    const img = await waitFor(() => k.objects(mk).find(o => o.page === 0 && o.id === 244 && o.src), 3000, 'picture');
    assert(w.objects(mw).find(o => o.page === 0 && o.id === 244 && o.src), 'on every panel');
    assert(access.calls.some(c => c.snapshot), 'asked Ring for a snapshot');
    const bin = (await httpGet(img.src)).body;
    assert.deepStrictEqual(lvglHeader(bin), { cf: 4, w: 424, h: 424 });
    assert.deepStrictEqual([img.x, img.y], [28, 56]);
    const first = bin.readUInt16LE(4);
    assert(first >> 11 > 20, 'not the old dark snapshot');
    assert(k.objects(mk).find(o => o.page === 0 && o.id === 243 && o.hidden === 1), 'loading text hidden');
    // ends: removed, the kitchen goes back to its screen saver, the WC stays awake
    await waitFor(() => k.since(mk).find(m => m.cmd === 'p0b240.delete'), 4000, 'removed');
    await waitFor(() => k.since(mk).find(m => m.cmd === 'idle' && m.payload === 'short'), 1000, 'back to the saver');
    assert(!w.since(mw).some(m => m.cmd === 'idle' && m.payload === 'short'), 'WC was awake');
    access.trigger('bell', 'alarm_generic', false);
    // the test button with another camera; a touch closes it on that panel, awake
    access.pictures['/api/image/cam'] = () => testPicture('jpeg', 640, 480, [0, 0, 250]);
    await manager.setCamEvent('ring', { cameraId: 'cam' });
    const m2 = k.mark();
    const r = await manager.camEvent('ring');
    assert.strictEqual(r.panels >= 2, true);
    const camImg = await waitFor(() => k.objects(m2).find(o => o.page === 0 && o.id === 244 && o.src), 3000, 'camera picture');
    assert.deepStrictEqual(lvglHeader((await httpGet(camImg.src)).body), { cf: 4, w: 480, h: 360 });
    k.event('p0b240', 'up');
    await waitFor(() => k.since(m2).find(m => m.cmd === 'p0b240.delete'), 2000, 'closed by touch');
    await sleep(1500);
    assert.strictEqual(k.since(m2).filter(m => m.cmd === 'p0b240.delete').length, 1, 'not again on this panel');
    // nothing to show: an error, no overlay
    await sleep(2000); // that show ends
    // motion outside: Kamera vchod, 3 pictures; the doorbell during it: Ring takes over with one picture
    await manager.setCamEvent('ring', { triggerId: 'bell', cameraId: 'same', seconds: '5', frames: '1' });
    await manager.setCamEvent('motion', { triggerId: 'bell', cameraId: 'cam', seconds: '10', frames: '3' });
    let n = 0;
    access.pictures['/api/image/cam'] = () => testPicture('jpeg', 640, 480, [0, 0, 60 + 60 * (n++ % 3)]);
    shot = -1;
    const m3 = k.mark();
    access.trigger('bell', 'alarm_motion', true);
    await waitFor(() => k.objects(m3).filter(o => o.page === 0 && o.id === 244 && o.src).length >= 3, 4000, 'three motion pictures');
    const motionHead = k.objects(m3).find(o => o.page === 0 && o.id === 242);
    assert(/^Pohyb venku • /.test(motionHead.text), motionHead.text);
    access.trigger('bell', 'alarm_motion', false);
    const m4 = k.mark();
    access.trigger('bell', 'alarm_generic', true);
    await waitFor(() => k.objects(m4).find(o => o.page === 0 && o.id === 242 && /^Někdo zvoní/.test(o.text)), 2000, 'doorbell takes over');
    const ringImg = await waitFor(() => k.objects(m4).find(o => o.page === 0 && o.id === 244 && o.src), 3000, 'ring picture');
    assert.deepStrictEqual(lvglHeader((await httpGet(ringImg.src)).body), { cf: 4, w: 424, h: 424 }, 'the Ring camera');
    access.trigger('bell', 'alarm_motion', true); // motion during the doorbell: nothing changes
    await waitFor(() => k.since(m4).find(m => m.cmd === 'p0b240.delete' && k.since(m4).indexOf(m) > 0
      && k.objects(m4).some(o => o.id === 242 && /^Někdo/.test(o.text))), 5000, 'doorbell ended');
    const pictures = k.objects(m4).filter(o => o.page === 0 && o.id === 244 && o.src);
    assert.strictEqual(pictures.length, 1, 'one picture for the doorbell');
    assert(!k.objects(m4).some(o => o.id === 242 && /^Pohyb/.test(o.text)), 'motion did not take over');
    assert.strictEqual(k.since(m4).filter(m => m.cmd === 'p0b240.delete').length, 2, 'replaced once (no blink), removed once at the end');
    access.trigger('bell', 'alarm_motion', false);
    access.trigger('bell', 'alarm_generic', false);
    await manager.setCamEvent('ring', { triggerId: 'none', cameraId: 'same' });
    await manager.setCamEvent('motion', { triggerId: 'none', cameraId: 'same' });
    await assert.rejects(() => manager.camEvent('ring'), /není vybrané/);
    access.onSnapshot = null;
    await k.end();
    await w.end();
  });

  await step('album art / station logo on Now playing and the radio page', async () => {
    assert.deepStrictEqual(manager.options(), { albumArt: false }, 'off by default');
    await manager.setOptions({ albumArt: true });
    const before = manager.getConfig('kuchyn');
    await manager.setConfig('kuchyn', {
      ...before, radioId: 'kradio', speakerId: 'kspeaker',
      pages: [{ name: 'Hudba', tiles: [{ type: 'nowplaying' }, { type: 'radio' }, { type: 'volup' }, { type: 'voldown' }] }],
    });
    const sp = access.devices().kspeaker;
    sp.images = [{ type: 'media', id: 'albumart', imageObj: { url: '/api/image/art' } }];
    access.pictures['/api/image/art'] = testPicture('png', 600, 600, [240, 180, 0]);
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    k.state('idle', 'short');
    await sleep(200);
    k.state('idle', 'off');
    await sleep(200);
    assert(!k.received.some(m => m.cmd === 'backlight'), 'full brightness, saver the same: no backlight commands (as before 1.22)');
    const ctl = manager.controller('kuchyn');
    let mark = k.mark();
    access.trigger('kspeaker', 'speaker_track', 'Evropa 2 - Flashback');
    const tileArt = await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 200 && o.src), 4000, 'tile art');
    const radioArt = k.objects(mark).find(o => o.page === 5 && o.id === 7 && o.src);
    assert(radioArt, 'radio page art');
    const s = ctl.layout.artSizes().map(x => x.size).sort((a, b) => a - b);
    assert(s.includes(56), JSON.stringify(s));
    const tileHdr = lvglHeader((await httpGet(tileArt.src)).body);
    assert.strictEqual(tileHdr.w, tileHdr.h, 'square');
    assert(tileHdr.w >= 40 && tileHdr.w <= 120, JSON.stringify(tileHdr));
    assert(k.objects(mark).find(o => o.page === 1 && o.id === 60 && o.hidden === 1), 'note icon hidden');
    const name = k.objects(mark).find(o => o.page === 1 && o.id === 80 && o.x !== undefined);
    assert.strictEqual(name.x, 10 + tileHdr.w + 12, 'text moved right');
    assert.deepStrictEqual(lvglHeader((await httpGet(radioArt.src)).body), { cf: 4, w: 56, h: 56 });
    // a redraw keeps it
    mark = k.mark();
    await ctl.refresh({ force: true });
    const drawing = validateDrawing(k.lastDrawing().msgs);
    assert.strictEqual(drawing.get('p1b200').src, tileArt.src, 'same address after a redraw');
    assert.strictEqual(drawing.get('p1b60').hidden, 1);
    // no picture any more (LINE IN): the note again
    access.pictures['/api/image/art'] = null;
    mark = k.mark();
    access.trigger('kspeaker', 'speaker_track', 'LINE IN');
    await waitFor(() => k.objects(mark).find(o => o.page === 1 && o.id === 200 && o.hidden === 1), 4000, 'art hidden');
    assert(k.objects(mark).find(o => o.page === 1 && o.id === 60 && o.hidden === 0), 'note back');
    assert(k.objects(mark).find(o => o.page === 5 && o.id === 7 && o.hidden === 1), 'radio art hidden');
    // switched off: no pictures, no picture objects
    mark = k.mark();
    sp.images = [{ type: 'media', id: 'albumart', imageObj: { url: '/api/image/art' } }];
    access.pictures['/api/image/art'] = testPicture('png', 600, 600, [240, 180, 0]);
    await manager.setOptions({ albumArt: false });
    await waitFor(() => k.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'redraw without art');
    await sleep(300);
    const plain = validateDrawing(k.lastDrawing().msgs);
    assert(![...plain.values()].some(o => o.obj === 'img'), 'no img objects');
    access.trigger('kspeaker', 'speaker_track', 'Something else');
    await sleep(2500);
    assert(!k.objects(mark).some(o => o.src), 'nothing loaded');
    sp.images = [];
    await manager.setConfig('kuchyn', before);
    await k.end();
  });

  await step('the weather page: the weather station now, the forecast for four days', async () => {
    // texts and icons
    assert.deepStrictEqual(wxDescribe(0, true), { text: 'Jasno', icon: 'weather-sunny', tone: 'sun' });
    assert.strictEqual(wxDescribe(0, false).icon, 'weather-night');
    assert.strictEqual(wxDescribe(73).text, 'Sněžení');
    assert.strictEqual(wxDescribe(96).icon, 'weather-lightning-rainy');
    assert.deepStrictEqual([windText(288), windText(null, 'NW'), windText(45), windText(null, 'SSE')], ['Z', 'SZ', 'SV', 'JJV']);
    for (const code of [0, 1, 2, 3, 45, 51, 56, 61, 63, 65, 66, 71, 73, 75, 77, 80, 82, 85, 95, 99]) {
      const d = wxDescribe(code);
      assert(d.text && require('../lib/layout').ICON[d.icon], `code ${code}`);
    }
    access.add({
      id: 'meteo', name: 'Meteostanice', zone: 'home', class: 'sensor', driverId: 'homey:app:com.weatherunderground:weather',
      capabilities: ['measure_temperature', 'measure_temperature.feelsLike', 'measure_humidity', 'measure_pressure', 'measure_wind_angle',
        'measure_wind_strength', 'measure_gust_strength', 'measure_rain', 'measure_rain.total', 'measure_wind_direction'],
      capabilitiesObj: {
        measure_temperature: { value: -1.2 }, 'measure_temperature.feelsLike': { value: -4.3 }, measure_humidity: { value: 92 },
        measure_pressure: { value: 1025 }, measure_wind_angle: { value: 288 }, measure_wind_strength: { value: 7 },
        measure_gust_strength: { value: 19 }, measure_rain: { value: 0 }, 'measure_rain.total': { value: 0.3 }, measure_wind_direction: { value: 'W' },
      },
    });
    assert.deepStrictEqual(manager.weatherSettings(), { stationId: 'auto' });
    assert.strictEqual(manager.weatherStationId(), 'meteo', 'found by itself');
    {
      const devs = access.devices();
      const r = M.resolvePanel(M.normalizeConfig({ pages: [{ tiles: [{ type: 'device', id: 'meteo', caps: ['measure_temperature'] }, { type: 'device', id: 'ksensor' }] }] }), devs, access.zones(), 'kuchyn');
      assert.strictEqual(r.saverSensorId, 'ksensor', 'the saver takes the room thermometer, not the station on the panel');
    }
    assert.strictEqual(manager.settingsState('x').weather.stations[0].name, 'Meteostanice');
    const before = manager.getConfig('kuchyn');
    await manager.setConfig('kuchyn', {
      ...before,
      pages: [{ name: 'Světla', tiles: [{ type: 'device', id: 'k1' }] }, { name: 'Hudba', tiles: [{ type: 'volume' }] }, { name: 'Počasí', kind: 'weather', tiles: [{ type: 'lights' }] }],
    });
    assert.deepStrictEqual(manager.getConfig('kuchyn').pages[2], { name: 'Počasí', kind: 'weather', tiles: [] }, 'a weather page has no tiles');
    const k = new FakePlate('kuchyn', password);
    await k.connect();
    await waitFor(() => k.received.find(m => m.cmd === 'page'), 2000, 'page');
    await waitFor(() => wxCalls.length, 2000, 'forecast asked');
    assert(/latitude=50\.323&longitude=12\.730/.test(wxCalls[0]), wxCalls[0]);
    await waitFor(() => k.objects().some(o => o.page === 3 && o.id === 70 && /°/.test(o.text || '')), 3000, 'forecast on the panel');
    const drawing = validateDrawing(k.lastDrawing().msgs);
    const t = id => drawing.get(`p3b${id}`).text;
    assert.strictEqual(t(3), '-1,2 °C', 'the station');
    assert.strictEqual(t(4), 'pocitově -4,3 °C • Zataženo');
    assert.strictEqual(t(5), '6° / -4°', 'today from the forecast');
    assert.strictEqual(t(6), 'nárazy 19 km/h');
    assert.deepStrictEqual([30, 31, 32, 33].map(t), ['92 %', '1025 hPa', '7 km/h Z', '0,3 mm']);
    assert.deepStrictEqual([50, 51, 52, 53].map(t).map(x => x.split(' ')[0]), ['Dnes', ...[1, 2, 3].map(n => ['Ne', 'Po', 'Út', 'St', 'Čt', 'Pá', 'So'][new Date(Date.now() + n * 86400000).getDay()])], 'yesterday skipped');
    assert.deepStrictEqual([70, 71, 72, 73].map(t), ['6° / -4°', '2° / -2°', '2° / -1°', '3° / 0°']);
    assert.deepStrictEqual([80, 81, 82, 83].map(t), ['sucho', '2,4 mm', '35 %', '13 mm']);
    assert.strictEqual(t(61), require('../lib/layout').ICON['weather-snowy']);
    assert.strictEqual(drawing.get('p0b13').text, 'Počasí', 'its tab');
    // the screen saver: inside (the room's thermometer) and outside (the weather station) instead of the humidity
    assert.strictEqual(t(3) && drawing.get('p8b6').text, '-1,2 °C', 'outside on the saver');
    assert.strictEqual(drawing.get('p8b9').text, 'venku');
    assert.strictEqual(drawing.get('p8b9').hidden, false);
    assert.strictEqual(drawing.get('p8b5').text, require('../lib/layout').ICON['weather-cloudy'], 'the sky now (code 3)');
    // the station measures: the page follows
    const mark = k.mark();
    access.trigger('meteo', 'measure_temperature', 0.4);
    access.trigger('meteo', 'measure_wind_strength', 12);
    await waitFor(() => k.objects(mark).find(o => o.page === 3 && o.id === 3 && o.text === '0,4 °C'), 2000, 'new temperature');
    await waitFor(() => k.objects(mark).find(o => o.page === 8 && o.id === 6 && o.text === '0,4 °C'), 2000, 'saver follows');
    assert(k.objects(mark).find(o => o.page === 3 && o.id === 32 && o.text === '12 km/h Z'));
    assert(k.since(mark).filter(m => m.cmd === 'jsonl').length <= 3, 'few updates for both values');
    // no station: the forecast's own values
    await manager.setWeather({ stationId: 'none' });
    const m2 = k.mark();
    await manager.controller('kuchyn').weatherChanged();
    await waitFor(() => k.objects(m2).find(o => o.page === 3 && o.id === 3), 2000, 'update');
    assert.strictEqual(k.objects(m2).find(o => o.page === 3 && o.id === 3).text, '-2,4 °C');
    assert.strictEqual(k.objects(m2).find(o => o.page === 3 && o.id === 30).text, '88 %');
    await manager.setWeather({ stationId: 'auto' });
    // the forecast stops when no panel shows the weather page
    assert(weatherService.timer, 'refresh planned');
    await manager.setConfig('kuchyn', before);
    assert(!weatherService.timer, 'no more forecast');
    await k.end();
  });

  await step('Zhasnout dům: every light in the house, the panel asks first, then only what is on goes off', async () => {
    const before = manager.getConfig('wc');
    assert.deepStrictEqual(M.normalizeConfig({ pages: [{ tiles: [{ type: 'alloff', scope: 'home', except: ['l9'] }, { type: 'alloff' }] }] }).pages[0].tiles,
      [{ type: 'alloff', scope: 'home', except: ['l9'] }, { type: 'alloff' }], 'both on one page');
    await manager.setConfig('wc', { ...before, pages: [{ name: 'WC', tiles: [{ type: 'device', id: 'w1' }, { type: 'alloff', scope: 'home', except: ['l7'] }] }] });
    const all = M.houseLights(access.devices()).map(d => d.id);
    const tile = manager.controller('wc').model.pages[0].tiles[1];
    assert.strictEqual(tile.members.length, all.length - 1, 'whole house without the exception');
    assert(!tile.members.some(m => m.id === 'l7'));
    assert(!tile.members.some(m => m.id === 'lgroup'), 'no group devices');
    const lit = tile.members.filter(m => access.devices()[m.id].capabilitiesObj.onoff.value === true).map(m => m.id).sort();
    assert(lit.length >= 3, JSON.stringify(lit));
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const drawn = validateDrawing(w.lastDrawing().msgs);
    assert.strictEqual(drawn.get('p1b81').text, 'Zhasnout dům');
    assert.strictEqual(drawn.get('p1b101').text, `Svítí ${lit.length}`);
    access.calls.length = 0;
    let mark = w.mark();
    w.event('p1b21', 'up');
    const ask = await waitFor(() => w.objects(mark).find(o => o.page === 0 && o.id === 253), 2000, 'question');
    assert.strictEqual(ask.text, `V domě svítí ${lit.length} světla. Zhasnout?`.replace(`${lit.length} světla`, lit.length < 5 ? `${lit.length} světla` : `${lit.length} světel`));
    assert.strictEqual(access.calls.length, 0, 'nothing before the answer');
    w.event('p0b253', 'up', 1); // Zrušit
    await sleep(150);
    assert.strictEqual(access.calls.length, 0, 'cancelled');
    mark = w.mark();
    w.event('p1b21', 'up');
    await waitFor(() => w.objects(mark).find(o => o.page === 0 && o.id === 253), 2000, 'question again');
    w.event('p0b253', 'up', 0); // Zhasnout
    await waitFor(() => access.calls.filter(c => c.cap === 'onoff').length >= lit.length, 2000, 'switched off');
    assert.deepStrictEqual(access.calls.filter(c => c.cap === 'onoff').map(c => c.deviceId).sort(), lit, 'only what was on');
    assert(access.calls.every(c => c.value === false));
    await waitFor(() => w.objects(mark).find(o => o.page === 0 && o.id === 252 && o.text === 'Zhasnuto'), 1000, 'done');
    await waitFor(() => w.objects(mark).find(o => o.page === 1 && o.id === 101 && o.text === 'V domě je tma'), 2000, 'dark');
    // nothing on: no question
    mark = w.mark();
    w.event('p1b21', 'up');
    await waitFor(() => w.objects(mark).find(o => o.page === 0 && o.id === 252 && o.text === 'V domě nic nesvítí'), 2000, 'nothing on');
    for (const id of lit) access.trigger(id, 'onoff', true);
    await manager.setConfig('wc', before);
    await w.end();
  });

  await step('a flow button with a state device stays lit while the device is on (Moodo)', async () => {
    const before = manager.getConfig('wc');
    const btn = { type: 'button', id: 'bvent', name: 'Ventilátor', icon: 'fan', stateId: 'w2' };
    assert.deepStrictEqual(M.normalizeConfig({ pages: [{ tiles: [btn] }] }).pages[0].tiles, [btn], 'stateId kept');
    const gone = M.resolvePanel(M.normalizeConfig({ pages: [{ tiles: [{ ...btn, stateId: 'nothere' }] }] }), access.devices(), access.zones(), 'wc');
    assert.strictEqual(gone.pages[0].tiles[0].stateId, undefined, 'a device that is not there: an ordinary button');
    access.trigger('w2', 'onoff', false);
    await manager.setConfig('wc', { ...before, pages: [{ name: 'WC', tiles: [{ type: 'device', id: 'w1' }, btn] }] });
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'page');
    const drawn = validateDrawing(w.lastDrawing().msgs);
    assert.strictEqual(drawn.get('p1b81').text, 'Ventilátor');
    assert.strictEqual(drawn.get('p1b21').bg_color, '#1E252E', 'off: not lit');
    assert.strictEqual(drawn.get('p1b101').text, '');
    let mark = w.mark();
    access.trigger('w2', 'onoff', true);
    await waitFor(() => w.objects(mark).find(o => o.page === 1 && o.id === 21 && o.bg_color === '#3D8BFD'), 2000, 'lit while on');
    assert(w.objects(mark).find(o => o.page === 1 && o.id === 101 && o.text === 'Zapnuto'));
    mark = w.mark();
    access.trigger('w2', 'onoff', false);
    await waitFor(() => w.objects(mark).find(o => o.page === 1 && o.id === 21 && o.bg_color === '#1E252E'), 2000, 'dark when off');
    await waitFor(() => w.objects(mark).find(o => o.page === 1 && o.id === 101 && o.text === ''), 2000, 'no state text');
    pressed.length = 0;
    mark = w.mark();
    w.event('p1b21', 'up');
    await waitFor(() => pressed.length, 2000, 'flow card');
    assert.strictEqual(pressed[0].id, 'bvent');
    await waitFor(() => w.objects(mark).find(o => o.page === 1 && o.id === 21 && o.bg_color === '#3D8BFD'), 2000, 'lit after the tap');
    await sleep(900);
    assert(!w.objects(mark).find(o => o.page === 1 && o.id === 21 && o.bg_color === '#1E252E'), 'waits for the device, does not go dark after 0,7 s');
    await manager.setConfig('wc', before);
    await w.end();
  });

  await step('only the connection dropped (the panel kept running): no new drawing, only the values', async () => {
    panelInfo.uptime = '0m 1s';
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'drawn');
    const c = manager.controller('wc');
    const tile = c.model.pages[0].tiles.find(t => t.kind === 'light' || t.kind === 'switch');
    assert(tile, 'a light on the wc panel');
    c.drawnAt = Date.now() - 60 * 1000; // drawn a minute ago
    await w.end();
    await waitFor(() => !c.online, 2000, 'offline');
    assert(c.drawnAt, 'an older drawing stays known');
    const was = !!access.devices()[tile.deviceId].capabilitiesObj.onoff.value;
    access.trigger(tile.deviceId, 'onoff', !was); // changed while the panel was away
    // the panel ran all the time (long uptime): its objects are still there
    panelInfo.uptime = '1h 0m 0s';
    const w2 = new FakePlate('wc', password);
    await w2.connect();
    await waitFor(() => w2.received.find(m => m.cmd === 'jsonl'), 3000, 'values');
    await sleep(300);
    assert(!w2.received.some(m => m.cmd === 'clearpage'), 'nothing deleted');
    const objs = w2.objects();
    assert(objs.length > 0 && objs.every(o => !o.obj), 'no object created');
    const id = 20 + c.model.pages[0].tiles.findIndex(t => t.key === tile.key);
    assert(objs.find(o => o.page === 1 && o.id === id && o.bg_color), 'the changed light got its state');
    assert(objs.find(o => o.page === 0 && o.id === 3 && typeof o.text === 'string'), 'the clock');
    await w2.end();
    await waitFor(() => !c.online, 2000, 'offline again');
    // a camera picture that ended while the panel was away is taken off when it is back
    c.camera = { idleBefore: 'off' };
    await c.hideCamera();
    assert(c.cameraLeft, 'remembered');
    const w3 = new FakePlate('wc', password);
    await w3.connect();
    await waitFor(() => w3.received.find(m => m.cmd === 'p0b240.delete'), 3000, 'camera picture removed');
    assert(!w3.received.some(m => m.cmd === 'clearpage'));
    await w3.end();
    await waitFor(() => !c.online, 2000, 'offline 3');
    // it restarted meanwhile (short uptime): drawn again
    c.drawnAt = Date.now() - 60 * 1000;
    panelInfo.uptime = '0m 4s';
    const w4 = new FakePlate('wc', password);
    await w4.connect();
    await waitFor(() => w4.received.find(m => m.cmd === 'clearpage'), 3000, 'restarted: whole drawing');
    await waitFor(() => w4.received.find(m => m.cmd === 'page'), 3000, 'page');
    await w4.end();
    await waitFor(() => !c.online, 2000, 'offline 4');
    // a drawing sent just before the drop may not have arrived whole: drawn again
    panelInfo.uptime = '1h 0m 0s';
    c.drawnAt = Date.now() - 2000;
    const w5 = new FakePlate('wc', password);
    await w5.connect();
    await waitFor(() => w5.received.find(m => m.cmd === 'jsonl'), 3000, 'something');
    await w5.end();
    await waitFor(() => !c.online, 2000, 'offline 5');
    assert.strictEqual(c.drawnAt, null, 'a drawing that had just been sent counts as not arrived');
    const w6 = new FakePlate('wc', password);
    await w6.connect();
    await waitFor(() => w6.received.find(m => m.cmd === 'clearpage'), 3000, 'drawn again');
    await w6.end();
    access.trigger(tile.deviceId, 'onoff', was);
    panelInfo.uptime = '0m 1s';
  });

  await step('a long station list on the radio page: 11 at a time and Další 1/2, nothing created when turning', async () => {
    const names = ['Impuls', 'Evropa 2 - Flashback', 'Radiozurnal', 'Dvojka', 'Vltava', 'Frekvence 1', 'Kiss', 'Hitradio', 'Beat', 'Rock Zone',
      'Classic Praha', 'Country', 'Jazz', 'Blanik', 'Zurnal Sport', 'Wave', 'Jukebox', 'Bonton', 'Sunshine Live - 90er'];
    const values = names.map((n, i) => ({ id: `s${i}`, title: { en: n } }));
    access.devices().arx.capabilitiesObj.arylic_station.values = values;
    // layout alone: pages of 11 and the Další button as the 12th
    const radio = { presets: [], stations: values.map(v => ({ id: v.id, title: v.title.en })), station: 's15', current: null, power: null, sources: [], list: 'stations', cast: 'echo' };
    const lay = new Layout({ title: 'X', clock: '', pages: [{ name: 'Hudba', tiles: [{ kind: 'radio', key: 'radio:', name: 'Rádia' }] }], radio, speaker: { canPlay: true, canVolume: true, playing: true, volume: 0.2 } });
    const objs = lay.build();
    const btn = id => objs.find(o => o.page === 5 && o.id === id);
    assert.strictEqual(lay.entries.length, 19);
    assert(btn(31) && !btn(32), 'twelve buttons');
    assert.strictEqual(btn(31).text, 'Další 1/2');
    assert.strictEqual(btn(31).text_color, '#3D8BFD', 'what plays is on the next page');
    assert.strictEqual(btn(20).text, 'Impuls');
    lay.setListPage(1);
    const up = lay.radioPageUpdate();
    const u = id => up.find(o => o.page === 5 && o.id === id);
    assert.strictEqual(u(20).text, 'Country');
    assert.strictEqual(u(24).bg_color, '#3D8BFD', 'Wave plays: highlighted on page 2');
    assert.strictEqual(u(28).hidden, 1, 'the second page has 8');
    assert.strictEqual(u(31).text, 'Další 2/2');
    assert(up.every(o => !o.obj), 'only changes');
    assert.strictEqual(lay.listPageOf('s15'), 1);

    // on a panel: Další turns, a station of page 2 plays, the radio page opens where the station is
    await manager.attachDevice('chodba', fakeDevice('Panel chodba'));
    const before = manager.getConfig('chodba');
    const x = new FakePlate('chodba', password);
    await x.connect();
    await waitFor(() => x.received.find(m => m.cmd === 'page'), 2000, 'page');
    let mark = x.mark();
    await manager.setConfig('chodba', { ...before, radioId: 'none', speakerId: 'echo1', pages: [{ name: 'Hudba', tiles: [{ type: 'radio' }, { type: 'play' }] }] });
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page'), 3000, 'drawn');
    const drawn = validateDrawing(x.lastDrawing().msgs);
    assert.strictEqual(drawn.get('p5b31').text, 'Další 1/2');
    x.event('p1b20', 'up');
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page' && m.payload === '5'), 2000, 'radio page');
    mark = x.mark();
    x.event('p5b31', 'up');
    await waitFor(() => x.objects(mark).find(o => o.page === 5 && o.id === 20 && o.text === 'Country'), 2000, 'page 2');
    assert(!x.since(mark).some(m => m.cmd === 'clearpage'), 'no redraw');
    assert(x.objects(mark).every(o => !o.obj), 'nothing created');
    access.calls.length = 0;
    x.event('p5b23', 'up');
    await waitFor(() => access.calls.length, 2000, 'played');
    assert.deepStrictEqual(access.calls[0], { deviceId: 'echo1', play: 'echo', station: 's14', title: 'Zurnal Sport' });
    mark = x.mark();
    x.event('p5b31', 'up');
    await waitFor(() => x.objects(mark).find(o => o.page === 5 && o.id === 20 && o.text === 'Impuls'), 2000, 'back to page 1');
    assert(x.objects(mark).find(o => o.page === 5 && o.id === 31 && o.text_color === '#3D8BFD'), 'Zurnal Sport plays on page 2');
    // leaving and opening again: the part with the station that plays
    x.event('p5b5', 'up');
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page' && m.payload === '1'), 2000, 'back');
    mark = x.mark();
    x.event('p1b20', 'up');
    await waitFor(() => x.since(mark).find(m => m.cmd === 'page' && m.payload === '5'), 2000, 'radio page again');
    assert(x.objects(mark).find(o => o.page === 5 && o.id === 20 && o.text === 'Country'), 'opens on page 2');
    // the same from the API (testing a speaker without touching the panel)
    access.calls.length = 0;
    assert.deepStrictEqual(await manager.controller('chodba').playStationById('s1'), { ok: true });
    assert.deepStrictEqual(access.calls[0], { deviceId: 'echo1', play: 'echo', station: 's1', title: 'Evropa 2 - Flashback' });
    await assert.rejects(manager.controller('chodba').playStationById('nope'), /seznamu/);
    await manager.setConfig('chodba', before);
    await x.end();
    await manager.detachDevice('chodba');
    access.devices().arx.capabilitiesObj.arylic_station.values = values.slice(0, 0).concat([{ id: 'r1', title: { en: 'Impuls' } }, { id: 'r2', title: { en: 'Evropa 2 - Flashback' } }]);
  });

  await step('a panel announcing itself twice on one connection is drawn once', async () => {
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'drawn');
    await sleep(300);
    const mark = w.mark();
    w.client.publish('hasp/wc/LWT', 'online');
    await sleep(500);
    assert(!w.since(mark).some(m => m.cmd === 'clearpage'), 'not drawn again');
    await w.end();
  });

  await step('a radio stream for Google goes through Homey: plain HEAD, redirects followed, sound passed on', async () => {
    const up = require('http').createServer((req, res) => {
      const base = `http://127.0.0.1:${up.address().port}`;
      if (req.method === 'HEAD') { res.writeHead(405); res.end(); return; } // like some radio servers
      if (req.url === '/go') { res.writeHead(302, { Location: `${base}/live` }); res.end(); return; }
      if (req.url === '/live') { res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'icy-name': 'X' }); res.write(Buffer.alloc(5000, 7)); setTimeout(() => res.end(), 50); return; }
      res.writeHead(404); res.end();
    });
    await new Promise(r => up.listen(0, '127.0.0.1', r));
    const src = `http://127.0.0.1:${up.address().port}/go`;
    const addr = manager.streamUrl(src);
    assert(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{24}\.mp3$/.test(addr), addr);
    assert.strictEqual(manager.streamUrl(src), addr, 'same stream, same address');
    const get = (url, method = 'GET') => new Promise((resolve, reject) => {
      const req = require('http').request(url, { method }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    const head = await get(addr, 'HEAD');
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.type, 'audio/mpeg');
    const body = await get(addr);
    assert.strictEqual(body.status, 200);
    assert.strictEqual(body.type, 'audio/mpeg');
    assert.strictEqual(body.body.length, 5000);
    assert.strictEqual((await get(addr.replace(/\/s\/[0-9a-f]+/, '/s/' + '0'.repeat(24)))).status, 404);
    await sleep(50);
    assert.strictEqual(pics.relays.size, 0, 'nothing left open');
    up.close();
  });

  await step('watching: a panel that does not answer twice is frozen, offline for long is offline, both come back', async () => {
    const reports = [];
    manager.onProblem = async r => reports.push(r);
    manager.startedAt = Date.now() - 10 * 60 * 1000;
    manager.answerMs = 300;
    manager.offlineMs = 200;
    manager.watchStates.clear();
    FAKE.answer = false; // answers only where the test says so
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'drawn');
    const plate = broker.plateInfo('wc');
    // says something now and then: alive, nothing asked
    let mark = w.mark();
    await manager.checkPanel('wc');
    assert(!w.since(mark).some(m => m.cmd === 'statusupdate'), 'a panel that talks is not asked');
    // silent for long: asked; answers
    plate.lastSeen = Date.now() - 10 * 60 * 1000;
    mark = w.mark();
    const answer = setInterval(() => {
      if (w.since(mark).some(m => m.cmd === 'statusupdate')) {
        w.client.publish('hasp/wc/state/statusupdate', JSON.stringify({ uptime: 999 }));
        clearInterval(answer);
      }
    }, 20);
    await manager.checkPanel('wc');
    clearInterval(answer);
    assert(w.since(mark).some(m => m.cmd === 'statusupdate'), 'asked');
    assert.strictEqual(manager.watchState('wc').strikes, 0, 'answered');
    // frozen: no answer twice -> one report
    plate.lastSeen = Date.now() - 10 * 60 * 1000;
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 0, 'one miss is not enough');
    plate.lastSeen = Date.now() - 10 * 60 * 1000;
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 1);
    assert.deepStrictEqual(reports[0], { node: 'wc', panel: 'Panel wc', state: 'problem', problem: 'zamrzl a nereaguje – odpoj ho na chvíli od napájení' });
    plate.lastSeen = Date.now() - 10 * 60 * 1000;
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 1, 'reported once');
    // it talks again: back
    w.client.publish('hasp/wc/state/idle', 'off');
    await sleep(100);
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 2);
    assert.strictEqual(reports[1].state, 'ok');
    assert.strictEqual(reports[1].problem, 'zase reaguje');
    // offline for long
    await w.end();
    await waitFor(() => !broker.isOnline('wc'), 2000, 'offline');
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 2, 'not yet');
    await sleep(250);
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 3);
    assert.strictEqual(reports[2].problem, 'je offline (vypnutý nebo bez Wi-Fi)');
    const w2 = new FakePlate('wc', password);
    await w2.connect();
    await waitFor(() => w2.received.find(m => m.cmd === 'jsonl'), 3000, 'back');
    await manager.checkPanel('wc');
    assert.strictEqual(reports.length, 4);
    assert.deepStrictEqual([reports[3].state, reports[3].problem], ['ok', 'je zase online']);
    await w2.end();
    manager.watchStates.clear();
    manager.onProblem = async () => {};
    FAKE.answer = true;
  });

  await step('the app restarts: a panel that kept the same drawing only gets the values, its page and saver taken over', async () => {
    panelInfo.uptime = '0m 1s';
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'drawn');
    const saved = store.get('drawings').wc;
    assert(saved && saved.key && saved.at, 'the drawing is kept in the settings');
    assert.strictEqual(saved.key, manager.controller('wc').drawingKey());
    // the app restarts (a new controller), the panel runs on (long uptime), shows the saver
    panelInfo.uptime = '2h 0m 0s';
    FAKE.page = 8;
    await manager.detachDevice('wc');
    let mark = w.mark();
    await manager.attachDevice('wc', fakeDevice('Panel wc'));
    await waitFor(() => w.since(mark).find(m => m.cmd === 'jsonl'), 3000, 'values');
    await sleep(300);
    assert(!w.since(mark).some(m => m.cmd === 'clearpage'), 'not drawn again');
    assert(w.objects(mark).every(o => !o.obj), 'nothing created');
    const c = manager.controller('wc');
    assert.strictEqual(c.page, 8);
    assert.strictEqual(c.saverActive, true, 'the saver is on it');
    // a drawing of other code (an update) or a restarted panel: drawn again
    FAKE.page = 1;
    store.set('drawings', { ...store.get('drawings'), wc: { key: 'older', at: saved.at } });
    await manager.detachDevice('wc');
    mark = w.mark();
    await manager.attachDevice('wc', fakeDevice('Panel wc'));
    await waitFor(() => w.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'other drawing');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'page'), 3000, 'page');
    panelInfo.uptime = '0m 3s';
    await manager.detachDevice('wc');
    mark = w.mark();
    await manager.attachDevice('wc', fakeDevice('Panel wc'));
    await waitFor(() => w.since(mark).find(m => m.cmd === 'clearpage'), 3000, 'restarted panel');
    await w.end();
    panelInfo.uptime = '0m 1s';
  });

  await step('screen off a while after the saver came on (panels without a sensor), back on a touch', async () => {
    const before = manager.getConfig('wc');
    assert.strictEqual(M.normalizeConfig({}).saverOff, 'never');
    assert.strictEqual(M.normalizeConfig({ saverOff: '5' }).saverOff, 'never', 'only the offered times');
    const w = new FakePlate('wc', password);
    await w.connect();
    await waitFor(() => w.received.find(m => m.cmd === 'page'), 2000, 'drawn');
    await manager.setConfig('wc', { ...before, saverOff: '10' });
    assert.strictEqual(manager.getConfig('wc').saverOff, '10', 'kept');
    const c = manager.controller('wc');
    assert.strictEqual(c.binding.saverOffMs, 10 * 60 * 1000);
    c.binding.saverOffMs = 200; // not 10 minutes in a test
    let mark = w.mark();
    w.state('idle', 'short');
    await sleep(100);
    assert(!w.since(mark).some(m => m.cmd === 'backlight' && /off/.test(m.payload)), 'the saver first');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'backlight' && JSON.parse(m.payload).state === 'off'), 2000, 'screen off');
    mark = w.mark();
    w.state('idle', 'off');
    await waitFor(() => w.since(mark).find(m => m.cmd === 'backlight' && JSON.parse(m.payload).state === 'on'), 2000, 'on again');
    assert.strictEqual(c.idleDark, false);
    // touched before the time: never off
    mark = w.mark();
    w.state('idle', 'short');
    await sleep(80);
    w.state('idle', 'off');
    await sleep(300);
    assert(!w.since(mark).some(m => m.cmd === 'backlight' && /off/.test(m.payload)), 'a touch in time keeps it on');
    await manager.setConfig('wc', before);
    await w.end();
  });

  await step('stopping the app removes all subscriptions', async () => {
    assert(access.listenerCount() > 0);
    await manager.stop();
    assert.strictEqual(access.listenerCount(), 0);
    assert(!broker.running);
  });

  const errors = logs.filter(l => /selhal|chyba|Error/i.test(l) && !/nedostupné|not authorized|too many levels/.test(l));
  console.log(`\n${passed} kroků prošlo${errors.length ? `, neočekávané chyby v logu:\n${errors.join('\n')}` : ''}`);
  if (errors.length) process.exitCode = 1;
}

main().catch(() => { process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
