#!/usr/bin/env node
'use strict';
// Entry point for the executable (and `node cli.js`): reads command-line options into the
// environment variables the server already understands, then starts it.

const pkg = require('./package.json');

const HELP = `Claude Code IDE ${pkg.version}

Usage: claude-code-ide [options]

  --port <n>         Port to listen on (default 4317, or PORT)
  --host <address>   Address to listen on (default 127.0.0.1, or HOST)
  --data-dir <dir>   Where chats and settings are kept (or IDE_DATA_DIR)
  --claude <path>    The Claude Code command to run (or CLAUDE_BIN)
  --demo             Scripted demo chats instead of Claude Code
  --open             Open the IDE in your browser once it starts
  --no-open          Don't open the browser (the executable opens it by default)
  -v, --version      Print the version
  -h, --help         Print this help

Every option can also be set in Settings once it is running.`;

// --demo and --claude go in IDE_CLI_OVERRIDES, which beats saved settings (plain environment
// variables do not, so a value saved once in Settings would silently win over the flag).
function parse(argv, env) {
  const out = { open: null };
  const overrides = {};
  const need = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline = null;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) [a, inline] = [a.slice(0, eq), a.slice(eq + 1)];
    const val = () => (inline !== null ? inline : need(i++, a));
    switch (a) {
      case '-h': case '--help': out.help = true; break;
      case '-v': case '--version': out.version = true; break;
      case '--port': {
        const p = Number(val());
        if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('--port needs a number from 1 to 65535');
        env.PORT = String(p);
        break;
      }
      case '--host': env.HOST = val(); break;
      case '--data-dir': env.IDE_DATA_DIR = require('path').resolve(val()); break;
      case '--claude': {
        // A path is taken from where the command was run, not from each chat's folder.
        const v = val().trim().replace(/^"(.*)"$/, '$1');
        const path = require('path');
        const relative = !path.win32.isAbsolute(v) && !path.posix.isAbsolute(v) && (/[\\/]/.test(v) || /\.(c|m)?js$/i.test(v));
        overrides.claudeBin = relative ? path.resolve(v) : v;
        break;
      }
      case '--demo': overrides.demo = true; break;
      case '--open': out.open = true; break;
      case '--no-open': out.open = false; break;
      default: throw new Error(`Unknown option ${argv[i]}. Try --help.`);
    }
  }
  if (Object.keys(overrides).length) env.IDE_CLI_OVERRIDES = JSON.stringify(overrides);
  return out;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parse(argv, process.env);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (opts.help) return console.log(HELP);
  if (opts.version) return console.log(pkg.version);
  const platform = require('./lib/platform');
  // Double-clicking the executable should end up in the browser; from source, only on request.
  const open = opts.open !== null ? opts.open : platform.packaged() && !process.env.IDE_NO_OPEN;
  require('./server').start({ open });
}

if (require.main === module) main();
module.exports = { parse, HELP };
