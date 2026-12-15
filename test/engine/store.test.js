import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../server/engine/store.js';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
const fill = (owner, qty, extra = {}) => ({
  opId: 'op1', venue: 'txflow', asset: 'XAU', owner, qty, px: 4000, fee: 0.1, ts: 1000, ...extra,
});

test('fills accumulate ownedQty per owner and in total', () => {
  const s = openStore(':memory:');
  s.recordFill(fill('bot:s1', 0.02));
  s.recordFill(fill('bot:s1', -0.005));
  s.recordFill(fill('manual', 0.01));
  s.recordFill(fill('bot:s1', 5, { venue: 'risex' }));
  close(s.ownedQty('txflow', 'XAU', 'bot:s1'), 0.015);
  close(s.ownedQty('txflow', 'XAU'), 0.025);
  close(s.ownedQty('txflow', 'BTC'), 0);
});

test('ownedQty with a trailing * sums every owner with that prefix', () => {
  const s = openStore(':memory:');
  s.recordFill(fill('bot:s1', 0.02));
  s.recordFill(fill('bot:s2', 0.03));
  s.recordFill(fill('manual', 0.01));
  close(s.ownedQty('txflow', 'XAU', 'bot:*'), 0.05);
  close(s.ownedQty('txflow', 'XAU', 'man*'), 0.01);
});

test('owners lists owners with non-zero net qty on any venue', () => {
  const s = openStore(':memory:');
  s.recordFill(fill('bot:s1', 0.02));
  s.recordFill(fill('bot:s1', -0.02));
  s.recordFill(fill('bot:s2', 0.03, { venue: 'risex' }));
  s.recordFill(fill('manual', 0.01));
  s.recordFill(fill('bot:s3', 1, { asset: 'BTC' }));
  assert.deepEqual(s.owners('XAU').sort(), ['bot:s2', 'manual']);
  assert.deepEqual(s.owners('ETH'), []);
});

test('openOps excludes finished ops', () => {
  const s = openStore(':memory:');
  for (const id of ['a', 'b', 'c', 'd']) s.createOp({ id, kind: 'pair', owner: 'bot:s1', asset: 'XAU', plan: { n: id } });
  s.updateOp('a', { status: 'done' });
  s.updateOp('b', { status: 'failed', detail: 'boom' });
  s.updateOp('c', { status: 'unwound' });
  s.updateOp('d', { status: 'running', step: 'leg1' });
  const open = s.openOps();
  assert.deepEqual(open.map(o => o.id), ['d']);
  assert.equal(open[0].step, 'leg1');
  assert.deepEqual(open[0].plan, { n: 'd' });
});

test('idempotency key is seen once', () => {
  const s = openStore(':memory:');
  assert.equal(s.seenIdempotencyKey('k'), false);
  assert.equal(s.seenIdempotencyKey('k'), true);
});

test('settings round-trip JSON', () => {
  const s = openStore(':memory:');
  assert.deepEqual(s.getSetting('x', { d: 1 }), { d: 1 });
  s.setSetting('x', { a: [1, 2], b: 'c' });
  assert.deepEqual(s.getSetting('x', null), { a: [1, 2], b: 'c' });
});

test('baselines, spreads and paused assets', () => {
  const s = openStore(':memory:');
  assert.equal(s.baseline('risex', 'XAU'), null);
  s.setBaseline('risex', 'XAU', 0.5);
  s.setBaseline('risex', 'XAU', 0.7);
  assert.equal(s.baseline('risex', 'XAU'), 0.7);
  s.clearBaseline('risex', 'XAU');
  assert.equal(s.baseline('risex', 'XAU'), null);
  const row = { asset: 'XAU', buyRisexPct: 0.1, sellRisexPct: -0.1, risexBid: 1, risexAsk: 2, txflowBid: 3, txflowAsk: 4 };
  s.insertSpread({ ...row, ts: 100 });
  s.insertSpread({ ...row, ts: 200 });
  s.insertSpread({ ...row, asset: 'BTC', ts: 300 });
  const rows = s.spreadsSince('XAU', 150);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ts, 200);
  assert.equal(rows[0].txflowAsk, 4);
  s.setPaused('XAU', 'externo');
  assert.deepEqual([...s.pausedAssets()], ['XAU']);
  assert.deepEqual([...s.pauseReasons()], [['XAU', 'externo']]);
  s.recordFill({ opId: 'o', venue: 'risex', asset: 'XAU', owner: 'bot:a', qty: 1, px: 1, fee: 0, ts: 1 });
  s.recordFill({ opId: 'o', venue: 'risex', asset: 'CL', owner: 'manual', qty: 1, px: 1, fee: 0, ts: 1 });
  assert.deepEqual(s.fillAssets(), ['CL', 'XAU']);
  s.setPaused('XAU', null);
  assert.equal(s.pausedAssets().size, 0);
});

test('store survives reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-store-'));
  const path = join(dir, 's.db');
  try {
    const a = openStore(path);
    a.recordFill(fill('manual', 0.3));
    a.setSetting('k', 7);
    a.seenIdempotencyKey('z');
    a.close();
    const b = openStore(path);
    close(b.ownedQty('txflow', 'XAU', 'manual'), 0.3);
    assert.equal(b.getSetting('k', 0), 7);
    assert.equal(b.seenIdempotencyKey('z'), true);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transaction commits all writes or none; fillSeq/fillsSince watermark other ops', () => {
  const s = openStore(':memory:');
  assert.equal(s.fillSeq('XAU'), 0);
  s.recordFill(fill('a', 0.01, { opId: 'op1' }));
  const seq = s.fillSeq('XAU');
  assert.throws(() => s.transaction(() => { s.recordFill(fill('a', 0.5, { opId: 'op2' })); throw new Error('boom'); }), /boom/);
  close(s.ownedQty('txflow', 'XAU', 'a'), 0.01);
  s.transaction(() => s.recordFill(fill('a', 0.02, { opId: 'op1' })));
  assert.equal(s.fillsSince('XAU', seq, 'op1'), 0);
  s.recordFill(fill('b', 0.03, { opId: 'op2' }));
  assert.equal(s.fillsSince('XAU', seq, 'op1'), 1);
  assert.equal(s.fillsSince('BTC', 0, 'op1'), 0);
});

test('pruneSpreads deletes rows older than the cutoff', () => {
  const s = openStore(':memory:');
  const row = { asset: 'XAU', buyRisexPct: 0, sellRisexPct: 0, risexBid: 1, risexAsk: 2, txflowBid: 3, txflowAsk: 4 };
  for (const ts of [100, 200, 300]) s.insertSpread({ ...row, ts });
  s.pruneSpreads(200);
  assert.deepEqual(s.spreadsSince('XAU', 0).map((r) => r.ts), [200, 300]);
});

test('lastSpread returns the newest row of the asset, or null', () => {
  const st = openStore(':memory:');
  assert.equal(st.lastSpread('XAU'), null);
  const row = (asset, ts, v) => ({ asset, ts, buyRisexPct: v, sellRisexPct: -v, risexBid: 1, risexAsk: 2, txflowBid: 3, txflowAsk: 4 });
  st.insertSpread(row('XAU', 1000, 0.1));
  st.insertSpread(row('XAU', 3000, 0.3));
  st.insertSpread(row('XAU', 2000, 0.2));
  st.insertSpread(row('CL', 9000, 0.9));
  assert.equal(st.lastSpread('XAU').ts, 3000);
  assert.equal(st.lastSpread('XAU').buyRisexPct, 0.3);
});

test('spread cycles are stored per asset and mode, newest first, limited', () => {
  const st = openStore(':memory:');
  const c = (over) => ({
    asset: 'XAU', mode: 'paper', targetPct: 50, direction: 'buyRisex', entryTs: 1000, exitTs: 2000, entrySpread: 0.01,
    exitSpread: 0.1, capturedPp: 0.11, feesPct: 0.15, recoveredPct: 73.3, durationS: 1, reason: 'objetivo', ...over,
  });
  st.insertCycle(c({ exitTs: 2000 }));
  st.insertCycle(c({ exitTs: 3000, targetPct: 100 }));
  st.insertCycle(c({ mode: 'real', exitTs: 4000, size: 1, pnlUsd: -2 }));
  st.insertCycle(c({ asset: 'CL', exitTs: 5000 }));
  const paper = st.cycles('XAU', 'paper');
  assert.deepEqual(paper.map((x) => x.exitTs), [3000, 2000]);
  assert.equal(paper[0].targetPct, 100);
  assert.equal(st.cycles('XAU', 'paper', 1).length, 1);
  const real = st.cycles('XAU', 'real');
  assert.equal(real.length, 1);
  assert.equal(real[0].pnlUsd, -2);
  assert.equal(real[0].size, 1);
  assert.equal(paper[0].size, null);
});

test('spreadSeriesSince and midGapsSince return the same values as spreadsSince, lighter', () => {
  const st = openStore(':memory:');
  st.insertSpread({ asset: 'XAU', ts: 1000, buyRisexPct: -0.1, sellRisexPct: -0.2, risexBid: 4050, risexAsk: 4051, txflowBid: 4046, txflowAsk: 4047 });
  st.insertSpread({ asset: 'XAU', ts: 2000, buyRisexPct: 0.05, sellRisexPct: -0.3, risexBid: 4052, risexAsk: 4053, txflowBid: 4046, txflowAsk: 4048 });
  st.insertSpread({ asset: 'SOL', ts: 1500, buyRisexPct: 1, sellRisexPct: 1, risexBid: 90, risexAsk: 90.1, txflowBid: 89, txflowAsk: 89.1 });
  assert.deepEqual(st.spreadSeriesSince('XAU', 1500).map((r) => ({ ...r })), [{ ts: 2000, buyRisexPct: 0.05, sellRisexPct: -0.3 }]);
  const full = st.spreadsSince('XAU', 0);
  const gaps = st.midGapsSince('XAU', 0);
  assert.deepEqual(gaps.map((r) => r.ts), [1000, 2000]);
  gaps.forEach((g, i) => assert.ok(Math.abs(g.gap - ((full[i].risexBid + full[i].risexAsk) / 2 - (full[i].txflowBid + full[i].txflowAsk) / 2)) < 1e-9));
});

// ---- dos conexiones: histórico de spreads aparte (synchronous=NORMAL), principal en FULL ----
const spreadRow = (o = {}) => ({ asset: 'XAU', ts: 1000, buyRisexPct: 0.01, sellRisexPct: -0.02, risexBid: 4000, risexAsk: 4000.4, txflowBid: 4001, txflowAsk: 4001.4, ...o });

test('con archivo: los spreads se escriben por su conexión y se leen por la principal; insertSpreads es atómico', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-store2-'));
  try {
    const s = openStore(join(dir, 'engine.db'));
    s.insertSpread(spreadRow({ ts: 1000 }));
    s.insertSpreads([spreadRow({ ts: 2000 }), spreadRow({ ts: 3000, asset: 'BTC' })]);
    s.insertSpreads([]); // nada que hacer
    assert.deepEqual(s.spreadsSince('XAU', 0).map((r) => r.ts), [1000, 2000]);
    assert.equal(s.lastSpread('BTC').ts, 3000);
    // spreadSeriesAfter: solo ts posteriores (exclusivo)
    assert.deepEqual(s.spreadSeriesAfter('XAU', 1000).map((r) => r.ts), [2000]);
    assert.deepEqual(s.midGapsAfter('XAU', 1000).map((r) => r.ts), [2000]);
    // un lote con una fila que falla no deja nada a medias
    assert.throws(() => s.insertSpreads([spreadRow({ ts: 4000 }), spreadRow({ ts: 5000, asset: null })]));
    assert.deepEqual(s.spreadsSince('XAU', 0).map((r) => r.ts), [1000, 2000]);
    s.insertSpread(spreadRow({ ts: 6000 })); // y la conexión sigue sirviendo
    s.pruneSpreads(2500);
    assert.deepEqual(s.spreadsSince('XAU', 0).map((r) => r.ts), [6000]);
    s.close();
    const again = openStore(join(dir, 'engine.db')); // se cerró bien: reabre y conserva todo
    assert.deepEqual(again.spreadsSince('XAU', 0).map((r) => r.ts), [6000]);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('con :memory: se usa una sola conexión (una segunda sería otra base) y todo funciona igual', () => {
  const s = openStore(':memory:');
  s.insertSpreads([spreadRow({ ts: 1 }), spreadRow({ ts: 2 })]);
  s.insertSpread(spreadRow({ ts: 3 }));
  assert.equal(s.spreadsSince('XAU', 0).length, 3);
  s.pruneSpreads(3);
  assert.equal(s.spreadsSince('XAU', 0).length, 1);
  s.close();
});

test('pragmas: la principal sigue en FULL, la de spreads en NORMAL, ambas con busy_timeout, y la caché de lectura es de ~32 MB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-store3-'));
  try {
    const path = join(dir, 'engine.db');
    const s = openStore(path);
    // la principal: se mira desde fuera con otra conexión de solo lectura que NO la comparte; la configuración vive en el store
    assert.equal(typeof s.insertSpreads, 'function');
    assert.equal(s.pragmas().main.synchronous, 2); // FULL
    assert.equal(s.pragmas().spreads.synchronous, 1); // NORMAL
    assert.equal(s.pragmas().main.busy_timeout, 5000);
    assert.equal(s.pragmas().spreads.busy_timeout, 5000);
    assert.equal(s.pragmas().main.cache_size, -32000);
    s.close();
    const mem = openStore(':memory:');
    assert.equal(mem.pragmas().main.synchronous, 2);
    mem.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('op_orders: columnas de tiempos nulas en las órdenes antiguas, migración de una base vieja y setOrderTimings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-store4-'));
  try {
    const path = join(dir, 'engine.db');
    // una base anterior a los tiempos: op_orders sin las columnas nuevas
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE op_orders (venue TEXT NOT NULL, cloid TEXT NOT NULL, op_id TEXT NOT NULL, asset TEXT NOT NULL, side TEXT NOT NULL, size REAL NOT NULL, ts INTEGER NOT NULL, reduce_only INTEGER, status TEXT, PRIMARY KEY (venue, cloid))');
    old.exec("INSERT INTO op_orders (venue, cloid, op_id, asset, side, size, ts) VALUES ('risex', 'c0', 'op0', 'XAU', 'buy', 1, 5)");
    old.close();
    const s = openStore(path);
    assert.equal(s.orderByCloid('risex', 'c0').permit_ms, null); // antigua: sin dato
    s.recordOrder({ venue: 'risex', cloid: 'c1', opId: 'op1', asset: 'XAU', side: 'buy', size: 1, ts: 10 });
    s.setOrderTimings('risex', 'c1', { queueMs: 1, permitMs: 300, postMs: 900, noncePre: 1, retries: 0 }, 1234);
    const o = s.orderByCloid('risex', 'c1');
    assert.deepEqual([o.queue_ms, o.sign_ms, o.permit_ms, o.post_ms, o.nonce_pre, o.retries, o.done_ts], [1, null, 300, 900, 1, 0, 1234]);
    s.setOrderTimings('risex', 'no-existe', {}, 1); // sin fila: no hace nada ni lanza
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
