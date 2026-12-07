'use strict';

const Homey = require('homey');
const SolarEcoClient = require('../../lib/SolarEcoClient');
const { discoverModules } = require('../../lib/discovery');

class RegulatorDriver extends Homey.Driver {

  async onInit() {
    this.relayTurnedOn = this.homey.flow.getDeviceTriggerCard('relay_turned_on');
    this.relayTurnedOff = this.homey.flow.getDeviceTriggerCard('relay_turned_off');
    this.regulatorStarted = this.homey.flow.getDeviceTriggerCard('regulator_started');
    this.regulatorStopped = this.homey.flow.getDeviceTriggerCard('regulator_stopped');

    this.homey.flow.getConditionCard('relay_is_on')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('solareco_relay') === true);

    this.homey.flow.getConditionCard('fan_is_on')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('solareco_fan') === true);

    this.homey.flow.getConditionCard('regulator_running')
      .registerRunListener(async ({ device }) => device.getCapabilityValue('solareco_running') === true);

    this.homey.flow.getConditionCard('power_above')
      .registerRunListener(async ({ device, power }) => (device.getCapabilityValue('measure_power') || 0) > power);

    this.homey.flow.getConditionCard('energy_today_above')
      .registerRunListener(async ({ device, kwh }) => (device.getCapabilityValue('solareco_energy_today') || 0) > kwh);

    this.log('SolarEco driver initialized');
  }

  async onPair(session) {
    let candidate = null;
    let discovered = [];

    session.setHandler('discover', async () => {
      discovered = await discoverModules({ timeout: 3000 });
      this.log('Discovered modules:', JSON.stringify(discovered));
      return discovered;
    });

    session.setHandler('test_connection', async ({ host, port }) => {
      host = String(host || '').trim();
      port = Number(port) || 8899;
      if (!host || /\s/.test(host)) throw new Error(this.homey.__('pair.error_no_host'));

      let data;
      try {
        data = await SolarEcoClient.probe({ host, port, timeout: 8000 });
      } catch (err) {
        this.log(`Probe ${host}:${port} failed: ${err.message}`);
        throw new Error(this.homey.__('pair.error_connect', { endpoint: `${host}:${port}`, error: err.message }));
      }

      const module = discovered.find(m => m.host === host);
      candidate = { host, port, mac: module && module.mac ? module.mac : null };
      return {
        power: data.power,
        voltage: data.voltage,
        temperature: data.temperature,
        energyWh: data.energyWh,
        raw: data.raw,
      };
    });

    session.setHandler('list_devices', async () => {
      if (!candidate) return [];
      const id = candidate.mac
        ? `solareco-${candidate.mac}`
        : `solareco-${candidate.host}-${candidate.port}`;
      return [{
        name: this.homey.__('pair.device_name'),
        data: { id },
        settings: { host: candidate.host, port: candidate.port },
      }];
    });
  }

}

module.exports = RegulatorDriver;
