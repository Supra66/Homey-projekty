'use strict';

const dgram = require('dgram');

const DISCOVERY_PORT = 48899;
// High-Flying (HF-LPx / Eport) and USR serial-to-Wi-Fi modules answer these
// broadcast strings with "IP,MAC,MODEL".
const MAGIC = ['HF-A11ASSISTHREAD', 'www.usr.cn'];

/**
 * Best-effort discovery of serial-to-Wi-Fi modules on the local network.
 * Resolves with [{ host, mac, model }], never rejects.
 */
function discoverModules({ timeout = 3000 } = {}) {
  return new Promise(resolve => {
    const found = new Map();
    let socket;
    const done = () => {
      clearTimeout(timer);
      try { socket.close(); } catch (e) { /* ignore */ }
      resolve([...found.values()]);
    };
    const timer = setTimeout(done, timeout);

    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch (e) {
      clearTimeout(timer);
      resolve([]);
      return;
    }

    socket.on('error', () => done());
    socket.on('message', msg => {
      const parts = msg.toString('latin1').trim().split(',');
      if (parts.length < 2) return;
      const [host, mac, model = ''] = parts;
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return;
      found.set(host, { host, mac: (mac || '').toUpperCase(), model });
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        for (const magic of MAGIC) {
          socket.send(Buffer.from(magic), DISCOVERY_PORT, '255.255.255.255');
        }
      } catch (e) {
        done();
      }
    });
  });
}

module.exports = { discoverModules };
