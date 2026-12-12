// Photo Vote server. No dependencies. Run: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8787;
const HOST = process.env.HOST || '127.0.0.1';      // hosted: 0.0.0.0
const ADMIN_KEY = process.env.ADMIN_KEY || '';     // hosted: required secret for /admin
const ROOT = __dirname;
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const PHOTOS = path.join(DATA, 'photos');
const DB_FILE = path.join(DATA, 'db.json');
const PUBLIC = path.join(ROOT, 'public');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TITLE = 200;
const MAX_PER_TOKEN = 10;
const MAX_TOTAL = 300;

fs.mkdirSync(PHOTOS, { recursive: true });
let db = { photos: [] };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { /* fresh start */ }

function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.js': 'text/javascript', '.css': 'text/css' };

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// The tunnel connects from 127.0.0.1, so loopback alone is not enough.
// Admin = Host is localhost AND no proxy headers present.
function isAdmin(req) {
  if (ADMIN_KEY) {
    // Hosted mode: a secret key is required (header or ?key=).
    const given = String(req.headers['x-admin-key'] || new URL(req.url, 'http://x').searchParams.get('key') || '');
    const a = Buffer.from(given), b = Buffer.from(ADMIN_KEY);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const host = (req.headers.host || '').split(':')[0];
  const local = host === 'localhost' || host === '127.0.0.1';
  const proxied = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['cf-ray'];
  return local && !proxied;
}

// Public view is anonymous: per-photo vote counts are NEVER sent to the public.
// Only the overall number of votes cast is shared.
function view(token) {
  return {
    photos: db.photos.map(p => ({
      id: p.id,
      title: p.title,
      ts: p.ts,
      voted: !!token && p.votes.includes(token),
      mine: !!token && p.owner === token,
    })),
    totalVotes: db.photos.reduce((n, p) => n + p.votes.length, 0),
  };
}

// Admin view includes per-photo counts.
function adminView() {
  return db.photos.map(p => ({ id: p.id, title: p.title, ts: p.ts, votes: p.votes.length }));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function csvCell(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }

// Minimal zip writer (store method, no compression; JPEGs are already compressed).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  files.forEach(f => {
    const name = Buffer.from(f.name, 'utf8'), crc = crc32(f.data), size = f.data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    parts.push(lh, name, f.data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += 30 + name.length + size;
  });
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

function exportZip() {
  const ranked = [...db.photos].sort((a, b) => b.votes.length - a.votes.length);
  const rows = ['rank,votes,title,file,uploaded'];
  const files = [];
  ranked.forEach((p, i) => {
    const file = `photos/${String(i + 1).padStart(2, '0')}_${p.id}.jpg`;
    files.push({ name: file, data: fs.readFileSync(path.join(PHOTOS, p.id + '.jpg')) });
    rows.push([i + 1, p.votes.length, csvCell(p.title), csvCell(file), new Date(p.ts).toISOString()].join(','));
  });
  files.unshift({ name: 'results.csv', data: Buffer.from(rows.join('\n') + '\n') });
  return zip(files);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/screen' || p === '/admin')) {
      if (p === '/admin' && !isAdmin(req)) return send(res, 404, 'Not found', 'text/plain');
      const f = p === '/' ? 'index.html' : p.slice(1) + '.html';
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, f)), MIME['.html']);
    }

    if (req.method === 'GET' && p === '/api/photos') {
      return send(res, 200, view(url.searchParams.get('token')));
    }

    if (req.method === 'GET' && /^\/photos\/[a-f0-9]+\.jpg$/.test(p)) {
      const file = path.join(PHOTOS, path.basename(p));
      if (!fs.existsSync(file)) return send(res, 404, 'Not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(file).pipe(res);
    }

    if (req.method === 'POST' && p === '/api/photo') {
      const token = url.searchParams.get('token') || '';
      const title = (url.searchParams.get('title') || '').trim();
      if (token.length < 8) return send(res, 400, { error: 'missing token' });
      if (!title) return send(res, 400, { error: 'Please enter a title.' });
      if (title.length > MAX_TITLE) return send(res, 400, { error: `Title must be ${MAX_TITLE} characters or fewer.` });
      if (db.photos.length >= MAX_TOTAL) return send(res, 429, { error: 'Photo limit reached.' });
      if (db.photos.filter(x => x.owner === token).length >= MAX_PER_TOKEN) {
        return send(res, 429, { error: `Limit of ${MAX_PER_TOKEN} photos per person reached.` });
      }
      let body;
      try { body = await readBody(req, MAX_BYTES); } catch (e) { return send(res, 413, { error: 'Photo too large.' }); }
      if (body.length < 4 || body[0] !== 0xFF || body[1] !== 0xD8 || body[2] !== 0xFF) {
        return send(res, 400, { error: 'Photo must be a JPEG.' });
      }
      const id = crypto.randomBytes(8).toString('hex');
      fs.writeFileSync(path.join(PHOTOS, id + '.jpg'), body);
      db.photos.push({ id, title, ts: Date.now(), owner: token, votes: [] });
      save();
      return send(res, 200, { ok: true, id });
    }

    if (req.method === 'POST' && p === '/api/vote') {
      const body = JSON.parse((await readBody(req, 4096)).toString() || '{}');
      const photo = db.photos.find(x => x.id === body.id);
      if (!photo || !body.token || String(body.token).length < 8) return send(res, 400, { error: 'bad request' });
      if (photo.owner === body.token) return send(res, 403, { error: 'You cannot vote on your own photo.' });
      const i = photo.votes.indexOf(body.token);
      if (i >= 0) photo.votes.splice(i, 1); else photo.votes.push(body.token);
      save();
      return send(res, 200, { ok: true, voted: i < 0 });
    }

    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req)) return send(res, 404, 'Not found', 'text/plain');
      if (req.method === 'DELETE' && /^\/api\/admin\/photo\/[a-f0-9]+$/.test(p)) {
        const id = path.basename(p);
        const i = db.photos.findIndex(x => x.id === id);
        if (i < 0) return send(res, 404, { error: 'not found' });
        db.photos.splice(i, 1);
        try { fs.unlinkSync(path.join(PHOTOS, id + '.jpg')); } catch (e) { /* already gone */ }
        save();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/admin/photos') {
        return send(res, 200, adminView());
      }
      if (req.method === 'GET' && p === '/api/admin/export.zip') {
        const z = exportZip();
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="photo-vote-results.zip"', 'Content-Length': z.length });
        return res.end(z);
      }
    }

    send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, HOST, () => console.log(`Photo Vote listening on ${HOST}:${PORT}`));
