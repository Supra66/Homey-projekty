'use strict';

const http = require('http');
const https = require('https');

const MAX_REDIRECTS = 3;
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Downloads an image (album art / station logo) and resolves with its bytes.
 * Follows a few redirects, rejects non-image responses and oversized files.
 */
function fetchImage(url, { timeout = 6000, redirects = MAX_REDIRECTS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new Error('Invalid image URL'));
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      reject(new Error('Unsupported image URL'));
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(parsed, { timeout, headers: { 'User-Agent': 'Homey-ArylicPlus', Accept: 'image/*' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, parsed).toString();
        fetchImage(next, { timeout, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      const type = String(res.headers['content-type'] || '');
      if (res.statusCode !== 200 || (type && !type.startsWith('image/'))) {
        res.resume();
        reject(new Error(`Image download failed (HTTP ${res.statusCode}, ${type || 'no type'})`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error('Image too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), type: type || 'image/jpeg' }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

module.exports = { fetchImage };
