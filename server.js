'use strict';
// Claude Code IDE server: static UI, JSON API and a server-sent event stream.
// No dependencies. Start with `npm start` (real Claude Code) or `npm run demo`.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./lib/store');
const runner = require('./lib/runner');
const insights = require('./lib/insights');
const suggest = require('./lib/suggest');
const { repoInfo } = require('./lib/git');

const PORT = Number(process.env.PORT || 4317);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const BUILD = require('./package.json').version;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json' };

const clients = new Set();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
runner.onChange((s) => broadcast('session', s));
insights.onChange((s) => broadcast('session', s));
suggest.onChange((s) => broadcast('session', s));

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
      if (b.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

// Live git state for every repo the sessions run in, merged over the stored demo repos.
async function repos() {
  const st = store.load();
  const byName = new Map((st.repos || []).map((r) => [r.name, { ...r }]));
  const dirs = [...new Set(store.sessions().map((s) => s.cwd).filter((d) => d && fs.existsSync(d)))];
  const seen = new Set();
  for (const dir of dirs) {
    const info = await repoInfo(dir);
    if (!info || seen.has(info.top) || !info.lastCommit) continue;
    seen.add(info.top);
    delete info.top;
    byName.set(info.name, info);
  }
  return [...byName.values()].sort((a, b) => b.lastCommit - a.lastCommit);
}

function listFiles(dir) {
  const root = path.resolve(dir);
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.') && d.name !== 'node_modules')
    .map((d) => ({ name: d.name, dir: d.isDirectory(), path: path.join(root, d.name) }))
    .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const method = req.method;

  if (method === 'GET' && parts[0] === 'state') {
    const st = store.load();
    return json(res, 200, {
      machine: process.env.MACHINE_NAME || os.hostname().split('.')[0],
      build: BUILD,
      demo: !!process.env.DEMO,
      sessions: st.sessions.map((s) => ({ ...s, running: runner.isRunning(s.id) })),
      openTabs: st.openTabs || [],
      activeTab: st.activeTab || null,
    });
  }
  if (method === 'GET' && parts[0] === 'repos') return json(res, 200, await repos());
  if (method === 'GET' && parts[0] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      clients.delete(res);
    });
    return;
  }
  if (method === 'GET' && parts[0] === 'files') {
    const s = store.get(url.searchParams.get('session'));
    const dir = url.searchParams.get('path') || (s && s.cwd) || process.cwd();
    try {
      return json(res, 200, { path: path.resolve(dir), entries: listFiles(dir) });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (method === 'POST' && parts[0] === 'sessions' && !parts[1]) {
    const body = await readBody(req);
    if (body.cwd && !fs.existsSync(body.cwd)) return json(res, 400, { error: `Folder not found: ${body.cwd}` });
    const s = store.create(body);
    broadcast('session', s);
    if (body.text) runner.send(s.id, body.text);
    return json(res, 201, s);
  }
  if (parts[0] === 'sessions' && parts[1]) {
    const s = store.get(parts[1]);
    if (!s) return json(res, 404, { error: 'No such session' });
    const action = parts[2];
    if (method === 'DELETE' && !action) {
      runner.stop(s.id);
      insights.stop(s.id);
      suggest.stop(s.id);
      store.remove(s.id);
      broadcast('removed', { id: s.id });
      return json(res, 200, { ok: true });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      try {
        if (action === 'message') {
          if (!body.text || !String(body.text).trim()) return json(res, 400, { error: 'Empty message' });
          runner.send(s.id, String(body.text));
        } else if (action === 'stop') runner.stop(s.id);
        else if (action === 'compact') runner.send(s.id, '/compact');
        else if (action === 'suggestion') {
          const r = await suggest.act(s, String(body.id || ''), String(body.action || ''), { stopTurn: body.stopTurn });
          if (r.session) broadcast('session', r.session);
          return json(res, 200, { ok: true, session: r.session ? { id: r.session.id } : null });
        } else if (action === 'insights') {
          insights.generate(s.id);
          return json(res, 202, { ok: true, model: insights.MODEL });
        }
        else if (action === 'patch') {
          const allowed = ['title', 'pinned', 'icon', 'status', 'cwd'];
          const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
          if (patch.status === 'closed') patch.closedAt = Date.now();
          store.update(s.id, patch);
          broadcast('session', s);
        } else return json(res, 404, { error: 'Unknown action' });
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
      return json(res, 200, s);
    }
  }
  if (method === 'POST' && parts[0] === 'tabs') {
    const body = await readBody(req);
    store.load().openTabs = body.openTabs || [];
    store.load().activeTab = body.activeTab || null;
    store.save();
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((e) => json(res, 500, { error: e.message }));
  } else serveStatic(req, res, url);
});

if (require.main === module) {
  store.load();
  server.listen(PORT, HOST, () => {
    console.log(`Claude Code IDE on http://${HOST}:${PORT}${process.env.DEMO ? '  (demo mode)' : ''}`);
  });
  const shutdown = () => {
    runner.stopAll();
    insights.stopAll();
    suggest.stopAll();
    store.save(true);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { server };
