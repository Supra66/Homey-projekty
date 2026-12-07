'use strict';

/* API for the settings page (settings/index.html). */

function manager(homey) {
  return homey.app.manager;
}

module.exports = {

  async getState({ homey }) {
    const m = manager(homey);
    const address = await m.localAddress(homey);
    return m.settingsState(address);
  },

  /** The app's last log lines (newest last). */
  async getLog({ homey }) {
    const last = homey.settings.get('lastError');
    const head = last ? [`${last.at} poslední neočekávaná chyba: ${last.text}`] : [];
    return head.concat((homey.app.logLines || []).slice(-200));
  },

  /** Plays one of My radio stations on a panel's radio or speaker, as a tap on the radio page would. */
  async postPlay({ homey, params, body }) {
    const c = manager(homey).controller(params.node);
    if (!c) throw new Error('Panel nenalezen');
    return c.playStationById(String((body || {}).station || ''));
  },

  async getFlows({ homey }) {
    return manager(homey).flowList();
  },

  async getLights({ homey, query }) {
    return manager(homey).zoneLights(query.zone || null, query.sub !== '0', query.node || null, query.radio || null, query.speaker || null);
  },

  async putPanel({ homey, params, body }) {
    return manager(homey).setConfig(params.node, body || {});
  },

  async postRedraw({ homey, params }) {
    const c = manager(homey).controller(params.node);
    if (!c) throw new Error('Panel nenalezen');
    await c.refresh({ force: true });
    return { online: c.online };
  },

  async postIdentify({ homey, params }) {
    const m = manager(homey);
    const c = m.controller(params.node);
    if (!c) throw new Error('Panel nenalezen');
    const p = m.panels.get(params.node);
    const name = p && p.device && p.device.getName ? p.device.getName() : params.node;
    const shown = await c.identify(`Toto je ${name}`);
    if (!shown) throw new Error('Panel je offline');
    return true;
  },

  async putOptions({ homey, body }) {
    return manager(homey).setOptions(body || {});
  },

  async putWeather({ homey, body }) {
    return manager(homey).setWeather(body || {});
  },

  async putCamEvent({ homey, params, body }) {
    return manager(homey).setCamEvent(params.kind, body || {});
  },

  async postCamEventTest({ homey, params }) {
    return manager(homey).camEvent(params.kind);
  },

  async putBroker({ homey, body }) {
    await manager(homey).setBrokerPort(body && body.port);
    return true;
  },

};
