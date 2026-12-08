'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { startServer } = require('../src/helper/server.cjs');
const { atomicJson, privateDirectory, readPrivateJson } = require('../src/shared/private-files.cjs');
const { ensureHelper, request } = require('../src/shared/helper-connection.cjs');
const { STALE_LOCK_MS } = require('../src/shared/lock-files.cjs');
const { VERSION } = require('../src/shared/version.cjs');
process.env.WORKLOUDER_NO_AUTO_AUTHORIZE = '1';
process.env.WORKLOUDER_NO_OPEN = '1';

const directories = [];
after(async () => { for (const directory of directories) await fs.rm(directory, { recursive: true, force: true }); });

async function temp(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'worklouder-recovery-'));
  directories.push(directory);
  await privateDirectory(directory);
  t.after(async () => {
    const runtime = await readPrivateJson(path.join(directory, 'runtime.json')).catch(() => null);
    if (runtime && runtime.pid !== process.pid) {
      try { process.kill(runtime.pid, 'SIGTERM'); } catch {}
      await delay(100);
    }
  });
  return directory;
}

async function age(file, ms) {
  const past = new Date(Date.now() - ms);
  await fs.utimes(file, past, past);
}

// The pid of a process that has already exited.
async function exitedPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid;
}

test('an owner.lock that never became readable is kept while new and replaced once stale', async (t) => {
  const directory = await temp(t), lockFile = path.join(directory, 'owner.lock');
  await fs.writeFile(lockFile, '', { mode: 0o600 });
  await assert.rejects(ensureHelper({ directory, timeout: 300 }), /did not start/);
  assert.equal(await startServer({ directory }), null, 'a new unreadable lock may belong to a starting helper');

  await age(lockFile, STALE_LOCK_MS + 1000);
  const runtime = await ensureHelper({ directory });
  assert.notEqual(runtime.pid, process.pid);
  assert.equal((await request(runtime, '/health')).version, VERSION);
  assert.equal((await readPrivateJson(lockFile)).pid, runtime.pid);
});

test('a recovery.lock left by a stopped helper only blocks recovery while it is new', async (t) => {
  const directory = await temp(t);
  const lockFile = path.join(directory, 'owner.lock'), recoveryFile = path.join(directory, 'recovery.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: await exitedPid(), owner: 'gone' }), { mode: 0o600 });
  await fs.writeFile(recoveryFile, '', { mode: 0o600 });
  assert.equal(await startServer({ directory }), null);

  await age(recoveryFile, STALE_LOCK_MS + 1000);
  const server = await startServer({ directory });
  t.after(() => server?.close());
  assert.ok(server);
  assert.equal((await readPrivateJson(lockFile)).pid, process.pid);
  await assert.rejects(fs.access(recoveryFile));
});

test('an older helper that answers /upgrade slowly or unexpectedly is asked again until it stops', async (t) => {
  const directory = await temp(t), runtimeFile = path.join(directory, 'runtime.json');
  const token = crypto.randomBytes(32).toString('hex');
  const upgrades = [];
  const old = http.createServer((req, res) => {
    const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    // An unparseable version must count as older, not stop ensureHelper.
    if (req.url === '/health') return reply(200, { protocol: 1, pid: process.pid, version: 'not-a-version', busy: false });
    upgrades.push(Date.now());
    if (upgrades.length === 1) return void setTimeout(() => { if (!res.destroyed) reply(200, { stopping: true }); }, 1500);
    if (upgrades.length === 2) return reply(500, { error: 'Something unexpected' });
    reply(200, { stopping: true });
    setImmediate(async () => {
      old.closeAllConnections();
      old.close();
      await fs.unlink(runtimeFile).catch(() => {});
    });
  });
  await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve));
  t.after(() => { old.closeAllConnections(); old.close(); });
  await atomicJson(runtimeFile, { protocol: 1, pid: process.pid, port: old.address().port, token, version: '0.0.1' });

  const runtime = await ensureHelper({ directory, timeout: 8000 });
  assert.equal(upgrades.length, 3);
  assert.notEqual(runtime.pid, process.pid);
  assert.equal((await request(runtime, '/health')).version, VERSION);
});

test('two windows leasing at once on first install open setup once', async (t) => {
  const directory = await temp(t), opened = [];
  const server = await startServer({ directory, openUrl: async (url) => opened.push(url) });
  t.after(() => server.close());
  await Promise.all([
    request(server.runtime, '/lease', { id: crypto.randomUUID(), pid: process.pid }),
    request(server.runtime, '/lease', { id: crypto.randomUUID(), pid: process.pid }),
    request(server.runtime, '/lease', { id: crypto.randomUUID(), pid: process.pid }),
  ]);
  assert.equal(opened.length, 1);
  assert.equal(server.store.data.setupOpened, true);
});
