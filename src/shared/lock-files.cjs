'use strict';
// Whether a lock file (owner.lock, recovery.lock) still guards something.
const fs = require('node:fs/promises');
const { readPrivateJson } = require('./private-files.cjs');
const { alive } = require('./processes.cjs');

// Writing a lock takes milliseconds. One that still can't be read after this long was left
// by a process that stopped while writing it.
const STALE_LOCK_MS = 5000;

async function olderThan(file, ms) {
  try {
    return Date.now() - (await fs.lstat(file)).mtimeMs > ms;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

// { state, content }, where state is
//   'free'  — there is no lock,
//   'held'  — its process is running, or it is too new to judge,
//   'stale' — its process exited, or it never became readable.
async function lockState(file) {
  let content;
  try {
    content = await readPrivateJson(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'free', content: null };
    content = null;
  }
  if (Number.isSafeInteger(content?.pid) && content.pid > 0) return { state: alive(content.pid) ? 'held' : 'stale', content };
  return { state: await olderThan(file, STALE_LOCK_MS) ? 'stale' : 'held', content };
}

module.exports = { STALE_LOCK_MS, lockState, olderThan };
