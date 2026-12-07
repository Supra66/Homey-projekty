'use strict';

const http = require('http');
const https = require('https');
const { TCP_PORT, wrapUart, sendPayloads } = require('./tcpapi');
const { parsePlayerStatus } = require('./player');

const DEFAULT_TIMEOUT = 5000;
const MAX_PRESETS = 12;
const UPNP_PORT = 49152;
const PLAYQUEUE_URN = 'urn:schemas-wiimu-com:service:PlayQueue:1';
const AVTRANSPORT_URN = 'urn:schemas-upnp-org:service:AVTransport:1';

function decodeEntities(str) {
  return String(str)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/**
 * Parses the UPnP PlayQueue#GetKeyMapping response used by older LinkPlay
 * firmware (no getPresetInfo). Returns only the filled preset slots.
 * The key list is an XML document escaped inside <QueueContext>; each slot is
 * <KeyN><Name>…</Name><Url>…</Url><Source>…</Source><PicUrl>…</PicUrl></KeyN>,
 * names carry a "_#~YYYY-MM-DD hh:mm:ss" save-time suffix.
 */
function parseKeyMapping(xml) {
  const ctx = String(xml).match(/<QueueContext>([\s\S]*?)<\/QueueContext>/);
  const inner = decodeEntities(ctx ? ctx[1] : xml);
  const field = (body, tag) => {
    const m = body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
    return m ? decodeEntities(m[1]).trim() : '';
  };
  const list = [];
  for (const m of inner.matchAll(/<Key(\d+)>([\s\S]*?)<\/Key\1>/g)) {
    const number = Number(m[1]);
    if (!Number.isInteger(number) || number < 1 || number > MAX_PRESETS) continue;
    const rawName = field(m[2], 'Name');
    const url = field(m[2], 'Url');
    if (!rawName && !url) continue; // empty slot
    list.push({
      number,
      name: rawName.replace(/_#~.*$/, '').trim(),
      source: field(m[2], 'Source'),
      url,
      picurl: field(m[2], 'PicUrl'),
    });
  }
  return list.sort((a, b) => a.number - b.number);
}

// LinkPlay devices use self-signed certificates on their HTTPS port.
// This agent is only ever used for the device's own IP on the local network.
const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

/**
 * Some LinkPlay firmwares return text fields as hex-encoded UTF-8.
 * Decode only when the result is clean, printable text, so names like "ABBA" stay untouched.
 */
function maybeDecodeHex(value) {
  if (typeof value !== 'string') return value;
  const str = value.trim();
  if (str.length < 4 || str.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(str)) return value;
  try {
    const buf = Buffer.from(str, 'hex');
    const decoded = buf.toString('utf8');
    if (Buffer.from(decoded, 'utf8').equals(buf) && /^[^\u0000-\u001f\u007f�]+$/.test(decoded)) {
      return decoded;
    }
  } catch (err) {
    // not hex
  }
  return value;
}

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch (err) {
    // Some firmwares add stray characters around the JSON object
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(body.slice(start, end + 1));
      } catch (err2) {
        // fall through
      }
    }
    return null;
  }
}

/**
 * Keeps ':' '/' '?' '=' readable for the device (play:<url> etc.), escapes
 * everything that would break the query or the request path (space, &, #, +, non-ASCII).
 */
function encodeCommand(command) {
  return String(command).replace(/[^A-Za-z0-9\-._~:/?=@!$'()*,;%]/g, ch => encodeURIComponent(ch));
}

function soapEnvelope(urn, action, inner = '') {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
    + `<s:Body><u:${action} xmlns:u="${urn}">${inner}</u:${action}></s:Body></s:Envelope>`;
}

/** albumArtURI / title / artist from a (possibly escaped) DIDL-Lite document. */
function parseDidl(text) {
  const didl = decodeEntities(String(text || ''));
  const pick = tag => {
    const m = didl.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
    const v = m ? decodeEntities(m[1]).trim() : '';
    return /^(unknow|unknown|un_known)$/i.test(v) ? '' : v;
  };
  return {
    art: pick('upnp:albumArtURI'),
    title: pick('dc:title'),
    artist: pick('upnp:artist') || pick('dc:creator'),
    album: pick('upnp:album'),
  };
}

function splitAddress(address) {
  const value = String(address || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const match = value.match(/^\[?([^\]]+?)\]?(?::(\d+))?$/);
  if (!match) return { host: value, port: null };
  return { host: match[1], port: match[2] ? Number(match[2]) : null };
}

class LinkPlayClient {

  /**
   * @param {object} opts
   * @param {string} opts.address IP address (optionally with :port)
   * @param {'http'|'https'} [opts.scheme] scheme that worked last time
   * @param {number} [opts.timeout]
   * @param {Function} [opts.log]
   */
  constructor({
    address, scheme = null, timeout = DEFAULT_TIMEOUT, log = () => {}, httpOnly = false, upnpPort = UPNP_PORT,
    tcpPort = TCP_PORT,
  } = {}) {
    this.address = address;
    this.scheme = scheme === 'https' ? 'https' : (scheme === 'http' ? 'http' : null);
    this.timeout = timeout;
    this.log = log;
    this.httpOnly = httpOnly; // network scan: don't knock on port 443 of every host
    this.upnpPort = upnpPort;
    this.tcpPort = tcpPort;
  }

  /** setPlayerCmd:<cmd> over HTTP (pause, resume, stop, mute:1, …). */
  async playerCmd(cmd) {
    const body = (await this.request(`setPlayerCmd:${cmd}`)).trim();
    const lower = body.toLowerCase();
    if (lower.includes('unknown') || lower === 'failed') {
      throw new Error(`Device rejected setPlayerCmd:${cmd} (${body})`);
    }
    return body;
  }

  /**
   * Sends UART commands to the base board through the TCP API (port 8899).
   * @param {string[]} commands e.g. ['STA', 'SYS:STANDBY']
   * @param {object} [opts] { term, interval, listen, timeout }
   * @returns {Promise<string[]>} messages received from the device
   */
  uart(commands, opts = {}) {
    const { host } = splitAddress(this.address);
    if (!host) return Promise.reject(new Error('No IP address set'));
    const { term = '', ...rest } = opts;
    return sendPayloads(host, commands.map(c => wrapUart(c, term)), { port: this.tcpPort, ...rest });
  }

  setAddress(address) {
    this.address = address;
    this.scheme = null;
  }

  _get(scheme, command) {
    const { host, port } = splitAddress(this.address);
    if (!host) return Promise.reject(new Error('No IP address set'));
    const path = `/httpapi.asp?command=${encodeCommand(command)}`;
    const lib = scheme === 'https' ? https : http;

    return new Promise((resolve, reject) => {
      const req = lib.request({
        host,
        port: port || (scheme === 'https' ? 443 : 80),
        path,
        method: 'GET',
        agent: scheme === 'https' ? insecureAgent : undefined,
        timeout: this.timeout,
        headers: { Connection: 'close' },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          resolve(body);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Timeout')));
      req.on('error', reject);
      req.end();
    });
  }

  /**
   * Sends a raw httpapi.asp command and returns the response body as text.
   * Tries the scheme that worked last time first, then the other one.
   */
  async request(command) {
    let order = this.scheme === 'https' ? ['https', 'http'] : ['http', 'https'];
    if (this.httpOnly) order = ['http'];
    let lastError;
    for (const scheme of order) {
      try {
        const body = await this._get(scheme, command);
        if (this.scheme !== scheme) {
          this.scheme = scheme;
          this.log(`Using ${scheme} for ${this.address}`);
        }
        return body;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  async getStatusEx() {
    const body = await this.request('getStatusEx');
    const json = parseJson(body);
    if (!json || typeof json !== 'object') {
      throw new Error('Device did not return status (is this a LinkPlay/Arylic device?)');
    }
    if (json.DeviceName) json.DeviceName = maybeDecodeHex(json.DeviceName);
    return json;
  }

  /**
   * Returns the presets stored on the device, or null when the firmware
   * does not support reading them (older than ~4.6).
   * @returns {Promise<null|Array<{number:number,name:string,source:string,url:string,picurl:string}>>}
   */
  async getPresetInfo() {
    const body = await this.request('getPresetInfo');
    const json = parseJson(body);
    if (!json || !Array.isArray(json.preset_list)) return null;
    return json.preset_list
      .map(item => ({
        number: Number(item.number),
        name: String(maybeDecodeHex(item.name || '')).trim(),
        source: String(item.source || '').trim(),
        url: String(item.url || ''),
        picurl: String(item.picurl || ''),
      }))
      .filter(item => Number.isInteger(item.number) && item.number >= 1 && item.number <= MAX_PRESETS)
      .sort((a, b) => a.number - b.number);
  }

  /** Reads the preset slots via UPnP (older firmware). Returns filled slots only. */
  getKeyMapping() {
    const { host } = splitAddress(this.address);
    if (!host) return Promise.reject(new Error('No IP address set'));
    const body = '<?xml version="1.0" encoding="utf-8"?>'
      + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
      + `<s:Body><u:GetKeyMapping xmlns:u="${PLAYQUEUE_URN}"></u:GetKeyMapping></s:Body></s:Envelope>`;

    return new Promise((resolve, reject) => {
      const req = http.request({
        host,
        port: this.upnpPort,
        path: '/upnp/control/PlayQueue1',
        method: 'POST',
        timeout: this.timeout,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPAction: `"${PLAYQUEUE_URN}#GetKeyMapping"`,
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close',
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400 || !/GetKeyMappingResponse/i.test(text)) {
            reject(new Error(`GetKeyMapping failed (HTTP ${res.statusCode})`));
            return;
          }
          resolve(parseKeyMapping(text));
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }

  /**
   * Saved presets, whichever way the firmware supports.
   * @returns {Promise<{method:string, list:Array}|null>} null when names can't be read
   */
  async getPresets() {
    let list = null;
    try {
      list = await this.getPresetInfo();
    } catch (err) {
      this.log(`getPresetInfo error: ${err.message}`);
    }
    if (list && list.length) return { method: 'getPresetInfo', list };

    try {
      const mapped = await this.getKeyMapping();
      return { method: 'GetKeyMapping', list: mapped };
    } catch (err) {
      this.log(`GetKeyMapping error: ${err.message}`);
    }
    return list ? { method: 'getPresetInfo', list } : null;
  }

  // ------------------------------------------------------------ playback

  /** Runs a command and rejects when the firmware does not know it. */
  async cmd(command) {
    const body = (await this.request(command)).trim();
    const lower = body.toLowerCase();
    if (lower.includes('unknown command') || lower === 'failed' || lower === 'fail') {
      const err = new Error(`Device rejected ${command} (${body})`);
      err.code = 'EUNSUPPORTED';
      throw err;
    }
    return body;
  }

  async getPlayerStatus() {
    const json = parseJson(await this.request('getPlayerStatus'));
    if (!json || typeof json !== 'object') {
      const err = new Error('Device did not return player status');
      err.code = 'EBADSTATUS'; // reachable, just no usable answer
      throw err;
    }
    return parsePlayerStatus(json);
  }

  setVolume(volume) {
    const v = Math.max(0, Math.min(100, Math.round(Number(volume))));
    return this.cmd(`setPlayerCmd:vol:${v}`);
  }

  setMute(mute) { return this.cmd(`setPlayerCmd:mute:${mute ? 1 : 0}`); }

  pause() { return this.cmd('setPlayerCmd:pause'); }

  resume() { return this.cmd('setPlayerCmd:resume'); }

  togglePlay() { return this.cmd('setPlayerCmd:onepause'); }

  stop() { return this.cmd('setPlayerCmd:stop'); }

  next() { return this.cmd('setPlayerCmd:next'); }

  prev() { return this.cmd('setPlayerCmd:prev'); }

  setLoop(loop) { return this.cmd(`setPlayerCmd:loopmode:${Number(loop)}`); }

  switchMode(mode) { return this.cmd(`setPlayerCmd:switchmode:${mode}`); }

  playUrl(url) { return this.cmd(`setPlayerCmd:play:${url}`); }

  playPlaylist(url) { return this.cmd(`setPlayerCmd:m3u:play:${url}`); }

  /** Notification sound over the current playback (network/USB mode, fw 4.6.415145+). */
  playPrompt(url) { return this.cmd(`playPromptUrl:${url}`); }

  reboot() { return this.request('reboot'); }

  // ------------------------------------------------------------ multiroom

  /** Guests of this device when it is a multiroom host ([] when standalone). */
  async getSlaveList() {
    const json = parseJson(await this.request('multiroom:getSlaveList'));
    if (!json) return [];
    const list = Array.isArray(json.slave_list) ? json.slave_list : [];
    return list.map(s => ({
      ip: String(s.ip || ''),
      name: String(maybeDecodeHex(s.name || '')),
      uuid: String(s.uuid || ''),
      volume: Number(s.volume),
      mute: String(s.mute) === '1',
    })).filter(s => s.ip);
  }

  /** Sent to the guest: join the group hosted by `hostIp`. */
  joinGroup(hostIp) { return this.request(`ConnectMasterAp:JoinGroupMaster:eth${hostIp}:wifi0.0.0.0`); }

  /** Sent to the host: remove one guest. */
  kickout(guestIp) { return this.request(`multiroom:SlaveKickout:${guestIp}`); }

  /** Sent to the host: dissolve the whole group. */
  ungroup() { return this.request('multiroom:Ungroup'); }

  // ------------------------------------------------------------ metadata

  _soap(path, urn, action, inner = '') {
    const { host } = splitAddress(this.address);
    if (!host) return Promise.reject(new Error('No IP address set'));
    const body = soapEnvelope(urn, action, inner);
    return new Promise((resolve, reject) => {
      const req = http.request({
        host,
        port: this.upnpPort,
        path,
        method: 'POST',
        timeout: this.timeout,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPAction: `"${urn}#${action}"`,
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close',
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400 || !text.includes(`${action}Response`)) {
            reject(new Error(`${action} failed (HTTP ${res.statusCode})`));
            return;
          }
          resolve(text);
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }

  /**
   * Cover art and tags of the current track: getMetaInfo on newer firmware,
   * UPnP AVTransport GetPositionInfo otherwise. Resolves null when nothing is known.
   */
  async getTrackMeta() {
    if (!this.noMetaInfo) {
      try {
        const body = await this.request('getMetaInfo');
        const json = parseJson(body);
        if (json && json.metaData) {
          const m = json.metaData;
          const clean = v => (/^(unknow|unknown|un_known)$/i.test(String(v || '').trim()) ? '' : String(v || '').trim());
          return {
            art: clean(m.albumArtURI), title: clean(m.title), artist: clean(m.artist), album: clean(m.album),
          };
        }
        this.noMetaInfo = true;
      } catch (err) {
        // fall back to UPnP
      }
    }
    const text = await this._soap('/upnp/control/rendertransport1', AVTRANSPORT_URN, 'GetPositionInfo', '<InstanceID>0</InstanceID>');
    const m = text.match(/<TrackMetaData>([\s\S]*?)<\/TrackMetaData>/);
    if (!m || !m[1].trim() || /NOT_IMPLEMENTED/i.test(m[1])) return null;
    return parseDidl(m[1]);
  }

  async playPreset(number) {
    const n = Number(number);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PRESETS) {
      throw new Error(`Invalid preset number: ${number}`);
    }
    const body = (await this.request(`MCUKeyShortClick:${n}`)).trim();
    if (body && body.toLowerCase().includes('unknown')) {
      throw new Error(`Device rejected the preset command (${body})`);
    }
    return body;
  }

}

/** Number of preset slots the device reports (getStatusEx.preset_key), 1–10. */
function presetSlotCount(status, fallback = 6) {
  const n = parseInt(status && status.preset_key, 10);
  if (Number.isInteger(n) && n >= 1) return Math.min(n, MAX_PRESETS);
  return fallback;
}

/** A stable id for the device: uuid, else MAC. */
function deviceIdFromStatus(status) {
  const raw = (status && (status.uuid || status.upnp_uuid || status.MAC)) || '';
  return String(raw).replace(/^uuid:/i, '').replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
}

/** A readable model name. */
function modelFromStatus(status) {
  if (!status) return '';
  return String(status.priv_prj || status.project || status.hardware || '').trim();
}

/**
 * Fallback discovery: asks every address in Homey's /24 subnet for getStatusEx.
 * Used only when mDNS/SSDP find nothing (older firmware often doesn't announce itself).
 * @returns {Promise<Array<{address:string, client:LinkPlayClient, status:object}>>}
 */
async function scanSubnet(localAddress, {
  concurrency = 40, timeout = 1500, port = null, log = () => {},
} = {}) {
  const ip = String(localAddress || '').split(':')[0];
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return [];
  const base = `${m[1]}.${m[2]}.${m[3]}.`;
  const targets = [];
  for (let i = 1; i < 255; i++) {
    const address = base + i;
    if (address !== ip) targets.push(address);
  }
  const found = [];
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const host = targets[next++];
      const address = port ? `${host}:${port}` : host;
      try {
        const client = new LinkPlayClient({ address, timeout, httpOnly: true });
        const status = await client.getStatusEx();
        if (status && (status.uuid || status.MAC) && (status.DeviceName || status.hardware)) {
          found.push({ address, client, status });
        }
      } catch (err) {
        // nothing there
      }
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: concurrency }, worker));
  log(`Subnet scan ${base}0/24: ${found.length} LinkPlay device(s) in ${Date.now() - started} ms`);
  return found;
}

module.exports = {
  LinkPlayClient,
  presetSlotCount,
  deviceIdFromStatus,
  modelFromStatus,
  maybeDecodeHex,
  splitAddress,
  parseKeyMapping,
  parseDidl,
  encodeCommand,
  scanSubnet,
  MAX_PRESETS,
};
