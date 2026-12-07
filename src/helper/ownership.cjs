'use strict';
// The owner lock (owner.lock) that lets only one helper serve a data directory.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { readPrivateJson } = require('../shared/private-files.cjs');
const { STALE_LOCK_MS, lockState, olderThan } = require('../shared/lock-files.cjs');

// Takes recovery.lock, which lets only one starting helper replace a stale owner.lock.
// A recovery.lock left by a helper that stopped mid-recovery is removed once it is stale.
async function openRecoveryLock(recoveryFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fs.open(recoveryFile, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt > 0 || !await olderThan(recoveryFile, STALE_LOCK_MS)) return null;
      await fs.unlink(recoveryFile).catch(() => {});
    }
  }
  return null;
}

// Takes the lock, or returns null when a live or starting helper holds it. A lock left by a
// helper that exited, or one that never became readable, is replaced.
async function acquireOwnership(directory) {
  const lockFile = path.join(directory, 'owner.lock');
  const recoveryFile = path.join(directory, 'recovery.lock');
  const owner = crypto.randomUUID();

  async function acquire(replaced = false) {
    try {
      await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, owner }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (replaced) return false;
    const previous = await lockState(lockFile);
    if (previous.state !== 'stale') return previous.state === 'free' && acquire(true);
    const recovery = await openRecoveryLock(recoveryFile);
    if (!recovery) return false;
    try {
      // Another helper may have replaced the lock since it was read.
      const current = await lockState(lockFile);
      if (current.state !== 'stale' || current.content?.owner !== previous.content?.owner) return false;
      await fs.unlink(lockFile);
      return await acquire(true);
    } finally {
      await recovery.close();
      await fs.unlink(recoveryFile).catch(() => {});
    }
  }

  if (!await acquire()) return null;
  return {
    // True while the lock still names this helper.
    holds: async () => (await readPrivateJson(lockFile).catch(() => null))?.owner === owner,
    release: () => fs.unlink(lockFile).catch(() => {}),
  };
}

module.exports = { acquireOwnership };
