'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const { parseLine } = require('./parser');

const MAX_BUFFER = 4096;

/**
 * Keeps a TCP connection to the Wi-Fi module of a SolarEco regulator
 * (transparent serial bridge, port 8899 by default) and emits parsed lines.
 *
 * Events:
 *  - 'connected'
 *  - 'disconnected'
 *  - 'data' (parsed line object)
 *  - 'unparsed' (raw line that could not be parsed)
 *  - 'connection_error' (Error)  -- deliberately not 'error', so an
 *    unhandled event can never crash the app
 */
class SolarEcoClient extends EventEmitter {

  constructor({
    host,
    port = 8899,
    connectTimeout = 10000,
    idleTimeout = 60000,
    minBackoff = 5000,
    maxBackoff = 60000,
  } = {}) {
    super();
    this.host = host;
    this.port = Number(port) || 8899;
    this.connectTimeout = connectTimeout;
    this.idleTimeout = idleTimeout;
    this.minBackoff = minBackoff;
    this.maxBackoff = maxBackoff;

    this.connected = false;
    this._socket = null;
    this._buffer = '';
    this._stopped = true;
    this._reconnectTimer = null;
    this._backoff = minBackoff;
  }

  start() {
    if (!this._stopped) return;
    this._stopped = false;
    this._connect();
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    if (this._socket) {
      this._socket.removeAllListeners();
      this._socket.on('error', () => {});
      this._socket.destroy();
      this._socket = null;
    }
    if (this.connected) {
      this.connected = false;
      this.emit('disconnected');
    }
  }

  _connect() {
    if (this._stopped) return;
    this._buffer = '';

    const socket = net.createConnection({ host: this.host, port: this.port });
    this._socket = socket;
    socket.setEncoding('latin1');
    socket.setKeepAlive(true, 30000);
    socket.setNoDelay(true);
    socket.setTimeout(this.connectTimeout);

    socket.on('connect', () => {
      this.connected = true;
      this._backoff = this.minBackoff;
      // From now on the timeout means "no data for idleTimeout".
      socket.setTimeout(this.idleTimeout);
      this.emit('connected');
    });

    socket.on('timeout', () => {
      // Either the connect took too long, or the connection went silent.
      // Reconnecting also recovers from half-open connections after the
      // Wi-Fi module rebooted.
      socket.destroy(new Error(this.connected
        ? `No data for ${Math.round(this.idleTimeout / 1000)} s`
        : 'Connection timeout'));
    });

    socket.on('data', chunk => this._onData(chunk));

    socket.on('error', err => {
      this.emit('connection_error', err);
    });

    socket.on('close', () => {
      if (this._socket === socket) this._socket = null;
      const wasConnected = this.connected;
      this.connected = false;
      if (wasConnected) this.emit('disconnected');
      this._scheduleReconnect();
    });
  }

  _onData(chunk) {
    this._buffer += chunk;
    if (this._buffer.length > MAX_BUFFER) {
      // Never got a line ending; drop garbage.
      this._buffer = this._buffer.slice(-256);
    }
    let idx;
    while ((idx = this._buffer.search(/\r?\n|\r/)) !== -1) {
      const line = this._buffer.slice(0, idx);
      const sepLen = this._buffer[idx] === '\r' && this._buffer[idx + 1] === '\n' ? 2 : 1;
      this._buffer = this._buffer.slice(idx + sepLen);
      if (!line.trim()) continue;
      const parsed = parseLine(line);
      if (parsed) this.emit('data', parsed);
      else this.emit('unparsed', line);
    }
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return;
    const delay = this._backoff;
    this._backoff = Math.min(this._backoff * 2, this.maxBackoff);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
  }

  /**
   * Connects once, waits for the first valid line and disconnects.
   * Used while pairing to check the address.
   */
  static probe({ host, port = 8899, timeout = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      const client = new SolarEcoClient({
        host, port, connectTimeout: timeout, idleTimeout: timeout,
      });
      let lastError = null;
      let unparsed = null;
      const finish = (err, data) => {
        clearTimeout(timer);
        client.removeAllListeners();
        client.stop();
        if (err) reject(err);
        else resolve(data);
      };
      const timer = setTimeout(() => {
        if (lastError) finish(lastError);
        else if (unparsed) finish(new Error(`Unknown data format: ${unparsed.slice(0, 80)}`));
        else if (client.connected) finish(new Error('Connected, but no data received'));
        else finish(new Error('Connection timeout'));
      }, timeout);
      client.on('data', data => finish(null, data));
      client.on('unparsed', line => { unparsed = line; });
      client.on('connection_error', err => {
        lastError = err;
        // Connection refused / host unreachable: no point waiting.
        if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(err.code)) finish(err);
      });
      client.start();
    });
  }

}

module.exports = SolarEcoClient;
