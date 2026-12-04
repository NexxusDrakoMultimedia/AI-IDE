'use strict';
// Folder browsing for the New chat dialog: folder names only (never file contents), inside
// your home folder unless “Browse outside home” is on.

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
};
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// { path, parent, home, dirs: [{ name, git }], limited }
function list(p, { hidden = false, home = os.homedir() } = {}) {
  const homeReal = real(home) || home;
  const anywhere = !!config.get('browseAnywhere');
  const want = path.resolve(p ? String(p) : home);
  const at = real(want);
  if (!at) throw new Error('That folder does not exist');
  if (!fs.statSync(at).isDirectory()) throw new Error('That is not a folder');
  if (!anywhere && !inside(at, homeReal)) {
    const e = new Error('Browsing is limited to your home folder. Turn on “Browse outside home” in Settings → Workspace to go further.');
    e.status = 403;
    throw e;
  }
  let entries;
  try {
    entries = fs.readdirSync(at, { withFileTypes: true });
  } catch (e) {
    throw new Error(`Cannot read that folder: ${e.code || e.message}`);
  }
  const dirs = entries
    .filter((d) => (d.isDirectory() || (d.isSymbolicLink() && (() => { try { return fs.statSync(path.join(at, d.name)).isDirectory(); } catch { return false; } })())) && (hidden || !d.name.startsWith('.')) && d.name !== 'node_modules')
    .map((d) => ({ name: d.name, git: fs.existsSync(path.join(at, d.name, '.git')) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 500);
  const parent = path.dirname(at);
  const canUp = parent !== at && (anywhere || inside(parent, homeReal));
  return { path: at, parent: canUp ? parent : null, home: homeReal, dirs, git: fs.existsSync(path.join(at, '.git')), limited: !anywhere };
}

module.exports = { list, inside };
