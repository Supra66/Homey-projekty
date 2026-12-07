'use strict';

const net = require('net');
const { EventEmitter } = require('events');

// aedes 1.x is an ES module; import() loads it from CommonJS on every Node version Homey uses
let aedesModule = null;
async function loadAedes() {
  if (!aedesModule) aedesModule = await import('aedes');
  return aedesModule.Aedes;
}

const TOPIC_RE = /^hasp\/([^/]+)\/(.+)$/;
const NOT_PLATES = new Set(['broadcast', 'plates', 'discovery']);

/**
 * A small MQTT broker for openHASP plates, so no separate broker app is needed.
 *
 * Events
 *   'plate'   (node)                    a plate was heard of for the first time
 *   'online'  (node)                    the plate connected (LWT "online")
 *   'offline' (node)                    the plate disconnected
 *   'message' (node, subtopic, payload) anything the plate published, e.g. ('kuchyn', 'state/p1b20', '{"event":"up"}')
 */
class PanelBroker extends EventEmitter {

  constructor({ log = () => {}, error = () => {} } = {}) {
    super();
    this.log = log;
    this.error = error;
    this.plates = new Map(); // node -> { online, ip, clientId, lastSeen, info }
    this.clients = new Map(); // clientId -> node
    this.aedes = null;
    this.server = null;
    this.port = null;
    this.lastError = null;
  }

  async start({ port = 1883, username, password }) {
    await this.stop();
    this.port = port;
    this.lastError = null;
    let Aedes;
    try {
      Aedes = await loadAedes();
    } catch (err) {
      this.lastError = `MQTT server se nepodařilo načíst: ${err.message}`;
      throw err;
    }
    const aedes = await Aedes.createBroker({
      authenticate: (client, user, pass, done) => {
        if (!username) return done(null, true);
        const ok = user === username && pass && pass.toString() === password;
        if (!ok) this.log(`MQTT: odmítnuto přihlášení klienta ${client && client.id} (uživatel "${user}")`);
        return done(null, ok);
      },
    });
    this.aedes = aedes;

    aedes.on('publish', (packet, client) => {
      if (!client) return; // our own messages
      this.onPublish(packet, client);
    });

    aedes.on('clientDisconnect', client => {
      const node = this.clients.get(client.id);
      if (!node) return;
      this.clients.delete(client.id);
      const plate = this.plates.get(node);
      if (plate && plate.clientId === client.id && plate.online) {
        plate.online = false;
        this.emit('offline', node);
      }
    });

    // without this listener an internal error would end the whole app
    aedes.on('error', err => this.error('MQTT server:', err && err.message));

    aedes.on('clientError', (client, err) => {
      this.log(`MQTT: chyba klienta ${client && client.id}: ${err.message}`);
    });

    this.server = net.createServer(aedes.handle);
    await new Promise((resolve, reject) => {
      const onError = err => {
        this.server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port);
    }).catch(err => {
      this.lastError = err.code === 'EADDRINUSE'
        ? `Port ${port} už používá jiná aplikace. Zvol v nastavení jiný port.`
        : err.message;
      this.server = null;
      aedes.close();
      this.aedes = null;
      throw err;
    });
    this.server.on('error', err => this.error('MQTT server:', err.message));
    this.log(`MQTT server běží na portu ${port}`);
  }

  async stop() {
    const { server, aedes } = this;
    this.server = null;
    this.aedes = null;
    if (server) await new Promise(resolve => server.close(() => resolve()));
    if (aedes) await new Promise(resolve => aedes.close(() => resolve()));
    for (const [node, plate] of this.plates) {
      if (plate.online) {
        plate.online = false;
        this.emit('offline', node);
      }
    }
    this.clients.clear();
  }

  get running() {
    return !!this.server;
  }

  onPublish(packet, client) {
    const m = TOPIC_RE.exec(packet.topic);
    if (!m) return;
    const node = m[1];
    const subtopic = m[2];
    const payload = packet.payload ? packet.payload.toString('utf8') : '';

    if (node === 'discovery') {
      // hasp/discovery/<id> {"node":"kuchyn", ...}
      try {
        const info = JSON.parse(payload);
        if (info && info.node) this.touch(info.node, client, { info });
      } catch (e) { /* ignore */ }
      return;
    }
    if (NOT_PLATES.has(node)) return;
    if (subtopic.startsWith('command')) return; // someone else commanding a plate

    const plate = this.touch(node, client);
    if (subtopic === 'LWT') {
      const online = payload.trim().toLowerCase() === 'online';
      if (online) {
        // a plate announces itself after every (re)connect or reboot; on the connection it
        // already came online with (a status message came first) it is not new: one drawing
        if (plate.online && plate.onlineConn === client) return;
        plate.online = true;
        plate.onlineConn = client;
        this.emit('online', node);
      } else if (plate.online) {
        plate.online = false;
        this.emit('offline', node);
      }
      return;
    }
    if (subtopic === 'state/statusupdate') {
      try {
        plate.status = JSON.parse(payload);
        plate.statusAt = Date.now();
        if (plate.status.ip) plate.ip = plate.status.ip;
      } catch (e) { /* ignore */ }
    }
    if (!plate.online) {
      // a plate that was already connected before the app started has no fresh LWT
      plate.online = true;
      plate.onlineConn = client;
      this.emit('online', node);
    }
    this.emit('message', node, subtopic, payload);
  }

  touch(node, client, extra = {}) {
    let plate = this.plates.get(node);
    const isNew = !plate;
    if (!plate) {
      plate = { node, online: false, ip: null, clientId: null, lastSeen: 0 };
      this.plates.set(node, plate);
    }
    plate.lastSeen = Date.now();
    if (client) {
      plate.clientId = client.id;
      this.clients.set(client.id, node);
      const addr = client.conn && client.conn.remoteAddress;
      if (addr && !plate.ip) plate.ip = String(addr).replace(/^::ffff:/, '');
    }
    Object.assign(plate, extra);
    if (isNew) this.emit('plate', node);
    return plate;
  }

  isOnline(node) {
    const p = this.plates.get(node);
    return !!(p && p.online);
  }

  plateInfo(node) {
    return this.plates.get(node) || null;
  }

  listPlates() {
    return [...this.plates.values()];
  }

  /** Sends a command to a plate: hasp/<node>/command/<cmd> with the payload. */
  command(node, cmd, payload = '') {
    if (!this.aedes) return Promise.resolve(false);
    return new Promise(resolve => {
      this.aedes.publish({
        cmd: 'publish',
        topic: `hasp/${node}/command/${cmd}`,
        payload: Buffer.from(String(payload), 'utf8'),
        qos: 0,
        retain: false,
        dup: false,
      }, err => {
        if (err) this.error(`MQTT: odeslání na ${node} selhalo:`, err.message);
        resolve(!err);
      });
    });
  }
}

module.exports = { PanelBroker };
