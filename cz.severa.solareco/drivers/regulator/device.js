'use strict';

const Homey = require('homey');
const SolarEcoClient = require('../../lib/SolarEcoClient');
const EnergyCounter = require('../../lib/EnergyCounter');

const CAPABILITIES = [
  'measure_power',
  'solareco_energy_today',
  'meter_power',
  'measure_voltage',
  'measure_current',
  'measure_temperature',
  'solareco_target_voltage',
  'solareco_pulse_width',
  'solareco_relay',
  'solareco_fan',
  'solareco_running',
];

const STORE_INTERVAL = 60 * 1000;
const DIAG_INTERVAL = 60 * 1000;

const round = (value, decimals = 0) => {
  if (!Number.isFinite(value)) return value;
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
};
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

class RegulatorDevice extends Homey.Device {

  async onInit() {
    for (const capability of CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability).catch(this.error);
      }
    }

    this.energy = new EnergyCounter(this.getStoreValue('energy') || {});
    this._latest = null;
    this._dirty = false;
    this._startedAt = Date.now();
    this._lastDataAt = 0;
    this._lastStoreAt = Date.now();
    this._lastDiagAt = 0;
    this._lastRelay = this.getCapabilityValue('solareco_relay');
    this._running = this.getCapabilityValue('solareco_running');
    this._connectionError = null;
    this._connectionErrorSince = null;
    this._warning = null;

    if (this.getCapabilityValue('meter_power') === null) {
      await this._set('meter_power', round(this.energy.totalKWh, 3));
    }

    this._startClient(this.getSettings());
    this._startTimer(this.getSetting('update_interval'));
  }

  // ---------------------------------------------------------------- client

  _startClient(settings) {
    const host = String(settings.host || '').trim();
    const port = Number(settings.port) || 8899;
    this._offlineMs = clamp(Number(settings.offline_timeout) || 60, 10, 600) * 1000;
    this._endpoint = `${host}:${port}`;

    if (!host) {
      this._setWarning(this.homey.__('device.no_host'));
      return;
    }

    const client = new SolarEcoClient({ host, port, idleTimeout: this._offlineMs });
    this.client = client;

    client.on('connected', () => {
      this.log(`Connected to ${this._endpoint}`);
      this.energy.markDiscontinuity();
      this._connectionError = null;
      this._connectionErrorSince = null;
      this._setWarning(null);
      this._setDiag({ connection_state: this.homey.__('device.state_connected') });
    });

    client.on('disconnected', () => {
      this.log('Disconnected');
    });

    client.on('connection_error', err => {
      if (this._connectionError !== err.message) {
        this.log(`Connection error (${this._endpoint}): ${err.message}`);
        this._setDiag({ connection_state: `${this.homey.__('device.state_error')}: ${err.message}` });
      }
      this._connectionError = err.message;
      if (!this._connectionErrorSince) this._connectionErrorSince = Date.now();
    });

    client.on('unparsed', line => {
      this.log('Unparsed line:', line.slice(0, 120));
    });

    client.on('data', data => this._onData(data));

    client.start();
  }

  _stopClient() {
    if (!this.client) return;
    this.client.removeAllListeners();
    this.client.stop();
    this.client = null;
  }

  _startTimer(intervalSeconds) {
    const seconds = clamp(Number(intervalSeconds) || 5, 1, 60);
    this._timer = this.homey.setInterval(() => {
      this._tick().catch(this.error);
    }, seconds * 1000);
  }

  _stopTimer() {
    if (this._timer) this.homey.clearInterval(this._timer);
    this._timer = null;
  }

  // ------------------------------------------------------------------ data

  _onData(data) {
    const now = Date.now();
    this._latest = data;
    this._lastDataAt = now;
    this._dirty = true;

    if (Number.isFinite(data.energyWh)) this.energy.update(data.energyWh, now);

    if (this._running !== true) this._setRunning(true).catch(this.error);

    // Relay changes are reported immediately, not only once per interval.
    if (typeof data.relay === 'boolean' && data.relay !== this._lastRelay) {
      const previous = this._lastRelay;
      this._lastRelay = data.relay;
      this._set('solareco_relay', data.relay).catch(this.error);
      if (previous === true || previous === false) {
        const card = data.relay ? this.driver.relayTurnedOn : this.driver.relayTurnedOff;
        card.trigger(this, {}, {}).catch(this.error);
      }
    }
  }

  async _tick() {
    const now = Date.now();
    const lastActivity = Math.max(this._lastDataAt, this._startedAt);

    if (this._running !== false && now - lastActivity > this._offlineMs) {
      await this._setRunning(false);
    }

    // Warn only when the Wi-Fi module itself has been unreachable for a while.
    if (this._connectionErrorSince && now - this._connectionErrorSince > this._offlineMs) {
      this._setWarning(this.homey.__('device.unreachable', { endpoint: this._endpoint }));
    }

    if (this._dirty && this._latest) {
      this._dirty = false;
      await this._pushValues(this._latest);
    }

    if (now - this._lastStoreAt > STORE_INTERVAL) {
      this._lastStoreAt = now;
      await this.setStoreValue('energy', this.energy.toJSON()).catch(this.error);
    }

    if (this._latest && now - this._lastDiagAt > DIAG_INTERVAL) {
      this._lastDiagAt = now;
      this._setDiag({
        last_line: this._latest.raw,
        last_seen: new Date(this._lastDataAt).toLocaleString(),
      });
    }
  }

  async _pushValues(d) {
    if (this._running === false) return;
    await this._set('measure_power', d.power);
    await this._set('measure_voltage', d.voltage);
    await this._set('measure_current', round(d.current, 3));
    await this._set('measure_temperature', d.temperature);
    await this._set('solareco_target_voltage', d.targetVoltage);
    await this._set('solareco_pulse_width', d.pulseWidth);
    if (Number.isFinite(d.energyWh)) await this._set('solareco_energy_today', round(d.energyWh / 1000, 3));
    await this._set('meter_power', round(this.energy.totalKWh, 3));
    if (typeof d.fan === 'boolean') await this._set('solareco_fan', d.fan);
  }

  async _setRunning(running) {
    const previous = this._running;
    if (previous === running) return;
    this._running = running;

    await this._set('solareco_running', running);
    if (!running) {
      await this._set('measure_power', 0);
      await this._set('measure_current', 0);
      await this.setStoreValue('energy', this.energy.toJSON()).catch(this.error);
    } else if (this._latest) {
      this._dirty = true;
    }

    // Unknown previous state (fresh device): set the value, but do not fire flows.
    if (previous !== true && previous !== false) return;

    const card = running ? this.driver.regulatorStarted : this.driver.regulatorStopped;
    const tokens = { energy_today: round(this._todayKWh(), 3) };
    await card.trigger(this, tokens, {}).catch(this.error);
  }

  _todayKWh() {
    if (this._latest && Number.isFinite(this._latest.energyWh)) return this._latest.energyWh / 1000;
    return this.getCapabilityValue('solareco_energy_today') || 0;
  }

  // --------------------------------------------------------------- helpers

  async _set(capability, value) {
    if (value === undefined || value === null) return;
    if (typeof value === 'number' && !Number.isFinite(value)) return;
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error);
  }

  _setWarning(message) {
    if (this._warning === message) return;
    this._warning = message;
    const p = message ? this.setWarning(message) : this.unsetWarning();
    p.catch(this.error);
  }

  _setDiag(values) {
    this.setSettings(values).catch(this.error);
  }

  // --------------------------------------------------------------- settings

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('host')) {
      const host = String(newSettings.host || '').trim();
      if (!host || /\s/.test(host)) throw new Error(this.homey.__('settings.invalid_host'));
    }

    if (changedKeys.some(key => ['host', 'port', 'offline_timeout'].includes(key))) {
      this._stopClient();
      this._connectionError = null;
      this._connectionErrorSince = null;
      this._setWarning(null);
      this._startClient(newSettings);
    }

    if (changedKeys.includes('update_interval')) {
      this._stopTimer();
      this._startTimer(newSettings.update_interval);
    }
  }

  // -------------------------------------------------------------- lifecycle

  async onUninit() {
    this._stopTimer();
    this._stopClient();
    await this.setStoreValue('energy', this.energy.toJSON()).catch(this.error);
  }

  async onDeleted() {
    this._stopTimer();
    this._stopClient();
  }

}

module.exports = RegulatorDevice;
