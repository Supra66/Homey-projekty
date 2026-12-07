'use strict';

const { EventEmitter } = require('events');

/**
 * Weather for the panels' "Počasí" page: the forecast from Open-Meteo (free, no key, models
 * of the German and other weather services), refreshed every half hour, and what the home
 * weather station measures (a Homey device) for "now".
 */
const REFRESH_MS = 30 * 60 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const URL = 'https://api.open-meteo.com/v1/forecast';

/** WMO weather code -> Czech text and icon (MDI, in the panel font). */
function describe(code, isDay = true) {
  const c = Number(code);
  if (c === 0) return { text: 'Jasno', icon: isDay ? 'weather-sunny' : 'weather-night', tone: isDay ? 'sun' : 'night' };
  if (c === 1) return { text: 'Skoro jasno', icon: isDay ? 'weather-sunny' : 'weather-night', tone: isDay ? 'sun' : 'night' };
  if (c === 2) return { text: 'Polojasno', icon: 'weather-partly-cloudy', tone: isDay ? 'sun' : 'cloud' };
  if (c === 3) return { text: 'Zataženo', icon: 'weather-cloudy', tone: 'cloud' };
  if (c === 45 || c === 48) return { text: 'Mlha', icon: 'weather-fog', tone: 'cloud' };
  if (c >= 51 && c <= 55) return { text: 'Mrholení', icon: 'weather-rainy', tone: 'rain' };
  if (c === 56 || c === 57) return { text: 'Mrznoucí mrholení', icon: 'weather-snowy-rainy', tone: 'snow' };
  if (c === 61) return { text: 'Slabý déšť', icon: 'weather-rainy', tone: 'rain' };
  if (c === 63) return { text: 'Déšť', icon: 'weather-rainy', tone: 'rain' };
  if (c === 65) return { text: 'Silný déšť', icon: 'weather-pouring', tone: 'rain' };
  if (c === 66 || c === 67) return { text: 'Mrznoucí déšť', icon: 'weather-snowy-rainy', tone: 'snow' };
  if (c === 71) return { text: 'Slabé sněžení', icon: 'weather-snowy', tone: 'snow' };
  if (c === 73 || c === 77) return { text: 'Sněžení', icon: 'weather-snowy', tone: 'snow' };
  if (c === 75) return { text: 'Husté sněžení', icon: 'weather-snowy', tone: 'snow' };
  if (c === 80 || c === 81) return { text: 'Přeháňky', icon: 'weather-rainy', tone: 'rain' };
  if (c === 82) return { text: 'Silné přeháňky', icon: 'weather-pouring', tone: 'rain' };
  if (c === 85 || c === 86) return { text: 'Sněhové přeháňky', icon: 'weather-snowy', tone: 'snow' };
  if (c === 95) return { text: 'Bouřka', icon: 'weather-lightning', tone: 'storm' };
  if (c === 96 || c === 99) return { text: 'Bouřka s kroupami', icon: 'weather-lightning-rainy', tone: 'storm' };
  return { text: '', icon: 'weather-cloudy', tone: 'cloud' };
}

const DIRS = ['S', 'SV', 'V', 'JV', 'J', 'JZ', 'Z', 'SZ'];

/** Wind direction in degrees -> Czech (S = sever, J = jih, V = východ, Z = západ). */
function windDir(deg) {
  if (deg === null || deg === undefined || deg === '') return '';
  const n = Number(deg);
  if (!Number.isFinite(n)) return '';
  return DIRS[Math.round((((n % 360) + 360) % 360) / 45) % 8];
}

/** Station letters (N, NNW, SW…) -> Czech letters, or from the angle when there is one. */
function windText(angle, letters) {
  const fromAngle = windDir(angle);
  if (fromAngle) return fromAngle;
  return String(letters || '').toUpperCase().replace(/[NSEW]/g, ch => ({ N: 'S', S: 'J', E: 'V', W: 'Z' })[ch]);
}

class WeatherService extends EventEmitter {

  /**
   * @param {object} o
   * @param {function} o.location  async () => { lat, lon } (Homey's location)
   * @param {function} [o.fetch]   fetch() for tests
   */
  constructor({ location, fetch: doFetch, log = () => {}, error = () => {}, now = () => Date.now() }) {
    super();
    this.location = location;
    this.fetch = doFetch || ((...a) => fetch(...a));
    this.log = log;
    this.error = error;
    this.now = now;
    this.data = null; // { at, current, days }
    this.lastError = null;
    this.timer = null;
    this.users = 0;
  }

  /** A panel shows the weather page: keep the forecast fresh. */
  start() {
    this.users++;
    if (this.users === 1) this.refresh();
  }

  stop(all = false) {
    this.users = all ? 0 : Math.max(0, this.users - 1);
    if (!this.users) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (this.users) this.timer = setTimeout(() => this.refresh(), ms);
  }

  async refresh() {
    try {
      const { lat, lon } = await this.location();
      if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) throw new Error('Homey nezná svou polohu');
      const q = new URLSearchParams({
        latitude: Number(lat).toFixed(3),
        longitude: Number(lon).toFixed(3),
        current: 'temperature_2m,apparent_temperature,relative_humidity_2m,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation,weather_code,is_day',
        daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max',
        timezone: 'auto',
        forecast_days: '5',
        wind_speed_unit: 'kmh',
      });
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      let res;
      try {
        res = await this.fetch(`${URL}?${q}`, { signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
      if (!res.ok) throw new Error(`předpověď: HTTP ${res.status}`);
      this.data = WeatherService.parse(await res.json(), this.now());
      this.lastError = null;
      this.emit('update', this.data);
      this.schedule(REFRESH_MS);
    } catch (err) {
      this.lastError = err.message;
      this.log(`počasí: ${err.message}`);
      this.schedule(RETRY_MS);
    }
  }

  /** Open-Meteo answer -> { at, current, days: [{ date, code, max, min, rain, prob }] } */
  static parse(j, at = Date.now()) {
    const c = j && j.current ? j.current : {};
    const d = j && j.daily ? j.daily : {};
    const days = (d.time || []).map((date, i) => ({
      date,
      code: num(d.weather_code, i),
      max: num(d.temperature_2m_max, i),
      min: num(d.temperature_2m_min, i),
      rain: num(d.precipitation_sum, i),
      prob: num(d.precipitation_probability_max, i),
    }));
    return {
      at,
      current: {
        temperature: numv(c.temperature_2m),
        feelsLike: numv(c.apparent_temperature),
        humidity: numv(c.relative_humidity_2m),
        pressure: numv(c.pressure_msl),
        wind: numv(c.wind_speed_10m),
        gust: numv(c.wind_gusts_10m),
        windAngle: numv(c.wind_direction_10m),
        rain: numv(c.precipitation),
        code: numv(c.weather_code),
        isDay: c.is_day === undefined ? true : !!c.is_day,
      },
      days,
    };
  }
}

function numv(v) {
  const n = Number(v);
  return v === null || v === undefined || !Number.isFinite(n) ? null : n;
}

function num(list, i) {
  return Array.isArray(list) ? numv(list[i]) : null;
}

/** What a home weather station measures (Weather Underground, Netatmo, Ecowitt… in Homey). */
const STATION_CAPS = [
  'measure_temperature', 'measure_temperature.feelsLike', 'measure_humidity', 'measure_pressure',
  'measure_wind_strength', 'measure_gust_strength', 'measure_wind_angle', 'measure_wind_direction',
  'measure_rain', 'measure_rain.total', 'measure_ultraviolet',
];

function isStation(d) {
  const caps = (d && d.capabilities) || [];
  return caps.includes('measure_temperature') && (caps.includes('measure_wind_strength') || caps.includes('measure_rain') || caps.includes('measure_rain.total'));
}

module.exports = { WeatherService, describe, windDir, windText, STATION_CAPS, isStation };
