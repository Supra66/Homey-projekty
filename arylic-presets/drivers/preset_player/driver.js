'use strict';

const Homey = require('homey');
const {
  LinkPlayClient, deviceIdFromStatus, modelFromStatus, presetSlotCount, scanSubnet,
} = require('../../lib/linkplay');
const { discoveredAddresses } = require('../../lib/discovery');
const { stationAutocomplete } = require('../../lib/stations');

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}(:\d{1,5})?$/;

class PresetPlayerDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getActionCard('play_preset')
      .registerRunListener(async ({ device, preset }) => {
        await device.playPreset(Number(preset.id));
      })
      .registerArgumentAutocompleteListener('preset', async (query, args) => {
        if (!args.device) return [];
        if (!args.device.presets || !args.device.presets.length) {
          await args.device.refreshPresets().catch(() => null);
        }
        return args.device.getPresetAutocomplete(query);
      });

    this.homey.flow.getActionCard('play_preset_number')
      .registerRunListener(async ({ device, number }) => {
        await device.playPreset(Math.round(Number(number)));
      });

    this.homey.flow.getActionCard('play_station')
      .registerRunListener(async ({ device, station }) => {
        await device.playStation(station.id);
      })
      .registerArgumentAutocompleteListener('station', async (query, args) => (args.device
        ? args.device.getStationAutocomplete(query)
        : stationAutocomplete(this.homey.app.getStations(), query)));

    this.homey.flow.getActionCard('refresh_presets')
      .registerRunListener(async ({ device }) => {
        await device.refreshPresets({ throwOnError: true });
      });

    this._registerPlayerCards();
    this.log('Arylic driver ready');
  }

  _registerPlayerCards() {
    const flow = this.homey.flow;
    const action = (id, fn) => flow.getActionCard(id).registerRunListener(fn);
    const sourceAutocomplete = async (query, args) => (args.device ? args.device.getSourceAutocomplete(query) : []);
    const onOff = value => value === 'on' || value === true;

    // Inputs
    flow.getActionCard('set_source')
      .registerRunListener(async ({ device, source }) => device.setSource(source.id))
      .registerArgumentAutocompleteListener('source', sourceAutocomplete);
    flow.getConditionCard('source_is')
      .registerRunListener(async ({ device, source }) => device.getCapabilityValue('arylic_source') === source.id)
      .registerArgumentAutocompleteListener('source', sourceAutocomplete);

    // Playback
    action('play_url', async ({ device, url }) => device.playUrl(url));
    action('play_playlist', async ({ device, url }) => device.playPlaylist(url));
    action('play_announcement', async ({ device, url }) => device.playAnnouncement(url));
    action('stop_playback', async ({ device }) => device.stopPlayback());

    // Volume
    action('set_volume_relative', async ({ device, delta }) => device.changeVolume(delta));
    action('fade_volume', async ({ device, volume, seconds }) => {
      // Run in the background so long fades don't block the Flow
      device.fadeVolume(volume, seconds).catch(err => device.error('Fade failed', err.message));
    });

    // Sound (base board)
    action('set_bass', async ({ device, value }) => device.setBoardValue('bass', value));
    action('set_treble', async ({ device, value }) => device.setBoardValue('treble', value));
    action('set_balance', async ({ device, value }) => device.setBoardValue('balance', value));
    action('set_virtual_bass', async ({ device, state }) => device.setBoardValue('virtual_bass', onOff(state)));
    action('set_led', async ({ device, state }) => device.setBoardValue('led', onOff(state)));
    flow.getActionCard('set_eq')
      .registerRunListener(async ({ device, eq }) => device.setEq(eq.id))
      .registerArgumentAutocompleteListener('eq', async (query, args) => (args.device ? args.device.getEqAutocomplete(query) : []));

    // Timer
    action('sleep_timer', async ({ device, minutes }) => device.setSleepTimer(minutes));
    action('cancel_sleep_timer', async ({ device }) => device.cancelSleepTimer());

    // Multiroom
    action('join_group', async ({ device, host }) => device.joinGroup(host));
    action('leave_group', async ({ device }) => device.leaveGroup());
    action('ungroup', async ({ device }) => device.ungroup());
    flow.getConditionCard('is_in_group').registerRunListener(async ({ device }) => device.isInGroup());

    // Device
    action('reboot', async ({ device }) => device.reboot());
  }

  async onPair(session) {
    let manualAddress = null;

    session.setHandler('set_ip', async ip => {
      const address = String(ip || '').trim();
      if (!address) {
        manualAddress = null; // use automatic discovery
        return { mode: 'discovery' };
      }
      if (!IPV4.test(address)) {
        throw new Error(this.homey.__('errors.invalid_ip'));
      }
      const client = new LinkPlayClient({ address });
      let status;
      try {
        status = await client.getStatusEx();
      } catch (err) {
        this.log(`Manual probe of ${address} failed: ${err.message}`);
        throw new Error(this.homey.__('errors.not_reachable', { address }));
      }
      manualAddress = address;
      return { mode: 'manual', name: status.DeviceName || address };
    });

    session.setHandler('list_devices', async () => {
      if (manualAddress) {
        const client = new LinkPlayClient({ address: manualAddress });
        const status = await client.getStatusEx();
        return [this._toPairDevice(manualAddress, client, status)];
      }

      const addresses = discoveredAddresses(this.homey);
      this.log(`mDNS/SSDP returned ${addresses.length} address(es)`);

      const probed = await Promise.allSettled(addresses.map(async address => {
        const client = new LinkPlayClient({ address, timeout: 3000 });
        const status = await client.getStatusEx();
        return this._toPairDevice(address, client, status);
      }));
      const devices = probed.filter(r => r.status === 'fulfilled').map(r => r.value);

      // Older firmware often doesn't announce itself: always scan Homey's subnet too
      try {
        const local = await this.homey.cloud.getLocalAddress();
        const found = await scanSubnet(local, { log: this.log.bind(this) });
        devices.push(...found.map(f => this._toPairDevice(f.address, f.client, f.status)));
      } catch (err) {
        this.error('Subnet scan failed', err);
      }

      const seen = new Set();
      return devices.filter(device => {
        if (seen.has(device.data.id)) return false;
        seen.add(device.data.id);
        return true;
      });
    });
  }

  _toPairDevice(address, client, status) {
    const name = String(status.DeviceName || status.GroupName || 'Arylic').trim();
    return {
      name,
      data: { id: deviceIdFromStatus(status) || address },
      settings: {
        address,
        model: modelFromStatus(status) || '-',
        firmware: String(status.firmware || '-'),
        preset_count: String(presetSlotCount(status)),
      },
      store: { scheme: client.scheme || 'http' },
    };
  }

}

module.exports = PresetPlayerDriver;
