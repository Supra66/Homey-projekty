'use strict';

module.exports = {
  async getStations({ homey }) {
    return homey.app.getStations();
  },
  async putStations({ homey, body }) {
    return homey.app.setStations(body && body.stations);
  },
  async search({ homey, query }) {
    return homey.app.searchStations(query && query.q);
  },
  async importPresets({ homey }) {
    return homey.app.importPresets();
  },
  async getDiag({ homey }) {
    return homey.app.diagnostics();
  },
  async getLineIn({ homey }) {
    return homey.app.getLineIns();
  },
  async putLineIn({ homey, body }) {
    return homey.app.setLineIns(body && body.lineIn);
  },
  async getDevices({ homey }) {
    return homey.app.deviceList();
  },
  async test({ homey, body }) {
    const { device, station, url } = body || {};
    await homey.app.testStation(device, { station, url });
    return { ok: true };
  },
};
