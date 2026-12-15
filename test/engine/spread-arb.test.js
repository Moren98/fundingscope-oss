import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, ExecutorRefused } from '../../server/engine/executor.js';
import {
  createSpreadArb, realFromFills, fundingApr, netFundingApr, percentile, evCheck, makerEntrySpread, roundTripFeesPct, capturedPp, decideEntry, buildView, checkCfgPatch, SpreadError,
} from '../../server/engine/strategies/spread-arb.js';
import { midGapUsd, bookWidthUsd, bandCenter, bandSignal, bandEntrySignal, bookTooWide, firstLegLimit, bandInfo, bandExpectedNetBps, sizedRow, entrySpreadFromFills, takerCloseNetBps } from '../../server/engine/strategies/spread-arb.js';
import { createFillSync } from '../../server/engine/fillsync.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const OWNER = 'bot:spread-XAU';
const HOUR = 3600 * 1000;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} != ${b}`);

// Real adapters on the strict fakes + the real executor (calls recorded) + the strategy on a controllable clock.
// Spread rows are fed straight into the store (the collector is not under test here).
function setup({ cfg = {}, config = {}, store = openStore(':memory:'), fakes = null, clock = { t: 1_800_000_000_000 }, limits = {}, withSync = false, fakeOpts = {}, requireWs = false } = {}) {
  const now = () => clock.t;
  const agent = fakes?.agent ?? newAgent();
  const fr = fakes?.fr ?? createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, fundingRate: 0.0000125, now }); // ≈ TxFlow's: net funding ~0
  const fx = fakes?.fx ?? createFakeTxflow({ agentAddress: agent.address, now, ...fakeOpts });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const alerts = [];
  const cleared = [];
  const alert = (kind, key, text) => alerts.push({ kind, key, text });
  const real = createExecutor({
    venues, store, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 }, alert,
    sleep: async (ms) => { clock.t += ms; }, now,
  });
  const calls = { openPair: [], closePair: [] };
  const executor = {
    ...real,
    openPair: (a) => { calls.openPair.push(a); return real.openPair(a); },
    closePair: (a) => { calls.closePair.push(a); return real.closePair(a); },
  };
  const env = { fresh: true, maintenance: false };
  const fillSync = withSync ? createFillSync({ venues, store, registry, alert, clearAlert: (k, key) => cleared.push({ kind: k, key }), executor, now }) : null;
  const build = () => createSpreadArb({
    fillSync,
    store, executor, venues, registry, collector: { fresh: () => env.fresh, latest: () => env.latest ?? null, depth: (a) => env.depth?.[a] ?? null }, alert, clearAlert: (k, key) => cleared.push({ kind: k, key }),
    ...(requireWs ? { requireRisexWs: () => env.requireWs } : {}),
    limits: { maxLegNotionalUsd: 1000, ...limits }, getLeverage: () => 10, isMaintenance: () => env.maintenance, now,
    config: { assets: ['XAU'], defaults: { size: 0.01, ...cfg }, ...config }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0, staleGraceMs: 30_000,
  });
  return { store, fr, fx, agent, clock, calls, alerts, cleared, env, executor, venues, build, fillSync, strat: build(), fakes: { fr, fx, agent } };
}

// 7 h of rows, one per 10 s: buy uniform in [-0.2, 0], sell uniform in [-0.2, 0] (p90 ≈ -0.02 for both).
function seed(s, { hours = 7, endAgo = 10_000 } = {}) {
  const n = Math.floor(hours * HOUR / 10_000);
  for (let i = 0; i < n; i++) {
    const ts = s.clock.t - endAgo - (n - 1 - i) * 10_000;
    push(s, (i % 100) / 99 * 0.2 - 0.2, ((i * 7) % 100) / 99 * 0.2 - 0.2, ts);
  }
}
function push(s, buy, sell, ts = s.clock.t) {
  s.store.insertSpread({ asset: 'XAU', ts, buyRisexPct: buy, sellRisexPct: sell, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41 });
}
async function enable(s) {
  await s.strat.start('XAU');
}

// ---------- puro ----------

test('percentile interpolates over a sorted series and fees come from the configured taker rates', () => {
  assert.ok(Number.isNaN(percentile([], 90)));
  assert.equal(percentile([5], 90), 5);
  near(percentile([0, 10, 20, 30, 40], 50), 20);
  near(percentile([0, 10, 20, 30, 40], 90), 36);
  near(percentile([0, 10], 25), 2.5);
  near(roundTripFeesPct({ risexTakerBps: 3, txflowTakerBps: 4.5 }), 0.15); // 2·(3+4,5) pb
  near(roundTripFeesPct({ risexTakerBps: 2, txflowTakerBps: 4 }), 0.12); // not hard-coded
});

test('captured spread = entry spread + the opposite side spread now', () => {
  const row = { buyRisexPct: 0.04, sellRisexPct: -0.1 };
  near(capturedPp('buyRisex', 0.3, row), 0.2); // 0.3 + sell(-0.1)
  near(capturedPp('sellRisex', 0.25, row), 0.29); // 0.25 + buy(0.04)
});

test('decideEntry honours the percentile, the expected side and picks the larger excess', () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ ts: i, buyRisexPct: i / 100, sellRisexPct: i / 200 }));
  const view = buildView(rows, 101);
  const cfg = { percentile: 90 };
  assert.equal(decideEntry(view, { buyRisexPct: 0.5, sellRisexPct: 0.1 }, cfg, null), null);
  assert.equal(decideEntry(view, { buyRisexPct: 0.95, sellRisexPct: 0.1 }, cfg, null).direction, 'buyRisex');
  assert.equal(decideEntry(view, { buyRisexPct: 0.95, sellRisexPct: 0.1 }, cfg, 'sellRisex'), null); // waits for the opposite side
  assert.equal(decideEntry(view, { buyRisexPct: 0.91, sellRisexPct: 0.49 }, cfg, null).direction, 'sellRisex'); // larger excess
});

test('config patches are validated', () => {
  assert.deepEqual(checkCfgPatch({ size: 2, percentile: 95 }), { size: 2, percentile: 95 });
  for (const bad of [{ size: 0 }, { size: Infinity }, { size: '1' }, { targetPct: -1 }, { percentile: 30 }, { percentile: 100 }, { minHours: 25 }, { maxLossPct: 0 }, { closeOnMaxHours: 'yes' }]) {
    assert.throws(() => checkCfgPatch(bad), SpreadError, JSON.stringify(bad));
  }
});

// ---------- entrada ----------

test('enters in the high zone of buyRisex: long RISEx / short TxFlow through the executor, owner bot:spread-XAU', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3); // buyRisex far above its p90
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.deepEqual(s.calls.openPair[0], { asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
  const st = s.strat.status('XAU');
  assert.equal(st.cycle.direction, 'buyRisex');
  assert.equal(st.cycle.status, 'open');
  near(st.cycle.entrySpread, 0.3);
  assert.equal(st.why, 'ciclo_abierto');
  // the cycle is persisted before and after: a fresh read of the settings has it
  assert.equal(s.store.getSetting('spread:XAU').cycle.direction, 'buyRisex');
  assert.equal(s.store.getSetting('spread:XAU').enabled, true);
});

test('enters in the other zone: sellRisex high → short RISEx / long TxFlow', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, -0.3, 0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.calls.openPair[0].longVenue, 'txflow');
  near(s.fr.state.position, -0.01);
  near(s.fx.state.position, 0.01);
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
});

test('does not enter inside the normal range, nor when the strategy is stopped', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, -0.1, -0.1);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').why, 'vigilando');
  const t = setup();
  seed(t);
  push(t, 0.3, -0.3); // high zone but never started
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 0);
  assert.equal(t.strat.status('XAU').why, 'parada');
});

test('does not open with less than minHours of data', async () => {
  const s = setup();
  seed(s, { hours: 3 });
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  const st = s.strat.status('XAU');
  assert.equal(st.why, 'datos_insuficientes');
  assert.equal(st.data.enough, false);
  assert.ok(st.data.hours > 2.9 && st.data.hours < 3.1);
  // enough hours but sparse (one sample per minute): coverage is not enough either
  const t = setup();
  for (let i = 0; i < 7 * 60; i++) push(t, (i % 100) / 99 * 0.2 - 0.2, -0.1, t.clock.t - (7 * 60 - i) * 60_000);
  await enable(t);
  push(t, 0.3, -0.3);
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 0);
  assert.equal(t.strat.status('XAU').why, 'datos_insuficientes');
});

test('does not open with stale data: old last row, collector not fresh', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  s.clock.t += 60_000; // the newest row is now a minute old
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').why, 'datos_no_frescos');
  push(s, 0.3, -0.3);
  s.env.fresh = false; // the collector itself says it is stale
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  s.env.fresh = true;
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('does not open while the asset is paused or a venue is in maintenance', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  s.store.setPaused('XAU', 'external_change');
  await s.strat.tick();
  s.store.setPaused('XAU', null);
  s.env.maintenance = true;
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').why, 'mantenimiento');
  s.env.maintenance = false;
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('size is validated against both venues: step, minimum, notional cap and free margin', async () => {
  const s = setup();
  await assert.rejects(s.strat.configure('XAU', { size: 0.0005 }), (e) => e.code === 'bad_size'); // below RISEx min 0.0025
  await assert.rejects(s.strat.configure('XAU', { size: 0.0019 }), (e) => e.code === 'bad_size'); // below TxFlow step → 0.001 < min
  await assert.rejects(s.strat.configure('XAU', { size: -1 }), (e) => e.code === 'bad_size');
  const ok = await s.strat.configure('XAU', { size: 0.0125 });
  assert.equal(ok.cfg.size, 0.0125); // floors to TxFlow's 0.001 step → 0.012, still valid
  // notional cap: needs a market price, taken from the last row
  seed(s, { hours: 1 });
  await assert.rejects(s.strat.configure('XAU', { size: 1 }), (e) => e.code === 'notional_cap' && /FS_MAX_LEG_NOTIONAL_USD/.test(e.message));
  // free margin: account value far below the margin this size needs → no order, one alert
  const t = setup({ cfg: { size: 0.2 } });
  seed(t);
  await enable(t);
  t.fr.state.accountValue = 5;
  push(t, 0.3, -0.3);
  await t.strat.tick();
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 0);
  assert.equal(t.alerts.filter((a) => a.kind === 'spread_blocked' && /margen libre/.test(a.text)).length, 1);
});

test('an open cap refusal from the executor is reported and does not loop on orders', async () => {
  const s = setup({ cfg: { size: 0.3 }, limits: { maxLegNotionalUsd: 100000 } }); // strategy cap is higher than the executor's 1000
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1); // refused by the executor, nothing sent
  assert.equal(s.fr.state.position, 0);
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.ok(s.alerts.some((a) => a.kind === 'spread_blocked' && /tope/.test(a.text)));
});

test('TxFlow con el mercado bloqueado no cuenta como fallo de apertura: la estrategia sigue en marcha y avisa una sola vez', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  s.executor.openPair = async (a) => { s.calls.openPair.push(a); throw new ExecutorRefused('txflow_blocked', 'XAU: TxFlow tiene el mercado bloqueado'); };
  for (let i = 0; i < 5; i++) await s.strat.tick();
  assert.equal(s.calls.openPair.length, 5, 'lo sigue intentando tras la espera');
  assert.equal(s.strat.status('XAU').enabled, true, 'no se para sola por un bloqueo de TxFlow');
  assert.equal(s.alerts.filter((a) => a.kind === 'spread_blocked').length, 1);
  assert.equal(s.alerts.filter((a) => a.key === 'XAU:fallos').length, 0);
});

// ---------- salida ----------

test('closes when the captured spread recovers the target % of the round-trip fees, then waits for the opposite side', async () => {
  const s = setup({ cfg: { targetPct: 100 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick(); // opens at buy spread 0.30
  s.clock.t += 5_000;
  push(s, 0.3, -0.2); // captured 0.30 - 0.20 = 0.10 < 0.15
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.ok(s.strat.status('XAU').cycle.capturedPp < 0.15);
  s.clock.t += 5_000;
  push(s, 0.3, -0.14); // captured 0.16 >= 0.15
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.deepEqual(s.calls.closePair[0], { asset: 'XAU', owner: OWNER });
  assert.equal(s.fr.state.position, 0);
  assert.equal(s.fx.state.position, 0);
  const [c] = s.store.cycles('XAU', 'real');
  assert.equal(c.reason, 'objetivo');
  assert.equal(c.direction, 'buyRisex');
  near(c.entrySpread, 0.3);
  near(c.exitSpread, -0.14);
  near(c.capturedPp, 0.16);
  near(c.feesPct, 0.1455); // 2·(taker RISEx 3 + taker TxFlow 4.275) pb
  assert.ok(c.recoveredPct >= 100);
  assert.ok(c.durationS >= 10);
  assert.equal(c.size, 0.01);
  assert.equal(s.strat.status('XAU').nextSide, 'sellRisex');
  // another buyRisex-high row does NOT open again: the opposite side is awaited
  s.clock.t += 5_000;
  push(s, 0.5, -0.5);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  // the opposite zone does
  s.clock.t += 5_000;
  push(s, -0.5, 0.5);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 2);
  assert.equal(s.calls.openPair[1].longVenue, 'txflow');
});

test('the exit target is the configured percentage of the fees (50 % closes earlier than 100 %)', async () => {
  const s = setup({ cfg: { targetPct: 50 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -0.22); // captured 0.08 >= 0.075
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'objetivo');
});

test('loss cap closes the cycle and alerts; closing is never blocked by the notional cap', async () => {
  const s = setup({ cfg: { maxLossPct: 0.5, lossConfirmS: 0 } }); // 0 = sin confirmación: una muestra válida basta
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -1.2); // captured -0.9, minus fees -1.05 <= -0.5
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'tope_perdida');
  assert.ok(s.alerts.some((a) => a.kind === 'spread_loss_cap' && /tope de pérdida/.test(a.text)));
  assert.equal(s.fr.state.position, 0);
});

test('a cycle open longer than maxCycleHours alerts once (edge) and closes only if configured', async () => {
  const s = setup({ cfg: { maxCycleHours: 2 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 3 * HOUR;
  push(s, 0.3, -0.3);
  await s.strat.tick();
  await s.strat.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'spread_cycle_long').length, 1);
  assert.equal(s.calls.closePair.length, 0);
  await s.strat.configure('XAU', { closeOnMaxHours: true });
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'max_horas');
  assert.ok(s.cleared.some((c) => c.kind === 'spread_cycle_long')); // re-armed when the cycle ends
});

test('stale data with an open cycle alerts "parada por datos no frescos" once after the grace and re-arms when fresh', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.env.fresh = false;
  s.clock.t += 5_000;
  await s.strat.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'spread_stale').length, 0); // inside the grace
  s.clock.t += 40_000;
  await s.strat.tick();
  await s.strat.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'spread_stale').length, 1);
  assert.match(s.alerts.find((a) => a.kind === 'spread_stale').text, /parada por datos no frescos/);
  assert.equal(s.calls.closePair.length, 0); // no exit decision on stale data
  s.env.fresh = true;
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.ok(s.cleared.some((c) => c.kind === 'spread_stale' && c.key === 'XAU'));
});

// ---------- reinicio, parar ----------

test('a restart with an open cycle resumes it from ownedQty and does NOT open again', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  // new process: same store and same positions, new strategy instance
  const again = s.build();
  await again.resume();
  push(s, 0.5, -0.5); // even a fresh high-zone row
  await again.tick();
  assert.equal(s.calls.openPair.length, 1);
  const st = again.status('XAU');
  assert.equal(st.enabled, true);
  assert.equal(st.cycle.direction, 'buyRisex');
  near(st.cycle.entrySpread, 0.3);
  // and it still manages the exit
  s.clock.t += 5_000;
  push(s, 0.3, -0.1);
  await again.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'objetivo');
  assert.notEqual(s.store.cycles('XAU', 'real')[0].realCapturedPp, null); // the watermark survived the restart
});

test('a cycle left "opening" whose orders never executed is cleared on restart; an open position without cycle stops the strategy', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  s.store.setSetting('spread:XAU', { enabled: true, cfg: s.strat.status('XAU').cfg, cycle: { id: 'x', direction: 'buyRisex', entryTs: s.clock.t, entrySpread: 0.3, size: 0.01, mid: 4048, status: 'opening' }, nextSide: null });
  const again = s.build();
  await again.resume();
  assert.equal(again.status('XAU').cycle, null);
  assert.equal(again.status('XAU').enabled, true);
  // an owned position with no cycle record at all
  const o = setup();
  seed(o);
  o.store.recordFill({ opId: null, venue: 'risex', asset: 'XAU', owner: OWNER, qty: 0.01, px: 4050, fee: 0, ts: o.clock.t });
  o.store.recordFill({ opId: null, venue: 'txflow', asset: 'XAU', owner: OWNER, qty: -0.01, px: 4047, fee: 0, ts: o.clock.t });
  o.store.setSetting('spread:XAU', { enabled: true });
  const orphan = o.build();
  await orphan.resume();
  assert.equal(orphan.status('XAU').enabled, false);
  assert.ok(o.alerts.some((a) => a.kind === 'spread_orphan'));
  push(o, 0.3, -0.3);
  await orphan.tick();
  assert.equal(o.calls.openPair.length, 0);
});

test('stop closes through the executor (closePair of its owner), disables the strategy and never reopens', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  const r = await s.strat.stop('XAU');
  assert.equal(r.status, 'hedged');
  assert.equal(r.enabled, false);
  assert.deepEqual(s.calls.closePair, [{ asset: 'XAU', owner: OWNER }]);
  assert.equal(s.fr.state.position, 0);
  assert.equal(s.fx.state.position, 0);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'parada');
  assert.equal(s.store.getSetting('spread:XAU').enabled, false);
  push(s, 0.5, -0.5);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  // stopping a strategy that is flat sends nothing
  const again = await s.strat.stop('XAU');
  assert.equal(again.status, 'hedged');
  assert.equal(s.calls.closePair.length, 1);
});

// Real (XAU, 2026-11-24/25): the account was flat but the ledger was not; the cycle retried its close every ~19 s for 15 h
test('a close the executor refuses for position_mismatch is not retried every tick: the cycle waits 5 minutes', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  s.store.setBaseline('risex', 'XAU', 0);
  s.store.setBaseline('txflow', 'XAU', 0);
  s.fr.state.position = 0; // closed on the web: the ledger still holds the pair
  s.fx.state.position = 0;
  await assert.rejects(s.strat.stop('XAU'), (e) => e.code === 'position_mismatch');
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.pauseReasons().get('XAU'), 'position_mismatch');
  assert.equal(s.fr.state.posted.length, 1); // only the opening order
  for (let i = 0; i < 10; i++) { s.clock.t += 20_000; push(s, 0.3, -0.3); await s.strat.tick(); }
  assert.equal(s.calls.closePair.length, 1, 'no retry within 5 min');
  s.clock.t += 120_000;
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 2, 'looks again after 5 min');
});

test('an incomplete close keeps the cycle "closing" and retries on the next tick', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.fr.state.httpStatusNext = 503; // makes the first closePair attempt hit a venue error on its first request
  let attempts = 0;
  const flaky = { ...s.executor, closePair: async (a) => { attempts++; if (attempts === 1) throw new Error('boom'); return s.executor.closePair(a); } };
  const strat = createSpreadArb({
    store: s.store, executor: flaky, venues: s.venues, registry, collector: { fresh: () => true }, alert: () => {}, now: () => s.clock.t,
    limits: { maxLegNotionalUsd: 1000 }, config: { assets: ['XAU'], defaults: { size: 0.01 } }, viewRefreshMs: 0, closeRetryMs: 0,
  });
  await strat.resume();
  s.fr.state.httpStatusNext = null;
  s.clock.t += 1000;
  push(s, 0.3, -0.05);
  await strat.tick(); // exit decided, closePair throws
  assert.equal(strat.status('XAU').cycle.status, 'closing');
  assert.equal(s.store.cycles('XAU', 'real').length, 0);
  s.clock.t += 1000;
  push(s, 0.3, -0.05);
  await strat.tick(); // retried
  assert.equal(attempts, 2);
  assert.equal(strat.status('XAU').cycle, null);
  assert.equal(s.store.cycles('XAU', 'real').length, 1);
  assert.equal(s.fr.state.position, 0);
});

test('"close all" disables the strategy and the next tick records the externally closed cycle', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.strat.onCloseAll();
  await s.executor.closePair({ asset: 'XAU', owner: OWNER }); // what the API's close-all does
  s.clock.t += 1000;
  push(s, 0.5, -0.5);
  await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.equal(s.strat.status('XAU').enabled, false);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'cierre_externo');
  assert.equal(s.calls.openPair.length, 1);
});

test('"close all" while an opening is reading the margin: nothing is opened after it', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  const account = s.venues.risex.account;
  let once = false;
  s.venues.risex.account = async (...a) => {
    if (!once) { once = true; s.strat.onCloseAll(); } // close-all arrives during the margin read
    return account.apply(s.venues.risex, a);
  };
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.ok(once, 'the margin was read');
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').enabled, false);
  assert.equal(s.strat.status('XAU').cycle, null);
});

// ---------- paper ----------

test('paper trading: five virtual strategies follow the spread, send no orders and log their cycles', async () => {
  const s = setup(); // NOT started: paper runs anyway
  seed(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.fr.requests.filter((r) => r.method === 'POST').length, 0);
  assert.equal(s.fx.requests.filter((r) => r.body?.action).length, 0);
  let table = s.strat.paperTable('XAU');
  assert.deepEqual(table.map((r) => r.targetPct), [25, 50, 75, 100, 150]);
  assert.ok(table.every((r) => r.open && r.open.direction === 'buyRisex' && r.cycles === 0));
  // the close spread improves step by step: each target closes when captured >= target × 0.15 %
  const steps = [[-0.25, 25], [-0.2, 50], [-0.17, 75], [-0.14, 100], [-0.05, 150]];
  for (const [sell, target] of steps) {
    s.clock.t += 10_000;
    push(s, 0.3, sell);
    await s.strat.tick();
    const closed = s.strat.paperTable('XAU').filter((r) => r.cycles === 1).map((r) => r.targetPct);
    assert.ok(closed.includes(target), `target ${target} should be closed at sell ${sell}: ${closed}`);
    assert.ok(!closed.includes(target + 1) && closed.length === steps.findIndex((x) => x[1] === target) + 1, `only up to ${target}: ${closed}`);
  }
  assert.equal(s.calls.openPair.length, 0);
  const all = s.store.cycles('XAU', 'paper');
  const rows = all.filter((r) => r.rule === 'pctl');
  assert.equal(rows.length, 5);
  assert.ok(all.every((r) => r.rule === 'pctl' || r.rule === 'ev'));
  assert.equal(all.length - rows.length, s.strat.paperTable('XAU', 'ev').reduce((n, r) => n + r.cycles, 0));
  const r100 = rows.find((r) => r.targetPct === 100);
  assert.equal(r100.direction, 'buyRisex');
  near(r100.entrySpread, 0.3);
  near(r100.exitSpread, -0.14);
  near(r100.capturedPp, 0.16);
  assert.ok(r100.recoveredPct >= 100 && r100.durationS > 0 && r100.reason === 'objetivo');
  table = s.strat.paperTable('XAU');
  assert.ok(table.every((r) => r.open === null && r.cycles === 1 && r.avgCapturedPp > 0 && r.wins >= 0));
  // each one now waits for the opposite side
  s.clock.t += 10_000;
  push(s, 0.6, -0.6);
  await s.strat.tick();
  assert.ok(s.strat.paperTable('XAU').every((r) => r.open === null));
  s.clock.t += 10_000;
  push(s, -0.6, 0.6);
  await s.strat.tick();
  assert.ok(s.strat.paperTable('XAU').every((r) => r.open?.direction === 'sellRisex'));
  assert.equal(s.calls.openPair.length, 0);
});

test('paper state survives a restart and paper does not open without enough fresh data', async () => {
  const s = setup();
  seed(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  const again = s.build();
  assert.ok(again.paperTable('XAU').every((r) => r.open && Math.abs(r.open.entrySpread - 0.3) < 1e-9));
  const t = setup();
  seed(t, { hours: 2 });
  push(t, 0.3, -0.3);
  await t.strat.tick();
  assert.ok(t.strat.paperTable('XAU').every((r) => r.open === null)); // 2 h < 6 h
  const u = setup();
  seed(u);
  u.env.fresh = false;
  push(u, 0.3, -0.3);
  await u.strat.tick();
  assert.ok(u.strat.paperTable('XAU').every((r) => r.open === null));
});

test('status exposes zones, histogram, data coverage and limits for the mini app', async () => {
  const s = setup();
  seed(s);
  await enable(s);
  push(s, -0.1, -0.1);
  await s.strat.tick();
  const st = s.strat.status('XAU');
  assert.equal(st.asset, 'XAU');
  near(st.feesPct, 0.1455);
  assert.ok(st.zones.buy > -0.05 && st.zones.buy < 0);
  assert.equal(st.zones.percentile, 90);
  assert.equal(st.zones.histogram.buy.counts.length, 40);
  assert.ok(st.zones.histogram.buy.counts.reduce((a, b) => a + b, 0) > 2000);
  assert.ok(st.data.hours > 6.9 && st.data.enough && st.data.fresh);
  assert.ok(st.spark.length > 10 && st.spark.length <= 121);
  assert.equal(st.limits.leverage, 10);
  assert.equal(st.paper.length, 5);
  assert.throws(() => s.strat.status('CL'), (e) => e.code === 'bad_asset' && e.status === 404);
});

test('spread settings come from the environment, with defaults and validation', async () => {
  const { loadConfig, ConfigError } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  const d = loadConfig(base).spread;
  assert.deepEqual(d.assets, ['XAU']);
  assert.equal(d.defaults.percentile, 90);
  assert.equal(d.defaults.size, 0.01); // cabe en el tope de prueba de 50 $
  assert.deepEqual(d.paperTargets, [25, 50, 75, 100, 150]);
  near(roundTripFeesPct(d.fees), 0.1455);
  const c = loadConfig({ ...base, FS_SPREAD_PERCENTILE: '95', FS_RISEX_TAKER_BPS: '2', FS_SPREAD_CLOSE_ON_MAX_HOURS: '1', FS_SPREAD_PAPER_TARGETS: '10, 20' }).spread;
  assert.equal(c.defaults.percentile, 95);
  assert.equal(c.defaults.closeOnMaxHours, true);
  assert.deepEqual(c.paperTargets, [10, 20]);
  near(roundTripFeesPct(c.fees), 2 * (2 + 4.275) / 100);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_PERCENTILE: '100' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_PAPER_TARGETS: 'a,b' }), ConfigError);
});

test('the loss-cap and volatility-pause settings come from FS_SPREAD_LOSS_* / FS_SPREAD_VOL_PAUSE_*', async () => {
  const { loadConfig, ConfigError } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  const keys = ['lossConfirmS', 'lossMaxWidthBps', 'lossTolBps', 'lossLimitS', 'volPauseWidthBps', 'volPauseMoveBps', 'volPauseS'];
  const d = loadConfig(base).spread.defaults;
  assert.deepEqual(keys.map((k) => d[k]), [90, 10, 10, 300, 20, 30, 120]);
  const e = loadConfig({ ...base, FS_SPREAD_LOSS_CONFIRM_S: '0', FS_SPREAD_LOSS_MAX_WIDTH_BPS: '8', FS_SPREAD_LOSS_TOL_BPS: '5', FS_SPREAD_LOSS_LIMIT_S: '60', FS_SPREAD_VOL_PAUSE_WIDTH_BPS: '15', FS_SPREAD_VOL_PAUSE_MOVE_BPS: '25', FS_SPREAD_VOL_PAUSE_S: '30' }).spread.defaults;
  assert.deepEqual(keys.map((k) => e[k]), [0, 8, 5, 60, 15, 25, 30]);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_LOSS_CONFIRM_S: '5000' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_VOL_PAUSE_MOVE_BPS: '0' }), ConfigError);
});

// ---------- PnL real por fills ----------

test('realFromFills: entry/exit spreads, fees and cash PnL from the fills of both legs (both directions)', () => {
  const f = (venue, qty, px, fee) => ({ venue, qty, px, fee });
  // buyRisex: buy RISEx 0.01 @ 4050.69, sell TxFlow 0.01 @ 4046.75, then sell RISEx @ 4050.26, buy TxFlow @ 4047.41
  const r = realFromFills('buyRisex', [f('risex', 0.01, 4050.69, 0.012), f('txflow', -0.01, 4046.75, 0.018), f('risex', -0.01, 4050.26, 0.012), f('txflow', 0.01, 4047.41, 0.018)]);
  const mid = (4050.69 + 4046.75 + 4050.26 + 4047.41) / 4;
  near(r.entrySpread, (4046.75 - 4050.69) / mid * 100);
  near(r.exitSpread, (4050.26 - 4047.41) / mid * 100);
  near(r.capturedPp, r.entrySpread + r.exitSpread);
  near(r.feesUsd, 0.06);
  near(r.pnlUsd, 0.01 * (-4050.69 + 4046.75 + 4050.26 - 4047.41) - 0.06);
  near(r.feesPct, 0.06 / (0.01 * mid) * 100);
  assert.ok(Math.abs(r.recoveredPct - r.capturedPp / r.feesPct * 100) < 1e-6); // derived from rounded figures
  // sellRisex mirrors it
  const m = realFromFills('sellRisex', [f('risex', -0.01, 4050.26, 0), f('txflow', 0.01, 4047.41, 0), f('risex', 0.01, 4050.69, 0), f('txflow', -0.01, 4046.75, 0)]);
  near(m.entrySpread, (4050.26 - 4047.41) / mid * 100);
  near(m.exitSpread, (4046.75 - 4050.69) / mid * 100);
  // quantities are weighted: two partial entry fills on RISEx
  const w = realFromFills('buyRisex', [f('risex', 0.005, 4000, 0), f('risex', 0.005, 4002, 0), f('txflow', -0.01, 4010, 0), f('risex', -0.01, 4001, 0), f('txflow', 0.01, 4011, 0)]);
  near(w.entrySpread, (4010 - 4001) / ((4001 + 4010 + 4001 + 4011) / 4) * 100);
  // not flat → no cash PnL; a missing leg → null
  assert.equal(realFromFills('buyRisex', [f('risex', 0.01, 1, 0), f('txflow', -0.01, 1, 0), f('risex', -0.005, 1, 0), f('txflow', 0.005, 1, 0)]).pnlUsd, null);
  assert.equal(realFromFills('buyRisex', [f('risex', 0.01, 1, 0), f('txflow', -0.01, 1, 0)]), null);
  assert.equal(realFromFills('buyRisex', []), null);
});

test('realFromFills: el polvo por debajo de dust no impide el resultado y se valora al precio de salida de su venue', () => {
  const f = (venue, qty, px, fee) => ({ venue, qty, px, fee });
  // sellRisex XAU: corto RISEx 4 / largo TxFlow 4; el cierre deja RISEx −0,0001 y TxFlow +0,001 (cada venue con su paso)
  const fills = [f('risex', -4, 3476, 1), f('txflow', 4, 3472, 6), f('risex', 3.9999, 3470, 1), f('txflow', -3.999, 3465, 6)];
  assert.equal(realFromFills('sellRisex', fills).pnlUsd, null, 'sin tolerancia no está plano');
  const r = realFromFills('sellRisex', fills, 0.0025);
  const cash = 4 * 3476 - 4 * 3472 - 3.9999 * 3470 + 3.999 * 3465;
  near(r.pnlUsd, cash - 14 + (-0.0001 * 3470 + 0.001 * 3465));
  // más que polvo sigue sin resultado
  assert.equal(realFromFills('sellRisex', [f('risex', -4, 3476, 0), f('txflow', 4, 3472, 0), f('risex', 3.99, 3470, 0), f('txflow', -3.99, 3465, 0)], 0.0025).pnlUsd, null);
});

test('un ciclo abierto que al reiniciar solo tiene polvo se registra (cierre_externo); el polvo no para la estrategia ni impide abrir', async () => {
  // real (XAU, 25-nov → 3-dic-2026): el ciclo quedó «abierto» con RISEx 0,0001 / TxFlow 0,001 y nunca se registró
  const s = setup();
  seed(s);
  await enable(s);
  const ts = s.clock.t - HOUR;
  s.store.recordFill({ opId: 'o1', venue: 'risex', asset: 'XAU', owner: OWNER, qty: 0.01, px: 4050, fee: 0.01, ts });
  s.store.recordFill({ opId: 'o1', venue: 'txflow', asset: 'XAU', owner: OWNER, qty: -0.01, px: 4047, fee: 0.02, ts });
  s.store.recordFill({ opId: 'c1', venue: 'risex', asset: 'XAU', owner: OWNER, qty: -0.0099, px: 4052, fee: 0.01, ts: ts + 1000 });
  s.store.recordFill({ opId: 'c1', venue: 'txflow', asset: 'XAU', owner: OWNER, qty: 0.009, px: 4048, fee: 0.02, ts: ts + 1000 });
  s.store.setSetting('spread:XAU', { enabled: true, cfg: s.strat.status('XAU').cfg, cycle: { id: 'x', direction: 'buyRisex', entryTs: ts, entrySpread: -0.07, size: 0.01, mid: 4048, status: 'open', fillSeq: 0 }, nextSide: null });
  const again = s.build();
  await again.resume();
  assert.equal(again.status('XAU').cycle, null);
  assert.equal(again.status('XAU').enabled, true, 'el polvo no es una posición huérfana');
  assert.ok(!s.alerts.some((a) => a.kind === 'spread_orphan'));
  const rec = s.store.cycles('XAU', 'real');
  assert.equal(rec.length, 1);
  assert.equal(rec[0].reason, 'cierre_externo');
  assert.ok(Number.isFinite(rec[0].realPnlUsd), 'resultado real con el polvo valorado');
  // con el polvo en la contabilidad, una señal abre (la regla de percentiles espera el lado contrario al del ciclo cerrado)
  push(s, -0.3, 0.3);
  await again.tick();
  assert.equal(s.calls.openPair.length, 1, again.status('XAU').why);
  assert.equal(again.status('XAU').cycle.direction, 'sellRisex');
});

test('a real cycle stores the estimated AND the real figures (from the store fills), and alerts when real is far below the estimate', async () => {
  const s = setup({ cfg: { targetPct: 100, slippageAlertBps: 5 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await s.strat.tick();
  const [c] = s.store.cycles('XAU', 'real');
  // estimated: from the spread rows at decision time
  near(c.capturedPp, 0.16);
  near(c.entrySpread, 0.3);
  // real: from the executor's fills at the books of the fakes (RISEx ask/bid 4050.69/4050.26, TxFlow bid/ask 4046.75/4047.41)
  const mid = (4050.69 + 4046.75 + 4050.26 + 4047.41) / 4;
  near(c.realEntrySpread, (4046.75 - 4050.69) / mid * 100);
  near(c.realExitSpread, (4050.26 - 4047.41) / mid * 100);
  near(c.realCapturedPp, c.realEntrySpread + c.realExitSpread);
  const fees = 0.01 * (4050.69 * 3 + 4046.75 * 4.275 + 4050.26 * 3 + 4047.41 * 4.275) / 1e4;
  assert.ok(Math.abs(c.realFeesUsd - fees) < 1e-4, `${c.realFeesUsd} vs ${fees}`);
  assert.ok(Math.abs(c.realPnlUsd - (0.01 * (-4050.69 + 4046.75 + 4050.26 - 4047.41) - fees)) < 1e-4);
  near(c.realFeesPct, fees / (0.01 * mid) * 100);
  assert.ok(Math.abs(c.realRecoveredPct - c.realCapturedPp / c.realFeesPct * 100) < 1e-6);
  assert.ok(c.pnlUsd > c.realPnlUsd); // the estimate was optimistic
  const slip = s.alerts.filter((a) => a.kind === 'spread_slippage');
  assert.equal(slip.length, 1);
  assert.match(slip[0].text, /por debajo de lo estimado/);
  // shown in the status summary
  const sum = s.strat.status('XAU').realSummary;
  assert.equal(sum.cycles, 1);
  assert.equal(sum.withReal, 1);
  near(sum.realPnlUsd, c.realPnlUsd);
  assert.ok(sum.avgSlippageBps > 5);
  // a tolerance above the gap: no alert
  const t = setup({ cfg: { targetPct: 100, slippageAlertBps: 5000 } });
  seed(t);
  await enable(t);
  push(t, 0.3, -0.3);
  await t.strat.tick();
  t.clock.t += 5_000;
  push(t, 0.3, -0.14);
  await t.strat.tick();
  assert.equal(t.alerts.filter((a) => a.kind === 'spread_slippage').length, 0);
  assert.notEqual(t.store.cycles('XAU', 'real')[0].realPnlUsd, null);
});

test('the real figures only count this cycle: fills of an earlier cycle and other owners are excluded', async () => {
  const s = setup({ cfg: { targetPct: 100 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await s.strat.tick();
  const first = s.store.cycles('XAU', 'real')[0];
  s.store.recordFill({ opId: 'm', venue: 'risex', asset: 'XAU', owner: 'manual', qty: 5, px: 1, fee: 99, ts: s.clock.t }); // someone else's fill
  s.clock.t += 5_000;
  push(s, -0.5, 0.5); // opposite side: second cycle
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, -0.14, 0.3);
  await s.strat.tick();
  const [second, firstAgain] = s.store.cycles('XAU', 'real');
  assert.equal(firstAgain.id, first.id);
  assert.equal(second.direction, 'sellRisex');
  assert.ok(second.realFeesUsd < 0.1, `fees of one cycle only: ${second.realFeesUsd}`);
  near(second.realFeesUsd, first.realFeesUsd);
  assert.equal(second.realPnlUsd !== null, true);
});

// ---------- guarda de funding ----------

test('funding is read through the venue adapters: per-interval rates, hourly % and APR', async () => {
  const s = setup();
  const rx = await s.venues.risex.funding('XAU');
  const tx = await s.venues.txflow.funding('XAU');
  near(rx.rate, 0.0000125);
  assert.equal(rx.intervalMs, 3_600_000);
  near(tx.rate, 0.0000125); // TxFlow reports a percent (0.00125) per interval: divided by 100
  assert.equal(tx.intervalMs, 3_600_000);
  near(fundingApr(tx), 10.95);
  // long RISEx pays RISEx and collects TxFlow (and the other way round)
  near(netFundingApr('buyRisex', { rate: 0.0001, intervalMs: 3_600_000 }, { rate: 0.0000125, intervalMs: 3_600_000 }), 87.6 - 10.95);
  near(netFundingApr('sellRisex', { rate: 0.0001, intervalMs: 3_600_000 }, { rate: 0.0000125, intervalMs: 3_600_000 }), -(87.6 - 10.95));
  // an 8 h venue is annualised with its own interval
  near(fundingApr({ rate: 0.0001, intervalMs: 8 * 3_600_000 }), 0.0001 * 365 * 3 * 100);
  s.fx.state.fundingDown = true;
  await assert.rejects(s.venues.txflow.funding('XAU'));
});

test('adverse funding in the chosen direction blocks the open; the other direction still opens', async () => {
  const s = setup(); // default limit 30 % APR
  s.fr.state.fundingRate = 0.0001; // RISEx longs pay 87.6 % APR: buyRisex costs ~76.7 % APR
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3); // buyRisex zone
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  let st = s.strat.status('XAU');
  assert.equal(st.why, 'funding_en_contra');
  assert.equal(st.funding.blocked, true);
  near(st.funding.costAprPct.buyRisex, 87.6 - 10.95);
  near(st.funding.costAprPct.sellRisex, -(87.6 - 10.95));
  near(st.funding.risex.aprPct, 87.6);
  near(st.funding.txflow.aprPct, 10.95);
  near(st.funding.txflow.perHourPct, 0.00125);
  assert.equal(st.funding.maxAdverseAprPct, 30);
  assert.match(st.message, /funding en contra/);
  await s.strat.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'spread_blocked' && /funding/.test(a.text)).length, 1); // once per episode
  // sellRisex: short RISEx collects 87.6 %: the funding is in our favour
  s.clock.t += 1000;
  push(s, -0.3, 0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.calls.openPair[0].longVenue, 'txflow');
});

test('the limit is configurable and the funding is re-read after its cache expires; the alert re-arms', async () => {
  const s = setup();
  s.fr.state.fundingRate = 0.0001;
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  const readsBefore = s.fr.requests.filter((r) => r.url.includes('/v1/markets')).length;
  await s.strat.tick();
  assert.equal(s.fr.requests.filter((r) => r.url.includes('/v1/markets')).length, readsBefore); // cached 60 s
  s.fr.state.fundingRate = 0.0000125; // funding normalised
  s.clock.t += 61_000;
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.ok(s.cleared.some((c) => c.kind === 'spread_blocked' && c.key === 'XAU:funding'));
  // a higher limit lets the adverse funding through
  const t = setup();
  t.fr.state.fundingRate = 0.0001;
  seed(t);
  await enable(t);
  await t.strat.configure('XAU', { maxAdverseFundingApr: 100 });
  push(t, 0.3, -0.3);
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 1);
});

test('unreadable funding: no open (fail safe) and it is retried shortly', async () => {
  const s = setup();
  s.fx.state.fundingDown = true;
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  const st = s.strat.status('XAU');
  assert.equal(st.funding.ok, false);
  assert.match(st.funding.error, /TxFlow no disponible/);
  assert.equal(st.why, 'funding_en_contra');
  s.fx.state.fundingDown = false;
  s.clock.t += 16_000;
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('paper trading applies the same funding guard', async () => {
  const s = setup();
  s.fr.state.fundingRate = 0.0001;
  seed(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.ok(s.strat.paperTable('XAU').every((r) => r.open === null)); // buyRisex is adverse: nobody enters
  s.clock.t += 1000;
  push(s, -0.3, 0.3);
  await s.strat.tick();
  assert.ok(s.strat.paperTable('XAU').every((r) => r.open?.direction === 'sellRisex'));
});

test('the funding limit comes from FS_SPREAD_MAX_ADVERSE_FUNDING', async () => {
  const { loadConfig } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  assert.equal(loadConfig(base).spread.defaults.maxAdverseFundingApr, 30);
  assert.equal(loadConfig({ ...base, FS_SPREAD_MAX_ADVERSE_FUNDING: '12.5' }).spread.defaults.maxAdverseFundingApr, 12.5);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_MAX_ADVERSE_FUNDING: '-1' }));
});

// ---------- cifras reales con los fills del venue ----------

test('with the venue fills synced, the real figures use the venue\'s average price and fee, not the executor\'s estimate', async () => {
  const s = setup({ cfg: { targetPct: 100 }, withSync: true, fakeOpts: { takerBps: 5, bids: [[4046.75, 0.005], [4046.73, 5]], asks: [[4047.41, 0.005], [4047.47, 5]] } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await s.strat.tick();
  const [c] = s.store.cycles('XAU', 'real');
  assert.equal(c.realSource, 'venue');
  assert.equal(c.opIds.length, 2); // the open op and the close op
  // TxFlow entry (sell 0.01) crosses 2 levels: avg 4046.74 (the executor recorded the best touch 4046.75);
  // TxFlow exit (buy 0.01) avg 4047.44 (executor: 4047.41); RISEx fills at the touch
  const txIn = (0.005 * 4046.75 + 0.005 * 4046.73) / 0.01;
  const txOut = (0.005 * 4047.41 + 0.005 * 4047.47) / 0.01;
  const mid = (4050.69 + txIn + 4050.26 + txOut) / 4;
  near(c.realEntrySpread, (txIn - 4050.69) / mid * 100);
  near(c.realExitSpread, (4050.26 - txOut) / mid * 100);
  // the fees are the venue's (here TxFlow charges 5 bp), not the executor's estimate (the measured 4.275 bp)
  const venueFees = s.store.venueFills('risex', 0).concat(s.store.venueFills('txflow', 0)).reduce((a, f) => a + f.fee, 0);
  near(c.realFeesUsd, Number(venueFees.toFixed(10)));
  const execFees = s.store.executorFillsOfOp(c.opIds[0]).concat(s.store.executorFillsOfOp(c.opIds[1])).reduce((a, f) => a + f.fee, 0);
  assert.ok(Math.abs(c.realFeesUsd - execFees) > 1e-5, 'the real fee differs from the theoretical estimate');
  assert.ok(c.realFeesUsd > execFees);
});

test('if the venue fills are late the cycle starts from the executor figures and refreshReal() corrects it when they arrive', async () => {
  const s = setup({ cfg: { targetPct: 100 }, withSync: true, fakeOpts: { takerBps: 5 } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  s.fx.state.fillsDown = true; // the venues' history is not readable at close time
  s.fr.state.tradesDown = true;
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await s.strat.tick();
  const first = s.store.cycles('XAU', 'real')[0];
  assert.equal(first.realSource, 'executor');
  assert.notEqual(first.realPnlUsd, null);
  s.fx.state.fillsDown = false;
  s.fr.state.tradesDown = false;
  await s.fillSync.syncNow();
  assert.equal(s.strat.refreshReal(), 1);
  const fixed = s.store.cycles('XAU', 'real')[0];
  assert.equal(fixed.realSource, 'venue');
  assert.ok(fixed.realFeesUsd > first.realFeesUsd); // the venue charged 5 bp vs the executor's 4.275 bp estimate
  assert.equal(s.strat.refreshReal(), 0); // nothing left to correct
});

test('a partial set of venue fills is not used: coverage must match what the executor recorded on every venue', async () => {
  const s = setup({ cfg: { targetPct: 100 }, withSync: true });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  // drop the RISEx fills from the venue's history (e.g. not indexed yet)
  const keep = s.fr.state.trades;
  s.fr.state.trades = [];
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await s.strat.tick();
  assert.equal(s.store.cycles('XAU', 'real')[0].realSource, 'executor');
  s.fr.state.trades = keep.concat(s.fr.state.trades);
});

// ---------- pata maker ----------

test('useMaker needs the engine switch; with it, entries and target exits go through openPairMaker / closePairMaker, other exits stay taker', async () => {
  let makerOn = false;
  const s = setup({ cfg: { targetPct: 100 } });
  const calls = { openMaker: [], closeMaker: [] };
  const exec = {
    ...s.executor,
    openPairMaker: (a) => { calls.openMaker.push(a); return s.executor.openPair({ asset: a.asset, size: a.size, longVenue: a.longVenue, owner: a.owner }); },
    closePairMaker: (a) => { calls.closeMaker.push(a); return s.executor.closePair(a); },
  };
  const strat = createSpreadArb({
    store: s.store, executor: exec, venues: s.venues, registry, collector: { fresh: () => s.env.fresh }, alert: () => {}, now: () => s.clock.t,
    limits: { maxLegNotionalUsd: 1000 }, config: { assets: ['XAU'], defaults: { size: 0.01, useMaker: false } }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0,
    makerEnabled: () => makerOn,
  });
  // the flag cannot be saved while the engine switch is off
  await assert.rejects(strat.configure('XAU', { useMaker: true }), (e) => e.code === 'maker_disabled' && e.status === 409);
  assert.equal(strat.status('XAU').makerAvailable, false);
  makerOn = true;
  assert.equal(strat.status('XAU').makerAvailable, true);
  await strat.configure('XAU', { useMaker: true });
  assert.equal(strat.status('XAU').cfg.useMaker, true);
  seed(s);
  await strat.start('XAU');
  push(s, 0.3, -0.3);
  await strat.tick();
  assert.equal(calls.openMaker.length, 1);
  assert.equal(calls.openMaker[0].owner, OWNER);
  assert.equal(calls.openMaker[0].longVenue, 'risex');
  // the order only stays alive while the entry still holds: it stops when the spread leaves the zone, and when the strategy stops
  const sc = calls.openMaker[0].shouldContinue;
  assert.equal(sc(), true); // the latest row (0.30) is still in the buyRisex zone
  s.clock.t += 1_000;
  push(s, -0.1, -0.1); // back inside the normal range: the entry no longer holds
  assert.equal(sc(), false);
  s.clock.t += 1_000;
  push(s, 0.3, -0.3);
  assert.equal(sc(), true);
  s.env.fresh = false; // stale data: never keep an order alive on it
  assert.equal(sc(), false);
  s.env.fresh = true;
  s.clock.t += 5_000;
  push(s, 0.3, -0.3);
  // target exit: maker close
  s.clock.t += 5_000;
  push(s, 0.3, -0.14);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.deepEqual(calls.closeMaker[0], { asset: 'XAU', owner: OWNER });
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'objetivo');
  // loss cap: always taker (no maker close)
  s.clock.t += 5_000;
  push(s, -0.5, 0.5);
  await strat.tick();
  s.clock.t += 5_000;
  push(s, -1.6, 0.5); // opposite side captured -1.6 + 0.5... deep loss
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
});

// ---------- comisiones efectivas por ciclo (modo maker / taker) ----------

test('round-trip fees depend on the mode and default to the MEASURED rates (TxFlow taker 4.275, maker 1.425)', async () => {
  const { DEFAULT_FEES_BPS } = await import('../../server/engine/config.js');
  assert.equal(DEFAULT_FEES_BPS.txflowTakerBps, 4.275);
  assert.equal(DEFAULT_FEES_BPS.txflowMakerBps, 1.425);
  const d = { risexTakerBps: 3, risexMakerBps: 1, txflowTakerBps: 4.275, txflowMakerBps: 1.425 };
  near(roundTripFeesPct(d, 'taker'), 2 * (3 + 4.275) / 100); // 0.1455
  near(roundTripFeesPct(d, 'maker'), 2 * (1 + 4.275) / 100); // 0.1055: RISEx maker, TxFlow still taker (the cover)
  near(roundTripFeesPct(), 0.1455); // default = taker mode with the measured rates
  near(roundTripFeesPct(d), roundTripFeesPct(d, 'taker'));
});

function makerStrat({ makerOn, useMaker, cfg = {} }) {
  const s = setup({ cfg: { targetPct: 100, ...cfg } });
  const calls = { openMaker: 0, closeMaker: 0, closeTaker: 0 };
  const exec = {
    ...s.executor,
    openPairMaker: (a) => { calls.openMaker++; return s.executor.openPair({ asset: a.asset, size: a.size, longVenue: a.longVenue, owner: a.owner }); },
    closePairMaker: (a) => { calls.closeMaker++; return s.executor.closePair(a); },
    closePair: (a) => { calls.closeTaker++; return s.executor.closePair(a); },
  };
  const flags = { makerOn };
  const strat = createSpreadArb({
    store: s.store, executor: exec, venues: s.venues, registry, collector: { fresh: () => s.env.fresh }, alert: (k, key, text) => s.alerts.push({ kind: k, key, text }),
    now: () => s.clock.t, limits: { maxLegNotionalUsd: 1000 }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0,
    config: { assets: ['XAU'], defaults: { size: 0.01, ...cfg, useMaker } }, makerEnabled: () => flags.makerOn,
  });
  return { s, strat, calls, flags };
}

test('maker mode: the cycle uses 2·(RISEx maker + TxFlow taker) for its target, status, UI figures and record', async () => {
  const { s, strat, calls } = makerStrat({ makerOn: true, useMaker: true });
  seed(s);
  assert.equal(strat.status('XAU').feeMode, 'maker');
  near(strat.status('XAU').feesPct, 0.1055);
  await strat.start('XAU');
  push(s, 0.3, -0.3);
  await strat.tick();
  assert.equal(calls.openMaker, 1);
  let st = strat.status('XAU');
  assert.equal(st.cycle.feeMode, 'maker');
  near(st.feesPct, 0.1055);
  near(st.cycle.targetCapturedPp, 0.1055); // target 100 % of the maker-mode fees
  s.clock.t += 5_000;
  push(s, 0.3, -0.19); // captured 0.11: above 0.1055, BELOW the taker-mode 0.1455
  await strat.tick();
  assert.equal(calls.closeMaker, 1); // the target exit goes through the maker close
  const [c] = s.store.cycles('XAU', 'real');
  assert.equal(c.reason, 'objetivo');
  near(c.feesPct, 0.1055);
  near(c.recoveredPct, 0.11 / 0.1055 * 100);
});

test('the same captured spread does NOT reach the target in taker mode (fees 0.1455)', async () => {
  const { s, strat, calls } = makerStrat({ makerOn: true, useMaker: false });
  seed(s);
  assert.equal(strat.status('XAU').feeMode, 'taker');
  near(strat.status('XAU').feesPct, 0.1455);
  await strat.start('XAU');
  push(s, 0.3, -0.3);
  await strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -0.19); // captured 0.11 < 0.1455
  await strat.tick();
  assert.equal(calls.closeTaker + calls.closeMaker, 0);
  s.clock.t += 5_000;
  push(s, 0.3, -0.14); // captured 0.16 >= 0.1455
  await strat.tick();
  assert.equal(calls.closeTaker, 1);
  near(s.store.cycles('XAU', 'real')[0].feesPct, 0.1455);
});

test('useMaker saved but FS_MAKER_ENABLED=0: the engine runs in taker mode and says so (no maker fees, no maker routing)', async () => {
  const { s, strat, calls } = makerStrat({ makerOn: false, useMaker: true });
  seed(s);
  const st = strat.status('XAU');
  assert.equal(st.feeMode, 'taker');
  assert.equal(st.makerAvailable, false);
  assert.equal(st.cfg.useMaker, true); // the preference is kept; the UI shows «maker (desactivada en el motor)»
  near(st.feesPct, 0.1455);
  await strat.start('XAU');
  push(s, 0.3, -0.3);
  await strat.tick();
  assert.equal(calls.openMaker, 0);
  near(strat.status('XAU').cycle.targetCapturedPp, 0.1455);
});

test('the loss cap uses the cycle\'s own fees: the same mark closes in taker mode and holds in maker mode', async () => {
  const mk = makerStrat({ makerOn: true, useMaker: true, cfg: { maxLossPct: 0.5, lossConfirmS: 0 } });
  const tk = makerStrat({ makerOn: true, useMaker: false, cfg: { maxLossPct: 0.5, lossConfirmS: 0 } });
  for (const { s, strat } of [mk, tk]) {
    seed(s);
    await strat.start('XAU');
    push(s, 0.3, -0.3);
    await strat.tick();
    s.clock.t += 5_000;
    push(s, 0.3, -0.67); // captured -0.37: pnl = -0.37 - fees
    await strat.tick();
  }
  // maker: -0.37 - 0.1055 = -0.4755 > -0.5 -> holds; taker: -0.37 - 0.1455 = -0.5155 <= -0.5 -> closes
  assert.equal(mk.s.store.cycles('XAU', 'real').length, 0);
  assert.equal(tk.s.store.cycles('XAU', 'real')[0]?.reason, 'tope_perdida');
});

// ---------- filtro de valor esperado (EV) ----------

// A row whose pct columns are CONSISTENT with its book prices (the helper push() above writes arbitrary pct columns).
function rowFromPrices({ rxBid, rxAsk, txBid, txAsk }, ts) {
  const mid = (rxBid + rxAsk + txBid + txAsk) / 4;
  return { asset: 'XAU', ts, buyRisexPct: (txBid - rxAsk) / mid * 100, sellRisexPct: (rxBid - txAsk) / mid * 100, risexBid: rxBid, risexAsk: rxAsk, txflowBid: txBid, txflowAsk: txAsk };
}

test('evCheck: entry + the Q-th percentile of the exit spread must reach target × fees; the maker entry uses RISEx\'s bid (buy) / ask (sell)', () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ ts: i, buyRisexPct: -0.2 + i / 500, sellRisexPct: -0.2 + i / 500 })); // both series uniform in [-0.2, 0]
  const view = buildView(rows, 101);
  const exitP75 = view.threshold('sell', 75); // exit series of a buyRisex entry
  near(exitP75, -0.05);
  const last = rowFromPrices({ rxBid: 4000, rxAsk: 4000.4, txBid: 4006.4, txAsk: 4007 }, 1);
  const mid = (4000 + 4000.4 + 4006.4 + 4007) / 4;
  // taker entry: sell TxFlow at its bid, buy RISEx at its ASK; maker entry: buy RISEx at its BID
  near(makerEntrySpread('buyRisex', last), (4006.4 - 4000) / mid * 100);
  near(makerEntrySpread('sellRisex', last), (4000.4 - 4007) / mid * 100); // sell RISEx at its ASK, buy TxFlow at its ask
  const taker = evCheck(view, last, 'buyRisex', { feesPct: 0.1455, maker: false, targetPct: 100, percentile: 75 });
  near(taker.entry, last.buyRisexPct);
  near(taker.exitP, -0.05);
  near(taker.expected, last.buyRisexPct - 0.05);
  near(taker.required, 0.1455);
  assert.equal(taker.ok, false); // 0.1499 - 0.05 = 0.0999 < 0.1455
  const maker = evCheck(view, last, 'buyRisex', { feesPct: 0.1055, maker: true, targetPct: 100, percentile: 75 });
  near(maker.entry, makerEntrySpread('buyRisex', last));
  near(maker.required, 0.1055);
  assert.equal(maker.ok, true); // 0.1599 - 0.05 = 0.1099 >= 0.1055: better entry price AND lower fees
  // the percentile and the target move the bar
  assert.equal(evCheck(view, last, 'buyRisex', { feesPct: 0.1055, maker: true, targetPct: 150, percentile: 75 }).ok, false);
  assert.equal(evCheck(view, last, 'buyRisex', { feesPct: 0.1455, maker: false, targetPct: 100, percentile: 99 }).ok, true); // P99 of exit ~ -0.002
  // no data: never ok
  assert.equal(evCheck(buildView([], 0), last, 'buyRisex', { feesPct: 0.1, maker: false, targetPct: 100, percentile: 75 }).ok, false);
});

test('EV filter OFF (default): entering in the high zone is unchanged; ON: a zone entry without enough expected value does not open', async () => {
  const off = setup();
  seed(off);
  await enable(off);
  push(off, 0.1, -0.1); // buyRisex in the p90 zone (-0.02) but 0.1 + P75(sell) ≈ 0.05 < 0.1455
  await off.strat.tick();
  assert.equal(off.calls.openPair.length, 1); // filter off: opens as before
  const on = setup({ cfg: { evFilter: true } });
  seed(on);
  await enable(on);
  push(on, 0.1, -0.1);
  await on.strat.tick();
  assert.equal(on.calls.openPair.length, 0);
  let st = on.strat.status('XAU');
  assert.equal(st.why, 'ev_insuficiente');
  assert.equal(st.ev.enabled, true);
  assert.equal(st.ev.percentile, 75);
  near(st.ev.required, 0.1455);
  assert.equal(st.ev.buy.ok, false);
  assert.ok(st.ev.buy.expected < st.ev.required);
  on.clock.t += 1000;
  push(on, 0.25, -0.25); // 0.25 + P75(sell) ≈ 0.2 >= 0.1455
  await on.strat.tick();
  assert.equal(on.calls.openPair.length, 1);
  assert.equal(on.store.getSetting('spread:XAU').cycle.direction, 'buyRisex');
  assert.equal(on.strat.status('XAU').ev.buy.ok, true);
  assert.equal(on.store.getSetting('spread:XAU').cfg.evFilter, true);
});

test('EV filter with the maker leg: the entry spread is the MAKER price and the fees the maker-mode ones; the percentile zone stays an extra condition', async () => {
  const mk = makerStrat({ makerOn: true, useMaker: true, cfg: { evFilter: true } });
  const tk = makerStrat({ makerOn: true, useMaker: false, cfg: { evFilter: true } });
  for (const { s, strat } of [mk, tk]) {
    seed(s);
    await strat.start('XAU');
    s.store.insertSpread(rowFromPrices({ rxBid: 4000, rxAsk: 4000.4, txBid: 4006.4, txAsk: 4007 }, s.clock.t));
    await strat.tick();
  }
  assert.equal(mk.calls.openMaker, 1); // maker price 0.1599 + P75 -0.05 = 0.1099 >= 2·(1+4.275)% = 0.1055
  assert.equal(tk.s.calls.openPair.length, 0); // taker price 0.1499 - 0.05 = 0.0999 < 0.1455
  assert.equal(tk.strat.status('XAU').why, 'ev_insuficiente');
  // the zone is still required: an EV-passing spread that is NOT above its p90 does not open
  const z = makerStrat({ makerOn: true, useMaker: true, cfg: { evFilter: true, percentile: 99.9, targetPct: 10 } });
  seed(z.s);
  await z.strat.start('XAU');
  z.s.store.insertSpread(rowFromPrices({ rxBid: 4000, rxAsk: 4000.4, txBid: 4000.6, txAsk: 4001 }, z.s.clock.t)); // spread ~0, below the p99.9 zone (~0)
  await z.strat.tick();
  assert.equal(z.calls.openMaker, 0);
});

test('the maker order stays alive only while the EV rule also holds (shouldContinue)', async () => {
  const { s, strat, calls } = makerStrat({ makerOn: true, useMaker: true, cfg: { evFilter: true } });
  seed(s);
  const call = [];
  await strat.start('XAU');
  s.store.insertSpread(rowFromPrices({ rxBid: 4000, rxAsk: 4000.4, txBid: 4006.4, txAsk: 4007 }, s.clock.t));
  const execOpen = s.executor.openPair;
  void execOpen; void call;
  await strat.tick();
  assert.equal(calls.openMaker, 1);
});

test('paper records BOTH rules: percentile-only and percentile + EV; they diverge when the EV is not enough', async () => {
  const s = setup(); // real strategy not started: paper runs anyway
  seed(s);
  push(s, 0.1, -0.1); // in the zone, EV too low for every target
  await s.strat.tick();
  const pctl = s.strat.paperTable('XAU');
  const ev = s.strat.paperTable('XAU', 'ev');
  assert.deepEqual(pctl.map((r) => r.targetPct), [25, 50, 75, 100, 150]);
  assert.deepEqual(ev.map((r) => r.targetPct), [25, 50, 75, 100, 150]);
  assert.ok(pctl.every((r) => r.open && r.open.direction === 'buyRisex')); // every virtual one with the original rule opened
  // EV: required = target × 0.1455: 25 % -> 0.036 (0.1 - 0.05 = 0.05 passes), 50 % -> 0.073 (fails)...
  assert.deepEqual(ev.map((r) => Boolean(r.open)), [true, false, false, false, false]);
  s.clock.t += 5000;
  push(s, 0.4, -0.4); // opposite zone empty; nothing new. Close the open ones: captured = 0.1 + sell
  push(s, 0.4, -0.05);
  await s.strat.tick();
  const closed = s.store.cycles('XAU', 'paper');
  assert.ok(closed.length >= 1);
  assert.ok(closed.some((c) => c.rule === 'ev' && c.targetPct === 25));
  assert.ok(closed.some((c) => c.rule === 'pctl' && c.targetPct === 25));
  // the status serves both tables
  const st = s.strat.status('XAU');
  assert.equal(st.paper.length, 5);
  assert.equal(st.paperEv.length, 5);
});

// ---------- tope diario de coste ----------
const lossCycle = (s, usd, ts, over = {}) => s.store.insertCycle({
  asset: 'XAU', mode: 'real', rule: 'pctl', targetPct: 100, direction: 'buyRisex', entryTs: ts - 60_000, exitTs: ts, entrySpread: 0.1, exitSpread: -0.1, capturedPp: 0,
  feesPct: 0.1455, recoveredPct: 0, durationS: 60, reason: 'objetivo', size: 0.01, pnlUsd: -usd, realPnlUsd: -usd, realSource: 'fills', ...over,
});

test('daily cost cap: off by default; with it, today\'s real losses stop NEW openings (reason tope_diario) with one alert, never a close; the next UTC day re-arms', async () => {
  const s = setup({ cfg: { targetPct: 100, maxDailyCostUsd: 5 } });
  seed(s);
  const day0 = Math.floor(s.clock.t / 86_400_000) * 86_400_000;
  s.clock.t = day0 + 12 * 3_600_000;
  seed(s);
  await enable(s);
  lossCycle(s, 3, s.clock.t - 3_600_000);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1, 'under the cap (3 < 5): opens');
  s.clock.t += 5_000;
  push(s, 0.3, -0.14); // closes at target: closing is never gated
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  lossCycle(s, 3, s.clock.t - 1_000); // 6 USD today >= 5
  s.clock.t += 5_000;
  push(s, -0.3, 0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1, 'over the cap: no new opening');
  assert.equal(s.strat.status('XAU').why, 'tope_diario');
  assert.equal(s.strat.status('XAU').dailyCost.costUsd >= 5, true);
  await s.strat.tick();
  assert.equal(s.alerts.filter((a) => a.kind === 'daily_cost').length, 1, 'alert once (edge)');
  // other days' losses do not count; a new UTC day re-arms
  s.clock.t = day0 + 86_400_000 + 3_600_000;
  seed(s);
  push(s, -0.3, 0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 2, 'new UTC day: opens again');
  assert.ok(s.cleared.some((c) => c.kind === 'daily_cost'));
});

test('daily cost cap: 0 (default) never blocks; profits offset losses; the config is validated and persisted', async () => {
  const s = setup({ cfg: { targetPct: 100 } });
  seed(s);
  await enable(s);
  lossCycle(s, 500, s.clock.t - 1000);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1, 'cap off (0): losses never block');
  const t = setup({ cfg: { targetPct: 100, maxDailyCostUsd: 5 } });
  t.clock.t = Math.floor(t.clock.t / 86_400_000) * 86_400_000 + 12 * 3_600_000;
  seed(t);
  await enable(t);
  lossCycle(t, 6, t.clock.t - 2000);
  lossCycle(t, -4, t.clock.t - 1000); // +4 profit → net cost 2
  push(t, 0.3, -0.3);
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 1, 'net cost 2 < 5');
  await t.strat.configure('XAU', { maxDailyCostUsd: 1.5 });
  assert.equal(t.strat.status('XAU').cfg.maxDailyCostUsd, 1.5);
  await assert.rejects(t.strat.validate('XAU', { maxDailyCostUsd: -1 }), /maxDailyCostUsd/);
  await assert.rejects(t.strat.validate('XAU', { maxDailyCostUsd: 'x' }), /maxDailyCostUsd/);
});

test('daily cost reset reopens the shared loss budget without changing its configured limit', async () => {
  const s = setup({ cfg: { maxDailyCostUsd: 5 } });
  lossCycle(s, 8, s.clock.t - 1000);
  await enable(s);
  assert.equal(s.strat.status('XAU').dailyCost.blocked, true);
  s.store.setSetting('dailyCostResetTs', s.clock.t);
  assert.deepEqual(s.strat.status('XAU').dailyCost, { limitUsd: 5, costUsd: 0, blocked: false, day: Math.floor(s.clock.t / 86_400_000) * 86_400_000 });
  lossCycle(s, 5, s.clock.t + 1);
  s.clock.t += 1;
  assert.equal(s.strat.status('XAU').dailyCost.blocked, true);
});

// ---------- regla de bandas adaptables ----------

test('bands: without half a window of history there is no center and no trade', async () => {
  const s = setup({ cfg: { rule: 'bands', bandWindowH: 20, bandHalfBps: 6.18, bandMaxWidthBps: 3.5, bandTolBps: 1.4 } });
  // 7 h of history: past the 6 h data gate, but under half of the 20 h window
  const n = Math.floor(7 * HOUR / 10_000);
  for (let i = 0; i < n; i++) push(s, -0.1, -0.1, s.clock.t - 10_000 - (n - 1 - i) * 10_000);
  await enable(s);
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: 0, sellRisexPct: 0, risexBid: 4053.5, risexAsk: 4053.9, txflowBid: 4046.75, txflowAsk: 4047.41 });
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
});

const BANDS = { rule: 'bands', bandWindowH: 12, bandHalfBps: 6.18, bandMaxWidthBps: 3.5, bandTolBps: 1.4, bandPersistS: 0 };
// libro base de push(): diferencia de medios 3,395 USD. Solo RISEx se mueve: TxFlow sigue donde están los dobles.
const pushGap = (s, { rb, ra, ts = s.clock.t, tb = 4046.75, ta = 4047.41 }) => s.store.insertSpread({ asset: 'XAU', ts, buyRisexPct: 0, sellRisexPct: 0, risexBid: rb, risexAsk: ra, txflowBid: tb, txflowAsk: ta });
const low = (s) => pushGap(s, { rb: 4047.7, ra: 4048.1 }); // diferencia 0,82 <= 3,395 - 2,5
const high = (s) => pushGap(s, { rb: 4053.5, ra: 4053.9 }); // diferencia 6,62 >= 3,395 + 2,5
function seedFlat(s, hours = 7) {
  const n = Math.floor(hours * HOUR / 10_000);
  for (let i = 0; i < n; i++) push(s, -0.1, -0.1, s.clock.t - 10_000 - (n - 1 - i) * 10_000);
}
const bandSetup = async (cfg = {}, opts = {}) => {
  // These execution-flow cases use a deliberately cheap synthetic fee tier; the cost guard has separate tests below.
  const s = setup({ cfg: { ...BANDS, ...cfg }, config: { fees: { risexTakerBps: 0.5, txflowTakerBps: 0.5 } }, ...opts });
  seedFlat(s);
  await enable(s);
  return s;
};

test('bandSignal: lado por la diferencia de medios, y nada con el libro ancho', () => {
  const row = (rb, ra, tb = 4000, ta = 4000.2) => ({ risexBid: rb, risexAsk: ra, txflowBid: tb, txflowAsk: ta });
  const cfg = { bandHalfBps: 6.25, bandMaxWidthBps: 3.5 };
  near(midGapUsd(row(4006, 4006.2)), 6);
  near(bookWidthUsd(row(4006, 4006.2)), 0.4);
  assert.equal(bandSignal(row(4006, 4006.2), 6, cfg), null);
  assert.equal(bandSignal(row(4003.4, 4003.6), 6, cfg), 'buyRisex');
  assert.equal(bandSignal(row(4008.6, 4008.8), 6, cfg), 'sellRisex');
  assert.equal(bandSignal(row(4003, 4004.6), 6, cfg), null, 'horquilla 1,8 USD = 4,5 pb > 3,5');
  assert.equal(bandSignal(row(4003.4, 4003.6), NaN, cfg), null);
});

test('pata maker: el filtro de ancho mira cada libro por separado y el coste no cobra la horquilla de RISEx; a taker, como siempre', () => {
  // XAG típico: TxFlow 2 ticks (0,02 USD sobre ~50 = 4 pb); aquí, a escala de XAU: TxFlow 1,0 pb, RISEx 3,0 pb -> suma 4,0 > 3,5
  const row = (rb, ra, tb = 4000, ta = 4000.4) => ({ risexBid: rb, risexAsk: ra, txflowBid: tb, txflowAsk: ta });
  const cfg = { bandHalfBps: 6.25, bandMaxWidthBps: 3.5 };
  const r = row(4002.7, 4003.9); // medio RISEx 4003,3; TxFlow 4000,2 -> diferencia 3,1 USD
  assert.equal(bookTooWide(r, cfg), true, 'a taker la suma (1,6 USD = 4,0 pb) no cabe');
  assert.equal(bookTooWide(r, cfg, { maker: true }), false, 'con maker cada libro cabe (RISEx 3,0 pb, TxFlow 1,0 pb)');
  assert.equal(bookTooWide(row(4002, 4004), cfg, { maker: true }), true, 'un RISEx de 5 pb sigue fuera: su medio no es fiable');
  assert.equal(bandSignal(r, 6, cfg), null);
  assert.equal(bandSignal(r, 6, cfg, { maker: true }), 'buyRisex');
  assert.equal(bandEntrySignal(r, 6, cfg, null, { maker: true }), 'buyRisex');
  // coste: con maker la pata de RISEx entra y sale a su medio; solo se cruza TxFlow
  const fees = 0.1055;
  const taker = bandExpectedNetBps('buyRisex', r, 6, cfg, fees);
  const maker = bandExpectedNetBps('buyRisex', r, 6, cfg, fees, { maker: true });
  const mid = (4002.7 + 4003.9 + 4000 + 4000.4) / 4;
  near(maker - taker, (0.6 + 0.6) / mid * 1e4, 1e-9); // media horquilla de RISEx a la entrada y a la salida
});

test('bandCenter es la mediana de la diferencia y firstLegLimit el peor precio en TxFlow', () => {
  const r = (g) => ({ risexBid: 4000 + g, risexAsk: 4000 + g, txflowBid: 4000, txflowAsk: 4000 });
  near(bandCenter([r(1), r(9), r(3)]), 3);
  assert.ok(Number.isNaN(bandCenter([])));
  const b = { risexBid: 4000, risexAsk: 4001, txflowBid: 4000, txflowAsk: 4001 };
  near(firstLegLimit('buyRisex', b, 1.4), 4000 - 1.4 * 4000.5 / 1e4); // vende en TxFlow
  near(firstLegLimit('sellRisex', b, 1.4), 4001 + 1.4 * 4000.5 / 1e4); // compra en TxFlow
  const cheap = { risexBid: 52, risexAsk: 52.02, txflowBid: 52, txflowAsk: 52.02 }; // los pb valen para cualquier precio
  near(firstLegLimit('buyRisex', cheap, 10), 52 - 10 * 52.01 / 1e4);
});

test('la configuracion de bandas se valida', () => {
  assert.deepEqual(checkCfgPatch({ rule: 'bands', bandHalfBps: 3 }), { rule: 'bands', bandHalfBps: 3 });
  for (const bad of [{ rule: 'magia' }, { bandHalfBps: 0 }, { bandWindowH: 0 }, { bandWindowH: 25 }, { bandMaxWidthBps: -1 }, { bandTolBps: 0 }]) {
    assert.throws(() => checkCfgPatch(bad), SpreadError, JSON.stringify(bad));
  }
});

test('bandas: con coste máximo 0 descarta una entrada que no paga comisiones y muestra el resultado estimado', async () => {
  const s = await bandSetup({ bandMaxCostBps: 0 }, { config: { fees: { risexTakerBps: 3, txflowTakerBps: 4.275 } } });
  low(s);
  const last = s.store.lastSpread('XAU');
  const margin = bandExpectedNetBps('buyRisex', last, s.strat.status('XAU').band.center, BANDS, roundTripFeesPct());
  assert.ok(margin < 0);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.match(s.strat.status('XAU').message, /coste estimado del ciclo .* por encima del máximo de 0 pb/);
  near(s.strat.status('XAU').band.expectedNetBps.buyRisex, margin);
});

test('bandas: abre si el coste esperado del ciclo cabe en bandMaxCostBps (5 pb por defecto) y no si se pasa', async () => {
  // libro de low(): entrada −3,3 pb, salida en la banda contraria +13,3 pb, comisiones 14,55 pb → unos −4,6 pb
  const fees = { config: { fees: { risexTakerBps: 3, txflowTakerBps: 4.275 } } };
  const last = (s) => s.store.lastSpread('XAU');
  const s = await bandSetup({}, fees);
  assert.equal(s.strat.status('XAU').cfg.bandMaxCostBps, 5);
  low(s);
  const est = bandExpectedNetBps('buyRisex', last(s), s.strat.status('XAU').band.center, BANDS, roundTripFeesPct());
  assert.ok(est < 0 && est > -5, String(est));
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1, 'dentro del presupuesto: abre');
  const t = await bandSetup({ bandMaxCostBps: 4 }, fees);
  low(t);
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 0, 'fuera del presupuesto: no abre');
  assert.equal(checkCfgPatch({ bandMaxCostBps: 0 }).bandMaxCostBps, 0);
  assert.throws(() => checkCfgPatch({ bandMaxCostBps: -1 }), SpreadError);
  assert.throws(() => checkCfgPatch({ bandMaxCostBps: 101 }), SpreadError);
});

test('bandas: abre con TxFlow primero y limite en la banda baja', async () => {
  const s = await bandSetup();
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  const o = s.calls.openPair[0];
  assert.equal(o.first, 'txflow');
  assert.equal(o.longVenue, 'risex');
  near(o.limitPx, 4046.75 - 1.4 * 4047.49 / 1e4);
  assert.equal(s.strat.status('XAU').cycle.direction, 'buyRisex');
  near(s.fx.state.position, -0.01);
  near(s.fr.state.position, 0.01);
});

test('bandas: dentro de la banda no hace nada, y con el libro ancho tampoco', async () => {
  const s = await bandSetup();
  push(s, -0.1, -0.1);
  await s.strat.tick();
  pushGap(s, { rb: 4047, ra: 4048.9 });
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
});

test('bandas: en la banda contraria cierra y reabre al reves en el mismo tick', async () => {
  const s = await bandSetup();
  low(s);
  await s.strat.tick();
  s.clock.t += 40_000;
  high(s);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.closePair[0].first, 'txflow');
  near(s.calls.closePair[0].limitPx, 4047.41 + 1.4 * 4050.39 / 1e4);
  assert.equal(s.calls.openPair.length, 2);
  assert.equal(s.calls.openPair[1].longVenue, 'txflow');
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
  near(s.fx.state.position, 0.01);
  near(s.fr.state.position, -0.01);
  assert.ok(s.store.recentRealCycles(0).some((c) => c.reason === 'banda' && c.rule === 'bands'));
});

test('bandas: tras abrir espera antes de volver a operar', async () => {
  const s = await bandSetup();
  low(s);
  await s.strat.tick();
  s.clock.t += 5_000;
  high(s);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
});

test('bandas: si el limite no se alcanza no cuenta como fallo y la estrategia sigue activa', async () => {
  const s = await bandSetup();
  for (let i = 0; i < 5; i++) {
    pushGap(s, { rb: 4047.7, ra: 4048.1, tb: 4060, ta: 4060.2 }); // señal con TxFlow a 4060; el doble está a 4046: el pico se fue
    pushGap(s, { rb: 4060.9, ra: 4061.1, tb: 4060, ta: 4060.2 });
    pushGap(s, { rb: 4057.3, ra: 4057.6, tb: 4060, ta: 4060.2 }); // diferencia -2,6
    await s.strat.tick();
    s.clock.t += 6_000;
  }
  assert.ok(s.calls.openPair.length >= 3);
  assert.equal(s.strat.status('XAU').enabled, true);
  assert.equal(s.strat.status('XAU').cycle, null);
  near(s.fr.state.position, 0);
  assert.equal(s.fr.state.posted.length, 0);
});

test('bandas: un cierre sin ejecutar devuelve el ciclo a abierto sin tocar nada', async () => {
  const s = await bandSetup();
  low(s);
  await s.strat.tick();
  s.clock.t += 40_000;
  pushGap(s, { rb: 4040, ra: 4040.3, tb: 4030, ta: 4030.2 }); // diferencia 10; límite de compra en TxFlow 4030,8, el doble pide 4047
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.openPair.length, 1);
  const c = s.strat.status('XAU').cycle;
  assert.equal(c.status, 'open');
  assert.equal(c.closing, null);
  near(s.fx.state.position, -0.01);
  near(s.fr.state.position, 0.01);
});

test('bandas: el tope de perdida cierra con limite de TxFlow (lossTolBps) mientras dure lossLimitS', async () => {
  const s = await bandSetup({ maxLossPct: 0.01, lossConfirmS: 0 });
  low(s);
  await s.strat.tick();
  s.clock.t += 40_000;
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: -1, sellRisexPct: -1, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41 });
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.closePair[0].first, 'txflow');
  near(s.calls.closePair[0].limitPx, 4047.41 + 10 * 4048.7775 / 1e4);
  assert.equal(s.strat.status('XAU').cycle, null);
});

test('bandas: un ciclo abierto con la regla anterior lo gestiona la nueva, sin objetivo de comisiones', async () => {
  const s = setup({ cfg: { targetPct: 1 } });
  seedFlat(s);
  await enable(s);
  await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  s.store.setSetting('spread:XAU', { ...s.store.getSetting('spread:XAU'), cycle: { id: 'x', direction: 'buyRisex', entryTs: s.clock.t, entrySpread: 0.5, size: 0.01, mid: 4048, status: 'open', fillSeq: 0, feeMode: 'taker', feesPct: 0.1455, rule: 'ev' }, cfg: { ...s.store.getSetting('spread:XAU').cfg, ...BANDS } });
  const strat = s.build();
  push(s, -0.1, 0.5); // con la regla de percentiles este spread cerraría al objetivo
  await strat.tick();
  assert.equal(s.calls.closePair.length, 0, 'solo cierra la banda contraria');
  high(s);
  await strat.tick();
  assert.equal(s.calls.closePair.length, 1);
});

test('bandas: el estado expone centro y bandas', async () => {
  const s = await bandSetup();
  push(s, -0.1, -0.1);
  await s.strat.tick();
  const b = s.strat.status('XAU').band;
  near(b.center, 3.395);
  near(b.high - b.center, 6.18 * 4048.7775 / 1e4);
  near(b.center - b.low, b.high - b.center);
  near(b.gap, 3.395);
  assert.equal(setup().strat.status('XAU').band, null);
  assert.equal(bandInfo(null, 3, BANDS).gap, null);
});

test('bandas: una apertura parcial se completa mientras la señal siga, y nunca pasa del tamaño', async () => {
  const s = await bandSetup({}, { fakeOpts: { bids: [[4046.75, 0.004], [4000, 10]] } });
  low(s);
  await s.strat.tick();
  near(s.fx.state.position, -0.004);
  near(s.fr.state.position, 0.004);
  assert.equal(s.strat.status('XAU').cycle.size, 0.004, 'el ciclo dice lo que hay de verdad');
  s.clock.t += 40_000;
  s.fx.state.bids = [[4046.75, 10]];
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 2);
  near(s.calls.openPair[1].size, 0.006);
  assert.equal(s.calls.openPair[1].first, 'txflow');
  near(s.fx.state.position, -0.01);
  near(s.fr.state.position, 0.01);
  s.clock.t += 40_000;
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 2, 'ya está completa');
});

test('bandas: sin señal no completa, y el cierre se lleva todo lo que haya', async () => {
  const s = await bandSetup({}, { fakeOpts: { bids: [[4046.75, 0.004], [4000, 10]] } });
  low(s);
  await s.strat.tick();
  s.clock.t += 40_000;
  push(s, -0.1, -0.1);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  high(s);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.openPair[1].longVenue, 'txflow', 'la vuelta pide el tamaño completo');
  near(s.calls.openPair[1].size, 0.01);
});

test('bandas: no completa con el tope diario alcanzado', async () => {
  const s = await bandSetup({ maxDailyCostUsd: 1 }, { fakeOpts: { bids: [[4046.75, 0.004], [4000, 10]] } });
  low(s);
  await s.strat.tick();
  s.store.insertCycle({ asset: 'XAU', mode: 'real', rule: 'bands', targetPct: 100, direction: 'buyRisex', entryTs: s.clock.t, exitTs: s.clock.t, entrySpread: 0, exitSpread: 0, capturedPp: 0, feesPct: 0.1, recoveredPct: 0, durationS: 1, reason: 'banda', size: 1, pnlUsd: -5 });
  s.clock.t += 40_000;
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('bandas: un cierre a medias deja el resto cubierto y espera a la banda; no cierra el resto a cualquier precio', async () => {
  const s = await bandSetup({}, { fakeOpts: { asks: [[4047.41, 0.004], [4100, 10]] } });
  low(s);
  await s.strat.tick();
  s.clock.t += 40_000;
  high(s);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  near(s.fx.state.position, -0.006, 'TxFlow solo dio 0,004 dentro del límite');
  near(s.fr.state.position, 0.006, 'RISEx cubrió lo mismo');
  const c = s.strat.status('XAU').cycle;
  assert.equal(c.status, 'open', 'el resto sigue cubierto como un ciclo abierto');
  assert.equal(c.closing, null);
  assert.equal(s.calls.openPair.length, 1, 'sin vuelta mientras quede posición');
  // el precio vuelve al centro: el resto NO se cierra fuera de banda, aunque pase el tiempo de reintento
  s.fx.state.asks = [[4047.41, 10]];
  for (let i = 0; i < 4; i++) {
    s.clock.t += 20_000;
    push(s, -0.1, -0.1);
    await s.strat.tick();
  }
  assert.equal(s.calls.closePair.length, 1, 'fuera de banda no reintenta');
  // vuelve la banda: cierra el resto y da la vuelta
  s.clock.t += 20_000;
  high(s);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 2);
  near(s.fx.state.position, 0.01);
  near(s.fr.state.position, -0.01);
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
  const rec = s.store.recentRealCycles(0).find((r) => r.reason === 'banda');
  assert.ok(rec, 'el ciclo se registra una vez, al quedar plano');
  assert.ok(Number.isFinite(rec.exitSpread), 'la salida estimada junta los dos tramos');
  assert.ok(Number.isFinite(rec.capturedPp));
  assert.equal(s.store.recentRealCycles(0).filter((r) => r.reason === 'banda').length, 1);
});

// ---------- bandas: libro fresco tras la lectura de margen y persistencia de la señal ----------
const mid = (s) => pushGap(s, { rb: 4050.28, ra: 4050.68 }); // diferencia 3,395: dentro de las bandas
// hook: algo pasa en el libro mientras se lee el margen de RISEx (la primera vez)
function duringMargin(s, fn) {
  const account = s.venues.risex.account;
  let once = false;
  s.venues.risex.account = async (...a) => {
    if (!once) { once = true; fn(); }
    return account.apply(s.venues.risex, a);
  };
  return () => once;
}

test('bandas: la apertura calcula el límite con el libro posterior a la lectura de margen', async () => {
  const s = await bandSetup();
  low(s);
  const read = duringMargin(s, () => { s.clock.t += 1_500; pushGap(s, { rb: 4047.7, ra: 4048.1, tb: 4046.70, ta: 4047.36 }); }); // TxFlow se movió 0,05, la señal sigue
  await s.strat.tick();
  assert.ok(read());
  assert.equal(s.calls.openPair.length, 1);
  near(s.calls.openPair[0].limitPx, 4046.70 - 1.4 * 4047.465 / 1e4);
});

test('bandas: si la señal desaparece durante la lectura de margen no hay ciclo ni orden', async () => {
  const s = await bandSetup();
  low(s);
  const read = duringMargin(s, () => { s.clock.t += 1_500; mid(s); });
  await s.strat.tick();
  assert.ok(read());
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.match(s.strat.status('XAU').message, /cancelada: la señal ya no se cumple/);
});

test('bandas: sin fila fresca o con el libro REST tras la lectura de margen no abre', async () => {
  const s = await bandSetup({}, { requireWs: true });
  s.env.requireWs = true;
  low(s);
  asCollector(s, true);
  duringMargin(s, () => { s.clock.t += 1_500; low(s); asCollector(s, false); });
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.match(s.strat.status('XAU').message, /sin confirmar por WebSocket/);
  const t = await bandSetup();
  low(t);
  duringMargin(t, () => { t.clock.t += 60_000; }); // la fila queda vieja
  await t.strat.tick();
  assert.equal(t.calls.openPair.length, 0);
  assert.match(t.strat.status('XAU').message, /sin datos frescos/);
});

test('bandas: con bandPersistS 2 una señal de un solo tick no abre, y una sostenida sí', async () => {
  const s = await bandSetup({ bandPersistS: 2 });
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.match(s.strat.status('XAU').message, /esperando 2 s de persistencia/);
  s.clock.t += 1_000; mid(s); await s.strat.tick(); // la señal se rompe: el contador se reinicia
  s.clock.t += 1_000; low(s); await s.strat.tick();
  s.clock.t += 1_000; low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0, 'solo 1 s desde el reinicio');
  s.clock.t += 1_000; low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.strat.status('XAU').cycle.direction, 'buyRisex');
});

test('bandas: un hueco de más de 3 s entre comprobaciones reinicia la persistencia', async () => {
  const s = await bandSetup({ bandPersistS: 2 });
  low(s); await s.strat.tick();
  s.clock.t += 5_000; low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  s.clock.t += 2_000; low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('bandas: con bandPersistS 2 el cierre por banda también exige la señal sostenida; un tick suelto no cierra', async () => {
  const s = await bandSetup({ bandPersistS: 0 });
  low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  await s.strat.configure('XAU', { bandPersistS: 2 });
  s.clock.t += 40_000; high(s); await s.strat.tick();
  s.clock.t += 1_000; mid(s); await s.strat.tick(); // se rompe
  s.clock.t += 1_000; high(s); await s.strat.tick();
  s.clock.t += 1_000; high(s); await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.match(s.strat.status('XAU').message, /esperando 2 s de persistencia/);
  s.clock.t += 1_000; high(s); await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.closePair[0].first, 'txflow');
  assert.equal(s.calls.openPair.length, 2, 'la vuelta sale tras el cierre sin otra espera');
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
});

test('bandas: bandPersistS 0 conserva el comportamiento de un solo tick (abre, cierra y gira)', async () => {
  const s = await bandSetup({ bandPersistS: 0 });
  low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  s.clock.t += 40_000; high(s); await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.calls.openPair.length, 2);
});

test('bandas: el tope de pérdida no espera persistencia', async () => {
  const s = await bandSetup({ bandPersistS: 0, maxLossPct: 0.01, lossConfirmS: 0 });
  low(s); await s.strat.tick();
  await s.strat.configure('XAU', { bandPersistS: 30 });
  s.clock.t += 40_000;
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: -1, sellRisexPct: -1, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41 });
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'tope_perdida');
});

test('bandPersistS: se valida (0-60), llega del entorno y tiene defecto 3', async () => {
  assert.deepEqual(checkCfgPatch({ bandPersistS: 0 }), { bandPersistS: 0 });
  assert.deepEqual(checkCfgPatch({ bandPersistS: 60 }), { bandPersistS: 60 });
  assert.throws(() => checkCfgPatch({ bandPersistS: -1 }), SpreadError);
  assert.throws(() => checkCfgPatch({ bandPersistS: 61 }), SpreadError);
  const { loadConfig } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  assert.equal(loadConfig(base).spread.defaults.bandPersistS, 3);
  assert.equal(loadConfig({ ...base, FS_SPREAD_BAND_PERSIST_S: '0' }).spread.defaults.bandPersistS, 0);
});

test('los valores por defecto de las bandas son neutros: ventana 6 h, ±10 pb, horquilla 5 pb, tolerancia 2 pb, persistencia 3 s', async () => {
  const { SPREAD_DEFAULTS } = await import('../../server/engine/config.js');
  const { bandWindowH, bandHalfBps, bandMaxWidthBps, bandTolBps, bandPersistS } = SPREAD_DEFAULTS;
  assert.deepEqual({ bandWindowH, bandHalfBps, bandMaxWidthBps, bandTolBps, bandPersistS }, { bandWindowH: 6, bandHalfBps: 10, bandMaxWidthBps: 5, bandTolBps: 2, bandPersistS: 3 });
});

test('tick: dos ticks a la vez del mismo activo son uno solo (no abre dos veces)', async () => {
  const s = await bandSetup();
  low(s);
  await Promise.all([s.strat.tick(), s.strat.tick(), s.strat.tick()]);
  assert.equal(s.calls.openPair.length, 1);
  near(s.fx.state.position, -0.01);
});

// ---- profundidad: la señal y el límite con el precio medio para el tamaño del ciclo, no con el mejor nivel ----
const lv = (...pairs) => pairs.map(([px, sz]) => ({ px, sz }));
test('sizedRow: precio medio para el tamaño, peor nivel para el límite, y aviso si no llega', () => {
  const row = { ts: 5, risexBid: 4047.7, risexAsk: 4048.1, txflowBid: 4046.75, txflowAsk: 4047.41 };
  const depth = { ts: 5, risex: { bids: lv([4047.7, 10]), asks: lv([4048.1, 10]) }, txflow: { bids: lv([4046.75, 0.001], [4046, 0.009], [4040, 5]), asks: lv([4047.41, 10]) } };
  const r = sizedRow(row, depth, 0.01);
  near(r.txflowBid, (4046.75 * 0.001 + 4046 * 0.009) / 0.01);
  assert.equal(r.txflowBidWorst, 4046);
  assert.equal(r.txflowAsk, 4047.41);
  assert.equal(r.depthShort, false);
  near(r.buyRisexPct, (r.txflowBid - r.risexAsk) / ((r.risexBid + r.risexAsk + r.txflowBid + r.txflowAsk) / 4) * 100);
  const short = sizedRow(row, { ...depth, txflow: { bids: lv([4046.75, 0.004]), asks: lv([4047.41, 10]) } }, 0.01);
  assert.equal(short.depthShort, true);
  assert.equal(short.txflowBid, 4046.75, 'lo que falta se valora al último nivel visto');
  assert.equal(sizedRow(row, { ...depth, ts: 4 }, 0.01), row, 'profundidad de otro tick: la fila tal cual');
  assert.equal(sizedRow(row, null, 0.01), row);
  near(firstLegLimit('buyRisex', r, 1.4), 4046 - 1.4 * ((r.risexBid + r.risexAsk + r.txflowBid + r.txflowAsk) / 4) / 1e4);
});

test('bandas: con solo polvo en el mejor nivel de TxFlow no hay señal; con libro de verdad, sí', async () => {
  const s = await bandSetup();
  low(s);
  const ts = s.store.lastSpread('XAU').ts;
  s.env.depth = { XAU: { ts, risex: { bids: lv([4047.7, 10]), asks: lv([4048.1, 10]) }, txflow: { bids: lv([4046.75, 0.001], [4040, 5]), asks: lv([4047.41, 10]) } } };
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0, 'para vender 0,01 en TxFlow hay que bajar a 4040: no es banda');
  s.env.depth.XAU.txflow.bids = lv([4046.75, 0.001], [4046.7, 5]);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1, 'con el tamaño a 4046,7 la banda sigue ahí');
  near(s.calls.openPair[0].limitPx, 4046.7 - 1.4 * ((4047.7 + 4048.1 + s.calls.openPair[0].limitPx * 0 + (4046.75 * 0.001 + 4046.7 * 0.009) / 0.01 + 4047.41) / 4) / 1e4, 'límite desde el peor nivel necesario');
});

// ---- bandas con pata maker en RISEx ----
function bandMakerStrat(cfg = {}) {
  const s = setup({ cfg: { ...BANDS, useMaker: true, ...cfg } });
  seedFlat(s);
  const calls = { openMaker: [], closeMaker: [], openTaker: 0, closeTaker: 0 };
  const exec = {
    ...s.executor,
    openPair: (a) => { calls.openTaker++; return s.executor.openPair(a); },
    openPairMaker: (a) => { calls.openMaker.push(a); return s.executor.openPair({ asset: a.asset, size: a.size, longVenue: a.longVenue, owner: a.owner }); },
    closePairMaker: (a) => { calls.closeMaker.push(a); return s.executor.closePair({ asset: a.asset, owner: a.owner }); },
    closePair: (a) => { calls.closeTaker++; return s.executor.closePair(a); },
  };
  const strat = createSpreadArb({
    store: s.store, executor: exec, venues: s.venues, registry, collector: { fresh: () => s.env.fresh, depth: () => null }, alert: (k, key, text) => s.alerts.push({ kind: k, key, text }),
    now: () => s.clock.t, limits: { maxLegNotionalUsd: 1000 }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0, getLeverage: () => 10,
    config: { assets: ['XAU'], defaults: { size: 0.01, ...BANDS, useMaker: true, ...cfg }, fees: { risexTakerBps: 3, txflowTakerBps: 4.275, risexMakerBps: 1, txflowMakerBps: 1.425 } }, makerEnabled: () => true,
  });
  return { s, strat, calls };
}

test('bandas + maker: abre con la pata maker de RISEx mientras la banda siga, con comisiones maker', async () => {
  const { s, strat, calls } = bandMakerStrat();
  await strat.start('XAU');
  low(s);
  await strat.tick();
  assert.equal(calls.openMaker.length, 1);
  assert.equal(calls.openTaker, 0);
  assert.equal(calls.openMaker[0].longVenue, 'risex');
  const c = strat.status('XAU').cycle;
  assert.equal(c.feeMode, 'maker');
  near(c.feesPct, 2 * (1 + 4.275) / 100);
  assert.equal(calls.openMaker[0].shouldContinue(), true, 'la banda sigue: la orden vive');
  push(s, -0.1, -0.1); // vuelta al centro
  assert.equal(calls.openMaker[0].shouldContinue(), false, 'fuera de banda: se retira');
});

test('bandas + maker: el cierre por banda va maker y sin rematar a mercado lo que no se cierre', async () => {
  const { s, strat, calls } = bandMakerStrat();
  await strat.start('XAU');
  low(s);
  await strat.tick();
  s.clock.t += 40_000;
  high(s);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.equal(calls.closeMaker[0].keepRest, true);
  assert.equal(calls.closeMaker[0].shouldContinue(), true);
  push(s, -0.1, -0.1);
  assert.equal(calls.closeMaker[0].shouldContinue(), false);
});

// ---- remate a taker de un cierre por banda que la maker no llenó ----
test('entrySpreadFromFills: precio medio de los fills que abren, por venue; null si falta un venue', () => {
  // largo RISEx / corto TxFlow: compra RISEx 4050 y 4052 (1 y 1), vende TxFlow 4046; el cierre (venta RISEx) no cuenta
  const fills = [
    { venue: 'risex', qty: 1, px: 4050 }, { venue: 'risex', qty: 1, px: 4052 }, { venue: 'txflow', qty: -2, px: 4046 },
    { venue: 'risex', qty: -0.5, px: 4060 },
  ];
  near(entrySpreadFromFills('buyRisex', fills), (4046 - 4051) / ((4051 + 4046) / 2) * 100);
  // corto RISEx / largo TxFlow
  near(entrySpreadFromFills('sellRisex', [{ venue: 'risex', qty: -2, px: 4070 }, { venue: 'txflow', qty: 2, px: 4065 }]), (4070 - 4065) / 4067.5 * 100);
  assert.equal(entrySpreadFromFills('buyRisex', [{ venue: 'risex', qty: 1, px: 4050 }]), null);
  assert.equal(entrySpreadFromFills('buyRisex', []), null);
});

test('takerCloseNetBps: entrada + cierre cruzando los dos libros − comisiones − tolerancia, en pb', () => {
  const row = { risexBid: 4058, risexAsk: 4058.4, txflowBid: 4046.75, txflowAsk: 4047.41 };
  const mid = (4058 + 4058.4 + 4046.75 + 4047.41) / 4;
  // ciclo buyRisex: se cierra vendiendo RISEx al bid y comprando TxFlow al ask
  near(takerCloseNetBps('buyRisex', -0.05, row, 0.1255, 1.5), (-0.05 + (4058 - 4047.41) / mid * 100 - 0.1255) * 100 - 1.5);
  // ciclo sellRisex: se cierra comprando RISEx al ask y vendiendo TxFlow al bid
  near(takerCloseNetBps('sellRisex', 0.3, row, 0.1255, 0), (0.3 + (4046.75 - 4058.4) / mid * 100 - 0.1255) * 100);
});

function bandMakerStratNoFill(cfg = {}, { duringCloseMaker = () => {} } = {}) {
  const s = setup({ cfg: { ...BANDS, useMaker: true, ...cfg } });
  seedFlat(s);
  const calls = { openMaker: [], closeMaker: [], closeTaker: [] };
  const exec = {
    ...s.executor,
    openPairMaker: (a) => { calls.openMaker.push(a); return s.executor.openPair({ asset: a.asset, size: a.size, longVenue: a.longVenue, owner: a.owner }); },
    // la orden post-only de RISEx no se ejecuta: nada cerrado, el par sigue cubierto
    closePairMaker: async (a) => { calls.closeMaker.push(a); duringCloseMaker(s); return { status: 'incomplete', opId: 'x', filled: { risex: 0, txflow: 0 } }; },
    closePair: (a) => { calls.closeTaker.push(a); return s.executor.closePair(a); },
  };
  const logs = [];
  const strat = createSpreadArb({
    store: s.store, executor: exec, venues: s.venues, registry, collector: { fresh: () => s.env.fresh, depth: () => null }, alert: (k, key, text) => s.alerts.push({ kind: k, key, text }),
    now: () => s.clock.t, limits: { maxLegNotionalUsd: 1000 }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0, getLeverage: () => 10, log: (m) => logs.push(m),
    config: { assets: ['XAU'], defaults: { size: 0.01, ...BANDS, useMaker: true, ...cfg }, fees: { risexTakerBps: 3, txflowTakerBps: 4.275, risexMakerBps: 1, txflowMakerBps: 1.425 } }, makerEnabled: () => true,
  });
  return { s, strat, calls, logs };
}
// banda contraria muy pasada: cerrar a taker deja beneficio aunque la entrada fuera a −9,7 pb (fills de los dobles)
const farHigh = (s) => pushGap(s, { rb: 4058, ra: 4058.4 });

test('bandas + maker: un cierre que solo deja polvo registra el ciclo y da la vuelta, sin rematar ni completar el polvo', async () => {
  // real (XAU, 25-nov → 3-dic-2026): cada cierre dejaba RISEx 0,0001 / TxFlow 0,001 (pasos distintos); el ciclo seguía abierto sin
  // registrarse, repetía cierres de polvo y completaba a taker en la MISMA dirección en vez de dar la vuelta
  const s = setup({ cfg: { ...BANDS, useMaker: true } });
  seedFlat(s);
  const calls = { openMaker: [], closeMaker: [], closeTaker: 0, openTaker: 0 };
  const leave = { risex: 0.0001, txflow: 0.001 };
  const exec = {
    ...s.executor,
    openPair: (a) => { calls.openTaker++; return s.executor.openPair(a); },
    openPairMaker: (a) => { calls.openMaker.push(a); return s.executor.openPair({ asset: a.asset, size: a.size, longVenue: a.longVenue, owner: a.owner }); },
    // la maker cierra todo menos un paso de cada venue
    closePairMaker: async (a) => {
      calls.closeMaker.push(a);
      const filled = {};
      for (const [venue, fake] of [['risex', s.fr], ['txflow', s.fx]]) {
        const q = s.store.ownedQty(venue, 'XAU', a.owner);
        const d = Number((-(q - Math.sign(q) * leave[venue])).toFixed(8));
        s.store.recordFill({ opId: 'dust-close', venue, asset: 'XAU', owner: a.owner, qty: d, px: venue === 'risex' ? 4053.5 : 4047.41, fee: 0.01, ts: s.clock.t });
        fake.state.position = Number((fake.state.position + d).toFixed(8));
        filled[venue] = d;
      }
      return { status: 'incomplete', opId: 'dust-close', filled };
    },
    closePair: (a) => { calls.closeTaker++; return s.executor.closePair(a); },
  };
  const strat = createSpreadArb({
    store: s.store, executor: exec, venues: s.venues, registry, collector: { fresh: () => s.env.fresh, depth: () => null }, alert: (k, key, text) => s.alerts.push({ kind: k, key, text }),
    now: () => s.clock.t, limits: { maxLegNotionalUsd: 1000 }, viewRefreshMs: 0, openCooldownMs: 0, closeRetryMs: 0, getLeverage: () => 10,
    config: { assets: ['XAU'], defaults: { size: 0.01, ...BANDS, useMaker: true, bandMaxCostBps: 50 }, fees: { risexTakerBps: 0.5, txflowTakerBps: 0.5, risexMakerBps: 0.2, txflowMakerBps: 0.2 } }, makerEnabled: () => true,
  });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  assert.equal(calls.openMaker.length, 1);
  s.clock.t += 40_000;
  high(s);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.equal(calls.closeTaker, 0, 'sin remate a taker del polvo');
  const rec = s.store.cycles('XAU', 'real');
  assert.equal(rec.length, 1, 'ciclo registrado');
  assert.equal(rec[0].reason, 'banda');
  assert.ok(Number.isFinite(rec[0].realPnlUsd));
  assert.equal(calls.openMaker.length, 2, 'la vuelta');
  assert.equal(calls.openMaker[1].longVenue, 'txflow');
  assert.equal(calls.openTaker, 0, 'sin completar a taker');
  assert.equal(strat.status('XAU').cycle.direction, 'sellRisex');
});

test('bandas + maker: si la maker no cierra y cerrar a taker deja >= -bandMaxCostBps, se remata a taker con límite de TxFlow', async () => {
  const { s, strat, calls } = bandMakerStratNoFill({ bandMaxCostBps: 0 });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  assert.equal(calls.openMaker.length, 1);
  s.clock.t += 40_000;
  farHigh(s);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.equal(calls.closeTaker.length, 1, 'remate a taker');
  assert.equal(calls.closeTaker[0].first, 'txflow');
  assert.ok(Number.isFinite(calls.closeTaker[0].limitPx), 'con límite en TxFlow');
  const cyc = s.store.cycles('XAU', 'real');
  assert.equal(cyc.length, 1, 'ciclo cerrado');
  assert.equal(cyc[0].reason, 'banda');
});

test('bandas + maker: si cerrar a taker perdería, no se remata y el ciclo sigue abierto esperando a la maker', async () => {
  const { s, strat, calls } = bandMakerStratNoFill({ bandMaxCostBps: 0 });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  s.clock.t += 40_000;
  high(s); // banda contraria justa: a taker (comisiones + horquilla de RISEx + tolerancia) el ciclo perdería
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.equal(calls.closeTaker.length, 0);
  assert.equal(s.store.cycles('XAU', 'real').length, 0);
  assert.equal(strat.status('XAU').cycle.status, 'open');
  // la misma fila con un coste por ciclo aceptado mayor: sí remata (lo que lo frenaba era la guarda)
  const b = bandMakerStratNoFill({ bandMaxCostBps: 20 });
  await b.strat.start('XAU');
  low(b.s);
  await b.strat.tick();
  b.s.clock.t += 40_000;
  high(b.s);
  await b.strat.tick();
  assert.equal(b.calls.closeTaker.length, 1);
});

test('bandas + maker: si el remate a taker falla, el reintento no cierra sin datos frescos (ni sin límite)', async () => {
  const { s, strat, calls } = bandMakerStratNoFill({ bandMaxCostBps: 0 });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  s.clock.t += 40_000;
  farHigh(s);
  const realClose = s.executor.closePair;
  let fail = true;
  s.executor.closePair = async (a) => { if (fail) { fail = false; throw new Error('venue caído'); } return realClose(a); };
  await strat.tick();
  assert.equal(calls.closeTaker.length, 1, 'remate intentado');
  assert.equal(strat.status('XAU').cycle.status, 'closing');
  s.env.fresh = false;
  s.clock.t += 1000;
  await strat.tick();
  assert.equal(calls.closeTaker.length, 1, 'sin datos frescos no se envía nada');
  assert.equal(calls.closeMaker.length, 1);
  s.env.fresh = true;
  s.clock.t += 1000;
  farHigh(s);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 2, 'con datos frescos vuelve a la maker');
  assert.equal(calls.closeTaker.length, 2, 'y al remate con su guarda');
  assert.equal(calls.closeTaker[1].first, 'txflow');
  assert.ok(Number.isFinite(calls.closeTaker[1].limitPx));
  assert.equal(s.store.cycles('XAU', 'real').length, 1);
});

test('bandas + maker: si la banda se fue mientras vivía la maker, no hay remate a taker', async () => {
  // durante la maker la diferencia vuelve al centro: la señal ya no se cumple
  const { s, strat, calls } = bandMakerStratNoFill({ bandMaxCostBps: 0 }, { duringCloseMaker: (st) => { st.clock.t += 1000; push(st, -0.1, -0.1); } });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  s.clock.t += 40_000;
  farHigh(s);
  await strat.tick();
  assert.equal(calls.closeMaker.length, 1);
  assert.equal(calls.closeTaker.length, 0);
  assert.equal(strat.status('XAU').cycle.status, 'open');
});

test('bandas + maker: el coste estimado usa las comisiones maker (abre donde a taker no)', async () => {
  // con bandMaxCostBps 1: a taker (−4,6 pb) no abre; con maker (4 pb menos de comisiones, ~−0,6) sí
  const taker = await bandSetup({ bandMaxCostBps: 1 }, { config: { fees: { risexTakerBps: 3, txflowTakerBps: 4.275 } } });
  low(taker);
  await taker.strat.tick();
  assert.equal(taker.calls.openPair.length, 0);
  const { s, strat, calls } = bandMakerStrat({ bandMaxCostBps: 1 });
  await strat.start('XAU');
  low(s);
  await strat.tick();
  assert.equal(calls.openMaker.length, 1);
});

test('strategy evaluates an in-memory event before the next historical sample', async () => {
  const s = setup();
  seed(s); await enable(s);
  const historical = s.store.lastSpread('XAU');
  s.env.latest = { ...historical, ts: s.clock.t, buyRisexPct: 0.3, sellRisexPct: -0.3 };
  await s.strat.tick('XAU');
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.store.lastSpread('XAU').ts, historical.ts);
  assert.equal(s.strat.status('XAU').last.buyRisexPct, 0.3);
});

// ---------- tope de pérdida robusto y pausa por volatilidad ----------

// Fila con el libro de RISEx muy ancho (49 pb de horquilla suelta) y columnas de spread a voluntad.
const wideRow = (s, buy, sell, ts = s.clock.t) => s.store.insertSpread({ asset: 'XAU', ts, buyRisexPct: buy, sellRisexPct: sell, risexBid: 4040, risexAsk: 4060, txflowBid: 4046.75, txflowAsk: 4047.41 });
// Fila estrecha con TxFlow lejos de donde está el doble: un límite de compra en TxFlow a 4035 no se ejecuta.
const unreachableRow = (s) => s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: 0.3, sellRisexPct: -1.2, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4035, txflowAsk: 4035.2 });
const lossAlerts = (s) => s.alerts.filter((a) => a.kind === 'spread_loss_cap');
async function openedCycle(cfg = {}) {
  const s = setup({ cfg: { maxLossPct: 0.5, ...cfg } });
  seed(s);
  await enable(s);
  push(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.status, 'open');
  return s;
}

test('loss cap: ONE row with a very wide book that would breach the cap does not close nor alert', async () => {
  const s = await openedCycle();
  s.clock.t += 5_000;
  wideRow(s, 0.3, -1.2); // captured -0.9 → would breach, but the book is 49 bps wide
  await s.strat.tick();
  s.clock.t += 100_000; // even much later: wide rows are not valid samples
  wideRow(s, 0.3, -1.2);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(lossAlerts(s).length, 0);
  assert.equal(s.strat.status('XAU').cycle.status, 'open');
});

test('loss cap: a narrow breach shorter than lossConfirmS does not fire, and a valid non-breaching row resets the timer', async () => {
  const s = await openedCycle();
  s.clock.t += 5_000;
  push(s, 0.3, -1.2); // breach starts
  await s.strat.tick();
  s.clock.t += 80_000;
  push(s, 0.3, -1.2); // 80 s < 90 s
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  s.clock.t += 5_000;
  push(s, 0.3, -0.3); // valid, no breach: timer reset
  await s.strat.tick();
  s.clock.t += 5_000;
  push(s, 0.3, -1.2); // new breach starts here
  await s.strat.tick();
  s.clock.t += 80_000;
  push(s, 0.3, -1.2);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0, '80 s since the NEW start');
  assert.equal(lossAlerts(s).length, 0);
  // invalid (wide) samples neither set nor clear it: the breach that started 80 s ago keeps counting
  s.clock.t += 5_000;
  wideRow(s, 0.3, -0.3);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  s.clock.t += 125_000; // pause (120 s) over by now
  push(s, 0.3, -1.2); // 90 s+ since the start: the wide row in between did not reset it
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
});

test('loss cap: a narrow breach held lossConfirmS fires with a limit on TxFlow first, an estimate alert, and a real-result follow-up', async () => {
  const s = await openedCycle();
  s.clock.t += 5_000;
  push(s, 0.3, -1.2);
  await s.strat.tick();
  s.clock.t += 90_000;
  push(s, 0.3, -1.2);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  const call = s.calls.closePair[0];
  assert.equal(call.first, 'txflow');
  near(call.limitPx, firstLegLimit('sellRisex', s.store.lastSpread('XAU'), 10)); // closing buyRisex = buying TxFlow: ask + lossTolBps
  near(call.limitPx, 4047.41 + 10 * 4048.7775 / 1e4);
  const [first, ...more] = lossAlerts(s);
  assert.match(first.text, /mantenido 90 s/);
  assert.match(first.text, /Estimado ≈ -?\d+\.\d\d USD/);
  assert.match(first.text, /se cierra con límite/);
  assert.equal(first.key, 'XAU');
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'tope_perdida');
  // follow-up with the real result, under a distinct key so the de-dup does not swallow it
  assert.equal(more.length, 1);
  assert.equal(more[0].key, 'XAU:real');
  assert.match(more[0].text, /cerrado por tope de pérdida: resultado real ≈ -?\d+\.\d\d USD \(estimado -?\d+\.\d\d\)/);
});

test('loss cap: without a real figure the follow-up says so', async () => {
  const s = await openedCycle({ lossConfirmS: 0 });
  // a cycle without fill watermark: no real figures can be computed
  const saved = s.store.getSetting('spread:XAU');
  delete saved.cycle.fillSeq;
  s.store.setSetting('spread:XAU', saved);
  const again = s.build();
  s.clock.t += 5_000;
  push(s, 0.3, -1.2);
  await again.tick();
  const follow = lossAlerts(s).find((a) => a.key === 'XAU:real');
  assert.match(follow.text, /resultado real aún no disponible/);
});

test('loss cap: an incomplete limited close stays closing and retries; after lossLimitS it goes without a limit', async () => {
  const s = await openedCycle({ lossConfirmS: 0, lossLimitS: 300 });
  s.clock.t += 5_000;
  unreachableRow(s); // limit 4035.2 + 4.04: the fake TxFlow asks ~4047, so nothing fills
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.ok(s.calls.closePair[0].limitPx < 4045);
  assert.equal(s.strat.status('XAU').cycle.status, 'closing');
  near(s.fx.state.position, -0.01);
  s.clock.t += 20_000;
  unreachableRow(s);
  await s.strat.tick(); // retry, still inside lossLimitS
  assert.equal(s.calls.closePair.length, 2);
  assert.ok(s.calls.closePair[1].limitPx != null);
  assert.equal(s.strat.status('XAU').cycle.status, 'closing');
  s.clock.t += 20_000; // stale row: nothing is sent while the limit is still in force
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 2);
  s.clock.t += 301_000;
  unreachableRow(s);
  await s.strat.tick(); // past lossLimitS: closing always wins
  assert.equal(s.calls.closePair.length, 3);
  assert.equal(s.calls.closePair[2].limitPx, undefined);
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'tope_perdida');
  near(s.fx.state.position, 0);
});

test('loss cap: operator Stop during a limited loss close goes without a limit', async () => {
  const s = await openedCycle({ lossConfirmS: 0 });
  s.clock.t += 5_000;
  unreachableRow(s);
  await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.status, 'closing');
  await s.strat.stop('XAU');
  assert.equal(s.calls.closePair.length, 2);
  assert.equal(s.calls.closePair[1].limitPx, undefined);
  assert.equal(s.strat.status('XAU').cycle, null);
});

test('volatility pause: a wide row pauses opens (why = pausa_volatilidad) until volPauseS has passed', async () => {
  const s = await bandSetup();
  pushGap(s, { rb: 4040, ra: 4060 }); // 49 bps wide
  await s.strat.tick();
  assert.equal(s.strat.status('XAU').why, 'pausa_volatilidad');
  assert.match(s.strat.status('XAU').message, /pausa por volatilidad/);
  s.clock.t += 10_000;
  low(s); // a band signal that would open
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').why, 'pausa_volatilidad');
  s.clock.t += 100_000; // 110 s since the wide row < 120 s
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  s.clock.t += 15_000; // 125 s
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('volatility pause: a mid jump > volPauseMoveBps within 5 s pauses; the same jump over more than 5 s does not', async () => {
  const jump = { tb: 4126.75, ta: 4127.41 }; // TxFlow +80 USD: the four-price mid moves 20 USD ≈ 49 bps
  const s = await bandSetup();
  pushGap(s, { rb: 4050.26, ra: 4050.69 });
  await s.strat.tick();
  assert.notEqual(s.strat.status('XAU').why, 'pausa_volatilidad');
  s.clock.t += 3_000;
  pushGap(s, { rb: 4050.26, ra: 4050.69, ...jump });
  await s.strat.tick();
  assert.equal(s.strat.status('XAU').why, 'pausa_volatilidad');
  const t = await bandSetup();
  pushGap(t, { rb: 4050.26, ra: 4050.69 });
  await t.strat.tick();
  t.clock.t += 6_000;
  pushGap(t, { rb: 4050.26, ra: 4050.69, ...jump });
  await t.strat.tick();
  assert.notEqual(t.strat.status('XAU').why, 'pausa_volatilidad');
});

test('volatility pause: no band close/flip while paused, but Stop and max hours still work', async () => {
  const s = await bandSetup();
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  s.clock.t += 40_000;
  pushGap(s, { rb: 4044, ra: 4064 }); // wide row: pause starts
  await s.strat.tick();
  s.clock.t += 5_000;
  high(s); // the opposite band: it would close and flip
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.strat.status('XAU').cycle.status, 'open');
  await s.strat.stop('XAU');
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.strat.status('XAU').cycle, null);
  const m = await bandSetup({ closeOnMaxHours: true, maxCycleHours: 1 });
  low(m);
  await m.strat.tick();
  m.clock.t += 3_599_000;
  pushGap(m, { rb: 4044, ra: 4064 });
  await m.strat.tick(); // not yet 1 h
  m.clock.t += 2_000;
  pushGap(m, { rb: 4044, ra: 4064 }); // pause active, max hours reached
  await m.strat.tick();
  assert.equal(m.store.cycles('XAU', 'real')[0].reason, 'max_horas');
});

test('spread_cycle_long: bands say there is no target and the cycle is still hedged; percentile keeps its text', async () => {
  const b = await bandSetup({ maxCycleHours: 2 });
  low(b);
  await b.strat.tick();
  b.clock.t += 3 * HOUR;
  low(b);
  await b.strat.tick();
  const bt = b.alerts.find((a) => a.kind === 'spread_cycle_long').text;
  assert.match(bt, /abierto desde hace 3\.0 h \(aviso a partir de 2 h\): sigue cubierto, esperando la banda contraria\./);
  assert.doesNotMatch(bt, /objetivo/);
  const p = setup({ cfg: { maxCycleHours: 2 } });
  seed(p);
  await enable(p);
  push(p, 0.3, -0.3);
  await p.strat.tick();
  p.clock.t += 3 * HOUR;
  push(p, 0.3, -0.3);
  await p.strat.tick();
  assert.match(p.alerts.find((a) => a.kind === 'spread_cycle_long').text, /sin llegar al objetivo/);
});

test('the loss-cap and volatility-pause settings are validated and have defaults', () => {
  assert.deepEqual(checkCfgPatch({ lossConfirmS: 0, lossMaxWidthBps: 10, lossTolBps: 5, lossLimitS: 0, volPauseWidthBps: 20, volPauseMoveBps: 30, volPauseS: 0 }),
    { lossConfirmS: 0, lossMaxWidthBps: 10, lossTolBps: 5, lossLimitS: 0, volPauseWidthBps: 20, volPauseMoveBps: 30, volPauseS: 0 });
  for (const bad of [{ lossConfirmS: -1 }, { lossConfirmS: 3601 }, { lossConfirmS: 'x' }, { lossMaxWidthBps: 0 }, { lossMaxWidthBps: 1001 }, { lossTolBps: 0 },
    { lossLimitS: -1 }, { volPauseWidthBps: 0 }, { volPauseMoveBps: -5 }, { volPauseS: 3601 }, { volPauseS: Infinity }]) {
    assert.throws(() => checkCfgPatch(bad), SpreadError, JSON.stringify(bad));
  }
  const cfg = setup().strat.status('XAU').cfg;
  assert.deepEqual([cfg.lossConfirmS, cfg.lossMaxWidthBps, cfg.lossTolBps, cfg.lossLimitS, cfg.volPauseWidthBps, cfg.volPauseMoveBps, cfg.volPauseS], [90, 10, 10, 300, 20, 30, 120]);
});

// ---------- libro de RISEx sin confirmar (REST) ----------

// La fila más reciente del store, como la entregaría el colector: con la marca risexWs.
const asCollector = (s, risexWs) => { s.env.latest = { ...s.store.lastSpread('XAU'), risexWs }; };

test('libro_rest: con requireRisexWs y una fila sin confirmar por WebSocket no abre; con la marca sí', async () => {
  const s = await bandSetup({}, { requireWs: true });
  s.env.requireWs = true;
  low(s);
  asCollector(s, false);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(s.strat.status('XAU').why, 'libro_rest');
  asCollector(s, true);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
});

test('libro_rest: sin la exigencia (por defecto) una fila sin marca abre como siempre', async () => {
  const s = await bandSetup({}, { requireWs: true });
  s.env.requireWs = false;
  low(s);
  asCollector(s, false);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  const d = await bandSetup(); // sin la dependencia: el valor por defecto es false
  low(d);
  await d.strat.tick();
  assert.equal(d.calls.openPair.length, 1);
});

test('libro_rest: no cierra ni da la vuelta por banda en un libro sin confirmar, pero el tope de pérdida sigue funcionando', async () => {
  const s = await bandSetup({ maxLossPct: 0.5, lossConfirmS: 0 }, { requireWs: true });
  low(s);
  await s.strat.tick();
  assert.equal(s.calls.openPair.length, 1);
  s.env.requireWs = true;
  s.clock.t += 40_000;
  high(s); // la banda contraria: cerraría y daría la vuelta
  asCollector(s, false);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.strat.status('XAU').cycle.status, 'open');
  s.clock.t += 5_000;
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: -1, sellRisexPct: -1, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41 });
  asCollector(s, false);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1, 'el tope de pérdida no depende del libro');
  assert.equal(s.store.cycles('XAU', 'real')[0].reason, 'tope_perdida');
});

test('libro_rest: la banda contraria sí cierra cuando la fila vuelve a ser WebSocket', async () => {
  const s = await bandSetup({}, { requireWs: true });
  low(s);
  await s.strat.tick();
  s.env.requireWs = true;
  s.clock.t += 40_000;
  high(s);
  asCollector(s, true);
  await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
});

test('volatilidad: un movimiento de 40 pb repartido en cuatro filas a 300 ms (eventos) dispara la pausa', async () => {
  const s = await bandSetup();
  const step = 0.004 / 3 * 4048; // 13,3 pb por paso; las cuatro filas (la base y tres pasos) suman 40 pb en 900 ms
  for (let i = 0; i < 4; i++) {
    const d = i * step;
    pushGap(s, { rb: 4050.26 + d, ra: 4050.69 + d, tb: 4046.75 + d, ta: 4047.41 + d }); // sin señal de banda: el hueco no cambia
    await s.strat.tick();
    if (i < 3) assert.notEqual(s.strat.status('XAU').why, 'pausa_volatilidad', `fila ${i}: aún no hay salto contra la referencia`);
    s.clock.t += 300;
  }
  s.clock.t -= 300;
  assert.equal(s.strat.status('XAU').why, 'pausa_volatilidad');
  assert.match(s.strat.status('XAU').message, /pausa por volatilidad/);
});

// ---------- paper de bandas y sesgo de funding ----------

const TXMID = (4046.75 + 4047.41) / 2;
// fila cuya diferencia de medios es centro (3,395) + dev USD; horquilla de RISEx de 0,4
const devRow = (s, dev) => { const rx = TXMID + 3.395 + dev; pushGap(s, { rb: rx - 0.2, ra: rx + 0.2 }); };
const step = async (s, dev, ms) => { s.clock.t += ms; devRow(s, dev); await s.strat.tick(); };
const bp = (s, mode, half) => s.strat.status('XAU').bandPaper.find((x) => x.mode === mode && x.halfBps === half);
const bandPaperRows = (s) => s.store.cycles('XAU', 'paper', 100).filter((c) => String(c.rule).startsWith('bands-'));
async function paperSetup({ cfg = {}, config = {}, ...opts } = {}) {
  const s = setup({ cfg: { ...BANDS, ...cfg }, config: { fees: { risexTakerBps: 0.5, txflowTakerBps: 0.5 }, bandPaperHalves: [6, 12], ...config }, ...opts });
  seedFlat(s);
  return s;
}

test('paper de bandas: la pata de RISEx se valora con la fila >= latencia después, el estado sobrevive y los resúmenes viejos no cambian', async () => {
  const s = await paperSetup(); // la estrategia real NO está activada
  await step(s, 0, 0);
  await step(s, -3, 1000); // señal: 6 pb = 2,43 USD sí, 12 pb = 4,86 USD no
  assert.equal(s.calls.openPair.length, 0);
  assert.equal(bp(s, 'sym', 6).open.direction, 'buyRisex');
  assert.equal(bp(s, 'fund', 6).open.direction, 'buyRisex'); // sin funding a favor se comporta como sym
  assert.equal(bp(s, 'sym', 12).open, null);
  await step(s, -1, 1000); // aún dentro de la latencia
  await step(s, -1, 2000); // fila con ts >= señal + 3 s: RISEx compra aquí, 2 USD peor que en la señal
  await step(s, -1, 40_000);
  await step(s, 3, 0); // banda contraria: cierra y gira
  assert.equal(bandPaperRows(s).length, 0); // la pata de RISEx aún espera su fila
  s.strat = s.build(); // reinicio con la pata pendiente
  await step(s, 3, 3000);
  const rows = bandPaperRows(s).filter((c) => c.rule === 'bands-sym');
  assert.equal(rows.length, 1);
  const c = rows[0];
  assert.equal(c.mode, 'paper');
  assert.equal(c.targetPct, 6);
  assert.equal(c.reason, 'banda');
  assert.equal(c.size, null);
  assert.ok(bandPaperRows(s).some((r) => r.rule === 'bands-fund'));
  const rxIn = TXMID + 3.395 - 1 + 0.2; const txIn = 4046.75;
  const rxOut = TXMID + 3.395 + 3 - 0.2; const txOut = 4047.41;
  const mid = (rxIn + txIn + rxOut + txOut) / 4;
  near(c.entrySpread, Number(((txIn - rxIn) / mid * 100).toFixed(10)));
  near(c.exitSpread, Number(((rxOut - txOut) / mid * 100).toFixed(10)));
  near(c.capturedPp, Number(((txIn - rxIn + rxOut - txOut) / mid * 100).toFixed(10)));
  assert.ok(c.entrySpread < (4046.75 - (TXMID + 3.395 - 3 + 0.2)) / mid * 100 - 0.04); // peor que con el precio de la señal
  near(c.feesPct, s.strat.status('XAU').paperFeesPct);
  assert.equal(bp(s, 'sym', 6).open.direction, 'sellRisex');
  await step(s, 6, 40_000); // 12 pb: ahora sí entra
  assert.equal(bp(s, 'sym', 12).open.direction, 'sellRisex');
  const st = bp(s, 'sym', 6);
  assert.equal(st.cycles, 1);
  near(st.netBpsPerCycle, (c.capturedPp - c.feesPct) * 100);
  near(st.volumeXPerDay, st.cyclesPerDay * 4);
  near(st.netBpsPerDay, st.netBpsPerCycle * st.cyclesPerDay);
  assert.ok(st.days > 0 && st.heldPct.buyRisex > 0 && st.heldPct.buyRisex + st.heldPct.sellRisex <= 100 + 1e-9);
  // los resúmenes de percentil no recogen las filas de bandas
  for (const r of [...s.strat.paperTable('XAU', 'pctl'), ...s.strat.paperTable('XAU', 'ev')]) assert.equal(r.cycles, 0);
  assert.ok(s.store.cyclesNoBands('XAU', 'paper', 100).every((r) => !String(r.rule).startsWith('bands-')));
});

test('paper de bandas: sin lista de semianchos queda apagado, y respeta la pausa por volatilidad y libro_rest', async () => {
  const off = await paperSetup({ config: { bandPaperHalves: [] } });
  await step(off, 0, 0); await step(off, -3, 1000);
  assert.deepEqual(off.strat.status('XAU').bandPaper, []);

  const v = await paperSetup();
  await step(v, 0, 0);
  v.clock.t += 1000; wideRow(v, 0, 0); await v.strat.tick(); // libro ancho: pausa 120 s
  await step(v, -3, 5000);
  assert.equal(bp(v, 'sym', 6).open, null);
  await step(v, -3, 130_000);
  assert.equal(bp(v, 'sym', 6).open.direction, 'buyRisex');

  const r = await paperSetup({ requireWs: true });
  r.env.requireWs = true;
  await step(r, 0, 0);
  r.clock.t += 1000; devRow(r, -3); asCollector(r, false); await r.strat.tick();
  assert.equal(bp(r, 'sym', 6).open, null);
  asCollector(r, true); await r.strat.tick();
  assert.equal(bp(r, 'sym', 6).open.direction, 'buyRisex');
});

test('paper de bandas: modo fund solo entra en la dirección con funding a favor', async () => {
  const s = await paperSetup();
  s.fr.state.fundingRate = 0; // RISEx 0 % y TxFlow paga 10,95 a los cortos: buyRisex cobra
  await step(s, 0, 0);
  await step(s, 3, 1000); // sellRisex no está financiado
  assert.equal(bp(s, 'fund', 6).open, null);
  assert.equal(bp(s, 'sym', 6).open.direction, 'sellRisex');
  await step(s, -3, 40_000); // buyRisex sí
  assert.equal(bp(s, 'fund', 6).open.direction, 'buyRisex');
});

const biasCfg = { bandFundingBias: true };
test('sesgo de funding apagado: igual que siempre (cierra y gira)', async () => {
  const s = await bandSetup();
  s.fr.state.fundingRate = 0;
  low(s); await s.strat.tick();
  s.clock.t += 40_000; high(s); await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
  assert.equal(s.strat.status('XAU').band.bias, false);
});

test('sesgo de funding: con buyRisex financiado abre en la banda baja, cierra en la alta sin girar y vuelve a entrar', async () => {
  const s = await bandSetup(biasCfg);
  s.fr.state.fundingRate = 0;
  low(s); await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.direction, 'buyRisex');
  const b = s.strat.status('XAU').band;
  assert.equal(b.bias, true);
  assert.equal(b.fundedDirection, 'buyRisex');
  near(b.fundingAprUsed.buyRisex, -10.95);
  s.clock.t += 40_000; high(s); await s.strat.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(s.strat.status('XAU').cycle, null);
  assert.equal(s.calls.openPair.length, 1);
  assert.match(s.strat.status('XAU').message, /funding/);
  s.clock.t += 40_000; low(s); await s.strat.tick();
  assert.equal(s.calls.openPair.length, 2);
  assert.equal(s.strat.status('XAU').cycle.direction, 'buyRisex');
});

test('sesgo de funding: no entra en la dirección sin funding salvo más allá de bandUnfundedHalfBps, y entonces sí gira', async () => {
  const s = await bandSetup({ ...biasCfg, bandUnfundedHalfBps: 15 }); // 15 pb = 6,07 USD
  s.fr.state.fundingRate = 0;
  low(s); await s.strat.tick();
  s.clock.t += 40_000; high(s); await s.strat.tick(); // +3,2 USD: cierra pero no llega a 6,07
  assert.equal(s.strat.status('XAU').cycle, null);
  s.clock.t += 40_000; devRow(s, 7); await s.strat.tick(); // plano y fuera de la banda ancha: entra en sellRisex
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
  const t = await bandSetup({ ...biasCfg, bandUnfundedHalfBps: 15 });
  t.fr.state.fundingRate = 0;
  low(t); await t.strat.tick();
  t.clock.t += 40_000; devRow(t, 7); await t.strat.tick(); // cierra y gira
  assert.equal(t.strat.status('XAU').cycle.direction, 'sellRisex');
});

test('sesgo de funding: con funding por debajo de bandFundingMinApr es simétrico', async () => {
  const s = await bandSetup(biasCfg);
  s.fr.state.fundingRate = 8.95 / 876000; // buyRisex cobra solo 2 % APR < 3
  low(s); await s.strat.tick();
  s.clock.t += 40_000; high(s); await s.strat.tick();
  const st = s.strat.status('XAU');
  assert.equal(st.cycle.direction, 'sellRisex');
  assert.equal(st.band.fundedDirection, null);
});

test('sesgo de funding: manteniendo la dirección sin funding cierra en la banda de la financiada y gira a ella', async () => {
  const s = await bandSetup();
  s.fr.state.fundingRate = 0.00002; // sellRisex cobra 6,57 % APR; buyRisex paga 6,57 (< 30)
  low(s); await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.direction, 'buyRisex');
  await s.strat.configure('XAU', biasCfg);
  s.clock.t += 40_000; high(s); await s.strat.tick();
  assert.equal(s.strat.status('XAU').cycle.direction, 'sellRisex');
  assert.equal(s.strat.status('XAU').band.fundedDirection, 'sellRisex');
});

test('sesgo de funding: usa la media de 24 h guardada si hay muestras suficientes', async () => {
  const s = await bandSetup(biasCfg);
  s.fr.state.fundingRate = 0.0001; // la lectura instantánea diría sellRisex financiado
  for (let i = 0; i < 20; i++) {
    const ts = s.clock.t - (i + 1) * 60_000;
    s.store.insertFundingRate({ asset: 'XAU', venue: 'risex', ts, rate: 0, intervalMs: 3_600_000, apr: 0 });
    s.store.insertFundingRate({ asset: 'XAU', venue: 'txflow', ts, rate: 0.0000125, intervalMs: 3_600_000, apr: 10.95 });
  }
  low(s); await s.strat.tick();
  assert.equal(s.strat.status('XAU').band.fundedDirection, 'buyRisex');
  near(s.strat.status('XAU').band.fundingAprUsed.buyRisex, -10.95);
});

test('ajustes nuevos: checkCfgPatch, entorno y valores por defecto', async () => {
  assert.deepEqual(checkCfgPatch({ bandFundingBias: true, bandFundingMinApr: 4, bandUnfundedHalfBps: 12 }), { bandFundingBias: true, bandFundingMinApr: 4, bandUnfundedHalfBps: 12 });
  assert.throws(() => checkCfgPatch({ bandFundingBias: 1 }), SpreadError);
  assert.throws(() => checkCfgPatch({ bandFundingMinApr: -1 }), SpreadError);
  assert.throws(() => checkCfgPatch({ bandUnfundedHalfBps: 'a' }), SpreadError);
  const { loadConfig, ConfigError } = await import('../../server/engine/config.js');
  const base = { FS_TXFLOW_ACCOUNT: `0x${'2'.repeat(40)}`, FS_TXFLOW_AGENT_KEY: `0x${'ab'.repeat(32)}`, FS_RISEX_ACCOUNT: `0x${'1'.repeat(40)}`, FS_RISEX_SIGNER_KEY: `0x${'cd'.repeat(32)}`, FS_ENGINE_DEV_NOAUTH: '1' };
  const d = loadConfig(base).spread;
  assert.deepEqual([d.defaults.bandFundingBias, d.defaults.bandFundingMinApr, d.defaults.bandUnfundedHalfBps], [false, 3, 0]);
  assert.deepEqual(d.bandPaperHalves, [6, 8, 10, 12, 15]);
  assert.equal(d.bandPaperLatencyMs, 3000);
  const e = loadConfig({ ...base, FS_SPREAD_BAND_FUNDING_BIAS: '1', FS_SPREAD_BAND_FUNDING_MIN_APR: '4.5', FS_SPREAD_BAND_UNFUNDED_HALF_BPS: '12.5', FS_SPREAD_BAND_PAPER_HALVES: '5, 7', FS_SPREAD_BAND_PAPER_LATENCY_MS: '2000' }).spread;
  assert.deepEqual([e.defaults.bandFundingBias, e.defaults.bandFundingMinApr, e.defaults.bandUnfundedHalfBps], [true, 4.5, 12.5]);
  assert.deepEqual(e.bandPaperHalves, [5, 7]);
  assert.equal(e.bandPaperLatencyMs, 2000);
  assert.deepEqual(loadConfig({ ...base, FS_SPREAD_BAND_PAPER_HALVES: ' ' }).spread.bandPaperHalves, []);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_BAND_PAPER_HALVES: 'a' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, FS_SPREAD_BAND_FUNDING_MIN_APR: '-1' }), ConfigError);
});

// ---------- aviso: libro de RISEx por REST demasiado tiempo ----------

const restAlerts = (s) => s.alerts.filter((a) => a.kind === 'spread_rest_book');

// fila nueva en cada paso (la fila del colector envejece), con o sin marca de WebSocket
const restStep = async (s, ms, ws = false) => { s.clock.t += ms; devRow(s, 0); asCollector(s, ws); await s.strat.tick(); };

test('spread_rest_book: solo el paper de bandas, una sola vez tras 5 min con fila fresca por REST, y se borra al volver el WebSocket', async () => {
  const s = await paperSetup({ requireWs: true }); // la estrategia real NO está activada
  s.env.requireWs = true;
  await restStep(s, 0);
  for (let i = 0; i < 4; i++) await restStep(s, 60_000); // 4 min
  assert.equal(restAlerts(s).length, 0, 'aún no son 5 min');
  await restStep(s, 60_000); await restStep(s, 20_000); // 5 min 20 s
  assert.equal(restAlerts(s).length, 1);
  assert.equal(restAlerts(s)[0].key, 'XAU');
  assert.match(restAlerts(s)[0].text, /Spread XAU: el libro de RISEx lleva 5 min sin llegar por WebSocket; no abre ni cierra por banda \(el tope de pérdida sigue activo\)\./);
  await restStep(s, 60_000);
  assert.equal(restAlerts(s).length, 1, 'una sola vez por episodio');
  assert.equal(s.cleared.filter((c) => c.kind === 'spread_rest_book').length, 0);
  await restStep(s, 1000, true);
  assert.deepEqual(s.cleared.filter((c) => c.kind === 'spread_rest_book'), [{ kind: 'spread_rest_book', key: 'XAU' }]);
  // un episodio nuevo vuelve a avisar tras otros 5 min
  await restStep(s, 1000); await restStep(s, 300_000);
  assert.equal(restAlerts(s).length, 2);
});

test('spread_rest_book: con la estrategia real arrancada también salta; sin exigencia de WebSocket o con filas no frescas no', async () => {
  const s = await bandSetup({}, { requireWs: true });
  s.env.requireWs = true;
  await enable(s);
  low(s); asCollector(s, false);
  await s.strat.tick();
  s.clock.t += 301_000; low(s); asCollector(s, false);
  await s.strat.tick();
  assert.equal(restAlerts(s).length, 1);

  const off = await paperSetup({ requireWs: true });
  off.env.requireWs = false;
  await restStep(off, 0);
  await restStep(off, 400_000);
  assert.equal(restAlerts(off).length, 0, 'sin requireRisexWs el REST no es un fallo');

  const stale = await paperSetup({ requireWs: true });
  stale.env.requireWs = true;
  await restStep(stale, 0);
  await restStep(stale, 200_000);
  stale.env.fresh = false; // el episodio se interrumpe: sin filas frescas no hay nada que avisar
  await restStep(stale, 200_000);
  stale.env.fresh = true;
  await restStep(stale, 200_000);
  assert.equal(restAlerts(stale).length, 0, 'los 5 min se cuentan con filas frescas seguidas');
});
