'use strict';
// L'archivio dei titoli: una sola richiesta per titolo, anche dopo un riavvio (con Redis).
// Usa un Redis finto in memoria, oppure quello vero indicato in TEST_REDIS_URL.
const http = require('http');
const net = require('net');
const assert = require('assert');

const calls = [];
let extraFilm = false;
const film = i => ({ id: `tt${100 + i}`, type: 'movie', name: `Film ${i}` });

const web = http.createServer((req, res) => {
  const J = (o, s = 200) => { res.statusCode = s; res.end(JSON.stringify(o)); };
  const u = req.url.split('?')[0];
  if (u === '/manifest.json') return J({ id: 'a', name: 'A', catalogs: [{ type: 'movie', id: 'top', name: 'Top' }] });
  if (u === '/catalog/movie/top.json') return J({ metas: Array.from({ length: extraFilm ? 6 : 5 }, (_, i) => film(i)) });
  calls.push(u);
  if (u.startsWith('/cinemeta/meta/')) return J({ meta: { genres: ['Comedy'] } });
  const id = /^\/tmdb\/find\/tt(\d+)$/.exec(u);
  if (id) return J({ movie_results: [{ id: Number(id[1]), title: 'IT', overview: `Trama ${id[1]}`, poster_path: '/p.jpg' }] });
  return J({}, 404);
});

let blob = null;
const fakeRedis = net.createServer(s => {
  let buf = Buffer.alloc(0);
  s.on('error', () => {});
  s.on('data', d => {
    buf = Buffer.concat([buf, d]);
    const args = []; let p = buf.indexOf('\r\n') + 2;
    const n = Number(buf.toString('utf8', 1, p - 2));
    for (let i = 0; i < n; i++) {
      const e = buf.indexOf('\r\n', p); if (e < 0) return;
      const len = Number(buf.toString('utf8', p + 1, e));
      if (buf.length < e + 2 + len + 2) return;
      args.push(buf.subarray(e + 2, e + 2 + len)); p = e + 2 + len + 2;
    }
    if (String(args[0]) === 'SET') { blob = Buffer.from(args[2]); s.write('+OK\r\n'); }
    else if (blob) { s.write(`$${blob.length}\r\n`); s.write(blob); s.write('\r\n'); }
    else s.write('$-1\r\n');
  });
});

// Moduli ricaricati da zero = server riavviato con memoria vuota
function boot() {
  for (const k of Object.keys(require.cache)) if (/[\\/]lib[\\/]/.test(k)) delete require.cache[k];
  return { store: require('../lib/store'), getIndex: require('../lib/aggregator').getIndex };
}

(async () => {
  await new Promise(r => web.listen(0, '127.0.0.1', r));
  await new Promise(r => fakeRedis.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${web.address().port}`;
  Object.assign(process.env, { TMDB_API: `${base}/tmdb`, TMDB_API_KEY: 'k', CINEMETA_URL: `${base}/cinemeta`,
    REDIS_URL: process.env.TEST_REDIS_URL || `redis://127.0.0.1:${fakeRedis.address().port}` });
  const cfg = { addons: [base], movie: ['commedia'], series: [], pages: 1, sort: 'popular', enrich: true, enrichLimit: 300, itDescription: true };
  const check = (data, n) => {
    const l = data.index.movie.commedia;
    assert.equal(l.length, n); assert(l.every(m => m.description === `Trama ${m.id.slice(2)}`));
  };

  let app = boot();
  check(await app.getIndex('1', cfg), 5);
  assert.equal(calls.length, 10, 'primo avvio: genere + trama per 5 titoli');
  check(await app.getIndex('2', cfg), 5);
  assert.equal(calls.length, 10, 'ricostruzione: nessuna nuova richiesta');
  await app.store.save();

  app = boot(); extraFilm = true;
  check(await app.getIndex('1', cfg), 6);
  assert.deepEqual(calls.slice(10).sort(), ['/cinemeta/meta/movie/tt105.json', '/tmdb/find/tt105'], 'dopo il riavvio: solo il titolo nuovo');

  // Redis irraggiungibile: l'addon funziona lo stesso, solo in memoria
  process.env.REDIS_URL = 'redis://127.0.0.1:1';
  const log = console.error; console.error = () => {};
  app = boot();
  check(await app.getIndex('1', cfg), 6);
  await app.store.save();
  console.error = log;
  assert.equal(app.store.info().persistent, 'Redis non raggiungibile');

  console.log('✅ Archivio titoli: test superati');
  process.exit(0);
})().catch(e => { console.error('❌', e); process.exit(1); });
