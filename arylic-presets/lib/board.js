'use strict';

const sources = require('./sources');

/**
 * Base-board settings reachable through the UART API (developer.arylic.com/uartapi).
 * Deliberately left out: SYS:RESET (factory reset), DEF/SAV (factory defaults),
 * WRS/network setup, COE/COD (Bluetooth PIN, reboots), PMT (prompt voice, reboots).
 * `key` = Homey setting id, `uart` = command, `kind` = bool | int | source.
 */
const SETTINGS = [
  { key: 'bass', uart: 'BAS', kind: 'int', min: -10, max: 10 },
  { key: 'treble', uart: 'TRE', kind: 'int', min: -10, max: 10 },
  { key: 'mid', uart: 'MID', kind: 'int', min: -10, max: 10 },
  { key: 'virtual_bass', uart: 'VBS', kind: 'bool' },
  { key: 'balance', uart: 'BAL', kind: 'int', min: -100, max: 100 },
  { key: 'max_volume', uart: 'MXV', kind: 'int', min: 30, max: 100 },
  { key: 'fixed_volume', uart: 'VOF', kind: 'int', min: 0, max: 100 },
  { key: 'volume_step', uart: 'VST', kind: 'int', min: 0, max: 10 },
  { key: 'eq_enabled', uart: 'EQE', kind: 'bool' },
  { key: 'crossfilter', uart: 'CFE', kind: 'bool' },
  { key: 'crossfilter_freq', uart: 'CFF', kind: 'int', min: 50, max: 300 },
  { key: 'led', uart: 'LED', kind: 'bool' },
  { key: 'beep', uart: 'BEP', kind: 'bool' },
  { key: 'power_on_source', uart: 'POM', kind: 'source' },
  { key: 'mute_delay', uart: 'DLY', kind: 'int', min: 0, max: 32767 },
  { key: 'auto_switch', uart: 'ASW', kind: 'bool' },
  { key: 'autoplay', uart: 'APL', kind: 'bool' },
  { key: 'standby_on_power', uart: 'SOP', kind: 'bool' },
];

const BY_KEY = new Map(SETTINGS.map(s => [s.key, s]));
const BY_UART = new Map(SETTINGS.map(s => [s.uart, s]));

/** Values STA already carries; no need to query them separately. */
const FROM_STA = { TRE: 'treble', BAS: 'bass', LED: 'led' };

/** UART queries for a full read. */
function readQueries() {
  const fromSta = new Set(Object.keys(FROM_STA));
  return ['STA', 'VER', 'LST', 'PEQ', 'EQS', ...SETTINGS.filter(s => !fromSta.has(s.uart)).map(s => s.uart)];
}

/** Board value (string) → Homey setting value, or undefined when it can't be used. */
function toSetting(def, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (def.kind === 'bool') {
    if (/^(1|on|true)$/i.test(raw)) return true;
    if (/^(0|off|false)$/i.test(raw)) return false;
    return undefined;
  }
  if (def.kind === 'int') {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return undefined;
    return Math.max(def.min, Math.min(def.max, n));
  }
  if (def.kind === 'source') {
    const id = sources.fromUart(raw);
    const src = id && sources.get(id);
    return src ? src.uart : undefined;
  }
  return undefined;
}

/** Homey setting value → UART set command. */
function toCommand(def, value) {
  if (def.kind === 'bool') return `${def.uart}:${value ? 1 : 0}`;
  if (def.kind === 'int') {
    const n = Math.max(def.min, Math.min(def.max, Math.round(Number(value))));
    return `${def.uart}:${n}`;
  }
  if (def.kind === 'source') return `${def.uart}:${value}`;
  throw new Error(`Unknown setting kind ${def.kind}`);
}

/**
 * Turns parsed UART replies (parseUart) into { settings, supported, unsupported, info }.
 * `supported`/`unsupported` are setting keys.
 */
function interpret(replies) {
  const settings = {};
  const supported = [];
  const unsupported = [];

  const sta = replies.STA ? replies.STA.split(',').map(s => s.trim()) : null;
  const staValues = sta ? { TRE: sta[3], BAS: sta[4], LED: sta[8] } : {};

  for (const def of SETTINGS) {
    const raw = FROM_STA[def.uart] && sta ? staValues[def.uart] : replies[def.uart];
    const value = toSetting(def, raw);
    if (value === undefined) {
      unsupported.push(def.key);
    } else {
      settings[def.key] = value;
      supported.push(def.key);
    }
  }

  return {
    settings,
    supported,
    unsupported,
    info: {
      version: replies.VER || null,
      lst: replies.LST || null,
      eqList: parseEqList(replies.PEQ),
      eqActive: replies.EQS !== undefined ? replies.EQS : null,
      source: sta ? sources.fromUart(sta[0]) : null,
    },
  };
}

/** "0@Flat,1@Rock,2@Jazz" → [{ index: '0', name: 'Flat' }, …] */
function parseEqList(raw) {
  if (!raw) return [];
  return String(raw).split(',').map(part => {
    const m = part.trim().match(/^(\d+)@(.+)$/);
    return m ? { index: m[1], name: m[2].trim() } : null;
  }).filter(Boolean);
}

module.exports = {
  SETTINGS, BY_KEY, BY_UART, readQueries, toSetting, toCommand, interpret, parseEqList,
};
