'use strict';

const { EventEmitter } = require('events');
const { resolveStream } = require('./stream');

/**
 * How long a capability subscription is kept after its last listener left. homey-api
 * drops a device's realtime connection when its last capability instance is destroyed,
 * and a new instance made right after that can end up without events (the panel then
 * shows an old state). Keeping the instance a while lets a redraw subscribe again safely.
 */
const RELEASE_MS = 60 * 1000;
const ARYLIC_APP = 'cz.severa.arylicpresets';

/** "Evropa 2 - Flashback" -> "Evropa 2 Flashback": what you would say to Alexa. */
function echoSearch(title) {
  return String(title || '').replace(/\s+[-–—|:]\s+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Access to all Homey devices and zones through the Web API (needs the
 * homey:manager:api permission). Keeps a cache and tells when devices change.
 *
 * Events: 'changed' (deviceId|null) — a device or zone was added, removed or changed.
 */
class HomeyAccess extends EventEmitter {

  constructor({ homey, log = () => {}, error = () => {} }) {
    super();
    this.homey = homey;
    this.log = log;
    this.error = error;
    this.api = null;
    this.deviceCache = {};
    this.zoneCache = {};
    this.subs = new Map(); // 'deviceId:cap' -> { instance, listeners, timer }
    this.releaseMs = RELEASE_MS;
  }

  async init() {
    const { HomeyAPI } = require('homey-api');
    this.api = await HomeyAPI.createAppAPI({ homey: this.homey });
    try {
      // connect first, so the cached device objects are the live ones that homey-api keeps updated
      await this.api.devices.connect();
      await this.api.zones.connect();
    } catch (err) {
      this.error('Nepodařilo se připojit k událostem Homey:', err.message);
    }
    await this.reload();
    for (const ev of ['device.create', 'device.update', 'device.delete']) {
      this.api.devices.on(ev, d => this.onDeviceEvent(ev, d));
    }
    for (const ev of ['zone.create', 'zone.update', 'zone.delete']) {
      this.api.zones.on(ev, () => this.onZoneEvent());
    }
  }

  async reload() {
    const [devices, zones] = await Promise.all([this.api.devices.getDevices(), this.api.zones.getZones()]);
    this.deviceCache = devices || {};
    this.zoneCache = zones || {};
  }

  onDeviceEvent(ev, device) {
    if (!device || !device.id) return;
    if (ev === 'device.delete') delete this.deviceCache[device.id];
    else this.deviceCache[device.id] = device;
    this.emit('changed', device.id);
  }

  async onZoneEvent() {
    try {
      this.zoneCache = (await this.api.zones.getZones()) || {};
    } catch (err) {
      this.error('Načtení zón selhalo:', err.message);
    }
    this.emit('changed', null);
  }

  devices() {
    return this.deviceCache;
  }

  zones() {
    return this.zoneCache;
  }

  /**
   * Calls listener(value) on every change. Returns a function that stops it.
   * One homey-api capability instance per device and capability, shared by all panels
   * and kept for a while after the last listener left (see RELEASE_MS).
   */
  subscribe(deviceId, capabilityId, listener) {
    const key = `${deviceId}:${capabilityId}`;
    let sub = this.subs.get(key);
    if (sub && sub.device !== this.deviceCache[deviceId]) {
      // the device was added again (deleted and paired): the old instance is dead
      this.dropSub(key, sub);
      sub = null;
    }
    if (!sub) {
      const device = this.deviceCache[deviceId];
      if (!device || typeof device.makeCapabilityInstance !== 'function') return null;
      const created = { device, listeners: new Set(), timer: null, instance: null };
      try {
        created.instance = device.makeCapabilityInstance(capabilityId, value => {
          for (const l of [...created.listeners]) {
            try {
              l(value);
            } catch (err) {
              this.error(`Zpracování ${capabilityId} selhalo:`, err.message);
            }
          }
        });
      } catch (err) {
        this.error(`Odběr ${capabilityId} u ${device.name} selhal:`, err.message);
        return null;
      }
      sub = created;
      this.subs.set(key, sub);
    }
    if (sub.timer) {
      clearTimeout(sub.timer);
      sub.timer = null;
    }
    sub.listeners.add(listener);
    const own = sub;
    return () => {
      own.listeners.delete(listener);
      if (own.listeners.size || own.timer) return;
      own.timer = setTimeout(() => {
        own.timer = null;
        if (!own.listeners.size && this.subs.get(key) === own) this.dropSub(key, own);
      }, this.releaseMs);
      if (own.timer.unref) own.timer.unref();
    };
  }

  dropSub(key, sub) {
    if (sub.timer) clearTimeout(sub.timer);
    this.subs.delete(key);
    try {
      sub.instance.destroy();
    } catch (err) {
      // already gone
    }
  }

  // ------------------------------------------- radio on an Echo or a Google speaker

  /** Stream address of one of My radio stations (the Arylic Plus app keeps the list). */
  async stationUrl(stationId) {
    const app = await this.api.apps.getApp({ id: ARYLIC_APP });
    const list = await app.get({ path: '/stations' });
    const hit = (Array.isArray(list) ? list : []).find(s => s.id === stationId);
    return hit ? hit.url : null;
  }

  /**
   * Plays a station on an Echo or a Google speaker. An app may not run another app's flow
   * cards (Missing Scopes), so it fires its own trigger "A panel plays a radio on …" and a
   * flow does the rest: Echo "Play [[search]] on TuneIn", Google "Cast audio URL [[url]]".
   */
  async playOnSpeaker(deviceId, kind, { id, title, panel = '' }) {
    if (kind !== 'echo' && kind !== 'google') throw new Error('tenhle reproduktor rádia neumí');
    let url = '';
    if (kind === 'google') {
      const address = await this.stationUrl(id);
      if (!address) throw new Error('rádio nemá adresu streamu');
      url = await resolveStream(address);
    }
    if (!this.onCast) throw new Error('karta pro flow není připravená');
    await this.onCast({ speakerId: deviceId, kind, station: String(title || ''), search: echoSearch(title), url, panel: String(panel || '') });
  }

  // ------------------------------------------------------------------ flows

  /** The user's flows for the settings page: [{ id, name, advanced }] by name. */
  async flows() {
    const [plain, advanced] = await Promise.all([
      this.api.flow.getFlows().catch(() => ({})),
      this.api.flow.getAdvancedFlows().catch(() => ({})),
    ]);
    return [
      ...Object.values(plain || {}).map(f => ({ id: f.id, name: String(f.name || '').trim(), advanced: false })),
      ...Object.values(advanced || {}).map(f => ({ id: f.id, name: String(f.name || '').trim(), advanced: true })),
    ].sort((a, b) => a.name.localeCompare(b.name, 'cs'));
  }

  /** Starts a flow like its play button in the Homey app (its conditions still apply). */
  async startFlow({ id, advanced }) {
    if (advanced) await this.api.flow.triggerAdvancedFlow({ id });
    else await this.api.flow.triggerFlow({ id });
  }

  // ------------------------------------------------------------------ pictures

  /** Address of a device's picture: a camera snapshot ('camera') or album art ('media'). */
  imageUrl(deviceId, type) {
    const d = this.deviceCache[deviceId];
    const list = (d && Array.isArray(d.images)) ? d.images : [];
    const hit = list.find(i => i && i.type === type && i.imageObj && i.imageObj.url) || null;
    return hit ? hit.imageObj.url : null;
  }

  /** The picture's bytes from Homey (signed in as the owner, like the Homey app). */
  async fetchImage(url, { timeoutMs = 6000 } = {}) {
    if (!this.local || this.local.until < Date.now()) {
      const [base, token] = await Promise.all([this.homey.api.getLocalUrl(), this.homey.api.getOwnerApiToken()]);
      this.local = { base: String(base).replace(/\/$/, ''), token, until: Date.now() + 10 * 60 * 1000 };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const sep = url.includes('?') ? '&' : '?';
      const res = await fetch(`${this.local.base}${url}${sep}t=${Date.now()}`, {
        headers: { Authorization: `Bearer ${this.local.token}` }, signal: ctrl.signal,
      });
      if (res.status === 401) this.local = null;
      if (!res.ok) throw new Error(`obrázek: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks a camera for a new snapshot when it only makes one on request (Ring: "Grab current
   * snapshot"). Cameras that always give the current picture need nothing. -> did it ask?
   */
  async requestSnapshot(deviceId) {
    const d = this.deviceCache[deviceId];
    if (!d || !/com\.amazon\.ring/.test(String(d.driverId || d.driverUri || ''))) return false;
    await this.api.flow.runFlowCardAction({ id: `homey:device:${deviceId}:ring_grab_snapshot`, args: {} });
    return true;
  }

  /** Ends every subscription (the app stops). */
  close() {
    for (const [key, sub] of [...this.subs]) this.dropSub(key, sub);
  }

  async setCapability(deviceId, capabilityId, value) {
    await this.api.devices.setCapabilityValue({ deviceId, capabilityId, value });
  }
}

module.exports = { HomeyAccess, echoSearch };
