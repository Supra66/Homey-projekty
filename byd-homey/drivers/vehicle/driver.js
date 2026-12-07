'use strict';

const Homey = require('homey');
const { COUNTRIES, findCountry } = require('../../lib/countries');
const { generateDeviceProfile, isValidProfile } = require('../../lib/deviceProfile');

class BydVehicleDriver extends Homey.Driver {

  async onInit() {
    this._registerFlowCards();
    this.log('BYD vehicle driver initialised');
  }

  _registerFlowCards() {
    const triggers = ['soc_below', 'soc_above', 'charging_started', 'charging_stopped', 'plugged_in', 'unplugged',
      'arrived_home', 'left_home', 'location_changed'];
    this.triggers = {};
    for (const id of triggers) this.triggers[id] = this.homey.flow.getDeviceTriggerCard(id);

    // Level triggers fire only when the level is actually crossed.
    const crossing = (direction) => async (args, state) => {
      const { previous, current } = state;
      if (typeof previous !== 'number' || typeof current !== 'number') return false;
      return direction === 'below'
        ? previous >= args.threshold && current < args.threshold
        : previous <= args.threshold && current > args.threshold;
    };
    this.triggers.soc_below.registerRunListener(crossing('below'));
    this.triggers.soc_above.registerRunListener(crossing('above'));

    const cond = (id, fn) => this.homey.flow.getConditionCard(id).registerRunListener(fn);
    cond('soc_above', async ({ device, threshold }) => {
      const soc = device.getCapabilityValue('measure_battery');
      if (typeof soc !== 'number') throw new Error(this.homey.__('errors.no_data'));
      return soc > threshold;
    });
    cond('is_charging', async ({ device }) => device.getCapabilityValue('ev_charging_state') === 'plugged_in_charging');
    cond('is_plugged_in', async ({ device }) => {
      const state = device.getCapabilityValue('ev_charging_state');
      return typeof state === 'string' && state.startsWith('plugged_in');
    });
    cond('is_at_home', async ({ device }) => device.getCapabilityValue('byd_at_home') === true);
    cond('is_awake', async ({ device }) => device.getCapabilityValue('byd_online') === true);

    const action = (id, fn) => this.homey.flow.getActionCard(id).registerRunListener(fn);
    action('refresh', async ({ device }) => device.refresh({ manual: true }));
    action('start_climate', async ({ device, temperature, duration }) => device.startClimate(temperature, Number(duration)));
    action('stop_climate', async ({ device }) => device.stopClimate());
    action('flash_lights', async ({ device }) => device.sendCommand('FLASHLIGHTNOWHISTLE'));
    action('find_car', async ({ device }) => device.sendCommand('FINDCAR'));
    action('close_windows', async ({ device }) => device.sendCommand('CLOSEWINDOW'));
    action('start_charging', async ({ device }) => device.setCharging(true));
    action('stop_charging', async ({ device }) => device.setCharging(false));
  }

  /**
   * Validates the login form, logs in and returns the vehicles on the account.
   * Shared by pairing and repair.
   */
  /** Wraps _login so failures end up in the app log (diagnostics reports), without credentials. */
  async _loginLogged(data, context) {
    const country = String((data && data.country) || '?');
    const user = String((data && data.username) || '');
    const kind = user.includes('@') ? 'e-mail' : (user ? 'phone/other' : 'empty');
    try {
      return await this._login(data);
    } catch (err) {
      this.error(`${context} login failed: country=${country}, username type=${kind}, code=${err.code || '-'}, message=${err.message}`);
      throw err;
    }
  }

  async _login(data) {
    const username = String((data && data.username) || '').trim();
    const password = String((data && data.password) || '');
    const pin = String((data && data.pin) || '').trim();
    const country = findCountry(data && data.country);
    if (!username || !password) throw new Error(this.homey.__('pair.missing_credentials'));
    if (!country) throw new Error(this.homey.__('pair.missing_country'));
    if (pin && !/^\d{4,8}$/.test(pin)) throw new Error(this.homey.__('pair.bad_pin'));

    const device = isValidProfile(data.device) ? data.device : generateDeviceProfile();
    const store = {
      username,
      password,
      countryCode: country.code,
      language: country.language,
      baseUrl: country.baseUrl,
      device,
    };
    const client = this.homey.app.createClient(store);
    await client.login();
    const vehicles = await client.getVehicles();
    if (!vehicles.length) throw new Error(this.homey.__('pair.no_vehicles'));

    if (pin) {
      try {
        await client.verifyPin(vehicles[0].vin, pin);
      } catch (err) {
        throw new Error(`${this.homey.__('pair.pin_failed')} ${err.message}`);
      }
    }
    this.homey.app.setClient(store, client);
    return { store, vehicles, pin };
  }

  async onPair(session) {
    let result = null;

    session.setHandler('countries', async () => COUNTRIES.map((c) => ({ code: c.code, name: c.name })));

    // The login view asks this to know whether it runs in pairing or repair mode.
    session.setHandler('current', async () => ({ repair: false }));

    session.setHandler('login', async (data) => {
      result = await this._loginLogged(data, 'Pairing');
      this.log(`Pairing: login ok, ${result.vehicles.length} vehicle(s) on the account`);
      return { vehicles: result.vehicles.length };
    });

    session.setHandler('list_devices', async () => {
      if (!result) throw new Error(this.homey.__('pair.login_first'));
      const { store, vehicles, pin } = result;
      return vehicles.filter((v) => v.vin).map((v) => {
        const model = v.modelName || v.autoAlias || 'BYD';
        const name = v.autoAlias && v.autoAlias !== v.modelName
          ? v.autoAlias
          : `${model}${v.autoPlate ? ` ${v.autoPlate}` : ''}`;
        return {
          name,
          data: { id: v.vin },
          store: { ...store, energyType: String(v.energyType ?? '0') },
          settings: {
            pin,
            vin: v.vin,
            model,
            account: store.username,
          },
        };
      });
    });
  }

  async onRepair(session, device) {
    session.setHandler('countries', async () => COUNTRIES.map((c) => ({ code: c.code, name: c.name })));

    session.setHandler('current', async () => ({
      repair: true,
      username: device.getStoreValue('username') || '',
      country: device.getStoreValue('countryCode') || 'CZ',
    }));

    session.setHandler('login', async (data) => {
      const oldUser = device.getStoreValue('username');
      const result = await this._loginLogged({ ...data, device: device.getStoreValue('device') }, 'Repair');
      const vins = result.vehicles.map((v) => v.vin);
      if (!vins.includes(device.getData().id)) throw new Error(this.homey.__('pair.vehicle_not_on_account'));

      // Update every car of this account, they share one login.
      const devices = this.getDevices().filter((d) => d.getStoreValue('username') === oldUser || d === device);
      for (const d of devices) {
        for (const [key, value] of Object.entries(result.store)) await d.setStoreValue(key, value);
        if (result.pin) await d.setSettings({ pin: result.pin });
        await d.setSettings({ account: result.store.username });
        d.resetClient();
      }
      return { vehicles: vins.length };
    });
  }

}

module.exports = BydVehicleDriver;
