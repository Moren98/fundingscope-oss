import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, ExecutorRefused } from '../../server/engine/executor.js';
import { createFundingCarry, carryOf, sideIn, boundariesIn, lastBoundary, inFundingWindow, entryDecision, carryStats, realRisexFunding, commonWindowExists } from '../../server/engine/strategies/funding-carry.js';
import { createSpreadArb } from '../../server/engine/strategies/spread-arb.js';
import { CARRY_DEFAULTS } from '../../server/engine/config.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const HOUR = 3_600_000;
const H0 = Math.floor(1_800_000_000_000 / HOUR) * HOUR; // an exact funding hour
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);
// books of the doubles and the stored spread rows agree: entry spread buyRisex = (4000.4 - 4000.2)/mid ≈ +0.005 %
const BOOK = { risexBid: 4000, risexAsk: 4000.2, txflowBid: 4000.4, txflowAsk: 4000.6 };

function setup({ cfg = {}, limits = {}, config = {}, store = openStore(':memory:'), clock = { t: H0 + 30 * 60_000 }, fakes = null, other = {}, withScanner = true } = {}) {
  const now = () => clock.t;
  const agent = fakes?.agent ?? newAgent();
  const fr = fakes?.fr ?? createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, now, bids: [[BOOK.risexBid, 50]], asks: [[BOOK.risexAsk, 50]] });
  const fx = fakes?.fx ?? createFakeTxflow({ agentAddress: agent.address, now, bids: [[BOOK.txflowBid, 50]], asks: [[BOOK.txflowAsk, 50]] });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const alerts = [];
  const cleared = [];
  const alert = (kind, key, text) => alerts.push({ kind, key, text });
  const lim = { maxLegNotionalUsd: 1000, maxSlippageBps: 30, ...limits };
  const executor = createExecutor({ venues, store, registry, limits: lim, alert, sleep: async (ms) => { clock.t += ms; }, now });
  const calls = { openPair: [], closePair: [] };
  const exec = {
    ...executor,
    openPair: (a) => { calls.openPair.push(a); return executor.openPair(a); },
    closePair: (a) => { calls.closePair.push(a); return executor.closePair(a); },
  };
  const env = { fresh: true, scanOk: true, otherActive: false, ...other };
  const scanner = { lastOk: () => (env.scanOk ? clock.t : clock.t - 3_600_000) };
  const carry = createFundingCarry({
    store, executor: exec, venues, registry, collector: { fresh: () => env.fresh }, fundingScanner: withScanner ? scanner : null, alert, clearAlert: (k, key) => cleared.push({ kind: k, key }),
    limits: lim, getLeverage: () => 10, isMaintenance: () => false, otherActive: () => env.otherActive, now, openCooldownMs: 0, closeRetryMs: 0,
    config: { assets: ['XAU'], defaults: { size: 0.01, ...cfg }, ...config },
  });
  return { store, clock, fr, fx, agent, venues, executor, exec, calls, alerts, cleared, env, carry, lim, now, fakes: { fr, fx, agent } };
}

function nextBoundary(t) { return (Math.floor(t / HOUR) + 1) * HOUR; }
// Funding series of 24 h (one sample every 5 min). APR % per venue; the last sample can differ (the "current" value).
function feedFunding(s, { rx, tx, lastRx = rx, lastTx = tx, hours = 24 }) {
  const n = hours * 12;
  for (let i = n; i >= 0; i--) {
    const ts = s.clock.t - i * 5 * 60_000;
    for (const [venue, apr, last] of [['risex', rx, lastRx], ['txflow', tx, lastTx]]) {
      const a = i === 0 ? last : apr;
      s.store.insertFundingRate({ asset: 'XAU', venue, ts, rate: a / 100 / 8760, intervalMs: HOUR, apr: a, nextTs: nextBoundary(ts) });
    }
  }
}
function row(s, over = {}) {
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, ...BOOK, buyRisexPct: 0, sellRisexPct: 0, ...over });
}
// refresh the funding "now" sample (same APRs) and a fresh spread row at the current clock
function refresh(s, { rx, tx, bookOver = {}, spreadOver = {} } = {}) {
  for (const [venue, apr] of [['risex', rx], ['txflow', tx]]) {
    if (apr === undefined) continue;
    s.store.insertFundingRate({ asset: 'XAU', venue, ts: s.clock.t, rate: apr / 100 / 8760, intervalMs: HOUR, apr, nextTs: nextBoundary(s.clock.t) });
  }
  row(s, { ...bookOver, ...spreadOver });
}
const posQty = (s) => ({ rx: s.fr.state.position, tx: s.fx.state.position });

// ---------- puro ----------

test('carryOf / sideIn / funding grid helpers', () => {
  near(carryOf('buyRisex', 5, 11), 6); // long RISEx pays 5, short TxFlow receives 11
  near(carryOf('sellRisex', 5, 11), -6);
  assert.equal(sideIn('buyRisex', 'risex'), 1);
  assert.equal(sideIn('buyRisex', 'txflow'), -1);
  assert.equal(sideIn('sellRisex', 'risex'), -1);
  assert.equal(lastBoundary(H0 + HOUR, HOUR, H0 + 90 * 60_000), H0 + HOUR);
  assert.equal(lastBoundary(H0 + HOUR, HOUR, H0 + 30 * 60_000), H0);
  assert.deepEqual(boundariesIn(H0 + HOUR, HOUR, H0 + 10, H0 + 2 * HOUR + 5), [H0 + HOUR, H0 + 2 * HOUR]);
  assert.deepEqual(boundariesIn(H0 + HOUR, HOUR, H0 + HOUR, H0 + 2 * HOUR), [H0 + 2 * HOUR]); // (from, to]
});

test('inFundingWindow: only from :00:15 to 15 min after the payment of BOTH venues', () => {
  const g = { risex: { nextTs: H0 + HOUR, intervalMs: HOUR }, txflow: { nextTs: H0 + HOUR, intervalMs: HOUR } };
  assert.equal(inFundingWindow(g, H0 + 30 * 60_000), false);
  assert.equal(inFundingWindow(g, H0 + HOUR - 1000), false);
  assert.equal(inFundingWindow(g, H0 + HOUR + 5_000), false); // too early: the payment is not settled yet
  assert.equal(inFundingWindow(g, H0 + HOUR + 20_000), true);
  assert.equal(inFundingWindow(g, H0 + HOUR + 14 * 60_000), true);
  assert.equal(inFundingWindow(g, H0 + HOUR + 16 * 60_000), false);
  const g2 = { risex: g.risex, txflow: { nextTs: H0 + HOUR + 30 * 60_000, intervalMs: HOUR } }; // TxFlow pays at :30
  assert.equal(inFundingWindow(g2, H0 + HOUR + 20_000), false);
});

test('commonWindowExists: the post-payment windows of both venues must overlap; grids further apart than the window length leave none', () => {
  const g = (rx, tx, irx = HOUR, itx = HOUR) => ({ risex: { nextTs: H0 + HOUR + rx, intervalMs: irx }, txflow: { nextTs: H0 + HOUR + tx, intervalMs: itx } });
  assert.equal(commonWindowExists(g(0, 0)), true);
  assert.equal(commonWindowExists(g(0, 10 * 60_000)), true); // 10 min apart: [:10:15, :15:00] is common
  assert.equal(commonWindowExists(g(0, 14 * 60_000)), true);
  assert.equal(commonWindowExists(g(0, 15 * 60_000)), false); // payments 15 min apart: the first window is over when the second opens
  assert.equal(commonWindowExists(g(0, 30 * 60_000)), false);
  assert.equal(commonWindowExists(g(30 * 60_000, 0)), false); // symmetric
  assert.equal(commonWindowExists({ risex: g(0, 0).risex, txflow: null }), true); // unknown grid: cannot tell, no false alarm
  assert.equal(commonWindowExists(g(0, 0, HOUR, 8 * HOUR)), true); // 8 h grid sharing an hour mark with the hourly one
});

test('entryDecision: needs the 24 h mean, the current in the same sense, the expected carry over the hold and a not-too-bad entry spread', () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  const stats = carryStats(s.store, 'XAU', s.clock.t);
  near(stats.h24.buyRisex, 30, 1e-6);
  near(stats.h24.sellRisex, -30, 1e-6);
  const cfg = { ...CARRY_DEFAULTS };
  const good = { ...BOOK, buyRisexPct: 0.005, sellRisexPct: -0.015 };
  const d = entryDecision(stats, cfg, { feesPct: 0.1455, maker: false, row: good });
  assert.equal(d.direction, 'buyRisex');
  near(d.evals.buyRisex.expected, 30 * 72 / 8760 + 0.005, 1e-9);
  assert.equal(d.evals.sellRisex.why, 'carry_bajo');
  // entry too bad
  assert.equal(entryDecision(stats, cfg, { feesPct: 0.1455, maker: false, row: { ...good, buyRisexPct: -0.05 } }).evals.buyRisex.why, 'spread_entrada_malo');
  // not enough expected carry: min APR passes but 72 h do not pay fees x 1.2
  const s2 = setup();
  feedFunding(s2, { rx: 10, tx: 20 });
  assert.equal(entryDecision(carryStats(s2.store, 'XAU', s2.clock.t), cfg, { feesPct: 0.1455, maker: false, row: good }).evals.buyRisex.why, 'carry_insuficiente');
  // maker mode uses the maker entry spread of RISEx: (txBid - rxBid)/mid
  const mk = entryDecision(stats, cfg, { feesPct: 0.1055, maker: true, row: good });
  near(mk.evals.buyRisex.entry, (4000.4 - 4000) / ((4000 + 4000.2 + 4000.4 + 4000.6) / 4) * 100, 1e-9);
});

// ---------- entrada ----------

test('picks the right direction with funding of different sign: long RISEx / short TxFlow when TxFlow pays more, the opposite otherwise', async () => {
  const a = setup();
  feedFunding(a, { rx: -20, tx: 10 }); // RISEx longs are PAID 20 %, TxFlow shorts receive 10 % → +30 % carry buyRisex
  row(a, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await a.carry.start('XAU');
  await a.carry.tick();
  assert.equal(a.calls.openPair.length, 1);
  assert.equal(a.calls.openPair[0].longVenue, 'risex');
  assert.equal(a.calls.openPair[0].owner, 'bot:carry-XAU');
  assert.ok(posQty(a).rx > 0 && posQty(a).tx < 0);
  assert.equal(a.carry.status('XAU').position.direction, 'buyRisex');

  const b = setup();
  feedFunding(b, { rx: 40, tx: 5 }); // RISEx shorts receive 40 %, TxFlow longs pay 5 % → sellRisex +35
  row(b, { buyRisexPct: -0.015, sellRisexPct: 0.005 });
  await b.carry.start('XAU');
  await b.carry.tick();
  assert.equal(b.calls.openPair[0].longVenue, 'txflow');
  assert.ok(posQty(b).rx < 0 && posQty(b).tx > 0);
  assert.equal(b.carry.status('XAU').position.direction, 'sellRisex');
});

test('a spike does not open: the 24 h mean below the minimum blocks even when the current value is huge; the current in the opposite sense blocks too', async () => {
  const a = setup();
  feedFunding(a, { rx: 5, tx: 7, lastRx: 5, lastTx: 80 }); // 24 h ≈ +2 %, now +75 %
  row(a, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await a.carry.start('XAU');
  await a.carry.tick();
  assert.equal(a.calls.openPair.length, 0);
  assert.equal(a.carry.status('XAU').entry.buyRisex.why, 'carry_bajo');
  const b = setup();
  feedFunding(b, { rx: 10, tx: 60, lastRx: 30, lastTx: 10 }); // mean +50 %, current -20 %
  row(b, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await b.carry.start('XAU');
  await b.carry.tick();
  assert.equal(b.calls.openPair.length, 0);
  assert.equal(b.carry.status('XAU').entry.buyRisex.why, 'carry_actual_en_contra');
});

test('an entry spread worse than -maxEntryCostBps does not open (venues apart against us); a good one does', async () => {
  const a = setup();
  feedFunding(a, { rx: 10, tx: 40 });
  row(a, { buyRisexPct: -0.05, sellRisexPct: -0.015 }); // -5 bp
  await a.carry.start('XAU');
  await a.carry.tick();
  assert.equal(a.calls.openPair.length, 0);
  assert.equal(a.carry.status('XAU').entry.buyRisex.why, 'spread_entrada_malo');
  a.clock.t += 10_000;
  refresh(a, { rx: 10, tx: 40, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await a.carry.tick();
  assert.equal(a.calls.openPair.length, 1);
});

test('same guards as the spread: stale data, not enough samples, unreadable funding (alert once, re-armed), paused asset', async () => {
  const a = setup();
  feedFunding(a, { rx: 10, tx: 40 });
  row(a, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await a.carry.start('XAU');
  a.env.fresh = false;
  await a.carry.tick();
  assert.equal(a.carry.status('XAU').why, 'datos_no_frescos');
  a.env.fresh = true;
  a.env.scanOk = false;
  await a.carry.tick();
  assert.equal(a.carry.status('XAU').why, 'funding_ilegible');
  await a.carry.tick();
  assert.equal(a.alerts.filter((x) => x.kind === 'carry_funding_unreadable').length, 1, 'alerts once');
  assert.equal(a.calls.openPair.length, 0);
  a.env.scanOk = true;
  await a.carry.tick();
  assert.ok(a.cleared.some((c) => c.kind === 'carry_funding_unreadable'));
  assert.equal(a.calls.openPair.length, 1);

  const b = setup();
  feedFunding(b, { rx: 10, tx: 40, hours: 0.5 }); // only ~6 samples
  row(b, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await b.carry.start('XAU');
  await b.carry.tick();
  assert.equal(b.carry.status('XAU').why, 'datos_insuficientes');

  const c = setup();
  feedFunding(c, { rx: 10, tx: 40 });
  row(c, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  c.store.setPaused('XAU', 'test');
  await c.carry.start('XAU');
  await c.carry.tick();
  assert.equal(c.carry.status('XAU').why, 'en_pausa');
});

// ---------- exclusión mutua ----------

test('mutual exclusion with the spread strategy, both ways: neither opens nor starts on an asset the other uses', async () => {
  // carry active → spread refuses to start and does not open
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  const spread = createSpreadArb({
    store: s.store, executor: s.executor, venues: s.venues, registry, collector: { fresh: () => true }, alert: () => {}, now: s.now, limits: s.lim,
    otherActive: (a) => s.carry.active(a), config: { assets: ['XAU'], defaults: { size: 0.01 } },
  });
  await assert.rejects(spread.start('XAU'), (e) => e.code === 'exclusive' && /carry/.test(e.message));
  // spread active → carry refuses to start
  const t = setup();
  const spread2 = createSpreadArb({
    store: t.store, executor: t.executor, venues: t.venues, registry, collector: { fresh: () => true }, alert: () => {}, now: t.now, limits: t.lim,
    otherActive: () => false, config: { assets: ['XAU'], defaults: { size: 0.01 } },
  });
  t.store.setSetting('spread:XAU', { enabled: true, cfg: {}, cycle: null, nextSide: null });
  const t2 = setup({ store: t.store, other: { otherActive: true } });
  await assert.rejects(t2.carry.start('XAU'), (e) => e.code === 'exclusive' && /spread/.test(e.message));
  void spread2;
  // and a started carry does not open while the other becomes active (position/cycle there)
  const u = setup();
  feedFunding(u, { rx: 10, tx: 40 });
  row(u, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await u.carry.start('XAU');
  u.env.otherActive = true;
  await u.carry.tick();
  assert.equal(u.carry.status('XAU').why, 'exclusion_spread');
  assert.equal(u.calls.openPair.length, 0);
  // spread-arb's gate says so too
  assert.equal(typeof spread.active, 'function');
});

// ---------- mantener ----------

test('accrues funding: REAL RISEx (venue_funding, prorated by our share of the snapshot) and ESTIMATED TxFlow (rate × size × mark) stay separate', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  const entryTs = s.clock.t;
  const b1 = nextBoundary(entryTs);
  // time passes beyond the first payment: new samples (funding keeps its APRs) and a real RISEx payment record
  s.clock.t = b1 + 20_000;
  refresh(s, { rx: 10, tx: 40 });
  const rxRate = 10 / 100 / 8760;
  const txRate = 40 / 100 / 8760;
  // RISEx long pays rxRate × size × mark; the venue reports USD received (negative); the snapshot covers 0.05 (we hold 0.01 of it)
  const realTotal = -rxRate * 0.05 * 4000.2;
  s.store.upsertVenueFunding({ venue: 'risex', venueId: 'f1', asset: 'XAU', ts: b1, amount: realTotal, rate: rxRate, positionSize: 0.05, settled: true, raw: {} });
  await s.carry.tick();
  const p = s.carry.status('XAU').position;
  near(p.fundingRealUsd, realTotal * (0.01 / 0.05), 1e-9);
  assert.equal(p.fundingRealCount, 1);
  assert.equal(p.fundingRealAvailable, true);
  // TxFlow short receives rate × size × mark(txflow mid 4000.5)
  near(p.fundingEstTxflowUsd, txRate * 0.01 * 4000.5, 1e-9);
  near(p.fundingEstUsd, txRate * 0.01 * 4000.5, 1e-9); // the estimated column is TxFlow only while RISEx has real data
  assert.equal(p.estimatedCharges.txflow, 1);
  // the estimate is not added twice on the next tick
  s.clock.t += 60_000;
  refresh(s, { rx: 10, tx: 40 });
  await s.carry.tick();
  near(s.carry.status('XAU').position.fundingEstTxflowUsd, txRate * 0.01 * 4000.5, 1e-9);
  assert.ok(Number.isFinite(p.netUsd) && p.feesUsd > 0);
});

test('realRisexFunding prorates by |position_size|: a snapshot of a SHORT (negative size) gives our share, not the whole payment', () => {
  const store = openStore(':memory:');
  const pos = { entryTs: H0, size: 0.01 };
  const put = (venueId, positionSize, amount) => store.upsertVenueFunding({ venue: 'risex', venueId, asset: 'XAU', ts: H0 + HOUR, amount, rate: 1e-6, positionSize, settled: true, raw: {} });
  put('long', 0.05, 5);
  near(realRisexFunding(store, 'XAU', pos, H0 + 2 * HOUR).usd, 1);
  const store2 = openStore(':memory:');
  store2.upsertVenueFunding({ venue: 'risex', venueId: 'short', asset: 'XAU', ts: H0 + HOUR, amount: 5, rate: 1e-6, positionSize: -0.05, settled: true, raw: {} });
  const r = realRisexFunding(store2, 'XAU', pos, H0 + 2 * HOUR);
  near(r.usd, 1); // sign of amount untouched; only the share uses |position_size|
  assert.equal(r.count, 1);
});

test('"covered" and rotation: the pair rotates only AFTER the payment (inside the window) and reopens in the same direction; never before', async () => {
  const s = setup({ cfg: { rotate: true } });
  feedFunding(s, { rx: 10, tx: 4000 }); // absurd carry so one payment covers the fees
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.carry.status('XAU').position.covered, false);
  // before the payment: not covered yet (no funding accrued) → no rotation even though time passes
  s.clock.t = nextBoundary(s.clock.t) - 60_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 0);
  // 5 s after the payment: the funding is not settled yet (grace 15 s) → still nothing
  const b = nextBoundary(s.clock.t);
  s.clock.t = b + 5_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 0);
  // 20 s after: accrued, covered, inside the window → closes by rotation and reopens the same direction
  s.clock.t = b + 20_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 1);
  const [done] = s.store.carryCycles('XAU', 'real', 5);
  assert.equal(done.reason, 'rotacion');
  assert.ok(done.fundingEstUsd > 0 && done.volumeUsd > 0);
  s.clock.t += 10_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  const st = s.carry.status('XAU');
  assert.equal(st.position.direction, 'buyRisex');
  assert.equal(st.position.rotations, 1);
  assert.equal(st.totals.rotations, 1);
  assert.equal(s.calls.openPair.length, 2);
});

test('without rotate the covered pair is kept (and a non-urgent exit never happens outside the window)', async () => {
  const s = setup({ cfg: { rotate: false } });
  feedFunding(s, { rx: 10, tx: 4000 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  const b = nextBoundary(s.clock.t);
  s.clock.t = b + 20_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.carry.status('XAU').position.covered, true);
  assert.equal(s.calls.closePair.length, 0);
});

// ---------- salir ----------

test('carry flip: a mild flip waits for the payment window and closes; a strong one closes at once, at taker', async () => {
  const mild = setup();
  feedFunding(mild, { rx: 10, tx: 40 });
  row(mild, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await mild.carry.start('XAU');
  await mild.carry.tick();
  assert.equal(mild.calls.openPair.length, 1);
  // last 6 h: carry -4 (> flipApr 2 against, < taker threshold 10)
  mild.clock.t += 5 * 60_000; // same 5-min grid: the new samples replace the old ones
  for (let i = 0; i <= 72; i++) {
    const ts = mild.clock.t - i * 5 * 60_000;
    for (const [venue, apr] of [['risex', 14], ['txflow', 10]]) mild.store.insertFundingRate({ asset: 'XAU', venue, ts, rate: apr / 100 / 8760, intervalMs: HOUR, apr, nextTs: nextBoundary(ts) });
  }
  row(mild, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await mild.carry.tick();
  assert.equal(mild.calls.closePair.length, 0, 'outside the window: waits');
  assert.equal(mild.alerts.filter((a) => a.kind === 'carry_flip').length, 1);
  mild.clock.t = nextBoundary(mild.clock.t) + 20_000;
  refresh(mild, { rx: 14, tx: 10, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await mild.carry.tick();
  assert.equal(mild.calls.closePair.length, 1);
  assert.equal(mild.store.carryCycles('XAU', 'real', 1)[0].reason, 'giro_carry');
  assert.equal(mild.carry.status('XAU').why, 'plano', 'tras cerrar, st.pos es null: el tick no puede romper');
  assert.equal(mild.alerts.filter((a) => a.kind === 'carry_flip').length, 1, 'alert once per episode');

  const strong = setup();
  feedFunding(strong, { rx: 10, tx: 40 });
  row(strong, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await strong.carry.start('XAU');
  await strong.carry.tick();
  strong.clock.t += 5 * 60_000;
  for (let i = 0; i <= 72; i++) {
    const ts = strong.clock.t - i * 5 * 60_000;
    for (const [venue, apr] of [['risex', 40], ['txflow', 10]]) strong.store.insertFundingRate({ asset: 'XAU', venue, ts, rate: apr / 100 / 8760, intervalMs: HOUR, apr, nextTs: nextBoundary(ts) });
  }
  row(strong, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await strong.carry.tick();
  assert.equal(strong.calls.closePair.length, 1, 'strong flip: immediate, outside the window');
  assert.equal(strong.store.carryCycles('XAU', 'real', 1)[0].reason, 'giro_carry');
});

test('price loss cap: the mark-to-market price PnL below -maxPriceLossPct of the notional closes at once at taker and alerts', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.ok(Math.abs(s.carry.status('XAU').position.pricePnlUsd) < 0.05, 'right after opening the price PnL is just the spread');
  // RISEx falls 2.5 % while TxFlow stays: the long RISEx leg loses 1 USD on 40 of notional
  s.clock.t += 60_000;
  refresh(s, { rx: 10, tx: 40, bookOver: { risexBid: 3900, risexAsk: 3900.2 }, spreadOver: { buyRisexPct: 2.5, sellRisexPct: -2.5 } });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 1);
  const [c] = s.store.carryCycles('XAU', 'real', 1);
  assert.equal(c.reason, 'tope_perdida_precio');
  assert.ok(c.pricePnlUsd < 0);
  assert.ok(s.alerts.some((a) => a.kind === 'carry_price_loss'));
});

test('openPair throws after leg A filled (position not flat): treated as apertura_incompleta — carry_blocked alert and an urgent close, no open cycle left behind', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  // executor double: the RISEx leg fills (long 0.01) and then the call blows up before TxFlow is covered
  s.exec.openPair = async (a) => {
    s.calls.openPair.push(a);
    s.fr.state.position = a.size;
    s.store.recordFill({ opId: null, venue: 'risex', asset: 'XAU', owner: a.owner, qty: a.size, px: BOOK.risexAsk, fee: 0.012, ts: s.clock.t }); // what the real executor persists per fill
    throw new Error('conexion perdida tras la pata A');
  };
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.ok(s.alerts.some((a) => a.kind === 'carry_blocked' && a.key === 'XAU:apertura'), 'alert carry_blocked raised');
  assert.equal(s.calls.closePair.length, 1, 'urgent close sent');
  assert.deepEqual(posQty(s), { rx: 0, tx: 0 }, 'the uncovered leg was flattened');
  const [c] = s.store.carryCycles('XAU', 'real', 1);
  assert.equal(c.reason, 'apertura_incompleta');
  assert.equal(s.carry.status('XAU').position, null);
});

test('grids out of phase by more than the window length (no common window after both payments): alert once while the carry is on, cleared when they line up', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  const put = (txOffset) => s.store.insertFundingRate({ asset: 'XAU', venue: 'txflow', ts: s.clock.t + 1, rate: 40 / 100 / 8760, intervalMs: HOUR, apr: 40, nextTs: nextBoundary(s.clock.t) + txOffset });
  put(30 * 60_000); // TxFlow pays at :30, RISEx at :00
  row(s, { buyRisexPct: 0, sellRisexPct: 0 });
  await s.carry.tick(); // stopped: no alert yet
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_window_empty').length, 0);
  await s.carry.start('XAU');
  await s.carry.tick();
  await s.carry.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_window_empty').length, 1, 'once, not on every tick');
  assert.ok(s.alerts.find((a) => a.kind === 'carry_window_empty').text.includes('XAU'));
  s.clock.t += 60_000;
  put(0);
  await s.carry.tick();
  assert.ok(s.cleared.some((c) => c.kind === 'carry_window_empty' && c.key === 'XAU'));
});

test('the global notional cap refuses the opening (nothing sent) and the carry reports it instead of leaving a leg', async () => {
  const s = setup({ limits: { maxTotalNotionalUsd: 30 } }); // 0.01 XAU ≈ 40 USD
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(posQty(s).rx, 0);
  const st = s.carry.status('XAU');
  assert.equal(st.position, null);
  assert.ok(s.alerts.some((a) => a.kind === 'carry_blocked' && /tope global/.test(a.text)), JSON.stringify(s.alerts));
});

test('max hold: alert once and optional close (after the payment)', async () => {
  const s = setup({ cfg: { maxHoldD: 0.1, closeOnMaxHold: true } }); // 2.4 h
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  s.clock.t += 3 * HOUR;
  refresh(s, { rx: 10, tx: 40, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  // keep 24 h of data around the new instant
  for (let i = 1; i <= 288; i++) for (const [venue, apr] of [['risex', 10], ['txflow', 40]]) s.store.insertFundingRate({ asset: 'XAU', venue, ts: s.clock.t - i * 5 * 60_000, rate: apr / 100 / 8760, intervalMs: HOUR, apr, nextTs: nextBoundary(s.clock.t - i * 5 * 60_000) });
  await s.carry.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_max_hold').length, 1);
  assert.equal(s.calls.closePair.length, 0, 'waits for the window');
  s.clock.t = nextBoundary(s.clock.t) + 20_000;
  refresh(s, { rx: 10, tx: 40, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'max_dias');
});

test('stop closes the owner\'s pair at taker at once (also outside the window); onCloseAll leaves it stopped', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  const r = await s.carry.stop('XAU');
  assert.equal(r.status, 'hedged');
  assert.equal(s.calls.closePair[0].owner, 'bot:carry-XAU');
  near(posQty(s).rx, 0);
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'parada');
  assert.equal(s.carry.status('XAU').enabled, false);
  const u = setup();
  await u.carry.start('XAU');
  u.carry.onCloseAll();
  assert.equal(u.carry.status('XAU').enabled, false);
});

test('a close the executor refuses for position_mismatch is retried after 5 minutes, not every tick', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  s.store.setBaseline('risex', 'XAU', 0);
  s.store.setBaseline('txflow', 'XAU', 0);
  s.fr.state.position = 0; // closed on the web: the ledger still holds the pair
  s.fx.state.position = 0;
  await assert.rejects(s.carry.stop('XAU'), (e) => e.code === 'position_mismatch');
  assert.equal(s.calls.closePair.length, 1);
  for (let i = 0; i < 10; i++) { s.clock.t += 20_000; row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 }); await s.carry.tick(); }
  assert.equal(s.calls.closePair.length, 1, 'no retry within 5 min');
  s.clock.t += 120_000;
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.tick();
  assert.equal(s.calls.closePair.length, 2, 'looks again after 5 min');
});

// ---------- estado / reanudación ----------

test('resume with an open position (and state) keeps it; a position without state stops the carry and alerts (carry_orphan)', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  const q = posQty(s);
  // restart: a new instance over the same store and venues
  const s2 = setup({ store: s.store, clock: s.clock, fakes: s.fakes });
  await s2.carry.resume();
  const p = s2.carry.status('XAU').position;
  assert.equal(p.direction, 'buyRisex');
  assert.equal(p.status, 'open');
  assert.equal(s2.carry.status('XAU').enabled, true);
  assert.deepEqual(posQty(s2), q, 'positions untouched');
  assert.equal(s2.calls.openPair.length, 0);
  // orphan: the owner holds a position but no state was saved
  const o = setup();
  o.store.recordFill?.({ opId: 'x', venue: 'risex', asset: 'XAU', owner: 'bot:carry-XAU', qty: 0.01, px: 4000, fee: 0, ts: o.clock.t });
  o.store.recordFill?.({ opId: 'x', venue: 'txflow', asset: 'XAU', owner: 'bot:carry-XAU', qty: -0.01, px: 4000, fee: 0, ts: o.clock.t });
  await o.carry.resume();
  assert.equal(o.carry.status('XAU').enabled, false);
  assert.ok(o.alerts.some((a) => a.kind === 'carry_orphan'));
});

test('an interrupted opening (state "opening", nothing executed) is dropped on resume', async () => {
  const s = setup();
  s.store.setSetting('carry:XAU', { enabled: true, cfg: {}, pos: { id: 'p', direction: 'buyRisex', size: 0.01, entryTs: s.clock.t, entryMid: 4000, status: 'opening', feesPct: 0.1455, feeMode: 'taker' }, rotateDir: null, rotations: 0 });
  const t = setup({ store: s.store, clock: s.clock });
  await t.carry.resume();
  assert.equal(t.carry.status('XAU').position, null);
});

test('a position closed from outside (close-all, watchdog) is recorded as cierre_externo', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  await s.executor.closePair({ asset: 'XAU', owner: 'bot:carry-XAU' });
  s.clock.t += 60_000;
  refresh(s, { rx: 10, tx: 40, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'cierre_externo');
  assert.equal(s.carry.status('XAU').position, null);
});

// ---------- tope diario compartido ----------

test('the daily cost cap is shared with the spread strategy: its losses stop carry openings (tope_diario), closing is never blocked', async () => {
  const s = setup({ cfg: { maxDailyCostUsd: 5 } });
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  s.store.insertCycle({
    asset: 'XAU', mode: 'real', rule: 'pctl', targetPct: 100, direction: 'buyRisex', entryTs: s.clock.t - 60_000, exitTs: s.clock.t - 1000, entrySpread: 0.1, exitSpread: -0.1,
    capturedPp: 0, feesPct: 0.1455, recoveredPct: 0, durationS: 60, reason: 'objetivo', size: 0.01, pnlUsd: -6, realPnlUsd: -6, realSource: 'fills',
  });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.carry.status('XAU').why, 'tope_diario');
  assert.equal(s.alerts.filter((a) => a.kind === 'daily_cost').length, 1);
});

// ---------- estimación vs real ----------

test('RISEx real vs estimated funding differing by more than 20 % raises carry_estimate_mismatch once (the TxFlow estimate uses the same formula)', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  const b1 = nextBoundary(s.clock.t);
  s.clock.t = b1 + 20_000;
  refresh(s, { rx: 10, tx: 40 });
  const est = -(10 / 100 / 8760) * 0.01 * 4000.1; // what the formula predicts for RISEx
  s.store.upsertVenueFunding({ venue: 'risex', venueId: 'f1', asset: 'XAU', ts: b1, amount: est * 2, rate: 10 / 100 / 8760, positionSize: 0.01, settled: true, raw: {} });
  await s.carry.tick();
  await s.carry.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_estimate_mismatch').length, 1);
  // a matching payment does not alert
  const t = setup();
  feedFunding(t, { rx: 10, tx: 40 });
  row(t, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await t.carry.start('XAU');
  await t.carry.tick();
  const c1 = nextBoundary(t.clock.t);
  t.clock.t = c1 + 20_000;
  refresh(t, { rx: 10, tx: 40 });
  t.store.upsertVenueFunding({ venue: 'risex', venueId: 'f1', asset: 'XAU', ts: c1, amount: est, rate: 10 / 100 / 8760, positionSize: 0.01, settled: true, raw: {} });
  await t.carry.tick();
  assert.equal(t.alerts.filter((a) => a.kind === 'carry_estimate_mismatch').length, 0);
});

// ---------- paper ----------

test('paper: virtual variants follow the real funding and spread series, open/rotate/close and log cycles — and send NO orders', async () => {
  const s = setup(); // never started: the paper runs anyway
  feedFunding(s, { rx: 10, tx: 4000 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.tick();
  let t = s.carry.paperTable('XAU');
  assert.deepEqual(t.map((x) => x.variant), ['sin_rotacion', 'rotacion', 'rotacion_apr_alto']);
  assert.ok(t.every((x) => x.open && x.open.direction === 'buyRisex'), 'all three opened virtually');
  // one payment later: covered; the rotating variants close and reopen, the plain one keeps
  const b = nextBoundary(s.clock.t);
  s.clock.t = b + 20_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  s.clock.t += 10_000;
  refresh(s, { rx: 10, tx: 4000, spreadOver: { buyRisexPct: 0.005, sellRisexPct: -0.015 } });
  await s.carry.tick();
  t = s.carry.paperTable('XAU');
  const by = Object.fromEntries(t.map((x) => [x.variant, x]));
  assert.equal(by.sin_rotacion.positions, 0);
  assert.equal(by.rotacion.positions, 1);
  assert.equal(by.rotacion_apr_alto.positions, 1);
  assert.equal(by.rotacion.open.rotations, 1);
  assert.ok(by.rotacion.fundingUsd > 0 && by.rotacion.feesUsd > 0 && by.rotacion.volumeUsd > 0);
  near(by.rotacion.netUsd, by.rotacion.fundingUsd - by.rotacion.feesUsd + by.rotacion.pricePnlUsd, 1e-9);
  const rows = s.store.carryCycles('XAU', 'paper', 10);
  assert.ok(rows.every((r) => r.mode === 'paper' && r.reason === 'rotacion' && r.feesSource === 'taker'));
  // nothing real happened
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(s.fx.requests.filter((r) => r.url.endsWith('/exchange')).length, 0);
  assert.equal(s.store.carryCycles('XAU', 'real', 10).length, 0);
});

test('paper high-APR variant needs 3× the minimum carry: it does not open where the others do', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 }); // +30 %: above 5, above... 3×5 = 15 also passes → raise the bar
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  s.store.setSetting('carry:XAU', { enabled: false, cfg: { minApr: 12 }, pos: null, rotateDir: null, rotations: 0 });
  const t = setup({ store: s.store, clock: s.clock });
  await t.carry.tick();
  const by = Object.fromEntries(t.carry.paperTable('XAU').map((x) => [x.variant, x]));
  assert.ok(by.sin_rotacion.open && by.rotacion.open);
  assert.equal(by.rotacion_apr_alto.open, null, '3 × 12 = 36 > 30');
});

test('configuration is validated and persisted; unknown fields are refused', async () => {
  const s = setup();
  await assert.rejects(s.carry.configure('XAU', { minApr: -1 }), /minApr/);
  await assert.rejects(s.carry.configure('XAU', { nope: 1 }), /desconocido/);
  await assert.rejects(s.carry.configure('XAU', { rotate: 'yes' }), /rotate/);
  await assert.rejects(s.carry.configure('XAU', { useMaker: true }), (e) => e.code === 'maker_disabled');
  await s.carry.configure('XAU', { minApr: 8, rotate: true, flipApr: 3 });
  const s2 = setup({ store: s.store, clock: s.clock });
  assert.equal(s2.carry.status('XAU').cfg.minApr, 8);
  assert.equal(s2.carry.status('XAU').cfg.rotate, true);
  assert.throws(() => s2.carry.status('BTC'), (e) => e.code === 'bad_asset');
});

// ---------- ramas de error de apertura y cierre ----------

async function openedCarry(over = {}) {
  const s = setup(over);
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1, 'setup: the carry opened');
  return s;
}

test('three openings in a row that executed nothing stop the carry and alert (carry_blocked, key fallos)', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  s.exec.openPair = async (a) => { s.calls.openPair.push(a); throw new Error('venue caido'); }; // nothing filled: still flat
  await s.carry.start('XAU');
  for (let i = 0; i < 3; i++) await s.carry.tick();
  assert.equal(s.calls.openPair.length, 3);
  assert.equal(s.carry.status('XAU').enabled, false);
  assert.ok(s.alerts.some((a) => a.kind === 'carry_blocked' && a.key === 'XAU:fallos'));
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 3, 'stopped: no more attempts');
});

test('TxFlow con el mercado bloqueado no cuenta como fallo de apertura: el carry sigue en marcha', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  s.exec.openPair = async (a) => { s.calls.openPair.push(a); throw new ExecutorRefused('txflow_blocked', 'XAU: TxFlow tiene el mercado bloqueado'); };
  await s.carry.start('XAU');
  for (let i = 0; i < 4; i++) await s.carry.tick();
  assert.equal(s.calls.openPair.length, 4);
  assert.equal(s.carry.status('XAU').enabled, true);
  assert.equal(s.alerts.filter((a) => a.key === 'XAU:fallos').length, 0);
});

test('an unreadable account (not a limit breach) skips the opening without alert or leg; the carry stays on', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  s.venues.risex.account = async () => { throw new Error('account 503'); };
  await s.carry.start('XAU');
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.carry.status('XAU').enabled, true);
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_blocked').length, 0);
});

test('an executor that returns no result is not taken as closed: the position stays "closing", no crash, retried next tick', async () => {
  const s = await openedCarry();
  const real = s.exec.closePair;
  let nothing = true;
  s.exec.closePair = async (a) => { s.calls.closePair.push(a); if (nothing) { nothing = false; return null; } return real(a); };
  const r = await s.carry.stop('XAU');
  assert.equal(r.status, 'unknown');
  assert.notDeepEqual(posQty(s), { rx: 0, tx: 0 });
  assert.equal(s.store.carryCycles('XAU', 'real', 1).length, 0, 'no cycle recorded for a close that did not happen');
  assert.equal(s.carry.status('XAU').position.status, 'closing');
  s.clock.t += 1_000;
  refresh(s, { rx: 10, tx: 40 });
  await s.carry.tick();
  assert.deepEqual(posQty(s), { rx: 0, tx: 0 });
  assert.equal(s.store.carryCycles('XAU', 'real', 1).length, 1);
});

test('a failed close keeps the position as "closing" and is retried on the next tick (stop does not lose the pair)', async () => {
  const s = await openedCarry();
  const real = s.exec.closePair;
  let fail = true;
  s.exec.closePair = async (a) => { s.calls.closePair.push(a); if (fail) { fail = false; throw new Error('txflow 503'); } return real(a); };
  await assert.rejects(s.carry.stop('XAU'), /txflow 503/);
  assert.notDeepEqual(posQty(s), { rx: 0, tx: 0 });
  assert.equal(s.store.carryCycles('XAU', 'real', 1).length, 0, 'no cycle yet');
  s.clock.t += 1_000;
  refresh(s, { rx: 10, tx: 40 });
  await s.carry.tick();
  assert.deepEqual(posQty(s), { rx: 0, tx: 0 });
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'parada');
});

test('a close that leaves part of the pair open (not hedged) is retried instead of recorded', async () => {
  const s = await openedCarry();
  const real = s.exec.closePair;
  let partial = true;
  s.exec.closePair = async (a) => { s.calls.closePair.push(a); if (partial) { partial = false; return { status: 'incomplete', opId: 'x', filled: { risex: 0, txflow: 0 } }; } return real(a); };
  const res = await s.carry.stop('XAU');
  assert.equal(res.status, 'incomplete');
  assert.equal(s.store.carryCycles('XAU', 'real', 1).length, 0);
  s.clock.t += 1_000;
  refresh(s, { rx: 10, tx: 40 });
  await s.carry.tick();
  assert.deepEqual(posQty(s), { rx: 0, tx: 0 });
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'parada');
});

test('closing a pair the executor says is already gone (nothing_to_close) records the cycle instead of looping', async () => {
  const s = await openedCarry();
  s.exec.closePair = async () => { throw new ExecutorRefused('nothing_to_close', 'no hay posición'); };
  const res = await s.carry.stop('XAU');
  assert.equal(res.status, 'hedged');
  assert.equal(s.store.carryCycles('XAU', 'real', 1)[0].reason, 'parada');
  assert.equal(s.carry.status('XAU').position, null);
});

test('cycles(): an unknown mode is refused', async () => {
  const s = setup();
  assert.throws(() => s.carry.cycles?.('XAU', 'otro'), (e) => e.code === 'bad_mode');
});

test('an asset that is not listed on both venues is ignored; cycles() refuses it', () => {
  const s = setup({ config: { assets: ['XAU', 'NOEXISTE'] } });
  assert.deepEqual(s.carry.assets(), ['XAU']);
  assert.throws(() => s.carry.cycles('NOEXISTE'));
});

test('TxFlow REAL funding (userFundings rows in venue_funding) replaces the estimate for that venue; real and estimate are compared and a >20 % gap alerts once', async () => {
  const s = setup();
  feedFunding(s, { rx: 10, tx: 40 });
  row(s, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await s.carry.start('XAU');
  await s.carry.tick();
  const b1 = nextBoundary(s.clock.t);
  s.clock.t = b1 + 20_000;
  refresh(s, { rx: 10, tx: 40 });
  const txEst = (40 / 100 / 8760) * 0.01 * 4000.5; // what the formula says TxFlow's short collects
  // a real payment close to the estimate (collected = positive): the estimate is replaced, no alert
  s.store.upsertVenueFunding({ venue: 'txflow', venueId: `XAU:${b1}`, asset: 'XAU', ts: b1, amount: txEst * 1.05, rate: 40 / 100 / 8760, positionSize: 0.01, settled: true, raw: {} });
  await s.carry.tick();
  let p = s.carry.status('XAU').position;
  near(p.fundingRealTxflowUsd, txEst * 1.05, 1e-9);
  assert.equal(p.fundingRealTxflowAvailable, true);
  near(p.fundingEstTxflowUsd, txEst, 1e-9); // the estimate is still kept, for comparison
  near(p.fundingEstUsd, p.fundingEstRisexUsd, 1e-9); // ...but it no longer counts as "estimated funding": only RISEx (no real payment yet) is estimated
  assert.equal(s.alerts.filter((a) => a.kind === 'carry_estimate_mismatch').length, 0);
  // a real payment far from the estimate: the formula does not hold for TxFlow → alert once
  const t = setup();
  feedFunding(t, { rx: 10, tx: 40 });
  row(t, { buyRisexPct: 0.005, sellRisexPct: -0.015 });
  await t.carry.start('XAU');
  await t.carry.tick();
  const c1 = nextBoundary(t.clock.t);
  t.clock.t = c1 + 20_000;
  refresh(t, { rx: 10, tx: 40 });
  t.store.upsertVenueFunding({ venue: 'txflow', venueId: `XAU:${c1}`, asset: 'XAU', ts: c1, amount: txEst * 3, rate: 40 / 100 / 8760, positionSize: 0.01, settled: true, raw: {} });
  await t.carry.tick();
  await t.carry.tick();
  assert.equal(t.alerts.filter((a) => a.kind === 'carry_estimate_mismatch' && /TxFlow/.test(a.text)).length, 1);
  p = t.carry.status('XAU').position;
  assert.ok(p.netUsd > 0 || Number.isFinite(p.netUsd));
});
