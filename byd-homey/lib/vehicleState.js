'use strict';

/*
 * Turns raw BYD realtime / GPS payloads into clean values for Homey.
 * Field meanings and sentinel values follow pyBYD models/realtime.py.
 * Every value is null when it is unknown, so the device can keep the last
 * known value instead of showing garbage (e.g. -1 while the car sleeps).
 */

function num(value) {
  if (value === null || value === undefined || value === '' || value === '--') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonNegative(value) {
  const n = num(value);
  return n === null || n < 0 ? null : n;
}

/*
 * Charging / cable state.
 *
 * Realtime data: chargeState 1 = charging is reliable. The value 15 ("gun connected")
 * does NOT reset when the cable is unplugged (pyBYD, confirmed on a Sealion 7), and
 * connectState is permanently -1 on Sealion 7 and other EU 2024 cars.
 * The smart-charging endpoint (/control/smartCharge/homePage) has a usable
 * connectState: 0 = unplugged, 1 = plugged in. Same approach as hass-byd-vehicle.
 */
function isCharging(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cs = num(raw.chargeState);
  const alt = num(raw.chargingState);
  if (cs === 1 || alt === 1) return true;
  if ([0, 15].includes(cs) || [0, 15].includes(alt)) return false;
  return null;
}

function cableConnected(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const c = num(raw.connectState);
  if (c === 1) return true;
  if (c === 0) return false;
  return null;
}

/**
 * @param {object} realtime raw realtime payload
 * @param {object|null} charging raw smartCharge/homePage payload (null if unavailable)
 * @returns {string|null} ev_charging_state value, null when unknown
 */
function combineChargingState(realtime, charging) {
  const charge = isCharging(charging) === true || isCharging(realtime) === true;
  if (charge) return 'plugged_in_charging';
  const cable = cableConnected(charging) ?? cableConnected(realtime);
  if (cable === true) return 'plugged_in';
  if (cable === false) return 'plugged_out';
  // No cable info at all: only "not charging" is known.
  if (isCharging(realtime) === false && num(realtime && realtime.chargeState) === 0) return 'plugged_out';
  return null;
}

function chargingState(raw) {
  return combineChargingState(raw, null);
}

/** Short text with the raw charging-related fields, shown in the device settings for troubleshooting. */
function chargingDiagnostics(raw, charging) {
  const pick = (obj, keys) => (obj && typeof obj === 'object'
    ? keys.filter((k) => obj[k] !== undefined).map((k) => `${k}=${obj[k]}`).join(', ')
    : '');
  const rt = pick(raw, ['onlineState', 'chargeState', 'chargingState', 'connectState', 'waitStatus', 'gl', 'powerGear',
    'oilPercent', 'oilEndurance', 'recent50kmEnergy', 'totalEnergy', 'nearestEnergyConsumption', 'nearestEnergyConsumptionUnit',
    'elecPercent', 'fullHour', 'fullMinute', 'remainingHours', 'remainingMinutes']);
  const ch = pick(charging, ['chargingState', 'connectState', 'waitStatus', 'soc', 'fullHour', 'fullMinute']);
  return ch ? `${rt} | smartCharge: ${ch}` : rt;
}

// LockState: 0 = unavailable, 1 = unlocked, 2 = locked
function lockedState(raw) {
  const locks = ['leftFrontDoorLock', 'rightFrontDoorLock', 'leftRearDoorLock', 'rightRearDoorLock']
    .map((k) => num(raw[k]))
    .filter((v) => v === 1 || v === 2);
  if (!locks.length) return null;
  return locks.every((v) => v === 2);
}

// DoorOpenState: 0 = closed, 1 = open
function doorsOpen(raw) {
  const doors = ['leftFrontDoor', 'rightFrontDoor', 'leftRearDoor', 'rightRearDoor', 'backCover', 'trunkLid',
    'slidingDoor', 'forehold'].map((k) => num(raw[k])).filter((v) => v === 0 || v === 1);
  if (!doors.length) return null;
  return doors.some((v) => v === 1);
}

// WindowState: 1 = closed, 2 = open
function windowsOpen(raw) {
  const windows = ['leftFrontWindow', 'rightFrontWindow', 'leftRearWindow', 'rightRearWindow', 'skylight']
    .map((k) => num(raw[k])).filter((v) => v === 1 || v === 2);
  if (!windows.length) return null;
  return windows.some((v) => v === 2);
}

// Tire pressure in bar. tirePressUnit: 1 = bar, 2 = psi, 3 = kPa.
function tirePressure(value, unit) {
  const n = num(value);
  if (n === null || n <= 0) return null;
  let bar;
  if (unit === 2) bar = n * 0.0689476;
  else if (unit === 3 || n > 20) bar = n / 100;
  else bar = n;
  return Math.round(bar * 100) / 100;
}

function minutes(hours, mins) {
  const h = nonNegative(hours);
  const m = nonNegative(mins);
  if (h === null && m === null) return null;
  return (h || 0) * 60 + (m || 0);
}

/**
 * @param {object} raw realtime payload from BydClient.getRealtime()
 */
/*
 * Plug-in hybrids (DM-i) send consumption strings that combine the electric
 * and the fuel leg, e.g. "6.1+8.4", "6.1kW·h/100km+8.4L/100km" or
 * "(19.7kW·h+3.5L)/100km" (see pyBYD models/realtime.py). Returns the fuel
 * leg in L/100km, or null.
 */
function fuelLeg(rawValue) {
  if (rawValue === null || rawValue === undefined) return null;
  const text = String(rawValue).trim();
  if (!text || text === '--') return null;
  const numOf = (t) => {
    const m = /^-?\d+(?:\.\d+)?/.exec(String(t).trim());
    return m ? Number(m[0]) : null;
  };
  const unitOf = (t) => String(t).trim().replace(/^-?\d+(?:\.\d+)?/, '').trim();
  const isFuel = (u) => /^L\b|^L\//i.test(u) || /^l\/100/i.test(u);
  const isEv = (u) => /kw/i.test(u);

  let legs = null;
  const paren = /^\(([^)]*)\)\s*\/?\s*(.*)$/.exec(text);
  if (paren && paren[1].includes('+')) {
    const [a, b] = paren[1].split('+');
    legs = [a.trim(), b.trim()];
  } else if (text.includes('+')) {
    const i = text.indexOf('+');
    legs = [text.slice(0, i).trim(), text.slice(i + 1).trim()];
  }
  let value = null;
  if (legs) {
    const [first, second] = legs;
    // Units beat position; without units the second leg is fuel.
    if (isFuel(unitOf(first)) || (isEv(unitOf(second)) && !isEv(unitOf(first)))) value = numOf(first);
    else value = numOf(second);
  } else if (isFuel(unitOf(text))) {
    value = numOf(text);
  }
  return value !== null && value > 0 && value < 50 ? value : null;
}

function parseRealtime(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const online = num(raw.onlineState);
  const temp = num(raw.tempInCar);
  const unit = num(raw.tirePressUnit);
  const timestamp = num(raw.time);
  const charging = chargingState(raw);
  const timeToFull = charging === 'plugged_in_charging'
    ? (minutes(raw.fullHour, raw.fullMinute) ?? minutes(raw.remainingHours, raw.remainingMinutes))
    : null;

  return {
    online: online === 1 ? true : (online === 2 ? false : null),
    soc: nonNegative(raw.elecPercent) ?? nonNegative(raw.powerBattery),
    rangeKm: nonNegative(raw.enduranceMileage) ?? nonNegative(raw.evEndurance),
    odometerKm: nonNegative(raw.totalMileage),
    chargingState: charging,
    timeToFullMin: timeToFull,
    locked: lockedState(raw),
    doorsOpen: doorsOpen(raw),
    windowsOpen: windowsOpen(raw),
    tempInCar: temp === null || temp === -129 || temp < -60 ? null : temp,
    batteryPowerW: num(raw.gl),
    // Plug-in hybrids only (null on electric cars)
    fuelPercent: (() => {
      const v = nonNegative(raw.oilPercent);
      return v === null || v > 100 ? null : v;
    })(),
    fuelRangeKm: nonNegative(raw.oilEndurance),
    fuelConsumptionRecent: fuelLeg(raw.recent50kmEnergy)
      ?? (/L/i.test(String(raw.nearestEnergyConsumptionUnit || '')) ? (() => {
        const v = num(raw.nearestEnergyConsumption);
        return v !== null && v > 0 && v < 50 ? v : null;
      })() : null),
    fuelConsumptionAvg: fuelLeg(raw.totalEnergy),
    speedKmh: nonNegative(raw.speed),
    vehicleOn: num(raw.powerGear) === 3 ? true : (num(raw.powerGear) === 1 ? false : null),
    tires: {
      fl: tirePressure(raw.leftFrontTirepressure, unit),
      fr: tirePressure(raw.rightFrontTirepressure, unit),
      rl: tirePressure(raw.leftRearTirepressure, unit),
      rr: tirePressure(raw.rightRearTirepressure, unit),
    },
    // BYD sends seconds or milliseconds depending on endpoint
    timestamp: timestamp && timestamp > 0 ? (timestamp < 1e12 ? timestamp * 1000 : timestamp) : null,
  };
}

/** @param {object} raw GPS payload from BydClient.getGps() */
function parseGps(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = num(raw.latitude ?? raw.latitudeDone);
  const lon = num(raw.longitude ?? raw.longitudeDone);
  if (lat === null || lon === null || (lat === 0 && lon === 0)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { latitude: lat, longitude: lon };
}

/** Great-circle distance in metres. */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

module.exports = {
  fuelLeg,
  parseRealtime, parseGps, distanceMeters, num, chargingDiagnostics, combineChargingState,
};
