'use strict';

const https = require('https');
const dns = require('dns');

/** App setting with the station list: [{ id, name, url, logo }] */
const SETTING = 'stations';
const MAX_STATIONS = 100;
const NAME_MAX = 60;
/** Picker value shown while the list is empty (an enum needs at least one value). */
const EMPTY_ID = '_';
/** Public station catalogue (radio-browser.info): servers from its DNS SRV record, these if that fails. */
const SRV_NAME = '_api._tcp.radio-browser.info';
const FALLBACK_HOSTS = ['de1.api.radio-browser.info', 'de2.api.radio-browser.info', 'fi1.api.radio-browser.info'];

const URL_RE = /^https?:\/\/\S+$/i;

function newId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** One station with a usable stream address, or null. */
function cleanStation(s) {
  if (!s || typeof s !== 'object') return null;
  const url = String(s.url || '').trim();
  if (!URL_RE.test(url)) return null;
  const name = String(s.name || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX)
    || url.replace(/^https?:\/\//i, '').slice(0, NAME_MAX);
  const logo = URL_RE.test(String(s.logo || '').trim()) ? String(s.logo).trim() : '';
  const id = /^[A-Za-z0-9_-]{1,40}$/.test(String(s.id || '')) && s.id !== EMPTY_ID ? String(s.id) : newId();
  return { id, name, url, logo };
}

/** The whole list: valid entries only, unique ids, at most MAX_STATIONS. */
function cleanStations(list) {
  const out = [];
  const ids = new Set();
  for (const s of Array.isArray(list) ? list : []) {
    const c = cleanStation(s);
    if (!c) continue;
    while (ids.has(c.id)) c.id = newId();
    ids.add(c.id);
    out.push(c);
    if (out.length >= MAX_STATIONS) break;
  }
  return out;
}

/** An .m3u playlist goes through m3u:play, everything else (streams, .m3u8 HLS…) through play. */
function isPlaylist(url) {
  return /\.m3u(\?|#|$)/i.test(String(url || ''));
}

function getJson(host, path, timeout) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host, path, timeout,
      headers: { 'User-Agent': 'Homey-ArylicPlus/2.1', Accept: 'application/json' },
    }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${host}: HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) req.destroy(new Error('Response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(new Error(`${host}: invalid JSON`));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${host}: timeout`)));
    req.on('error', reject);
  });
}

/** Results of radio-browser.info, most listened first, unique stream addresses. */
function mapResults(list) {
  const seen = new Set();
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const url = String(x.url_resolved || x.url || '').trim();
    if (!URL_RE.test(url) || seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    out.push({
      name: String(x.name || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX) || url,
      url,
      logo: URL_RE.test(String(x.favicon || '')) ? String(x.favicon) : '',
      country: String(x.countrycode || ''),
      codec: String(x.codec || ''),
      bitrate: Number(x.bitrate) || 0,
    });
  }
  return out;
}

let hostCache = null;

async function searchHosts(resolveSrv) {
  if (hostCache && hostCache.until > Date.now()) return hostCache.hosts;
  let hosts = [];
  try {
    const records = await resolveSrv(SRV_NAME);
    hosts = records.map(r => r.name).filter(Boolean).sort(() => Math.random() - 0.5);
  } catch (err) {
    // no SRV answer: use the known servers
  }
  for (const h of FALLBACK_HOSTS) if (!hosts.includes(h)) hosts.push(h);
  hostCache = { hosts, until: Date.now() + 6 * 3600 * 1000 };
  return hosts;
}

async function searchStations(query, { limit = 30, get = getJson, resolveSrv = dns.promises.resolveSrv } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const path = `/json/stations/search?name=${encodeURIComponent(q)}&limit=${limit}&hidebroken=true&order=clickcount&reverse=true`;
  let lastError = null;
  for (const host of await searchHosts(resolveSrv)) {
    try {
      return mapResults(await get(host, path, 6000));
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Station search failed');
}

/** Flow autocomplete items: { id, name, description }. */
function stationAutocomplete(stations, query) {
  const q = String(query || '').trim().toLowerCase();
  return (stations || [])
    .filter(s => !q || s.name.toLowerCase().includes(q))
    .map(s => ({ id: s.id, name: s.name, description: s.url.replace(/^https?:\/\//i, '').slice(0, 60) }));
}

function resetHostCache() {
  hostCache = null;
}

module.exports = {
  resetHostCache, FALLBACK_HOSTS, stationAutocomplete,
  SETTING, MAX_STATIONS, EMPTY_ID, cleanStation, cleanStations, isPlaylist, searchStations, mapResults, newId,
};
