'use strict';

/**
 * Input sources of LinkPlay/Arylic devices.
 * - bit:     flag in getStatusEx.plm_support (NET is always available)
 * - switch:  argument for setPlayerCmd:switchmode:<x> (HTTP)
 * - uart:    name used by the base board (SRC / POM / LST)
 * - modes:   getPlayerStatus.mode values that mean this source
 * Sources: developer.arylic.com/httpapi, developer.arylic.com/uartapi, python-linkplay consts.
 */
const SOURCES = [
  {
    id: 'NET', bit: 0, switch: 'wifi', uart: 'NET', modes: [],
    title: { en: 'Wi-Fi / network', cs: 'Wi-Fi / síť', de: 'WLAN / Netzwerk' },
  },
  {
    id: 'LINE-IN', bit: 2, switch: 'line-in', uart: 'LINE-IN', modes: [40],
    title: { en: 'LINE IN', cs: 'LINE IN', de: 'LINE IN' },
  },
  {
    id: 'BT', bit: 4, switch: 'bluetooth', uart: 'BT', modes: [41],
    title: { en: 'Bluetooth', cs: 'Bluetooth', de: 'Bluetooth' },
  },
  {
    id: 'USB', bit: 8, switch: 'udisk', uart: 'USB', modes: [11, 21],
    title: { en: 'USB drive', cs: 'USB disk', de: 'USB-Stick' },
  },
  {
    id: 'OPT', bit: 16, switch: 'optical', uart: 'OPT', modes: [43],
    title: { en: 'Optical', cs: 'Optický', de: 'Optisch' },
  },
  {
    id: 'COAX', bit: 64, switch: 'co-axial', uart: 'COAX', modes: [45],
    title: { en: 'Coaxial', cs: 'Koaxiální', de: 'Koaxial' },
  },
  {
    id: 'LINE-IN2', bit: 256, switch: 'line-in2', uart: 'LINE-IN2', modes: [47],
    title: { en: 'LINE IN 2', cs: 'LINE IN 2', de: 'LINE IN 2' },
  },
  {
    id: 'HDMI', bit: 1024, switch: 'HDMI', uart: 'HDMI', modes: [49],
    title: { en: 'HDMI', cs: 'HDMI', de: 'HDMI' },
  },
  {
    id: 'USBDAC', bit: 32768, switch: 'PCUSB', uart: 'USBDAC', modes: [51],
    title: { en: 'USB DAC', cs: 'USB DAC', de: 'USB-DAC' },
  },
  {
    id: 'OPT2', bit: 262144, switch: 'optical2', uart: 'OPT2', modes: [56],
    title: { en: 'Optical 2', cs: 'Optický 2', de: 'Optisch 2' },
  },
  {
    id: 'COAX2', bit: 524288, switch: 'co-axial2', uart: 'COAX2', modes: [57],
    title: { en: 'Coaxial 2', cs: 'Koaxiální 2', de: 'Koaxial 2' },
  },
  {
    id: 'ARC', bit: 4194304, switch: 'ARC', uart: 'ARC', modes: [58],
    title: { en: 'HDMI ARC', cs: 'HDMI ARC', de: 'HDMI ARC' },
  },
];

const BY_ID = new Map(SOURCES.map(s => [s.id, s]));
const DEFAULT_IDS = ['NET', 'LINE-IN', 'BT', 'OPT'];

function get(id) {
  return BY_ID.get(String(id || '').toUpperCase()) || null;
}

/** Source for a getPlayerStatus mode. Multiroom guest (99) returns null (unknown). */
function fromMode(mode) {
  const n = Number(mode);
  if (n === 99) return null;
  const hit = SOURCES.find(s => s.modes.includes(n));
  return hit ? hit.id : 'NET';
}

/** Source for a base-board name (STA/SRC/POM). */
function fromUart(name) {
  const n = String(name || '').trim().toUpperCase();
  if (!n) return null;
  const hit = SOURCES.find(s => s.uart === n || s.id === n);
  if (hit) return hit.id;
  if (n === 'WIFI') return 'NET';
  if (n === 'LINE') return 'LINE-IN';
  if (n === 'UDISK') return 'USB';
  return null;
}

/**
 * Sources the device has: base-board LST list when known, else plm_support bits,
 * else a sensible default. NET is always first. `hidden` removes ids the user hides.
 */
function available(status, { lst = null, hidden = [], current = null } = {}) {
  let ids = null;

  if (lst) {
    const parsed = String(lst).split(/[,;|\s]+/).map(fromUart).filter(Boolean);
    if (parsed.length) ids = parsed;
  }
  if (!ids) {
    const raw = status && status.plm_support;
    const flags = raw ? parseInt(String(raw), String(raw).toLowerCase().startsWith('0x') ? 16 : 10) : 0;
    if (Number.isFinite(flags) && flags > 0) {
      ids = SOURCES.filter(s => s.bit && (flags & s.bit) === s.bit).map(s => s.id);
    }
  }
  if (!ids) ids = DEFAULT_IDS.slice(1);

  const hide = new Set(hidden.map(h => String(h).trim().toUpperCase()).filter(Boolean));
  const set = new Set(['NET', ...ids]);
  const list = SOURCES.filter(s => set.has(s.id) && !hide.has(s.id)).map(s => s.id);
  if (current && !list.includes(current) && get(current)) list.push(current);
  if (!list.length) list.push('NET');
  return list;
}

function title(id, lang = 'en') {
  const s = get(id);
  if (!s) return String(id || '');
  return s.title[lang] || s.title.en;
}

module.exports = {
  SOURCES, get, fromMode, fromUart, available, title,
};
