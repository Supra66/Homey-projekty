'use strict';

const {
  Layout, ICON, toJsonl, chunkLines, RADIO_PAGE, DIMMER_PAGE, THERMO_PAGE, SAVER_PAGE, TONE_PAGE, SWATCHES, WHITES,
} = require('./layout');
const M = require('./model');
const { clean } = require('./text');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** The code that draws: a drawing kept from an older version of it counts as different. */
const DRAWING_CODE = crypto.createHash('sha1')
  .update(['layout.js', 'text.js'].map(f => { try { return fs.readFileSync(path.join(__dirname, f)); } catch (e) { return f; } }).join('|'))
  .digest('hex');
const { forPanel, signature } = require('./picture');
const { STATION_CAPS } = require('./weather');

const OBJ_RE = /^state\/p(\d+)b(\d+)$/;
const VOLUME_STEP = 0.05;
const VOLUME_HOLD_STEP = 0.03;
const THERMO_DELAY = 800; // ms after the last - / + before the target goes to Homey
const TONE_DELAY = 400; // the same for bass and treble
const TONE_KEYS = { bass: 'arylic_bass', treble: 'arylic_treble', xover: 'arylic_crossover', xfreq: 'arylic_crossover_freq' };
const TONE_RANGE = { bass: [-10, 10, 1], treble: [-10, 10, 1], xfreq: [50, 300, 10] };
const FLASH_MS = 700; // how long a flow button lights up
const STATE_WAIT_MS = 6000; // a button with a state device stays lit this long for the device to report it is on
const WAKE_REPEAT = 5000; // while a sensor sees motion the screen is woken this often, so it never dims

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

/**
 * Drives one panel: draws its pages, keeps them in step with Homey and turns
 * touches into Homey actions.
 */

/** Camera picture over everything (page 0): ids CAMERA_ID … +4, the picture below a title bar. */
const CAMERA_ID = 240;
const CAMERA_TOP = 56;

class PanelController {

  /**
   * @param {object} opts
   * @param {string} opts.node        openHASP plate name (MQTT topic hasp/<node>/)
   * @param {object} opts.broker      PanelBroker
   * @param {object} opts.access      HomeyAccess (devices, zones, subscriptions)
   * @param {function} opts.getConfig returns this panel's settings
   * @param {function} opts.clock     returns the time text, e.g. "08:15"
   */
  constructor({
    node, broker, access, getConfig, clock, date, log, error, onBacklight, onButton, pics = null, weather = null, today = null,
    artEnabled = () => false, onDrawn = () => {},
  }) {
    this.node = node;
    this.onDrawn = onDrawn; // (key, at): a whole drawing was sent (key null: one is being sent)
    this.artEnabled = artEnabled; // album art on the panels (app setting, off by default)
    // the weather page: { service: WeatherService, stationId: () => device id or null }
    this.weather = weather;
    this.today = today || (() => new Date().toISOString().slice(0, 10));
    this.pics = pics; // PicServer for album art and camera pictures
    this.art = null; // { size: url } of the speaker's album art
    this.broker = broker;
    this.access = access;
    this.getConfig = getConfig;
    this.clock = clock || (() => '');
    this.date = date || (() => '');
    this.saverActive = false;
    this.beforeSaver = 1;
    this.log = (...a) => (log || (() => {}))(`[${node}]`, ...a);
    this.error = (...a) => (error || (() => {}))(`[${node}]`, ...a);
    this.onBacklight = onBacklight || (() => {});
    this.onButton = onButton || (async () => {});
    this.live = {}; // deviceId -> { cap: value } from subscriptions
    this.unsubs = [];
    this.wakeUnsubs = [];
    this.wakeKey = null;
    this.motion = {}; // "deviceId:cap" -> true while that sensor sees motion
    this.wakeTimer = null;
    this.binding = null;
    this.model = null;
    this.layout = null;
    this.structureKey = null;
    this.page = 1;
    this.returnPage = 1;
    this.dimmerKey = null;
    this.thermoKey = null;
    this.thermoPending = false;
    this.drawn = false;
    this.drawnAt = null; // when the whole drawing was last sent (null: unknown whether the panel has it)
    this.destroyed = false;
  }

  get online() {
    return this.broker.isOnline(this.node);
  }

  /** Prepares what the panel shows; drawing it is up to the manager when the panel is online. */
  async start() {
    await this.refresh({ force: true, draw: false });
  }

  /** What exactly the drawing is: the code that draws and what it shows (tiles, lists…). */
  drawingKey() {
    return crypto.createHash('sha1').update(`${DRAWING_CODE}|${this.structureKey || ''}`).digest('hex');
  }

  /**
   * The app (re)started and the panel still has the drawing of the app before (same drawing,
   * running since then): take over its page and idle state as the panel reports them.
   */
  adoptPanel(status, drawnAt) {
    this.drawnAt = drawnAt;
    const page = parseInt(status && status.page, 10);
    if (page) this.page = page;
    if (this.isUserPage(page)) this.returnPage = page;
    if (status && typeof status.idle === 'string') this.idleState = status.idle;
    this.awayState = { saver: page === SAVER_PAGE };
  }

  destroy() {
    clearTimeout(this.idleDarkTimer);
    clearTimeout(this.weatherTimer);
    if (this.weatherOn && this.weather && this.weather.service) this.weather.service.stop();
    this.weatherOn = false;
    clearTimeout(this.artTimer);
    clearTimeout(this.artLater);
    this.destroyed = true;
    clearTimeout(this.thermoTimer);
    clearTimeout(this.awayTimer);
    Object.values(this.toneTimers || {}).forEach(t => clearTimeout(t));
    this.unsubscribe();
    this.unsubscribeWake();
  }

  // ------------------------------------------------------------------ model

  /** The panel's tiles with their current state, ready for the layout. */
  buildModel() {
    const devices = this.access.devices();
    const b = this.binding;
    const live = this.live;
    const pages = b.pages.map((p, pi) => ({
      name: p.name,
      kind: p.kind,
      tiles: p.tiles.map((t, ti) => {
        const key = t.type === 'device' ? t.deviceId : `${t.kind}:${t.preset || t.station || t.buttonId || t.source || t.groupId || ''}`;
        const tile = { ...t, key };
        const d = t.deviceId ? devices[t.deviceId] : null;
        if (t.kind === 'light' || t.kind === 'switch') Object.assign(tile, M.lightState(d, live));
        if (t.kind === 'thermostat') Object.assign(tile, M.thermostatState(d, live));
        if (t.kind === 'sensor') Object.assign(tile, M.sensorState(d, t.caps, live));
        if (t.kind === 'button') {
          tile.flash = false;
          if (t.stateId) tile.on = M.lightState(devices[t.stateId], live).on;
        }
        if (t.kind === 'group' || t.kind === 'alloff') Object.assign(tile, M.tileGroupState(t, devices, live));
        return tile;
      }),
    }));
    let radio = b.radioId && devices[b.radioId] ? { ...M.radioState(devices[b.radioId], live), list: b.radioList } : null;
    if (!radio && b.castKind) {
      // Echo / Google: My radio stations, the one picked last on this panel counts as playing
      const stations = M.stationList(devices);
      if (stations.length) {
        if (this.castStation && !stations.some(x => x.id === this.castStation)) this.castStation = null;
        radio = { presets: [], stations, station: this.castStation || null, current: null, power: null, sources: [], source: null, list: 'stations', cast: b.castKind };
      }
    }
    const speaker = b.speakerId && devices[b.speakerId] ? M.speakerState(devices[b.speakerId], live) : null;
    const saverDevice = b.saverSensorId ? devices[b.saverSensorId] : null;
    const saver = b.saver ? { enabled: true, ...M.saverState(saverDevice, live), ...this.saverOutside() } : null;
    const tone = b.toneId && devices[b.toneId] ? M.toneState(devices[b.toneId], live) : null;
    const emptyText = b.configured
      ? 'Na této stránce\nnic není'
      : 'Vyber dlaždice\nv nastavení aplikace';
    const weather = b.weather ? this.weatherModel() : null;
    return { title: b.title, clock: this.clock(), date: this.date(), pages, radio, speaker, saver, tone, emptyText, weather, radioListPage: this.radioListPage || 0 };
  }

  /** Data of the weather page: the station now, the forecast. */
  weatherModel() {
    const id = this.weatherStationId();
    const device = id ? this.access.devices()[id] : null;
    const service = this.weather && this.weather.service;
    return {
      station: device ? M.weatherStationState(device, this.live) : null,
      forecast: service ? service.data : null,
      today: this.today(),
    };
  }

  /** The screen saver shows the temperature outside (weather station) instead of the humidity. */
  saverOutside() {
    const id = this.weatherStationId();
    const d = id ? this.access.devices()[id] : null;
    const t = d && M.hasCap(d, 'measure_temperature') ? M.valueOf(d, 'measure_temperature', this.live) : null;
    const fc = this.weather && this.weather.service ? this.weather.service.data : null;
    const now = fc && fc.current;
    return {
      outside: typeof t === 'number' ? t : null,
      sky: now && now.code !== null && now.code !== undefined ? { code: now.code, isDay: now.isDay } : null,
    };
  }

  weatherStationId() {
    return this.weather && this.weather.stationId ? this.weather.stationId() : null;
  }

  /** The forecast came (every half hour), or the station measured something. */
  async weatherChanged() {
    if (!this.model || !this.layout) return;
    const out = [];
    if (this.model.saver) {
      Object.assign(this.model.saver, this.saverOutside());
      out.push(...this.layout.saverUpdate(this.clock(), this.date()));
    }
    if (this.model.weather) {
      this.model.weather = this.weatherModel();
      out.push(...this.layout.weatherUpdate());
    }
    if (out.length && this.drawn && this.online && !this.camera) await this.send(out);
  }

  static structureOf(model, layout) {
    return JSON.stringify({
      t: model.title,
      e: model.emptyText,
      s: !!model.saver,
      a: !!model.artOn,
      o: model.tone ? [model.tone.bass !== null, model.tone.treble !== null, model.tone.xover !== null, model.tone.xfreq !== null] : null,
      p: model.pages.map(p => [p.name, p.kind || '', p.tiles.map(t => [t.kind, t.key, t.name, t.sub, t.dimmable, t.icon, t.caps, t.color, t.mode, t.light])]),
      r: layout.hasRadio ? [layout.entries.map(p => [p.kind, p.id, p.title]), layout.playMode, layout.hasVolume, layout.sources.map(s => [s.id, s.title])] : null,
    });
  }

  /** All tiles of the current model with this key. */
  tilesOf(key) {
    if (!this.model) return [];
    return this.model.pages.flatMap(p => p.tiles.filter(t => t.key === key));
  }

  /**
   * Re-reads zones, devices and settings. Redraws the panel when what it shows
   * changed (other tiles, other presets…); otherwise only resubscribes.
   */
  async refresh({ force = false, draw = true } = {}) {
    if (this.destroyed) return;
    this.binding = M.resolvePanel(this.getConfig(), this.access.devices(), this.access.zones(), this.node);
    this.resubscribe();
    this.resubscribeWake();
    const model = this.buildModel();
    if (this.binding.speakerId !== this.artSpeaker) {
      // another speaker: its own album art
      this.artSpeaker = this.binding.speakerId;
      this.art = null;
      this.artSig = undefined;
      this.scheduleArt(300);
    }
    model.artOn = !!this.artEnabled();
    if (!model.artOn) this.art = null;
    model.art = this.art;
    const layout = new Layout(model);
    const key = PanelController.structureOf(model, layout);
    const changed = force || key !== this.structureKey || !this.drawn;
    this.model = model;
    this.layout = layout;
    this.structureKey = key;
    if (this.dimmerKey && !this.tilesOf(this.dimmerKey).length) this.dimmerKey = null;
    if (this.thermoKey && !this.tilesOf(this.thermoKey).length) this.thermoKey = null;
    if (changed && draw) await this.redraw();
    this.updateIdleDark();
    if (draw) await this.applyBacklight();
  }

  /** The station sends several values at once: one update for them. */
  scheduleWeather() {
    if (this.weatherTimer) return;
    this.weatherTimer = setTimeout(() => {
      this.weatherTimer = null;
      this.weatherChanged().catch(err => this.log(`počasí: ${err.message}`));
    }, 500);
  }

  // ------------------------------------------------------------- album art

  /** Looks at the speaker's album art a moment after the song changed, and once more later. */
  scheduleArt(delay = 1500) {
    if (!this.pics || this.destroyed) return;
    clearTimeout(this.artTimer);
    clearTimeout(this.artLater);
    const run = () => this.updateArt().catch(err => this.log(`obal alba: ${err.message}`));
    this.artTimer = setTimeout(run, delay);
    // apps update the picture a little after the song (station logo, cover from the internet)
    this.artLater = setTimeout(run, delay + 8000);
  }

  /** Album art / station logo of the speaker (its picture in Homey) on the Now playing tiles and the radio page. */
  async updateArt() {
    if (this.destroyed || !this.layout || !this.pics || !this.pics.server || !this.model || !this.model.artOn) return;
    const sizes = this.layout.artSizes();
    if (!sizes.length) return;
    const id = this.binding && this.binding.speakerId;
    const url = id ? this.access.imageUrl(id, 'media') : null;
    let buf = null;
    if (url) {
      try {
        buf = await this.access.fetchImage(url, { timeoutMs: 5000 });
      } catch (e) {
        buf = null; // nothing plays or no cover: the note icon
      }
    }
    const sig = buf ? signature(buf) : null;
    const want = sizes.map(x => x.size).join(',');
    if (sig === this.artSig && want === this.artSizesKey) return;
    let art = null;
    if (buf) {
      try {
        art = {};
        for (const { size, bg } of sizes) {
          const pic = forPanel(buf, size, size, { bg: parseInt(bg.slice(1), 16), square: true });
          art[size] = this.pics.putKeyed(`${sig}:${size}:${bg}`, pic.bin, 24 * 3600 * 1000);
        }
      } catch (e) {
        this.log(`obal alba: ${e.message}`);
        art = null;
      }
    }
    this.artSig = sig;
    this.artSizesKey = want;
    const before = JSON.stringify(this.art);
    this.art = art;
    if (this.model) this.model.art = art;
    if (before !== JSON.stringify(art) && this.drawn && this.online && !this.camera) await this.send(this.layout.artUpdate());
  }

  // ------------------------------------------------- camera picture (doorbell)

  /**
   * Somebody rings: a picture from the camera over everything on the panel (page 0, on top of
   * any page or the screen saver), the screen bright. hideCamera() brings back what was before.
   */
  async showCamera({ text = 'Někdo zvoní', time = '' } = {}) {
    if (!this.online || this.destroyed || !this.layout) return false;
    if (!this.camera) {
      this.camera = { idleBefore: this.idleState, image: false };
      // awake (from the screen saver or a dark screen), else the panel would dim during the picture
      await this.broker.command(this.node, 'idle', 'off');
    } else {
      await this.broker.command(this.node, `p0b${CAMERA_ID}.delete`, '');
      this.camera.image = false;
    }
    await this.applyBacklight();
    const head = clean([text, time].filter(Boolean).join(' • '), 40);
    await this.send([
      { page: 0, id: CAMERA_ID, obj: 'obj', x: 0, y: 0, w: 480, h: 480, radius: 0, bg_color: '#000000', bg_opa: 255,
        bg_grad_dir: 0, border_width: 0, shadow_width: 0, click: 1 },
      { page: 0, id: CAMERA_ID + 1, obj: 'label', parentid: CAMERA_ID, x: 12, y: 8, w: 44, h: 40, text: ICON.bell,
        text_font: 32, text_color: '#FFB300', click: 0 },
      { page: 0, id: CAMERA_ID + 2, obj: 'label', parentid: CAMERA_ID, x: 60, y: 14, w: 408, h: 30, mode: 'dots',
        text: head, text_font: 24, text_color: '#FFFFFF', click: 0 },
      { page: 0, id: CAMERA_ID + 3, obj: 'label', parentid: CAMERA_ID, x: 20, y: 240, w: 440, h: 30, align: 'center',
        text: 'Načítám obraz z kamery...', text_font: 24, text_color: '#8A94A6', click: 0 },
    ]);
    return true;
  }

  /** A new picture from the camera (a URL of the picture server, w x h pixels). */
  async cameraImage(url, w, h) {
    if (!this.camera || !this.online) return;
    const area = { y: CAMERA_TOP, h: 480 - CAMERA_TOP };
    const pos = { x: Math.max(0, Math.round((480 - w) / 2)), y: area.y + Math.max(0, Math.round((area.h - h) / 2)) };
    const objs = [];
    if (!this.camera.image) {
      objs.push({ page: 0, id: CAMERA_ID + 3, hidden: 1 });
      objs.push({ page: 0, id: CAMERA_ID + 4, obj: 'img', parentid: CAMERA_ID, ...pos, click: 0, src: url });
      this.camera.image = true;
    } else {
      objs.push({ page: 0, id: CAMERA_ID + 4, ...pos, src: url });
    }
    await this.send(objs);
  }

  /** The picture goes; the panel comes back as it was (screen saver, dark screen). A touch keeps it awake. */
  async hideCamera({ touched = false } = {}) {
    const cam = this.camera;
    if (!cam) return;
    this.camera = null;
    if (!this.online) {
      this.cameraLeft = cam; // the picture stays on a panel that is away: removed when it is back
      return;
    }
    await this.broker.command(this.node, `p0b${CAMERA_ID}.delete`, '');
    if (!touched && (cam.idleBefore === 'short' || cam.idleBefore === 'long')) {
      await this.broker.command(this.node, 'idle', cam.idleBefore);
    }
    await this.applyBacklight();
    if (this.redrawPending) {
      this.redrawPending = false;
      await this.redraw();
    }
  }

  // ---------------------------------------------------------- backlight

  /** Is the panel idle (screen saver)? */
  get idle() {
    return this.idleState === 'short' || this.idleState === 'long';
  }

  /** What the backlight should be now: the panel's brightness, or the saver's while idle. */
  backlightTarget() {
    const b = this.binding;
    if (!b) return null;
    if (this.camera) return { state: 'on', brightness: Math.max(1, Math.min(255, Math.round((b.brightness * 255) / 100))) };
    if (this.screenOff) return { state: 'off' };
    if (this.idleDark && this.idle) return { state: 'off' }; // the saver has been on long enough
    const pct = this.idle && b.saverBrightness !== null && b.saverBrightness !== undefined ? b.saverBrightness : b.brightness;
    if (!pct) return { state: 'off' };
    return { state: 'on', brightness: Math.max(1, Math.min(255, Math.round((pct * 255) / 100))) };
  }

  /**
   * "Vypnout obrazovku ve spořiči": a while after the panel went idle (saver), the screen goes
   * off; a touch or a wake (motion, flow) brings it back. For panels without a wake sensor too.
   */
  updateIdleDark() {
    const ms = this.binding ? this.binding.saverOffMs : null;
    if (this.idle && ms && this.online) {
      if (!this.idleDarkTimer && !this.idleDark) {
        this.idleDarkTimer = setTimeout(() => {
          this.idleDarkTimer = null;
          if (!this.idle || this.destroyed) return;
          this.idleDark = true;
          this.log('spořič: obrazovka vypnuta');
          this.applyBacklight().catch(() => {});
        }, ms);
      }
      return;
    }
    clearTimeout(this.idleDarkTimer);
    this.idleDarkTimer = null;
    this.idleDark = false;
  }

  /** Sends the backlight when it should change (openHASP "backlight"). */
  async applyBacklight(force = false) {
    if (!this.online || this.destroyed) return;
    const target = this.backlightTarget();
    if (!target) return;
    // full brightness, the saver as bright, not switched off: leave the panel's backlight alone
    // (as before 1.22; nothing is sent unless the brightness settings are used)
    const b = this.binding;
    const plain = b && b.brightness === 100 && (b.saverBrightness === null || b.saverBrightness === undefined) && !this.screenOff && !this.idleDark;
    if (plain && !this.sentBacklight && !force) return;
    const key = JSON.stringify(target);
    if (!force && key === this.sentBacklight) return;
    this.sentBacklight = key;
    await this.broker.command(this.node, 'backlight', key);
  }

  /** Watches the capabilities of the panel's devices; keeps existing watches when nothing changed. */
  resubscribe() {
    const devices = this.access.devices();
    const wanted = [];
    const add = (deviceId, capsList) => {
      const device = devices[deviceId];
      if (!device) return;
      for (const cap of capsList) {
        if (M.hasCap(device, cap) && !wanted.some(([d, c]) => d === deviceId && c === cap)) wanted.push([deviceId, cap]);
      }
    };
    const b = this.binding;
    let radioTiles = false;
    let speakerTiles = false;
    for (const { tile } of M.allTiles(b)) {
      if (tile.kind === 'sensor') add(tile.deviceId, tile.caps);
      if (tile.kind === 'button' && tile.stateId) add(tile.stateId, ['onoff']);
      else if (tile.deviceId && M.WATCH[tile.kind]) add(tile.deviceId, M.WATCH[tile.kind]);
      if (tile.kind === 'group' || tile.kind === 'alloff') tile.members.forEach(m => add(m.id, M.WATCH[tile.kind]));
      if (['radio', 'preset', 'station', 'source', 'nowplaying'].includes(tile.kind)) radioTiles = true;
      if (['radio', 'volume', 'voldown', 'volup', 'mute', 'play', 'nowplaying'].includes(tile.kind)) speakerTiles = true;
      if (tile.kind === 'tone' && b.toneId) add(b.toneId, M.WATCH.tone);
    }
    if (radioTiles && b.radioId) add(b.radioId, M.WATCH.radio);
    if (speakerTiles && b.speakerId) add(b.speakerId, M.WATCH.speaker);
    if (b.saver && b.saverSensorId) add(b.saverSensorId, ['measure_temperature', 'measure_humidity']);
    const outside = b.saver ? this.weatherStationId() : null;
    if (outside) add(outside, ['measure_temperature']);
    const station = b.weather ? this.weatherStationId() : null;
    if (station) add(station, STATION_CAPS);
    // the forecast is fetched while some panel shows the weather page
    const service = this.weather && this.weather.service;
    if (service && b.weather && !this.weatherOn) {
      this.weatherOn = true;
      service.start();
    } else if (service && !b.weather && this.weatherOn) {
      this.weatherOn = false;
      service.stop();
    }

    const key = wanted.map(([d, c]) => `${d}:${c}`).sort().join('|');
    if (key === this.watchKey) return;
    this.unsubscribe();
    this.watchKey = key;
    for (const [deviceId, cap] of wanted) {
      const unsub = this.access.subscribe(deviceId, cap, value => this.onCapability(deviceId, cap, value));
      if (unsub) this.unsubs.push(unsub);
    }
  }

  /** Device ids this panel uses. */
  usedDevices() {
    const b = this.binding;
    if (!b) return new Set();
    const members = M.allTiles(b).flatMap(t => (t.tile.kind === 'group' || t.tile.kind === 'alloff' ? t.tile.members.map(m => m.id) : []));
    return new Set([...M.allTiles(b).map(t => t.tile.deviceId || t.tile.stateId), ...members, b.radioId, b.speakerId, ...(b.wakeIds || []), b.saverSensorId,
      b.weather || b.saver ? this.weatherStationId() : null].filter(Boolean));
  }

  /** Whether the panel has a tile of this kind. */
  hasKind(kind) {
    return !!this.binding && M.allTiles(this.binding).some(t => t.tile.kind === kind);
  }

  unsubscribe() {
    for (const u of this.unsubs) {
      try { u(); } catch (e) { /* ignore */ }
    }
    this.unsubs = [];
    this.watchKey = null;
  }

  // ------------------------------------------------------ wake on motion

  /** Watches the motion sensors that wake this panel. */
  resubscribeWake() {
    const devices = this.access.devices();
    const wanted = [];
    for (const id of (this.binding && this.binding.wakeIds) || []) {
      for (const cap of M.wakeCaps(devices[id])) wanted.push([id, cap]);
    }
    const key = wanted.map(([d, c]) => `${d}:${c}`).sort().join('|');
    if (key === this.wakeKey) return;
    this.unsubscribeWake();
    this.wakeKey = key;
    for (const [deviceId, cap] of wanted) {
      const k = `${deviceId}:${cap}`;
      const unsub = this.access.subscribe(deviceId, cap, value => this.onMotion(k, value));
      if (unsub) this.wakeUnsubs.push(unsub);
      // someone already in the room keeps the screen on as well
      const o = devices[deviceId].capabilitiesObj && devices[deviceId].capabilitiesObj[cap];
      if (o && o.value === true) this.motion[k] = true;
    }
    this.updateWakeTimer();
  }

  unsubscribeWake() {
    for (const u of this.wakeUnsubs) {
      try { u(); } catch (e) { /* ignore */ }
    }
    this.wakeUnsubs = [];
    this.wakeKey = null;
    this.motion = {};
    this.updateWakeTimer();
  }

  get motionActive() {
    return Object.values(this.motion).some(Boolean);
  }

  onMotion(key, value) {
    if (this.destroyed) return;
    const before = this.motionActive;
    this.motion[key] = value === true;
    const arrived = this.motionActive && !before;
    if (arrived) this.motionSince = Date.now();
    // someone came in: wake; more motion while they stay only within the hold time
    if (value === true && (arrived || this.holdLeft() > 0)) this.wake().catch(err => this.error('probuzení selhalo:', err.message));
    this.updateWakeTimer();
    if (this.motionActive) this.cancelAwayMute(arrived);
    else if (before) this.scheduleAwayMute();
  }

  // ---------------------------------------------- music muted when the room is empty

  /** Nobody in the room: after the chosen time the music is muted (not switched off). */
  scheduleAwayMute() {
    const ms = this.binding && this.binding.muteAway;
    if (!ms || this.awayTimer || !this.binding.speakerId) return;
    this.awayTimer = setTimeout(() => {
      this.awayTimer = null;
      this.awayMute().catch(err => this.error('ztlumení po odchodu selhalo:', err.message));
    }, ms);
  }

  /** Someone is back: the timer stops; music this panel muted plays again. */
  cancelAwayMute(back) {
    clearTimeout(this.awayTimer);
    this.awayTimer = null;
    if (back && this.autoMuted) this.awayUnmute().catch(err => this.error('odtlumení po návratu selhalo:', err.message));
  }

  async awayMute() {
    const id = this.binding && this.binding.speakerId;
    if (!id || this.motionActive || this.destroyed) return;
    const device = this.access.devices()[id];
    if (!M.isSetable(device, 'volume_mute')) return;
    if (M.hasCap(device, 'onoff') && this.liveValue(id, 'onoff') === false) return;
    if (this.liveValue(id, 'speaker_playing') !== true || this.liveValue(id, 'volume_mute') === true) return;
    this.autoMuted = true;
    await this.set(id, 'volume_mute', true);
    this.log('v místnosti nikdo není: hudba ztlumena');
  }

  async awayUnmute() {
    this.autoMuted = false;
    const id = this.binding && this.binding.speakerId;
    if (!id || this.liveValue(id, 'volume_mute') !== true) return;
    await this.set(id, 'volume_mute', false);
    this.log('někdo je zpět: hudba odtlumena');
  }

  /** How much longer presence keeps the screen on (Infinity: as long as someone is there). */
  holdLeft() {
    const hold = this.binding ? this.binding.wakeHold : null;
    if (hold === null || hold === undefined) return Infinity;
    return (this.motionSince || 0) + hold - Date.now();
  }

  updateWakeTimer() {
    if (this.motionActive && !this.destroyed && this.holdLeft() > 0) {
      if (!this.wakeTimer) {
        this.wakeTimer = setInterval(() => {
          if (this.holdLeft() <= 0) {
            this.updateWakeTimer(); // the time is up: let the screen dim (saver, then off)
            return;
          }
          this.wake().catch(() => {});
        }, PanelController.WAKE_REPEAT);
      }
    } else if (this.wakeTimer) {
      clearInterval(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  /** Wakes the screen as if it was touched (openHASP "idle off"). */
  async wake() {
    if (!this.online) return false;
    await this.broker.command(this.node, 'idle', 'off');
    return true;
  }

  /** Puts the screen to sleep right away (openHASP "idle long"). */
  async sleep() {
    if (!this.online) return false;
    await this.broker.command(this.node, 'idle', 'long');
    return true;
  }

  // --------------------------------------------------------------- drawing

  async send(objs) {
    if (!objs || !objs.length || !this.online) return;
    const payloads = chunkLines(objs.map(toJsonl));
    for (const p of payloads) await this.broker.command(this.node, 'jsonl', p);
  }

  get userPageCount() {
    return this.layout ? this.layout.userPages.length : 1;
  }

  isUserPage(n) {
    return n >= 1 && n <= this.userPageCount;
  }

  async redraw() {
    if (this.camera && this.online) {
      // a camera picture is on top: a new drawing would wipe it, so draw when it goes
      this.redrawPending = true;
      return;
    }
    this.drawn = false;
    this.drawnAt = null;
    this.saverActive = false; // a new drawing shows the header again
    if (!this.online || !this.layout) return;
    this.model.clock = this.clock();
    const objs = this.layout.build();
    this.onDrawn(null, null); // until it is all sent, no drawing counts as kept
    await this.broker.command(this.node, 'clearpage', 'all');
    await this.send(objs);
    this.drawn = true;
    this.drawnAt = Date.now();
    this.onDrawn(this.drawingKey(), this.drawnAt);
    const back = this.isUserPage(this.returnPage) ? this.returnPage : 1;
    const target = this.isUserPage(this.page) ? this.page : back;
    if (this.layout.hasSaver && (this.idleState === 'short' || this.idleState === 'long')) {
      // redrawn while dimmed (settings saved, a device changed): the panel tells no new idle
      // state until it is touched, so go back to the screen saver, not to a bright page
      this.page = target;
      this.returnPage = target;
      await this.showSaver();
      if (this.idleState === 'long') this.beforeSaver = 1;
    } else {
      await this.showPage(target);
    }
    const tiles = this.model.pages.reduce((n, p) => n + p.tiles.length, 0);
    this.log(`překresleno: ${this.model.pages.length} str., ${tiles} dlaždic`);
  }

  /** Shows a page; sub pages (radio, dimmer, thermostat) remember the page they were opened from. */
  async showPage(page) {
    this.page = page;
    if (this.isUserPage(page)) {
      this.returnPage = page;
      this.dimmerKey = null;
      this.thermoKey = null;
    }
    await this.broker.command(this.node, 'page', String(page));
    if (this.layout) await this.send(this.layout.tabsUpdate(this.returnPage));
  }

  async goBack() {
    await this.showPage(this.isUserPage(this.returnPage) ? this.returnPage : 1);
  }

  async updateClock() {
    if (!this.drawn || !this.layout) return;
    await this.send([...this.layout.clockUpdate(this.clock()), ...this.layout.saverUpdate(this.clock(), this.date())]);
  }

  // ---------------------------------------------------------- screen saver

  /** The panel dimmed: clock, date and temperature on a black page, without header and tabs. */
  async showSaver() {
    this.beforeSaver = this.isUserPage(this.page) ? this.page : this.returnPage;
    this.saverActive = true;
    await this.send([...this.layout.chrome(true), ...this.layout.saverUpdate(this.clock(), this.date())]);
    await this.broker.command(this.node, 'page', String(SAVER_PAGE));
    this.page = SAVER_PAGE;
  }

  /** Touched or woken: back to the page the panel showed before. */
  async hideSaver() {
    this.saverActive = false;
    await this.send(this.layout.chrome(false));
    await this.showPage(this.isUserPage(this.beforeSaver) ? this.beforeSaver : 1);
  }

  /** Redraws everything that shows the tile(s) with this key. */
  async tileChanged(key) {
    await this.keysChanged([key]);
  }

  /** Redraws everything that shows the tiles with these keys. */
  async keysChanged(keys) {
    if (!this.layout || !keys.length) return;
    const objs = [];
    for (const key of new Set(keys)) {
      objs.push(...this.layout.keyUpdate(key));
      const tile = this.tilesOf(key)[0];
      if (tile && this.page === DIMMER_PAGE && this.dimmerKey === key) objs.push(...this.layout.dimmerUpdate(tile));
      if (tile && this.page === THERMO_PAGE && this.thermoKey === key) objs.push(...this.layout.thermostatUpdate(tile));
    }
    objs.push(...this.layout.allLightsUpdate());
    await this.send(objs);
  }

  /** Group and all-off tiles that contain one of these devices. */
  groupTilesWith(ids) {
    if (!this.model) return [];
    const set = new Set(ids);
    return this.model.pages.flatMap(p => p.tiles.filter(t => (t.kind === 'group' || t.kind === 'alloff') && t.members.some(m => set.has(m.id))));
  }

  /**
   * After these devices changed (in Homey or here, before Homey confirms): the light and
   * switch tiles of them and the groups they are in take their state from the live values.
   */
  async devicesChanged(ids) {
    const devices = this.access.devices();
    const keys = [];
    for (const id of new Set(ids)) {
      for (const t of this.tilesOf(id)) {
        if (t.kind === 'light' || t.kind === 'switch') Object.assign(t, M.lightState(devices[id], this.live));
        keys.push(id);
      }
    }
    for (const t of this.groupTilesWith(ids)) {
      Object.assign(t, M.tileGroupState(t, devices, this.live));
      keys.push(t.key);
    }
    await this.keysChanged(keys);
  }

  liveValue(id, cap) {
    return M.valueOf(this.access.devices()[id], cap, this.live);
  }

  setLive(id, cap, value) {
    this.live[id] = this.live[id] || {};
    this.live[id][cap] = value;
  }

  async radioChanged() {
    await this.send(this.layout.radioUpdate());
  }

  // ------------------------------------------------------- Homey -> panel

  async onCapability(deviceId, cap, value) {
    if (this.destroyed) return;
    this.live[deviceId] = this.live[deviceId] || {};
    this.live[deviceId][cap] = value;
    if (!this.model || !this.layout) return;
    const b = this.binding;
    try {
      const tiles = this.tilesOf(deviceId);
      if (tiles.length) {
        const device = this.access.devices()[deviceId];
        for (const tile of tiles) {
          if (tile.kind === 'light' || tile.kind === 'switch') {
            if (cap === 'onoff') tile.on = !!value;
            if (cap === 'dim') tile.dim = value;
          } else if (tile.kind === 'thermostat') {
            if (cap === 'target_temperature' && !this.thermoPending) tile.target = typeof value === 'number' ? value : tile.target;
            if (cap === 'measure_temperature') tile.temperature = typeof value === 'number' ? value : null;
          } else if (tile.kind === 'sensor' && device) {
            Object.assign(tile, M.sensorState(device, tile.caps, this.live));
          }
        }
        await this.tileChanged(deviceId);
      }
      // flow buttons that stay lit while their device is on (a diffuser running…)
      const buttons = cap === 'onoff' ? this.model.pages.flatMap(p => p.tiles.filter(t => t.kind === 'button' && t.stateId === deviceId)) : [];
      if (buttons.length) {
        buttons.forEach(t => { t.on = !!value; });
        await this.keysChanged([...new Set(buttons.map(t => t.key))]);
      }
      const groups = M.WATCH.group.includes(cap) ? this.groupTilesWith([deviceId]) : [];
      if (groups.length) {
        const devices = this.access.devices();
        groups.forEach(t => Object.assign(t, M.tileGroupState(t, devices, this.live)));
        await this.keysChanged(groups.map(t => t.key));
      }
      const outsideChanged = this.model.saver && cap === 'measure_temperature' && deviceId === this.weatherStationId();
      if (outsideChanged || (deviceId === b.saverSensorId && this.model.saver && (cap === 'measure_temperature' || cap === 'measure_humidity'))) {
        Object.assign(this.model.saver, M.saverState(this.access.devices()[b.saverSensorId], this.live), this.saverOutside());
        if (this.drawn) await this.send(this.layout.saverUpdate(this.clock(), this.date()));
      }
      if (deviceId === b.radioId && this.model.radio) {
        if (cap === M.PRESET_CAP) this.model.radio.current = value === null || value === undefined ? null : String(value);
        if (cap === M.STATION_CAP) {
          this.model.radio.station = value === null || value === undefined || String(value) === M.EMPTY_STATION ? null : String(value);
        }
        if (cap === 'onoff') this.model.radio.power = !!value;
        if (cap === M.SOURCE_CAP) this.switchSource(value === null || value === undefined ? null : String(value));
        await this.radioChanged();
      }
      if (deviceId === b.toneId && this.model.tone && M.TONE_CAPS.includes(cap)) {
        const key = Object.keys(TONE_KEYS).find(k => TONE_KEYS[k] === cap);
        const busy = this.toneTimers && this.toneTimers[key];
        if (!busy && key === 'xover') this.model.tone.xover = !!value;
        else if (!busy && Number.isFinite(Number(value))) this.model.tone[key] = Math.round(Number(value));
        if (this.drawn) await this.send(this.layout.toneUpdate());
      }
      // muted or unmuted by hand: the room-empty mute no longer owns it
      if (deviceId === b.speakerId && cap === 'volume_mute' && !this.awayTimer) this.autoMuted = this.autoMuted && value === true;
      if (b.weather && deviceId === this.weatherStationId() && STATION_CAPS.includes(cap)) {
        this.scheduleWeather();
      }
      if (deviceId === b.speakerId && this.model.speaker) {
        const s = this.model.speaker;
        if (cap === 'speaker_playing') s.playing = !!value;
        if (cap === 'volume_set') s.volume = value;
        if (cap === 'volume_mute') s.muted = !!value;
        if (cap === 'speaker_track') s.track = value;
        if (cap === 'speaker_artist') s.artist = value;
        await this.radioChanged();
        if (cap === 'speaker_track' || cap === 'speaker_artist') this.scheduleArt();
      }
    } catch (err) {
      this.error('aktualizace panelu selhala:', err.message);
    }
  }

  // ------------------------------------------------------- panel -> Homey

  async onOnline() {
    this.log('panel je online');
    this.idleState = 'off'; // (re)started: awake
    this.sentBacklight = null; // after a restart the panel has its start brightness
    this.camera = null; // a restarted panel has no camera picture on it
    this.cameraLeft = null;
    this.awayState = null;
    await this.redraw();
    await this.applyBacklight();
  }

  /**
   * The panel only lost its connection (Wi-Fi, MQTT) and did not restart: everything drawn
   * on it is still there. No new drawing then: deleting and creating all objects again is
   * heavy for the panel (it can run out of memory and crash doing it); only the values that
   * may have changed meanwhile are sent.
   */
  async onReconnect() {
    if (this.destroyed) return;
    if (!this.drawnAt || this.redrawPending || !this.layout || !this.model) return this.onOnline();
    this.log('panel je zase online (bez restartu): jen aktuální hodnoty');
    this.drawn = true;
    if (this.awayState) this.saverActive = this.awayState.saver; // the saver is still on it
    this.awayState = null;
    this.sentBacklight = null; // what was sent while it was away did not arrive
    if (this.cameraLeft && !this.camera) {
      // the camera picture ended while the panel was away: it is still on top
      await this.broker.command(this.node, `p0b${CAMERA_ID}.delete`, '');
      const idle = this.cameraLeft.idleBefore;
      if (idle === 'short' || idle === 'long') await this.broker.command(this.node, 'idle', idle);
    }
    this.cameraLeft = null;
    const before = this.drawnAt;
    await this.refresh(); // settings or devices changed what it shows: drawn anew
    if (this.drawnAt !== before || !this.drawn) return;
    await this.send(this.stateUpdates());
  }

  /** Every value the panel shows, as it is now: tiles, header, radio, saver, weather, tone, open sub page. */
  stateUpdates() {
    const L = this.layout;
    const keys = [...new Set(this.model.pages.flatMap(p => p.tiles.map(t => t.key)))];
    const objs = keys.flatMap(k => L.keyUpdate(k));
    objs.push(...L.allLightsUpdate(), ...L.clockUpdate(this.clock()), ...L.radioPageUpdate(), ...L.toneUpdate(), ...L.weatherUpdate());
    if (this.model.saver) objs.push(...L.saverUpdate(this.clock(), this.date()));
    if (this.isUserPage(this.page)) objs.push(...L.tabsUpdate(this.page));
    const dim = this.page === DIMMER_PAGE && this.dimmerKey ? this.tilesOf(this.dimmerKey)[0] : null;
    if (dim) objs.push(...L.dimmerUpdate(dim));
    const th = this.page === THERMO_PAGE && this.thermoKey ? this.tilesOf(this.thermoKey)[0] : null;
    if (th) objs.push(...L.thermostatUpdate(th));
    return objs;
  }

  onOffline() {
    this.log('panel je offline');
    // a drawing sent just before may not have arrived whole: draw again when it is back
    if (this.drawnAt && Date.now() - this.drawnAt < 15000) {
      this.drawnAt = null;
      this.onDrawn(null, null);
    }
    this.awayState = { saver: this.saverActive };
    this.drawn = false;
    this.saverActive = false;
  }

  async onMessage(subtopic, payload) {
    if (this.destroyed) return;
    try {
      if (subtopic === 'state/page') {
        const n = parseInt(String(payload).replace(/[^0-9]/g, ''), 10);
        if (n) {
          this.page = n;
          if (this.isUserPage(n)) {
            this.returnPage = n;
            this.dimmerKey = null;
            this.thermoKey = null;
          }
          if (this.layout) await this.send(this.layout.tabsUpdate(this.returnPage));
        }
        return;
      }
      if (subtopic === 'state/idle') {
        const state = String(payload).toLowerCase();
        if (/long/.test(state)) this.idleState = 'long';
        else if (/short/.test(state)) this.idleState = 'short';
        else if (/off/.test(state)) this.idleState = 'off';
        this.updateIdleDark();
        await this.applyBacklight();
        if (this.drawn && this.layout && this.layout.hasSaver) {
          if (/long/.test(state)) {
            this.beforeSaver = 1; // after a long pause the panel starts on the first page again
            if (!this.saverActive) await this.showSaver();
            this.beforeSaver = 1;
          } else if (/short/.test(state)) {
            if (!this.saverActive) await this.showSaver();
          } else if (/off/.test(state) && this.saverActive) {
            await this.hideSaver();
          }
          return;
        }
        if (/long/.test(state) && this.page !== 1 && this.drawn) await this.showPage(1);
        return;
      }
      if (subtopic === 'state/backlight') {
        let st = null;
        try { st = JSON.parse(payload); } catch (e) { return; }
        // touched while switched off from Homey: openHASP lit it again
        if (this.screenOff && st && /^(on|true|1)$/i.test(String(st.state))) {
          this.screenOff = false;
          this.sentBacklight = null;
        }
        // the Homey device shows the panel's own brightness, not the saver's
        if (!this.idle) this.onBacklight(st);
        return;
      }
      const m = OBJ_RE.exec(subtopic);
      if (!m || !this.drawn) return;
      let data = {};
      try { data = JSON.parse(payload); } catch (e) { return; }
      await this.onTouch(Number(m[1]), Number(m[2]), data.event, data.val, data.text);
    } catch (err) {
      this.error(`zpracování ${subtopic} selhalo:`, err.message);
    }
  }

  async onTouch(page, id, event, val, text) {
    const tap = event === 'up';
    const repeat = event === 'long' || event === 'hold';
    if (page === 0) {
      if (id >= CAMERA_ID && id < CAMERA_ID + 5 && tap) return this.hideCamera({ touched: true });
      if (id === 251 && (tap || event === 'changed')) return this.onFlowAnswer(val, text);
      if (id === 253 && (tap || event === 'changed')) return this.onHouseOffAnswer(val, text);
      if (id === 4 && tap) return this.toggleAllLights();
      if (id >= 11 && id < 11 + this.userPageCount && tap) return this.showPage(id - 10);
      return;
    }
    if (this.isUserPage(page)) {
      // - / + of a volume tile
      if ((id >= 140 && id < 152) || (id >= 160 && id < 172)) {
        const vt = this.model.pages[page - 1] && this.model.pages[page - 1].tiles[id >= 160 ? id - 160 : id - 140];
        if (!vt || vt.kind !== 'volume') return;
        const dir = id >= 160 ? 1 : -1;
        if (tap) return this.changeVolume(dir * VOLUME_STEP);
        if (repeat) return this.changeVolume(dir * VOLUME_HOLD_STEP);
        return;
      }
      const tile = this.model.pages[page - 1] && this.model.pages[page - 1].tiles[id - 20];
      if (!tile || id < 20 || id >= 20 + this.layout.userPages[page - 1].tiles.length) return;
      return this.onTile(tile, event);
    }
    if (page === RADIO_PAGE && this.layout.hasRadio) {
      if (id === 5 && tap) return this.goBack();
      if (id === this.layout.moreId && tap) return this.turnRadioList();
      if (id >= 20 && id < 20 + this.layout.presets.length && tap) {
        const entry = this.layout.presets[id - 20];
        return entry.kind === 'station' ? this.playStation(entry) : this.playPreset(entry);
      }
      if (id === 40 && tap) return this.playPause();
      if (id === 6 && tap && this.layout.sources.length) return this.nextSource();
      if (id === 41 || id === 44) {
        const dir = id === 44 ? 1 : -1;
        if (tap) return this.changeVolume(dir * VOLUME_STEP);
        if (repeat) return this.changeVolume(dir * VOLUME_HOLD_STEP);
      }
      return;
    }
    if (page === DIMMER_PAGE) {
      if (id === 1 && tap) return this.goBack();
      const light = this.tilesOf(this.dimmerKey)[0];
      if (!light) return;
      const group = light.kind === 'group';
      if (id === 4 && event === 'changed' && val !== undefined) return this.send(this.layout.dimmerPercent(val));
      if (id === 4 && (tap || event === 'release') && val !== undefined) {
        return group ? this.setGroupDim(light, Number(val) / 100) : this.setDim(light, Number(val) / 100);
      }
      if (id === 5 && tap) return group ? this.toggleGroup(light) : this.toggleLight(light);
      if (id >= 10 && id < 10 + SWATCHES.length && tap && light.colors) return this.setColour(light, SWATCHES[id - 10]);
      if (id >= 18 && id < 18 + WHITES.length && tap && light.whites) return this.setWhite(light, WHITES[id - 18]);
      return;
    }
    if (page === TONE_PAGE) {
      if (id === 1 && tap) return this.goBack();
      if (id === 30 && tap) return Promise.all([this.setTone('bass', 0), this.setTone('treble', 0)]);
      if (id === 31 && tap && this.model.tone && this.model.tone.xover !== null) return this.setTone('xover', !this.model.tone.xover);
      const row = { 11: ['bass', -1], 13: ['bass', 1], 21: ['treble', -1], 23: ['treble', 1], 51: ['xfreq', -1], 53: ['xfreq', 1] }[id];
      if (row && (tap || repeat)) return this.stepTone(row[0], row[1]);
      return;
    }
    if (page === THERMO_PAGE) {
      if (id === 1 && tap) return this.goBack();
      const t = this.tilesOf(this.thermoKey)[0];
      if (!t) return;
      if ((id === 5 || id === 6) && (tap || repeat)) return this.stepTarget(t, id === 6 ? 1 : -1);
    }
  }

  /** A touch on a tile of a user page. */
  async onTile(tile, event) {
    const tap = event === 'up';
    if (tile.flow && event === 'long' && tile.kind !== 'light') return this.askFlow(tile);
    switch (tile.kind) {
      case 'light':
      case 'switch':
        if (tap) return this.toggleLight(tile);
        if (event === 'long' && tile.kind === 'light') return this.openDimmer(tile);
        return;
      case 'thermostat':
        if (tap) return this.openThermostat(tile);
        return;
      case 'radio':
        if (tap && this.layout.hasRadio) return this.openRadio();
        return;
      case 'preset':
        if (tap) return this.playPreset({ id: tile.preset, title: tile.name });
        return;
      case 'station':
        if (tap) return this.playStation({ id: tile.station, title: tile.name });
        return;
      case 'tone':
        if (tap && this.layout.hasTone) return this.openSubpage(TONE_PAGE, this.layout.toneUpdate());
        return;
      case 'nowplaying':
        return;
      case 'button':
        if (tap) return this.pressButton(tile);
        return;
      case 'source':
        if (tap) return this.toggleSource(tile);
        return;
      case 'mute':
        if (tap) return this.toggleMute();
        return;
      case 'voldown':
      case 'volup': {
        const dir = tile.kind === 'volup' ? 1 : -1;
        if (tap) return this.changeVolume(dir * VOLUME_STEP);
        if (event === 'long' || event === 'hold') return this.changeVolume(dir * VOLUME_HOLD_STEP);
        return;
      }
      case 'play':
        if (tap) return this.toggleSpeaker();
        if (event === 'long') return this.nextTrack();
        return;
      case 'lights':
        if (tap) return this.toggleAllLights();
        return;
      case 'group':
        if (tap) return this.toggleGroup(tile);
        if (event === 'long' && (tile.dimmable || tile.colors || tile.whites)) return this.openDimmer(tile);
        return;
      case 'alloff':
        if (tap && tile.scope === 'home') return this.askHouseOff(tile);
        if (tap) return this.switchMembers(tile.members, false);
        return;
      default:
    }
  }

  async set(deviceId, cap, value) {
    await this.access.setCapability(deviceId, cap, value);
  }

  async toggleLight(light) {
    const before = light.on;
    const target = !before;
    this.tilesOf(light.key).forEach(t => { t.on = target; });
    this.setLive(light.key, 'onoff', target);
    await this.devicesChanged([light.key]);
    try {
      await this.set(light.key, 'onoff', target);
    } catch (err) {
      this.error(`přepnutí ${light.name} selhalo:`, err.message);
      this.tilesOf(light.key).forEach(t => { t.on = before; });
      this.setLive(light.key, 'onoff', before);
      await this.devicesChanged([light.key]);
    }
  }

  /**
   * Switches devices on or off (full: on at 100 %). Shown at once; a device that
   * fails goes back to what it was.
   */
  async switchMembers(members, target, full = false) {
    const jobs = [];
    for (const m of members) {
      const on = !!this.liveValue(m.id, 'onoff');
      const dim = this.liveValue(m.id, 'dim');
      const toFull = target && full && m.dimmable && dim !== 1;
      if (on === target && !toFull) continue;
      const before = { onoff: on, dim };
      this.setLive(m.id, 'onoff', target);
      if (toFull) this.setLive(m.id, 'dim', 1);
      jobs.push({ m, before, toFull, on });
    }
    if (!jobs.length) return;
    await this.devicesChanged(jobs.map(j => j.m.id));
    const failed = [];
    await Promise.all(jobs.map(async ({ m, before, toFull, on }) => {
      try {
        if (toFull) await this.set(m.id, 'dim', 1);
        if (on !== target || !toFull) await this.set(m.id, 'onoff', target);
      } catch (err) {
        this.error(`přepnutí ${m.name} selhalo:`, err.message);
        this.setLive(m.id, 'onoff', before.onoff);
        if (toFull) this.setLive(m.id, 'dim', before.dim);
        failed.push(m.id);
      }
    }));
    if (failed.length) await this.devicesChanged(failed);
  }

  /** A group tile: all off when any is on, otherwise all on (at 100 % in mode "full"); a scene sets its look. */
  async toggleGroup(tile) {
    if (tile.mode === 'scene') return this.applyScene(tile);
    const target = !tile.on;
    await this.switchMembers(tile.members, target, target && tile.mode === 'full');
  }

  async setGroupDim(tile, value) {
    const v = Math.max(0.01, Math.round(clamp01(value) * 100) / 100);
    const members = tile.members.filter(m => m.dimmable);
    members.forEach(m => {
      this.setLive(m.id, 'dim', v);
      this.setLive(m.id, 'onoff', true);
    });
    await this.devicesChanged(members.map(m => m.id));
    await Promise.all(members.map(m => this.set(m.id, 'dim', v).catch(err => {
      this.error(`stmívání ${m.name} selhalo:`, err.message);
    })));
  }

  /**
   * Sets capabilities of one light in order. A light that is off goes on first (many Zigbee
   * lights ignore colours while off); light_mode is optional (not every driver takes it).
   */
  async setLightValues(m, values, mode) {
    if (!this.liveValue(m.id, 'onoff')) {
      this.setLive(m.id, 'onoff', true);
      await this.set(m.id, 'onoff', true);
    }
    for (const [cap, v] of values) {
      this.setLive(m.id, cap, v);
      await this.set(m.id, cap, v);
    }
    if (mode && m.mode) {
      this.setLive(m.id, 'light_mode', mode);
      await this.set(m.id, 'light_mode', mode).catch(() => {});
    }
  }

  /** A scene tile: its brightness and white on every member; when it shows already, all off. */
  async applyScene(tile) {
    if (tile.active) return this.switchMembers(tile.members, false);
    const temp = M.WHITE_TEMPS[tile.white];
    const colour = M.SCENE_COLORS[tile.white];
    const jobs = tile.members.map(m => {
      const values = [];
      if (m.dimmable) values.push(['dim', tile.level]);
      let mode = null;
      if (colour) {
        if (m.hue) {
          values.push(['light_hue', colour.hue], ['light_saturation', colour.sat]);
          mode = 'color';
        }
      } else if (temp !== null && temp !== undefined && m.temp) {
        values.push(['light_temperature', temp]);
        mode = 'temperature';
      } else if (temp !== null && temp !== undefined && m.sat) {
        values.push(['light_saturation', 0]);
        mode = 'color';
      }
      return { m, values, mode };
    });
    // shown at once
    for (const { m, values, mode } of jobs) {
      const wasOn = !!this.liveValue(m.id, 'onoff');
      m.wasOn = wasOn;
      this.setLive(m.id, 'onoff', true);
      values.forEach(([cap, v]) => this.setLive(m.id, cap, v));
      if (mode && m.mode) this.setLive(m.id, 'light_mode', mode);
    }
    await this.devicesChanged(tile.members.map(m => m.id));
    await Promise.all(jobs.map(async ({ m, values, mode }) => {
      try {
        // the brightness first: it switches the light on at the right level
        if (!m.dimmable && !m.wasOn) await this.set(m.id, 'onoff', true);
        for (const [cap, v] of values) await this.set(m.id, cap, v);
        if (m.dimmable && !m.wasOn) await this.set(m.id, 'onoff', true);
        if (mode && m.mode) await this.set(m.id, 'light_mode', mode).catch(() => {});
      } catch (err) {
        this.error(`scéna ${tile.name}: ${m.name} selhalo:`, err.message);
      }
    }));
  }

  /** A colour on the light page, for every member that has colours; lights that are off go on. */
  async setColour(tile, c) {
    const members = (tile.members || []).filter(m => m.hue);
    await Promise.all(members.map(m => this.setLightValues(m, [['light_hue', c.hue], ['light_saturation', c.sat]], 'color')
      .catch(err => this.error(`barva ${m.name} selhala:`, err.message))));
    await this.devicesChanged(members.map(m => m.id));
  }

  /** A white on the light page: colour temperature, or no saturation for colour-only lights. */
  async setWhite(tile, w) {
    const members = (tile.members || []).filter(m => m.temp || m.sat);
    await Promise.all(members.map(m => (m.temp
      ? this.setLightValues(m, [['light_temperature', w.temp]], 'temperature')
      : this.setLightValues(m, [['light_saturation', 0]], 'color'))
      .catch(err => this.error(`bílá ${m.name} selhala:`, err.message))));
    await this.devicesChanged(members.map(m => m.id));
  }

  /** The header button: all lights of the panel off, or on when all are off (not sockets). */
  async toggleAllLights() {
    const units = this.layout.lights;
    if (!units.length) return;
    const target = !units.some(l => l.on);
    const members = new Map();
    for (const u of units) {
      const list = u.kind === 'group' ? u.members.filter(m => m.light) : [{ id: u.key, name: u.name, dimmable: !!u.dimmable }];
      list.forEach(m => members.set(m.id, m));
    }
    await this.switchMembers([...members.values()], target);
  }

  async openSubpage(page, updates) {
    if (this.isUserPage(this.page)) this.returnPage = this.page;
    await this.send(updates);
    await this.broker.command(this.node, 'page', String(page));
    this.page = page;
    await this.send(this.layout.tabsUpdate(this.returnPage));
  }

  async openDimmer(light) {
    this.dimmerKey = light.key;
    await this.openSubpage(DIMMER_PAGE, this.layout.dimmerUpdate(light));
  }

  async openThermostat(tile) {
    this.thermoKey = tile.key;
    await this.openSubpage(THERMO_PAGE, this.layout.thermostatUpdate(tile));
  }

  async openRadio() {
    // a long list opens on the part with the station that plays
    const r = this.model.radio || {};
    const at = this.layout.paged ? this.layout.listPageOf(r.station || r.current) : null;
    if (at !== null) this.radioListPage = this.layout.setListPage(at);
    await this.openSubpage(RADIO_PAGE, this.layout.radioPageUpdate());
  }

  /** The next part of a long station list (after the last one the first again). */
  async turnRadioList() {
    const L = this.layout;
    this.radioListPage = L.setListPage((L.listPage + 1) % L.listPages);
    await this.send(L.radioPageUpdate());
  }

  async setDim(light, value) {
    const v = Math.round(clamp01(value) * 100) / 100;
    this.tilesOf(light.key).forEach(t => {
      t.dim = v;
      if (v > 0) t.on = true;
    });
    this.setLive(light.key, 'dim', v);
    if (v > 0) this.setLive(light.key, 'onoff', true);
    await this.devicesChanged([light.key]);
    try {
      await this.set(light.key, 'dim', v);
    } catch (err) {
      this.error(`stmívání ${light.name} selhalo:`, err.message);
    }
  }

  /** - / + on the thermostat page: shown at once, sent to Homey after a short pause. */
  async stepTarget(tile, dir) {
    const step = tile.step || 0.5;
    const start = typeof tile.target === 'number' ? tile.target : (typeof tile.temperature === 'number' ? tile.temperature : 21);
    let v = Math.round((start + dir * step) / step) * step;
    v = Math.max(tile.min, Math.min(tile.max, Math.round(v * 100) / 100));
    if (v === tile.target) return;
    this.tilesOf(tile.key).forEach(t => { t.target = v; });
    await this.tileChanged(tile.key);
    this.thermoPending = true;
    clearTimeout(this.thermoTimer);
    this.thermoTimer = setTimeout(async () => {
      try {
        await this.set(tile.key, 'target_temperature', v);
      } catch (err) {
        this.error(`nastavení teploty ${tile.name} selhalo:`, err.message);
      } finally {
        this.thermoPending = false;
      }
    }, THERMO_DELAY);
  }

  /** - / + for bass or treble (-10..10): shown at once, sent to the Arylic after a short pause. */
  async stepTone(key, dir) {
    const t = this.model.tone;
    if (!t || t[key] === null || t[key] === undefined) return;
    const [min, max, step] = TONE_RANGE[key];
    // to the next whole step (116 Hz: 120 up, 110 down)
    const next = dir > 0 ? Math.floor(t[key] / step) * step + step : Math.ceil(t[key] / step) * step - step;
    await this.setTone(key, Math.max(min, Math.min(max, next)));
  }

  async setTone(key, value) {
    const t = this.model.tone;
    const id = this.binding.toneId;
    if (!t || !id || t[key] === null || t[key] === undefined || t[key] === value) return;
    t[key] = value;
    const cap = TONE_KEYS[key];
    this.setLive(id, cap, value);
    await this.send(this.layout.toneUpdate());
    this.toneTimers = this.toneTimers || {};
    clearTimeout(this.toneTimers[key]);
    this.toneTimers[key] = setTimeout(async () => {
      try {
        await this.set(id, cap, value);
      } catch (err) {
        const what = { bass: 'basů', treble: 'výšek', xover: 'filtru subwooferu', xfreq: 'dělicí frekvence' }[key];
        this.error(`nastavení ${what} selhalo:`, err.message);
      } finally {
        this.toneTimers[key] = null;
      }
    }, TONE_DELAY);
  }

  /**
   * A flow button: lights up for a moment and fires the flow card. One with a state device
   * stays lit a little longer, until the device says it is on (then it stays lit by that).
   */
  async pressButton(tile) {
    this.tilesOf(tile.key).forEach(t => { t.flash = true; });
    await this.tileChanged(tile.key);
    try {
      await this.onButton({ node: this.node, id: tile.buttonId, name: tile.name });
    } catch (err) {
      this.error(`tlačítko ${tile.name} selhalo:`, err.message);
    }
    setTimeout(() => {
      if (this.destroyed) return;
      this.tilesOf(tile.key).forEach(t => { t.flash = false; });
      this.tileChanged(tile.key).catch(() => {});
    }, tile.stateId ? STATE_WAIT_MS : FLASH_MS);
  }

  async playPreset(preset) {
    const radio = this.model.radio;
    const id = this.binding.radioId;
    if (!radio || !id) return;
    const wasOff = radio.power === false;
    radio.current = String(preset.id);
    radio.station = null;
    if (wasOff) radio.power = true;
    const net = M.networkSourceId(radio.sources);
    if (net) radio.source = net; // a preset plays over the network
    await this.radioChanged();
    try {
      if (wasOff) await this.set(id, 'onoff', true);
      await this.set(id, M.PRESET_CAP, String(preset.id));
    } catch (err) {
      this.error(`spuštění presetu ${preset.title} selhalo:`, err.message);
    }
  }

  /** One of My radio stations (Arylic Plus): the radio switches itself on and to the network. */
  async playStation(station) {
    const radio = this.model.radio;
    const id = this.binding.radioId;
    if (radio && !id && this.binding.castKind) return this.castPlay(station);
    if (!radio || !id) return;
    radio.station = String(station.id);
    radio.current = null;
    if (radio.power === false) radio.power = true;
    const net = M.networkSourceId(radio.sources);
    if (net) radio.source = net;
    await this.radioChanged();
    try {
      await this.set(id, M.STATION_CAP, String(station.id));
    } catch (err) {
      this.error(`spuštění rádia ${station.title} selhalo:`, err.message);
    }
  }

  /** A station on an Echo (TuneIn, by name) or a Google speaker (its stream address). */
  async castPlay(station) {
    const b = this.binding;
    this.castStation = String(station.id);
    this.model.radio.station = this.castStation;
    if (this.model.speaker && this.model.speaker.canPlay) this.model.speaker.playing = true;
    await this.radioChanged();
    this.log(`rádio ${station.title} na ${b.castKind === 'echo' ? 'Echu' : 'Googlu'}`);
    try {
      await this.access.playOnSpeaker(b.speakerId, b.castKind, { id: String(station.id), title: station.title, panel: this.node });
      return { ok: true };
    } catch (err) {
      this.error(`rádio ${station.title} na reproduktoru selhalo:`, err.message);
      return { ok: false, error: err.message };
    }
  }

  /** A station of the list by its id, as a tap on the radio page (settings, testing). */
  async playStationById(id) {
    const entry = this.layout && this.layout.entries.find(e => e.id === id && e.kind === 'station');
    if (!entry) throw new Error('rádio v seznamu panelu není');
    const res = await this.playStation(entry);
    return res || { ok: true };
  }

  /** The radio's input changes: the song shown so far belongs to the old one until a new one comes. */
  switchSource(next) {
    const radio = this.model.radio;
    if (!radio || radio.source === next) return;
    radio.source = next;
    if (this.model.speaker) this.model.speaker.staleTrack = this.model.speaker.track || null;
  }

  /** An input tile (LINE…): switches the radio to it; when it is already on, back to Wi-Fi. */
  async toggleSource(tile) {
    const radio = this.model.radio;
    if (!radio || !this.binding.radioId) return;
    const before = radio.source;
    const net = M.networkSourceId(radio.sources);
    const active = before === tile.source && radio.power !== false;
    const next = active && net ? net : tile.source;
    if (next === before && radio.power !== false) return;
    this.switchSource(next);
    if (radio.power === false) radio.power = true; // the radio switches itself on
    await this.radioChanged();
    try {
      await this.set(this.binding.radioId, M.SOURCE_CAP, next);
    } catch (err) {
      this.error('přepnutí vstupu selhalo:', err.message);
      radio.source = before;
      await this.radioChanged();
    }
  }

  /** The mute tile: mutes or unmutes the speaker. */
  async toggleMute() {
    const s = this.model.speaker;
    if (!s || !s.canMute || !this.binding.speakerId) return;
    const before = !!s.muted;
    s.muted = !before;
    await this.radioChanged();
    try {
      await this.set(this.binding.speakerId, 'volume_mute', s.muted);
    } catch (err) {
      this.error('ztlumení selhalo:', err.message);
      s.muted = before;
      await this.radioChanged();
    }
  }

  /** The input button on the radio page: the next input (Wi-Fi -> LINE -> …). */
  async nextSource() {
    const radio = this.model.radio;
    const list = this.layout.sources;
    if (!radio || !list.length) return;
    const before = radio.source;
    const i = list.findIndex(s => s.id === before);
    const next = list[(i + 1) % list.length].id;
    this.switchSource(next);
    if (radio.power === false) radio.power = true; // the radio switches itself on
    await this.radioChanged();
    try {
      await this.set(this.binding.radioId, M.SOURCE_CAP, next);
    } catch (err) {
      this.error(`přepnutí vstupu selhalo:`, err.message);
      radio.source = before;
      await this.radioChanged();
    }
  }

  /** The play tile: play / pause of the speaker, whatever the radio does. */
  async toggleSpeaker() {
    const s = this.model.speaker;
    if (!s || !s.canPlay || !this.binding.speakerId) return;
    s.playing = !s.playing;
    await this.radioChanged();
    try {
      await this.set(this.binding.speakerId, 'speaker_playing', s.playing);
    } catch (err) {
      this.error('přehrát/pozastavit selhalo:', err.message);
      s.playing = !s.playing;
      await this.radioChanged();
    }
  }

  async nextTrack() {
    const s = this.model.speaker;
    if (!s || !s.canNext || !this.binding.speakerId) return;
    try {
      await this.set(this.binding.speakerId, 'speaker_next', true);
    } catch (err) {
      this.error('další skladba selhala:', err.message);
    }
  }

  async playPause() {
    const mode = this.layout.playMode;
    try {
      if (mode === 'play') {
        const s = this.model.speaker;
        s.playing = !s.playing;
        await this.radioChanged();
        await this.set(this.binding.speakerId, 'speaker_playing', s.playing);
      } else if (mode === 'power') {
        const r = this.model.radio;
        r.power = !r.power;
        await this.radioChanged();
        await this.set(this.binding.radioId, 'onoff', r.power);
      }
    } catch (err) {
      this.error('přehrát/pozastavit selhalo:', err.message);
    }
  }

  async changeVolume(delta) {
    const s = this.model.speaker;
    if (!s || !s.canVolume) return;
    const current = typeof s.volume === 'number' ? s.volume : 0.3;
    const v = Math.round(clamp01(current + delta) * 100) / 100;
    if (v === s.volume) return;
    s.volume = v;
    await this.radioChanged();
    try {
      await this.set(this.binding.speakerId, 'volume_set', v);
    } catch (err) {
      this.error('změna hlasitosti selhala:', err.message);
    }
  }

  /** Holding a tile with a flow: asks on the panel before it starts (a boiler is no light switch). */
  async askFlow(tile) {
    this.pendingFlow = tile.flow;
    await this.send([{
      page: 0, id: 251, obj: 'msgbox', text: `Spustit ${clean(tile.flow.name || 'flow', 40)}?`,
      options: ['Spustit', 'Zrušit'], auto_close: 15000, text_font: 24,
    }]);
  }

  async onFlowAnswer(val, text) {
    const flow = this.pendingFlow;
    this.pendingFlow = null;
    if (!flow || !(Number(val) === 0 || /spustit/i.test(String(text || '')))) return;
    try {
      await this.access.startFlow(flow);
      await this.send([{ page: 0, id: 252, obj: 'msgbox', text: 'Spuštěno', auto_close: 2000, text_font: 24 }]);
      this.log(`flow ${flow.name} spuštěn z panelu`);
    } catch (err) {
      this.error(`flow ${flow.name} se nespustil:`, err.message);
      await this.send([{ page: 0, id: 252, obj: 'msgbox', text: 'Flow se nepodařilo spustit', auto_close: 4000, text_font: 24 }]);
    }
  }

  /** "Zhasnout dům": what is on in the whole house goes off, after a yes on the panel. */
  async askHouseOff(tile) {
    const devices = this.access.devices();
    const lit = tile.members.filter(m => devices[m.id] && M.valueOf(devices[m.id], 'onoff', this.live) === true);
    if (!lit.length) {
      await this.send([{ page: 0, id: 252, obj: 'msgbox', text: 'V domě nic nesvítí', auto_close: 2500, text_font: 24 }]);
      return;
    }
    this.pendingHouseOff = lit.map(m => m.id);
    const n = lit.length;
    const what = n === 1 ? '1 světlo' : n < 5 ? `${n} světla` : `${n} světel`;
    await this.send([{
      page: 0, id: 253, obj: 'msgbox', text: `V domě svítí ${what}. Zhasnout?`,
      options: ['Zhasnout', 'Zrušit'], auto_close: 15000, text_font: 24,
    }]);
  }

  async onHouseOffAnswer(val, text) {
    const ids = this.pendingHouseOff;
    this.pendingHouseOff = null;
    if (!ids || !(Number(val) === 0 || /zhasnout/i.test(String(text || '')))) return;
    const devices = this.access.devices();
    const members = ids.map(id => ({ id })).filter(m => devices[m.id]);
    await this.switchMembers(members, false);
    this.log(`zhasnuto v domě: ${members.length}`);
    await this.send([{ page: 0, id: 252, obj: 'msgbox', text: 'Zhasnuto', auto_close: 2000, text_font: 24 }]);
  }

  /** Shows a short message on the panel, to tell the panels apart. */
  async identify(text) {
    if (!this.online) return false;
    await this.broker.command(this.node, 'idle', 'off');
    await this.send([{ page: 0, id: 250, obj: 'msgbox', text, auto_close: 6000, text_font: 24 }]);
    return true;
  }

  /** Screen on / off from Homey (the panel device); its brightness comes from the panel's settings. */
  async setBacklight({ state }) {
    if (state === false) {
      this.screenOff = true;
      return this.applyBacklight(true);
    }
    this.screenOff = false;
    // switching the screen on also wakes it, otherwise the idle timer would keep it dark
    if (this.online) await this.broker.command(this.node, 'idle', 'off');
    this.idleState = 'off';
    return this.applyBacklight(true);
  }
}

PanelController.WAKE_REPEAT = WAKE_REPEAT;

module.exports = { PanelController };
