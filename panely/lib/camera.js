'use strict';

const { forPanel, signature } = require('./picture');

const BOX = { w: 480, h: 424 }; // below the title bar of the camera picture
const FIRST_MIN_MS = 5000; // a picture that comes late still stays this long
const ASK_EVERY_MS = 4000; // Ring makes a new snapshot only on request
const POLL_MS = 900;
const MIN_GAP_MS = 2500; // the panel loads a picture for about a second, don't send them faster

/** "07:12" */
function hhmm(clock) {
  try {
    return clock();
  } catch (e) {
    return '';
  }
}

/**
 * Shows a camera on all panels for a while (the doorbell rings, or a flow asks): every panel
 * wakes, the pictures change a few times, then each panel goes back to what it showed.
 */
class CameraShow {

  constructor({ access, pics, controllers, clock = () => '', log = () => {}, error = () => {}, sleep, secondMs = 1000 }) {
    this.k = secondMs / 1000; // tests run the clock faster
    this.access = access;
    this.pics = pics;
    this.controllers = controllers; // () => [PanelController]
    this.clock = clock;
    this.log = log;
    this.error = error;
    this.sleep = sleep || (ms => new Promise(r => setTimeout(r, ms)));
    this.active = null;
  }

  /**
   * @param {object} o
   * @param {string} o.cameraId  device with a camera picture
   * @param {number} [o.seconds] how long (5..120)
   * @param {string} [o.text]    title over the picture
   * @param {number} [o.frames]  how many pictures in that time (1 = one and keep it)
   * @param {number} [o.priority] a higher one takes over (the doorbell over motion outside)
   */
  async show({ cameraId, seconds = 10, text = 'Někdo zvoní', frames = 3, priority = 1 }) {
    const ms = Math.max(5, Math.min(120, Number(seconds) || 10)) * 1000 * this.k;
    const url = this.access.imageUrl(cameraId, 'camera');
    if (!url) throw new Error('vybraná kamera nemá obrázek');
    const cur = this.active;
    if (cur && priority <= cur.priority) {
      // the same again (rings twice, motion goes on): longer; motion during the doorbell: nothing
      if (priority === cur.priority && cameraId === cur.cameraId) cur.until = Math.max(cur.until, Date.now() + ms);
      return cur.done;
    }
    if (cur) {
      // somebody rings during motion outside: the doorbell's camera takes over, no blink in between
      cur.replaced = true;
      cur.until = 0;
    }
    const n = Math.max(1, Math.min(10, Math.round(Number(frames) || 1)));
    const run = {
      cameraId, url, priority, frames: n, until: Date.now() + ms, pushes: 0,
      gap: Math.max(MIN_GAP_MS * this.k, Math.round(ms / n)),
    };
    this.active = run;
    run.done = this.loop(run, text).catch(err => this.error('Kamera na panelech:', err.message)).finally(async () => {
      if (this.active === run) this.active = null;
      if (!run.replaced) await Promise.all(this.controllers().map(c => c.hideCamera().catch(() => {})));
    });
    return run.done;
  }

  async loop(run, text) {
    const panels = this.controllers();
    await Promise.all(panels.map(c => c.showCamera({ text, time: hhmm(this.clock) }).catch(() => false)));
    // Ring keeps its last snapshot (maybe hours old) until asked for a new one: skip that one
    let stale = null;
    let asked = 0;
    if (this.access.requestSnapshot && /com\.amazon\.ring/.test(this.driverOf(run.cameraId))) {
      stale = await this.access.fetchImage(run.url).then(signature).catch(() => null);
      asked = await this.ask(run);
    }
    let last = null;
    let lastPush = 0;
    while (Date.now() < run.until && this.active === run) {
      const now = Date.now();
      const more = run.pushes < run.frames;
      if (asked && more && now - asked >= ASK_EVERY_MS * this.k) asked = await this.ask(run);
      if (more && (now - lastPush >= run.gap || !run.pushes)) {
        try {
          const buf = await this.access.fetchImage(run.url, { timeoutMs: 5000 });
          const sig = signature(buf);
          if (sig !== stale && sig !== last && this.active === run) {
            const pic = forPanel(buf, BOX.w, BOX.h);
            const address = this.pics.put(pic.bin, 2 * 60 * 1000);
            await Promise.all(this.controllers().map(c => c.cameraImage(address, pic.w, pic.h).catch(() => {})));
            last = sig;
            lastPush = Date.now();
            run.pushes++;
            if (run.pushes === 1) run.until = Math.max(run.until, Date.now() + FIRST_MIN_MS * this.k);
          }
        } catch (err) {
          this.log(`obrázek z kamery: ${err.message}`);
        }
      }
      await this.sleep(Math.max(20, Math.min(POLL_MS * this.k, run.until - Date.now())));
    }
    this.log(`kamera na panelech: ${run.pushes} snímků`);
  }

  async ask(run) {
    try {
      await this.access.requestSnapshot(run.cameraId);
    } catch (err) {
      this.log(`snímek z kamery: ${err.message}`);
    }
    return Date.now();
  }

  driverOf(deviceId) {
    const d = (this.access.devices() || {})[deviceId];
    return d ? String(d.driverId || d.driverUri || '') : '';
  }

  /** Ends the picture on all panels now. */
  stop() {
    if (this.active) this.active.until = 0;
  }
}

module.exports = { CameraShow, BOX };
