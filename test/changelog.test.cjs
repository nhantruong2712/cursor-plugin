'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CHANGELOG_HEADER, formatSection, insertSection, parseCommit, sectionBody } = require('../scripts/changelog.cjs');

const older = '## [1.0.0] - 2026-01-01\n\n### Fixes\n\n- first fix\n';
const newer = '## [1.1.0] - 2026-02-01\n\n### Features\n\n- new thing\n';

test('insertSection starts a changelog with the header', () => {
  assert.equal(insertSection('', older), `${CHANGELOG_HEADER}\n${older}`);
});

test('insertSection puts the new section above the newest one', () => {
  const changelog = insertSection(insertSection('', older), newer);
  assert.ok(changelog.indexOf('[1.1.0]') < changelog.indexOf('[1.0.0]'));
  assert.ok(changelog.startsWith(CHANGELOG_HEADER));
});

test('sectionBody returns one version\'s notes without its heading', () => {
  const changelog = insertSection(insertSection('', older), newer);
  assert.equal(sectionBody(changelog, '1.1.0'), '### Features\n\n- new thing');
  assert.equal(sectionBody(changelog, '1.0.0'), '### Fixes\n\n- first fix');
  assert.equal(sectionBody(changelog, '9.9.9'), null);
});

test('formatSection groups user-facing commits and lists breaking changes once', () => {
  const commits = [
    ['feat(layer): new layer', ''],
    ['fix: a fix', ''],
    ['feat(setup)!: new setup', ''],
    ['perf: faster', 'BREAKING CHANGE: old flag removed'],
    ['docs: words', ''],
    ['not conventional', ''],
  ].map(([subject, body]) => parseCommit(subject, body)).filter(Boolean);
  assert.equal(formatSection('2.0.0', '2026-03-01', commits), [
    '## [2.0.0] - 2026-03-01', '',
    '### Breaking changes', '', '- **setup:** new setup', '- faster', '',
    '### Features', '', '- **layer:** new layer', '',
    '### Fixes', '', '- a fix', '',
  ].join('\n'));
  assert.match(formatSection('2.0.1', '2026-03-02', [parseCommit('docs: words', '')]), /Maintenance only/);
});
