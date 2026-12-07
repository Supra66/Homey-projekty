'use strict';

/**
 * Turns the regulator's own energy counter (Wh since the regulator powered up,
 * i.e. "today", because the regulator runs from the PV panels and switches off
 * at night) into an ever-increasing total for Homey Energy (meter_power).
 *
 * Protection against glitches:
 *  - an increase larger than physically possible (max power * elapsed time)
 *    inside one continuous connection is ignored;
 *  - a drop (counter reset) inside one continuous connection is only accepted
 *    after it has been seen in several consecutive samples;
 *  - after a reconnect (markDiscontinuity) the first sample may be lower
 *    (new day) or much higher (Homey was offline) and is accepted as is.
 */
class EnergyCounter {

  constructor(state = {}, { maxPowerW = 4000, confirmDrops = 3 } = {}) {
    this.totalWh = Number.isFinite(state.totalWh) ? state.totalWh : 0;
    this.lastWh = Number.isFinite(state.lastWh) ? state.lastWh : null;
    this.lastAt = null;
    this.maxPowerW = maxPowerW;
    this.confirmDrops = confirmDrops;
    this._dropCount = 0;
    this._discontinuity = true;
  }

  /** Call when the connection was (re)established. */
  markDiscontinuity() {
    this._discontinuity = true;
    this._dropCount = 0;
  }

  /**
   * @param {number} counterWh value of the regulator counter
   * @param {number} now timestamp in ms
   * @returns {number} Wh added to the total by this sample
   */
  update(counterWh, now = Date.now()) {
    if (!Number.isFinite(counterWh) || counterWh < 0) return 0;

    // Very first sample ever: only take it as the baseline.
    if (this.lastWh === null) {
      this.lastWh = counterWh;
      this.lastAt = now;
      this._discontinuity = false;
      return 0;
    }

    let delta = 0;

    if (counterWh >= this.lastWh) {
      const increase = counterWh - this.lastWh;
      if (!this._discontinuity && this.lastAt !== null) {
        const elapsedH = Math.max(now - this.lastAt, 0) / 3600000;
        const plausible = this.maxPowerW * elapsedH + 5; // +5 Wh for rounding
        if (increase > plausible) return 0; // garbled sample, ignore it
      }
      delta = increase;
      this._dropCount = 0;
    } else if (this._discontinuity) {
      // Counter was reset while we were not connected (new day).
      delta = counterWh;
      this._dropCount = 0;
    } else {
      // Counter went down during a continuous connection: confirm first.
      this._dropCount += 1;
      if (this._dropCount < this.confirmDrops) return 0;
      delta = counterWh;
      this._dropCount = 0;
    }

    this.lastWh = counterWh;
    this.lastAt = now;
    this._discontinuity = false;
    this.totalWh += delta;
    return delta;
  }

  get totalKWh() {
    return this.totalWh / 1000;
  }

  toJSON() {
    return { totalWh: this.totalWh, lastWh: this.lastWh };
  }

}

module.exports = EnergyCounter;
