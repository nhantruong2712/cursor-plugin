'use strict';
// The owner lock (owner.lock) that lets only one helper serve a data directory.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { readPrivateJson } = require('../shared/private-files.cjs');
const { alive } = require('../shared/processes.cjs');

// Takes the lock, or returns null when a live helper holds it. A lock left by a helper that
// exited is replaced, guarded by recovery.lock so two starting helpers can't both replace it.
async function acquireOwnership(directory) {
  const lockFile = path.join(directory, 'owner.lock');
  const recoveryFile = path.join(directory, 'recovery.lock');
  const owner = crypto.randomUUID();
  const readLock = () => readPrivateJson(lockFile).catch(() => null);

  async function acquire() {
    try {
      await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, owner }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const previous = await readLock();
    // A partially written or unreadable lock must never be stolen from a live helper.
    if (!previous || alive(previous.pid)) return false;
    let recovery;
    try {
      recovery = await fs.open(recoveryFile, 'wx', 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    try {
      const current = await readLock();
      if (current?.owner !== previous.owner || alive(current.pid)) return false;
      await fs.unlink(lockFile);
      return await acquire();
    } finally {
      await recovery.close();
      await fs.unlink(recoveryFile).catch(() => {});
    }
  }

  if (!await acquire()) return null;
  return {
    // True while the lock still names this helper.
    holds: async () => (await readLock())?.owner === owner,
    release: () => fs.unlink(lockFile).catch(() => {}),
  };
}

module.exports = { acquireOwnership };
