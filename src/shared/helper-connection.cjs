'use strict';
// How hooks and MCP servers find, start, upgrade and talk to the shared helper.
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { stateDirectory, privateDirectory, readPrivateJson } = require('./private-files.cjs');
const { alive } = require('./processes.cjs');
const { VERSION, compareVersions } = require('./version.cjs');

const PLUGIN_ROOT = path.resolve(__dirname, '../..');
const HELPER_SCRIPT = path.join(PLUGIN_ROOT, 'src/helper/server.cjs');
const MAX_RESPONSE_LENGTH = 262144;
const DISCONNECTED = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'];

// runtime.json as written by the helper: where it listens and the token it accepts.
function validRuntime(runtime) {
  return runtime?.protocol === 1
    && Number.isSafeInteger(runtime.port) && runtime.port >= 1 && runtime.port <= 65535
    && /^[a-f0-9]{64}$/.test(runtime.token);
}

// Sends GET (no data) or POST (JSON data) to the helper and resolves with its JSON reply.
function request(runtime, route, data, timeout = 2000) {
  if (!validRuntime(runtime)) return Promise.reject(new Error('Invalid Work Louder helper connection'));
  return new Promise((resolve, reject) => {
    const text = data === undefined ? null : JSON.stringify(data);
    const headers = { Authorization: `Bearer ${runtime.token}` };
    if (text !== null) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    const req = http.request({ hostname: '127.0.0.1', port: runtime.port, path: route, method: text === null ? 'GET' : 'POST', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_RESPONSE_LENGTH) req.destroy(new Error('Work Louder response is too large'));
      });
      res.on('end', () => {
        try {
          const value = JSON.parse(body);
          if (res.statusCode !== 200) throw Object.assign(new Error(value.error ?? 'Work Louder request failed'), { statusCode: res.statusCode });
          resolve(value);
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('Work Louder helper did not respond'), { code: 'ETIMEDOUT' })), timeout);
    req.once('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(text);
  });
}

// The running helper and its /health reply, or null when none answers for runtime.json.
async function runningHelper(runtimeFile) {
  try {
    const runtime = await readPrivateJson(runtimeFile);
    const health = await request(runtime, '/health', undefined, 300);
    const sameProcess = health.protocol === 1 && Number.isSafeInteger(runtime.pid) && runtime.pid > 0 && health.pid === runtime.pid;
    return sameProcess ? { runtime, health } : null;
  } catch {
    return null;
  }
}

// True when a helper still holds the owner lock. A lock that can't be read counts as held,
// so a starting helper is never raced.
async function lockHeld(lockFile) {
  let owner;
  try {
    owner = await readPrivateJson(lockFile);
  } catch (error) {
    owner = error.code === 'ENOENT' ? null : {};
  }
  if (!owner) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return true;
  return alive(owner.pid);
}

function launchHelper(directory, onError) {
  const child = spawn(process.execPath, [HELPER_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    cwd: PLUGIN_ROOT,
    env: { ...process.env, WORKLOUDER_STATE_DIR: directory, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
  });
  child.once('error', onError);
  child.unref();
}

// Asks an older helper to stop so this version can replace it. Returns 'stopping' or 'busy'.
async function retire(runtime) {
  try {
    const result = await request(runtime, '/upgrade', { version: VERSION }, 1000);
    if (result.stopping !== true) throw new Error('Work Louder did not confirm its helper update');
    return 'stopping';
  } catch (error) {
    if (error.statusCode === 409) return 'busy';
    if (DISCONNECTED.includes(error.code)) return 'stopping';
    throw error;
  }
}

// Returns the runtime of a helper at least as new as this plugin, starting one when none runs
// and replacing an older one once it isn't pairing or writing a layer.
async function ensureHelper(options = {}) {
  const directory = options.directory ?? stateDirectory();
  await privateDirectory(directory);
  const runtimeFile = path.join(directory, 'runtime.json');
  const lockFile = path.join(directory, 'owner.lock');
  const deadline = Date.now() + (options.timeout ?? 6000);
  const stopping = new Set();
  let launched = false, launchError, busy = false;

  while (Date.now() < deadline) {
    if (launchError) throw new Error('Work Louder could not start its included helper');
    const current = await runningHelper(runtimeFile);
    if (current) {
      const { runtime, health } = current;
      // Older Cursor windows may attach to a newer compatible helper, never downgrade it.
      if (health.version && compareVersions(health.version, VERSION) >= 0) return runtime;
      if (!stopping.has(runtime.pid)) {
        busy = !!health.busy;
        if (!busy) {
          if (await retire(runtime) === 'busy') busy = true;
          else stopping.add(runtime.pid);
        }
      }
    } else if (!launched && !await lockHeld(lockFile)) {
      launchHelper(directory, (error) => { launchError = error; });
      launched = true;
    }
    await delay(50);
  }
  if (busy) throw new Error('Work Louder is finishing pairing or a layer write. The helper update will retry when it finishes.');
  throw new Error('Work Louder helper did not start. Restart Cursor, then run /worklouder-setup.');
}

module.exports = { request, ensureHelper };
