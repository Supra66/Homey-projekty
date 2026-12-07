'use strict';

const Homey = require('homey');

class WallboxPulsarApp extends Homey.App {
  async onInit() {
    this.log(`${this.homey.manifest.id} v${this.homey.manifest.version} started`);
  }
}

module.exports = WallboxPulsarApp;
