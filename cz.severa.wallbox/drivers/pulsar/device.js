'use strict';

const Homey = require('homey');
const { WallboxApi, AuthError, RateLimitError } = require('../../lib/wallbox-api');
const { resolveStatus } = require('../../lib/status');
const { accumulate } = require('../../lib/energy');

const DEFAULT_POLL_S = 60;
const MIN_POLL_S = 30;
const MAX_BACKOFF_S = 600;
const AUTH_RETRY_S = 15 * 60;
const QUICK_POLL_S = 8;
const MIN_CURRENT_A = 6;

const CAPABILITIES = [
  'evcharger_charging',
  'evcharger_charging_state',
  'car_connected',
  'wallbox_status',
  'measure_power',
  'meter_power',
  'meter_power.session',
  'charge_current_limit',
  'locked',
];

class PulsarDevice extends Homey.Device {

  async onInit() {
    this.chargerId = this.getData().id;
    this._timer = null;
    this._polling = false;
    this._stopped = false;
    this._backoffS = 0;
    this._maxAmp = null;
    this._warning = undefined;
    this._lastStatus = this.getCapabilityValue('wallbox_status');

    for (const cap of CAPABILITIES) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }

    this._createApi();

    this.registerCapabilityListener('evcharger_charging', (value) => this._onCharging(value));
    this.registerCapabilityListener('locked', (value) => this._onLocked(value));
    this.registerCapabilityListener('charge_current_limit', (value) => this._onChargeCurrent(value));

    this.log(`Init ${this.getName()} (charger ${this.chargerId})`);
    this._schedule(2);
  }

  _createApi() {
    const { user, pass } = this.getSettings();
    this.api = new WallboxApi({
      user,
      pass,
      userAgent: `Homey-WallBox (${this.homey.manifest.id}/${this.homey.manifest.version})`,
      log: (...args) => this.log(...args),
    });
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('user') || changedKeys.includes('pass')) {
      this._createApi();
      await this.setAvailable().catch(this.error);
    }
    this._backoffS = 0;
    this._schedule(1);
  }

  onUninit() {
    this._stop();
  }

  onDeleted() {
    this._stop();
  }

  _stop() {
    this._stopped = true;
    if (this._timer) this.homey.clearTimeout(this._timer);
    this._timer = null;
  }

  // ---------- polling ----------

  _intervalS() {
    const s = Number(this.getSetting('poll_interval')) || DEFAULT_POLL_S;
    return Math.max(MIN_POLL_S, s);
  }

  _schedule(seconds) {
    if (this._stopped) return;
    if (this._timer) this.homey.clearTimeout(this._timer);
    this._timer = this.homey.setTimeout(() => this._loop(), Math.max(0, seconds) * 1000);
  }

  async _loop() {
    this._timer = null;
    let next = this._intervalS();
    try {
      await this.poll();
      this._backoffS = 0;
    } catch (err) {
      next = await this._handlePollError(err);
    }
    this._schedule(next);
  }

  async _handlePollError(err) {
    if (err instanceof AuthError) {
      this.error('Login rejected:', err.message);
      await this.setUnavailable(this.homey.__('errors.login')).catch(this.error);
      return AUTH_RETRY_S;
    }
    if (err instanceof RateLimitError) {
      this._backoffS = Math.min(MAX_BACKOFF_S, (this._backoffS || this._intervalS()) * 2);
      this.error(`Rate limited, next poll in ${this._backoffS}s`);
      await this._warn('warning.rate_limit');
      return this._backoffS;
    }
    this.error('Poll failed:', err.message);
    await this._warn('warning.api');
    return this._intervalS();
  }

  /** Poll now (used by the refresh action and after commands) */
  async refresh() {
    await this.poll();
    this._schedule(this._intervalS());
  }

  async poll() {
    if (this._polling) return;
    this._polling = true;
    try {
      const stats = await this.api.getChargerStatus(this.chargerId);
      await this._apply(stats || {});
    } finally {
      this._polling = false;
    }
  }

  async _apply(stats) {
    const cfg = stats.config_data || {};
    const status = resolveStatus(stats.status_id, stats.charging_power);
    const prevStatus = this._lastStatus;

    if (!this.getAvailable()) await this.setAvailable().catch(this.error);

    // Charger-side problems are shown as a warning, the device stays usable in Flows
    const warnings = { offline: 'warning.offline', error: 'warning.error', updating: 'warning.updating' };
    await this._warn(warnings[status.id] || null);

    if (status.id === 'unknown') this.log(`Unknown Wallbox status_id ${status.code}`);

    await this._set('wallbox_status', status.id);

    // Car connected: own capability + own triggers, independent of sub-states
    if (status.car !== null) {
      const prevCar = this.getCapabilityValue('car_connected');
      if (prevCar !== status.car) {
        await this._set('car_connected', status.car);
        if (prevCar !== null) {
          const card = status.car ? 'car_plugged_in' : 'car_unplugged';
          this.log(`Trigger ${card} (${prevStatus} -> ${status.id})`);
          await this.homey.flow.getDeviceTriggerCard(card).trigger(this, {}, {}).catch(this.error);
        }
      }
    }

    if (status.homeyState) await this._set('evcharger_charging_state', status.homeyState);
    if (status.car !== null || status.charging) await this._set('evcharger_charging', status.charging);

    // Lock
    if (cfg.locked !== undefined) await this._set('locked', Boolean(Number(cfg.locked)));

    // Power: the API keeps the last charging_power for a while after charging stops
    const kw = Number(stats.charging_power) || 0;
    await this._set('measure_power', status.charging ? Math.round(kw * 1000) : 0);

    // Energy
    const session = Number(stats.added_energy) || 0;
    const acc = accumulate(
      this.getStoreValue('energy_total') || 0,
      this.getStoreValue('energy_last_session'),
      session,
    );
    await this.setStoreValue('energy_total', acc.total).catch(this.error);
    await this.setStoreValue('energy_last_session', acc.lastSession).catch(this.error);
    await this._set('meter_power', acc.total);
    await this._set('meter_power.session', Math.round(session * 1000) / 1000);

    // Charging current limit
    const maxAmp = Number(cfg.max_available_current) || null;
    if (maxAmp && maxAmp !== this._maxAmp) {
      this._maxAmp = maxAmp;
      await this.setCapabilityOptions('charge_current_limit', {
        min: MIN_CURRENT_A, max: maxAmp, step: 1, decimals: 0,
      }).catch(this.error);
    }
    const curAmp = Number(cfg.max_charging_current);
    if (Number.isFinite(curAmp) && curAmp > 0) await this._set('charge_current_limit', curAmp);

    // Status triggers
    if (prevStatus !== null && prevStatus !== status.id) {
      this.log(`Status ${prevStatus} -> ${status.id} (${status.code})`);
      await this.homey.flow.getDeviceTriggerCard('wallbox_status_changed').trigger(this, {
        status: this.homey.__(`status.${status.id}`),
        status_code: Number.isFinite(status.code) ? status.code : -1,
      }, {}).catch(this.error);

      if (prevStatus === 'charging' && status.id === 'waiting_car') {
        this.log('Trigger charging_finished');
        await this.homey.flow.getDeviceTriggerCard('charging_finished').trigger(this, {
          session_energy: Math.round(session * 100) / 100,
        }, {}).catch(this.error);
      }
    }
    this._lastStatus = status.id;
  }

  async _warn(key) {
    if (this._warning === key) return;
    this._warning = key;
    if (key) await this.setWarning(this.homey.__(key)).catch(this.error);
    else await this.unsetWarning().catch(this.error);
  }

  async _set(cap, value) {
    if (!this.hasCapability(cap)) return;
    if (this.getCapabilityValue(cap) === value) return;
    await this.setCapabilityValue(cap, value).catch(this.error);
  }

  // ---------- commands ----------

  _quickPoll() {
    this._schedule(QUICK_POLL_S);
  }

  _friendlyError(err) {
    if (err instanceof AuthError) return new Error(this.homey.__('errors.login'));
    if (err instanceof RateLimitError) return new Error(this.homey.__('warning.rate_limit'));
    if (err && err.status === 403) return new Error(this.homey.__('errors.rejected'));
    return err instanceof Error ? err : new Error(String(err));
  }

  async _onCharging(value) {
    if (value && this.getCapabilityValue('car_connected') === false) {
      throw new Error(this.homey.__('errors.no_car'));
    }
    try {
      if (value) await this.api.resumeCharging(this.chargerId);
      else await this.api.pauseCharging(this.chargerId);
      this.log(value ? 'Resume charging' : 'Pause charging');
    } catch (err) {
      throw this._friendlyError(err);
    } finally {
      this._quickPoll();
    }
  }

  async _onLocked(value) {
    try {
      await this.api.setLocked(this.chargerId, value);
      this.log(value ? 'Locked' : 'Unlocked');
    } catch (err) {
      throw this._friendlyError(err);
    } finally {
      this._quickPoll();
    }
  }

  async _onChargeCurrent(value) {
    const amps = Math.round(Number(value));
    const max = this._maxAmp || 32;
    if (!Number.isFinite(amps) || amps < MIN_CURRENT_A || amps > max) {
      throw new Error(this.homey.__('errors.current_range', { min: MIN_CURRENT_A, max }));
    }
    try {
      await this.api.setMaxChargingCurrent(this.chargerId, amps);
      this.log(`Charging current set to ${amps} A`);
    } catch (err) {
      throw this._friendlyError(err);
    } finally {
      this._quickPoll();
    }
  }

  /** Flow action: set charging current (also updates the slider) */
  async setChargeCurrent(amps) {
    await this.triggerCapabilityListener('charge_current_limit', Math.round(Number(amps)));
  }

  /** Flow action: Eco-Smart mode */
  async setEcoSmart(mode) {
    try {
      await this.api.setEcoSmart(this.chargerId, mode);
      this.log(`Eco-Smart: ${mode}`);
    } catch (err) {
      throw this._friendlyError(err);
    } finally {
      this._quickPoll();
    }
  }
}

module.exports = PulsarDevice;
