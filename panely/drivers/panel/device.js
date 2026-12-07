'use strict';

const Homey = require('homey');

class PanelDevice extends Homey.Device {

  async onInit() {
    this.node = this.getData().id;
    this.registerCapabilityListener('onoff', async value => {
      const c = this.controller();
      if (c) await c.setBacklight({ state: value });
    });
    // the screen's brightness: kept in the panel's settings (Jas obrazovky), the saver has its own
    this.registerCapabilityListener('dim', async value => {
      const m = this.homey.app.manager;
      if (m) await m.setBrightness(this.node, Math.round(value * 100));
      if (this.getCapabilityValue('onoff') === false) await this.setCapabilityValue('onoff', true).catch(() => {});
    });
    await this.homey.app.ready;
    await this.homey.app.manager.attachDevice(this.node, this);
  }

  controller() {
    return this.homey.app.manager ? this.homey.app.manager.controller(this.node) : null;
  }

  /** Flow cards "Wake the panel" / "Put the panel to sleep". */
  async wake() {
    const c = this.controller();
    if (!c || !(await c.wake())) throw new Error('Panel je offline');
  }

  async sleep() {
    const c = this.controller();
    if (!c || !(await c.sleep())) throw new Error('Panel je offline');
  }

  /** Called by the manager when the panel connects or disconnects. */
  onPanelOnline(online) {
    if (online) this.setAvailable().catch(this.error);
    else this.setUnavailable('Panel je offline').catch(this.error);
  }

  /** The panel reported its backlight, e.g. {"state":"on","brightness":255}. */
  onBacklight(state) {
    if (!state) return;
    if (state.state !== undefined) {
      const on = ['on', 'true', '1', true, 1].includes(typeof state.state === 'string' ? state.state.toLowerCase() : state.state);
      this.setCapabilityValue('onoff', on).catch(this.error);
    }
    if (state.brightness !== undefined) {
      const dim = Math.max(0.01, Math.min(1, Number(state.brightness) / 255));
      if (!Number.isNaN(dim)) this.setCapabilityValue('dim', Math.round(dim * 100) / 100).catch(this.error);
    }
  }

  async onDeleted() {
    if (this.homey.app.manager) this.homey.app.manager.detachDevice(this.node);
  }

  async onUninit() {
    if (this.homey.app.manager) this.homey.app.manager.detachDevice(this.node);
  }

}

module.exports = PanelDevice;
