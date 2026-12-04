'use strict';
// Images pasted into the message box. Stored as files under <data>/uploads so the chat
// history stays small; the runner reads them back when it sends a turn.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.IDE_DATA_DIR || path.join(__dirname, '..', 'data');
const DIR = path.join(DATA_DIR, 'uploads');
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_BYTES = 5 * 1024 * 1024; // the API's limit per image
const MAX_COUNT = 6;

// Check magic bytes so a file named .png really is one.
function sniff(buf) {
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 6 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// images: [{ data: base64 }] from the browser. Returns [{ id, mime }] or throws a message to show.
function saveAll(images) {
  if (!Array.isArray(images) || !images.length) return [];
  if (images.length > MAX_COUNT) throw new Error(`At most ${MAX_COUNT} images per message`);
  const bufs = images.map((im, i) => {
    const b64 = String((im && im.data) || '').replace(/^data:[^,]*,/, '');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new Error(`Image ${i + 1} is empty`);
    if (buf.length > MAX_BYTES) throw new Error(`Image ${i + 1} is over 5 MB`);
    const mime = sniff(buf);
    if (!mime) throw new Error(`Image ${i + 1} is not a PNG, JPEG, GIF or WebP`);
    return { buf, mime };
  });
  fs.mkdirSync(DIR, { recursive: true });
  return bufs.map(({ buf, mime }) => {
    const id = `${crypto.randomUUID()}.${TYPES[mime]}`;
    fs.writeFileSync(path.join(DIR, id), buf);
    return { id, mime };
  });
}

const ID = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
function file(id) {
  if (!ID.test(String(id))) return null;
  const p = path.join(DIR, id);
  return fs.existsSync(p) ? p : null;
}
function mimeOf(id) {
  return Object.keys(TYPES).find((m) => String(id).endsWith('.' + TYPES[m])) || 'application/octet-stream';
}
// Content blocks for the Messages API.
function blocks(images) {
  return (images || [])
    .map((im) => {
      const p = file(im.id);
      return p && { type: 'image', source: { type: 'base64', media_type: im.mime || mimeOf(im.id), data: fs.readFileSync(p).toString('base64') } };
    })
    .filter(Boolean);
}
function removeAll(images) {
  for (const im of images || []) {
    const p = file(im.id);
    if (p) fs.rmSync(p, { force: true });
  }
}

module.exports = { saveAll, file, mimeOf, blocks, removeAll, MAX_BYTES, MAX_COUNT };
