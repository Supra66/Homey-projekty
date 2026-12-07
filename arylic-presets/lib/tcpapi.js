'use strict';

const net = require('net');

/**
 * Arylic TCP API (port 8899): passes UART commands to the base board (MCU).
 * Packet = 20-byte header + ASCII payload:
 *   0x18 0x96 0x18 0x20 | length (u32 LE) | checksum = byte sum of payload (u32 LE) | 8 x 0x00
 * UART commands are wrapped as "MCU+PAS+RAKOIT:<command>&".
 * The device allows only one TCP connection per client IP, and wants >= 200 ms between commands.
 * See https://developer.arylic.com/tcpapi/ and https://developer.arylic.com/uartapi/
 */

const TCP_PORT = 8899;
const HEADER = Buffer.from([0x18, 0x96, 0x18, 0x20]);
const HEADER_LEN = 20;
const MAX_PAYLOAD = 64 * 1024;

function buildPacket(payload) {
  const body = Buffer.from(String(payload), 'utf8');
  const head = Buffer.alloc(HEADER_LEN);
  HEADER.copy(head, 0);
  head.writeUInt32LE(body.length, 4);
  let sum = 0;
  for (const byte of body) sum = (sum + byte) >>> 0;
  head.writeUInt32LE(sum, 8);
  return Buffer.concat([head, body]);
}

function cleanText(buf) {
  return buf.toString('utf8').replace(/\u0000+/g, '').trim();
}

/**
 * Splits a receive buffer into payload strings.
 * @returns {{messages: string[], rest: Buffer}}
 */
function parsePackets(buf) {
  const messages = [];
  let offset = 0;
  while (buf.length - offset >= HEADER_LEN) {
    if (!buf.subarray(offset, offset + 4).equals(HEADER)) {
      const idx = buf.indexOf(HEADER, offset + 1);
      if (idx === -1) {
        offset = Math.max(offset, buf.length - 3); // keep a possible partial header
        break;
      }
      offset = idx;
      continue;
    }
    const length = buf.readUInt32LE(offset + 4);
    if (length > MAX_PAYLOAD) {
      offset += 4;
      continue;
    }
    if (buf.length - offset < HEADER_LEN + length) break;
    const text = cleanText(buf.subarray(offset + HEADER_LEN, offset + HEADER_LEN + length));
    if (text) messages.push(text);
    offset += HEADER_LEN + length;
  }
  return { messages, rest: buf.subarray(offset) };
}

/** "MCU+PAS+RAKOIT:STA&" — `term` is an optional UART terminator (";") some boards need. */
function wrapUart(command, term = '') {
  return `MCU+PAS+RAKOIT:${command}${term}&`;
}

/**
 * Finds the STA reply in received messages.
 * Format: source,mute,volume,treble,bass,net,internet,playing,led,upgrading
 */
function parseSta(messages) {
  for (const msg of messages || []) {
    const m = String(msg).match(/(?:^|[+:])STA:([^&;\r\n]+)/);
    if (!m) continue;
    const f = m[1].split(',').map(s => s.trim());
    if (f.length < 3) continue;
    return {
      source: f[0] || '',
      mute: f[1] === '1',
      volume: Number(f[2]),
      treble: f[3] !== undefined && f[3] !== '' ? Number(f[3]) : null,
      bass: f[4] !== undefined && f[4] !== '' ? Number(f[4]) : null,
      net: f[5] === '1',
      internet: f[6] === '1',
      playing: f[7] === '1',
      led: f[8] === '1',
      raw: m[1],
    };
  }
  return null;
}

/**
 * Collects "KEY:value" replies from the board, whatever the wrapper:
 * "MCU+PAS+RAKOIT:VBS:1&", "AXX+PAS+BAS:-2&", "MCU+PAS+STA:NET,0,…".
 * Later replies win. Keys are 3-letter UART command names.
 */
function parseUart(messages) {
  const out = {};
  for (const msg of messages || []) {
    const text = String(msg).replace(/^(?:MCU|AXX)\+PAS\+(?:RAKOIT:)?/i, '');
    for (const part of text.split(/[&\r\n]+/)) {
      const seg = part.replace(/;$/, '').trim();
      const m = seg.match(/^([A-Z]{3})(?::(.*))?$/);
      if (m) out[m[1]] = m[2] !== undefined ? m[2].trim() : '';
    }
  }
  return out;
}

/**
 * Opens one connection, sends the payloads (spaced by `interval`), collects
 * everything the device sends until `listen` ms after the last one, then closes.
 * Resolves with the received messages. Rejects only when the connection can't be
 * made or breaks before all payloads were sent.
 */
function sendPayloads(host, payloads, {
  port = TCP_PORT, interval = 250, listen = 1000, timeout = 4000,
} = {}) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let buffer = Buffer.alloc(0);
    const messages = [];
    let sentAll = false;
    let settled = false;
    const timers = [];

    const finish = err => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      socket.destroy();
      const { messages: tail } = parsePackets(buffer);
      messages.push(...tail);
      if (!messages.length && buffer.length) {
        // Some firmwares answer without the packet header
        const raw = cleanText(buffer);
        if (raw && !raw.startsWith('\u0018')) messages.push(...raw.split(/[&\r\n]+/).map(s => s.trim()).filter(Boolean));
      }
      if (err && !sentAll) reject(err);
      else resolve(messages);
    };

    socket.setTimeout(timeout);
    socket.on('timeout', () => finish(sentAll ? null : Object.assign(new Error('Timeout'), { code: 'ETIMEDOUT' })));
    socket.on('error', err => finish(err));
    socket.on('close', () => finish(sentAll ? null : Object.assign(new Error('Connection closed'), { code: 'ECONNRESET' })));
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const parsed = parsePackets(buffer);
      messages.push(...parsed.messages);
      buffer = parsed.rest;
    });

    socket.connect(port, host, () => {
      payloads.forEach((payload, i) => {
        timers.push(setTimeout(() => {
          if (settled) return;
          socket.write(buildPacket(payload));
          if (i === payloads.length - 1) {
            sentAll = true;
            timers.push(setTimeout(() => finish(null), listen));
          }
        }, i * interval));
      });
      if (!payloads.length) {
        sentAll = true;
        timers.push(setTimeout(() => finish(null), listen));
      }
    });
  });
}

module.exports = {
  TCP_PORT,
  buildPacket,
  parsePackets,
  wrapUart,
  parseSta,
  parseUart,
  sendPayloads,
};
