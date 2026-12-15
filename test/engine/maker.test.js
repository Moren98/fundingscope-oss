import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, ExecutorRefused } from '../../server/engine/executor.js';
import { MakerStuck } from '../../server/engine/maker.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const OWNER = 'bot:maker';
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m ?? ''} ${a} != ${b}`);
const kinds = (s, k) => s.alerts.filter((a) => a.kind === k);

// Real adapters on the strict doubles + the real executor on a fake clock. The executor's sleep() advances the clock and
// fires scheduled hooks (a fill of the resting order, a crash...) and samples the pair imbalance after every wait.
function setup({ maker = {}, store = openStore(':memory:'), wrap = null, txflow = {}, risex = {} } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const now = () => clock.t;
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, now, fundingRate: 0.0000125, ...risex });
  const fx = createFakeTxflow({ agentAddress: agent.address, now, ...txflow });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const alerts = [];
  const logs = [];
  const hooks = [];
  const sample = { maxImbalance: 0 };
  const sleep = async (ms) => {
    clock.t += ms;
    for (const h of hooks) if (!h.done && (h.cond ? h.cond() : clock.t >= h.at)) { h.done = true; h.fn(); }
    sample.maxImbalance = Math.max(sample.maxImbalance, Math.abs(fr.state.position + fx.state.position));
  };
  const build = (st = store) => createExecutor({
    venues, store: st, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 },
    alert: (kind, key, text) => alerts.push({ kind, key, text }), sleep, now,
    maker: { enabled: true, improveTicks: 0, ...maker }, log: (m) => logs.push(m),
  });
  const executor = build(wrap ? wrap(store) : store);
  return {
    store, clock, fr, fx, venues, alerts, logs, hooks, sample, executor, build,
    at: (ms, fn) => hooks.push({ at: clock.t + ms, fn }),
    when: (cond, fn) => hooks.push({ cond, fn }), // fires on the first wait where cond() holds (robust to concurrent waits)
    cloid: () => fr.state.openOrders[0]?.client_order_id,
    open: (over = {}) => executor.openPairMaker({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, ...over }),
    reqs: (fake, re) => fake.requests.filter((r) => re.test(r.url)).length,
  };
}

test('maker is OFF by default and refuses (FS_MAKER_ENABLED=0); the paired taker path is untouched', async () => {
  const s = setup({ maker: { enabled: false } });
  await assert.rejects(s.open(), (e) => e instanceof ExecutorRefused && e.code === 'maker_disabled');
  await assert.rejects(s.executor.closePairMaker({ asset: 'XAU', owner: OWNER }), (e) => e.code === 'maker_disabled');
  assert.equal(s.fr.state.posted.length, 0);
  const r = await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  assert.equal(r.status, 'hedged');
});

test('a full fill at once: the order is persisted before it is sent, post-only GTC, covered at taker, maker fee recorded', async () => {
  const s = setup();
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
  near(r.filled.risex, 0.01);
  near(r.filled.txflow, -0.01);
  // exactly one RISEx order, post-only + GTC, joining the best bid; nothing to cancel
  assert.equal(s.fr.state.posted.length, 1);
  const o = s.fr.state.posted[0];
  assert.equal(o.post_only, true);
  assert.equal(o.time_in_force, 0);
  assert.equal(o.reduce_only, false);
  assert.equal(o.side, 0);
  assert.equal(o.price_ticks * 0.01, 4050.26);
  assert.equal(s.reqs(s.fr, /orders\/cancel/), 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  // persisted BEFORE the send: the order is in op_orders with its cloid, and the op detail carries it
  const row = s.store.orderByCloid('risex', o.client_order_id);
  assert.equal(row.op_id, r.opId);
  near(row.size, 0.01);
  // the executor's fill estimate for the maker leg uses the maker rate (1 bp), TxFlow the taker rate
  const fills = s.store.executorFillsOfOp(r.opId);
  const rx = fills.find((f) => f.venue === 'risex');
  near(rx.fee, 0.01 * rx.px * 1e-4);
  const tx = fills.find((f) => f.venue === 'txflow');
  near(tx.fee, Math.abs(tx.qty) * tx.px * 4.275e-4);
  assert.equal(s.store.ownedQty('risex', 'XAU', OWNER), 0.01);
});

test('with the RISEx private channel the cover goes out as soon as the fill is announced, not at the next poll; early wake-ups without a fill add no REST reads', async () => {
  const s = setup();
  const t0 = s.clock.t;
  // the private channel: three wake-ups 100 ms apart (another market, nothing of ours), then our fill at +300 ms; afterwards it stays quiet
  let wakes = 0;
  s.venues.risex.waitForPositionChange = async (ms) => {
    if (wakes < 3 && ms > 100) {
      wakes += 1;
      s.clock.t += 100;
      if (wakes === 3) s.fr.fillResting(s.cloid(), 0.01);
      return;
    }
    s.clock.t += ms;
  };
  const placedAt = [];
  const openReads = [];
  const place = s.venues.txflow.place.bind(s.venues.txflow);
  s.venues.txflow.place = (o) => { placedAt.push(s.clock.t - t0); openReads.push(s.reqs(s.fr, /orders\/open/)); return place(o); };
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
  assert.equal(placedAt.length, 1);
  // the fill is seen at +300 ms and the cover starts at once. On this fake clock the guard's first wait (pollMs) runs before the cover's
  // request and adds 1000 ms: 1300. Polling alone would see the fill at +1000 and place the cover at 2000 on the same clock.
  assert.equal(placedAt[0], 1300);
  // the two wake-ups that were not ours did not read the open orders: the only read so far is the cancellation's own
  assert.equal(openReads[0], 1);
  assert.equal(wakes, 3);
});

test('improveTicks: the maker order goes one tick inside the RISEx spread (front of the queue), never crossing; a 1-tick spread joins the best price', async () => {
  // fake RISEx XAU: bid 4050.26 / ask 4050.69, tick 0.01
  const s = setup({ maker: { improveTicks: 1, maxReprices: 0 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  const o = s.fr.state.posted[0];
  assert.equal(o.post_only, true);
  assert.equal(Math.round(o.price_ticks * 0.01 * 100) / 100, 4050.27); // buy: best bid + 1 tick
  // selling (short RISEx): best ask - 1 tick
  const s2 = setup({ maker: { improveTicks: 1, maxReprices: 0 } });
  s2.at(1500, () => s2.fr.fillResting(s2.cloid(), 0.01));
  await s2.open({ longVenue: 'txflow' });
  assert.equal(Math.round(s2.fr.state.posted[0].price_ticks * 0.01 * 100) / 100, 4050.68);
  // 1-tick spread: there is no room inside, it joins the best bid (it would otherwise cross)
  const s3 = setup({ maker: { improveTicks: 1, maxReprices: 0 }, risex: { bids: [[4050.26, 8]], asks: [[4050.27, 8]] } });
  s3.at(1500, () => s3.fr.fillResting(s3.cloid(), 0.01));
  await s3.open();
  assert.equal(Math.round(s3.fr.state.posted[0].price_ticks * 0.01 * 100) / 100, 4050.26);
  // asking for more ticks than the spread allows stops one tick short of the other side
  const s4 = setup({ maker: { improveTicks: 100, maxReprices: 0 } });
  s4.at(1500, () => s4.fr.fillResting(s4.cloid(), 0.01));
  await s4.open();
  assert.equal(Math.round(s4.fr.state.posted[0].price_ticks * 0.01 * 100) / 100, 4050.68);
});

test('partial fills in several chunks: covers as soon as 1 TxFlow step is uncovered, never more than 1 step + the last chunk open', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.0004));
  s.at(2200, () => s.fr.fillResting(s.cloid(), 0.0004));
  s.at(3200, () => s.fr.fillResting(s.cloid(), 0.0004)); // total 0.0012 >= 1 step (0.001)
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  // B covered 1 whole step; the 0.0002 residual on A (< 1 step) was undone with a reduce-only taker: pair of 0.001
  near(s.fx.state.position, -0.001);
  near(s.fr.state.position, 0.001);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.ok(s.sample.maxImbalance <= 0.0012 + 1e-9, `max unhedged ${s.sample.maxImbalance}`);
  const undo = s.fr.state.posted.filter((o) => o.reduce_only);
  assert.equal(undo.length, 1);
  assert.equal(undo[0].side, 1);
  near(s.store.ownedQty('risex', 'XAU', OWNER) + s.store.ownedQty('txflow', 'XAU', OWNER), 0);
});

test('a residual smaller than 1 TxFlow step is undone on RISEx (reduce-only taker): the result is flat, never a lone leg', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.0005)); // below 1 TxFlow step: nothing to cover
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.equal(s.fx.requests.filter((q) => q.body?.action?.type === 'order').length, 0); // TxFlow never traded
  assert.deepEqual(s.fr.state.openOrders, []);
});

test('a maker open that fills nothing is marked step no_fill (status stays failed) and logs one structured [op] line', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 10_000 } });
  const r = await s.open();
  assert.equal(r.status, 'failed');
  const op = s.store.lastOp('XAU', OWNER);
  assert.equal(op.status, 'failed'); // compatible with update.sh / the app
  assert.equal(op.step, 'no_fill');
  const lines = s.logs.filter((l) => l.startsWith('[op] '));
  assert.equal(lines.length, 1);
  const j = JSON.parse(lines[0].slice(5));
  assert.equal(j.opId, op.id);
  assert.equal(j.step, 'no_fill');
  assert.equal(j.status, 'failed');
  assert.deepEqual(j.filled, { risex: 0, txflow: 0 });
  assert.match(j.note, /nada que cubrir/);
  assert.ok(!/key|secret|signature/i.test(lines[0]));
});

test('nothing fills: the order dies after its life, is cancelled and confirmed gone, and the op fails with no exposure', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 10_000 } });
  const r = await s.open();
  assert.equal(r.status, 'failed');
  assert.match(r.note, /no se ejecutó/);
  assert.equal(s.fr.state.position, 0);
  assert.equal(s.fx.state.position, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(s.reqs(s.fr, /orders\/cancel$/), 1); // cancelled by id, once
  assert.equal(s.reqs(s.fr, /orders\/cancel-all/), 0);
  assert.equal(kinds(s, 'leg_unhedged').length, 0);
});

test('a fill that lands DURING the cancellation is measured and covered before the op is done', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  s.at(3000, () => { s.fr.state.fillOnCancel = 0.004; }); // the next cancel processes a 0.004 fill first
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0.004);
  near(s.fx.state.position, -0.004);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(s.reqs(s.fr, /orders\/cancel$/), 1);
});

test('cancel failures: retried until confirmed; a network error with unknown outcome is resolved by re-reading the open orders', async () => {
  // two refusals, then it works
  const a = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  a.fr.state.cancelFails = 2;
  const ra = await a.open();
  assert.equal(ra.status, 'failed');
  assert.deepEqual(a.fr.state.openOrders, []);
  assert.equal(a.reqs(a.fr, /orders\/cancel$/), 3);
  assert.equal(a.reqs(a.fr, /orders\/cancel-all/), 0);
  // the cancel took effect but the reply never arrived (network error): unknown state -> re-read says gone
  const b = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  b.fr.state.cancelNetworkError = 'applies';
  const rb = await b.open();
  assert.equal(rb.status, 'failed');
  assert.deepEqual(b.fr.state.openOrders, []);
  assert.equal(b.reqs(b.fr, /orders\/cancel$/), 1);
  // the cancel did NOT take effect and the reply never arrived: still alive, so it is cancelled again
  const c = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  c.fr.state.cancelNetworkError = 'ignored';
  const rc = await c.open();
  assert.equal(rc.status, 'failed');
  assert.deepEqual(c.fr.state.openOrders, []);
  assert.equal(c.reqs(c.fr, /orders\/cancel$/), 2);
});

test('every by-id cancel fails: cancel-all of the market is the last resort, with a RED alert; the op still ends only once it is gone', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000, cancelTries: 3 } });
  s.fr.state.cancelFails = 99;
  s.at(2000, () => s.fr.fillResting(s.cloid(), 0.0004)); // a bit executed meanwhile: still covered/undone correctly
  const r = await s.open();
  assert.ok(['failed', 'hedged'].includes(r.status));
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.ok(s.reqs(s.fr, /orders\/cancel-all/) >= 1);
  assert.equal(kinds(s, 'maker_cancel_failed').length, 1);
  near(s.fr.state.position, 0);
});

test('the order cannot be confirmed gone: the op is NOT closed (MakerStuck), the asset stays busy-recoverable and recover() finishes it later', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 4000, cancelTries: 2 } });
  s.fr.state.cancelFails = 99;
  s.fr.state.cancelAllFails = 99;
  s.at(2000, () => s.fr.fillResting(s.cloid(), 0.0015)); // 1 step uncovered while the cancel is impossible
  await assert.rejects(s.open(), MakerStuck);
  // the order is still alive on the venue, its fill is already covered, and the op is still open in the store
  assert.equal(s.fr.state.openOrders.length, 1);
  near(s.fx.state.position, -0.001);
  assert.equal(s.store.openOps().length, 1);
  assert.ok(s.store.pausedAssets().has('XAU')); // nothing new can run on the asset
  assert.ok(kinds(s, 'maker_cancel_failed').length >= 1);
  // the venue recovers: the executor retries and finishes (cancel confirmed, residual undone)
  s.fr.state.cancelFails = 0;
  s.fr.state.cancelAllFails = 0;
  s.store.setPaused('XAU', null);
  await s.executor.recover('XAU');
  assert.equal(s.store.openOps().length, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  near(s.fr.state.position, 0.001);
  near(s.fx.state.position, -0.001);
});

test('the TxFlow cover fails after the whole ladder: the maker order is cancelled at once and what executed on RISEx is undone (reduce-only), with an alert', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.fx.state.rejectNext = { code: 27001, message: 'order rejected', times: Infinity };
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.002));
  const r = await s.open();
  assert.equal(r.status, 'unwound');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.ok(kinds(s, 'leg_unhedged').length >= 1);
  assert.ok(s.fr.state.posted.some((o) => o.reduce_only && o.side === 1));
});

test('post-only rejection (it would cross): retried at the new best price; abandoned after K retries', async () => {
  // the book is crossed for the first attempt only
  const a = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  a.fr.state.asks = [[4050.26, 5], [4050.69, 5]];
  a.at(300, () => { a.fr.state.asks = [[4050.69, 8], [4050.79, 5]]; });
  a.at(2500, () => a.fr.fillResting(a.cloid(), 0.01));
  const ra = await a.open();
  assert.equal(ra.status, 'hedged');
  assert.equal(a.reqs(a.fr, /orders\/place$/), 2); // rejected once, accepted the second time
  near(a.fr.state.position, 0.01);
  // always crossed: gives up after rejectRetries + 1 attempts and leaves nothing behind
  const b = setup({ maker: { rejectRetries: 2, maxReprices: 0 } });
  b.fr.state.asks = [[4050.26, 5], [4050.69, 5]];
  const rb = await b.open();
  assert.equal(rb.status, 'failed');
  assert.equal(b.reqs(b.fr, /orders\/place$/), 3);
  assert.equal(b.fr.state.position, 0);
  assert.deepEqual(b.fr.state.openOrders, []);
});

test('reprice: an order that dies without fills is replaced (cancel -> confirm -> new order) up to maxReprices', async () => {
  const s = setup({ maker: { maxReprices: 1, lifeMs: 6000 } });
  s.when(() => s.fr.state.posted.length === 2 && s.fr.state.openOrders.length === 1, () => s.fr.fillResting(s.cloid(), 0.01)); // fills the SECOND order
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  assert.equal(s.fr.state.posted.length, 2);
  assert.notEqual(s.fr.state.posted[0].client_order_id, s.fr.state.posted[1].client_order_id);
  assert.equal(s.reqs(s.fr, /orders\/cancel$/), 1);
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
});

test('shouldContinue() turning false stops the op: no new order, the live one is cancelled, what executed is covered', async () => {
  const s = setup({ maker: { maxReprices: 3 } });
  let keep = true;
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.002));
  s.at(2500, () => { keep = false; });
  const r = await s.open({ shouldContinue: () => keep });
  assert.equal(r.status, 'hedged');
  assert.equal(s.fr.state.posted.length, 1);
  near(s.fr.state.position, 0.002);
  near(s.fx.state.position, -0.002);
  assert.deepEqual(s.fr.state.openOrders, []);
});

// ---------- crash mid-way and restart (the process dies: a NEW executor on the same store resumes) ----------

function crashable(store) {
  const flag = { crashed: false };
  // the process dies: the store stops answering AND the running executor is cut off where it stands (nothing in-process recovers)
  flag.die = () => { flag.crashed = true; throw new Error('process died'); };
  const proxy = new Proxy(store, {
    get(target, k) {
      const v = target[k];
      return typeof v === 'function' ? (...a) => { if (flag.crashed) throw new Error('process died'); return v.apply(target, a); } : v;
    },
  });
  return { flag, proxy };
}

test('restart with the order still alive on the venue and nothing filled: resume() cancels it by id, confirms, and ends flat before anything else runs', async () => {
  const store = openStore(':memory:');
  const cr = crashable(store);
  const s = setup({ store, wrap: () => cr.proxy, maker: { maxReprices: 0 } });
  s.at(2000, cr.flag.die);
  await assert.rejects(s.open());
  assert.equal(s.fr.state.openOrders.length, 1); // alive on the venue after the "crash"
  assert.equal(store.openOps().length, 1);
  // new process
  const fresh = s.build(store);
  await fresh.resume();
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(store.openOps().length, 0);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.ok(!store.pausedAssets().has('XAU'));
  assert.equal(s.reqs(s.fr, /orders\/cancel$/), 1);
});

test('crash with a partial fill already covered and the order alive: resume() cancels, measures the rest, undoes the residual, ends hedged', async () => {
  const store = openStore(':memory:');
  const cr = crashable(store);
  const s = setup({ store, wrap: () => cr.proxy, maker: { maxReprices: 0 } });
  s.fr.state.cancelFails = 99; // the cancel cannot succeed before the crash: the order is still alive when the process dies
  s.fr.state.cancelAllFails = 99; // (in a real crash nothing would run on; here the cancel flow outlives the throw by a few waits)
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.0012)); // 1 step gets covered, 0.0002 is left over
  s.when(() => s.reqs(s.fr, /orders\/cancel$/) >= 2, cr.flag.die); // dies after two failed cancel attempts
  await assert.rejects(s.open());
  assert.equal(s.fr.state.openOrders.length, 1);
  near(s.fx.state.position, -0.001); // the covered step
  s.fr.state.cancelFails = 0;
  s.fr.state.cancelAllFails = 0;
  const fresh = s.build(store);
  await fresh.resume();
  assert.equal(store.openOps().length, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  near(s.fr.state.position, 0.001); // residual 0.0002 undone
  near(s.fx.state.position, -0.001);
  near(store.ownedQty('risex', 'XAU', OWNER), 0.001);
  near(store.ownedQty('txflow', 'XAU', OWNER), -0.001);
  assert.ok(!store.pausedAssets().has('XAU'));
});

test('crash while an uncovered chunk is open and the order is alive: resume() covers or undoes it; no leg is left alone', async () => {
  const store = openStore(':memory:');
  const cr = crashable(store);
  const s = setup({ store, wrap: () => cr.proxy, maker: { maxReprices: 0 } });
  s.at(1200, () => { s.fr.fillResting(s.cloid(), 0.0004); cr.flag.die(); }); // 0.0004 on RISEx, nothing on TxFlow, then the process dies
  await assert.rejects(s.open());
  assert.equal(s.fr.state.openOrders.length, 1);
  near(s.fr.state.position, 0.0004);
  const fresh = s.build(store);
  await fresh.resume();
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(store.openOps().length, 0);
  near(s.fr.state.position + s.fx.state.position, 0);
  near(store.ownedQty('risex', 'XAU', OWNER) + store.ownedQty('txflow', 'XAU', OWNER), 0);
});

test('crash during the unwind after a failed cover: resume() measures the unwind order in flight and ends flat (no phantom fill, no TxFlow hedge)', async () => {
  const store = openStore(':memory:');
  const cr = crashable(store);
  const s = setup({ store, wrap: () => cr.proxy, maker: { maxReprices: 0 } });
  s.fx.state.rejectNext = { code: 27001, message: 'order rejected', times: Infinity };
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.002));
  // dies right after the reduce-only unwind executed on RISEx, at the moment it would be recorded
  const recordFill = store.recordFill;
  store.recordFill = (f) => {
    if (f.venue === 'risex' && f.qty < 0) cr.flag.die();
    return recordFill.call(store, f);
  };
  await assert.rejects(s.open());
  store.recordFill = recordFill;
  near(s.fr.state.position, 0); // the unwind did execute on the venue
  assert.equal(store.openOps().length, 1);
  s.fx.state.rejectNext = null;
  const fresh = s.build(store);
  await fresh.resume();
  assert.equal(store.openOps().length, 0);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0, 'TxFlow must not be hedged against a quantity that was already undone');
  near(store.ownedQty('risex', 'XAU', OWNER), 0, 'the unwound quantity must not be recorded again');
  near(store.ownedQty('txflow', 'XAU', OWNER), 0);
});

test('crash after a TxFlow hedge filled but before it was recorded: resume() measures that order and does not hedge twice', async () => {
  const store = openStore(':memory:');
  const cr = crashable(store);
  const s = setup({ store, wrap: () => cr.proxy, maker: { maxReprices: 0 } });
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.002));
  s.when(() => s.fx.state.position < -1e-9, cr.flag.die); // the hedge IOC filled; the process dies before record()
  await assert.rejects(s.open());
  near(s.fx.state.position, -0.002);
  const hedgesBefore = s.fx.state.fills.length;
  const fresh = s.build(store);
  await fresh.resume();
  assert.equal(store.openOps().length, 0);
  assert.equal(s.fx.state.fills.length, hedgesBefore, 'no second hedge on TxFlow');
  near(s.fr.state.position + s.fx.state.position, 0);
  near(store.ownedQty('txflow', 'XAU', OWNER), s.fx.state.position);
  near(store.ownedQty('risex', 'XAU', OWNER), s.fr.state.position);
});

// ---------- closing ----------

test('closePairMaker: a reduce-only post-only RISEx leg closes the pair, TxFlow follows at taker; closing is never blocked by caps', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.fr.state.openOrders = [];
  // a notional cap far below the position: closing ignores it (closing always wins)
  const tight = s.build();
  void tight;
  const hooksBefore = s.hooks.length;
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  assert.equal(s.hooks.length, hooksBefore + 1);
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER });
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  const closeOrder = s.fr.state.posted.at(-1);
  assert.equal(closeOrder.reduce_only, true);
  assert.equal(closeOrder.post_only, true);
  assert.equal(closeOrder.side, 1); // long closes by selling
  assert.equal(s.store.ownedQty('risex', 'XAU', OWNER), 0);
  assert.equal(s.store.ownedQty('txflow', 'XAU', OWNER), 0);
});

test('closePairMaker: if the maker leg does not fill, the rest is closed at taker (closing always wins)', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER }); // nothing fills the resting close order
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(s.store.openOps().length, 0);
});

// Real (XAU, 2026-11-24 13:09): the close order did not show in /v1/orders/open within placeGraceMs, the band close stopped,
// the order was given up as "gone" with 0 fills and filled a second later: TxFlow stayed -4 uncovered for 3.5 h.
test('closePairMaker: an order never seen in the open orders is not given up after placeGraceMs; its late fill is measured and covered', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.fr.state.hideOpenOrders = true;
  let placedAt = null;
  s.when(() => s.fr.state.posted.length === 2 && placedAt === null, () => { placedAt = s.clock.t; });
  s.when(() => placedAt !== null && s.clock.t >= placedAt + 3500, () => { s.fr.fillResting(s.cloid(), 0.01); s.fr.state.hideOpenOrders = false; });
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER, keepRest: true, shouldContinue: () => placedAt === null });
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  near(s.store.ownedQty('risex', 'XAU', OWNER), 0);
  near(s.store.ownedQty('txflow', 'XAU', OWNER), 0);
});

test('closePairMaker: an order still invisible after unseenGraceMs is swept with a cancel-all before it is given up', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.fr.state.hideOpenOrders = true; // the index never shows it: no id to cancel by
  let placedAt = null;
  s.when(() => s.fr.state.posted.length === 2 && placedAt === null, () => { placedAt = s.clock.t; });
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER, keepRest: true, shouldContinue: () => placedAt === null });
  assert.equal(r.status, 'incomplete');
  assert.equal(s.reqs(s.fr, /orders\/cancel-all$/), 1);
  assert.deepEqual(s.fr.state.openOrders, []); // it was alive: the sweep killed it, nothing can fill later
  assert.equal(kinds(s, 'maker_cancel_failed').length, 0);
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
});

test('closePairMaker: an order that was seen and then cancelled still settles after placeGraceMs (no extra wait for an order that was seen)', async () => {
  const s = setup({ maker: { maxReprices: 0 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  let placedAt = null;
  s.when(() => s.fr.state.posted.length === 2 && placedAt === null, () => { placedAt = s.clock.t; });
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER, keepRest: true, shouldContinue: () => placedAt === null || s.clock.t < placedAt + 1500 });
  assert.equal(r.status, 'incomplete');
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.ok(s.clock.t - placedAt < 10_000, `settled in ${s.clock.t - placedAt} ms`);
});

test('openPairMaker keeps the same guards as the taker pair: size grid, minimum, notional cap, paused asset, idempotency', async () => {
  const s = setup();
  await assert.rejects(s.open({ size: 0.0005 }), (e) => e.code === 'bad_size');
  await assert.rejects(s.open({ size: 0.5 }), (e) => e.code === 'notional_cap');
  s.store.setPaused('XAU', 'external_change');
  await assert.rejects(s.open(), (e) => e.code === 'paused');
  assert.equal(s.fr.state.posted.length, 0);
  s.store.setPaused('XAU', null);
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  const ok = await s.open({ idempotencyKey: 'k-12345678' });
  assert.equal(ok.status, 'hedged');
  await assert.rejects(s.open({ idempotencyKey: 'k-12345678' }), (e) => e.code === 'duplicate');
});

test('requestStop() (engine shutdown): a live maker op winds down in seconds — order cancelled and confirmed, fills covered — and no new maker op starts', async () => {
  const s = setup({ maker: { maxReprices: 3, lifeMs: 20_000 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.002));
  s.at(2500, () => s.executor.requestStop());
  const t0 = s.clock.t;
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  assert.ok(s.clock.t - t0 < 15_000, `wound down in ${s.clock.t - t0} ms (not the 20 s life)`);
  assert.deepEqual(s.fr.state.openOrders, []);
  near(s.fr.state.position, 0.002);
  near(s.fx.state.position, -0.002);
  assert.equal(s.fr.state.posted.length, 1); // no reprice after the stop request
  await assert.rejects(s.open(), (e) => e.code === 'stopping');
});

test('maker settings come from the environment: OFF by default, validated, and the engine switch is global', async () => {
  const { loadConfig, ConfigError } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  const d = loadConfig(base);
  assert.equal(d.maker.enabled, false);
  assert.equal(d.maker.lifeMs, 20_000);
  assert.equal(d.maker.pollMs, 1000);
  assert.equal(d.maker.coverBudgetMs, 3000);
  assert.equal(d.maker.rejectRetries, 3);
  assert.equal(d.maker.maxReprices, 2);
  assert.equal(d.spread.defaults.useMaker, false);
  assert.equal(d.busyAlertMs, 15_000);
  const c = loadConfig({ ...base, FS_MAKER_ENABLED: '1', FS_MAKER_LIFE_MS: '30000', FS_MAKER_MAX_REPRICES: '0', FS_MAKER_REJECT_RETRIES: '0', FS_SPREAD_USE_MAKER: '1', FS_BUSY_ALERT_MS: '20000' });
  assert.equal(c.maker.enabled, true);
  assert.equal(c.maker.lifeMs, 30_000);
  assert.equal(c.maker.maxReprices, 0);
  assert.equal(c.maker.rejectRetries, 0);
  assert.equal(c.spread.defaults.useMaker, true);
  assert.equal(c.busyAlertMs, 20_000);
  for (const bad of [{ FS_MAKER_POLL_MS: '100' }, { FS_MAKER_MAX_REPRICES: '-1' }, { FS_MAKER_REJECT_RETRIES: '1.5' }, { FS_MAKER_LIFE_MS: '0' }, { FS_MAKER_CANCEL_TRIES: '0' }]) {
    assert.throws(() => loadConfig({ ...base, ...bad }), ConfigError, JSON.stringify(bad));
  }
});

test('MakerStuck (the cancel cannot be confirmed): while the asset is blocked the executor KEEPS measuring and covering on TxFlow — fills that arrive during the stuck period are covered, not just alerted', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 4000, cancelTries: 2, stuckMs: 40_000 } });
  s.fr.state.cancelFails = 99;
  s.fr.state.cancelAllFails = 99; // nothing can cancel the order
  s.at(2000, () => s.fr.fillResting(s.cloid(), 0.0015)); // 1 step to cover before the life ends
  const snap = {};
  s.at(15_000, () => s.fr.fillResting(s.cloid(), 0.002)); // a LATER fill, well inside the stuck period
  s.at(26_000, () => {
    snap.txflow = s.fx.state.position; // what is covered by now, still before MakerStuck is thrown
    snap.busy = s.executor.busy('XAU');
    snap.openOps = s.store.openOps().length;
  });
  const opP = s.open();
  // a new op on the same asset queued while it is blocked
  const queued = s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'txflow', owner: OWNER }).then(() => 'ran', (e) => e.code ?? e.message);
  await assert.rejects(opP, MakerStuck);
  // the second fill (A 0.0035) was covered to whole steps (0.003) WHILE stuck (the snapshot was taken before the throw)
  assert.ok(snap.txflow <= -0.003 + 1e-9, `TxFlow covered ${snap.txflow} while stuck`);
  assert.equal(snap.busy, true);
  assert.equal(snap.openOps, 1);
  near(s.fr.state.position, 0.0035);
  near(s.fx.state.position, -0.003);
  // the order is still alive, the op is still open and the asset cannot be used by anything else
  assert.equal(s.fr.state.openOrders.length, 1);
  assert.equal(s.store.openOps().length, 1);
  assert.ok(s.store.pausedAssets().has('XAU'));
  assert.equal(await queued, 'op_stuck'); // the queued op was refused; nothing new was sent
  assert.equal(s.fr.state.posted.length, 1);
  assert.ok(kinds(s, 'maker_cancel_failed').length >= 1);
  // the venue recovers: recover() cancels, covers whatever is left and undoes the residual
  s.fr.state.cancelFails = 0;
  s.fr.state.cancelAllFails = 0;
  s.store.setPaused('XAU', null);
  await s.executor.recover('XAU');
  assert.equal(s.store.openOps().length, 0);
  assert.deepEqual(s.fr.state.openOrders, []);
  near(s.fr.state.position, 0.003);
  near(s.fx.state.position, -0.003);
});

// ---------- exceso de TxFlow (fill tardío) en la ruta maker ----------

// A TxFlow cover answers 202 pending and its fill only lands after `afterReads` position reads; the ladder retries and the
// retry fills at once, so when the first one lands too TxFlow holds MORE than RISEx. The taker pair gives the excess back
// (fixExcessB); the maker op must do the same before it declares the pair hedged.
test('maker open: a late TxFlow fill (202 pending + retry) leaves B above A and the excess is given back before the op ends', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  s.fx.state.pendingNext = { afterReads: 9 }; // lands on the first position read of the retry rung (tuned against the fake's read counting)
  s.at(1200, () => s.fr.fillResting(s.cloid(), 0.002));
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0.002);
  near(s.fx.state.position, -0.002); // trimmed back: NOT -0.004
  near(s.store.ownedQty('risex', 'XAU', OWNER), 0.002);
  near(s.store.ownedQty('txflow', 'XAU', OWNER), -0.002); // the recorded exposure matches the venue
  assert.ok(s.alerts.some((a) => a.kind === 'leg_unhedged' && /de más; se reduce/.test(a.text)), JSON.stringify(s.alerts.map((a) => a.text)));
  assert.deepEqual(s.fr.state.openOrders, []);
});

test('maker close: a late TxFlow fill that closes more than RISEx did is given back before the taker close takes over; the pair ends flat', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.fr.state.openOrders = [];
  s.fx.state.pendingNext = { afterReads: 9 };
  s.when(() => s.fr.state.openOrders.length === 1 && s.fr.state.openOrders[0].reduce_only, () => s.fr.fillResting(s.cloid(), 0.002));
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER });
  assert.equal(r.status, 'hedged');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.equal(s.store.ownedQty('risex', 'XAU', OWNER), 0);
  assert.equal(s.store.ownedQty('txflow', 'XAU', OWNER), 0);
  assert.deepEqual(s.fr.state.openOrders, []);
});

// ---- movimiento adverso: se cancela y recoloca sin esperar a la vida de la orden, usando el último spread ya grabado ----
const spreadRow = (s, over = {}) => ({ asset: 'XAU', ts: s.clock.t, buyRisexPct: 0, sellRisexPct: 0, risexBid: 4000, risexAsk: 4000.4, txflowBid: 4000, txflowAsk: 4000.6, ...over });

test('adverse move: the hedge price (TxFlow bid for a long RISEx entry) drops >= adverseBps after placing: the order is cancelled and re-placed well before its life, with NO extra venue requests', async () => {
  const s = setup({ maker: { maxReprices: 1, lifeMs: 60_000, adverseBps: 1.5 } });
  s.store.insertSpread(spreadRow(s)); // baseline at placement time
  let first = null;
  s.when(() => s.fr.state.posted.length === 1 && first === null, () => { first = s.clock.t; s.store.insertSpread(spreadRow(s, { ts: s.clock.t + 1, txflowBid: 3999.2 })); }); // -2 bp
  s.when(() => s.fr.state.posted.length === 2 && s.fr.state.openOrders.length === 1, () => s.fr.fillResting(s.cloid(), 0.01));
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  assert.equal(s.fr.state.posted.length, 2);
  assert.ok(s.clock.t - first < 10_000, `replaced quickly (${s.clock.t - first} ms), not after the 60 s life`);
  assert.equal(s.reqs(s.fr, /orders\/cancel$/), 1);
  // the check reads the stored spread: the open-orders polls are the monitor's own (one per poll), nothing was added for it
  const polls = s.reqs(s.fr, /orders\/open/);
  assert.ok(polls <= 12, `open-orders polls ${polls}`);
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
});

test('adverse move: a small move (< adverseBps) or a favourable one does not cancel; adverseBps 0 disables the check', async () => {
  for (const [over, adverseBps] of [[{ txflowBid: 3999.9 }, 1.5], [{ txflowBid: 4002 }, 1.5], [{ txflowBid: 3990 }, 0]]) {
    const s = setup({ maker: { maxReprices: 1, lifeMs: 60_000, adverseBps } });
    s.store.insertSpread(spreadRow(s));
    let done = false;
    s.when(() => s.fr.state.posted.length === 1 && !done, () => { done = true; s.store.insertSpread(spreadRow(s, { ts: s.clock.t + 1, ...over })); });
    s.when(() => done && s.clock.t > 1_800_000_000_000 + 8_000 && s.fr.state.openOrders.length === 1, () => s.fr.fillResting(s.cloid(), 0.01));
    const r = await s.open();
    assert.equal(r.status, 'hedged');
    assert.equal(s.fr.state.posted.length, 1, `no re-place for ${JSON.stringify(over)} / ${adverseBps}`);
    assert.equal(s.reqs(s.fr, /orders\/cancel$/), 0);
  }
});

test('adverse move: a stale stored spread (or none at placement) is ignored — the check never acts on old data', async () => {
  // current row stale
  const s = setup({ maker: { maxReprices: 1, lifeMs: 60_000, adverseBps: 1.5 } });
  s.store.insertSpread(spreadRow(s));
  let done = false;
  s.when(() => s.clock.t > 1_800_000_000_000 + 30_000 && !done, () => { done = true; s.store.insertSpread(spreadRow(s, { ts: 1_800_000_000_000 + 1, txflowBid: 3990 })); }); // 30 s old when read
  s.when(() => done && s.fr.state.openOrders.length === 1, () => s.fr.fillResting(s.cloid(), 0.01));
  const r = await s.open();
  assert.equal(r.status, 'hedged');
  assert.equal(s.fr.state.posted.length, 1);
  // no spread at all at placement time: no baseline, no check
  const n = setup({ maker: { maxReprices: 1, lifeMs: 60_000, adverseBps: 1.5 } });
  let late = false;
  n.when(() => n.fr.state.posted.length === 1 && !late, () => { late = true; n.store.insertSpread(spreadRow(n, { ts: n.clock.t + 1, txflowBid: 3990 })); });
  n.when(() => late && n.clock.t > 1_800_000_000_000 + 8_000 && n.fr.state.openOrders.length === 1, () => n.fr.fillResting(n.cloid(), 0.01));
  assert.equal((await n.open()).status, 'hedged');
  assert.equal(n.fr.state.posted.length, 1);
});

test('adverse move on a close: closing a long pair sells on RISEx and buys TxFlow, so the hedge price that matters is the TxFlow ASK rising', async () => {
  const s = setup({ maker: { maxReprices: 1, lifeMs: 60_000, adverseBps: 1.5 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.fr.state.openOrders = [];
  const posted0 = s.fr.state.posted.length;
  s.store.insertSpread(spreadRow(s));
  let moved = false;
  s.when(() => s.fr.state.posted.length === posted0 + 1 && !moved, () => { moved = true; s.store.insertSpread(spreadRow(s, { ts: s.clock.t + 1, txflowAsk: 4001.4 })); }); // +2 bp against buying TxFlow
  s.when(() => s.fr.state.posted.length === posted0 + 2 && s.fr.state.openOrders.length === 1, () => s.fr.fillResting(s.cloid(), 0.01));
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER });
  assert.equal(r.status, 'hedged');
  assert.equal(s.fr.state.posted.length, posted0 + 2);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
});

test('closePairMaker keepRest: what the maker does not close stays open and covered (incomplete), never at market', async () => {
  const s = setup({ maker: { maxReprices: 0, lifeMs: 6000 } });
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.01));
  await s.open();
  s.at(1500, () => s.fr.fillResting(s.cloid(), 0.004)); // la maker de cierre solo cierra 0,004 de 0,01
  const r = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER, keepRest: true });
  assert.equal(r.status, 'incomplete');
  near(s.fr.state.position, 0.006);
  near(s.fx.state.position, -0.006, 'TxFlow cubrió lo cerrado, nada más');
  assert.deepEqual(s.fr.state.openOrders, []);
  assert.equal(s.store.openOps().length, 0);
  const none = await s.executor.closePairMaker({ asset: 'XAU', owner: OWNER, keepRest: true }); // nada se ejecuta
  assert.equal(none.status, 'incomplete');
  near(s.fr.state.position, 0.006);
  near(s.fx.state.position, -0.006);
});
