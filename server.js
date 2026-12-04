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
const uploads = require('./lib/uploads');
const worktree = require('./lib/worktree');
const gitlib = require('./lib/git');
const { repoInfo } = gitlib;
const { execFile } = require('child_process');

const config = require('./lib/config');
const PORT = config.get('port');
const HOST = config.get('host');
const PUBLIC = path.join(__dirname, 'public');
const BUILD = require('./package.json').version;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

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

function readBody(req, max = 1e6) {
  return new Promise((resolve, reject) => {
    let b = '';
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      b += c;
      if (b.length > max) {
        over = true;
        b = '';
        reject(Object.assign(new Error(`Request is over ${Math.round(max / 1e6)} MB`), { status: 413 }));
      }
    });
    req.on('end', () => {
      if (over) return;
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
  const live = new Map(); // top -> info
  for (const s of store.sessions()) {
    if (!s.cwd || !fs.existsSync(s.cwd) || (s.worktree && s.worktree.removed)) continue;
    const info = await repoInfo(s.cwd);
    if (!info || live.has(info.top) || !info.lastCommit) continue;
    if (s.worktree && s.worktree.path === info.top) {
      info.worktreeOf = { session: s.id, number: s.number, base: path.basename(s.worktree.base) };
      info.name = `${info.worktreeOf.base} · ${String(s.number).padStart(4, '0')}`;
    }
    byName.delete(info.name);
    live.set(info.top, info);
  }
  return [...byName.values(), ...[...live.values()].map(({ top, ...r }) => r)].sort((a, b) => b.lastCommit - a.lastCommit);
}

// Git actions run only in repositories that a chat works in.
async function knownRepo(p) {
  if (!p || typeof p !== 'string' || !path.isAbsolute(p)) return null;
  for (const s of store.sessions()) {
    if (!s.cwd || !fs.existsSync(s.cwd)) continue;
    const top = await gitlib.git(s.cwd, ['rev-parse', '--show-toplevel']);
    if (top && path.resolve(top) === path.resolve(p)) return top;
  }
  return null;
}

function listFiles(dir) {
  const root = path.resolve(dir);
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => !d.name.startsWith('.') && d.name !== 'node_modules')
    .map((d) => ({ name: d.name, dir: d.isDirectory(), path: path.join(root, d.name) }))
    .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name));
}

// The API can run commands, so it only answers this machine's own pages:
// - the Host header must be local (blocks DNS rebinding),
// - a request that changes something must be JSON (a cross-site page cannot send that
//   without a CORS preflight, which this server never approves) and, if the browser
//   sends an Origin, it must be this server.
// Host name without port, lower case, IPv6 in brackets: "[::1]:4317" -> "[::1]", "fe80::1" -> "[fe80::1]".
function hostName(h) {
  h = String(h || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const colons = (h.match(/:/g) || []).length;
  if (colons > 1) return `[${h}]`; // bare IPv6 address
  return colons === 1 ? h.slice(0, h.indexOf(':')) : h;
}
// Port in a Host header ("[::1]:4317" -> "4317"); this server speaks plain HTTP, so 80 by default.
function portOf(h) {
  const m = String(h || '').match(/(?:^|\]|[^:]):(\d+)$/);
  return m ? m[1] : '80';
}
// Loopback names, the address the server listens on (unless it is a wildcard), and any
// extra names in IDE_ALLOWED_HOSTS (comma separated) for setups that serve other machines.
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
if (!['0.0.0.0', '[::]', ''].includes(hostName(HOST))) ALLOWED_HOSTS.add(hostName(HOST));
for (const h of String(process.env.IDE_ALLOWED_HOSTS || '').split(',')) if (h.trim()) ALLOWED_HOSTS.add(hostName(h));
function guard(req) {
  const host = hostName(req.headers.host);
  if (!ALLOWED_HOSTS.has(host)) return `This server only answers ${[...ALLOWED_HOSTS].join(', ')}. Add other names to IDE_ALLOWED_HOSTS.`;
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return 'Requests must be JSON';
  const origin = req.headers.origin;
  if (origin) {
    let o;
    try {
      o = new URL(origin);
    } catch {
      return 'Bad origin';
    }
    const originPort = o.port || (o.protocol === 'https:' ? '443' : '80');
    if (hostName(o.host) !== host || originPort !== portOf(req.headers.host)) return 'Cross-site requests are not allowed';
  }
  return null;
}

function run(bin, args, timeout = 10000) {
  return new Promise((resolve) =>
    execFile(bin, args, { timeout, env: process.env }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || '').trim(), err: err ? (err.code === 'ENOENT' ? `${bin} was not found` : String(stderr || err.message).trim().slice(0, 300)) : null })
    )
  );
}

// Which account the CLI uses, whether an API key overrides it, and estimated spend.
async function account() {
  const bin = config.get('claudeBin');
  const [ver, auth] = await Promise.all([run(bin, ['--version']), run(bin, ['auth', 'status'])]);
  let status = null;
  try {
    status = JSON.parse(auth.out);
  } catch {}
  const apiKeySet = !!process.env.ANTHROPIC_API_KEY;
  const authTokenSet = !!process.env.ANTHROPIC_AUTH_TOKEN;
  const method = status && status.authMethod ? String(status.authMethod) : null;
  let billing;
  if (!status && !apiKeySet && !authTokenSet) billing = { kind: 'unknown', text: `Could not check the sign-in: ${auth.err || 'claude auth status gave unexpected output'}. Check Claude Code command under Claude Code.` };
  else if (apiKeySet || authTokenSet) billing = { kind: 'api', text: `An ${apiKeySet ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'} is set in the server's environment, so chats bill API credits. Unset it and restart to use a subscription sign-in.` };
  else if (method && /api.?key/i.test(method)) billing = { kind: 'api', text: 'Claude Code is signed in with an API key, so chats bill API credits.' };
  else if (status && status.loggedIn) billing = { kind: 'signin', text: 'Claude Code is signed in to an Anthropic account. A claude.ai Pro or Max sign-in uses your subscription limits; a Console sign-in bills API credits. Run /status in Claude Code to see which.' };
  else billing = { kind: 'none', text: 'Claude Code is not signed in. Run claude, then /login, on this machine.' };

  const sessions = store.sessions().filter((s) => !s.demo);
  const sum = (k) => sessions.reduce((n, s) => n + (s[k] || 0), 0);
  const top = sessions
    .map((s) => ({ id: s.id, number: s.number, title: s.title, total: (s.cost || 0) + (s.insightsCost || 0) + (s.suggestCost || 0) }))
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 5);
  return {
    cli: { ok: ver.ok, version: ver.out || null, error: ver.err },
    loggedIn: !!(status && status.loggedIn),
    authMethod: method,
    apiKeySet,
    authTokenSet,
    billing,
    spend: { chats: sum('cost'), miner: sum('insightsCost'), suggestions: sum('suggestCost'), commits: store.load().commitMessageCost || 0, top },
  };
}

function settingsPayload() {
  return { ...config.describe(), file: config.FILE, machine: config.get('machineName') || os.hostname().split('.')[0], client: config.clientValues() };
}

async function api(req, res, url) {
  const blocked = guard(req);
  if (blocked) return json(res, 403, { error: blocked });
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const method = req.method;

  if (parts[0] === 'settings') {
    if (method === 'GET' && !parts[1]) return json(res, 200, settingsPayload());
    if (method === 'GET' && parts[1] === 'account') return json(res, 200, await account());
    if (method === 'POST' && !parts[1]) {
      const body = await readBody(req);
      try {
        config.update(body);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      const payload = settingsPayload();
      broadcast('settings', { machine: payload.machine, demo: config.get('demo'), client: payload.client });
      return json(res, 200, payload);
    }
    if (method === 'POST' && parts[1] === 'test-cli') {
      const body = await readBody(req);
      let bin;
      try {
        bin = config.validate(config.SETTINGS.find((s) => s.key === 'claudeBin'), body.bin ?? config.get('claudeBin'));
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      const r = await run(bin, ['--version'], 8000);
      return json(res, 200, { ok: r.ok, version: r.out || null, error: r.err });
    }
  }
  if (method === 'GET' && parts[0] === 'export') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="claude-code-ide-${new Date().toISOString().slice(0, 10)}.json"` });
    return res.end(JSON.stringify({ exportedAt: new Date().toISOString(), settings: config.describe().settings.filter((s) => s.source === 'saved').map((s) => ({ key: s.key, value: s.value })), sessions: store.sessions() }, null, 1));
  }
  if (method === 'POST' && parts[0] === 'demo-sessions' && parts[1] === 'remove') {
    const demo = store.sessions().filter((s) => s.demo);
    for (const s of demo) {
      runner.stop(s.id);
      insights.stop(s.id);
      suggest.stop(s.id);
      store.remove(s.id);
      broadcast('removed', { id: s.id });
    }
    return json(res, 200, { removed: demo.length });
  }
  if (method === 'GET' && parts[0] === 'state') {
    const st = store.load();
    return json(res, 200, {
      machine: config.get('machineName') || os.hostname().split('.')[0],
      build: BUILD,
      demo: config.get('demo'),
      settings: config.clientValues(),
      sessions: st.sessions.map((s) => ({ ...s, running: runner.isRunning(s.id) })),
      openTabs: st.openTabs || [],
      activeTab: st.activeTab || null,
    });
  }
  if (method === 'GET' && parts[0] === 'repos') return json(res, 200, await repos());
  if (parts[0] === 'git' && parts[1]) {
    const q = method === 'GET' ? { path: url.searchParams.get('path') } : await readBody(req);
    const top = await knownRepo(q.path);
    if (!top) return json(res, 404, { error: 'No chat works in that repository' });
    try {
      if (method === 'GET' && parts[1] === 'diff') return json(res, 200, await gitlib.diff(top));
      if (method === 'GET' && parts[1] === 'pr') return json(res, 200, await gitlib.prUrl(top));
      if (method === 'POST' && parts[1] === 'message') {
        const r = await gitlib.suggestMessage(top);
        if (r.cost) {
          store.load().commitMessageCost = (store.load().commitMessageCost || 0) + r.cost;
          store.save();
        }
        return json(res, 200, { message: r.message });
      }
      if (method === 'POST' && parts[1] === 'commit') return json(res, 200, await gitlib.commit(top, q.message));
      if (method === 'POST' && parts[1] === 'push') return json(res, 200, await gitlib.push(top));
    } catch (e) {
      return json(res, 409, { error: e.message });
    }
    return json(res, 404, { error: 'Unknown git action' });
  }
  if (method === 'GET' && parts[0] === 'uploads' && parts[1]) {
    const f = uploads.file(parts[1]);
    if (!f) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': uploads.mimeOf(parts[1]), 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(f).pipe(res);
  }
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
    const { worktree: wantWorktree, ...fields } = body;
    const s = store.create(fields);
    if (wantWorktree) {
      try {
        s.worktree = await worktree.create(s.cwd, s.number, s.title === 'New chat' ? body.text || 'chat' : s.title);
        s.cwd = s.worktree.cwd;
        store.save();
      } catch (e) {
        store.remove(s.id);
        return json(res, 400, { error: e.message });
      }
    }
    broadcast('session', s);
    if (body.text) runner.send(s.id, body.text);
    return json(res, 201, s);
  }
  if (parts[0] === 'sessions' && parts[1]) {
    const s = store.get(parts[1]);
    if (!s) return json(res, 404, { error: 'No such session' });
    const action = parts[2];
    if (action === 'worktree') {
      if (!s.worktree) return json(res, 400, { error: 'This chat has no worktree' });
      if (method === 'GET') return json(res, 200, { ...s.worktree, ...(await worktree.status(s.worktree)) });
      if (method !== 'POST') return json(res, 405, { error: 'Use GET or POST' });
      const body = await readBody(req);
      if (runner.isRunning(s.id)) return json(res, 409, { error: 'Claude is working in this chat. Wait for the turn to end.' });
      try {
        if (body.action === 'merge') {
          const r = await worktree.merge(s.worktree, `Merge chat ${String(s.number).padStart(4, '0')}: ${s.title}`);
          s.transcript.push({ kind: 'note', text: `Merged ${r.merged} commit${r.merged === 1 ? '' : 's'} from ${s.worktree.branch} into ${r.into}` });
        } else if (body.action === 'remove') {
          const r = await worktree.remove(s.worktree, { force: !!body.force });
          s.worktree.removed = true;
          s.status = 'closed';
          s.closedAt = Date.now();
          s.transcript.push({ kind: 'note', text: `Removed the worktree${r.branchDeleted ? ` and its merged branch ${s.worktree.branch}` : `; the branch ${s.worktree.branch} is kept`}. This chat is closed.` });
        } else return json(res, 400, { error: 'Unknown action' });
      } catch (e) {
        return json(res, 409, { error: e.message });
      }
      store.save();
      broadcast('session', s);
      return json(res, 200, { ...s.worktree, ...(await worktree.status(s.worktree)) });
    }
    if (method === 'DELETE' && !action) {
      runner.stop(s.id);
      // Remove a clean worktree; one with uncommitted work stays on disk.
      if (s.worktree && !s.worktree.removed) await worktree.remove(s.worktree).catch(() => {});
      insights.stop(s.id);
      suggest.stop(s.id);
      store.remove(s.id);
      broadcast('removed', { id: s.id });
      return json(res, 200, { ok: true });
    }
    if (method === 'POST') {
      const body = await readBody(req, action === 'message' ? 45e6 : 1e6);
      try {
        if (action === 'message') {
          const text = String(body.text || '').trim();
          const hasImages = Array.isArray(body.images) && body.images.length > 0;
          if (!text && !hasImages) return json(res, 400, { error: 'Empty message' });
          if (runner.isRunning(s.id)) return json(res, 409, { error: 'A turn is already running in this session' });
          let images = [];
          try {
            images = uploads.saveAll(body.images);
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
          try {
            runner.send(s.id, text, { images });
          } catch (e) {
            uploads.removeAll(images);
            throw e;
          }
        } else if (action === 'approval') {
          runner.answer(s.id, String(body.id || ''), String(body.decision || ''), body.message);
        } else if (action === 'stop') runner.stop(s.id);
        else if (action === 'compact') runner.send(s.id, '/compact');
        else if (action === 'suggestion') {
          const r = await suggest.act(s, String(body.id || ''), String(body.action || ''), { stopTurn: body.stopTurn });
          if (r.session) broadcast('session', r.session);
          return json(res, 200, { ok: true, session: r.session ? { id: r.session.id } : null });
        } else if (action === 'insights') {
          insights.generate(s.id);
          return json(res, 202, { ok: true, model: config.get('insightsModel') });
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
    api(req, res, url).catch((e) => json(res, e.status || (e instanceof SyntaxError ? 400 : 500), { error: e instanceof SyntaxError ? 'Request body is not valid JSON' : e.message }));
  } else serveStatic(req, res, url);
});

if (require.main === module) {
  store.load();
  server.listen(PORT, HOST, () => {
    console.log(`Claude Code IDE on http://${HOST}:${PORT}${config.get('demo') ? '  (demo mode)' : ''}`);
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

module.exports = { server, hostName };
