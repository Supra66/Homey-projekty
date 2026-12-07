'use strict';

const { isStation } = require('./weather');
/**
 * Works out what a panel shows from the Homey zones and devices and the panel's
 * settings: which lights, which radio (an "Arylic Presety" device) and which
 * speaker (for play/pause and volume).
 */

const { shortName, titleOf } = require('./text');

const PRESET_CAP = 'arylic_preset';
const SOURCE_CAP = 'arylic_source'; // input of the radio (Arylic Presety 1.3+)
const STATION_CAP = 'arylic_station'; // My radio stations (Arylic Plus 2.1+)
const EMPTY_STATION = '_'; // the picker value Arylic Plus shows while the list is empty
const RADIO_LISTS = ['auto', 'presets', 'stations'];
/** Bass and treble of an Arylic (Arylic Plus 2.2+, when its board has them), -10..10. */
const TONE_CAPS = ['arylic_bass', 'arylic_treble', 'arylic_crossover', 'arylic_crossover_freq'];
const APP_ID = 'cz.severa.panely';

const MAX_PAGES = 4;
const MAX_TILES = 12;
const TILE_TYPES = ['device', 'radio', 'preset', 'station', 'button', 'source', 'volume', 'voldown', 'volup', 'mute', 'lights', 'group', 'alloff', 'play', 'nowplaying', 'tone'];
const GROUP_MODES = ['toggle', 'full', 'scene'];
/** Whites of a scene: Homey light_temperature (1 = warm, 0 = cold); keep = colour stays as it is. */
const WHITE_TEMPS = { warm: 1, day: 0.5, cold: 0, keep: null };
/** Colours a scene can set: Homey light_hue and light_saturation (0..1). */
const SCENE_COLORS = {
  red: { hue: 0, sat: 1, name: 'Červená' },
  orange: { hue: 0.08, sat: 1, name: 'Oranžová' },
  yellow: { hue: 0.14, sat: 1, name: 'Žlutá' },
  green: { hue: 0.33, sat: 1, name: 'Zelená' },
  cyan: { hue: 0.5, sat: 1, name: 'Tyrkysová' },
  blue: { hue: 0.64, sat: 1, name: 'Modrá' },
  indigo: { hue: 0.71, sat: 1, name: 'Tmavě modrá až fialová' },
  purple: { hue: 0.77, sat: 1, name: 'Fialová' },
  pink: { hue: 0.9, sat: 0.75, name: 'Růžová' },
};
const SCENE_TONES = [...Object.keys(WHITE_TEMPS), ...Object.keys(SCENE_COLORS)];
const MAX_GROUP = 16;
const TILE_COLOR_IDS = ['yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'cyan', 'green', 'white'];

const DEFAULT_CONFIG = {
  zoneId: null, // null = the zone the panel device is in
  includeSubzones: true,
  title: '',
  // pages of tiles, in the order shown; a tile is one of
  //   { type: 'device', id }                 light, switch/socket, thermostat or sensor
  //   { type: 'radio' }                      the panel's radio: what plays, opens presets + volume
  //   { type: 'preset', preset }             one preset of the panel's radio
  //   { type: 'station', station }           one of My radio stations (Arylic Plus), played on the panel's radio
  //   { type: 'button', id, name, icon, stateId? } fires the flow card "a panel button was pressed";
  //                                          with stateId it stays lit while that device is on
  //   { type: 'source', source }             switches the radio to an input (LINE…)
  //   { type: 'volume' }                     volume - / + of the speaker
  //   { type: 'mute' }                       mutes the speaker
  //   { type: 'voldown' } / { type: 'volup' } quieter / louder over the whole tile, held: faster
  //   { type: 'play' }                       play / pause of the speaker (an Echo too), held: next track
  //   { type: 'nowplaying' }                 what plays (song, artist, station), a whole row wide, no action
  //   { type: 'tone' }                       bass and treble: opens a page with - / + for each
  //   { type: 'lights' }                     all lights of the panel on / off
  //   { type: 'group', id, name, ids, mode } several devices as one tile; mode 'toggle' (on / off)
  //                                          or 'full' (on at 100 % / off) or 'scene' (level 0..1 and
  //                                          white: warm / day / cold / keep; again = off); held: dimming and colour
  //   { type: 'alloff', except }             every light in the room off, but the ones in except
  //   { type: 'alloff', scope: 'home', except } every light in the house off (the panel asks first)
  // every tile may also have a colour and a label (its name on the panel)
  pages: [{ name: 'Stránka 1', tiles: [] }],
  radioId: 'auto',
  // what the radio page lists: 'auto' (My radio stations when the radio has some, else presets), 'presets', 'stations'
  radioList: 'auto',
  speakerId: 'auto',
  shortNames: true,
  // motion sensor that wakes the screen: 'none', 'auto' (motion sensors of the room) or a device id
  wakeId: 'none',
  // how long presence keeps the screen on: 'always' (while someone is there), or minutes ('0' = only wake on arrival)
  wakeHold: 'always',
  // music muted when the wake sensors see nobody for this many seconds: 'none', '20', '60', '300'
  muteAway: 'none',
  // screen saver while the panel is dimmed: 'none', 'auto' (a thermometer of the panel or the room) or a device id
  saverId: 'auto',
  // backlight in % (5..100); while the panel is idle (screen saver): 'same', 'off' or % (1..100)
  brightness: '100',
  saverBrightness: 'same',
  // the screen goes off this many minutes after the saver came on: 'never', '10', '30', '60'
  saverOff: 'never',
};

function cleanTile(t) {
  if (!t || !TILE_TYPES.includes(t.type)) return null;
  const label = t.type !== 'button' && t.type !== 'group' && typeof t.label === 'string' && t.label.trim() ? { label: t.label.trim().slice(0, 30) } : {};
  const color = { ...(TILE_COLOR_IDS.includes(t.color) ? { color: t.color } : {}), ...label };
  if (t.type === 'device') {
    if (!t.id) return null;
    // an own icon makes a light a plain switch (a fan on a light relay…)
    const icon = typeof t.icon === 'string' && /^[a-z-]{1,30}$/.test(t.icon) ? { icon: t.icon } : {};
    // a sensor tile may show only some of its values (the same sensor once for temperature, once for humidity)
    const shown = Array.isArray(t.caps) ? t.caps.filter(c => typeof c === 'string' && /^(measure|alarm)_[A-Za-z0-9_]{1,40}$/.test(c)).slice(0, 2) : [];
    // holding the tile asks to start a Homey flow (not for lights: holding them opens the dimmer)
    const flow = t.flow && typeof t.flow === 'object' && /^[0-9a-f-]{8,64}$/i.test(String(t.flow.id || ''))
      ? { flow: { id: String(t.flow.id), name: String(t.flow.name || '').slice(0, 60), ...(t.flow.advanced ? { advanced: true } : {}) } }
      : {};
    return { type: 'device', id: String(t.id), ...icon, ...(shown.length ? { caps: shown } : {}), ...flow, ...color };
  }
  if (['radio', 'volume', 'voldown', 'volup', 'mute', 'lights', 'play', 'nowplaying', 'tone'].includes(t.type)) return { type: t.type, ...color };
  if (t.type === 'alloff') {
    // lights of the room this tile leaves alone
    const except = [...new Set((Array.isArray(t.except) ? t.except : []).map(String).filter(Boolean))].slice(0, 32);
    return { type: 'alloff', ...(t.scope === 'home' ? { scope: 'home' } : {}), ...(except.length ? { except } : {}), ...color };
  }
  if (t.type === 'group') {
    const ids = [...new Set((Array.isArray(t.ids) ? t.ids : []).map(String).filter(Boolean))].slice(0, MAX_GROUP);
    return {
      type: 'group',
      id: String(t.id || `g${Math.random().toString(36).slice(2, 10)}`),
      name: String(t.name || '').trim().slice(0, 30) || 'Skupina',
      ids,
      mode: GROUP_MODES.includes(t.mode) ? t.mode : 'toggle',
      ...(t.mode === 'scene' ? {
        level: Math.max(0.01, Math.min(1, Math.round((Number(t.level) || 0.5) * 100) / 100)),
        white: SCENE_TONES.includes(t.white) ? t.white : 'warm',
      } : {}),
      ...color,
    };
  }
  if (t.type === 'preset') return t.preset !== undefined && t.preset !== null && t.preset !== '' ? { type: 'preset', preset: String(t.preset), ...color } : null;
  if (t.type === 'source') return t.source ? { type: 'source', source: String(t.source), ...color } : null;
  if (t.type === 'station') return t.station && t.station !== EMPTY_STATION ? { type: 'station', station: String(t.station), ...color } : null;
  const name = String(t.name || '').trim().slice(0, 30);
  return {
    type: 'button',
    id: String(t.id || `b${Math.random().toString(36).slice(2, 10)}`),
    name: name || 'Tlačítko',
    icon: String(t.icon || 'play'),
    ...(t.stateId && typeof t.stateId === 'string' ? { stateId: t.stateId } : {}),
    ...color,
  };
}

/** What makes a tile unique on a page (the same device or preset only once). */
function tileKey(t) {
  if (t.type === 'device') return `d:${t.id}${t.caps && t.caps.length ? `:${t.caps.join(',')}` : ''}`;
  if (t.type === 'preset') return `p:${t.preset}`;
  if (t.type === 'station') return `st:${t.station}`;
  if (t.type === 'source') return `s:${t.source}`;
  if (t.type === 'button') return `b:${t.id}`;
  if (t.type === 'group') return `g:${t.id}`;
  if (t.type === 'alloff' && t.scope === 'home') return 'alloff:home';
  return t.type;
}

function cleanPages(pages) {
  const out = (Array.isArray(pages) ? pages : []).slice(0, MAX_PAGES).map((p, i) => {
    const seen = new Set();
    const tiles = (Array.isArray(p && p.tiles) ? p.tiles : []).map(cleanTile).filter(t => {
      if (!t) return false;
      const k = tileKey(t);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, MAX_TILES);
    const name = String((p && p.name) || '').trim().slice(0, 16) || `Stránka ${i + 1}`;
    // the weather page has no tiles: now from the weather station, the forecast from the internet
    if (p && p.kind === 'weather') return { name, kind: 'weather', tiles: [] };
    return { name, tiles };
  });
  return out.length ? out : [{ name: 'Stránka 1', tiles: [] }];
}

function normalizeConfig(config) {
  const c = { ...DEFAULT_CONFIG, ...(config || {}) };
  if (!Array.isArray(config && config.pages) && Array.isArray(c.lights)) {
    // settings of 1.0.4: one list of lights, the radio on its own tab
    const tiles = c.lights.map(id => ({ type: 'device', id }));
    if (c.radioId !== 'none') tiles.push({ type: 'radio' });
    c.pages = [{ name: 'Světla', tiles }];
  }
  delete c.lights;
  c.pages = cleanPages(c.pages);
  if (!c.radioId) c.radioId = 'auto';
  if (!c.speakerId) c.speakerId = 'auto';
  if (!c.wakeId) c.wakeId = 'none';
  if (!c.saverId) c.saverId = 'auto';
  if (!RADIO_LISTS.includes(c.radioList)) c.radioList = 'auto';
  c.wakeHold = String(c.wakeHold);
  if (!WAKE_HOLDS.includes(c.wakeHold)) c.wakeHold = 'always';
  c.muteAway = String(c.muteAway);
  if (!MUTE_AWAY.includes(c.muteAway)) c.muteAway = 'none';
  c.brightness = cleanBrightness(c.brightness);
  c.saverBrightness = cleanSaverBrightness(c.saverBrightness);
  c.saverOff = String(c.saverOff);
  if (!SAVER_OFFS.includes(c.saverOff)) c.saverOff = 'never';
  return c;
}

/** Backlight in % of the panel: 5..100 (darker than 5 % the screen is hard to read). */
function cleanBrightness(v) {
  const n = Math.round(Number(v));
  return String(Number.isFinite(n) && n > 0 ? Math.max(5, Math.min(100, n)) : 100);
}

/** Backlight while idle: 'same' as awake, 'off' or 1..100 %. */
function cleanSaverBrightness(v) {
  if (v === 'off' || v === 0 || v === '0') return 'off';
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? String(Math.min(100, n)) : 'same';
}

function caps(device) {
  return Array.isArray(device && device.capabilities) ? device.capabilities : [];
}

function capObj(device, cap) {
  return (device && device.capabilitiesObj && device.capabilitiesObj[cap]) || null;
}

function hasCap(device, cap) {
  return caps(device).includes(cap);
}

function isSetable(device, cap) {
  if (!hasCap(device, cap)) return false;
  const o = capObj(device, cap);
  return !o || o.setable !== false;
}

/** A device of this app (a panel itself). */
function isOwnPanel(device) {
  return !!device && String(device.ownerUri || device.driverId || device.driverUri || '').includes(APP_ID);
}

function isLight(device) {
  if (!device || !hasCap(device, 'onoff')) return false;
  if (hasCap(device, PRESET_CAP) || isOwnPanel(device)) return false;
  // a relay or socket driver with colours (Zigbee strips…) is a light too
  return device.class === 'light' || device.virtualClass === 'light'
    || hasCap(device, 'light_hue') || hasCap(device, 'light_temperature');
}

function isRadio(device) {
  return !!device && hasCap(device, PRESET_CAP);
}

function isSpeaker(device) {
  if (!device || isRadio(device)) return false;
  if (device.class !== 'speaker' && device.virtualClass !== 'speaker') return false;
  return hasCap(device, 'speaker_playing') || hasCap(device, 'volume_set');
}

/** The zone and all zones below it. */
function zoneSet(zones, zoneId, includeSubzones) {
  const set = new Set();
  if (!zoneId) return set;
  set.add(zoneId);
  if (!includeSubzones) return set;
  let added = true;
  while (added) {
    added = false;
    for (const z of Object.values(zones || {})) {
      if (z && z.parent && set.has(z.parent) && !set.has(z.id)) {
        set.add(z.id);
        added = true;
      }
    }
  }
  return set;
}

function byName(a, b) {
  return String(a.name || '').localeCompare(String(b.name || ''), 'cs');
}

/** Lights of the zone (before hiding), for the settings page too. */
function zoneLights(devices, zones, zoneId, includeSubzones) {
  const set = zoneSet(zones, zoneId, includeSubzones);
  return Object.values(devices || {}).filter(d => isLight(d) && set.has(d.zone)).sort(byName);
}

/** Sensor values a tile can show, in order of preference. */
const SENSOR_CAPS = {
  measure_temperature: { icon: 'thermometer', units: '°C', decimals: 1 },
  measure_humidity: { icon: 'water-percent', units: '%', decimals: 0 },
  measure_power: { icon: 'power-plug', units: 'W', decimals: 0 },
  measure_co2: { icon: 'leaf', units: 'ppm', decimals: 0 },
  measure_luminance: { icon: 'weather-sunny', units: 'lx', decimals: 0 },
  measure_pressure: { icon: 'weather-cloudy', units: 'mbar', decimals: 0 },
  measure_noise: { icon: 'speaker', units: 'dB', decimals: 0 },
  alarm_contact: { icon: 'door', on: 'Otevřeno', off: 'Zavřeno' },
  alarm_motion: { icon: 'run', on: 'Pohyb', off: 'Klid' },
  alarm_water: { icon: 'water', on: 'Voda!', off: 'Sucho' },
  alarm_smoke: { icon: 'fire', on: 'Kouř!', off: 'V pořádku' },
};

function sensorCaps(device) {
  return Object.keys(SENSOR_CAPS).filter(cap => hasCap(device, cap));
}

/** What kind of tile a device makes, or null when it cannot be put on a panel. */
function deviceKind(device) {
  if (!device || isOwnPanel(device) || isRadio(device) || isSpeaker(device)) return null;
  if (isSetable(device, 'target_temperature')) return 'thermostat';
  if (isLight(device) && isSetable(device, 'onoff')) return 'light';
  if (isSetable(device, 'onoff')) return 'switch';
  if (sensorCaps(device).length) return 'sensor';
  return null;
}

/** Anything that can be put on a panel as a tile. */
function isTileable(device) {
  return !!deviceKind(device);
}

/** Icon of a switch tile by the Homey device class. */
const CLASS_ICONS = {
  socket: 'power-plug',
  fan: 'fan',
  tv: 'television',
  heater: 'radiator',
  kettle: 'kettle',
  coffeemachine: 'coffee',
  washer: 'washing-machine',
  dryer: 'washing-machine',
  dishwasher: 'dishwasher',
  airconditioning: 'air-conditioner',
  vacuumcleaner: 'robot-vacuum',
  oven: 'stove',
  cooktop: 'stove',
  amplifier: 'speaker',
  light: 'lightbulb',
};

function switchIcon(device) {
  return CLASS_ICONS[device.virtualClass] || CLASS_ICONS[device.class] || 'power';
}

/** Other switchable devices (sockets, relays…) that can be added to a panel by hand. */
function isSwitch(device) {
  if (!device || !isSetable(device, 'onoff')) return false;
  return !isLight(device) && !isRadio(device) && !isSpeaker(device) && !isOwnPanel(device);
}

function zoneSwitches(devices, zones, zoneId, includeSubzones) {
  const set = zoneSet(zones, zoneId, includeSubzones);
  return Object.values(devices || {}).filter(d => isSwitch(d) && set.has(d.zone)).sort(byName);
}

/** The Homey zone of the panel device with this MQTT name. */
function panelZone(devices, node) {
  if (!node) return null;
  const d = Object.values(devices || {}).find(x => isOwnPanel(x) && x.data && x.data.id === node);
  return d ? d.zone || null : null;
}

/** The zone the panel shows: chosen in the app settings, else the panel's own zone. */
function effectiveZone(config, devices, node) {
  const c = normalizeConfig(config);
  if (c.zoneId) return { zoneId: c.zoneId, source: 'settings' };
  const z = panelZone(devices, node);
  return z ? { zoneId: z, source: 'device' } : { zoneId: null, source: null };
}

function allRadios(devices) {
  return Object.values(devices || {}).filter(isRadio).sort(byName);
}

function allSpeakers(devices) {
  return Object.values(devices || {}).filter(isSpeaker).sort(byName);
}

/** Capabilities that mean someone is in the room. */
const WAKE_CAPS = ['alarm_motion', 'alarm_presence'];
const WAKE_HOLDS = ['always', '30', '10', '0'];
const SAVER_OFFS = ['never', '10', '30', '60'];
const MUTE_AWAY = ['none', '20', '60', '300'];

function wakeCaps(device) {
  return WAKE_CAPS.filter(cap => hasCap(device, cap));
}

/** A motion or presence sensor that can wake a panel. */
function isMotionSensor(device) {
  return !!device && !isOwnPanel(device) && wakeCaps(device).length > 0;
}

function allMotionSensors(devices) {
  return Object.values(devices || {}).filter(isMotionSensor).sort(byName);
}

/** A device that measures temperature (sensor or thermostat), not a panel. */
function isThermometer(device) {
  return !!device && !isOwnPanel(device) && hasCap(device, 'measure_temperature');
}

function allThermometers(devices) {
  return Object.values(devices || {}).filter(isThermometer).sort(byName);
}

/** Temperature and humidity of the screen saver. */
function saverState(device, live) {
  if (!device) return { temperature: null, humidity: null };
  const t = valueOf(device, 'measure_temperature', live);
  const h = hasCap(device, 'measure_humidity') ? valueOf(device, 'measure_humidity', live) : null;
  return { temperature: typeof t === 'number' ? t : null, humidity: typeof h === 'number' ? h : null };
}

/** Arylic players (official Arylic app or Arylic Presety); only these are used as speakers. */
function isArylic(device) {
  return /rakoit|arylic/i.test(`${device.driverId || ''} ${device.driverUri || ''} ${device.ownerUri || ''}`);
}

/** Picks the speaker that belongs to the radio: same zone and a matching name score highest. */
function guessSpeaker(devices, radio, zoneIds) {
  let best = null;
  let bestScore = 0;
  const radioName = radio ? String(radio.name || '').toLocaleLowerCase('cs') : '';
  // only Arylic players: Echo, Google and the like are never picked on their own
  for (const s of allSpeakers(devices).filter(isArylic)) {
    let score = 0;
    if (radio && s.zone === radio.zone) score += 2;
    if (zoneIds.has(s.zone)) score += 1;
    const n = String(s.name || '').toLocaleLowerCase('cs');
    if (radioName && n && (radioName.startsWith(n) || n.startsWith(radioName))) score += 3;
    if (String(s.driverId || s.driverUri || '').includes('rakoit') || String(s.ownerUri || '').includes('rakoit')) score += 1;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  // without any link to the room or the radio it is better to show no speaker
  return bestScore >= 2 ? best : null;
}

/** A group device of the Device Groups app: its own lights are counted already. */
function isGroupDevice(device) {
  return /devicegroups/i.test(`${device.driverId || ''} ${device.driverUri || ''} ${device.ownerUri || ''}`);
}

/** What one device of a group (or a single light) can do. */
function memberInfo(device) {
  return {
    id: device.id,
    name: device.name,
    light: isLight(device),
    dimmable: isSetable(device, 'dim'),
    hue: isSetable(device, 'light_hue') && isSetable(device, 'light_saturation'),
    sat: isSetable(device, 'light_saturation'),
    temp: isSetable(device, 'light_temperature'),
    mode: isSetable(device, 'light_mode'),
  };
}

/** Colour abilities of a tile from its members. */
function colorAbility(members) {
  return {
    colors: members.some(m => m.hue),
    whites: members.some(m => m.temp || m.sat),
  };
}

/**
 * "SUNSHINE LIVE - Eurodance" -> name "Eurodance", station "SUNSHINE LIVE": the channel is
 * what tells presets apart, the station goes to the small line.
 */
function splitPresetTitle(title) {
  const text = String(title || '').trim();
  const m = text.match(/^(.{2,}?)\s+[-–—|:]\s+(.{2,})$/);
  return m ? { name: m[2].trim(), station: m[1].trim() } : { name: text, station: '' };
}

/** Range and step of a thermostat, from the capability options. */
function thermostatRange(device) {
  const o = capObj(device, 'target_temperature') || {};
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  return {
    min: num(o.min, 5),
    max: num(o.max, 35),
    step: num(o.step, 0.5) || 0.5,
    units: o.units || '°C',
  };
}

/** One configured tile turned into what the panel draws, or null when it cannot be shown. */
function resolveTile(tile, ctx) {
  const out = resolveTileKind(tile, ctx);
  if (out && tile.color) out.color = tile.color;
  if (out && tile.label) out.name = tile.label;
  if (out && tile.flow && out.kind !== 'light') out.flow = tile.flow;
  return out;
}

function resolveTileKind(tile, ctx) {
  const { devices, radio, speaker, c, zoneName, cast, stations } = ctx;
  if (tile.type === 'device') {
    const d = devices && devices[tile.id];
    let kind = deviceKind(d);
    if (!kind) return null;
    if (tile.icon && kind === 'light') kind = 'switch';
    const out = {
      type: 'device',
      kind,
      deviceId: d.id,
      name: c.shortNames ? shortName(d.name, zoneName) : d.name,
    };
    if (kind === 'light') {
      out.dimmable = isSetable(d, 'dim');
      out.members = [memberInfo(d)];
      Object.assign(out, colorAbility(out.members));
    }
    if (kind === 'switch') out.icon = tile.icon || switchIcon(d);
    if (kind === 'sensor') {
      const all = sensorCaps(d);
      const chosen = tile.caps ? all.filter(c => tile.caps.includes(c)) : [];
      out.caps = (chosen.length ? chosen : all).slice(0, 2);
    }
    if (kind === 'thermostat') Object.assign(out, thermostatRange(d), { measured: hasCap(d, 'measure_temperature') });
    return out;
  }
  if (tile.type === 'radio') return radio || (cast && stations.length) ? { type: 'radio', kind: 'radio', name: 'Rádia' } : null;
  if (tile.type === 'preset') {
    if (!radio) return null;
    const preset = presetsOf(radio).find(p => p.id === tile.preset);
    if (!preset) return null;
    const parts = splitPresetTitle(preset.title);
    return { type: 'preset', kind: 'preset', preset: preset.id, name: parts.name, station: parts.station };
  }
  if (tile.type === 'station') {
    const list = radio ? stationsOf(radio) : (cast ? stations : []);
    const station = list.find(x => x.id === tile.station);
    if (!station) return null;
    const parts = splitPresetTitle(station.title);
    return { type: 'station', kind: 'station', station: station.id, name: parts.name, sub: parts.station };
  }
  if (tile.type === 'button') {
    const st = tile.stateId && devices ? devices[tile.stateId] : null;
    return {
      type: 'button', kind: 'button', buttonId: tile.id, name: tile.name, icon: tile.icon,
      ...(st && hasCap(st, 'onoff') ? { stateId: st.id } : {}),
    };
  }
  if (tile.type === 'source') {
    const src = radio ? sourcesOf(radio).find(s => s.id === tile.source) : null;
    return src ? { type: 'source', kind: 'source', source: src.id, name: src.title } : null;
  }
  if (tile.type === 'volume') return isSetable(speaker, 'volume_set') ? { type: 'volume', kind: 'volume', name: 'Hlasitost' } : null;
  if (tile.type === 'mute') return isSetable(speaker, 'volume_mute') ? { type: 'mute', kind: 'mute', name: 'Ztlumit' } : null;
  if (tile.type === 'voldown' || tile.type === 'volup') {
    return isSetable(speaker, 'volume_set') ? { type: tile.type, kind: tile.type, name: tile.type === 'volup' ? 'Zesílit' : 'Ztišit' } : null;
  }
  if (tile.type === 'lights') return { type: 'lights', kind: 'lights', name: 'Všechna světla' };
  if (tile.type === 'play') return isSetable(speaker, 'speaker_playing') ? { type: 'play', kind: 'play', name: 'Přehrávání' } : null;
  if (tile.type === 'nowplaying') return radio || speaker ? { type: 'nowplaying', kind: 'nowplaying', name: 'Právě hraje' } : null;
  if (tile.type === 'tone') return toneDevice(radio, speaker) ? { type: 'tone', kind: 'tone', name: 'Basy a výšky' } : null;
  if (tile.type === 'group') {
    const members = tile.ids.map(id => devices && devices[id]).filter(d => d && isSetable(d, 'onoff')).map(memberInfo);
    return {
      type: 'group',
      kind: 'group',
      groupId: tile.id,
      name: tile.name,
      mode: tile.mode,
      ...(tile.mode === 'scene' ? { level: tile.level, white: tile.white } : {}),
      members,
      light: members.some(m => m.light),
      dimmable: members.some(m => m.dimmable),
      ...colorAbility(members),
    };
  }
  if (tile.type === 'alloff') {
    const home = tile.scope === 'home';
    const members = Object.values(devices || {})
      .filter(d => isLight(d) && isSetable(d, 'onoff') && !isGroupDevice(d) && (home || (ctx.zoneIds && ctx.zoneIds.has(d.zone))))
      .filter(d => !(tile.except || []).includes(d.id))
      .sort(byName)
      .map(memberInfo);
    return { type: 'alloff', kind: 'alloff', name: home ? 'Zhasnout dům' : 'Zhasnout vše', members, ...(home ? { scope: 'home' } : {}) };
  }
  return null;
}

/**
 * Resolves the panel's pages and devices.
 * @returns {{title:string, zoneId:?string, zoneSource:?string, configured:number,
 *            pages:Array<{name:string, tiles:Array<object>}>, radioId:?string, speakerId:?string,
 *            wakeIds:string[]}}
 */
function resolvePanel(config, devices, zones, node) {
  const c = normalizeConfig(config);
  const { zoneId, source } = effectiveZone(c, devices, node);
  const zone = zoneId && zones ? zones[zoneId] : null;
  const zoneName = zone ? zone.name : '';
  const zoneIds = zoneSet(zones, zoneId, c.includeSubzones);

  let radio = null;
  if (c.radioId === 'auto') {
    radio = Object.values(devices || {}).filter(d => isRadio(d) && zoneIds.has(d.zone)).sort(byName)[0] || null;
  } else if (c.radioId !== 'none') {
    radio = devices[c.radioId] && isRadio(devices[c.radioId]) ? devices[c.radioId] : null;
  }

  let speaker = null;
  if (c.speakerId === 'auto') {
    // a radio that has volume / play itself (Arylic Presety with player controls) is its own speaker
    const selfSpeaker = radio && (isSetable(radio, 'volume_set') || isSetable(radio, 'speaker_playing'));
    speaker = selfSpeaker ? radio : guessSpeaker(devices, radio, zoneIds);
  } else if (c.speakerId !== 'none') {
    speaker = devices[c.speakerId] || null;
  }

  let wake = [];
  if (c.wakeId === 'auto') wake = allMotionSensors(devices).filter(d => zoneIds.has(d.zone));
  else if (c.wakeId !== 'none' && isMotionSensor(devices && devices[c.wakeId])) wake = [devices[c.wakeId]];

  // no Arylic, but an Echo or Google speaker: it plays My radio stations
  const cast = !radio && speaker ? castKind(speaker) : null;
  const stations = cast ? stationList(devices) : [];
  const ctx = { devices, radio, speaker, c, zoneName, zoneIds, cast, stations };
  const pages = c.pages.map(p => (p.kind === 'weather'
    ? { name: p.name, kind: 'weather', tiles: [] }
    : { name: p.name, tiles: p.tiles.map(t => resolveTile(t, ctx)).filter(Boolean) }));

  // the thermometer of the screen saver: picked, or the first one on the panel, or one in the room
  let saverSensor = null;
  if (c.saverId === 'auto') {
    // the room's own thermometer, not the weather station outside (the saver shows that one apart)
    const inside = d => isThermometer(d) && !isStation(d);
    const onPanel = pages.flatMap(p => p.tiles).map(t => t.deviceId && devices[t.deviceId]).find(inside);
    saverSensor = onPanel || allThermometers(devices).find(d => zoneIds.has(d.zone) && !isStation(d)) || null;
  } else if (c.saverId !== 'none') {
    saverSensor = isThermometer(devices && devices[c.saverId]) ? devices[c.saverId] : null;
  }

  return {
    title: (c.title && c.title.trim()) || zoneName || '',
    zoneId,
    zoneSource: source,
    configured: c.pages.reduce((n, p) => n + p.tiles.length + (p.kind === 'weather' ? 1 : 0), 0),
    weather: c.pages.some(p => p.kind === 'weather'),
    pages,
    radioId: radio ? radio.id : null,
    radioList: c.radioList,
    toneId: (toneDevice(radio, speaker) || {}).id || null,
    castKind: cast && stations.length ? cast : null,
    speakerId: speaker ? speaker.id : null,
    wakeIds: wake.map(d => d.id),
    wakeHold: c.wakeHold === 'always' ? null : Number(c.wakeHold) * 60 * 1000,
    muteAway: c.muteAway === 'none' || !wake.length ? null : Number(c.muteAway) * 1000,
    saver: c.saverId !== 'none',
    saverSensorId: saverSensor ? saverSensor.id : null,
    brightness: Number(c.brightness),
    // null: the same as awake, 0: off
    saverBrightness: c.saverBrightness === 'same' ? null : c.saverBrightness === 'off' ? 0 : Number(c.saverBrightness),
    // after the saver came on, the screen goes off (ms; null: stays on)
    saverOffMs: c.saverOff === 'never' ? null : Number(c.saverOff) * 60 * 1000,
  };
}

/** All resolved tiles of a panel, with their page index. */
function allTiles(binding) {
  const out = [];
  (binding.pages || []).forEach((p, pi) => p.tiles.forEach((t, ti) => out.push({ tile: t, page: pi, index: ti })));
  return out;
}

/** Value of a capability: the live value from a subscription first, else the device snapshot. */
/** What the home weather station measures now (null where it has nothing). */
function weatherStationState(device, live) {
  if (!device) return null;
  const v = cap => {
    if (!hasCap(device, cap)) return null;
    const x = valueOf(device, cap, live);
    return x === null || x === undefined || x === '' ? null : x;
  };
  const n = cap => {
    const x = v(cap);
    return x === null || !Number.isFinite(Number(x)) ? null : Number(x);
  };
  return {
    temperature: n('measure_temperature'),
    feelsLike: n('measure_temperature.feelsLike'),
    humidity: n('measure_humidity'),
    pressure: n('measure_pressure'),
    wind: n('measure_wind_strength'),
    gust: n('measure_gust_strength'),
    windAngle: n('measure_wind_angle'),
    windLetters: v('measure_wind_direction'),
    rainRate: n('measure_rain'),
    rainTotal: n('measure_rain.total'),
    uv: n('measure_ultraviolet'),
  };
}

function valueOf(device, cap, live) {
  if (live && device && live[device.id] && Object.prototype.hasOwnProperty.call(live[device.id], cap)) {
    return live[device.id][cap];
  }
  const o = capObj(device, cap);
  return o ? o.value : null;
}

function lightState(device, live) {
  return {
    on: !!valueOf(device, 'onoff', live),
    dim: hasCap(device, 'dim') ? valueOf(device, 'dim', live) : null,
  };
}

/** Whether a light that is on shows this scene: its brightness and its white. */
function showsScene(m, d, live, scene) {
  const near = (a, b, tol) => typeof a !== 'number' || Math.abs(a - b) <= tol;
  if (m.dimmable && !near(valueOf(d, 'dim', live), scene.level, 0.025)) return false;
  const colour = SCENE_COLORS[scene.white];
  if (colour) {
    if (!m.hue) return true;
    if (m.mode && valueOf(d, 'light_mode', live) === 'temperature') return false;
    const h = valueOf(d, 'light_hue', live);
    const hueOk = typeof h !== 'number' || Math.min(Math.abs(h - colour.hue), 1 - Math.abs(h - colour.hue)) <= 0.03;
    return hueOk && near(valueOf(d, 'light_saturation', live), colour.sat, 0.08);
  }
  const temp = WHITE_TEMPS[scene.white];
  if (temp === null || temp === undefined) return true;
  if (m.temp) {
    if (m.mode && valueOf(d, 'light_mode', live) === 'color') return false;
    return near(valueOf(d, 'light_temperature', live), temp, 0.06);
  }
  if (m.sat) return near(valueOf(d, 'light_saturation', live), 0, 0.06);
  return true;
}

/**
 * On / off and brightness of a group: on when any member is on, the brightness of those that
 * are on. With a scene ({level, white}) also whether all members show it.
 */
function groupState(members, devices, live, scene) {
  let onCount = 0;
  const dims = [];
  let active = !!scene && (members || []).length > 0;
  for (const m of members || []) {
    const d = devices && devices[m.id];
    if (!d || !valueOf(d, 'onoff', live)) {
      active = false;
      continue;
    }
    onCount++;
    if (m.dimmable) {
      const v = valueOf(d, 'dim', live);
      if (typeof v === 'number') dims.push(v);
    }
    if (scene && !showsScene(m, d, live, scene)) active = false;
  }
  return {
    on: onCount > 0,
    onCount,
    total: (members || []).length,
    dim: dims.length ? dims.reduce((a, b) => a + b, 0) / dims.length : null,
    ...(scene ? { active } : {}),
  };
}

/** groupState for a resolved group or all-off tile. */
function tileGroupState(tile, devices, live) {
  const scene = tile.mode === 'scene' ? { level: tile.level, white: tile.white } : undefined;
  return groupState(tile.members, devices, live, scene);
}

function thermostatState(device, live) {
  const t = valueOf(device, 'target_temperature', live);
  const m = hasCap(device, 'measure_temperature') ? valueOf(device, 'measure_temperature', live) : null;
  return { target: typeof t === 'number' ? t : null, temperature: typeof m === 'number' ? m : null };
}

/** Number in Czech notation: 21,5 */
function formatNumber(value, decimals) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  return value.toFixed(decimals).replace('.', ',');
}

/** Text of one sensor value: "21,5 °C", "45 %", "Otevřeno". */
function formatSensor(device, cap, value) {
  const def = SENSOR_CAPS[cap] || {};
  if (def.on) {
    if (value === null || value === undefined) return '-';
    return value ? def.on : def.off;
  }
  const o = capObj(device, cap) || {};
  const decimals = Math.min(def.decimals || 0, typeof o.decimals === 'number' ? o.decimals : 9);
  const units = typeof o.units === 'string' && o.units ? o.units : def.units || '';
  const n = formatNumber(value, decimals);
  return n === '-' || !units ? n : `${n} ${units}`;
}

function sensorState(device, caps, live) {
  return { values: (caps || []).map(cap => ({ cap, value: valueOf(device, cap, live), text: formatSensor(device, cap, valueOf(device, cap, live)) })) };
}

const PLACEHOLDER_RE = /^preset\s*\d+$/i;

/** Presets of an Arylic Presety device: [{id, title}] without the "3 · " number prefix. */
function presetsOf(device) {
  const o = capObj(device, PRESET_CAP);
  const values = (o && Array.isArray(o.values)) ? o.values : [];
  const all = values.map(v => ({
    id: String(v.id),
    title: titleOf(v.title, `Preset ${v.id}`).replace(/^\s*\d+\s*[·.:\-–]\s*/, '').trim() || `Preset ${v.id}`,
  }));
  const real = all.filter(p => !PLACEHOLDER_RE.test(p.title));
  return real.length ? real : all;
}

/** My radio stations of an Arylic Plus device (2.1+): [{ id, title }] in the user's order. */
function stationsOf(device) {
  const o = capObj(device, STATION_CAP);
  const values = (o && Array.isArray(o.values)) ? o.values : [];
  return values
    .filter(v => v && v.id !== undefined && String(v.id) !== EMPTY_STATION)
    .map(v => ({ id: String(v.id), title: titleOf(v.title, String(v.id)).trim() || String(v.id) }));
}

/** The network input (presets, streaming): "wifi" in Arylic Presety 1.3, "NET" in later versions. */
function isNetworkSource(id) {
  return /^(wifi|wi-fi|net|network|wlan)$/i.test(String(id || ''));
}

/** Id of the network input among the radio's inputs, or null. */
function networkSourceId(sources) {
  const s = (sources || []).find(x => isNetworkSource(x.id));
  return s ? s.id : null;
}

/** Inputs offered by the radio (those ticked in the Arylic Presety settings). */
function sourcesOf(device) {
  if (!isSetable(device, SOURCE_CAP)) return [];
  const o = capObj(device, SOURCE_CAP);
  const values = (o && Array.isArray(o.values)) ? o.values : [];
  return values.map(v => ({ id: String(v.id), title: titleOf(v.title, String(v.id)) }));
}

function radioState(device, live) {
  if (!device) return null;
  const current = valueOf(device, PRESET_CAP, live);
  const sources = sourcesOf(device);
  const source = sources.length ? valueOf(device, SOURCE_CAP, live) : null;
  const stations = hasCap(device, STATION_CAP) ? stationsOf(device) : [];
  const station = stations.length ? valueOf(device, STATION_CAP, live) : null;
  return {
    presets: presetsOf(device),
    current: current === null || current === undefined ? null : String(current),
    stations,
    station: station === null || station === undefined || String(station) === EMPTY_STATION ? null : String(station),
    power: hasCap(device, 'onoff') ? !!valueOf(device, 'onoff', live) : null,
    sources,
    source: source === null || source === undefined ? null : String(source),
  };
}

/**
 * A speaker that can play My radio stations without an Arylic: an Echo (app Amazon Echo,
 * by station name on TuneIn) or a Google Cast speaker (app Google Chromecast, by stream address).
 */
function castKind(device) {
  if (!device) return null;
  const d = `${device.driverId || ''} ${device.driverUri || ''} ${device.ownerUri || ''}`;
  if (/dev\.schweiger\.echo/.test(d)) return 'echo';
  if (/com\.google\.chromecast/.test(d)) return 'google';
  return null;
}

/** My radio stations as any Arylic Plus device offers them (the list is the same on all). */
function stationList(devices) {
  for (const d of Object.values(devices || {}).sort(byName)) {
    const list = hasCap(d, STATION_CAP) ? stationsOf(d) : [];
    if (list.length) return list;
  }
  return [];
}

/** The Arylic whose bass / treble the panel changes: the radio, else the speaker. */
function toneDevice(radio, speaker) {
  return [radio, speaker].find(d => d && ['arylic_bass', 'arylic_treble'].some(cap => isSetable(d, cap))) || null;
}

/** Bass and treble now: { bass, treble } (null where the board has none), -10..10. */
function toneState(device, live) {
  if (!device) return null;
  const read = cap => {
    if (!isSetable(device, cap)) return null;
    const v = Number(valueOf(device, cap, live));
    return Number.isFinite(v) ? Math.round(v) : 0;
  };
  const xover = isSetable(device, 'arylic_crossover') ? !!valueOf(device, 'arylic_crossover', live) : null;
  return {
    bass: read('arylic_bass'),
    treble: read('arylic_treble'),
    // the crossover of a 2.1 board: subwoofer below this frequency (50..300 Hz)
    xover,
    xfreq: isSetable(device, 'arylic_crossover_freq') ? (read('arylic_crossover_freq') || 80) : null,
  };
}

function speakerState(device, live) {
  if (!device) return null;
  return {
    canPlay: isSetable(device, 'speaker_playing'),
    canNext: isSetable(device, 'speaker_next'),
    canVolume: isSetable(device, 'volume_set'),
    canMute: isSetable(device, 'volume_mute'),
    muted: hasCap(device, 'volume_mute') ? !!valueOf(device, 'volume_mute', live) : null,
    playing: hasCap(device, 'speaker_playing') ? !!valueOf(device, 'speaker_playing', live) : null,
    volume: hasCap(device, 'volume_set') ? valueOf(device, 'volume_set', live) : null,
    track: hasCap(device, 'speaker_track') ? valueOf(device, 'speaker_track', live) : null,
    artist: hasCap(device, 'speaker_artist') ? valueOf(device, 'speaker_artist', live) : null,
  };
}

/** Capabilities to watch per role. */
const WATCH = {
  light: ['onoff', 'dim'],
  switch: ['onoff'],
  thermostat: ['target_temperature', 'measure_temperature'],
  group: ['onoff', 'dim', 'light_temperature', 'light_mode', 'light_saturation'],
  alloff: ['onoff'],
  radio: [PRESET_CAP, 'onoff', SOURCE_CAP, STATION_CAP],
  tone: TONE_CAPS,
  speaker: ['speaker_playing', 'volume_set', 'volume_mute', 'speaker_track', 'speaker_artist'],
};

/** Every light the whole-house tile switches off (for the settings page and a check by hand). */
function houseLights(devices, except = []) {
  return Object.values(devices || {})
    .filter(d => isLight(d) && isSetable(d, 'onoff') && !isGroupDevice(d) && !except.includes(d.id))
    .sort(byName);
}

module.exports = {
  houseLights,
  weatherStationState,
  DEFAULT_CONFIG,
  SOURCE_CAP,
  STATION_CAP,
  EMPTY_STATION,
  TONE_CAPS,
  WAKE_HOLDS,
  SAVER_OFFS,
  cleanBrightness,
  castKind,
  stationList,
  toneDevice,
  toneState,
  RADIO_LISTS,
  stationsOf,
  sourcesOf,
  isNetworkSource,
  networkSourceId,
  MAX_PAGES,
  MAX_TILES,
  TILE_COLOR_IDS,
  tileKey,
  SENSOR_CAPS,
  deviceKind,
  sensorCaps,
  switchIcon,
  thermostatRange,
  allTiles,
  thermostatState,
  sensorState,
  formatSensor,
  formatNumber,
  PRESET_CAP,
  WATCH,
  APP_ID,
  normalizeConfig,
  resolvePanel,
  effectiveZone,
  panelZone,
  zoneLights,
  zoneSwitches,
  isTileable,
  isSwitch,
  isOwnPanel,
  zoneSet,
  allRadios,
  allSpeakers,
  isArylic,
  WAKE_CAPS,
  wakeCaps,
  isThermometer,
  allThermometers,
  saverState,
  splitPresetTitle,
  GROUP_MODES,
  MAX_GROUP,
  valueOf,
  isGroupDevice,
  memberInfo,
  groupState,
  tileGroupState,
  WHITE_TEMPS,
  SCENE_COLORS,
  SCENE_TONES,
  isMotionSensor,
  allMotionSensors,
  isLight,
  isRadio,
  isSpeaker,
  hasCap,
  isSetable,
  lightState,
  radioState,
  speakerState,
  presetsOf,
};
