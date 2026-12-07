'use strict';

/**
 * Parser for the status line that SolarEco OPL regulators print on their
 * serial port roughly once per second, e.g.:
 *
 *   M:4 P:1:3 R:0 F:0 U:223 225V 388mA 87W 50Hz 25C 347us 2Wh
 *
 * Tokens with a "X:" prefix are status fields, the rest are values with units.
 * The parser is token based (not position based), so it tolerates firmware
 * versions that add, drop or reorder fields.
 */

const UNIT_RE = /^(-?\d+(?:\.\d+)?)(kWh|Wh|mA|Hz|us|µs|V|A|W|C)$/;
const KEY_RE = /^([A-Za-z]):(.+)$/;

function parseLine(line) {
  if (typeof line !== 'string') return null;
  const raw = line.trim();
  if (!raw) return null;

  const tokens = raw.split(/\s+/);
  const out = { raw };

  for (const token of tokens) {
    const kv = KEY_RE.exec(token);
    if (kv) {
      const key = kv[1].toUpperCase();
      const value = kv[2];
      switch (key) {
        case 'M': out.mode = Number(value); break;
        case 'P': out.p = value; break;
        case 'R': out.relay = value !== '0'; break;
        case 'F': out.fan = value !== '0'; break;
        case 'U': out.targetVoltage = Number(value); break;
        default:
          if (!out.extra) out.extra = {};
          out.extra[key] = value;
      }
      continue;
    }

    const m = UNIT_RE.exec(token);
    if (!m) continue;
    const n = Number(m[1]);
    switch (m[2]) {
      case 'V': out.voltage = n; break;
      case 'mA': out.current = n / 1000; break;
      case 'A': out.current = n; break;
      case 'W': out.power = n; break;
      case 'Hz': out.frequency = n; break;
      case 'C': out.temperature = n; break;
      case 'us':
      case 'µs': out.pulseWidth = n; break;
      case 'Wh': out.energyWh = n; break;
      case 'kWh': out.energyWh = n * 1000; break;
      default: break;
    }
  }

  // A line is only useful if it carries at least power and voltage.
  if (!Number.isFinite(out.power) || !Number.isFinite(out.voltage)) return null;
  return out;
}

module.exports = { parseLine };
