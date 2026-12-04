'use strict';
// Builds CHANGELOG.md sections from Conventional Commits and reads them back as release notes.
//
//   node scripts/changelog.cjs notes 1.3.0   prints the 1.3.0 section, used for the GitHub release
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHANGELOG_PATH = path.resolve(__dirname, '../CHANGELOG.md');
const CHANGELOG_HEADER = '# Changelog\n\nAll notable changes to this plugin. Versions follow [Semantic Versioning](https://semver.org/).\n';

// Commit types that appear in the changelog, in the order their headings are listed.
// Other types (docs, test, refactor, chore, ci, build, style) are left out.
const SECTIONS = [
  { heading: 'Breaking changes', matches: (commit) => commit.breaking },
  { heading: 'Features', matches: (commit) => commit.type === 'feat' },
  { heading: 'Fixes', matches: (commit) => commit.type === 'fix' },
  { heading: 'Performance', matches: (commit) => commit.type === 'perf' },
];

const CONVENTIONAL_SUBJECT = /^(?<type>\w+)(?:\((?<scope>[^)]+)\))?(?<bang>!)?: (?<description>.+)$/;

function git(...args) {
  return execFileSync('git', args, { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' }).trim();
}

// The newest v* tag reachable from HEAD, or null when nothing has been tagged yet.
function latestTag() {
  try {
    return git('describe', '--tags', '--abbrev=0', '--match', 'v*');
  } catch {
    return null;
  }
}

function parseCommit(subject, body) {
  const match = CONVENTIONAL_SUBJECT.exec(subject);
  if (!match) return null;
  const { type, scope, bang, description } = match.groups;
  const breaking = Boolean(bang) || /^BREAKING[ -]CHANGE:/m.test(body);
  return { type, scope, description, breaking };
}

// Conventional commits in fromRef..toRef, oldest first, without merges.
function commitsBetween(fromRef, toRef) {
  const range = fromRef ? `${fromRef}..${toRef}` : toRef;
  const log = git('log', '--reverse', '--no-merges', '--format=%s%x1f%b%x1e', range);
  return log
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject, body = ''] = entry.split('\x1f');
      return parseCommit(subject, body);
    })
    .filter(Boolean);
}

// A breaking feat or fix is listed under Breaking changes only, not again under its type.
function belongsUnder(section, commit) {
  if (!section.matches(commit)) return false;
  return section.heading === 'Breaking changes' || !commit.breaking;
}

function formatEntry(commit) {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  return `- ${scope}${commit.description}`;
}

// A "## [version] - date" section listing the given commits.
function formatSection(version, date, commits) {
  const lines = [`## [${version}] - ${date}`];
  for (const section of SECTIONS) {
    const entries = commits.filter((commit) => belongsUnder(section, commit));
    if (entries.length === 0) continue;
    lines.push('', `### ${section.heading}`, '', ...entries.map(formatEntry));
  }
  if (lines.length === 1) lines.push('', 'Maintenance only; no user-facing changes.');
  return `${lines.join('\n')}\n`;
}

// A section listing the commits in fromRef..toRef.
function buildSection(version, { fromRef, toRef = 'HEAD', date }) {
  return formatSection(version, date, commitsBetween(fromRef, toRef));
}

// Adds a section above the newest one, creating CHANGELOG.md content when there is none.
function insertSection(changelog, section) {
  const existing = changelog || CHANGELOG_HEADER;
  const firstSection = existing.indexOf('\n## ');
  if (firstSection === -1) return `${existing.trimEnd()}\n\n${section}`;
  return `${existing.slice(0, firstSection + 1)}${section}\n${existing.slice(firstSection + 1)}`;
}

// The body of one version's section, without its heading.
function sectionBody(changelog, version) {
  const start = changelog.indexOf(`## [${version}]`);
  if (start === -1) return null;
  const bodyStart = changelog.indexOf('\n', start) + 1;
  const next = changelog.indexOf('\n## ', bodyStart);
  return changelog.slice(bodyStart, next === -1 ? changelog.length : next).trim();
}

module.exports = { CHANGELOG_PATH, CHANGELOG_HEADER, git, latestTag, parseCommit, formatSection, buildSection, insertSection, sectionBody };

if (require.main === module) {
  const [command, version] = process.argv.slice(2);
  if (command !== 'notes' || !version) {
    console.error('Usage: node scripts/changelog.cjs notes <version>');
    process.exit(1);
  }
  const body = sectionBody(fs.readFileSync(CHANGELOG_PATH, 'utf8'), version);
  if (!body) {
    console.error(`CHANGELOG.md has no notes for ${version}.`);
    process.exit(1);
  }
  console.log(body);
}
