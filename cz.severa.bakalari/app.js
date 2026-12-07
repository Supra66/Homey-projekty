'use strict';

const path = require('path');
const Homey = require('homey');
const { kindMatches, splitForSpeech, MAX_LENGTH } = require('./lib/announce');
const { buildPageData } = require('./lib/dashboard');
const DashboardServer = require('./lib/DashboardServer');

const DEFAULT_PORT = 8766;
const RESTART_KEYS = ['dashboard_enabled', 'dashboard_port'];

class BakalariApp extends Homey.App {

  async onInit() {
    this._queue = [];
    this._busy = false;

    this.announcementCard = this.homey.flow.getTriggerCard('announcement');
    this.readoutCard = this.homey.flow.getTriggerCard('readout');
    this.announcementCard.registerRunListener(async (args, state) => kindMatches(args.kind, state.kind));

    this.dashboard = new DashboardServer({
      dir: path.join(__dirname, 'dashboard'),
      getData: () => this.getDashboardData(),
      getConfig: () => this.getRotateConfig(),
      log: (...a) => this.log(...a),
      error: (...a) => this.error(...a),
    });
    this.homey.settings.on('set', (key) => {
      if (RESTART_KEYS.includes(key)) this._applyDashboard().catch((err) => this.error(err.message));
    });
    await this._applyDashboard().catch((err) => this.error('dashboard', err.message));

    this.log('Bakaláři app has been initialized');
  }

  async onUninit() {
    if (this.dashboard) await this.dashboard.stop();
  }

  // ---- announcements -------------------------------------------------------

  /**
   * Fires the app-wide "announcement" trigger. Announcements from all students
   * go through one queue with a pause sized to the sentence, so a speaker
   * finishes one before the next starts.
   */
  announce(tokens, state) {
    // the speaker app reads at most MAX_LENGTH characters per call → longer texts go out in parts
    for (const part of splitForSpeech(tokens.announcement, MAX_LENGTH)) {
      this._queue.push({ card: this.announcementCard, text: part, tokens: { ...tokens, announcement: part }, state });
    }
    if (!this._busy) this._drain();
  }

  /**
   * Fires the "A text to read out is ready" trigger once per part (max.
   * MAX_LENGTH characters each), through the same queue as announcements.
   */
  readOut({ text, student, what }) {
    const parts = splitForSpeech(text, MAX_LENGTH);
    parts.forEach((part, i) => {
      this._queue.push({
        card: this.readoutCard,
        text: part,
        tokens: {
          text: part, student, part: i + 1, parts: parts.length,
        },
        state: { what },
      });
    });
    if (!this._busy) this._drain();
  }

  /** Milliseconds to wait after casting `text` before the next part starts. */
  _speechPause(text) {
    const cps = Math.min(30, Math.max(5, Number(this.homey.settings.get('speech_cps')) || 13));
    return Math.min(60000, 2500 + Math.round((String(text).length * 1000) / cps));
  }

  async _drain() {
    this._busy = true;
    const item = this._queue.shift();
    if (!item) {
      this._busy = false;
      return;
    }
    try {
      await item.card.trigger(item.tokens, item.state);
    } catch (err) {
      this.error('announcement trigger failed:', err.message);
    }
    // sized to the speech (setting "speech_cps", default 13 characters/s) + a short gap,
    // so the next part doesn't cut this one off
    const pause = this._queue.length ? this._speechPause(item.text) : 0;
    this.homey.setTimeout(() => this._drain(), pause);
  }

  // ---- wall / fridge page --------------------------------------------------

  _students() {
    try {
      return this.homey.drivers.getDriver('student').getDevices();
    } catch (err) {
      return [];
    }
  }

  getDashboardData() {
    const now = new Date();
    const students = this._students()
      .map((device) => {
        try {
          return device.getDashboardData(now);
        } catch (err) {
          this.error('dashboard data', err.message);
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.name.localeCompare(b.name, 'cs'));
    return buildPageData({
      students,
      now,
      tz: this.homey.clock.getTimezone(),
      theme: this.homey.settings.get('dashboard_theme') || 'dark',
    });
  }

  /**
   * Pages for /stridani: by default each child on its own page (/?dite=1, /?dite=2 …,
   * sorted by name like on the page) and then the other page (PoGo), 30 s each.
   */
  getRotateConfig() {
    const seconds = Math.min(600, Math.max(10, Number(this.homey.settings.get('rotate_page_seconds')) || 30));
    const layout = this.homey.settings.get('rotate_layout') === 'together' ? 'together' : 'per_student';
    const otherUrl = String(this.homey.settings.get('rotate_url') || '').trim() || null; // null → same host, port 8765 (PoGo)
    const count = this._students().length;
    const pages = layout === 'together' || count < 2
      ? [{ url: '/', seconds }]
      : Array.from({ length: count }, (x, i) => ({ url: `/?dite=${i + 1}`, seconds }));
    pages.push({ url: otherUrl, seconds });
    return {
      layout, seconds, otherUrl, pages,
    };
  }

  /** Restarts the page server with the current settings; calls are serialized. */
  _applyDashboard() {
    this._applyChain = (this._applyChain || Promise.resolve())
      .then(() => this._applyDashboardNow())
      .catch((err) => this.error('dashboard', err.message));
    return this._applyChain;
  }

  async _applyDashboardNow() {
    const enabled = this.homey.settings.get('dashboard_enabled') !== false;
    const port = Math.min(65535, Math.max(1024, Number(this.homey.settings.get('dashboard_port')) || DEFAULT_PORT));
    if (enabled) await this.dashboard.start(port);
    else await this.dashboard.stop();

    let host = 'IP-adresa-Homey';
    try {
      const address = await this.homey.cloud.getLocalAddress();
      host = String(address).split(':')[0] || host;
    } catch (err) {
      this.error('local address', err.message);
    }
    const running = !!this.dashboard.port;
    this.homey.settings.set('status_dashboard', {
      enabled,
      running,
      error: enabled && !running ? (this.dashboard.lastError || 'Server neběží') : null,
      url: running ? `http://${host}:${this.dashboard.port}/` : null,
      rotateUrl: running ? `http://${host}:${this.dashboard.port}/stridani` : null,
      pogoDefault: `http://${host}:8765/`,
    });
  }

}

module.exports = BakalariApp;
