import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../server/engine/store.js';

// Valida la consulta Node embebida en scripts/latencia-vps.sh contra una base temporal creada con el propio store.
const script = readFileSync(new URL('../../scripts/latencia-vps.sh', import.meta.url), 'utf8');
const body = script.split("<<'NODE'\n")[1].split('\nNODE\n')[0];
const run = (path, days = '4') => spawnSync(process.execPath, ['--no-warnings', '-'], { input: body, encoding: 'utf8', env: { ...process.env, FS_ENGINE_DB: path, FS_LATENCIA_DIAS: days } });
const parse = (out) => Object.fromEntries(out.trim().split('\n').slice(1).map((l) => { const c = l.split(' | '); return [`${c[0]}|${c[1]}`, c.slice(2)]; }));

test('latencia-vps: p50/p90 por venue de cada paso, desfase entre fills y «sin dato» para las órdenes sin tiempos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-lat-'));
  const path = join(dir, 'engine.db');
  try {
    const store = openStore(path);
    const t0 = Date.now() - 3600e3;
    // 3 operaciones nuevas (con tiempos) y una antigua (sin ellos). TxFlow envía 500 ms tras crear la op; RISEx 1,3 s tras el fill de TxFlow
    const ops = [
      { id: 'a', sendTx: 500, fillTx: 900, sendRx: 2200, fillRx: 4600, rx: { permit: 300, post: 800 }, tx: { queue: 5, sign: 20, post: 380 } },
      { id: 'b', sendTx: 600, fillTx: 1100, sendRx: 2500, fillRx: 4900, rx: { permit: 500, post: 1000 }, tx: { queue: 15, sign: 30, post: 480 } },
      { id: 'c', sendTx: 700, fillTx: 1300, sendRx: 2800, fillRx: 5400, rx: { permit: 700, post: 1200 }, tx: { queue: 25, sign: 40, post: 580 } },
    ];
    for (const [i, o] of ops.entries()) {
      const created = t0 + i * 10_000;
      store.createOp({ id: o.id, kind: 'pair', owner: 'bot:spread-XAU', asset: 'XAU', plan: {}, ts: created });
      store.recordOrder({ venue: 'txflow', cloid: `t${o.id}`, opId: o.id, asset: 'XAU', side: 'sell', size: 1, ts: created + o.sendTx });
      store.recordOrder({ venue: 'risex', cloid: `r${o.id}`, opId: o.id, asset: 'XAU', side: 'buy', size: 1, ts: created + o.sendRx });
      store.setOrderTimings('txflow', `t${o.id}`, { queueMs: o.tx.queue, signMs: o.tx.sign, postMs: o.tx.post }, created + o.sendTx + o.tx.post);
      store.setOrderTimings('risex', `r${o.id}`, { queueMs: 0, permitMs: o.rx.permit, postMs: o.rx.post, noncePre: i === 0 ? 0 : 1, retries: 0 }, created + o.sendRx + o.rx.post);
      store.insertVenueFill({ venue: 'txflow', venueId: `ft${o.id}`, asset: 'XAU', ts: created + o.fillTx, side: 'sell', qty: 1, px: 100, fee: 0 });
      store.insertVenueFill({ venue: 'risex', venueId: `fr${o.id}`, asset: 'XAU', ts: created + o.fillRx, side: 'buy', qty: 1, px: 100, fee: 0 });
    }
    for (const f of store.venueFills('risex', 0).concat(store.venueFills('txflow', 0))) store.linkVenueFill(f.id, f.venueId.slice(2), 'cloid');
    // una op vieja (anterior a la medición): orden sin tiempos y sin fill
    store.createOp({ id: 'old', kind: 'pair', owner: 'bot:spread-XAU', asset: 'XAU', plan: {}, ts: t0 + 60_000 });
    store.recordOrder({ venue: 'risex', cloid: 'rold', opId: 'old', asset: 'XAU', side: 'buy', size: 1, ts: t0 + 61_000 });
    // una rechazada no cuenta, y una fuera del periodo tampoco
    store.recordOrder({ venue: 'risex', cloid: 'rrej', opId: 'a', asset: 'XAU', side: 'buy', size: 1, ts: t0 + 100 });
    store.markOrderRejected('risex', 'rrej');
    store.createOp({ id: 'ancient', kind: 'pair', owner: 'x', asset: 'XAU', plan: {}, ts: t0 - 10 * 86400e3 });
    store.recordOrder({ venue: 'risex', cloid: 'rancient', opId: 'ancient', asset: 'XAU', side: 'buy', size: 1, ts: t0 - 10 * 86400e3 + 1000 });
    store.close();

    const r = run(path);
    assert.equal(r.status, 0, r.stderr);
    const m = parse(r.stdout);
    // txflow: 3 órdenes. creada->envío 500/600/700 -> p50 600, p90 680
    assert.deepEqual(m['txflow|op_creada->envio'], ['3', '600', '680']);
    assert.deepEqual(m['txflow|cola_peticiones'], ['3', '15', '23']);
    assert.deepEqual(m['txflow|respuesta_post'], ['3', '480', '560']);
    assert.deepEqual(m['txflow|envio->fill_venue'], ['3', '500', '580']); // 400, 500, 600
    // risex: 4 órdenes (3 con tiempos + la vieja); la rechazada y la antigua no entran
    assert.equal(m['risex|op_creada->envio'][0], '4');
    assert.deepEqual(m['risex|permiso_nonce_firma'], ['3', '500', '660']);
    assert.deepEqual(m['risex|respuesta_post'], ['3', '1000', '1160']);
    assert.deepEqual(m['risex|envio->fill_venue'], ['3', '2400', '2560']); // 2400, 2400, 2600
    assert.deepEqual(m['risex|nonce_precargado(%)'].slice(0, 2), ['3', '67']);
    // desfase RISEx - TxFlow: 3700, 3800, 4100
    assert.deepEqual(m['ambos|desfase_fill_risex-txflow'], ['3', '3800', '4040']);
    // el periodo recorta: con 0 días no queda nada y no rompe
    assert.match(run(path, '0').stdout, /sin órdenes en el periodo|sin dato/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('latencia-vps: una base anterior a las columnas de tiempos no rompe: todo «sin dato»', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-lat2-'));
  const path = join(dir, 'engine.db');
  try {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE ops (id TEXT PRIMARY KEY, created_ts INTEGER)');
    db.exec('CREATE TABLE op_orders (venue TEXT, cloid TEXT, op_id TEXT, asset TEXT, side TEXT, size REAL, ts INTEGER, reduce_only INTEGER, status TEXT)');
    db.exec('CREATE TABLE venue_fills (id INTEGER PRIMARY KEY, venue TEXT, op_id TEXT, ts INTEGER)');
    const now = Date.now();
    db.exec(`INSERT INTO ops VALUES ('o1', ${now - 5000})`);
    db.exec(`INSERT INTO op_orders (venue, cloid, op_id, asset, side, size, ts) VALUES ('risex', 'c', 'o1', 'XAU', 'buy', 1, ${now - 4000})`);
    db.close();
    const r = run(path);
    assert.equal(r.status, 0, r.stderr);
    const m = parse(r.stdout);
    assert.deepEqual(m['risex|permiso_nonce_firma'], ['0', 'sin dato', 'sin dato']);
    assert.deepEqual(m['risex|op_creada->envio'], ['1', '1000', '1000']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
