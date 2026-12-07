'use strict';

const Homey = require('homey');
const { PanelBroker } = require('./lib/broker');
const { HomeyAccess } = require('./lib/homey-access');
const { PanelManager } = require('./lib/manager');
const { PicServer } = require('./lib/picserver');
const { WeatherService } = require('./lib/weather');
const { castKind } = require('./lib/model');

class PanelyApp extends Homey.App {

  async onInit() {
    // the last lines of the log stay readable (GET /log) for finding out what went wrong
    this.logLines = [];
    const remember = (level, a) => {
      const text = a.map(x => (x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(`${new Date().toISOString()} ${level} ${text}`.slice(0, 500));
      if (this.logLines.length > 300) this.logLines.shift();
    };
    const log = (...a) => {
      remember('I', a);
      this.log(...a);
    };
    const error = (...a) => {
      remember('E', a);
      this.error(...a);
    };
    this.broker = new PanelBroker({ log, error });
    this.access = new HomeyAccess({ homey: this.homey, log, error });
    let timezone;
    try {
      timezone = this.homey.clock.getTimezone();
    } catch (e) { /* use the system zone */ }
    this.manager = new PanelManager({
      broker: this.broker,
      access: this.access,
      store: this.homey.settings,
      timezone,
      log,
      error,
      onButton: info => this.buttonPressed(info),
      onProblem: info => this.panelProblem(info),
      pics: new PicServer({ log, error }),
      picHost: async () => String(await this.homey.cloud.getLocalAddress()).split(':')[0],
      weatherService: new WeatherService({
        log,
        error,
        location: async () => ({ lat: this.homey.geolocation.getLatitude(), lon: this.homey.geolocation.getLongitude() }),
      }),
    });
    this.onCrash = err => {
      const text = err && err.stack ? err.stack : String(err);
      error('Neočekávaná chyba:', text);
      try {
        this.homey.settings.set('lastError', { at: new Date().toISOString(), text: text.slice(0, 2000) });
      } catch (e) { /* settings not ready */ }
    };
    process.on('uncaughtException', this.onCrash);
    process.on('unhandledRejection', this.onCrash);
    this.registerFlowCards();
    this.ready = this.startUp();
    await this.ready;
  }

  async startUp() {
    try {
      await this.access.init();
    } catch (err) {
      this.error('Přístup k zařízením Homey selhal:', err.message);
    }
    await this.manager.start();
    this.log('Nástěnné panely běží');
  }

  registerFlowCards() {
    this.buttonCard = this.homey.flow.getTriggerCard('button_pressed');
    this.buttonCard.registerRunListener(async (args, state) => !!args.button && args.button.id === state.id);
    this.buttonCard.registerArgumentAutocompleteListener('button', async query => {
      const q = String(query || '').toLocaleLowerCase('cs');
      return this.manager.buttonList()
        .filter(b => !q || b.name.toLocaleLowerCase('cs').includes(q) || b.description.toLocaleLowerCase('cs').includes(q))
        .map(({ id, name, description }) => ({ id, name, description }));
    });

    // a station for an Echo / Google speaker: a flow plays it (an app may not run other apps' cards)
    this.radioCard = this.homey.flow.getTriggerCard('radio_on_speaker');
    this.radioCard.registerRunListener(async (args, state) => !!args.speaker && args.speaker.id === state.speakerId);
    this.radioCard.registerArgumentAutocompleteListener('speaker', async query => {
      const q = String(query || '').toLocaleLowerCase('cs');
      return Object.values(this.access.devices())
        .filter(d => castKind(d) && (!q || String(d.name).toLocaleLowerCase('cs').includes(q)))
        .map(d => ({ id: d.id, name: d.name, description: castKind(d) === 'echo' ? 'Echo' : 'Google' }));
    });
    this.access.onCast = async ({ speakerId, kind, station, search, url, panel }) => {
      // Google gets the stream through Homey: some radio servers it cannot play directly
      const address = kind === 'google' ? this.manager.streamUrl(url) : url;
      await this.radioCard.trigger({ station, search, url: address || '', panel }, { speakerId });
    };

    const camCard = this.homey.flow.getActionCard('show_camera');
    camCard.registerRunListener(async args => {
      if (!args.camera || !args.camera.id) throw new Error('Vyber kameru');
      await this.manager.showCamera({ cameraId: args.camera.id, seconds: args.seconds || 10, text: (args.text || '').trim() || args.camera.name });
      return true;
    });
    camCard.registerArgumentAutocompleteListener('camera', async query => {
      const q = String(query || '').toLocaleLowerCase('cs');
      return this.manager.cameraList().cams
        .filter(c => !q || c.name.toLocaleLowerCase('cs').includes(q))
        .map(c => ({ id: c.id, name: c.name, description: c.zone }));
    });
  }

  /** A panel froze or went offline (state 'problem'), or works again (state 'ok'). */
  async panelProblem({ panel, problem, state }) {
    const card = this.homey.flow.getTriggerCard(state === 'ok' ? 'panel_ok' : 'panel_problem');
    await card.trigger({ panel, problem });
  }

  async buttonPressed({ id, name, panel }) {
    this.log(`Tlačítko ${name} (${panel})`);
    await this.buttonCard.trigger({ button: name, panel }, { id });
  }

  async onUninit() {
    process.removeListener('uncaughtException', this.onCrash);
    process.removeListener('unhandledRejection', this.onCrash);
    if (this.manager) await this.manager.stop();
    if (this.access) this.access.close();
  }

}

module.exports = PanelyApp;
