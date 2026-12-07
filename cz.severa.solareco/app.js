'use strict';

const Homey = require('homey');

class SolarEcoApp extends Homey.App {

  async onInit() {
    this.log('SolarEco app started');
  }

}

module.exports = SolarEcoApp;
