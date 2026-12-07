'use strict';

const crypto = require('crypto');

/**
 * Pictures for the panels: JPEG / PNG from Homey (camera snapshots, album art) made into
 * LVGL "true colour" images that openHASP shows without decoding (img src=http://…).
 *
 * LVGL 7 binary image: a 4-byte header (cf:5, always_zero:3, reserved:2, w:11, h:11, little
 * endian) and then the pixels as RGB565, little endian (openHASP builds with LV_COLOR_16_SWAP 0).
 */
const CF_TRUE_COLOR = 4;
const MAX_SOURCE_PIXELS = 4096 * 4096;

/** What kind of picture the bytes are. */
function sniff(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  return null;
}

/** JPEG or PNG -> { width, height, data: RGBA }. Throws for anything else. */
function decode(buf) {
  const kind = sniff(buf);
  if (kind === 'jpeg') {
    const jpeg = require('jpeg-js');
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 17, maxMemoryUsageInMB: 160 });
    return { width: img.width, height: img.height, data: img.data };
  }
  if (kind === 'png') {
    const { PNG } = require('pngjs');
    const img = PNG.sync.read(buf);
    if (img.width * img.height > MAX_SOURCE_PIXELS) throw new Error('obrázek je moc velký');
    return { width: img.width, height: img.height, data: img.data };
  }
  throw new Error('neznámý formát obrázku');
}

/** The largest size with the picture's proportions that fits in the box. */
function fitSize(w, h, boxW, boxH) {
  const scale = Math.min(boxW / w, boxH / h);
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

/**
 * Scales an RGBA picture to w x h (area average when smaller, nearest pixel when larger)
 * and lays it over the background colour (for transparent logos). -> RGB bytes.
 */
function resize(img, w, h, bg = 0x000000) {
  const { width: sw, height: sh, data } = img;
  const out = new Uint8Array(w * h * 3);
  const br = (bg >> 16) & 255;
  const bgG = (bg >> 8) & 255;
  const bb = bg & 255;
  const fx = sw / w;
  const fy = sh / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * fy);
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * fx);
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, p += 4) {
          const a = data[p + 3] / 255;
          r += data[p] * a + br * (1 - a);
          g += data[p + 1] * a + bgG * (1 - a);
          b += data[p + 2] * a + bb * (1 - a);
          n++;
        }
      }
      const o = (y * w + x) * 3;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
    }
  }
  return out;
}

/** RGB bytes w x h -> LVGL 7 binary image (true colour, RGB565 little endian). */
function toLvgl(rgb, w, h) {
  if (w > 2047 || h > 2047) throw new Error('obrázek je moc velký pro panel');
  const buf = Buffer.alloc(4 + w * h * 2);
  buf.writeUInt32LE((CF_TRUE_COLOR | (w << 10) | (h << 21)) >>> 0, 0);
  for (let i = 0, o = 4; i < w * h; i++, o += 2) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    buf.writeUInt16LE(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3), o);
  }
  return buf;
}

/**
 * JPEG / PNG bytes -> { bin, w, h } for a box of the panel. With square: true the picture is
 * cut to a square first (album art, station logos), otherwise it keeps its proportions.
 */
function forPanel(buf, boxW, boxH, { bg = 0x000000, square = false } = {}) {
  let img = decode(buf);
  if (square && img.width !== img.height) img = cropSquare(img);
  const { w, h } = fitSize(img.width, img.height, boxW, boxH);
  return { bin: toLvgl(resize(img, w, h, bg), w, h), w, h };
}

/** The middle square of a picture. */
function cropSquare(img) {
  const s = Math.min(img.width, img.height);
  const ox = Math.floor((img.width - s) / 2);
  const oy = Math.floor((img.height - s) / 2);
  const data = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) {
    const from = ((y + oy) * img.width + ox) * 4;
    data.set(img.data.subarray(from, from + s * 4), y * s * 4);
  }
  return { width: s, height: s, data };
}

/** Short fingerprint of the bytes: is it another picture? */
function signature(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
}

/** '#1E252E' -> 0x1E252E */
function hexColor(c, fallback = 0) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(c || ''));
  return m ? parseInt(m[1], 16) : fallback;
}

module.exports = {
  CF_TRUE_COLOR, sniff, decode, fitSize, resize, toLvgl, forPanel, cropSquare, signature, hexColor,
};
