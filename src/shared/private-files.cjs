'use strict';
// Where the plugin keeps its data, and how its private files are read and written.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const MAX_FILE_BYTES = 128 * 1024;

function stateDirectory(platform = process.platform, environment = process.env, home = os.homedir()) {
  if (environment.WORKLOUDER_STATE_DIR) return environment.WORKLOUDER_STATE_DIR;
  if (platform === 'win32') {
    const root = environment.LOCALAPPDATA || environment.APPDATA || home;
    return path.win32.join(root, 'Work Louder', 'Cursor Plugin');
  }
  return path.join(home, 'Library', 'Application Support', 'Work Louder', 'Cursor Plugin');
}

const ownedByAnotherUser = (stat) => process.getuid && stat.uid !== process.getuid();

// Creates the data directory readable only by this user, and refuses one that isn't safe.
async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || ownedByAnotherUser(stat)) throw new Error('Unsafe Work Louder data directory');
  if (process.platform !== 'win32') await fs.chmod(directory, 0o700);
}

async function readPrivateJson(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES || ownedByAnotherUser(stat)) throw new Error('Unsafe Work Louder data file');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

// Writes through a temporary file so readers never see a partial file.
async function atomicJson(file, data) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

module.exports = { stateDirectory, privateDirectory, readPrivateJson, atomicJson };
