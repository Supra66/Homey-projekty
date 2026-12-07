'use strict';

/**
 * Wallbox cloud status_id -> internal status.
 *
 * car:        true = car connected, false = no car, null = unknown (keep last value)
 * homeyState: value for evcharger_charging_state, null = keep last value
 * charging:   power is flowing to the car
 */
const STATUS_IDS = {
  0: 'offline',
  14: 'error',
  15: 'error',
  161: 'ready',
  162: 'ready',
  163: 'offline',
  164: 'waiting',
  165: 'locked',
  166: 'updating',
  177: 'scheduled',
  178: 'paused',
  179: 'scheduled',
  180: 'waiting_car',
  181: 'waiting_car',
  182: 'paused',
  183: 'queue_power_sharing',
  184: 'queue_power_sharing',
  185: 'queue_power_boost',
  186: 'queue_power_boost',
  187: 'mid_error',
  188: 'mid_error',
  189: 'queue_eco_smart',
  193: 'charging',
  194: 'charging',
  195: 'charging',
  196: 'discharging',
  209: 'locked',
  210: 'locked_car',
};

const STATUS_INFO = {
  ready: { car: false, homeyState: 'plugged_out', charging: false },
  locked: { car: false, homeyState: 'plugged_out', charging: false },
  charging: { car: true, homeyState: 'plugged_in_charging', charging: true },
  discharging: { car: true, homeyState: 'plugged_in_discharging', charging: false },
  paused: { car: true, homeyState: 'plugged_in_paused', charging: false },
  locked_car: { car: true, homeyState: 'plugged_in_paused', charging: false },
  scheduled: { car: true, homeyState: 'plugged_in', charging: false },
  waiting: { car: true, homeyState: 'plugged_in', charging: false },
  waiting_car: { car: true, homeyState: 'plugged_in', charging: false },
  queue_power_sharing: { car: true, homeyState: 'plugged_in', charging: false },
  queue_power_boost: { car: true, homeyState: 'plugged_in', charging: false },
  queue_eco_smart: { car: true, homeyState: 'plugged_in', charging: false },
  mid_error: { car: true, homeyState: 'plugged_in', charging: false },
  // Charger-side states that say nothing about the car
  updating: { car: null, homeyState: null, charging: false },
  error: { car: null, homeyState: null, charging: false },
  offline: { car: null, homeyState: null, charging: false },
  unknown: { car: null, homeyState: null, charging: false },
};

const STATUS_LIST = Object.keys(STATUS_INFO);

/**
 * @param {number|string|null} statusId - status_id from chargers/status
 * @param {number} chargingPowerKw - charging_power from chargers/status
 */
function resolveStatus(statusId, chargingPowerKw) {
  const code = statusId === null || statusId === undefined ? null : Number(statusId);
  let id = code === null ? 'offline' : STATUS_IDS[code];

  // Unknown code (new firmware?): if power is flowing, it is charging
  if (!id) id = Number(chargingPowerKw) > 0 ? 'charging' : 'unknown';

  return { id, code, ...STATUS_INFO[id] };
}

module.exports = { STATUS_IDS, STATUS_INFO, STATUS_LIST, resolveStatus };
