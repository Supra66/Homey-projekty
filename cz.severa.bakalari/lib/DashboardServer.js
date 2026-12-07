'use strict';

// Small read-only web server for the wall/fridge page.
//   /          Bakaláři page (dashboard/index.html)
//   /stridani  alternates the Bakaláři page with another page (the PoGo page)
//   /data      page data as JSON
//   /config    settings for /stridani as JSON
// Only GET/HEAD, home network only – nothing can be controlled through it.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PAGES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/stridani': 'rotate.html',
  '/rotate': 'rotate.html',
};

class DashboardServer {

  constructor({
    dir, getData, getConfig, log = () => {}, error = () => {},
  }) {
    this.dir = dir;
    this.getData = getData;
    this.getConfig = getConfig;
    this.log = log;
    this.error = error;
    this.server = null;
    this.port = null;
    this.lastError = null;
  }

  _send(res, status, type, body) {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }

  async _handle(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      this._send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed');
      return;
    }
    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch (err) {
      this._send(res, 400, 'text/plain; charset=utf-8', 'Bad request');
      return;
    }
    try {
      if (PAGES[pathname]) {
        // read on every request – the files are small and edits show up without a restart
        const html = fs.readFileSync(path.join(this.dir, PAGES[pathname]));
        this._send(res, 200, 'text/html; charset=utf-8', html);
        return;
      }
      if (pathname === '/data') {
        this._send(res, 200, 'application/json; charset=utf-8', JSON.stringify(await this.getData()));
        return;
      }
      if (pathname === '/config') {
        this._send(res, 200, 'application/json; charset=utf-8', JSON.stringify(await this.getConfig()));
        return;
      }
      if (pathname === '/favicon.ico') {
        this._send(res, 204, 'text/plain', '');
        return;
      }
      this._send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    } catch (err) {
      this.error('Dashboard server:', err.message);
      this._send(res, 500, 'text/plain; charset=utf-8', 'Chyba serveru');
    }
  }

  async start(port) {
    await this.stop();
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => { this._handle(req, res); });
      server.on('error', (err) => {
        this.lastError = err.code === 'EADDRINUSE' ? `Port ${port} je obsazený` : err.message;
        this.error('Dashboard server error:', this.lastError);
        this.server = null;
        this.port = null;
        resolve(false);
      });
      server.listen(port, () => {
        this.server = server;
        this.port = server.address().port;
        this.lastError = null;
        this.log(`Dashboard page on port ${this.port}`);
        resolve(true);
      });
    });
  }

  async stop() {
    if (!this.server) return;
    const { server } = this;
    this.server = null;
    this.port = null;
    await new Promise((resolve) => {
      server.close(() => resolve());
      // drop idle keep-alive connections (the fridge browser keeps them open)
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

}

module.exports = DashboardServer;
