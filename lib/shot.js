'use strict';
// Screenshots of the chat's dev server, for Claude to look at: the IDE runs the Chrome,
// Chromium or Edge already on this machine in headless mode (no download, no dependency),
// saves the picture like a pasted image, and sends it to the chat.
//
// The page is loaded from this machine (http://127.0.0.1:<port>/path), wherever your browser is.

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const platform = require('./platform');
const uploads = require('./uploads');

// Browsers to try, in order, when Settings has none.
function candidates(env = process.env, plat = process.platform) {
  if (plat === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    return [
      ...roots.map((r) => path.win32.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map((r) => path.win32.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      ...roots.map((r) => path.win32.join(r, 'Chromium', 'Application', 'chrome.exe')),
    ];
  }
  if (plat === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', '/opt/pw-browsers/chromium', '/snap/bin/chromium'];
}
const isFile = (f) => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};
// The browser to use, or null. A folder (like Playwright's) is searched for its chrome binary.
function findBrowser() {
  const set = String(config.get('browserBin') || '').trim();
  if (set) return isFile(set) ? set : platform.findOnPath(set);
  for (const c of candidates()) {
    if (/[\\/]/.test(c)) {
      if (isFile(c)) return c;
      if (fs.existsSync(c) && fs.statSync(c).isDirectory()) {
        const inner = ['chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome'].map((x) => path.join(c, x)).find(isFile);
        if (inner) return inner;
      }
    } else {
      const f = platform.findOnPath(c);
      if (f) return f;
    }
  }
  return null;
}

// The page to load: a port and a path on this machine.
function urlFor(port, p = '/') {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a port between 1024 and 65535');
  p = String(p || '/').trim() || '/';
  if (!p.startsWith('/') || p.startsWith('//') || /[\s\0]/.test(p) || p.length > 500) throw new Error('The path must start with / (like /settings)');
  return `http://127.0.0.1:${port}${p}`;
}

const SIZES = { desktop: [1280, 800], laptop: [1440, 900], tablet: [834, 1112], phone: [390, 844] };

// Take one screenshot; returns the saved image { id, mime } plus the URL and size.
function take({ port, path: p, size = 'desktop', run = platform.execFileBin, timeoutMs = 45_000 } = {}) {
  const url = urlFor(port, p);
  const [w, h] = SIZES[size] || SIZES.desktop;
  const bin = findBrowser();
  if (!bin) return Promise.reject(Object.assign(new Error('No Chrome, Chromium or Edge found on this machine. Install one, or set its path in Settings → Workspace → Screenshot browser.'), { code: 'nobrowser' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-shot-'));
  const out = path.join(dir, 'shot.png');
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    '--mute-audio',
    `--user-data-dir=${path.join(dir, 'profile')}`,
    `--window-size=${w},${h}`,
    '--virtual-time-budget=4000',
    `--screenshot=${out}`,
    // Chrome refuses to run as root with its sandbox on (containers, some servers).
    ...(typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : []),
    url,
  ];
  return new Promise((resolve, reject) => {
    run(bin, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      try {
        if (!isFile(out)) return reject(new Error(`The browser made no screenshot of ${url}${err ? `: ${String(stderr || err.message).trim().split('\n').pop().slice(0, 200)}` : ''}. Is the dev server running on port ${port}?`));
        const buf = fs.readFileSync(out);
        const [img] = uploads.saveAll([{ data: buf.toString('base64') }]);
        resolve({ image: img, url, size: `${w}×${h}`, bytes: buf.length });
      } catch (e) {
        reject(e);
      } finally {
        fs.rm(dir, { recursive: true, force: true }, () => {});
      }
    });
  });
}

// Front-end files: a turn that changed one of these gets an automatic screenshot, if asked.
const FRONT = /\.(html?|css|scss|sass|less|jsx?|tsx?|vue|svelte|astro|mdx)$/i;
function changedFrontEnd(s) {
  const users = s.transcript.filter((t) => t.kind === 'user' && !t.steer);
  const last = users[users.length - 1];
  const from = last ? s.transcript.indexOf(last) : 0;
  return s.transcript.slice(from).some((t) => t.kind === 'diff' && FRONT.test(String(t.file || '')));
}
const message = (shot, note) => `${note ? `${note.trim()}\n\n` : ''}Here is a screenshot of ${shot.url} (${shot.size}). Check that the page looks right and matches what I asked for. If something is off, fix it; if it looks right, say so in one line.`;

module.exports = { findBrowser, candidates, urlFor, take, changedFrontEnd, message, SIZES, FRONT };
