// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// A tamper-evident audit log: who logged in, which links were made or used, what was approved,
// which settings changed and when everything was stopped. One JSON record per line in
// <data>/audit.jsonl. Each record holds the hash of the one before it, so editing, removing or
// reordering any record breaks every link after it and verify() reports the first broken one.
//
// It records what happened, never secrets: no passwords, tokens or link tokens (settings
// changes list the setting names, not their values), and any text is passed through the secret
// scanner. When the file passes the size cap it is renamed to audit.<n>.jsonl and a fresh file
// carries on from the same hash, so the chain still verifies across files. The oldest files are
// dropped beyond KEEP; verify() then starts from the oldest file that is left.
//
// A hash chain shows edits, not that the newest records were cut off the end; it is a
// tripwire for tampering, not a replacement for a copy kept somewhere else.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const secrets = require('./secrets');

const GENESIS = '0'.repeat(64);
const KEEP = 5; // rotated files kept besides the current one
let maxBytes = 1024 * 1024;
let lastHash = null; // hash of the newest record, loaded on first use

const dir = () => config.get('dataDir');
const current = () => path.join(dir(), 'audit.jsonl');
const archive = (n) => path.join(dir(), `audit.${n}.jsonl`);

function archives() {
  try {
    return fs
      .readdirSync(dir())
      .map((f) => /^audit\.(\d+)\.jsonl$/.exec(f))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}
// Files oldest first: [{ file, n }] (n is 0 for the current file).
function files() {
  const out = archives().map((n) => ({ file: archive(n), n }));
  if (fs.existsSync(current())) out.push({ file: current(), n: 0 });
  return out;
}

const hashOf = (prev, rec) => crypto.createHash('sha256').update(prev + JSON.stringify([rec.ts, rec.type, rec.actor, rec.ip, rec.detail])).digest('hex');

// Plain, short, secret-free values only.
function clean(detail) {
  const out = {};
  for (const [k, v] of Object.entries(detail && typeof detail === 'object' ? detail : {}).slice(0, 12)) {
    if (/pass|token|secret|cookie|hash/i.test(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 40).map((x) => secrets.redact(String(x)).slice(0, 80));
    else if (v != null) out[k] = secrets.redact(String(v)).slice(0, 200);
  }
  return out;
}

function lastLine(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    return lines[lines.length - 1] || null;
  } catch {
    return null;
  }
}
function loadLast() {
  if (lastHash) return lastHash;
  const fl = files();
  for (let i = fl.length - 1; i >= 0 && !lastHash; i--) {
    const line = lastLine(fl[i].file);
    try {
      if (line) lastHash = JSON.parse(line).hash;
    } catch {}
  }
  return (lastHash = lastHash || GENESIS);
}

function rotate() {
  const n = (archives().pop() || 0) + 1;
  fs.renameSync(current(), archive(n));
  const all = archives();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
    try {
      fs.unlinkSync(archive(old));
    } catch {}
  }
}

// Add a record. Never throws: a log that cannot be written must not stop what it describes.
function record(type, { actor = 'user', ip = '', detail = {} } = {}) {
  try {
    fs.mkdirSync(dir(), { recursive: true });
    const prev = loadLast();
    const rec = { ts: new Date().toISOString(), type: String(type).slice(0, 40), actor: String(actor).slice(0, 40), ip: String(ip || '').slice(0, 64), detail: clean(detail) };
    rec.prev = prev;
    rec.hash = hashOf(prev, rec);
    try {
      if (fs.statSync(current()).size >= maxBytes) rotate();
    } catch {}
    fs.appendFileSync(current(), `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    lastHash = rec.hash;
    return rec;
  } catch (e) {
    console.error(`Audit log not written: ${e.message}`);
    return null;
  }
}

// For records anyone can trigger without logging in (failed logins): at most one record per key
// per window, carrying how many more were left out, and at most `globalMax` per window overall,
// so a flood cannot rotate real history out of the log. Counts are kept in memory only.
const bursts = new Map();
let globalBurst = { at: 0, n: 0 };
function recordLimited(type, key, opts, { windowMs = 60_000, globalMax = 30 } = {}) {
  const now = Date.now();
  const k = `${type}\0${key}`;
  const b = bursts.get(k);
  if (b && now - b.at < windowMs) {
    b.skipped++;
    return null;
  }
  if (now - globalBurst.at >= windowMs) globalBurst = { at: now, n: 0 };
  if (globalBurst.n >= globalMax) {
    if (b) b.skipped++;
    return null;
  }
  globalBurst.n++;
  if (bursts.size > 500) for (const [kk, v] of bursts) if (now - v.at >= windowMs) bursts.delete(kk);
  const skipped = b ? b.skipped : 0;
  bursts.set(k, { at: now, skipped: 0 });
  const detail = { ...((opts && opts.detail) || {}) };
  if (skipped) detail.alsoFailed = skipped;
  return record(type, { ...opts, detail });
}

// The newest records, newest first.
function recent(limit = 50) {
  limit = Math.max(1, Math.min(500, Number(limit) || 50));
  const out = [];
  const fl = files();
  for (let i = fl.length - 1; i >= 0 && out.length < limit; i--) {
    let lines = [];
    try {
      lines = fs.readFileSync(fl[i].file, 'utf8').split('\n').filter(Boolean);
    } catch {}
    for (let j = lines.length - 1; j >= 0 && out.length < limit; j--) {
      try {
        out.push(JSON.parse(lines[j]));
      } catch {}
    }
  }
  return out;
}

// Check every link. { ok, records, files, broken: null | { file, line, reason } }.
function verify() {
  const fl = files();
  let expect = null; // null: take the first record's own prev (older files were dropped)
  if (!fl.length || fl[0].n <= 1) expect = GENESIS;
  let records = 0;
  for (const { file, n } of fl) {
    let lines = [];
    try {
      lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch (e) {
      return { ok: false, records, files: fl.length, broken: { file: path.basename(file), line: 0, reason: `Cannot read the file: ${e.code || e.message}` } };
    }
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      const at = (reason) => ({ ok: false, records, files: fl.length, broken: { file: path.basename(file), line: i + 1, reason } });
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        return at('The line is not valid JSON');
      }
      if (!rec || typeof rec.prev !== 'string' || typeof rec.hash !== 'string') return at('The record is missing its hash');
      if (expect === null) expect = rec.prev;
      if (rec.prev !== expect) return at('The link to the record before it does not match (a record was changed, removed or moved)');
      if (hashOf(rec.prev, rec) !== rec.hash) return at('The record does not match its hash (it was edited)');
      expect = rec.hash;
      records++;
    }
    void n;
  }
  return { ok: true, records, files: fl.length, broken: null };
}

module.exports = { record, recordLimited, _resetLimits: () => { bursts.clear(); globalBurst = { at: 0, n: 0 }; }, recent, verify, GENESIS, _reset: () => (lastHash = null), _setMax: (n) => (maxBytes = n) };
