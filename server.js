'use strict';
// Juomapeli multiplayer server. No dependencies: Node's own http, fs and crypto.
// Each room is one JSON file under DATA_DIR. Players write only their own row, proven by a token
// that only their phone knows (the server keeps a hash of it).

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || '/data';
const ROOMS_DIR = path.join(DATA_DIR, 'rooms');
const PUBLIC_FILE = process.env.PUBLIC_FILE || path.join(__dirname, 'public', 'index.html');
const KEEP_DAYS = Number(process.env.KEEP_DAYS) || 30;
const MAX_BODY = 256 * 1024;
const MAX_PLAYERS = 60;
const MAX_ENTRIES = 600;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJ-NP-Z2-9]{4}$/;
const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const DAY = 86400000;

fs.mkdirSync(ROOMS_DIR, { recursive: true });

/* ---------- helpers ---------- */
function clean(s, max) {
  if (typeof s !== 'string') return '';
  return s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function roomFile(code) { return path.join(ROOMS_DIR, code + '.json'); }
function newCode() {
  let c = '';
  const b = crypto.randomBytes(4);
  for (let i = 0; i < 4; i++) c += CODE_CHARS[b[i] % CODE_CHARS.length];
  return c;
}
async function readRoom(code) {
  try { return JSON.parse(await fsp.readFile(roomFile(code), 'utf8')); }
  catch (e) { return null; }
}
async function writeRoom(room) {
  const file = roomFile(room.code);
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(room));
  await fsp.rename(tmp, file);
}
// One write at a time per room, so two phones saving at once never lose each other's rows.
const locks = new Map();
function withRoomLock(code, fn) {
  const prev = locks.get(code) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(code, next.finally(() => { if (locks.get(code) === next) locks.delete(code); }));
  return next;
}
function publicRoom(room) {
  return {
    code: room.code,
    name: room.name,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    players: Object.values(room.players).map((p) => ({
      id: p.id, name: p.name, joinedAt: p.joinedAt, homeAt: p.homeAt || null,
      updatedAt: p.updatedAt, entries: p.entries
    }))
  };
}
function normEntries(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (!e || typeof e.t !== 'number' || !isFinite(e.t)) continue;
    if (e.kind !== 'drink' && e.kind !== 'water') continue;
    const id = clean(String(e.id || ''), 40);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const type = clean(e.type, 30);
    out.push({ id, t: Math.round(e.t), kind: e.kind, type: type || null });
  }
  out.sort((a, b) => a.t - b.t);
  return out.slice(-MAX_ENTRIES);
}

/* ---------- tiny rate limit for room creation ---------- */
const hits = new Map();
function allowCreate(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  if (list.length >= 30) { hits.set(ip, list); return false; }
  list.push(now); hits.set(ip, list);
  return true;
}

/* ---------- http ---------- */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, authorization',
  'Access-Control-Max-Age': '86400'
};
function send(res, status, body, extra) {
  const json = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow'
  }, CORS, extra || {}));
  res.end(json);
}
function fail(res, status, msg) { send(res, status, { error: msg }); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function bearer(req) {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (p === '/healthz') return send(res, 200, { ok: true });

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    try {
      const html = await fsp.readFile(PUBLIC_FILE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow' });
      return res.end(html);
    } catch (e) { return fail(res, 404, 'Peliä ei löytynyt'); }
  }
  if (req.method === 'GET' && p === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('User-agent: *\nDisallow: /\n');
  }

  // POST /api/rooms  {name}
  if (p === '/api/rooms' && req.method === 'POST') {
    if (!allowCreate(clientIp(req))) return fail(res, 429, 'Liian monta uutta porukkaa. Yritä hetken päästä.');
    const body = await readBody(req);
    const name = clean(body.name, 40) || 'Porukka';
    let code = '';
    for (let i = 0; i < 20; i++) {
      const c = newCode();
      if (!fs.existsSync(roomFile(c))) { code = c; break; }
    }
    if (!code) return fail(res, 503, 'Koodia ei saatu luotua. Yritä uudelleen.');
    const now = Date.now();
    const room = { code, name, createdAt: now, updatedAt: now, players: {} };
    await withRoomLock(code, () => writeRoom(room));
    return send(res, 201, publicRoom(room));
  }

  const m = p.match(/^\/api\/rooms\/([A-Za-z0-9]{4})(?:\/players\/([A-Za-z0-9_-]+))?$/);
  if (!m) return fail(res, 404, 'Ei löydy');
  const code = m[1].toUpperCase();
  const pid = m[2];
  if (!CODE_RE.test(code)) return fail(res, 404, 'Porukkaa ei löytynyt');

  if (!pid && req.method === 'GET') {
    const room = await readRoom(code);
    if (!room) return fail(res, 404, 'Porukkaa ei löytynyt');
    return send(res, 200, publicRoom(room));
  }

  if (pid && (req.method === 'PUT' || req.method === 'DELETE')) {
    if (!ID_RE.test(pid)) return fail(res, 400, 'Virheellinen pelaaja');
    const token = bearer(req);
    if (token.length < 16 || token.length > 128) return fail(res, 401, 'Tunniste puuttuu');
    const body = req.method === 'PUT' ? await readBody(req) : {};
    return withRoomLock(code, async () => {
      const room = await readRoom(code);
      if (!room) return fail(res, 404, 'Porukkaa ei löytynyt');
      const existing = room.players[pid];
      if (existing && existing.tokenHash !== sha(token)) return fail(res, 403, 'Tämä pelaaja kuuluu toiselle puhelimelle');
      const now = Date.now();
      if (req.method === 'DELETE') {
        if (existing) { delete room.players[pid]; room.updatedAt = now; await writeRoom(room); }
        return send(res, 200, publicRoom(room));
      }
      if (!existing && Object.keys(room.players).length >= MAX_PLAYERS) return fail(res, 409, 'Porukka on täynnä');
      const name = clean(body.name, 24) || 'Nimetön';
      const homeAt = typeof body.homeAt === 'number' && isFinite(body.homeAt) ? Math.round(body.homeAt) : null;
      room.players[pid] = {
        id: pid,
        name,
        tokenHash: existing ? existing.tokenHash : sha(token),
        joinedAt: existing ? existing.joinedAt : now,
        updatedAt: now,
        homeAt,
        entries: normEntries(body.entries)
      };
      room.updatedAt = now;
      await writeRoom(room);
      return send(res, 200, publicRoom(room));
    });
  }

  return fail(res, 405, 'Ei sallittu');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e && e.status ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) fail(res, status, status === 413 ? 'Liian suuri pyyntö' : 'Palvelinvirhe');
  });
});

/* ---------- cleanup: rooms untouched for KEEP_DAYS are deleted ---------- */
async function cleanup() {
  try {
    const files = await fsp.readdir(ROOMS_DIR);
    const limit = Date.now() - KEEP_DAYS * DAY;
    for (const f of files) {
      const full = path.join(ROOMS_DIR, f);
      if (f.endsWith('.tmp')) { await fsp.unlink(full).catch(() => {}); continue; }
      if (!f.endsWith('.json')) continue;
      const st = await fsp.stat(full).catch(() => null);
      if (st && st.mtimeMs < limit) await fsp.unlink(full).catch(() => {});
    }
  } catch (e) { console.error('cleanup', e); }
}
cleanup();
setInterval(cleanup, 6 * 3600000).unref();

server.listen(PORT, () => console.log('juomapeli listening on ' + PORT + ', data in ' + DATA_DIR));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
