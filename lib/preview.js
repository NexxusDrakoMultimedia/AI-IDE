'use strict';
// Preview of a dev server for browsers that are not on this machine. The browser on this
// machine loads http://localhost:<port> directly; anyone else goes through this proxy, which
// listens on its own port so the app's absolute paths (/assets/..., /@vite/client) keep working.
// It needs the IDE's login cookie, and forwards to the port chosen in the ide_preview cookie.

const http = require('http');
const net = require('net');
const auth = require('./auth');

const TARGET_COOKIE = 'ide_preview';
let ownPort = null;

function targetOf(req) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${TARGET_COOKIE}=(\\d{2,5})`));
  const port = m ? Number(m[1]) : null;
  return port && validPort(port) ? port : null;
}
function validPort(p) {
  return Number.isInteger(p) && p >= 1024 && p <= 65535 && p !== ownPort && p !== Number(process.env.PREVIEW_IDE_PORT);
}
// Don't hand the IDE's own cookies to the app being previewed.
function stripCookies(cookie) {
  return String(cookie || '')
    .split(/;\s*/)
    .filter((c) => c && !c.startsWith('ide_auth=') && !c.startsWith(`${TARGET_COOKIE}=`))
    .join('; ');
}
function forwardHeaders(req, port) {
  const h = { ...req.headers, host: `127.0.0.1:${port}` };
  const c = stripCookies(req.headers.cookie);
  if (c) h.cookie = c;
  else delete h.cookie;
  return h;
}
function refuse(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function handle(req, res) {
  if (!auth.enabled() || !auth.isLoggedIn(req)) return refuse(res, 401, 'Log in to the IDE first, then open the preview from it.');
  const port = targetOf(req);
  if (!port) return refuse(res, 400, 'No preview chosen. Open one from the IDE.');
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: forwardHeaders(req, port) }, (r) => {
    const headers = { ...r.headers };
    // Let the IDE show it in a frame.
    delete headers['x-frame-options'];
    if (headers['content-security-policy']) headers['content-security-policy'] = String(headers['content-security-policy']).replace(/frame-ancestors[^;]*;?/gi, '');
    if (headers.location) headers.location = String(headers.location).replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0):${port}`), '');
    res.writeHead(r.statusCode || 502, headers);
    r.pipe(res);
  });
  up.on('error', (e) => (res.headersSent ? res.destroy() : refuse(res, 502, `Nothing answered on port ${port} (${e.code || e.message}). Is the dev server running?`)));
  req.pipe(up);
}

// WebSocket upgrades (hot reload) are piped straight through after the same checks.
function upgrade(req, socket, head) {
  const port = targetOf(req);
  if (!auth.enabled() || !auth.isLoggedIn(req) || !port) return socket.destroy();
  const up = net.connect(port, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (const [k, v] of Object.entries(forwardHeaders(req, port))) for (const x of [].concat(v)) lines.push(`${k}: ${x}`);
    up.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) up.write(head);
    socket.pipe(up).pipe(socket);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
}

function start(port, host) {
  ownPort = port;
  const server = http.createServer(handle);
  server.on('upgrade', upgrade);
  server.on('error', (e) => console.error(`Preview proxy could not listen on ${host}:${port}: ${e.message}`));
  server.listen(port, host);
  return server;
}
function cookieFor(port, secure) {
  return `${TARGET_COOKIE}=${port}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}`;
}

module.exports = { start, cookieFor, validPort, stripCookies, handle, upgrade, targetOf };
