'use strict';

const { EventEmitter } = require('events');

/** Fake HomeyAccess with zones and devices like Tomáš's house. */
class MockAccess extends EventEmitter {

  constructor() {
    super();
    this.zoneCache = {
      home: { id: 'home', name: 'Domov', parent: null },
      kitchen: { id: 'kitchen', name: 'Kuchyň', parent: 'home' },
      kitchenIsland: { id: 'kitchenIsland', name: 'Ostrůvek', parent: 'kitchen' },
      wc: { id: 'wc', name: 'WC', parent: 'home' },
      bath: { id: 'bath', name: 'Koupelna', parent: 'home' },
      living: { id: 'living', name: 'Obývací pokoj', parent: 'home' },
      tech: { id: 'tech', name: 'Technická', parent: 'home' },
    };
    this.deviceCache = {};
    this.listeners = {}; // deviceId:cap -> Set
    this.calls = [];
    this.failNext = null;

    const light = (id, name, zone, opts = {}) => this.add({
      id, name, zone, class: opts.class || 'light', virtualClass: opts.virtualClass || null,
      capabilities: opts.dim === false ? ['onoff'] : ['onoff', 'dim'],
      capabilitiesObj: {
        onoff: { value: !!opts.on, setable: true },
        ...(opts.dim === false ? {} : { dim: { value: opts.dimValue ?? 0.8, setable: true } }),
      },
    });

    light('k1', 'Kuchyň světlo linka', 'kitchen', { on: true, dimValue: 0.6 });
    light('k2', 'Kuchyň strop', 'kitchen', { dim: false });
    light('k3', 'Světlo nad ostrůvkem', 'kitchenIsland', { dimValue: 0.35 });
    light('k4', 'Lampička', 'kitchen', { class: 'socket', virtualClass: 'light', dim: false });
    this.add({ id: 'k5', name: 'Lednice zásuvka', zone: 'kitchen', class: 'socket', capabilities: ['onoff'], capabilitiesObj: { onoff: { value: true } } });
    this.add({
      id: 'kradio', name: 'Kuchyň rádio presety', zone: 'kitchen', class: 'other',
      capabilities: ['arylic_preset', 'arylic_source', 'onoff', 'button.refresh_presets'],
      capabilitiesObj: {
        arylic_source: {
          value: 'wifi', setable: true, type: 'enum',
          values: [{ id: 'wifi', title: { en: 'Wi-Fi', cs: 'Wi-Fi' } }, { id: 'line-in', title: { en: 'LINE', cs: 'LINE' } }],
        },
        arylic_preset: {
          value: '2', setable: true,
          values: [
            { id: '1', title: { en: '1 · Evropa 2' } },
            { id: '2', title: { en: '2 · Hitrádio Milénium' } },
            { id: '3', title: { en: '3 · Český rozhlas Dvojka' } },
            { id: '4', title: { en: '4 · Radio Beat' } },
          ],
        },
        onoff: { value: true, setable: true },
      },
    });
    this.add({
      id: 'kspeaker', name: 'Kuchyň rádio', zone: 'kitchen', class: 'speaker', driverId: 'homey:app:com.rakoit.stream:a31',
      capabilities: ['speaker_playing', 'volume_set', 'volume_mute', 'speaker_track', 'speaker_artist', 'speaker_next'],
      capabilitiesObj: {
        speaker_playing: { value: true, setable: true },
        volume_set: { value: 0.35, setable: true },
        volume_mute: { value: false, setable: true },
        speaker_track: { value: '', setable: false },
        speaker_artist: { value: '', setable: false },
      },
    });

    // a thermostat (radiator valve) and a sensor in the kitchen
    this.add({
      id: 'kthermo', name: 'Kuchyň hlavice', zone: 'kitchen', class: 'thermostat',
      capabilities: ['target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        target_temperature: { value: 21, setable: true, min: 5, max: 28, step: 0.5, units: '°C' },
        measure_temperature: { value: 20.5, setable: false, units: '°C', decimals: 1 },
      },
    });
    this.add({
      id: 'ksensor', name: 'Kuchyň teploměr', zone: 'kitchen', class: 'sensor',
      capabilities: ['measure_temperature', 'measure_humidity', 'measure_battery'],
      capabilitiesObj: {
        measure_temperature: { value: 22.36, setable: false, units: '°C', decimals: 2 },
        measure_humidity: { value: 48, setable: false, units: '%' },
        measure_battery: { value: 90, setable: false, units: '%' },
      },
    });
    this.add({
      id: 'okno', name: 'Okno kuchyň', zone: 'kitchen', class: 'sensor',
      capabilities: ['alarm_contact'], capabilitiesObj: { alarm_contact: { value: false, setable: false } },
    });
    light('w1', 'WC světlo', 'wc', { dim: false });
    this.add({
      id: 'wpohyb', name: 'WC pohyb', zone: 'wc', class: 'sensor',
      capabilities: ['alarm_motion', 'measure_battery'],
      capabilitiesObj: { alarm_motion: { value: false, setable: false }, measure_battery: { value: 80, setable: false } },
    });
    this.add({ id: 'w2', name: 'WC ventilátor', zone: 'wc', class: 'fan', capabilities: ['onoff'], capabilitiesObj: { onoff: { value: false, setable: true } } });

    // the panels themselves as Homey devices (the backlight has onoff + dim, it must never count as a light)
    const panel = (id, node, zone) => this.add({
      id, name: `Panel ${node}`, zone, class: 'other', driverId: 'homey:app:cz.severa.panely:panel',
      ownerUri: 'homey:app:cz.severa.panely', data: { id: node },
      capabilities: ['onoff', 'dim'],
      capabilitiesObj: { onoff: { value: true, setable: true }, dim: { value: 1, setable: true } },
    });
    panel('pkuchyn', 'kuchyn', 'kitchen');
    panel('pwc', 'wc', 'wc');
    panel('pkoupelna', 'koupelna', 'bath');
    panel('pobyvak', 'obyvak', 'living');

    light('b1', 'Koupelna strop', 'bath', { on: true, dimValue: 1 });
    light('b2', 'Koupelna zrcadlo', 'bath', { dim: false });
    // an Echo: volume and play / pause, no mute, no presets; never picked as a speaker on its own
    this.add({
      id: 'becho', name: 'Echo koupelna', zone: 'bath', class: 'speaker', driverId: 'homey:app:com.amazon.alexa:echo',
      capabilities: ['speaker_playing', 'speaker_next', 'speaker_prev', 'volume_set', 'speaker_track', 'speaker_artist'],
      capabilitiesObj: {
        speaker_playing: { value: false, setable: true }, speaker_next: { value: null, setable: true },
        speaker_prev: { value: null, setable: true }, volume_set: { value: 0.6, setable: true },
        speaker_track: { value: '', setable: false }, speaker_artist: { value: '', setable: false },
      },
    });
    // a Zigbee strip on a socket driver: class socket, but with colours it is a light
    this.add({
      id: 'bpasek', name: 'Pásek vana', zone: 'bath', class: 'socket',
      capabilities: ['onoff', 'dim', 'light_temperature', 'light_hue', 'light_saturation', 'light_mode'],
      capabilitiesObj: {
        onoff: { value: false, setable: true }, dim: { value: 0.8, setable: true },
        light_temperature: { value: 0.2, setable: true }, light_hue: { value: 0.6, setable: true },
        light_saturation: { value: 1, setable: true }, light_mode: { value: 'color', setable: true },
      },
    });

    const living = ['Lustr', 'Lampa u gauče', 'Knihovna', 'LED pásek TV', 'Stojací lampa', 'Okno vlevo', 'Okno vpravo', 'Bodovky', 'Vitrína'];
    living.forEach((n, i) => light(`l${i + 1}`, n, 'living', { on: i % 3 === 0, dim: i % 2 === 0, dimValue: 0.5 }));
    // two Hue bulbs with colours and whites, a colour-only strip
    for (const [id, temp] of [['l1', true], ['l3', true], ['l9', false]]) {
      const d = this.deviceCache[id];
      d.capabilities.push('light_hue', 'light_saturation', 'light_mode', ...(temp ? ['light_temperature'] : []));
      Object.assign(d.capabilitiesObj, {
        light_hue: { value: 0.1, setable: true }, light_saturation: { value: 0.5, setable: true },
        light_mode: { value: 'temperature', setable: true }, ...(temp ? { light_temperature: { value: 0.5, setable: true } } : {}),
      });
    }
    // a group device of the Device Groups app: never counted or switched by "all off" on its own
    this.add({
      id: 'lgroup', name: 'Skupina svetel obyvak', zone: 'living', class: 'light', driverId: 'homey:app:com.swttt.devicegroups:light',
      capabilities: ['onoff'], capabilitiesObj: { onoff: { value: true, setable: true } },
    });

    // the central radio sits in the technical room and has no speaker device in Homey
    this.add({
      id: 'cradio', name: 'Centralni radio presety', zone: 'tech', class: 'other',
      capabilities: ['arylic_preset', 'onoff'],
      capabilitiesObj: {
        arylic_preset: {
          value: null, setable: true,
          values: Array.from({ length: 9 }, (_, i) => ({ id: String(i + 1), title: `${i + 1} · Stanice číslo ${i + 1}` })),
        },
        onoff: { value: false, setable: true },
      },
    });
  }

  add(device) {
    this.deviceCache[device.id] = device;
  }

  devices() {
    return this.deviceCache;
  }

  zones() {
    return this.zoneCache;
  }

  subscribe(deviceId, cap, listener) {
    const key = `${deviceId}:${cap}`;
    this.listeners[key] = this.listeners[key] || new Set();
    this.listeners[key].add(listener);
    return () => this.listeners[key].delete(listener);
  }

  listenerCount() {
    return Object.values(this.listeners).reduce((n, s) => n + s.size, 0);
  }

  /** Simulates a value change in Homey. */
  trigger(deviceId, cap, value) {
    const d = this.deviceCache[deviceId];
    if (d && d.capabilitiesObj[cap]) d.capabilitiesObj[cap].value = value;
    for (const l of this.listeners[`${deviceId}:${cap}`] || []) l(value);
  }

  // pictures: url -> Buffer (or a function giving one, or an Error)
  imageUrl(deviceId, type) {
    const d = this.deviceCache[deviceId];
    const hit = d && (d.images || []).find(i => i.type === type && i.imageObj && i.imageObj.url);
    return hit ? hit.imageObj.url : null;
  }

  async fetchImage(url) {
    this.fetches = (this.fetches || 0) + 1;
    let v = (this.pictures || {})[url];
    if (typeof v === 'function') v = v();
    if (!v) throw new Error('obrázek: HTTP 500');
    if (v instanceof Error) throw v;
    return v;
  }

  async requestSnapshot(deviceId) {
    const d = this.deviceCache[deviceId];
    if (!d || !/com\.amazon\.ring/.test(d.driverId || '')) return false;
    this.calls.push({ deviceId, snapshot: true });
    if (this.onSnapshot) this.onSnapshot(deviceId);
    return true;
  }

  async flows() {
    return [
      { id: '991c641a-99a2-4756-8dd5-81a4612f5a79', name: 'Zapnuti kotle 30°', advanced: false },
      { id: 'a0000000-0000-4000-8000-000000000001', name: 'Večer', advanced: true },
    ];
  }

  async startFlow(flow) {
    this.calls.push({ flow: flow.id, advanced: !!flow.advanced });
  }

  async playOnSpeaker(deviceId, kind, station) {
    this.calls.push({ deviceId, play: kind, station: station.id, title: station.title });
  }

  async setCapability(deviceId, cap, value) {
    this.calls.push({ deviceId, cap, value });
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    setTimeout(() => this.trigger(deviceId, cap, value), 5);
  }
}

module.exports = { MockAccess };
