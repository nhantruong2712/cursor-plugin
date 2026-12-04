'use strict';
// The shared helper process. One runs per user: it owns the connection to Input and serves
// hooks, MCP servers and the setup page over an authenticated loopback HTTP server.
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { stateDirectory, privateDirectory, atomicJson } = require('../shared/private-files.cjs');
const { VERSION } = require('../shared/version.cjs');
const { Store } = require('./store.cjs');
const { Controller } = require('./controller.cjs');
const { acquireOwnership } = require('./ownership.cjs');
const { openExternal } = require('./open-external.cjs');
const { Leases } = require('./leases.cjs');
const { HttpError, postRoutes } = require('./routes.cjs');

const UI_ASSETS = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript' },
  '/style.css': { file: 'style.css', type: 'text/css' },
};
const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const MAX_BODY_BYTES = 65536;

async function loadAssets() {
  const directory = path.join(__dirname, '../ui');
  const entries = await Promise.all(Object.entries(UI_ASSETS).map(async ([route, { file, type }]) => [route, { type, body: await fs.readFile(path.join(directory, file)) }]));
  return new Map(entries);
}

async function readJsonBody(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error('Request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

// Compares in constant time so the token can't be guessed from response timing.
function hasToken(request, token) {
  const supplied = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function startServer(options = {}) {
  const version = options.version ?? VERSION;
  const directory = options.directory ?? stateDirectory();
  await privateDirectory(directory);
  const runtimeFile = path.join(directory, 'runtime.json');
  const ownership = await acquireOwnership(directory);
  if (!ownership) return null;

  const token = crypto.randomBytes(32).toString('hex');
  const leases = new Leases();
  const idleMs = options.idleMs ?? 90000;
  let controller, server, timer, origin;
  let lastTouch = Date.now(), inflight = 0, closing = false, upgrading = false;

  const deviceBusy = () => !!(controller?.layerWriting || controller?.pairing || controller?.client.state === 'pairing');
  const open = options.openUrl ?? (async (url) => {
    if (process.env.WORKLOUDER_NO_OPEN === '1') return;
    await openExternal(url);
  });
  const openSetup = () => open(`${origin}/#${token}`);

  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    controller?.stop();
    server?.closeAllConnections();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    if (await ownership.holds()) {
      await fs.unlink(runtimeFile).catch(() => {});
      await ownership.release();
    }
  }

  // Exits once no Cursor window holds a lease and nothing has been asked for a while.
  function closeWhenIdle() {
    leases.prune();
    if (!leases.size && !inflight && Date.now() - lastTouch > idleMs) void close();
  }

  try {
    const store = options.store ?? new Store(directory);
    await store.load();
    controller = options.controller ?? new Controller(store, {
      openUrl: open,
      openSetup,
      autoAuthorize: options.autoAuthorize ?? process.env.WORKLOUDER_NO_AUTO_AUTHORIZE !== '1',
    });
    const assets = await loadAssets();
    const routes = postRoutes({
      version, controller, store, leases, deviceBusy, openSetup,
      beginUpgrade: () => {
        upgrading = true;
        // Stop after the reply is sent.
        setImmediate(() => { void close(); });
      },
    });

    server = http.createServer(async (request, response) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
      const json = (code, value) => {
        response.writeHead(code, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      const route = request.url;
      // Rejects pages on other origins and DNS rebinding.
      if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) return json(403, { error: 'Local requests only' });

      const asset = request.method === 'GET' ? assets.get(route) : undefined;
      if (asset) {
        response.writeHead(200, { 'Content-Type': asset.type });
        response.end(asset.body);
        return;
      }
      if (!hasToken(request, token)) return json(401, { error: 'Open setup from Cursor to connect this page' });
      if (upgrading) return json(503, { error: 'The device helper is updating. Reopen setup in a moment.' });

      inflight++;
      lastTouch = Date.now();
      try {
        if (request.method === 'GET' && route === '/health') return json(200, { protocol: 1, pid: process.pid, version, busy: deviceBusy() });
        if (request.method === 'GET' && route === '/state') return json(200, { ...controller.status(true), helperVersion: version });
        if (request.method !== 'POST') return json(404, { error: 'Unknown request' });
        if (!request.headers['content-type']?.startsWith('application/json')) return json(415, { error: 'JSON required' });
        const input = await readJsonBody(request);
        if (!Object.hasOwn(routes, route)) return json(404, { error: 'Unknown request' });
        json(200, await routes[route](input));
      } catch (error) {
        json(error instanceof HttpError ? error.status : 400, { error: error.message });
      } finally {
        inflight--;
      }
    });
    server.requestTimeout = 150000;
    server.headersTimeout = 10000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const { port } = server.address();
    origin = `http://127.0.0.1:${port}`;
    const runtime = { protocol: 1, pid: process.pid, port, token, version };
    await atomicJson(runtimeFile, runtime);
    void controller.start().catch((error) => controller.fault(error));
    timer = setInterval(closeWhenIdle, Math.min(10000, idleMs));
    timer.unref();
    return { runtime, controller, store, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (require.main === module) {
  startServer().then((server) => {
    if (!server) return;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void server.close(); });
  }).catch(() => {
    process.stderr.write('Work Louder helper could not start. Check its saved data directory and restart Cursor.\n');
    process.exitCode = 1;
  });
}

module.exports = { startServer };
