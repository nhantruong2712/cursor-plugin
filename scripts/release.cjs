'use strict';
// Prepares a release: bumps the version everywhere it is recorded, adds a CHANGELOG.md section
// from the Conventional Commits since the last tag, runs the checks and commits the result.
//
//   npm run release -- <patch|minor|major|X.Y.Z> [--dry-run]
//
// The tag is not created here. Merge the release commit to main and the release workflow tags
// vX.Y.Z and publishes the GitHub release with this version's changelog section and packages.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CHANGELOG_PATH, buildSection, git, insertSection, latestTag } = require('./changelog.cjs');

const root = path.resolve(__dirname, '..');
const VERSION_FILES = {
  package: path.join(root, 'package.json'),
  lock: path.join(root, 'package-lock.json'),
  plugin: path.join(root, '.cursor-plugin/plugin.json'),
};
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseVersion(version) {
  const match = SEMVER.exec(version);
  if (!match) fail(`"${version}" is not a version like 1.2.3.`);
  return match.slice(1).map(Number);
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate), b = parseVersion(current);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

function nextVersion(current, bump) {
  const [major, minor, patch] = parseVersion(current);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  return bump;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const toJsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

// The new text of every version file, keyed by path. Nothing is written here.
function versionFileContents(version) {
  const pkg = readJson(VERSION_FILES.package);
  pkg.version = version;

  const lock = readJson(VERSION_FILES.lock);
  lock.version = version;
  lock.packages[''].version = version;

  // plugin.json is hand-formatted, so only its version line changes.
  const pluginText = fs.readFileSync(VERSION_FILES.plugin, 'utf8');
  const versionLine = /("version"\s*:\s*")\d+\.\d+\.\d+(")/;
  if (!versionLine.test(pluginText)) fail('.cursor-plugin/plugin.json has no version to update.');

  return new Map([
    [VERSION_FILES.package, toJsonText(pkg)],
    [VERSION_FILES.lock, toJsonText(lock)],
    [VERSION_FILES.plugin, pluginText.replace(versionLine, `$1${version}$2`)],
  ]);
}

// File text before the release, or null when the file does not exist yet.
function readIfPresent(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Puts every file back the way it was before the release started.
function restore(originals) {
  for (const [file, text] of originals) {
    if (text === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, text);
  }
}

function run(command, args) {
  execFileSync(command, args, { cwd: root, stdio: 'inherit' });
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const bump = args.find((arg) => !arg.startsWith('--'));
  if (!bump) fail('Usage: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run]');

  const current = readJson(VERSION_FILES.package).version;
  const version = nextVersion(current, bump);
  const tag = `v${version}`;
  if (!isNewer(version, current)) fail(`${version} is not newer than the current version ${current}.`);
  if (git('tag', '--list', tag) !== '') fail(`Tag ${tag} already exists.`);

  const previousTag = latestTag();
  const date = new Date().toISOString().slice(0, 10);
  const section = buildSection(version, { fromRef: previousTag, date });

  if (dryRun) {
    console.log(`Would release ${current} -> ${version} (changes since ${previousTag ?? 'the first commit'}):\n`);
    console.log(section);
    return;
  }

  if (git('status', '--porcelain') !== '') fail('Commit or stash your changes before releasing.');

  const changes = versionFileContents(version);
  changes.set(CHANGELOG_PATH, insertSection(readIfPresent(CHANGELOG_PATH) ?? '', section));

  const originals = new Map();
  for (const file of changes.keys()) originals.set(file, readIfPresent(file));

  try {
    for (const [file, text] of changes) fs.writeFileSync(file, text);
    run('npm', ['run', 'check']);
    run('npm', ['test']);
    run('git', ['add', '--', ...changes.keys()]);
    run('git', ['commit', '--quiet', '-m', `chore(release): ${tag}`]);
  } catch (error) {
    run('git', ['reset', '--quiet', '--', ...changes.keys()]);
    restore(originals);
    fail(`Release stopped and the files were restored: ${error.message}`);
  }

  console.log(`
Committed chore(release): ${tag}. Review CHANGELOG.md, then push this branch and merge it to main.
The release workflow tags ${tag} and publishes the GitHub release once it lands on main.`);
}

main();
