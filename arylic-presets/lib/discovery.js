'use strict';

const STRATEGIES = ['linkplay', 'linkplay_ssdp'];

/** Unique IP addresses Homey currently knows from the mDNS and SSDP strategies. */
function discoveredAddresses(homey) {
  const addresses = new Set();
  for (const id of STRATEGIES) {
    try {
      const results = homey.discovery.getStrategy(id).getDiscoveryResults();
      for (const result of Object.values(results || {})) {
        if (result && result.address) addresses.add(result.address);
      }
    } catch (err) {
      // strategy not available
    }
  }
  return [...addresses];
}

module.exports = { discoveredAddresses, STRATEGIES };
