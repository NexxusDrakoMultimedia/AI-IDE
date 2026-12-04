#!/usr/bin/env node
'use strict';
// Release notes for a tag, from CHANGELOG.md (Keep a Changelog).
//
//   node scripts/release-notes.js v0.1.0 [out.md]
//
// Fails when the tag is not a Semantic Versioning version with a leading "v", when it does not
// match package.json's version, or when CHANGELOG.md has no dated section for it, so a release
// can never go out without its changelog entry.

const fs = require('fs');
const path = require('path');

// semver.org's regular expression for a version, with the tag's leading "v".
const SEMVER = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function notesFor(tag, changelog, pkgVersion) {
  if (!SEMVER.test(tag)) throw new Error(`${tag} is not a version tag such as v1.2.3`);
  const version = tag.slice(1);
  if (pkgVersion != null && pkgVersion !== version) throw new Error(`The tag is ${tag} but package.json says ${pkgVersion}`);
  const lines = String(changelog).replace(/\r\n/g, '\n').split('\n');
  const esc = version.replace(/[.+]/g, '\\$&');
  const start = lines.findIndex((l) => new RegExp(`^## \\[${esc}\\] - \\d{4}-\\d{2}-\\d{2}\\s*$`).test(l));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
  let end = lines.findIndex((l, i) => i > start && (/^## /.test(l) || /^\[[^\]]+\]: /.test(l)));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end).join('\n').trim();
  if (!body) throw new Error(`The CHANGELOG.md section for ${version} is empty`);
  return `${body}\n`;
}

if (require.main === module) {
  const [tag, out] = process.argv.slice(2);
  try {
    if (!tag) throw new Error('Usage: node scripts/release-notes.js <tag> [out.md]');
    const root = path.join(__dirname, '..');
    const notes = notesFor(tag, fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), require(path.join(root, 'package.json')).version);
    if (out) fs.writeFileSync(out, notes);
    else process.stdout.write(notes);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

module.exports = { notesFor, SEMVER };
