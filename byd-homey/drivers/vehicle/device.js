'use strict';

const Homey = require('homey');
const {
  parseRealtime, parseGps, distanceMeters, chargingDiagnostics, combineChargingState,
} = require('../../lib/vehicleState');

const MINUTE = 60 * 1000;
const CLIMATE_DURATION_CODES = {
  10: 1, 15: 2, 20: 3, 25: 4, 30: 5,
};

class BydVehicleDevice extends Homey.Device {

  async onInit() {
    this.vin = this.getData().id;
    this._pollTimer = null;
    this._climateTimer = null;
    this._refreshPromise = null;
    this._failures = 0;
    this._lastLocation = null;

    await this._migrateCapabilities();
    if (typeof this.getCapabilityValue('target_temperature') !== 'number') {
      await this.setCapabilityValue('target_temperature', 21).catch(this.error);
    }
    if (this.getCapabilityValue('byd_climate') === null) {
      await this.setCapabilityValue('byd_climate', false).catch(this.error);
    }

    this.registerCapabilityListener('locked', async (value) => {
      await this.sendCommand(value ? 'LOCKDOOR' : 'OPENDOOR');
    });
    this.registerCapabilityListener('byd_climate', async (value) => {
      if (value) {
        const temp = this.getCapabilityValue('target_temperature') || 21;
        const duration = Number(this.getSetting('climate_duration')) || 10;
        await this.startClimate(temp, duration, { fromTile: true });
      } else {
        await this.stopClimate({ fromTile: true });
      }
    });
    // Only remembers the temperature used for the next climate start.
    this.registerCapabilityListener('target_temperature', async () => {});

    // "Refresh now" button on the device tile.
    this.registerCapabilityListener('button.refresh', async () => {
      // Avoid hammering the BYD cloud: at most one manual refresh per minute.
      if (this._lastManual && Date.now() - this._lastManual < 60000) {
        this.log('Manual refresh ignored (less than a minute since the last one)');
        return;
      }
      this._lastManual = Date.now();
      this.log('Manual refresh from device tile');
      const run = this.refresh({ manual: true });
      // Next automatic update counts from now.
      if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
      this._pollTimer = null;
      run.catch(() => {}).finally(() => this._scheduleNext());
      // Show errors on the tile, but don't keep the button spinning forever.
      await Promise.race([run, new Promise((resolve) => this.homey.setTimeout(resolve, 25000))]);
    });

    this._schedule(5000 + Math.floor(Math.random() * 10000));
    this.log(`BYD car ${this._shortVin()} initialised`);
  }

  async onUninit() {
    this._clearTimers();
  }

  async onDeleted() {
    this._clearTimers();
  }

  _clearTimers() {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    if (this._climateTimer) this.homey.clearTimeout(this._climateTimer);
    this._pollTimer = null;
    this._climateTimer = null;
  }

  _shortVin() {
    return `…${String(this.vin).slice(-6)}`;
  }

  async _migrateCapabilities() {
    const wanted = (this.driver.manifest && this.driver.manifest.capabilities) || [];
    for (const cap of wanted) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch(this.error);
      }
    }
  }

  get client() {
    return this.homey.app.getClient(this.getStore());
  }

  /** Called by the driver after a repair: credentials changed. */
  resetClient() {
    this._failures = 0;
    this.setAvailable().catch(this.error);
    this._schedule(2000);
  }

  // ---------------------------------------------------------------------------
  // Polling
  // ---------------------------------------------------------------------------

  _schedule(delayMs) {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    this._pollTimer = this.homey.setTimeout(() => {
      this._pollTimer = null;
      this.refresh().catch(() => {}).finally(() => this._scheduleNext());
    }, delayMs);
  }

  _scheduleNext() {
    if (this._pollTimer) return; // a refresh was already scheduled (e.g. after a command)
    const charging = this.getCapabilityValue('ev_charging_state') === 'plugged_in_charging';
    let minutes = Number(charging ? this.getSetting('poll_interval_charging') : this.getSetting('poll_interval'));
    if (!Number.isFinite(minutes)) minutes = charging ? 5 : 10;
    // Never poll the BYD cloud more often than every 5 minutes (advice from the pyBYD author).
    minutes = Math.max(5, minutes);
    // Back off when the BYD cloud keeps failing.
    if (this._failures >= 3) minutes = Math.min(Math.max(minutes, 5) * 2 ** Math.min(this._failures - 2, 3), 60);
    this._pollTimer = this.homey.setTimeout(() => {
      this._pollTimer = null;
      this.refresh().catch(() => {}).finally(() => this._scheduleNext());
    }, minutes * MINUTE);
  }

  /** Fetch fresh data from the car. Concurrent calls share one request. */
  refresh({ manual = false } = {}) {
    if (!this._refreshPromise) {
      this._refreshPromise = this._doRefresh()
        .finally(() => { this._refreshPromise = null; });
    }
    return manual ? this._refreshPromise : this._refreshPromise.catch(() => {});
  }

  async _doRefresh() {
    try {
      const raw = await this.client.getRealtime(this.vin, this.getStoreValue('energyType') || '0');
      if (!this._loggedRaw && raw && Number(raw.onlineState) !== 2) {
        // One-time dump of the raw fields (without VIN/position) to help map new models.
        this._loggedRaw = true;
        const safe = Object.fromEntries(Object.entries(raw)
          .filter(([k]) => !/vin|latitude|longitude|serial/i.test(k)));
        this.log(`Raw realtime fields: ${JSON.stringify(safe)}`);
      }
      const charging = await this._fetchChargingStatus();
      const state = parseRealtime(raw);
      if (state) {
        state.chargingState = combineChargingState(raw, charging);
        if (state.chargingState === 'plugged_in_charging' && state.timeToFullMin === null && charging) {
          const h = Number(charging.fullHour);
          const m = Number(charging.fullMinute);
          if (h >= 0 && m >= 0) state.timeToFullMin = h * 60 + m;
        }
        await this._applyRealtime(state, raw);
      }
      const diag = chargingDiagnostics(raw, charging);
      if (diag) {
        await this.setSettings({ diag_charging: diag, diag_time: this._formatTime(Date.now()) })
          .catch((err) => this.error(`diagnostics: ${err.message}`));
      }

      if (this.getSetting('gps_enabled') !== false && (state === null || state.online !== false || !this._lastLocation)) {
        let gpsStatus;
        try {
          const gps = parseGps(await this.client.getGps(this.vin));
          if (gps) {
            const distance = await this._applyLocation(gps);
            gpsStatus = distance === null
              ? 'OK (Homey has no location set)'
              : `OK, ${(Math.round(distance / 10) / 100).toFixed(2)} km from home`;
          } else {
            gpsStatus = 'No position in the answer of the BYD cloud';
            this.log('GPS update: no position in the answer');
          }
        } catch (err) {
          gpsStatus = `Failed: ${err.message}`;
          this.log(`GPS update failed: ${err.message}`);
        }
        await this.setSettings({ diag_gps: `${gpsStatus} (${this._formatTime(Date.now())})` })
          .catch((err) => this.error(`diagnostics: ${err.message}`));
      }

      this._failures = 0;
      if (!this.getAvailable()) await this.setAvailable();
      await this.unsetWarning().catch(() => {});
    } catch (err) {
      this._failures += 1;
      this.error(`Update failed (${this._failures}x): ${err.message}`);
      if (err.isAuthError) {
        await this.setUnavailable(`${this.homey.__('errors.login')} ${err.message}`).catch(this.error);
      } else if (this._failures >= 3) {
        await this.setWarning(`${this.homey.__('errors.update')} ${err.message}`).catch(this.error);
      }
      throw err;
    }
  }

  /** Smart-charging status; null when the endpoint is not available for this car. */
  async _fetchChargingStatus() {
    if (this._chargingUnsupported) return null;
    try {
      return await this.client.getChargingStatus(this.vin);
    } catch (err) {
      if (err.code === '1001') {
        this._chargingUnsupported = true;
        this.log('Smart-charging status not supported for this car');
      } else {
        this.log(`Charging status failed: ${err.message}`);
      }
      return null;
    }
  }

  /** Adds a fuel capability the first time the car reports a value for it. */
  async _setFuel(capability, value) {
    if (value === null || value === undefined) return;
    if (!this.hasCapability(capability)) {
      await this.addCapability(capability).catch((err) => this.error(`add ${capability}: ${err.message}`));
      this.log(`Plug-in hybrid value found, added ${capability}`);
    }
    await this._set(capability, value);
  }

  async _set(capability, value) {
    if (value === null || value === undefined) return;
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch((err) => this.error(`${capability}: ${err.message}`));
  }

  async _applyRealtime(state) {
    const tokens = {};

    // Battery level + crossing triggers
    const prevSoc = this.getCapabilityValue('measure_battery');
    if (state.soc !== null) {
      const soc = Math.max(0, Math.min(100, state.soc));
      tokens.soc = soc;
      await this._set('measure_battery', soc);
      if (typeof prevSoc === 'number' && prevSoc !== soc) {
        const triggerState = { previous: prevSoc, current: soc };
        if (soc < prevSoc) this.driver.triggers.soc_below.trigger(this, { soc }, triggerState).catch(this.error);
        if (soc > prevSoc) this.driver.triggers.soc_above.trigger(this, { soc }, triggerState).catch(this.error);
      }
    }
    if (tokens.soc === undefined) tokens.soc = typeof prevSoc === 'number' ? prevSoc : 0;

    // Charging state + triggers
    const prevCharge = this.getCapabilityValue('ev_charging_state');
    if (state.chargingState) {
      await this._set('ev_charging_state', state.chargingState);
      if (prevCharge && prevCharge !== state.chargingState) {
        const wasPlugged = prevCharge.startsWith('plugged_in');
        const isPlugged = state.chargingState.startsWith('plugged_in');
        const wasCharging = prevCharge === 'plugged_in_charging';
        const isCharging = state.chargingState === 'plugged_in_charging';
        const t = this.driver.triggers;
        if (!wasPlugged && isPlugged) t.plugged_in.trigger(this, { soc: tokens.soc }).catch(this.error);
        if (!wasCharging && isCharging) t.charging_started.trigger(this, { soc: tokens.soc }).catch(this.error);
        if (wasCharging && !isCharging) t.charging_stopped.trigger(this, { soc: tokens.soc }).catch(this.error);
        if (wasPlugged && !isPlugged) t.unplugged.trigger(this, { soc: tokens.soc }).catch(this.error);
      }
    }

    await this._set('byd_range', state.rangeKm);
    await this._set('byd_odometer', state.odometerKm);
    await this._set('locked', state.locked);
    await this._set('measure_temperature', state.tempInCar);
    await this._set('alarm_generic.doors', state.doorsOpen);
    await this._set('alarm_generic.windows', state.windowsOpen);
    if (state.online !== null) await this._set('byd_online', state.online);

    const charging = (state.chargingState || this.getCapabilityValue('ev_charging_state')) === 'plugged_in_charging';
    await this._set('byd_time_to_full', charging ? state.timeToFullMin : 0);
    if (state.online === false) await this._set('byd_battery_power', 0);
    else await this._set('byd_battery_power', state.batteryPowerW);

    await this._set('byd_tire_pressure.fl', state.tires.fl);
    await this._set('byd_tire_pressure.fr', state.tires.fr);
    await this._set('byd_tire_pressure.rl', state.tires.rl);
    await this._set('byd_tire_pressure.rr', state.tires.rr);

    // Plug-in hybrids: fuel values appear only when the car reports them.
    await this._setFuel('byd_fuel', state.fuelPercent);
    await this._setFuel('byd_fuel_range', state.fuelRangeKm);
    await this._setFuel('byd_fuel_consumption', state.fuelConsumptionRecent);
    await this._setFuel('byd_fuel_consumption_avg', state.fuelConsumptionAvg);

    await this._set('byd_last_update', this._formatTime(state.timestamp || Date.now()));
  }

  async _applyLocation(gps) {
    const { latitude, longitude } = gps;
    await this._set('byd_location', `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);

    let distanceHome = null;
    try {
      const homeLat = this.homey.geolocation.getLatitude();
      const homeLon = this.homey.geolocation.getLongitude();
      if (typeof homeLat === 'number' && typeof homeLon === 'number' && (homeLat !== 0 || homeLon !== 0)) {
        distanceHome = distanceMeters(latitude, longitude, homeLat, homeLon);
      }
    } catch (err) {
      this.log(`No Homey location: ${err.message}`);
    }

    if (distanceHome !== null) {
      const radius = Number(this.getSetting('home_radius')) || 200;
      const atHome = distanceHome <= radius;
      const prev = this.getCapabilityValue('byd_at_home');
      if (prev !== atHome) this.log(`At home: ${atHome ? 'yes' : 'no'} (${Math.round(distanceHome)} m from home, radius ${radius} m)`);
      await this._set('byd_at_home', atHome);
      if (typeof prev === 'boolean' && prev !== atHome) {
        (atHome ? this.driver.triggers.arrived_home : this.driver.triggers.left_home).trigger(this, {}).catch(this.error);
      }
    }

    const moved = !this._lastLocation
      || distanceMeters(latitude, longitude, this._lastLocation.latitude, this._lastLocation.longitude) > 100;
    if (moved) {
      if (this._lastLocation) {
        this.driver.triggers.location_changed.trigger(this, {
          latitude,
          longitude,
          distance_home: distanceHome === null ? 0 : Math.round(distanceHome / 100) / 10,
        }).catch(this.error);
      }
      this._lastLocation = { latitude, longitude };
    }
    return distanceHome;
  }

  _formatTime(ms) {
    const tz = this.homey.clock.getTimezone();
    try {
      return new Date(ms).toLocaleString('cs-CZ', {
        timeZone: tz, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit',
      });
    } catch (err) {
      return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  _requirePin() {
    const pin = String(this.getSetting('pin') || '').trim();
    if (!pin) throw new Error(this.homey.__('errors.no_pin'));
    return pin;
  }

  _refreshSoon(delayMs = 15000) {
    this._schedule(delayMs);
  }

  async sendCommand(commandType, params = null) {
    const pin = this._requirePin();
    this.log(`Command ${commandType}`);
    try {
      const result = await this.client.remoteControl(this.vin, commandType, params, pin);
      return result;
    } catch (err) {
      this.error(`Command ${commandType} failed: ${err.message}`);
      throw new Error(err.message);
    } finally {
      this._refreshSoon();
    }
  }

  async startClimate(temperature, durationMinutes, { fromTile = false } = {}) {
    const temp = Math.max(15, Math.min(31, Math.round(Number(temperature) || 21)));
    const duration = CLIMATE_DURATION_CODES[durationMinutes] ? durationMinutes : 10;
    const scale = Math.max(1, Math.min(17, temp - 14)); // BYD scale 1..17 = 15..31 °C
    await this.sendCommand('OPENAIR', {
      airAccuracy: 1,
      airConditioningMode: 1,
      airSet: null,
      copilotSettingTemp: scale,
      cycleMode: 2,
      mainSettingTemp: scale,
      remoteMode: 4,
      timeSpan: CLIMATE_DURATION_CODES[duration],
    });
    if (!fromTile) await this._set('byd_climate', true);
    await this._set('target_temperature', temp);
    if (this._climateTimer) this.homey.clearTimeout(this._climateTimer);
    this._climateTimer = this.homey.setTimeout(() => {
      this._climateTimer = null;
      this.setCapabilityValue('byd_climate', false).catch(this.error);
    }, duration * MINUTE);
  }

  async stopClimate({ fromTile = false } = {}) {
    await this.sendCommand('CLOSEAIR');
    if (this._climateTimer) this.homey.clearTimeout(this._climateTimer);
    this._climateTimer = null;
    if (!fromTile) await this._set('byd_climate', false);
  }

  async setCharging(start) {
    this.log(`Charging ${start ? 'start' : 'stop'}`);
    try {
      await this.client.changeCharging(this.vin, start);
    } catch (err) {
      this.error(`Charging change failed: ${err.message}`);
      throw new Error(err.message);
    } finally {
      this._refreshSoon(20000);
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('pin')) {
      const pin = String(newSettings.pin || '').trim();
      if (pin) {
        if (!/^\d{4,8}$/.test(pin)) throw new Error(this.homey.__('pair.bad_pin'));
        await this.client.verifyPin(this.vin, pin);
      }
    }
    if (changedKeys.some((k) => ['poll_interval', 'poll_interval_charging', 'gps_enabled'].includes(k))) {
      this._schedule(3000);
    }
    return this.homey.__('settings.saved');
  }

}

module.exports = BydVehicleDevice;
