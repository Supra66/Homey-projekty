'use strict';

const Homey = require('homey');

class PanelDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getActionCard('panel_wake').registerRunListener(args => args.device.wake());
    this.homey.flow.getActionCard('panel_sleep').registerRunListener(args => args.device.sleep());
  }

  async onPairListDevices() {
    const app = this.homey.app;
    await app.ready;
    return app.manager.unpairedPlates().map(p => ({
      name: `Panel ${p.node}`,
      data: { id: p.node },
    }));
  }

}

module.exports = PanelDriver;
