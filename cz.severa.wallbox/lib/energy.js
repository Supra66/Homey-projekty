'use strict';

/**
 * Wallbox only reports energy of the current session (added_energy, kWh),
 * which resets when a new session starts. Homey Energy needs a meter that
 * only goes up, so we add the session increments to our own total.
 *
 * @param {number} total       - cumulative kWh so far
 * @param {number|null} lastSession - session kWh at the previous poll (null = first poll)
 * @param {number} session     - session kWh now
 * @returns {{total: number, lastSession: number}}
 */
function accumulate(total, lastSession, session) {
  const t = Number(total) || 0;
  const s = Math.max(0, Number(session) || 0);

  if (lastSession === null || lastSession === undefined) {
    // First reading: only take the baseline, do not count energy we did not see
    return { total: t, lastSession: s };
  }

  const last = Number(lastSession) || 0;
  let added = 0;
  if (s >= last) added = s - last; // same session, energy went up
  else added = s; // new session started from zero

  return { total: Math.round((t + added) * 1000) / 1000, lastSession: s };
}

module.exports = { accumulate };
