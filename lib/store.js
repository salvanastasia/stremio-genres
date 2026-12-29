'use strict';

// Archivio dei titoli già visti (trama italiana e generi): ogni titolo viene chiesto una volta sola.
// Vive in memoria; con REDIS_URL viene anche salvato su Redis/Key Value, così resta disponibile
// quando il server si spegne e riparte (es. piano gratuito di Render).

const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { promisify } = require('util');
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const DAY = 24 * 60 * 60 * 1000;
const FOUND = 30 * DAY;    // dati completi: si ricontrollano una volta al mese
const MISSING = 3 * DAY;   // trama non ancora disponibile: si riprova dopo qualche giorno
const MAX = 20000;
const SAVE_DELAY = 10000;
const KEY = 'stremio-genres:titles:v1';

const map = new Map();     // chiave -> { v, exp }
const inflight = new Map();
const stats = { fromCache: 0, requested: 0 };

function redisUrl() { return (process.env.REDIS_URL || '').trim(); }

// ---------- client Redis minimo (una connessione per operazione) ----------

// Legge una risposta RESP da buf; null se è incompleta.
function parseReply(buf, pos) {
  const nl = buf.indexOf('\r\n', pos);
  if (nl < 0) return null;
  const line = buf.toString('utf8', pos + 1, nl);
  const t = String.fromCharCode(buf[pos]);
  if (t === '-') return { error: line, end: nl + 2 };
  if (t === '$') {
    const len = Number(line);
    if (len < 0) return { value: null, end: nl + 2 };
    if (buf.length < nl + 2 + len + 2) return null;
    return { value: buf.subarray(nl + 2, nl + 2 + len), end: nl + 2 + len + 2 };
  }
  return { value: line, end: nl + 2 };
}

function redis(...args) {
  return new Promise((resolve, reject) => {
    const u = new URL(redisUrl());
    const cmds = [];
    if (u.password) cmds.push(['AUTH', ...(u.username ? [decodeURIComponent(u.username)] : []), decodeURIComponent(u.password)]);
    cmds.push(args);
    const opts = { host: u.hostname, port: Number(u.port) || 6379 };
    const sock = u.protocol === 'rediss:' ? tls.connect({ ...opts, servername: u.hostname }) : net.connect(opts);
    const done = (err, v) => { clearTimeout(timer); sock.destroy(); if (err) reject(err); else resolve(v); };
    const timer = setTimeout(() => done(new Error('Redis non risponde')), 5000);
    const chunks = [];
    for (const c of cmds) {
      sock.write(`*${c.length}\r\n`);
      for (const a of c) {
        const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
        sock.write(`$${b.length}\r\n`); sock.write(b); sock.write('\r\n');
      }
    }
    sock.on('data', d => {
      chunks.push(d);
      const buf = Buffer.concat(chunks);
      let pos = 0, r;
      for (let i = 0; i < cmds.length; i++) {
        r = parseReply(buf, pos);
        if (!r) return;
        if (r.error) return done(new Error(`Redis: ${r.error}`));
        pos = r.end;
      }
      done(null, r.value);
    });
    sock.on('error', done);
    sock.on('close', () => done(new Error('Redis: connessione chiusa')));
  });
}

// ---------- caricamento e salvataggio ----------

let loaded = false, loading = null, timer = null, dirty = false;

async function load() {
  const raw = await redis('GET', KEY);
  if (raw) {
    let list = [];
    try { list = JSON.parse(await gunzip(raw)); } catch { /* archivio illeggibile: si riparte da zero */ }
    for (const [k, v, exp] of list) if (!map.has(k)) map.set(k, { v, exp });
  }
  loaded = true;
}

// Attende il primo caricamento. Se Redis non risponde l'addon funziona comunque in memoria.
function ready() {
  if (!redisUrl() || loaded) return Promise.resolve();
  if (!loading) {
    loading = load().catch(e => console.error('Archivio titoli non caricato:', e.message));
  }
  return loading;
}

async function save() {
  clearTimeout(timer); timer = null;
  if (!dirty || !redisUrl()) return;
  try {
    if (!loaded) await load(); // mai sovrascrivere un archivio che non si è riusciti a leggere
    dirty = false;
    const body = await gzip(JSON.stringify([...map].map(([k, e]) => [k, e.v, e.exp])));
    await redis('SET', KEY, body);
  } catch (e) {
    dirty = true;
    console.error('Archivio titoli non salvato:', e.message);
  }
}

function put(k, v, ttl) {
  map.delete(k);
  while (map.size >= MAX) map.delete(map.keys().next().value);
  // scadenze sparse (±20%), così i titoli non vanno ricontrollati tutti insieme
  map.set(k, { v, exp: Date.now() + Math.round(ttl * (0.8 + Math.random() * 0.4)) });
  dirty = true;
  if (redisUrl() && !timer) { timer = setTimeout(save, SAVE_DELAY); timer.unref(); }
}

function has(k) { const e = map.get(k); return !!e && Date.now() < e.exp; }

// Valore in archivio oppure fn(). isComplete(v) decide per quanto tenerlo.
// Gli errori non vengono archiviati; se c'è un dato scaduto si usa quello.
async function remember(k, fn, isComplete) {
  await ready();
  const old = map.get(k);
  if (has(k)) { stats.fromCache++; return old.v; }
  if (inflight.has(k)) return inflight.get(k);
  stats.requested++;
  const p = (async () => {
    try {
      const v = await fn();
      put(k, v, isComplete(v) ? FOUND : MISSING);
      return v;
    } catch (e) {
      if (old && !e.fatal) return old.v;
      throw e;
    } finally { inflight.delete(k); }
  })();
  inflight.set(k, p);
  return p;
}

function info() {
  return { titles: map.size, ...stats, persistent: !redisUrl() ? false : loaded ? true : 'Redis non raggiungibile' };
}

module.exports = { remember, ready, has, save, info };
