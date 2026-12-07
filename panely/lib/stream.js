'use strict';

const http = require('http');
const https = require('https');

/**
 * The address a Google speaker can play: follows redirects (vTuner and similar "play"
 * links of the presets) and opens playlists (.m3u, .pls) to their first stream. HLS
 * (.m3u8) and plain audio streams are returned as they are. When the server does not
 * answer in time, the address is returned unchanged and the speaker tries it itself.
 */
function resolveStream(url, { timeout = 6000, hops = 5 } = {}) {
  return new Promise(resolve => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      resolve(url);
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (!lib) {
      resolve(url);
      return;
    }
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = lib.get(parsed, { timeout, headers: { 'User-Agent': 'Homey-Panely/1.0', 'Icy-MetaData': '0', Accept: '*/*' } }, res => {
      res.on('error', () => finish(url)); // cut off on purpose below
      const type = String(res.headers['content-type'] || '').toLowerCase();
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops > 0) {
        res.resume();
        req.destroy();
        const next = new URL(res.headers.location, parsed).toString();
        resolveStream(next, { timeout, hops: hops - 1 }).then(finish);
        return;
      }
      const hls = /mpegurl/.test(type) && /\.m3u8(\?|$)/i.test(parsed.pathname + parsed.search);
      const playlist = !hls && (/mpegurl|scpls|x-pls|text\/|application\/pls/.test(type) || /\.(m3u|pls)(\?|$)/i.test(parsed.pathname));
      if (res.statusCode !== 200 || !playlist) {
        // audio itself (or something the speaker has to sort out): this is the address
        req.destroy();
        finish(url);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 16 * 1024) req.destroy();
      });
      const done2 = () => {
        if (/#EXT-X-/.test(body)) {
          finish(url); // HLS after all
          return;
        }
        const lines = body.split(/\r?\n/).map(l => l.trim());
        const pls = lines.map(l => /^File\d+=(.+)$/i.exec(l)).find(Boolean);
        const first = pls ? pls[1].trim() : lines.find(l => /^https?:\/\//i.test(l));
        if (first && hops > 0) resolveStream(first, { timeout, hops: hops - 1 }).then(finish);
        else finish(url);
      };
      res.on('end', done2);
      res.on('close', done2);
    });
    req.on('timeout', () => {
      req.destroy();
      finish(url);
    });
    req.on('error', () => finish(url));
  });
}

module.exports = { resolveStream };
