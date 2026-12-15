import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { createScout } from '../../server/engine/scout.js';

const book = (bid, ask, sz = 2) => ({ bid, ask, bidSz: sz, askSz: sz + 1 });
function setup({ assets = ['AAA', 'BBB', 'CCC'], busy, fail = {} } = {}) {
  const store = openStore(':memory:');
  const clock = { t: 1_800_000_000_000 };
  const reads = [];
  const venue = (name, px) => ({
    async book(asset) {
      reads.push(`${name}:${asset}`);
      if (fail[name]?.has(asset)) throw new Error(`sin libro ${asset}`);
      return book(px, px + 1);
    },
  });
  const logs = [];
  const scout = createScout({
    venues: { risex: venue('risex', 100), txflow: venue('txflow', 99) }, store, assets: () => assets, busy, now: () => clock.t, log: (m) => logs.push(m),
  });
  return { store, clock, reads, scout, logs };
}

test('scout turns through the assets, one per step, and stores both books with their sizes', async () => {
  const s = setup();
  for (let i = 0; i < 4; i++) { await s.scout.step(); s.clock.t += 3000; }
  assert.deepEqual(s.reads.filter((r) => r.startsWith('txflow')), ['txflow:AAA', 'txflow:BBB', 'txflow:CCC', 'txflow:AAA']);
  const rows = s.store.scoutSince(0);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1], { asset: 'BBB', ts: 1_800_000_003_000, risexBid: 100, risexAsk: 101, txflowBid: 99, txflowAsk: 100, risexBidSz: 2, risexAskSz: 3, txflowBidSz: 2, txflowAskSz: 3 });
});

test('scout reads nothing while an order is in flight', async () => {
  let busy = true;
  const s = setup({ busy: () => busy });
  await s.scout.step();
  assert.equal(s.reads.length, 0);
  busy = false;
  await s.scout.step();
  assert.equal(s.store.scoutSince(0).length, 1);
  assert.equal(s.store.scoutSince(0)[0].asset, 'AAA', 'no se salta el turno de nadie');
});

test('a failing book skips that asset, logs once and never throws', async () => {
  const s = setup({ fail: { txflow: new Set(['AAA']) } });
  for (let i = 0; i < 6; i++) { await s.scout.step(); s.clock.t += 3000; }
  assert.deepEqual([...new Set(s.store.scoutSince(0).map((r) => r.asset))].sort(), ['BBB', 'CCC']);
  assert.equal(s.logs.length, 1);
});

test('scout with no assets does nothing, and old rows are pruned', async () => {
  const empty = setup({ assets: [] });
  await empty.scout.step();
  assert.equal(empty.reads.length, 0);
  const s = setup();
  await s.scout.step();
  s.clock.t += 15 * 864e5;
  await s.scout.step();
  assert.equal(s.store.scoutSince(0).length, 1);
});
