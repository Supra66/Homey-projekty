'use strict';

const Homey = require('homey');
const {
  SETTING, cleanStations, searchStations, isPlaylist,
} = require('./lib/stations');

const LINE_SETTING = 'lineIn';

class ArylicPresetsApp extends Homey.App {

  async onInit() {
    this.homey.settings.on('set', key => {
      if (key === SETTING) this._stationsChanged().catch(err => this.error('Stations update failed', err.message));
      if (key === LINE_SETTING) this._lineInChanged().catch(err => this.error('LINE IN update failed', err.message));
    });
    this.log('Arylic Plus is running');
  }

  // ------------------------------------------------------------ stations

  /** "My radio stations": one list for all devices, kept in the app settings. */
  getStations() {
    return cleanStations(this.homey.settings.get(SETTING));
  }

  getStation(id) {
    return this.getStations().find(s => s.id === String(id)) || null;
  }

  setStations(list) {
    const clean = cleanStations(list);
    this.homey.settings.set(SETTING, clean); // the 'set' event updates the devices
    return clean;
  }

  devices() {
    return Object.values(this.homey.drivers.getDrivers()).flatMap(d => d.getDevices());
  }

  async _stationsChanged() {
    await Promise.all(this.devices().map(d => (typeof d.applyStations === 'function'
      ? d.applyStations().catch(err => this.error(`${d.getName()}: stations`, err.message))
      : null)));
  }

  searchStations(query) {
    return searchStations(query);
  }

  /** Adds the presets saved on the devices (those with a stream address) to the list. */
  async importPresets() {
    const stations = this.getStations();
    const urls = new Set(stations.map(s => s.url.toLowerCase()));
    const report = [];
    let added = 0;
    for (const device of this.devices()) {
      let list = null;
      try {
        const result = await device.client.getPresets();
        list = result ? result.list : null;
      } catch (err) {
        report.push({ device: device.getName(), error: err.message });
        continue;
      }
      const usable = (list || []).filter(p => /^https?:\/\//i.test(p.url || ''));
      for (const p of usable) {
        if (urls.has(p.url.toLowerCase())) continue;
        urls.add(p.url.toLowerCase());
        stations.push({ name: p.name, url: p.url, logo: p.picurl });
        added++;
      }
      report.push({ device: device.getName(), presets: (list || []).length, usable: usable.length });
    }
    const saved = added ? this.setStations(stations) : stations;
    return { added, total: saved.length, report };
  }

  // ------------------------------------------------- LINE IN fed by another Arylic

  /**
   * { [deviceId]: { from: deviceId, name } }: this device's LINE IN is the output of another
   * Arylic (a central radio). The input then carries that name and shows what it plays.
   */
  getLineIns() {
    const raw = this.homey.settings.get(LINE_SETTING);
    const ids = new Set(this.devices().map(d => d.getData().id));
    const out = {};
    for (const [id, m] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (!m || !m.from || m.from === id) continue;
      if (ids.size && (!ids.has(id) || !ids.has(m.from))) continue;
      out[id] = { from: String(m.from), name: String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 40) };
    }
    return out;
  }

  setLineIns(map) {
    const clean = {};
    for (const [id, m] of Object.entries(map && typeof map === 'object' ? map : {})) {
      if (m && m.from && String(m.from) !== String(id)) {
        clean[String(id)] = { from: String(m.from), name: String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 40) };
      }
    }
    this.homey.settings.set(LINE_SETTING, clean);
    return this.getLineIns();
  }

  /** For one device: { name, source } (source = the Arylic device feeding its LINE IN), or null. */
  lineInOf(deviceId) {
    const m = this.getLineIns()[deviceId];
    if (!m) return null;
    const source = this.devices().find(d => d.getData().id === m.from) || null;
    return { name: m.name || (source ? source.getName() : 'LINE IN'), source };
  }

  /** A device that feeds other devices' LINE IN plays something new: they show it now. */
  lineSourceChanged(device) {
    const id = device.getData().id;
    for (const [target, m] of Object.entries(this.getLineIns())) {
      if (m.from !== id) continue;
      const d = this.devices().find(x => x.getData().id === target);
      if (!d || d.getCapabilityValue('arylic_source') !== 'LINE-IN') continue;
      const done = d._lastPs ? d._applyPlayerStatus(d._lastPs) : d.mirrorLine();
      done.catch(err => this.error(`${d.getName()}: LINE IN`, err.message));
    }
  }

  diagnostics() {
    return this.devices().map(d => (typeof d.diagnostics === 'function' ? d.diagnostics() : { name: d.getName() }));
  }

  async _lineInChanged() {
    await Promise.all(this.devices().map(d => (typeof d.lineInChanged === 'function'
      ? d.lineInChanged().catch(err => this.error(`${d.getName()}: LINE IN`, err.message))
      : null)));
  }

  deviceList() {
    return this.devices().map(d => ({ id: d.getData().id, name: d.getName(), available: d.getAvailable() }));
  }

  /** Plays a station of the list, or any stream address (search results), on one device. */
  async testStation(deviceId, { station, url } = {}) {
    const device = this.devices().find(d => d.getData().id === String(deviceId));
    if (!device) throw new Error(this.homey.__('errors.device_missing'));
    if (station) {
      await device.playStation(station);
      return;
    }
    if (!/^https?:\/\/\S+$/i.test(String(url || ''))) throw new Error(this.homey.__('settings.bad_url'));
    await (isPlaylist(url) ? device.playPlaylist(url) : device.playUrl(url));
  }

}

module.exports = ArylicPresetsApp;
