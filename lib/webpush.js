'use strict';
// Web Push without dependencies: the installed IDE (or any browser tab you allow) gets the
// same alerts as the alert address, as system notifications, even with the page closed.
//
// - VAPID (RFC 8292): the server signs a short JWT with its own P-256 key, made on first use
//   and kept in <data>/push.json, so push services know who is sending.
// - Message encryption (RFC 8291, aes128gcm from RFC 8188): only the subscribed browser can
//   read a notification; the push service in between cannot.
// - A subscription the push service says is gone (404 or 410) is removed.
//
// Browsers only allow push on https:// pages (and http://localhost), so this works when the
// IDE is reached over HTTPS (for example through Tailscale Serve or a reverse proxy).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const config = require('./config');

const FILE = () => path.join(config.get('dataDir'), 'push.json');
const MAX_SUBS = 20;
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');

let data = null;
function load() {
  if (data) return data;
  try {
    data = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch {
    data = {};
  }
  if (!Array.isArray(data.subs)) data.subs = [];
  return data;
}
function persist() {
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  const tmp = FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

// The server's VAPID key pair, made once. publicKey: the raw 65-byte point, base64url.
function vapid() {
  const d = load();
  if (!d.vapid) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    d.vapid = { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)])), privateJwk: privateKey.export({ format: 'jwk' }) };
    persist();
  }
  return d.vapid;
}
const publicKey = () => vapid().publicKey;

// Authorization header for one push service origin.
function vapidHeader(endpoint, now = Date.now()) {
  const v = vapid();
  const aud = new URL(endpoint).origin;
  const pub = String(config.get('publicUrl') || '');
  const sub = /^https:\/\//.test(pub) ? pub.replace(/\/+$/, '') : 'mailto:webpush@localhost.invalid';
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub }));
  const key = crypto.createPrivateKey({ key: v.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.publicKey}`;
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// RFC 8291 section 3.4, with a single record (RFC 8188) and no padding.
// salt and serverKeys are for tests; normally both are fresh for every message.
function encrypt(payload, sub, { salt = crypto.randomBytes(16), serverKeys = null } = {}) {
  const uaPublic = unb64u(sub.keys.p256dh);
  const authSecret = unb64u(sub.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('The subscription key is not a P-256 public key');
  if (authSecret.length !== 16) throw new Error('The subscription auth secret must be 16 bytes');
  const ecdh = crypto.createECDH('prime256v1');
  if (serverKeys) ecdh.setPrivateKey(serverKeys.privateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]); // 2: the last (only) record
  const rs = 4096;
  if (plain.length + 16 > rs) throw new Error('The notification is too long');
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

function cleanSub(sub) {
  if (!sub || typeof sub !== 'object') throw new Error('Not a push subscription');
  let u;
  try {
    u = new URL(String(sub.endpoint || ''));
  } catch {
    throw new Error('The subscription has no valid endpoint');
  }
  if (u.protocol !== 'https:') throw new Error('Push endpoints must be https://');
  const keys = sub.keys || {};
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(String(keys.p256dh || '')) || !/^[A-Za-z0-9_-]{16,32}$/.test(String(keys.auth || ''))) throw new Error('The subscription keys are missing or malformed');
  return { endpoint: u.href, keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) } };
}

function add(sub, label) {
  const clean = cleanSub(sub);
  const d = load();
  d.subs = d.subs.filter((x) => x.endpoint !== clean.endpoint);
  d.subs.push({ ...clean, id: crypto.randomUUID().slice(0, 8), label: String(label || 'Browser').replace(/[\r\n]/g, ' ').slice(0, 80), at: Date.now() });
  d.subs = d.subs.slice(-MAX_SUBS);
  persist();
  return list();
}
function remove(idOrEndpoint) {
  const d = load();
  const before = d.subs.length;
  d.subs = d.subs.filter((x) => x.id !== idOrEndpoint && x.endpoint !== idOrEndpoint);
  if (d.subs.length !== before) persist();
  return list();
}
// What the page shows: never the keys.
// eh: a hash of the endpoint, so a browser can tell which entry is its own without the list
// handing out every device's endpoint.
const endpointHash = (e) => crypto.createHash('sha256').update(String(e)).digest('hex').slice(0, 32);
const list = () => load().subs.map((x) => ({ id: x.id, label: x.label, at: x.at, host: new URL(x.endpoint).host, eh: endpointHash(x.endpoint), lastError: x.lastError || null }));
const any = () => load().subs.length > 0;

function postTo(endpoint, headers, body, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const req = https.request(endpoint, { method: 'POST', headers: { ...headers, 'Content-Length': body.length }, timeout: timeoutMs }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c.length < 2000 ? c : ''));
      res.on('end', () => resolve({ status: res.statusCode, text: text.slice(0, 300) }));
    });
    req.on('timeout', () => req.destroy(new Error('The push service did not answer in time')));
    req.on('error', reject);
    req.end(body);
  });
}

// Send one notification to every subscription. message: { title, body, url, tag, actions }.
// Returns how many took it.
async function sendAll(message, { post = postTo } = {}) {
  const d = load();
  if (!d.subs.length) return 0;
  let payload = JSON.stringify(message);
  if (payload.length > 3000) payload = JSON.stringify({ ...message, body: String(message.body || '').slice(0, 1500) });
  let ok = 0;
  let dirty = false;
  for (const sub of [...d.subs]) {
    try {
      const r = await post(sub.endpoint, { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: String(message.ttl || 86400), Urgency: message.urgent ? 'high' : 'normal', Authorization: vapidHeader(sub.endpoint) }, encrypt(payload, sub));
      if (r.status === 404 || r.status === 410) {
        d.subs = d.subs.filter((x) => x !== sub);
        dirty = true;
      } else if (r.status >= 200 && r.status < 300) {
        ok++;
        if (sub.lastError) {
          sub.lastError = null;
          dirty = true;
        }
      } else {
        sub.lastError = `${r.status} ${r.text}`.trim().slice(0, 200);
        dirty = true;
      }
    } catch (e) {
      sub.lastError = e.message.slice(0, 200);
      dirty = true;
    }
  }
  if (dirty) persist();
  return ok;
}

module.exports = { endpointHash, publicKey, vapidHeader, encrypt, add, remove, list, any, sendAll, cleanSub, _reset: () => (data = null) };
