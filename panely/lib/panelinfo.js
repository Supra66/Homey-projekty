'use strict';

const http = require('http');

/** Why an ESP32 started (openHASP /api/info/ "Reset Reason", CPU0), in plain words. */
const REASONS = {
  POWERON_RESET: { kind: 'power', text: 'zapnutí napájení (panel ztratil napájení nebo kleslo napětí)' },
  RTCWDT_BROWN_OUT_RESET: { kind: 'power', text: 'pokles napětí' },
  SW_CPU_RESET: { kind: 'software', text: 'restart softwaru (pád firmwaru nebo příkaz restart)' },
  SW_RESET: { kind: 'software', text: 'restart softwaru (pád firmwaru nebo příkaz restart)' },
  TG0WDT_SYS_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  TG1WDT_SYS_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  TGWDT_CPU_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  RTCWDT_SYS_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  RTCWDT_CPU_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  RTCWDT_RTC_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  OWDT_RESET: { kind: 'watchdog', text: 'zamrznutí (hlídací časovač)' },
  EXT_CPU_RESET: { kind: 'other', text: 'tlačítko reset' },
  DEEPSLEEP_RESET: { kind: 'other', text: 'probuzení z hlubokého spánku' },
  RECONNECT: { kind: 'network', text: 'jen výpadek spojení (Wi-Fi nebo MQTT), panel se nerestartoval' },
};

function describeReason(code) {
  return REASONS[code] || { kind: 'other', text: code ? String(code) : 'neznámý důvod' };
}

/** "1d 2h 3m 4s" -> seconds */
function parseUptime(text) {
  const unit = { d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  for (const m of String(text || '').matchAll(/(\d+)\s*([dhms])/g)) total += Number(m[1]) * unit[m[2]];
  return total;
}

/** The parts of openHASP's /api/info/ the restart log needs. */
function parseInfo(json) {
  const o = (json && json.openHASP) || {};
  const mod = (json && json.Module) || {};
  const lvgl = (json && json['LVGL Memory']) || {};
  const wifi = (json && json.Wifi) || {};
  const raw = String(mod['Reset Reason'] || '');
  const m = /CPU0:\s*([A-Z0-9_]+)/.exec(raw);
  return {
    uptime: parseUptime(o.Uptime),
    reason: m ? m[1] : (raw.trim() || null),
    lvglFree: lvgl.Free || null,
    rssi: wifi['Signal Strength'] ? String(wifi['Signal Strength']).replace(/\s*\(.*\)/, '') : null,
  };
}

function fetchInfo(ip, { port = 80, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: ip, port, path: '/api/info/', timeout }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(parseInfo(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        } catch (err) {
          reject(new Error('neplatná odpověď panelu'));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('panel neodpověděl')));
    req.on('error', reject);
  });
}

module.exports = { REASONS, describeReason, parseUptime, parseInfo, fetchInfo };
