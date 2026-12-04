'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { notesFor } = require('../scripts/release-notes');

const root = path.join(__dirname, '..');
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const pkg = require('../package.json');

test('release notes: the current version has a dated changelog section', () => {
  const notes = notesFor(`v${pkg.version}`, changelog, pkg.version);
  assert.ok(notes.includes('### Added'));
  assert.ok(!/^## /m.test(notes), 'only this version, no other section');
  assert.ok(!/^\[[^\]]+\]: /m.test(notes), 'no link definitions');
  assert.ok(changelog.includes(`[${pkg.version}]: https://github.com/`), 'a link for the version');
  assert.ok(/^## \[Unreleased\]$/m.test(changelog), 'an Unreleased section, as Keep a Changelog asks');
});

test('release notes: refuses bad tags, a version mismatch and a missing section', () => {
  const cl = '# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - 2026-01-02\n\n### Fixed\n- A.\n\n## [1.1.0] - 2025-12-01\n\n### Added\n- B.\n\n[1.2.0]: https://x/1.2.0\n';
  assert.strictEqual(notesFor('v1.2.0', cl, '1.2.0'), '### Fixed\n- A.\n');
  assert.strictEqual(notesFor('v1.1.0', cl, null), '### Added\n- B.\n');
  assert.throws(() => notesFor('1.2.0', cl, '1.2.0'), /not a version tag/);
  assert.throws(() => notesFor('v1.2', cl, null), /not a version tag/);
  assert.throws(() => notesFor('v01.2.0', cl, null), /not a version tag/);
  assert.throws(() => notesFor('v1.2.0', cl, '1.3.0'), /package.json says 1.3.0/);
  assert.throws(() => notesFor('v1.0.0', cl, null), /no "## \[1.0.0\]/);
  assert.throws(() => notesFor('v1.3.0', '## [1.3.0]\n- undated\n', null), /no "## \[1.3.0\]/, 'a section needs its date');
  assert.throws(() => notesFor('v2.0.0', '## [2.0.0] - 2026-02-02\n\n## [1.0.0] - 2026-01-01\n- x\n', null), /empty/);
  assert.strictEqual(notesFor('v2.0.0-rc.1', '## [2.0.0-rc.1] - 2026-02-02\n- y\n', null), '- y\n', 'pre-releases');
});
