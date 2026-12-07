'use strict';

const crypto = require('crypto');
const { PanelController } = require('./controller');
const M = require('./model');
const { MAX_LIGHTS, BUTTON_ICONS, TILE_COLORS } = require('./layout');
const { fetchInfo, describeReason } = require('./panelinfo');
const { CameraShow } = require('./camera');
const { isStation } = require('./weather');

const DEFAULT_PORT = 1883;

/** Camera on the panels when: somebody rings (wins over motion) or motion outside. */
const CAM_EVENTS = {
  ring: { capability: 'alarm_generic', name: 'zvonek', text: 'Někdo zvoní', frames: 1, priority: 2 },
  motion: { capability: 'alarm_motion', name: 'pohyb venku', text: 'Pohyb venku', frames: 3, priority: 1 },
};
const MQTT_USER = 'panel';

function makeClock(timezone) {
  return () => {
    const now = new Date();
    try {
      return new Intl.DateTimeFormat('cs-CZ', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timezone || undefined }).format(now);
    } catch (e) {
      return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    }
  };
}

const WEEKDAYS = { Mon: 'pondělí', Tue: 'úterý', Wed: 'středa', Thu: 'čtvrtek', Fri: 'pátek', Sat: 'sobota', Sun: 'neděle' };
const MONTHS = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];

/** "středa 2. prosince" in the Homey time zone (no full ICU needed). */
function makeDate(timezone) {
  return () => {
    const now = new Date();
    let wd; let day; let month;
    try {
      const parts = new Intl.DateTimeFormat('en-US', { weekday: 'short', day: 'numeric', month: 'numeric', timeZone: timezone || undefined })
        .formatToParts(now).reduce((o, x) => ({ ...o, [x.type]: x.value }), {});
      wd = parts.weekday;
      day = Number(parts.day);
      month = Number(parts.month);
    } catch (e) {
      wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][now.getDay()];
      day = now.getDate();
      month = now.getMonth() + 1;
    }
    return `${WEEKDAYS[wd] || ''} ${day}. ${MONTHS[month - 1] || ''}`.trim();
  };
}

/** "2026-12-06" in the Homey time zone. */
function makeToday(timezone) {
  return () => {
    try {
      return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: timezone || undefined }).format(new Date());
    } catch (e) {
      return new Date().toISOString().slice(0, 10);
    }
  };
}

/**
 * Ties everything together: the MQTT broker, Homey's devices, the panel
 * settings and one PanelController per paired panel.
 */
class PanelManager {

  /**
   * @param {object} opts
   * @param {object} opts.broker  PanelBroker
   * @param {object} opts.access  HomeyAccess
   * @param {{get:function, set:function}} opts.store  settings storage (homey.settings)
   * @param {string} [opts.timezone]
   * @param {function} [opts.onButton]  called with {node, panel, id, name} when a flow button is pressed
   */
  constructor({
    broker, access, store, timezone, log = () => {}, error = () => {}, onButton, infoPort = 80, restartCheckDelay = 3000,
    pics = null, picHost = null, cameraSecondMs = 1000, weatherService = null,
    onProblem = null, watchMs = 2 * 60 * 1000, answerMs = 30 * 1000, offlineMs = 5 * 60 * 1000,
  }) {
    // watching the panels: a frozen panel (no answer) or one offline for long is reported
    this.onProblem = onProblem || (async () => {});
    this.watchMs = watchMs;
    this.answerMs = answerMs;
    this.offlineMs = offlineMs;
    this.watchStates = new Map(); // node -> { strikes, problem, offlineSince }
    this.weatherService = weatherService; // forecast for the weather page (Open-Meteo)
    this.today = makeToday(timezone);
    if (weatherService) {
      weatherService.on('update', () => {
        for (const p of this.panels.values()) p.controller.weatherChanged().catch(() => {});
      });
    }
    this.pics = pics; // PicServer: pictures for the panels (camera, album art)
    this.picHost = picHost; // async () => Homey's address on the network
    this.infoPort = infoPort;
    this.restartCheckDelay = restartCheckDelay;
    this.startedAt = Date.now();
    this.onButton = onButton || (async () => {});
    this.broker = broker;
    this.access = access;
    this.store = store;
    this.log = log;
    this.error = error;
    this.clock = makeClock(timezone);
    this.date = makeDate(timezone);
    this.panels = new Map(); // node -> { device, controller }
    this.refreshTimer = null;
    this.clockTimer = null;
    this.clockInterval = null;
    this.cameraShow = new CameraShow({
      access, pics, clock: this.clock, log, error, secondMs: cameraSecondMs,
      controllers: () => [...this.panels.values()].map(p => p.controller).filter(c => c.online),
    });
    this.camEventStops = [];
  }

  // ---------------------------------------------------------------- options

  /** { albumArt } — album art / station logos on the panels (pictures loaded by the panels). */
  options() {
    const o = this.store.get('options') || {};
    return { albumArt: o.albumArt === true };
  }

  async setOptions(c = {}) {
    const next = { ...this.options() };
    if (typeof c.albumArt === 'boolean') next.albumArt = c.albumArt;
    this.store.set('options', next);
    for (const p of this.panels.values()) await p.controller.refresh().catch(() => {});
    return this.options();
  }

  // ---------------------------------------------------------------- weather

  /** { stationId: 'auto' | 'none' | device id } */
  weatherSettings() {
    const w = this.store.get('weather') || {};
    return { stationId: w.stationId ? String(w.stationId) : 'auto' };
  }

  async setWeather(c = {}) {
    this.store.set('weather', { ...this.weatherSettings(), ...c });
    for (const p of this.panels.values()) await p.controller.refresh().catch(() => {});
    return this.weatherSettings();
  }

  /** Weather stations in Homey (temperature and wind or rain). */
  weatherStations() {
    const zones = this.access.zones();
    return Object.values(this.access.devices() || {}).filter(isStation)
      .map(d => ({ id: d.id, name: d.name, zone: (zones[d.zone] && zones[d.zone].name) || '' }))
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
  }

  weatherStationId() {
    const { stationId } = this.weatherSettings();
    if (stationId === 'none') return null;
    const devices = this.access.devices() || {};
    if (stationId !== 'auto') return devices[stationId] ? stationId : null;
    const first = this.weatherStations()[0];
    return first ? first.id : null;
  }

  // ------------------------------------------------- doorbell and motion outside

  /**
   * Two scenarios, each with its own camera: somebody rings (Ring: alarm_generic) and motion
   * outside (Ring: alarm_motion). { triggerId, cameraId ('same' = the trigger's own camera),
   * seconds, frames (how many pictures in that time), text }
   */
  camEventSettings(kind) {
    const def = CAM_EVENTS[kind];
    if (!def) throw new Error(`neznámá událost ${kind}`);
    const d = (this.store.get('camEvents') || {})[kind] || {};
    const seconds = Math.round(Number(d.seconds));
    const frames = Math.round(Number(d.frames));
    return {
      triggerId: d.triggerId ? String(d.triggerId) : 'none',
      cameraId: d.cameraId ? String(d.cameraId) : 'same',
      seconds: String(Number.isFinite(seconds) && seconds >= 5 ? Math.min(120, seconds) : 10),
      frames: String(Number.isFinite(frames) && frames >= 1 ? Math.min(10, frames) : def.frames),
      text: String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, 30) || def.text,
    };
  }

  async setCamEvent(kind, c = {}) {
    const cur = this.camEventSettings(kind);
    const all = { ...(this.store.get('camEvents') || {}) };
    all[kind] = { ...cur, ...c };
    this.store.set('camEvents', all);
    this.watchCamEvents();
    return this.camEventSettings(kind);
  }

  /** Listens to the doorbell button and the motion outside. */
  watchCamEvents() {
    for (const stop of this.camEventStops || []) stop();
    this.camEventStops = [];
    for (const kind of Object.keys(CAM_EVENTS)) {
      const { triggerId } = this.camEventSettings(kind);
      if (triggerId === 'none' || !this.access.devices()[triggerId]) continue;
      this.camEventStops.push(this.access.subscribe(triggerId, CAM_EVENTS[kind].capability, value => {
        if (value === true) this.camEvent(kind).catch(err => this.error(`${CAM_EVENTS[kind].name}:`, err.message));
      }));
    }
  }

  /** Somebody rings / motion outside (or the test button): its camera on all panels. */
  async camEvent(kind) {
    const d = this.camEventSettings(kind);
    const cameraId = d.cameraId === 'same' ? d.triggerId : d.cameraId;
    if (!cameraId || cameraId === 'none') throw new Error('není vybrané zařízení ani kamera');
    this.log(`${CAM_EVENTS[kind].name}: ${d.text}`);
    return this.showCamera({
      cameraId, seconds: Number(d.seconds), frames: Number(d.frames), text: d.text, priority: CAM_EVENTS[kind].priority,
    });
  }

  /** A camera on all panels for a while (also the flow card "Ukázat kameru na panelech"). */
  async showCamera({ cameraId, seconds = 10, frames = 3, text = 'Kamera', priority = 1 }) {
    if (!this.pics || !this.pics.server) throw new Error('server obrázků neběží');
    const panels = [...this.panels.values()].filter(p => p.controller.online).length;
    if (!panels) throw new Error('žádný panel není online');
    this.cameraShow.show({ cameraId, seconds, frames, text, priority }).catch(err => this.error('Kamera:', err.message));
    return { panels };
  }

  /** Devices with a camera picture, and those that can ring (for the settings page and the flow card). */
  cameraList() {
    const devices = this.access.devices();
    const zones = this.access.zones();
    const zoneName = d => (zones[d.zone] && zones[d.zone].name) || '';
    const all = Object.values(devices || {});
    const cams = all.filter(d => (d.images || []).some(i => i && i.type === 'camera'))
      .map(d => ({ id: d.id, name: d.name, zone: zoneName(d) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    const bells = all.filter(d => (d.capabilities || []).includes('alarm_generic')
      && (/doorbell|bell/i.test(String(d.driverId || '')) || d.class === 'doorbell' || /zvon/i.test(d.name)
        || (d.images || []).some(i => i && i.type === 'camera')))
      .map(d => ({ id: d.id, name: d.name, zone: zoneName(d) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    // motion outside: cameras and doorbells that tell motion
    const motions = all.filter(d => (d.capabilities || []).includes('alarm_motion')
      && ((d.images || []).some(i => i && i.type === 'camera') || /doorbell|bell/i.test(String(d.driverId || ''))))
      .map(d => ({ id: d.id, name: d.name, zone: zoneName(d) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    return { cams, bells, motions };
  }

  // ---------------------------------------------------------------- settings

  brokerSettings() {
    let s = this.store.get('broker') || {};
    if (!s.password) {
      s = { port: DEFAULT_PORT, ...s, password: crypto.randomBytes(6).toString('hex') };
      this.store.set('broker', s);
    }
    return { port: Number(s.port) || DEFAULT_PORT, username: MQTT_USER, password: s.password };
  }

  async setBrokerPort(port) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('Port musí být číslo 1024 až 65535');
    const s = this.store.get('broker') || {};
    this.store.set('broker', { ...s, port: p });
    await this.startBroker();
  }

  getConfig(node) {
    const all = this.store.get('panels') || {};
    return M.normalizeConfig(all[node]);
  }

  async setConfig(node, config) {
    const all = { ...(this.store.get('panels') || {}) };
    const c = M.normalizeConfig(config);
    all[node] = {
      zoneId: c.zoneId || null,
      includeSubzones: !!c.includeSubzones,
      title: String(c.title || '').slice(0, 40),
      pages: c.pages,
      radioId: String(c.radioId),
      speakerId: String(c.speakerId),
      shortNames: !!c.shortNames,
      wakeId: String(c.wakeId),
      wakeHold: String(c.wakeHold),
      muteAway: String(c.muteAway),
      saverId: String(c.saverId),
      radioList: String(c.radioList),
      brightness: String(c.brightness),
      saverBrightness: String(c.saverBrightness),
      saverOff: String(c.saverOff),
    };
    this.store.set('panels', all);
    const p = this.panels.get(node);
    if (p) await p.controller.refresh({ force: true });
    return all[node];
  }

  /** Screen brightness from the Homey device (slider, flow): kept in the panel's settings, no redraw. */
  async setBrightness(node, percent) {
    const all = { ...(this.store.get('panels') || {}) };
    const c = M.normalizeConfig(all[node]);
    c.brightness = M.cleanBrightness(percent);
    all[node] = { ...(all[node] || {}), brightness: c.brightness };
    this.store.set('panels', all);
    const p = this.panels.get(node);
    if (p) {
      p.controller.binding = M.resolvePanel(this.getConfig(node), this.access.devices(), this.access.zones(), node);
      await p.controller.setBacklight({ state: true });
    }
    return Number(c.brightness);
  }

  /** Flows the settings page offers for "holding the tile starts a flow". */
  async flowList() {
    try {
      return await this.access.flows();
    } catch (err) {
      this.error('Seznam flow se nenačetl:', err.message);
      return [];
    }
  }

  // ----------------------------------------------------------- restart log

  /**
   * A panel (re)connected: asks it (HTTP /api/info/) how long it runs and why it started.
   * A fresh start goes to the restart log with its reason (power, software, watchdog);
   * a long-running panel that came back only lost its connection.
   */
  checkRestart(node) {
    const timer = setTimeout(async () => {
      const info = await this.panelStatus(node);
      if (info) this.noteStart(node, info);
    }, this.restartCheckDelay);
    if (timer.unref) timer.unref();
  }

  /** The panel's own status page (HTTP /api/info/): uptime, why it started, memory; null if it does not answer. */
  async panelStatus(node, { timeout = 5000 } = {}) {
    const plate = this.broker.plateInfo(node);
    if (!plate || !plate.ip || !this.broker.isOnline(node)) return null;
    try {
      return await fetchInfo(plate.ip, { port: this.infoPort, timeout });
    } catch (err) {
      this.log(`${node}: stav panelu nezjištěn (${err.message})`);
      return null;
    }
  }

  /** A fresh start goes to the restart log; a long-running panel only reconnected. */
  noteStart(node, info) {
    const now = Date.now();
    if (info.uptime && info.uptime < 600) {
      this.recordRestart(node, { at: now - info.uptime * 1000, reason: info.reason, lvglFree: info.lvglFree, rssi: info.rssi });
    } else if (now - this.startedAt > 120 * 1000) {
      this.recordRestart(node, { at: now, reason: 'RECONNECT', rssi: info.rssi });
    }
  }

  /**
   * A panel (re)connected. Not drawn by this app run yet: everything is drawn. Drawn before:
   * its uptime tells whether it restarted since (draw everything) or only lost the connection
   * (the drawing is still on it: only the current values).
   */
  async panelOnline(node, c) {
    this.checkRestart(node); // the restart log asks the panel's web page a bit later
    // when was what the panel shows drawn: in this app run, or by the app before (a restart
    // of the app, an update that draws the same)? Unknown: everything is drawn
    const saved = c.drawnAt ? null : (this.store.get('drawings') || {})[node];
    const drawnAt = c.drawnAt || (saved && saved.key === c.drawingKey() ? saved.at : null);
    if (!drawnAt) return c.onOnline();
    await new Promise(r => setTimeout(r, Math.min(this.restartCheckDelay, 1000)));
    // its uptime over MQTT: answered even while the panel is too busy for its web page
    const status = await this.askStatus(node);
    if (!this.broker.isOnline(node)) return null;
    const uptime = status ? Number(status.uptime) : NaN;
    const kept = Number.isFinite(uptime) && uptime * 1000 > Date.now() - drawnAt + 5000;
    if (!kept) return c.onOnline();
    if (!c.drawnAt) {
      this.log(`${node}: kresba z minula je na panelu, jen aktuální hodnoty`);
      c.adoptPanel(status, drawnAt);
    }
    return c.onReconnect();
  }

  /** The panel's status over MQTT (uptime, page, idle), or null when it does not answer in time. */
  async askStatus(node, timeoutMs = 4000) {
    const plate = this.broker.plateInfo(node);
    if (!plate || !this.broker.isOnline(node)) return null;
    const asked = Date.now();
    await this.broker.command(node, 'statusupdate', '');
    while (Date.now() - asked < timeoutMs) {
      if ((plate.statusAt || 0) >= asked && plate.status) return plate.status;
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  }

  /** A whole drawing was sent to a panel (key null: one is being sent): kept over app restarts. */
  saveDrawing(node, key, at) {
    const all = { ...(this.store.get('drawings') || {}) };
    if (key) all[node] = { key, at };
    else if (all[node]) delete all[node];
    else return;
    this.store.set('drawings', all);
  }

  recordRestart(node, entry) {
    const all = { ...(this.store.get('restarts') || {}) };
    const list = Array.isArray(all[node]) ? all[node] : [];
    // the same start reported twice (LWT and status after one boot)
    if (list.some(r => r.reason === entry.reason && Math.abs(r.at - entry.at) < 120 * 1000)) return;
    all[node] = [entry, ...list].slice(0, 30);
    this.store.set('restarts', all);
    this.log(`${node}: ${entry.reason === 'RECONNECT' ? 'znovu připojen' : `restart (${entry.reason})`}`);
  }

  restartsOf(node) {
    const list = (this.store.get('restarts') || {})[node];
    return (Array.isArray(list) ? list : []).map(r => ({ ...r, ...describeReason(r.reason) }));
  }

  // -------------------------------------------------------------- lifecycle

  async start() {
    this.broker.on('online', node => this.withPanel(node, c => this.panelOnline(node, c)));
    this.broker.on('offline', node => {
      this.withPanel(node, c => c.onOffline());
      const p = this.panels.get(node);
      if (p && p.device && p.device.onPanelOnline) p.device.onPanelOnline(false);
    });
    this.broker.on('online', node => {
      const p = this.panels.get(node);
      if (p && p.device && p.device.onPanelOnline) p.device.onPanelOnline(true);
      if (!p) this.checkRestart(node); // a panel with a device: panelOnline asks it
    });
    this.broker.on('message', (node, subtopic, payload) => this.withPanel(node, c => c.onMessage(subtopic, payload)));
    this.broker.on('plate', node => this.log(`Nový panel na MQTT: ${node}`));
    this.access.on('changed', deviceId => {
      if (this.isRelevant(deviceId)) this.scheduleRefresh();
    });
    await this.startBroker();
    this.startClock();
    if (this.pics) {
      try {
        await this.pics.start(this.picHost ? await this.picHost() : '127.0.0.1');
      } catch (err) {
        this.error('Server obrázků se nespustil:', err.message);
      }
    }
    this.watchCamEvents();
    this.watchTimer = setInterval(() => this.checkPanels().catch(err => this.error('hlídání panelů:', err.message)), this.watchMs);
    if (this.watchTimer.unref) this.watchTimer.unref();
  }

  // ------------------------------------------------------------- watching

  /**
   * Every few minutes: is each panel alive? A panel that has said nothing for a while is
   * asked for its status (MQTT "statusupdate", answered by its main loop, so a frozen screen
   * does not answer even while its connection is up). No answer twice in a row: frozen.
   * Offline for longer than offlineMs: offline. Both are reported once, and so is the return.
   */
  async checkPanels() {
    if (this.checking || Date.now() - this.startedAt < Math.min(3 * 60 * 1000, this.watchMs)) return;
    this.checking = true;
    try {
      await Promise.all([...this.panels.keys()].map(node => this.checkPanel(node)));
    } finally {
      this.checking = false;
    }
  }

  watchState(node) {
    if (!this.watchStates.has(node)) this.watchStates.set(node, { strikes: 0, problem: null, offlineSince: null });
    return this.watchStates.get(node);
  }

  async checkPanel(node) {
    const st = this.watchState(node);
    const plate = this.broker.plateInfo(node);
    if (!plate || !this.broker.isOnline(node)) {
      st.strikes = 0;
      st.offlineSince = st.offlineSince || Date.now();
      if (st.problem !== 'offline' && Date.now() - st.offlineSince >= this.offlineMs) await this.reportProblem(node, 'offline');
      return;
    }
    st.offlineSince = null;
    if (Date.now() - (plate.lastSeen || 0) < this.watchMs) {
      await this.panelAlive(node);
      return;
    }
    const asked = Date.now();
    await this.broker.command(node, 'statusupdate', '');
    const t0 = Date.now();
    while (Date.now() - t0 < this.answerMs && !((plate.lastSeen || 0) > asked)) await new Promise(r => setTimeout(r, 250));
    if ((plate.lastSeen || 0) > asked) {
      await this.panelAlive(node);
      return;
    }
    st.strikes++;
    this.log(`${node}: neodpověděl na dotaz (${st.strikes}×)`);
    if (st.strikes >= 2 && st.problem !== 'hung') await this.reportProblem(node, 'hung');
  }

  async panelAlive(node) {
    const st = this.watchState(node);
    st.strikes = 0;
    if (!st.problem) return;
    const was = st.problem;
    st.problem = null;
    this.log(`${node}: zase v pořádku`);
    await this.onProblem({ node, panel: this.panelName(node), state: 'ok', problem: was === 'hung' ? 'zase reaguje' : 'je zase online' });
  }

  async reportProblem(node, kind) {
    const st = this.watchState(node);
    st.problem = kind;
    const problem = kind === 'hung'
      ? 'zamrzl a nereaguje – odpoj ho na chvíli od napájení'
      : 'je offline (vypnutý nebo bez Wi-Fi)';
    this.log(`${node}: ${problem}`);
    await this.onProblem({ node, panel: this.panelName(node), state: 'problem', problem });
  }

  panelName(node) {
    const p = this.panels.get(node);
    return p && p.device && p.device.getName ? p.device.getName() : `Panel ${node}`;
  }

  async startBroker() {
    try {
      await this.broker.start(this.brokerSettings());
    } catch (err) {
      this.error('MQTT server se nespustil:', err.message);
    }
  }

  async stop() {
    if (this.weatherService) this.weatherService.stop(true);
    this.cameraShow.stop();
    for (const stop of this.camEventStops || []) stop();
    this.camEventStops = [];
    if (this.pics) await this.pics.stop();
    clearTimeout(this.refreshTimer);
    clearTimeout(this.clockTimer);
    clearInterval(this.clockInterval);
    clearInterval(this.watchTimer);
    for (const p of this.panels.values()) p.controller.destroy();
    this.panels.clear();
    await this.broker.stop();
  }

  startClock() {
    const tick = () => {
      for (const p of this.panels.values()) p.controller.updateClock().catch(() => {});
    };
    const msToMinute = 60000 - (Date.now() % 60000) + 200;
    this.clockTimer = setTimeout(() => {
      tick();
      this.clockInterval = setInterval(tick, 60000);
    }, msToMinute);
  }

  /** Only lights, radios, speakers, devices a panel uses and zone changes can change what a panel shows. */
  isRelevant(deviceId) {
    if (!deviceId) return true;
    for (const p of this.panels.values()) if (p.controller.usedDevices().has(deviceId)) return true;
    const d = this.access.devices()[deviceId];
    if (!d) return true; // deleted device
    // a panel moved to another zone takes that zone's name and radio
    if (M.isRadio(d) || M.isSpeaker(d) || M.isOwnPanel(d)) return true;
    // a motion sensor added to or moved into a room whose panel wakes on the room's sensors
    if (M.isMotionSensor(d) && [...this.panels.keys()].some(node => this.getConfig(node).wakeId === 'auto')) return true;
    // a light added to or moved into a room with an "all off" tile
    return M.isLight(d) && [...this.panels.values()].some(p => p.controller.hasKind('alloff'));
  }

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.refreshAll(), 1500);
  }

  async refreshAll() {
    for (const p of this.panels.values()) {
      await p.controller.refresh().catch(err => this.error('Obnovení panelu selhalo:', err.message));
    }
  }

  withPanel(node, fn) {
    const p = this.panels.get(node);
    if (!p) return;
    Promise.resolve(fn(p.controller)).catch(err => this.error(`[${node}]`, err.message));
  }

  // ---------------------------------------------------------------- panels

  async attachDevice(node, device) {
    this.detachDevice(node);
    const controller = new PanelController({
      node,
      broker: this.broker,
      access: this.access,
      getConfig: () => this.getConfig(node),
      pics: this.pics,
      weather: { service: this.weatherService, stationId: () => this.weatherStationId() },
      artEnabled: () => this.options().albumArt,
      today: this.today,
      clock: this.clock,
      date: this.date,
      log: this.log,
      error: this.error,
      onBacklight: state => device && device.onBacklight && device.onBacklight(state),
      onDrawn: (key, at) => this.saveDrawing(node, key, at),
      onButton: info => this.onButton({
        ...info,
        panel: device && device.getName ? device.getName() : node,
      }),
    });
    this.panels.set(node, { device, controller });
    await controller.start();
    if (device && device.onPanelOnline) device.onPanelOnline(this.broker.isOnline(node));
    // already connected (the app started after it): drawn, or only updated when it kept the drawing
    if (this.broker.isOnline(node)) this.withPanel(node, c => this.panelOnline(node, c));
    return controller;
  }

  detachDevice(node) {
    const p = this.panels.get(node);
    if (!p) return;
    p.controller.destroy();
    this.panels.delete(node);
  }

  controller(node) {
    const p = this.panels.get(node);
    return p ? p.controller : null;
  }

  /** Plates heard on MQTT that are not added in Homey yet. */
  unpairedPlates() {
    return this.broker.listPlates().filter(p => !this.panels.has(p.node));
  }

  // --------------------------------------------------- settings page data

  async localAddress(homey) {
    try {
      const addr = await homey.cloud.getLocalAddress();
      return String(addr || '').split(':')[0];
    } catch (e) {
      return '';
    }
  }

  /** A radio stream for a Google speaker, relayed through Homey (see PicServer.putStream). */
  streamUrl(url) {
    return url && this.pics && this.pics.server ? this.pics.putStream(url) : url;
  }

  settingsState(address) {
    const b = this.brokerSettings();
    const zones = this.access.zones();
    const devices = this.access.devices();
    const panels = [...this.panels.entries()].map(([node, p]) => {
      const config = this.getConfig(node);
      const info = this.broker.plateInfo(node) || {};
      const binding = M.resolvePanel(config, devices, zones, node);
      const deviceZone = M.panelZone(devices, node);
      return {
        node,
        name: p.device && p.device.getName ? p.device.getName() : node,
        online: this.broker.isOnline(node),
        ip: info.ip || null,
        restarts: this.restartsOf(node).slice(0, 12),
        config,
        deviceZone: deviceZone && zones[deviceZone] ? zones[deviceZone].name : null,
        resolved: {
          title: binding.title,
          zone: binding.zoneId && zones[binding.zoneId] ? zones[binding.zoneId].name : null,
          zoneSource: binding.zoneSource,
          pages: binding.pages.map(p => ({ name: p.name, kind: p.kind, tiles: p.tiles.map(t => t.name) })),
          radio: binding.radioId && devices[binding.radioId] ? devices[binding.radioId].name : null,
          speaker: binding.speakerId && devices[binding.speakerId] ? devices[binding.speakerId].name : null,
          wakeMode: config.wakeId,
          saver: binding.saver ? (binding.saverSensorId && devices[binding.saverSensorId] ? devices[binding.saverSensorId].name : '') : null,
          wake: binding.wakeIds.map(id => devices[id].name),
        },
      };
    });
    return {
      broker: {
        address,
        port: b.port,
        username: b.username,
        password: b.password,
        running: this.broker.running,
        error: this.broker.lastError,
      },
      panels,
      unpaired: this.unpairedPlates().map(p => ({ node: p.node, ip: p.ip, online: p.online })),
      zones: Object.values(zones).map(z => ({ id: z.id, name: z.name, parent: z.parent || null })),
      radios: M.allRadios(devices).map(d => ({ id: d.id, name: d.name, zone: zones[d.zone] ? zones[d.zone].name : '' })),
      // Arylic first; others (Echo, Google…) only when picked by hand, never automatically
      speakers: [...M.allSpeakers(devices).filter(M.isArylic), ...M.allSpeakers(devices).filter(d => !M.isArylic(d))]
        .map(d => ({ id: d.id, name: d.name, zone: zones[d.zone] ? zones[d.zone].name : '', arylic: M.isArylic(d), cast: M.castKind(d) })),
      thermometers: M.allThermometers(devices).map(d => ({ id: d.id, name: d.name, zone: zones[d.zone] ? zones[d.zone].name : '' })),
      motions: M.allMotionSensors(devices).map(d => ({ id: d.id, name: d.name, zone: zones[d.zone] ? zones[d.zone].name : '' })),
      camEvents: Object.fromEntries(Object.keys(CAM_EVENTS).map(k => [k, this.camEventSettings(k)])),
      cameras: this.cameraList(),
      pictures: { running: !!(this.pics && this.pics.server), port: this.pics ? this.pics.port : null },
      options: this.options(),
      weather: {
        ...this.weatherSettings(),
        station: this.weatherStationId(),
        stations: this.weatherStations(),
        forecastAt: this.weatherService && this.weatherService.data ? this.weatherService.data.at : null,
        forecastError: this.weatherService ? this.weatherService.lastError : null,
      },
    };
  }

  /**
   * Everything that can go on a panel, for the tile picker on the settings page:
   * the room's devices first (lights, switches, thermostats, sensors), then the rest
   * of the house by room, and the presets of the panel's radio. Without a zone the
   * panel's own Homey zone is used.
   */
  zoneLights(zoneId, includeSubzones, node, radioId, speakerId) {
    const zones = this.access.zones();
    const devices = this.access.devices();
    const zone = zoneId || M.panelZone(devices, node);
    const room = M.zoneSet(zones, zone, includeSubzones);
    const zoneName = d => (zones[d.zone] ? zones[d.zone].name : '');
    const KIND_ORDER = { light: 0, switch: 1, thermostat: 2, sensor: 3 };
    const rank = d => (room.has(d.zone) ? 0 : 10) + KIND_ORDER[M.deviceKind(d)];
    const list = Object.values(devices)
      .filter(M.isTileable)
      .sort((a, b) => (room.has(a.zone) ? 0 : 1) - (room.has(b.zone) ? 0 : 1)
        || (room.has(a.zone) ? 0 : zoneName(a).localeCompare(zoneName(b), 'cs'))
        || rank(a) - rank(b)
        || String(a.name).localeCompare(String(b.name), 'cs'));

    // the radio the panel would use with the radio choice currently on the page
    const config = { ...this.getConfig(node), zoneId: zoneId || null, includeSubzones };
    if (radioId) config.radioId = radioId;
    if (speakerId) config.speakerId = speakerId;
    const binding = M.resolvePanel(config, devices, zones, node);
    const radio = binding.radioId ? devices[binding.radioId] : null;
    const speaker = binding.speakerId ? devices[binding.speakerId] : null;

    return {
      zone: zone && zones[zone] ? zones[zone].name : null,
      max: MAX_LIGHTS,
      maxPages: M.MAX_PAGES,
      icons: BUTTON_ICONS.map(([id, name]) => ({ id, name })),
      colors: TILE_COLORS.map(([id, name, hex]) => ({ id, name, hex })),
      radio: radio ? {
        id: radio.id, name: radio.name, presets: M.presetsOf(radio), stations: M.stationsOf(radio), sources: M.sourcesOf(radio),
      } : (binding.castKind && speaker ? {
        // an Echo or Google speaker plays My radio stations
        id: speaker.id, name: speaker.name, presets: [], stations: M.stationList(devices), sources: [], cast: binding.castKind,
      } : null),
      speaker: speaker ? {
        id: speaker.id,
        name: speaker.name,
        canVolume: M.isSetable(speaker, 'volume_set'),
        canMute: M.isSetable(speaker, 'volume_mute'),
        canPlay: M.isSetable(speaker, 'speaker_playing'),
      } : null,
      tone: !!M.toneDevice(radio, speaker),
      devices: list.map(d => ({
        id: d.id,
        name: d.name,
        zone: zoneName(d),
        inRoom: room.has(d.zone),
        kind: M.deviceKind(d),
        light: M.isLight(d),
        dimmable: M.hasCap(d, 'dim'),
        color: M.memberInfo(d).hue,
        sensors: M.deviceKind(d) === 'sensor' ? M.sensorCaps(d) : [],
      })),
      tones: Object.entries(M.SCENE_COLORS).map(([id, c]) => ({ id, name: c.name })),
    };
  }

  /** Flow buttons of all panels, for the flow card's autocomplete. */
  buttonList() {
    const out = [];
    for (const [node, p] of this.panels.entries()) {
      const panel = p.device && p.device.getName ? p.device.getName() : node;
      for (const page of this.getConfig(node).pages) {
        for (const t of page.tiles) {
          if (t.type === 'button') out.push({ id: t.id, name: t.name, description: `${panel} · ${page.name}`, node });
        }
      }
    }
    return out;
  }

}

module.exports = { PanelManager, makeClock, makeDate, DEFAULT_PORT, MQTT_USER };
