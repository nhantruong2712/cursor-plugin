'use strict';
// Opens agent links and the setup page with the operating system.
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
// The helper runs Cursor as Node.js; programs it opens must not inherit that.
const RUNTIME_VARIABLES = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_REPL_EXTERNAL_MODULE'];

async function openExternal(url, platform = process.platform, execute = runFile, inheritedEnvironment = process.env, runtimeExecutable = process.execPath) {
  const environment = { ...inheritedEnvironment };
  for (const name of RUNTIME_VARIABLES) delete environment[name];

  if (platform === 'darwin') return execute('/usr/bin/open', [url], { timeout: 10000, env: environment });
  if (platform !== 'win32') throw new Error('Opening Cursor is currently supported on macOS and Windows');

  const runningInCursor = path.win32.basename(runtimeExecutable).toLowerCase() === 'cursor.exe';
  if (url.startsWith('cursor://') && runningInCursor) {
    return execute(runtimeExecutable, ['--open-url', '--', url], { timeout: 10000, windowsHide: true, env: environment });
  }
  // The URL goes through the environment so PowerShell never parses it as code.
  return execute('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '$url = $env:WORKLOUDER_OPEN_URL; Remove-Item Env:WORKLOUDER_OPEN_URL; Start-Process -FilePath $url -ErrorAction Stop',
  ], { timeout: 10000, windowsHide: true, env: { ...environment, WORKLOUDER_OPEN_URL: url } });
}

module.exports = { openExternal };
