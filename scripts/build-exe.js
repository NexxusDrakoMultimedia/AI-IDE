#!/usr/bin/env node
'use strict';
// Builds a single executable for this machine's OS and CPU with Node's single executable
// applications: the bundled server plus every file in public/ as embedded assets, injected
// into a copy of the Node binary running this script.
// Usage: npm run build:exe   (needs Node 20.12 or newer, and `npm install` for postject)
// Output: dist/claude-code-ide (Linux, macOS) or dist/claude-code-ide.exe (Windows)

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { bundle } = require('./bundle');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function filesUnder(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

// node.exe is signed by the OpenJS Foundation; injecting the app breaks that signature, and a
// broken signature looks worse to Windows than none. Remove it with signtool when available.
function removeWindowsSignature(exe) {
  const kits = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  let tool = null;
  try {
    const versions = fs.readdirSync(kits).filter((v) => /^10\./.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const f = path.join(kits, v, 'x64', 'signtool.exe');
      if (fs.existsSync(f)) {
        tool = f;
        break;
      }
    }
  } catch {}
  if (!tool) return console.warn('signtool not found: the executable keeps node.exe’s now-invalid signature');
  execFileSync(tool, ['remove', '/s', exe], { stdio: 'inherit' });
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 20 || (major === 20 && minor < 12)) throw new Error(`Node ${process.versions.node} cannot embed the page's files; use Node 20.12 or newer (22 recommended).`);
  const exe = path.join(DIST, process.platform === 'win32' ? 'claude-code-ide.exe' : 'claude-code-ide');
  fs.mkdirSync(DIST, { recursive: true });

  const main = path.join(DIST, 'bundle.js');
  fs.writeFileSync(main, bundle());
  const assets = Object.fromEntries(filesUnder(path.join(ROOT, 'public')).map((rel) => [`public/${rel}`, path.join(ROOT, 'public', rel)]));
  const blob = path.join(DIST, 'sea-prep.blob');
  const seaConfig = path.join(DIST, 'sea-config.json');
  fs.writeFileSync(seaConfig, JSON.stringify({ main, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets }, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

  fs.rmSync(exe, { force: true });
  fs.copyFileSync(process.execPath, exe);
  fs.chmodSync(exe, 0o755);
  if (process.platform === 'darwin') execFileSync('codesign', ['--remove-signature', exe], { stdio: 'inherit' });
  if (process.platform === 'win32') removeWindowsSignature(exe);

  const { inject } = require('postject');
  await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(blob), { sentinelFuse: FUSE, machoSegmentName: process.platform === 'darwin' ? 'NODE_SEA' : undefined, overwrite: true });
  if (process.platform === 'darwin') execFileSync('codesign', ['--sign', '-', exe], { stdio: 'inherit' });

  // A quick check that the result runs at all.
  const v = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 60000, env: { ...process.env, IDE_NO_OPEN: '1' } }).trim();
  const want = require('../package.json').version;
  if (v !== want) throw new Error(`The built executable printed "${v}" for --version, expected ${want}`);
  console.log(`Built ${path.relative(process.cwd(), exe)} (${(fs.statSync(exe).size / 1048576).toFixed(0)} MB, ${Object.keys(assets).length} page files, Node ${process.versions.node}, ${process.platform}-${process.arch})`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
