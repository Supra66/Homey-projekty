'use strict';

const Homey = require('homey');
const { WallboxApi, AuthError } = require('../../lib/wallbox-api');

class PulsarDriver extends Homey.Driver {

  async onInit() {
    const flow = this.homey.flow;

    flow.getConditionCard('car_is_connected')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('car_connected') === true);

    flow.getConditionCard('wallbox_status_is')
      .registerRunListener(async ({ device, status }) => device.getCapabilityValue('wallbox_status') === status);

    flow.getActionCard('set_charge_current')
      .registerRunListener(async ({ device, current }) => device.setChargeCurrent(current));

    flow.getActionCard('set_eco_smart')
      .registerRunListener(async ({ device, mode }) => device.setEcoSmart(mode));

    flow.getActionCard('refresh_status')
      .registerRunListener(async ({ device }) => device.refresh());

    this.log('Wallbox Pulsar driver ready');
  }

  async onPair(session) {
    let user = '';
    let pass = '';
    let api = null;

    session.setHandler('login', async ({ username, password }) => {
      user = (username || '').trim();
      pass = password || '';
      api = new WallboxApi({
        user,
        pass,
        userAgent: `Homey-WallBox (${this.homey.manifest.id}/${this.homey.manifest.version})`,
        log: (...args) => this.log(...args),
      });
      try {
        await api.login();
      } catch (err) {
        this.error('Login failed:', err.message);
        throw this._loginError(err);
      }
      return true;
    });

    session.setHandler('list_devices', async () => {
      const chargers = await api.getChargers();
      this.log(`Found ${chargers.length} charger(s)`);
      return chargers.map((charger) => ({
        name: charger.name,
        data: { id: charger.id },
        settings: { user, pass },
      }));
    });
  }

  /** Error shown on the pairing screen, with the HTTP status and Wallbox message */
  _loginError(err) {
    if (err instanceof AuthError) {
      return new Error(this.homey.__('errors.login_rejected', {
        status: err.status || '-',
        detail: err.detail || '-',
      }));
    }
    return new Error(this.homey.__('errors.login_other', { message: err.message }));
  }

  async onRepair(session, device) {
    session.setHandler('login', async ({ username, password }) => {
      const user = (username || '').trim();
      const pass = password || '';
      const api = new WallboxApi({
        user,
        pass,
        userAgent: `Homey-WallBox (${this.homey.manifest.id}/${this.homey.manifest.version})`,
        log: (...args) => this.log(...args),
      });
      try {
        await api.login();
      } catch (err) {
        this.error('Login failed:', err.message);
        throw this._loginError(err);
      }
      await device.setSettings({ user, pass });
      await device.onSettings({ changedKeys: ['user', 'pass'] });
      return true;
    });
  }
}

module.exports = PulsarDriver;
