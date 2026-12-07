'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_PORT = 8199;
const TRIES = 10;
const MAX_ITEMS = 120;
const MAX_STREAMS = 4; // radio streams relayed at once
const STREAM_TTL = 12 * 3600 * 1000;

/**
 * A small web server on Homey that hands pictures to the panels: openHASP loads an
 * image from a URL (img src=http://…) and needs its length up front (Content-Length).
 * Each picture gets an unguessable address and is kept for a while.
 */
class PicServer {

  constructor({ port = DEFAULT_PORT, log = () => {}, error = () => {} } = {}) {
    this.port = port;
    this.log = log;
    this.error = error;
    this.items = new Map(); // token -> { buf, until }
    this.keys = new Map(); // key -> token (putKeyed)
    this.server = null;
    this.host = null;
    this.served = 0;
    this.streams = new Map(); // token -> { url, until } radio streams for Google speakers
    this.relays = new Set(); // upstream requests now running
  }

  async start(host) {
    this.host = host;
    if (this.server) return this.port;
    for (let i = 0; i < TRIES; i++) {
      const port = this.port + i;
      try {
        await this.listen(port);
        this.port = port;
        this.log(`obrázky pro panely na portu ${port}`);
        return port;
      } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err;
      }
    }
    throw new Error('žádný volný port pro obrázky');
  }

  listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.handle(req, res));
      server.once('error', reject);
      server.listen(port, () => {
        server.removeListener('error', reject);
        server.on('error', err => this.error('Server obrázků:', err.message));
        this.server = server;
        resolve();
      });
    });
  }

  handle(req, res) {
    const s = /^\/s\/([0-9a-f]{24})\.(mp3|aac)$/.exec(req.url || '');
    if (s) {
      this.relay(req, res, s[1], s[2]);
      return;
    }
    const m = /^\/p\/([0-9a-f]{24})\.bin$/.exec(req.url || '');
    const item = m && this.items.get(m[1]);
    if (!item || item.until < Date.now() || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
    this.served++;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': item.buf.length,
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(req.method === 'HEAD' ? undefined : item.buf);
  }

  /** Keeps a picture and returns the address the panels load it from. */
  put(buf, ttlMs = 10 * 60 * 1000) {
    this.prune();
    const token = crypto.randomBytes(12).toString('hex');
    this.items.set(token, { buf, until: Date.now() + ttlMs });
    return `http://${this.host}:${this.port}/p/${token}.bin`;
  }

  /** The same picture (same key) keeps its address: panels that show it need not load it again. */
  putKeyed(key, buf, ttlMs = 10 * 60 * 1000) {
    const hit = this.keys.get(key);
    const item = hit && this.items.get(hit);
    if (item && item.until > Date.now()) {
      item.until = Math.max(item.until, Date.now() + ttlMs);
      return `http://${this.host}:${this.port}/p/${hit}.bin`;
    }
    const url = this.put(buf, ttlMs);
    this.keys.set(key, /\/p\/([0-9a-f]+)\.bin$/.exec(url)[1]);
    return url;
  }

  /**
   * A radio stream for a Google speaker, through Homey: the Chromecast app cannot cast some
   * radio servers directly (they fail its check of the address), a plain address on Homey
   * always answers properly and passes the sound on. Same stream, same address.
   */
  putStream(url, ttlMs = STREAM_TTL) {
    const now = Date.now();
    for (const [k, v] of this.streams) if (v.until < now) this.streams.delete(k);
    let token = [...this.streams].find(([, v]) => v.url === url);
    token = token ? token[0] : crypto.randomBytes(12).toString('hex');
    this.streams.set(token, { url, until: now + ttlMs });
    const ext = /aac|aacp|\.m4a/i.test(url) ? 'aac' : 'mp3';
    return `http://${this.host}:${this.port}/s/${token}.${ext}`;
  }

  relay(req, res, token, ext) {
    const item = this.streams.get(token);
    const type = ext === 'aac' ? 'audio/aac' : 'audio/mpeg';
    if (!item || item.until < Date.now() || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', Connection: 'close' });
      res.end();
      return;
    }
    if (this.relays.size >= MAX_STREAMS) {
      res.writeHead(503, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
    let upstream = null;
    let closed = false;
    const done = () => {
      closed = true;
      if (upstream) {
        this.relays.delete(upstream);
        upstream.destroy();
      }
    };
    res.on('close', done);
    res.on('error', done);
    const open = (url, hops) => {
      if (closed) return;
      let u;
      try {
        u = new URL(url);
      } catch (e) {
        res.destroy();
        return;
      }
      const lib = u.protocol === 'https:' ? https : http;
      const r = lib.get(u, { timeout: 15000, headers: { 'User-Agent': 'Homey-Panely/1.0', 'Icy-MetaData': '0', Accept: '*/*' } }, up => {
        if (up.statusCode >= 300 && up.statusCode < 400 && up.headers.location && hops > 0) {
          up.resume();
          this.relays.delete(r);
          r.destroy();
          open(new URL(up.headers.location, u).toString(), hops - 1);
          return;
        }
        if (up.statusCode !== 200) {
          up.resume();
          res.writeHead(502, { 'Content-Length': 0, Connection: 'close' });
          res.end();
          return;
        }
        up.on('error', () => res.destroy()); // the radio server or the speaker went away
        const ct = String(up.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        res.writeHead(200, {
          'Content-Type': /^audio\/|^application\/ogg/.test(ct) ? ct : type,
          'Cache-Control': 'no-cache',
          Connection: 'close',
        });
        up.pipe(res);
      });
      upstream = r;
      this.relays.add(r);
      r.on('timeout', () => r.destroy(new Error('rádio neodpovídá')));
      r.on('error', err => {
        this.relays.delete(r);
        if (!closed) this.log(`rádio přes Homey: ${err.message}`);
        res.destroy();
      });
      r.on('close', () => this.relays.delete(r));
    };
    open(item.url, 5);
  }

  prune() {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.until < now) this.items.delete(k);
    while (this.items.size >= MAX_ITEMS) this.items.delete(this.items.keys().next().value);
    for (const [k, t] of this.keys) if (!this.items.has(t)) this.keys.delete(k);
  }

  async stop() {
    for (const r of this.relays) r.destroy();
    this.relays.clear();
    this.streams.clear();
    this.items.clear();
    this.keys.clear();
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise(r => s.close(() => r()));
  }
}

module.exports = { PicServer, DEFAULT_PORT };
