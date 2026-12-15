import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, clientIdFor } from '../../server/engine/executor.js';
import { createFillSync } from '../../server/engine/fillsync.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m ?? ''} ${a} != ${b}`);

function setup({ syncOpts = {}, store = openStore(':memory:') } = {}) {
  const clock = { t: 1_793_700_000_000 };
  const now = () => clock.t;
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, now, fundingRate: 0.0000125 });
  const fx = createFakeTxflow({ agentAddress: agent.address, now });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const alerts = [];
  const cleared = [];
  const alert = (kind, key, text) => alerts.push({ kind, key, text });
  const executor = createExecutor({
    venues, store, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 }, alert,
    sleep: async (ms) => { clock.t += ms; }, now,
  });
  const sync = createFillSync({
    venues, store, registry, alert, clearAlert: (kind, key) => cleared.push({ kind, key }), executor, now, ...syncOpts,
  });
  const count = (fake, re) => fake.requests.filter((r) => re.test(r.url)).length;
  return { store, clock, fr, fx, venues, executor, sync, alerts, cleared, count };
}
const openPair = (s, size = 0.01, longVenue = 'risex') => s.executor.openPair({ asset: 'XAU', size, longVenue, owner: 'bot:test' });

test('the executor records every order it sends BEFORE sending it (cloid, op, venue, side, size)', async () => {
  const s = setup();
  const r = await openPair(s);
  assert.equal(r.status, 'hedged');
  const rx = s.store.orderByCloid('risex', clientIdFor('risex', r.opId, 'a1'));
  const tx = s.store.orderByCloid('txflow', clientIdFor('txflow', r.opId, 'b1'));
  assert.equal(rx.op_id, r.opId);
  assert.equal(rx.side, 'buy');
  near(rx.size, 0.01);
  assert.equal(tx.side, 'sell');
  assert.equal(tx.asset, 'XAU');
  // the cloid recorded is the one the venue received
  assert.equal(s.fr.state.posted[0].client_order_id, rx.cloid);
  // if the record cannot be written nothing is sent: the error is "before any order"
  const t = setup();
  const broken = { ...t.store, recordOrder: () => { throw new Error('database is locked'); } };
  const ex = createExecutor({ venues: t.venues, store: broken, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 }, alert: (k, key, text) => t.alerts.push({ kind: k, text }), sleep: async () => {}, now: () => t.clock.t });
  await assert.rejects(ex.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:test' }), /locked/);
  assert.equal(t.fr.state.posted.length, 0);
  assert.equal(t.fx.requests.filter((q) => q.body?.action).length, 0);
  assert.ok(t.alerts.some((a) => a.kind === 'executor_error' && /ninguna orden/.test(a.text)));
  assert.equal(t.alerts.filter((a) => a.kind === 'leg_unhedged').length, 0);
});

test('real fills of an engine pair are stored, deduped and linked to their op (RISEx by cloid, TxFlow by window)', async () => {
  const s = setup();
  const r = await openPair(s);
  await s.sync.syncNow();
  const rx = s.store.venueFills('risex', 0);
  const tx = s.store.venueFills('txflow', 0);
  assert.equal(rx.length, 1);
  assert.equal(tx.length, 1);
  assert.equal(rx[0].opId, r.opId);
  assert.equal(rx[0].link, 'cloid');
  assert.equal(tx[0].opId, r.opId);
  assert.equal(tx[0].link, 'window');
  assert.equal(rx[0].side, 'buy');
  assert.equal(tx[0].side, 'sell');
  near(rx[0].qty, 0.01);
  assert.ok(Math.abs(rx[0].fee / (rx[0].qty * rx[0].px) * 1e4 - 3) < 1e-4);
  assert.ok(Math.abs(tx[0].fee / (tx[0].qty * tx[0].px) * 1e4 - 4.275) < 1e-4);
  assert.equal(rx[0].liquidity, 'taker');
  assert.equal(s.store.venueFillsOfOp(r.opId).length, 2);
  // idempotent
  await s.sync.syncNow();
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('risex', 0).length, 1);
  assert.equal(s.store.venueFills('txflow', 0).length, 1);
  // close: new fills, linked to the close op
  s.clock.t += 10_000;
  const c = await s.executor.closePair({ asset: 'XAU', owner: 'bot:test' });
  await s.sync.syncNow();
  assert.equal(s.store.venueFillsOfOp(c.opId).length, 2);
  assert.equal(s.store.venueFills('risex', 0).length, 2);
  // the real fee is within the theoretical +/- 0.5 bp: no alert
  assert.equal(s.alerts.filter((a) => a.kind === 'fee_deviation').length, 0);
});

test('fills that are not the engine\'s (web trades, perp-bot orders, fills outside any order window) stay unlinked', async () => {
  const s = setup();
  await openPair(s);
  s.clock.t += 600_000;
  // a web trade on RISEx (empty client_order_id), a perp-bot order (a cloid the executor never sent), a TxFlow web fill 10 min later
  const base = load('risex-tradehistory.json').data.trades;
  s.fr.state.trades.unshift({ ...base[2], id: 'web-1', client_order_id: '', time: String(BigInt(s.clock.t) * 1_000_000n) });
  s.fr.state.trades.unshift({ ...base[1], id: 'bot-1', client_order_id: '999111222', time: String(BigInt(s.clock.t) * 1_000_000n) });
  s.fx.state.fills.unshift({ ...load('txflow-userfills.json').data.data[0], coin: 'XAU', instrumentId: 51, side: 'A', time: s.clock.t, tid: 1, oid: 1, px: '4047', sz: '0.01' });
  await s.sync.syncNow();
  const linked = (venue) => s.store.venueFills(venue, 0).filter((f) => f.opId).length;
  assert.equal(linked('risex'), 1);
  assert.equal(linked('txflow'), 1);
  assert.equal(s.store.venueFills('risex', 0).length, 3);
  assert.equal(s.store.venueFills('txflow', 0).length, 2);
  assert.equal(s.store.venueFills('risex', 0).find((f) => f.venueId === 'web-1').link, 'none');
});

test('a real fee that differs from the theoretical one by more than 0.5 bp alerts, once, and re-arms when it is back', async () => {
  const s = setup();
  s.fx.state.takerBps = 6; // TxFlow charges 6 bp instead of ~4.3
  await openPair(s);
  await s.sync.syncNow();
  const a = s.alerts.filter((x) => x.kind === 'fee_deviation');
  assert.equal(a.length, 1);
  assert.match(a[0].text, /TxFlow \(taker\) 6\.000 pb frente a 4\.275 pb/);
  assert.equal(a[0].key, 'txflow:taker');
  s.fx.state.takerBps = 4.275;
  s.clock.t += 10_000;
  await s.executor.closePair({ asset: 'XAU', owner: 'bot:test' });
  await s.sync.syncNow();
  assert.ok(s.cleared.some((c) => c.kind === 'fee_deviation' && c.key === 'txflow:taker'));
  // the threshold is configurable
  const t = setup({ syncOpts: { feeAlertBps: 5 } });
  t.fx.state.takerBps = 6;
  await openPair(t);
  await t.sync.syncNow();
  assert.equal(t.alerts.filter((x) => x.kind === 'fee_deviation').length, 0);
});

test('RISEx trade history is paged until something already stored appears', async () => {
  const s = setup();
  const t0 = s.clock.t;
  const mk = (i) => ({ ...load('risex-tradehistory.json').data.trades[2], id: `h-${i}`, client_order_id: '', time: String(BigInt(t0 - i * 1000) * 1_000_000n) });
  s.fr.state.trades = Array.from({ length: 250 }, (_, i) => mk(i)); // newest first
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('risex', 0).length, 250);
  assert.equal(s.count(s.fr, /trade-history/), 3); // 100 + 100 + 50: has_next_page false on the last
  s.fr.state.trades.unshift(mk(-1), mk(-2));
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('risex', 0).length, 252);
  assert.equal(s.count(s.fr, /trade-history/), 4); // one more request: page 1 already has known rows
});

test('TxFlow pages beyond 300 fills until it reaches a stored fill', async () => {
  const s = setup();
  const row = (i) => ({ ...load('txflow-userfills.json').data.data[0], tid: 1000 + i, oid: 1000 + i, time: s.clock.t - i });
  s.fx.state.fills = Array.from({ length: 5 }, (_, i) => row(i));
  await s.sync.syncNow();
  assert.equal(s.alerts.filter((a) => a.kind === 'fills_gap').length, 0);
  s.fx.state.fills = [...Array.from({ length: 650 }, (_, i) => row(100 + i)), ...Array.from({ length: 5 }, (_, i) => row(i))];
  const before = s.fx.requests.filter((r) => r.body?.type === 'userFills').length;
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('txflow', 0).length, 655);
  assert.equal(s.fx.requests.filter((r) => r.body?.type === 'userFills').length - before, 3);
  assert.equal(s.alerts.filter((a) => a.kind === 'fills_gap').length, 0);
});

test('TxFlow alerts if the backfill page cap is reached before finding an old fill', async () => {
  const s = setup({ syncOpts: { txMaxPages: 2 } });
  const row = (i) => ({ ...load('txflow-userfills.json').data.data[0], tid: 5000 + i, oid: 5000 + i, time: s.clock.t - i });
  s.fx.state.fills = Array.from({ length: 650 }, (_, i) => row(i));
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('txflow', 0).length, 600);
  assert.equal(s.alerts.filter((a) => a.kind === 'fills_gap').length, 1);
  await s.sync.syncNow();
  assert.equal(s.alerts.filter((a) => a.kind === 'fills_gap').length, 1, 'cannot silently clear a known gap');
});

test('RISEx funding payments: stored once per hour, updated when they settle, sign = USD received', async () => {
  const s = setup();
  s.fr.state.funding = load('risex-fundingpayments.json').data.records.map((r) => ({ ...r }));
  await s.sync.syncNow();
  let st = s.store.venueFundingStats('risex', 0);
  assert.equal(st.count, 3);
  near(st.amount, 0.067931591092984813 - 0.045113689286154635 - 0.033529998738337902);
  const before = s.count(s.fr, /funding-payments/);
  await s.sync.syncNow();
  assert.equal(s.count(s.fr, /funding-payments/) - before, 1); // nothing changed: stops at page 1
  s.fr.state.funding[0] = { ...s.fr.state.funding[0], is_settled: true, block_number: '25700000', tx_hash: '0xabc', funding_payment: '-0.07' };
  await s.sync.syncNow();
  st = s.store.venueFundingStats('risex', 0);
  assert.equal(st.count, 3);
  near(st.amount, 0.07 - 0.045113689286154635 - 0.033529998738337902);
  // no TxFlow funding endpoint is known: nothing is requested for it
  assert.equal(s.fx.requests.filter((r) => /unding/.test(JSON.stringify(r.body ?? '')) && r.body?.type !== 'userFundings').length, 0); // only the documented userFundings, never the 403 guesses
});

test('a malformed row is skipped with one alert; a venue that is down alerts and never throws', async () => {
  const s = setup();
  const good = load('txflow-userfills.json').data.data[0];
  s.fx.state.fills = [{ ...good, side: 'X', tid: 1 }, { ...good, tid: 2, oid: 2 }, { ...good, sz: '0', tid: 3 }];
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('txflow', 0).length, 1);
  assert.equal(s.alerts.filter((a) => a.kind === 'fills_parse').length, 1);
  s.fx.state.fillsDown = true;
  s.fr.state.tradesDown = true;
  await s.sync.syncNow(); // does not reject
  assert.ok(s.alerts.some((a) => a.kind === 'venue_error' && /fills de TxFlow/.test(a.text)));
  assert.ok(s.alerts.some((a) => a.kind === 'venue_error' && /fills de RISEx/.test(a.text)));
  s.fx.state.fillsDown = false;
  s.fr.state.tradesDown = false;
  await s.sync.syncNow();
  assert.equal(s.store.venueFills('txflow', 0).length, 1);
});

test('tick() polls every pollMs, and every fastMs while an op is open; syncNow() always polls', async () => {
  const s = setup({ syncOpts: { pollMs: 30_000, fastMs: 5_000 } });
  const reads = () => s.fx.requests.filter((r) => r.body?.type === 'userFills').length;
  await s.sync.tick();
  assert.equal(reads(), 1);
  s.clock.t += 10_000;
  await s.sync.tick();
  assert.equal(reads(), 1); // too soon
  s.clock.t += 21_000;
  await s.sync.tick();
  assert.equal(reads(), 2);
  s.store.createOp({ id: 'op-open', kind: 'pair', owner: 'bot:test', asset: 'XAU', plan: {} });
  s.clock.t += 6_000;
  await s.sync.tick();
  assert.equal(reads(), 3); // an open op: fast cadence
  s.clock.t += 1_000;
  await s.sync.tick();
  assert.equal(reads(), 3);
  await s.sync.syncNow();
  assert.equal(reads(), 4);
  // single-flight: two concurrent calls make one pass
  s.clock.t += 60_000;
  await Promise.all([s.sync.tick(), s.sync.tick()]);
  assert.equal(reads(), 5);
});

test('TxFlow fills link by window even with a small clock skew (venue time up to 1 s before our send time)', async () => {
  const s = setup();
  s.store.recordOrder({ venue: 'txflow', cloid: 'fsSkew', opId: 'op-skew', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t });
  const row = (tid, time) => ({ ...load('txflow-userfills.json').data.data[0], coin: 'XAU', instrumentId: 51, side: 'A', tid, oid: tid, time, px: '4047', sz: '0.01' });
  s.fx.state.fills = [row(2, s.clock.t - 3000), row(1, s.clock.t - 500)]; // 3 s early: too far; 0.5 s early: skew tolerated
  await s.sync.syncNow();
  const byTid = Object.fromEntries(s.store.venueFills('txflow', 0).map((f) => [f.venueId, f]));
  assert.equal(byTid['1'].opId, 'op-skew');
  assert.equal(byTid['2'].link, 'none');
});

// ---- enlace de fills de TxFlow (por ventana: sin cloid en userFills) ----
const txRow = (s, tid, over = {}) => ({ ...load('txflow-userfills.json').data.data[0], coin: 'XAU', instrumentId: 51, side: 'A', tid, oid: tid, time: s.clock.t, px: '4047', sz: '0.01', reduceOnly: false, ...over });
const byTid = (s) => Object.fromEntries(s.store.venueFills('txflow', 0).map((f) => [f.venueId, f]));

test('link: an order the venue REJECTED never claims a fill — the fill goes to the live order of the window; with only rejected ones it stays unlinked', async () => {
  const s = setup();
  s.store.recordOrder({ venue: 'txflow', cloid: 'real', opId: 'op-real', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 400 });
  s.store.recordOrder({ venue: 'txflow', cloid: 'bad', opId: 'op-bad', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 100 }); // newer, but...
  s.store.markOrderRejected('txflow', 'bad');
  s.fx.state.fills = [txRow(s, 1)];
  await s.sync.syncNow();
  assert.equal(byTid(s)['1'].opId, 'op-real');
  // only a rejected order in the window: unlinked
  const t = setup();
  t.store.recordOrder({ venue: 'txflow', cloid: 'bad', opId: 'op-bad', asset: 'XAU', side: 'sell', size: 0.01, ts: t.clock.t - 100 });
  t.store.markOrderRejected('txflow', 'bad');
  t.fx.state.fills = [txRow(t, 2)];
  await t.sync.syncNow();
  assert.equal(byTid(t)['2'].opId, null);
  assert.equal(byTid(t)['2'].link, 'none');
});

test('link: the fill\'s reduceOnly must match the order\'s — a close order and an open order of the same side/window are told apart', async () => {
  const s = setup();
  s.store.recordOrder({ venue: 'txflow', cloid: 'open', opId: 'op-open', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 300, reduceOnly: false });
  s.store.recordOrder({ venue: 'txflow', cloid: 'close', opId: 'op-close', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 100, reduceOnly: true });
  s.fx.state.fills = [txRow(s, 1, { reduceOnly: false }), txRow(s, 2, { reduceOnly: true, time: s.clock.t + 1 })];
  await s.sync.syncNow();
  assert.equal(byTid(s)['1'].opId, 'op-open'); // the newer close order does NOT take the opening fill
  assert.equal(byTid(s)['2'].opId, 'op-close');
});

test('link: an order cannot take more quantity than it sent (+ half a step): extra fills go to another order or stay unlinked', async () => {
  const s = setup();
  s.store.recordOrder({ venue: 'txflow', cloid: 'a', opId: 'op-a', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 800 });
  s.store.recordOrder({ venue: 'txflow', cloid: 'b', opId: 'op-b', asset: 'XAU', side: 'sell', size: 0.01, ts: s.clock.t - 200 });
  // three 0.01 fills in the window: b (newest) takes the first, a the second, the third (a web trade) belongs to nobody
  s.fx.state.fills = [txRow(s, 1), txRow(s, 2, { time: s.clock.t + 1 }), txRow(s, 3, { time: s.clock.t + 2 })];
  await s.sync.syncNow();
  const m = byTid(s);
  assert.deepEqual([m['1'].opId, m['2'].opId, m['3'].opId], ['op-b', 'op-a', null]);
  // partial fills of one order add up to its size and no more
  const t = setup();
  t.store.recordOrder({ venue: 'txflow', cloid: 'p', opId: 'op-p', asset: 'XAU', side: 'sell', size: 0.01, ts: t.clock.t - 200 });
  t.fx.state.fills = [txRow(t, 1, { sz: '0.004' }), txRow(t, 2, { sz: '0.006', time: t.clock.t + 1 }), txRow(t, 3, { sz: '0.003', time: t.clock.t + 2 })];
  await t.sync.syncNow();
  const p = byTid(t);
  assert.deepEqual([p['1'].opId, p['2'].opId, p['3'].opId], ['op-p', 'op-p', null]);
});

test('the executor records reduce_only for every order and marks a venue rejection, so the link can tell them apart', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 'x', message: 'nope', times: Infinity };
  await openPair(s).catch(() => {});
  const rows = s.store.ordersSince('txflow', 0);
  assert.ok(rows.length > 0 && rows.every((r) => r.reduce_only === 0 && r.status === 'rejected'), JSON.stringify(rows));
  const rx = s.store.ordersSince('risex', 0);
  assert.ok(rx.every((r) => r.status === null));
});

// ---- funding de TxFlow (userFundings) ----
const txFundingRow = (i, over = {}) => ({ time: 1_793_700_000_000 - i * 3_600_000, coin: 'XAU', usdc: '0.01', szi: '-0.01', fundingRate: '0.0000125', amount: '0.01', ...over });

test('TxFlow funding payments are stored once per payment (idempotent), positive = collected, and farming says funding is available for TxFlow', async () => {
  const s = setup();
  s.fx.state.fundingRows = [txFundingRow(0), txFundingRow(1, { amount: '-0.004', usdc: '-0.004' })];
  await s.sync.syncNow();
  await s.sync.syncNow();
  const rows = s.store.venueFundingRows('txflow', 'XAU', 0);
  assert.equal(rows.length, 2);
  near(rows.reduce((a, r) => a + r.amount, 0), 0.006);
  assert.equal(s.store.venueFundingStats('txflow', 0).count, 2);
});

test('a TxFlow without the funding endpoint (403) is quiet: no venue_error spam, the estimate stays; it is retried later and starts storing when it works', async () => {
  const s = setup();
  s.fx.state.userFundingsForbidden = true;
  await s.sync.syncNow();
  assert.equal(s.alerts.filter((a) => a.kind === 'venue_error' && /funding de TxFlow/.test(a.text)).length, 0);
  assert.equal(s.store.venueFundingStats('txflow', 0).count, 0);
  s.fx.state.userFundingsForbidden = false;
  s.fx.state.fundingRows = [txFundingRow(0)];
  s.clock.t += 2 * 3600_000; // past the retry interval
  await s.sync.syncNow();
  assert.equal(s.store.venueFundingStats('txflow', 0).count, 1);
});
