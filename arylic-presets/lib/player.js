'use strict';

/**
 * getPlayerStatus helpers.
 * loop values (developer.arylic.com/httpapi, matches UART LPM):
 *   0 repeat all · 1 repeat one · 2 shuffle + repeat all · 3 shuffle · 4 in order · 5 shuffle + repeat one
 */
const LOOP_TABLE = [
  { loop: 0, shuffle: false, repeat: 'playlist' },
  { loop: 1, shuffle: false, repeat: 'track' },
  { loop: 2, shuffle: true, repeat: 'playlist' },
  { loop: 3, shuffle: true, repeat: 'none' },
  { loop: 4, shuffle: false, repeat: 'none' },
  { loop: 5, shuffle: true, repeat: 'track' },
];

function loopToShuffleRepeat(loop) {
  const hit = LOOP_TABLE.find(r => r.loop === Number(loop));
  return hit ? { shuffle: hit.shuffle, repeat: hit.repeat } : { shuffle: false, repeat: 'none' };
}

function shuffleRepeatToLoop(shuffle, repeat) {
  const rep = ['none', 'track', 'playlist'].includes(repeat) ? repeat : 'none';
  const hit = LOOP_TABLE.find(r => r.shuffle === !!shuffle && r.repeat === rep);
  return hit ? hit.loop : 4;
}

const UNKNOWN = /^(unknow|unknown|null|undefined|-)$/i;

/** Title/Artist/Album are hex-encoded UTF-8. Returns '' for "unknown" placeholders. */
function decodeHexText(value) {
  if (value === undefined || value === null) return '';
  let str = String(value).trim();
  if (str && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str)) {
    try {
      str = Buffer.from(str, 'hex').toString('utf8');
    } catch (err) {
      // keep raw
    }
  }
  str = str.replace(/\u0000/g, '').trim();
  return UNKNOWN.test(str) ? '' : str;
}

function toInt(value, fallback = 0) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Normalised getPlayerStatus. Positions in seconds. */
function parsePlayerStatus(json) {
  const status = String(json.status || '').toLowerCase();
  const mode = toInt(json.mode, 0);
  const durationMs = toInt(json.totlen, 0);
  const positionMs = toInt(json.curpos, 0);
  return {
    status,
    playing: status === 'play' || status === 'load',
    volume: Math.max(0, Math.min(100, toInt(json.vol, 0))),
    mute: String(json.mute) === '1',
    mode,
    guest: String(json.type) === '1' || mode === 99,
    loop: toInt(json.loop, 4),
    eq: json.eq !== undefined ? String(json.eq) : null,
    channel: toInt(json.ch, 0),
    ...fileTitle(decodeHexText(json.Title), decodeHexText(json.Artist)),
    album: decodeHexText(json.Album) || fileTitle(decodeHexText(json.Title), decodeHexText(json.Artist)).album || '',
    duration: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
    position: positionMs > 0 ? Math.round(positionMs / 1000) : 0,
    track: toInt(json.plicurr, 0),
    tracks: toInt(json.plicount, 0),
  };
}

const AUDIO_FILE = /\.(mp3|flac|wav|m4a|aac|ogg|oga|opus|wma|ape|aiff?|alac|dsf|dff)$/i;

/**
 * Songs from USB or a card come as file names ("01 - Sheryl Crow-Blue Christmas.mp3",
 * "Ashanti- Ashanti's Christmas- 03 Hey Santa.mp3", no artist): without the extension and the
 * track number, split into artist, (album) and title.
 */
function fileTitle(title, artist) {
  const t = String(title || '').trim();
  const a = String(artist || '').trim();
  const known = a && !/^unknown$/i.test(a);
  if (!AUDIO_FILE.test(t)) return { title: t, artist: known ? a : '' };
  const noNumber = x => x.replace(/^\d{1,3}\s*[.)_-]?\s+(?=\S)/, '').replace(/^\d{1,3}[.)_-](?=\D)/, '').trim();
  let name = t.replace(AUDIO_FILE, '').trim();
  name = name.replace(/\s*_{2,}\s*/g, ' - '); // "Karel Gott__Adeste fideles"
  if (!/\s/.test(name)) name = name.replace(/_/g, ' ');
  name = noNumber(name);
  if (known) {
    const rest = name.toLowerCase().startsWith(a.toLowerCase()) ? name.slice(a.length) : '';
    const own = rest.replace(/^\s*[-–]\s*/, '');
    return { title: own && own !== rest ? noNumber(own) : name, artist: a };
  }
  // a dash with a space on at least one side separates; "Jay-Z" stays whole
  let parts = name.split(/\s+[-–]\s*|\s*[-–]\s+/).map(x => x.trim()).filter(Boolean);
  if (parts.length < 2 && (name.match(/-/g) || []).length === 1) parts = name.split('-').map(x => x.trim()).filter(Boolean);
  if (parts.length >= 2 && /\D/.test(parts[0])) {
    const song = noNumber(parts[parts.length - 1]);
    const out = { title: song || parts[parts.length - 1], artist: parts[0] };
    if (parts.length > 2) out.album = parts.slice(1, -1).join(' - ');
    return out;
  }
  return { title: name, artist: '' };
}

module.exports = {
  LOOP_TABLE, loopToShuffleRepeat, shuffleRepeatToLoop, decodeHexText, parsePlayerStatus, fileTitle,
};
