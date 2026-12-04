'use strict';
// Each MCP server (one per Cursor window) renews a lease every 10 seconds. The helper stays
// running while any lease is current.
const { alive } = require('../shared/processes.cjs');

class Leases {
  constructor(maxAgeMs = 45000) {
    this.items = new Map();
    this.maxAgeMs = maxAgeMs;
  }

  renew(id, pid) { this.items.set(id, { pid, at: Date.now() }); }

  delete(id) { this.items.delete(id); }

  // Drops leases that weren't renewed in time or whose process exited.
  prune(now = Date.now()) {
    for (const [id, lease] of this.items) {
      if (now - lease.at > this.maxAgeMs || !alive(lease.pid)) this.items.delete(id);
    }
  }

  get size() { return this.items.size; }
}

module.exports = { Leases };
