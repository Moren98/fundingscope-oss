import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { createRecorder, fillCostBps } from '../../server/engine/recorder.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const book = (bid, ask) => ({
  bid, ask,
  levels: { bids: [{ px: bid, sz: 10 }, { px: bid - 1, sz: 1000 }], asks: [{ px: ask, sz: 10 }, { px: ask + 1, sz: 1000 }] },
});
function setup({ assets = ['AAA', 'BBB'], busy, fail, thin = false, sizeUsd = 1000 } = {}) {
  const store = openStore(':memory:');
  const clock = { t: 1_800_000_000_000 };
  const reads = [];
  const venue = (name, px) => ({
    async book(asset) {
      reads.push(`${name}:${asset}`);
      if (fail?.has(asset)) throw new Error(`sin libro ${asset}`);
      const b = book(px, px + 2);
      return thin ? { ...b, levels: { bids: [{ px, sz: 1 }], asks: [{ px: px + 2, sz: 1 }] } } : b;
    },
  });
  const logs = [];
  const rec = createRecorder({ venues: { risex: venue('risex', 100), txflow: venue('txflow', 99) }, store, assets: () => assets, busy, sizeUsd, now: () => clock.t, log: (m) => logs.push(m) });
  return { store, clock, reads, rec, logs };
}

test('fillCostBps: dentro del primer nivel cuesta media horquilla', () => {
  near(fillCostBps([{ px: 101, sz: 100 }], 100, 1000, 'buy'), 100);
  near(fillCostBps([{ px: 99, sz: 100 }], 100, 1000, 'sell'), 100);
});

test('fillCostBps: barre niveles y promedia por cantidad', () => {
  const avg = 2000 / (1000 / 100 + 1000 / 110);
  near(fillCostBps([{ px: 100, sz: 10 }, { px: 110, sz: 100 }], 100, 2000, 'buy'), (avg - 100) / 100 * 1e4);
});

test('fillCostBps: si el libro no llega es null, nunca cero', () => {
  assert.equal(fillCostBps([{ px: 100, sz: 1 }], 100, 1000, 'buy'), null);
  assert.equal(fillCostBps([], 100, 1000, 'buy'), null);
  assert.equal(fillCostBps(undefined, 100, 1000, 'buy'), null);
});

test('la grabacion va por turnos y guarda precios y coste de llenar', async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) { await s.rec.step(); s.clock.t += 2000; }
  assert.deepEqual(s.reads.filter((r) => r.startsWith('txflow')), ['txflow:AAA', 'txflow:BBB', 'txflow:AAA']);
  const rows = s.store.recordSince(0);
  assert.equal(rows.length, 3);
  const r = rows[0];
  assert.deepEqual([r.asset, r.risexBid, r.risexAsk, r.txflowBid, r.txflowAsk], ['AAA', 100, 102, 99, 101]);
  near(r.risexBuyBps, (102 - 101) / 101 * 1e4);
  assert.ok(r.risexSellBps > 0 && r.txflowBuyBps > 0 && r.txflowSellBps > 0);
});

test('no lee nada con una orden en vuelo y no pierde el turno', async () => {
  let busy = true;
  const s = setup({ busy: () => busy });
  await s.rec.step();
  assert.equal(s.reads.length, 0);
  busy = false;
  await s.rec.step();
  assert.equal(s.store.recordSince(0)[0].asset, 'AAA');
});

test('un libro corto se guarda con el coste en null', async () => {
  const s = setup({ thin: true });
  await s.rec.step();
  const r = s.store.recordSince(0)[0];
  assert.equal(r.risexBuyBps, null);
  assert.equal(r.txflowSellBps, null);
  assert.equal(r.risexBid, 100);
});

test('un fallo salta ese activo, avisa una vez y no lanza', async () => {
  const s = setup({ fail: new Set(['AAA']) });
  for (let i = 0; i < 4; i++) { await s.rec.step(); s.clock.t += 2000; }
  assert.deepEqual([...new Set(s.store.recordSince(0).map((r) => r.asset))], ['BBB']);
  assert.equal(s.logs.length, 1);
});

test('purga lo que pasa de 14 dias', async () => {
  const s = setup({ assets: ['AAA'] });
  await s.rec.step();
  s.clock.t += 15 * 864e5;
  const rec2 = createRecorder({ venues: { risex: { book: async () => book(100, 102) }, txflow: { book: async () => book(99, 101) } }, store: s.store, assets: () => ['AAA'], now: () => s.clock.t });
  await rec2.step();
  assert.equal(s.store.recordSince(0).length, 1);
});

test('sin activos no hace nada', async () => {
  const s = setup({ assets: [] });
  await s.rec.step();
  assert.equal(s.reads.length, 0);
});
