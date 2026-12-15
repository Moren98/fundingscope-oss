import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { normalizeTxflowFill, normalizeRisexTrade, normalizeRisexFunding, nsToMs } from '../../server/engine/venue-records.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m ?? ''} ${a} != ${b}`);

test('TxFlow userFills rows (real capture) normalize: asset by instrumentId, side, maker/taker, fee USD, no cloid', () => {
  const rows = load('txflow-userfills.json').data.data;
  const [a, b, c] = rows.map((r) => normalizeTxflowFill(r, registry));
  assert.equal(a.venue, 'txflow');
  assert.equal(a.venueId, '357878866000003');
  assert.equal(a.asset, 'BTC');
  assert.equal(a.side, 'buy');
  assert.equal(a.ts, 1793653596062);
  near(a.qty, 0.0456); near(a.px, 76752.7); near(a.fee, 1.4962171338);
  assert.equal(a.liquidity, 'taker');
  assert.equal(a.orderId, '353478444309');
  assert.equal(a.cloid, null);
  assert.equal(b.side, 'sell');
  assert.equal(c.liquidity, 'maker');
  assert.deepEqual(a.raw, rows[0]); // the raw row is kept
  // real effective rates: taker 4.275 bp (listed 4.5), maker 1.425 bp (listed 1.5)
  near(a.fee / (a.qty * a.px) * 1e4, 4.275, 'taker bp');
  near(c.fee / (c.qty * c.px) * 1e4, 1.425, 'maker bp');
});

test('RISEx trade-history rows (real capture): ns -> ms, market -> asset, cloid only when present, taker fee 3 bp', () => {
  const rows = load('risex-tradehistory.json').data.trades;
  const [btc, xauSell, xauBuy] = rows.map((r) => normalizeRisexTrade(r, registry));
  assert.equal(btc.asset, 'BTC');
  assert.equal(btc.cloid, null); // web order: client_order_id ""
  assert.equal(xauSell.asset, 'XAU');
  assert.equal(xauSell.cloid, '7043154220250942173');
  assert.equal(xauSell.side, 'sell');
  assert.equal(xauSell.ts, 1793226905000);
  assert.equal(xauSell.liquidity, 'taker');
  assert.equal(xauSell.venueId, rows[1].id);
  near(xauSell.qty, 0.0025); near(xauSell.px, 4061.44); near(xauSell.fee, 0.00304608);
  near(xauSell.fee / (xauSell.qty * xauSell.px) * 1e4, 3, 'risex taker bp');
  near(xauBuy.fee / (xauBuy.qty * xauBuy.px) * 1e4, 3);
  assert.equal(nsToMs('1793655105000000000'), 1793655105000);
});

test('RISEx funding payments (real capture): amount is USD received (+) / paid (-), unsettled flagged, key per hour', () => {
  const recs = load('risex-fundingpayments.json').data.records;
  const [r1, r2] = recs.map((r) => normalizeRisexFunding(r, registry));
  assert.equal(r1.venueId, '1:1793707200000000000:funding');
  assert.equal(r1.ts, 1793707200000);
  assert.equal(r1.asset, 'BTC');
  // negative rate on a long: the long RECEIVES (payment -0.0679 means the account was paid)
  near(r1.amount, 0.067931591092984813);
  near(r2.amount, -0.045113689286154635);
  assert.equal(r1.settled, false);
  near(r1.positionSize, 0.045593);
  near(r1.rate, -0.000019347351319402);
});

test('malformed rows are rejected loudly', () => {
  const ok = load('txflow-userfills.json').data.data[0];
  assert.throws(() => normalizeTxflowFill({ ...ok, side: 'X' }, registry), /side/);
  assert.throws(() => normalizeTxflowFill({ ...ok, sz: '0' }, registry), /sz/);
  assert.throws(() => normalizeTxflowFill({ ...ok, tid: undefined }, registry), /tid/);
  assert.throws(() => normalizeTxflowFill({ ...ok, fee: 'abc' }, registry), /fee/);
  const t = load('risex-tradehistory.json').data.trades[0];
  assert.throws(() => normalizeRisexTrade({ ...t, side: 'LONG' }, registry), /side/);
  assert.throws(() => normalizeRisexTrade({ ...t, price: '' }, registry), /price/);
  assert.throws(() => normalizeRisexFunding({ market_id: '1' }, registry), /block_time/);
});

test('store: venue fills dedupe by (venue, id), funding upsert tracks settlement, orders and stats', () => {
  const st = openStore(':memory:');
  const fills = load('txflow-userfills.json').data.data.map((r) => normalizeTxflowFill(r, registry));
  assert.deepEqual(fills.map((f) => st.insertVenueFill(f)), [true, true, true]);
  assert.deepEqual(fills.map((f) => st.insertVenueFill(f)), [false, false, false]); // dedupe
  assert.equal(st.hasVenueFill('txflow', fills[0].venueId), true);
  assert.equal(st.hasVenueFill('risex', fills[0].venueId), false);
  const all = st.venueFills('txflow', 0);
  assert.equal(all.length, 3);
  assert.deepEqual(JSON.parse(all[0].raw).tid, 351706744000009); // ordered by ts: the oldest first
  const stats = st.venueFillStats('txflow', 0);
  near(stats.volume, 0.0456 * 76752.7 + 0.0637 * 76834.6 + 0.0285 * 77791);
  assert.equal(stats.count, 3);
  assert.equal(st.venueFillStats('txflow', 1793653596062).count, 1);
  // funding: same hour twice is one row; when it settles the row is updated
  const f = normalizeRisexFunding(load('risex-fundingpayments.json').data.records[0], registry);
  assert.equal(st.upsertVenueFunding(f), 'new');
  assert.equal(st.upsertVenueFunding(f), 'same');
  assert.equal(st.upsertVenueFunding({ ...f, settled: true }), 'updated');
  assert.equal(st.upsertVenueFunding({ ...f, settled: true, amount: 0.07 }), 'updated');
  near(st.venueFundingStats('risex', 0).amount, 0.07);
  assert.equal(st.venueFundingStats('risex', 0).count, 1);
  // orders sent by the executor
  st.recordOrder({ venue: 'risex', cloid: '123', opId: 'op1', asset: 'XAU', side: 'buy', size: 0.01, ts: 1000 });
  st.recordOrder({ venue: 'risex', cloid: '123', opId: 'opX', asset: 'XAU', side: 'buy', size: 0.01, ts: 1000 }); // ignored
  assert.equal(st.orderByCloid('risex', '123').op_id, 'op1');
  assert.equal(st.orderByCloid('risex', '999'), null);
  st.recordOrder({ venue: 'txflow', cloid: 'fsA', opId: 'op1', asset: 'XAU', side: 'sell', size: 0.01, ts: 1000 });
  assert.equal(st.orderNear('txflow', 'XAU', 'sell', 5000, 10_000).op_id, 'op1');
  assert.equal(st.orderNear('txflow', 'XAU', 'buy', 5000, 10_000), null); // side differs
  assert.equal(st.orderNear('txflow', 'XAU', 'sell', 50_000, 10_000), null); // outside the window
  // linking
  const [first] = st.unlinkedVenueFills(0);
  st.linkVenueFill(first.id, 'op1', 'window');
  assert.equal(st.unlinkedVenueFills(0).length, 2);
  assert.equal(st.venueFillsOfOp('op1').length, 1);
});

test('TxFlow userFundings rows (REAL capture 2026-11-04): amount signed (+ collected), fundingRate is a PERCENT, payments on the hour, and amount = -side × rate × |szi| × mark', async () => {
  const { normalizeTxflowFunding } = await import('../../server/engine/venue-records.js');
  const rows = load('txflow-userfundings.json').data.data;
  const out = rows.map((r) => normalizeTxflowFunding(r, registry));
  assert.ok(out.every((f) => f.venue === 'txflow' && f.asset === 'XAU' && f.settled === true && f.ts % 3_600_000 === 0), 'settled on the hour');
  assert.equal(out[0].venueId, 'XAU:1793797200000');
  near(out[0].amount, -0.0005053726137522334, 1e-15); // long with a positive rate PAYS
  near(out[0].rate, 0.0000125, 1e-12); // "0.00125" percent -> fraction
  assert.equal(out[2].positionSize, 0.01); // |szi| of a short
  assert.ok(out[4].amount > 0 && out[4].rate < 0); // long with a negative rate COLLECTS
  // the formula the carry uses to ESTIMATE: implied mark = -amount / (side × rate × size) must be a plausible XAU price for every real row
  for (const [i, r] of rows.entries()) {
    const side = Number(r.szi) > 0 ? 1 : -1;
    const mark = -Number(r.amount) / (side * out[i].rate * out[i].positionSize);
    assert.ok(mark > 3900 && mark < 4100, `row ${i}: implied mark ${mark}`);
  }
  assert.equal(normalizeTxflowFunding({ time: 1, coin: 'XAU-USDC', szi: '0.5', fundingRate: '0', amount: '-0.2' }, registry).asset, 'XAU');
  assert.throws(() => normalizeTxflowFunding({ coin: 'XAU', amount: '1' }, registry), /time/);
  assert.throws(() => normalizeTxflowFunding({ time: 1, coin: 'XAU', amount: 'x' }, registry), /amount/);
});
