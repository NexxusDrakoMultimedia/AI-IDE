#!/usr/bin/env node
'use strict';
// Packs cli.js, server.js and lib/ into one CommonJS file, dist/bundle.js, for Node's single
// executable applications (whose main script can only require built-in modules). No
// dependencies: every require of our own code is a plain relative string, which this follows.
// Usage: node scripts/bundle.js [out-file]

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const REQ = /\brequire\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*\)/g;

function resolveId(fromId, spec) {
  let id = path.posix.normalize(path.posix.join(path.posix.dirname(fromId), spec));
  if (id.startsWith('../')) throw new Error(`${fromId} requires ${spec}, outside the project`);
  for (const c of [id, `${id}.js`, `${id}.json`, `${id}/index.js`]) if (fs.existsSync(path.join(ROOT, c)) && fs.statSync(path.join(ROOT, c)).isFile()) return c;
  throw new Error(`${fromId} requires ${spec}, which does not exist`);
}

function collect(entry) {
  const mods = new Map();
  const queue = [entry];
  while (queue.length) {
    const id = queue.shift();
    if (mods.has(id)) continue;
    let src = fs.readFileSync(path.join(ROOT, id), 'utf8');
    if (id.endsWith('.json')) {
      mods.set(id, { src: `module.exports = ${JSON.stringify(JSON.parse(src))};`, deps: {} });
      continue;
    }
    src = src.replace(/^#!.*\r?\n/, '\n'); // keep line numbers; a Windows checkout may have CRLF
    const deps = {};
    for (const m of src.matchAll(REQ)) {
      const dep = resolveId(id, m[2]);
      deps[m[2]] = dep;
      queue.push(dep);
    }
    mods.set(id, { src, deps });
  }
  return mods;
}

function bundle(entry = 'cli.js') {
  const mods = collect(entry);
  const defs = [...mods]
    .map(([id, m]) => `${JSON.stringify(id)}: [${JSON.stringify(m.deps)}, function (exports, require, module, __filename, __dirname) {\n${m.src}\n}]`)
    .join(',\n');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  return `'use strict';
// Claude Code IDE ${version}, bundled by scripts/bundle.js. Do not edit; edit the sources.
(function () {
const __path = require('path');
const __builtin = require;
let __packaged = false;
try { __packaged = __builtin('node:sea').isSea(); } catch {}
// Where the sources would be: next to the executable when packaged, else the folder above dist/.
const __root = __packaged ? __path.dirname(process.execPath) : __path.resolve(__dirname, '..');
const __defs = {
${defs}
};
const __cache = Object.create(null);
let __main = null;
function __load(id) {
  if (__cache[id]) return __cache[id].exports;
  const def = __defs[id];
  if (!def) throw new Error('Not bundled: ' + id);
  const module = { id, exports: {}, loaded: false, children: [] };
  if (!__main) __main = module;
  __cache[id] = module;
  const req = (spec) => (Object.prototype.hasOwnProperty.call(def[0], spec) ? __load(def[0][spec]) : __builtin(spec));
  req.main = __main;
  req.cache = __cache;
  const file = __path.join(__root, id);
  def[1].call(module.exports, module.exports, req, module, file, __path.dirname(file));
  module.loaded = true;
  return module.exports;
}
__load(${JSON.stringify(entry)});
})();
`;
}

if (require.main === module) {
  const out = path.resolve(process.argv[2] || path.join(ROOT, 'dist', 'bundle.js'));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const code = bundle();
  fs.writeFileSync(out, code);
  console.log(`Wrote ${path.relative(process.cwd(), out)} (${(code.length / 1024).toFixed(0)} KB, ${collect('cli.js').size} modules)`);
}
module.exports = { bundle, collect, resolveId };
