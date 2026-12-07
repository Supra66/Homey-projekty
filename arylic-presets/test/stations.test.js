'use strict';

/* Station database tests: node test/stations.test.js (no Homey needed). */

const assert = require('assert');
const Module = require('module');
const path = require('path');
const { EventEmitter } = require('events');

// ------------------------------------------------------------ Homey mock

class MockDevice {
  constructor({ homey, id, name, caps = [] }) {
    this.homey = homey;
    this._id = id;
    this._name = name;
    this._caps = {};
    caps.forEach(c => { this._caps[c] = null; });
    this._options = {};
    this._store = {};
    this._settings = { address: '10.0.0.9' };
    this._listeners = {};
    this._available = true;
    this.logs = [];
  }
  getData() { return { id: this._id }; }
  getName() { return this._name; }
  getClass() { return 'speaker'; }
  getAvailable() { return this._available; }
  async setAvailable() { this._available = true; }
  async setUnavailable() { this._available = false; }
  hasCapability(c) { return c in this._caps; }
  async addCapability(c) { this._caps[c] = null; }
  async removeCapability(c) { delete this._caps[c]; delete this._listeners[c]; }
  getCapabilityValue(c) { return c in this._caps ? this._caps[c] : null; }
  async setCapabilityValue(c, v) {
    if (!(c in this._caps)) throw new Error(`no ${c}`);
    this._caps[c] = v;
  }
  async setCapabilityOptions(c, o) { this._options[c] = o; }
  registerCapabilityListener(c, fn) { this._listeners[c] = fn; }
  getStoreValue(k) { return this._store[k] === undefined ? null : this._store[k]; }
  async setStoreValue(k, v) { this._store[k] = v; }
  async unsetStoreValue(k) { delete this._store[k]; }
  getSetting(k) { return this._settings[k] === undefined ? null : this._settings[k]; }
  async setSettings(s) { Object.assign(this._settings, s); }
  async setAlbumArtImage() {}
  log(...a) { this.logs.push(a.join(' ')); }
  error(...a) { this.logs.push(`ERR ${a.join(' ')}`); }
}

class MockApp {
  constructor(homey) { this.homey = homey; }
  log() {}
  error(...a) { console.error(...a); }
}

const homeyModule = { Device: MockDevice, App: MockApp, Driver: class {} };
const origResolve = Module._resolveFilename;
Module._resolveFilename = function resolve(request, ...rest) {
  if (request === 'homey') return 'homey-mock';
  return origResolve.call(this, request, ...rest);
};
require.cache['homey-mock'] = { id: 'homey-mock', filename: 'homey-mock', loaded: true, exports: homeyModule };

const root = path.join(__dirname, '..');
const stations = require(path.join(root, 'lib/stations'));
const AppClass = require(path.join(root, 'app'));
const DeviceClass = require(path.join(root, 'drivers/preset_player/device'));
const locales = require(path.join(root, 'locales/cs.json'));

function translate(key, tokens) {
  let v = key.split('.').reduce((o, k) => (o ? o[k] : undefined), locales);
  if (typeof v !== 'string') return key;
  Object.entries(tokens || {}).forEach(([k, x]) => { v = v.replace(`__${k}__`, x); });
  return v;
}

function makeHomey() {
  const settings = new EventEmitter();
  const store = {};
  settings.get = k => (store[k] === undefined ? null : store[k]);
  settings.set = (k, v) => { store[k] = v; settings.emit('set', k); };
  const drivers = { preset_player: { devices: [], getDevices() { return this.devices; } } };
  const homey = {
    settings,
    __: translate,
    setTimeout: () => ({}),
    clearTimeout: () => {},
    setInterval: () => ({}),
    clearInterval: () => {},
    drivers: { getDrivers: () => drivers },
    images: { createImage: async () => { throw new Error('no images in tests'); } },
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
    i18n: { getLanguage: () => 'cs' },
    clock: { getTimezone: () => 'Europe/Prague' },
  };
  homey._drivers = drivers;
  return homey;
}

function mockClient() {
  const calls = [];
  return {
    calls,
    presetList: [],
    async playUrl(url) { calls.push(['url', url]); },
    async playPlaylist(url) { calls.push(['m3u', url]); },
    async playPreset(n) { calls.push(['preset', n]); },
    async resume() { calls.push(['resume']); },
    async pause() { calls.push(['pause']); },
    async getPresets() { return { method: 'test', list: this.presetList }; },
    async getTrackMeta() { return null; },
  };
}

async function makeDevice(homey, id, name) {
  const device = new DeviceClass({ homey, id, name });
  await device.onInit();
  device.client = mockClient();
  device._stopTimers();
  homey._drivers.preset_player.devices.push(device);
  return device;
}

const tick = () => new Promise(r => setImmediate(r));

const steps = [];
const step = (name, fn) => steps.push([name, fn]);

// ------------------------------------------------------------------ lib

step('cleanStations keeps valid entries with ids', () => {
  const list = stations.cleanStations([
    { name: ' Radio  1 ', url: 'https://a.example/stream' },
    { name: 'bad', url: 'ftp://x' },
    { name: '', url: 'http://b.example/live.mp3' },
    { id: 'same', name: 'C', url: 'https://c.example/' },
    { id: 'same', name: 'D', url: 'https://d.example/' },
    null,
    { id: '_', name: 'E', url: 'https://e.example/' },
  ]);
  assert.strictEqual(list.length, 5);
  assert.strictEqual(list[0].name, 'Radio 1');
  assert.strictEqual(list[1].name, 'b.example/live.mp3');
  assert.strictEqual(list[2].id, 'same');
  assert.notStrictEqual(list[3].id, 'same');
  assert.notStrictEqual(list[4].id, '_');
  assert.ok(list.every(s => /^[A-Za-z0-9_-]+$/.test(s.id)));
});

step('isPlaylist only for .m3u', () => {
  assert.ok(stations.isPlaylist('http://x/list.m3u'));
  assert.ok(stations.isPlaylist('http://x/list.M3U?x=1'));
  assert.ok(!stations.isPlaylist('http://x/live.m3u8'));
  assert.ok(!stations.isPlaylist('http://x/stream.mp3'));
});

step('search falls back to the next server and dedupes', async () => {
  stations.resetHostCache();
  const asked = [];
  const get = async (host, p) => {
    asked.push(host);
    if (asked.length === 1) throw new Error('down');
    assert.ok(p.includes('name=Radio%20%C5%BEurn%C3%A1l'));
    return [
      { name: 'Radiožurnál', url: 'http://x/1', url_resolved: 'https://r/1', favicon: 'https://r/i.png', countrycode: 'CZ', codec: 'MP3', bitrate: 128 },
      { name: 'Copy', url: 'https://r/1' },
      { name: 'No URL', url: 'nothing' },
    ];
  };
  const r = await stations.searchStations('Radio žurnál', { get, resolveSrv: async () => { throw new Error('no srv'); } });
  assert.deepStrictEqual(asked, stations.FALLBACK_HOSTS.slice(0, 2));
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(r[0], { name: 'Radiožurnál', url: 'https://r/1', logo: 'https://r/i.png', country: 'CZ', codec: 'MP3', bitrate: 128 });
  assert.deepStrictEqual(await stations.searchStations('a', { get }), []);
});

step('search uses SRV servers first', async () => {
  stations.resetHostCache();
  const asked = [];
  await stations.searchStations('impuls', {
    get: async host => { asked.push(host); return []; },
    resolveSrv: async () => [{ name: 'nl9.api.radio-browser.info' }],
  });
  assert.deepStrictEqual(asked, ['nl9.api.radio-browser.info']);
});

step('autocomplete filters by name', () => {
  const list = [{ id: 'a', name: 'Impuls', url: 'https://i/x' }, { id: 'b', name: 'Kiss', url: 'https://k/x' }];
  assert.deepStrictEqual(stations.stationAutocomplete(list, 'imp').map(x => x.id), ['a']);
  assert.strictEqual(stations.stationAutocomplete(list, '').length, 2);
});

// --------------------------------------------------------- app + device

let homey;
let app;
let kitchen;
let bath;

step('devices start with the empty placeholder', async () => {
  homey = makeHomey();
  app = new AppClass(homey);
  homey.app = app;
  await app.onInit();
  kitchen = await makeDevice(homey, 'k1', 'Kuchyň');
  bath = await makeDevice(homey, 'b1', 'Koupelna');
  assert.ok(kitchen.hasCapability('arylic_station'));
  assert.ok(kitchen._listeners.arylic_station);
  assert.deepStrictEqual(kitchen._options.arylic_station.values.map(v => v.id), [stations.EMPTY_ID]);
  await assert.rejects(kitchen._listeners.arylic_station('_'), /prázdný/);
});

step('saving the list updates every device', async () => {
  const saved = app.setStations([
    { name: 'Impuls', url: 'https://ice.impuls.cz/impuls.mp3', logo: 'https://logo/impuls.png' },
    { name: 'Radiožurnál', url: 'https://rozhlas.cz/rz.m3u' },
  ]);
  await tick();
  assert.strictEqual(saved.length, 2);
  for (const d of [kitchen, bath]) {
    assert.deepStrictEqual(d._options.arylic_station.values.map(v => v.title.en), ['Impuls', 'Radiožurnál']);
  }
});

step('picking a station plays its stream and ends the preset', async () => {
  const [impuls] = app.getStations();
  kitchen._caps.arylic_preset = '3';
  await kitchen._listeners.arylic_station(impuls.id);
  assert.deepStrictEqual(kitchen.client.calls.pop(), ['url', 'https://ice.impuls.cz/impuls.mp3']);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), impuls.id);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_preset'), null);
  assert.strictEqual(kitchen.getStoreValue('lastKind'), 'station');
});

step('an .m3u station goes through the playlist command', async () => {
  const rz = app.getStations()[1];
  await bath.playStation(rz.id);
  assert.deepStrictEqual(bath.client.calls.pop(), ['m3u', 'https://rozhlas.cz/rz.m3u']);
});

step('status shows the station name when the stream has none', async () => {
  await kitchen._applyPlayerStatus({
    volume: 30, mute: false, playing: true, status: 'play', loop: 4, mode: 10, guest: false, title: '', artist: '', album: '', duration: 0, position: 0,
  });
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Impuls');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_album'), 'Impuls');
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), app.getStations()[0].id);
});

step('after switching stations the device may keep the old title: the new station is named until it reports something new', async () => {
  const stations = app.getStations();
  const ps = (title, artist) => ({
    volume: 30, mute: false, playing: true, status: 'play', loop: 4, mode: 10, guest: false, title, artist, album: '', duration: 0, position: 0,
  });
  await kitchen._applyPlayerStatus(ps('Radio Evropa 2 Flashback', 'vTuner'));
  await kitchen.playStation(stations[1].id);
  await kitchen._applyPlayerStatus(ps('Radio Evropa 2 Flashback', 'vTuner'));
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), stations[1].name, 'not the old title');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_artist'), '');
  await kitchen._applyPlayerStatus(ps('Song', 'Singer'));
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Song', 'its own title');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_artist'), 'Singer');
  await kitchen._applyPlayerStatus(ps('Radio Evropa 2 Flashback', 'Evropa 2'));
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Radio Evropa 2 Flashback', 'once it reported something new, the device counts');
  // a vTuner title on a station that is no vTuner link (started before the app knew the old title)
  await kitchen.unsetStoreValue('staleTitle');
  await kitchen._applyPlayerStatus(ps('Radio Evropa 2 Flashback', 'vTuner'));
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), stations[1].name);
  await kitchen.playStation(stations[0].id);
  await kitchen._applyPlayerStatus(ps('', ''));
});

step('another input ends the station', async () => {
  kitchen._netUntil = 0; // later than the first seconds of the stream
  await kitchen._applyPlayerStatus({
    volume: 30, mute: false, playing: true, status: 'play', loop: 4, mode: 40, guest: false, title: '', artist: '', album: '', duration: 0, position: 0,
  });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_source'), 'LINE-IN');
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), null);
});

step('switching to LINE from the picker ends the station too', async () => {
  const [impuls] = app.getStations();
  await kitchen.playStation(impuls.id);
  kitchen.client.switchMode = async () => {};
  await kitchen.setSource('LINE-IN', { fromCapability: true });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), null);
  // back to a station: the source follows at once, a late LINE status does not end it
  kitchen._caps.arylic_source = 'LINE-IN';
  await kitchen.playStation(impuls.id);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_source'), 'NET');
  await kitchen._applyPlayerStatus({
    volume: 30, mute: false, playing: true, status: 'play', loop: 4, mode: 40, guest: false, title: '', artist: '', album: '', duration: 0, position: 0,
  });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), impuls.id);
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Impuls');
  kitchen._netUntil = 0;
});

step('a preset ends the station', async () => {
  assert.ok(bath.getCapabilityValue('arylic_station'));
  await bath.playPreset(2);
  assert.strictEqual(bath.getCapabilityValue('arylic_station'), null);
  assert.strictEqual(bath.getCapabilityValue('arylic_preset'), '2');
  assert.strictEqual(bath.getStoreValue('lastKind'), 'preset');
});

step('play after stop restarts the last station', async () => {
  const [impuls] = app.getStations();
  await bath.playStation(impuls.id);
  bath._caps.arylic_source = 'NET';
  bath._lastPs = { status: 'stop' };
  await bath.setPlaying(true);
  assert.deepStrictEqual(bath.client.calls.pop(), ['url', impuls.url]);
});

step('a flow URL of a known station selects it, other URLs clear it', async () => {
  await kitchen.playUrl('https://rozhlas.cz/rz.m3u');
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), app.getStations()[1].id);
  await kitchen.playUrl('https://other/stream');
  assert.strictEqual(kitchen.getCapabilityValue('arylic_station'), null);
  assert.strictEqual(kitchen.getStoreValue('lastKind'), 'url');
});

step('removing the playing station clears it', async () => {
  const [impuls, rz] = app.getStations();
  assert.strictEqual(bath.getCapabilityValue('arylic_station'), impuls.id);
  app.setStations([rz]);
  await tick();
  assert.strictEqual(bath.getCapabilityValue('arylic_station'), null);
  assert.deepStrictEqual(bath._options.arylic_station.values.map(v => v.id), [rz.id]);
  await assert.rejects(bath.playStation(impuls.id), /už v seznamu/);
});

step('import takes presets with stream addresses once', async () => {
  kitchen.client.presetList = [
    { number: 1, name: 'Kiss', url: 'https://kiss/stream', picurl: 'https://kiss/logo.png' },
    { number: 2, name: 'Spotify', url: '' },
    { number: 3, name: 'RZ again', url: 'https://rozhlas.cz/rz.m3u' },
  ];
  bath.client.presetList = [{ number: 1, name: 'Kiss copy', url: 'https://KISS/stream' }];
  const r = await app.importPresets();
  await tick();
  assert.strictEqual(r.added, 1);
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(r.report.map(x => x.usable), [2, 1]);
  assert.strictEqual(app.getStations()[1].logo, 'https://kiss/logo.png');
});

step('test play of a search result on one device', async () => {
  await app.testStation('k1', { url: 'https://found/stream.aac' });
  assert.deepStrictEqual(kitchen.client.calls.pop(), ['url', 'https://found/stream.aac']);
  await assert.rejects(app.testStation('nope', { url: 'https://x' }), /nalezen/);
  await assert.rejects(app.testStation('k1', { url: 'javascript:1' }), /http/);
});

step('API module wires through', async () => {
  const api = require(path.join(root, 'api'));
  const list = await api.getStations({ homey: { app } });
  assert.strictEqual(list.length, 2);
  const saved = await api.putStations({ homey: { app }, body: { stations: list.slice(0, 1) } });
  assert.strictEqual(saved.length, 1);
  assert.deepStrictEqual((await api.getDevices({ homey: { app } })).map(d => d.name), ['Kuchyň', 'Koupelna']);
});

step('bass and treble appear when the board has them, and set the board', async () => {
  assert.ok(!kitchen.hasCapability('arylic_bass'), 'unknown board: no tone capabilities');
  await kitchen._syncToneCaps({ supported: ['bass', 'treble', 'led'], unsupported: ['balance'] }, { bass: 3, treble: -2 });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_bass'), 3);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_treble'), -2);
  const sent = [];
  kitchen.setBoardValue = async (key, value) => { sent.push([key, value]); };
  await kitchen._listeners.arylic_bass(5);
  await kitchen._listeners.arylic_treble(0);
  assert.deepStrictEqual(sent, [['bass', 5], ['treble', 0]]);
  await kitchen._setToneValue('bass', 5);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_bass'), 5);
  // read again: no double listener, settings values when the read had none
  kitchen._settings.treble = 4;
  await kitchen._syncToneCaps({ supported: ['bass', 'treble'], unsupported: [] });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_treble'), 4);
  // a board without them
  await bath._syncToneCaps({ supported: ['led'], unsupported: ['bass', 'treble'] });
  assert.ok(!bath.hasCapability('arylic_bass') && !bath.hasCapability('arylic_treble'));
  // a 2.1 board: the crossover as well
  await kitchen._syncToneCaps({ supported: ['bass', 'treble', 'crossfilter', 'crossfilter_freq'], unsupported: [] }, { bass: 5, treble: 4, crossfilter: true, crossfilter_freq: 116 });
  assert.strictEqual(kitchen.getCapabilityValue('arylic_crossover'), true);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_crossover_freq'), 116);
  sent.length = 0;
  await kitchen._listeners.arylic_crossover(false);
  await kitchen._listeners.arylic_crossover_freq(120);
  assert.deepStrictEqual(sent, [['crossfilter', false], ['crossfilter_freq', 120]]);
  await kitchen._setToneValue('crossfilter', false);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_crossover'), false);
  assert.ok(!bath.hasCapability('arylic_crossover'), 'not on boards without it');
  await kitchen._syncToneCaps({ supported: ['led'], unsupported: ['treble'] });
  assert.ok(kitchen.hasCapability('arylic_bass') && !kitchen.hasCapability('arylic_treble'), 'only what the board lacks goes');
});

step('LINE IN fed by another Arylic: named after it, shows what it plays', async () => {
  app.setLineIns({ k1: { from: 'b1', name: 'Centrální rádio' }, b1: { from: 'b1' }, x: { name: 'nothing' } });
  await tick();
  assert.deepStrictEqual(app.getLineIns(), { k1: { from: 'b1', name: 'Centrální rádio' } }, 'only real links');
  assert.strictEqual(kitchen._sourceTitle('LINE-IN'), 'Centrální rádio');
  assert.strictEqual(kitchen._sourceTitle('BT'), 'Bluetooth');
  assert.ok(kitchen.getSourceAutocomplete('centr').some(x => x.id === 'LINE-IN' && x.name === 'Centrální rádio'));
  // the central radio (bath here) plays a station
  bath._caps.speaker_track = 'Evropa 2 - Flashback';
  bath._caps.speaker_artist = 'Evropa 2';
  bath._artUrl = 'https://logo/e2.png';
  kitchen._netUntil = 0;
  const lineStatus = {
    volume: 30, mute: false, playing: true, status: 'play', loop: 4, mode: 40, guest: false, title: '', artist: '', album: '', duration: 0, position: 0,
  };
  await kitchen._applyPlayerStatus(lineStatus);
  assert.strictEqual(kitchen.getCapabilityValue('arylic_source'), 'LINE-IN');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Evropa 2 - Flashback');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_artist'), 'Evropa 2');
  assert.strictEqual(kitchen.getCapabilityValue('speaker_album'), 'Centrální rádio');
  // a new song on the central radio shows at once
  bath._lastPs = { ...lineStatus, mode: 10, title: 'Holky z naší školky', artist: 'Lucie Bílá' };
  bath._shownKey = 'old';
  await bath._applyPlayerStatus({ ...lineStatus, mode: 10, title: 'Holky z naší školky', artist: 'Lucie Bílá' });
  await tick();
  await tick();
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Holky z naší školky');
  // a device that has not answered a status yet still shows the central radio's song
  const ps0 = kitchen._lastPs;
  kitchen._lastPs = null;
  bath._caps.speaker_track = 'Adeste fideles';
  app.lineSourceChanged(bath);
  await tick();
  await tick();
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'Adeste fideles');
  kitchen._lastPs = ps0;
  assert.ok(app.diagnostics().some(x => x.name && 'lastPoll' in x), 'diagnostics');
  // nothing linked: LINE IN as before
  app.setLineIns({});
  await tick();
  await kitchen._applyPlayerStatus(lineStatus);
  assert.strictEqual(kitchen.getCapabilityValue('speaker_track'), 'LINE IN');
  assert.strictEqual(kitchen._sourceTitle('LINE-IN'), 'LINE IN');
});

step('songs from USB: file names become title and artist', async () => {
  const { fileTitle } = require('../lib/player');
  assert.deepStrictEqual(fileTitle('Sheryl Crow-Blue Christmas.mp3', ''), { title: 'Blue Christmas', artist: 'Sheryl Crow' });
  assert.deepStrictEqual(fileTitle('01 - Michael Bublé - Holly Jolly Christmas.flac', ''), { title: 'Holly Jolly Christmas', artist: 'Michael Bublé' });
  assert.deepStrictEqual(fileTitle('03. Last Christmas.mp3', 'Unknown'), { title: 'Last Christmas', artist: '' });
  assert.deepStrictEqual(fileTitle('Jay-Z - Empire State.mp3', ''), { title: 'Empire State', artist: 'Jay-Z' });
  assert.deepStrictEqual(fileTitle('Lucie Bílá-Holky z naší školky.mp3', 'Lucie Bílá'), { title: 'Holky z naší školky', artist: 'Lucie Bílá' });
  assert.deepStrictEqual(fileTitle('Evropa 2 - Flashback', ''), { title: 'Evropa 2 - Flashback', artist: '' }, 'stream titles stay');
  assert.deepStrictEqual(fileTitle("Ashanti- Ashanti's Christmas- 03 Hey Santa.mp3", ''), { title: 'Hey Santa', artist: 'Ashanti', album: "Ashanti's Christmas" });
  assert.deepStrictEqual(fileTitle('07-Mariah Carey-All I Want.mp3', ''), { title: 'All I Want', artist: 'Mariah Carey' });
  assert.deepStrictEqual(fileTitle('Karel Gott__Adeste fideles.mp3', ''), { title: 'Adeste fideles', artist: 'Karel Gott' });
  const { parsePlayerStatus } = require('../lib/player');
  const hex = x => Buffer.from(x, 'utf8').toString('hex');
  const ps = parsePlayerStatus({ status: 'play', mode: '11', vol: '30', Title: hex("Ashanti- Ashanti's Christmas- 03 Hey Santa.mp3"), Artist: hex('Unknown'), Album: hex('') });
  assert.deepStrictEqual([ps.title, ps.artist, ps.album], ['Hey Santa', 'Ashanti', "Ashanti's Christmas"]);
  assert.deepStrictEqual(fileTitle('Bohemian Rhapsody', 'Queen'), { title: 'Bohemian Rhapsody', artist: 'Queen' });
});

(async () => {
  let failed = 0;
  for (const [name, fn] of steps) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}\n     ${err.stack.split('\n').slice(0, 3).join('\n     ')}`);
    }
  }
  console.log(failed ? `${failed} failed` : `all ${steps.length} passed`);
  process.exit(failed ? 1 : 0);
})();
