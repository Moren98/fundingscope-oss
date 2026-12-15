import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, clientIdFor, ExecutorRefused } from '../../server/engine/executor.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createFakeRisex, createFakeTxflow, newAgent, keepAlive } from './fakes.js';
import { createAlerts, severityEmoji } from '../../server/engine/alerts.js';
import { withTimeout } from '../../server/engine/main.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const WIDE = { maxLegNotionalUsd: 1000, maxSlippageBps: 30 };
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} != ${b}`);

function makeFakes({ risex = {}, txflow = {} } = {}) {
  const agent = newAgent();
  return {
    agent,
    fr: createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, ...risex }),
    fx: createFakeTxflow({ agentAddress: agent.address, ...txflow }),
  };
}

function setup({ fakes = makeFakes(), store = openStore(':memory:'), limits = WIDE, alert, beforeOpen, risexFetch, privateStream, log, shadowTimers, txflowSettleMs, clearAlert, onSleep, txflowWsFills, yieldSleep } = {}) {
  const clock = { t: 1_793_206_589_468 };
  const now = () => clock.t;
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: risexFetch ?? fakes.fr.fetchImpl, now, privateStream }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: fakes.agent.key, registry, fetchImpl: fakes.fx.fetchImpl, now }),
  };
  const alerts = [];
  const exec = createExecutor({
    venues, store, registry, limits,
    alert: (kind, key, text) => { alerts.push({ kind, key, text }); return alert?.(kind, key, text); },
    sleep: async (ms) => { if (yieldSleep) await new Promise((r) => setImmediate(r)); clock.t += ms; onSleep?.(clock.t); },
    now,
    beforeOpen,
    ...(txflowSettleMs ? { txflowSettleMs } : {}),
    ...(clearAlert ? { clearAlert } : {}),
    ...(txflowWsFills ? { txflowWsFills } : {}),
    ...(log ? { log } : {}),
    ...(shadowTimers ? { shadowTimers } : {}),
  });
  return { exec, venues, store, alerts, clock, fakes, ...fakes };
}

const txOrders = (fx) => fx.requests
  .filter((r) => r.url.endsWith('/exchange') && r.body.action.type === 'order')
  .map((r) => r.body.action.orders[0]);
const ofKind = (alerts, kind) => alerts.filter((a) => a.kind === kind);

test('clientIdFor yields a valid deterministic id per venue', () => {
  const r = clientIdFor('risex', 'op-1', 'a1');
  assert.match(r, /^\d+$/);
  assert.ok(BigInt(r) > 0n && BigInt(r) < 1n << 64n);
  assert.equal(r, clientIdFor('risex', 'op-1', 'a1'));
  assert.notEqual(r, clientIdFor('risex', 'op-1', 'a2'));
  const t = clientIdFor('txflow', 'op-1', 'b1');
  assert.ok(t.length > 0 && Buffer.byteLength(t) <= 64 && !t.startsWith('0x'));
  assert.equal(t, clientIdFor('txflow', 'op-1', 'b1'));
});

test('hedges exactly the partial fill of leg A', async () => {
  // only 0.0137 inside mid + 30 bps; the next ask level is far away
  const s = setup({ fakes: makeFakes({ risex: { asks: [[4050.69, 0.0137], [4070, 10]] } }) });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(r.filled.risex, 0.0137);
  near(r.filled.txflow, -0.014);
  near(s.fr.state.position, 0.0137);
  near(s.fx.state.position, -0.014);
  const tx = txOrders(s.fx);
  assert.equal(tx.length, 1);
  assert.equal(tx[0].s, '0.014');
  assert.equal(tx[0].b, false);
  assert.equal(tx[0].r, false);
  const a = s.fr.state.posted[0];
  assert.equal(a.side, 0);
  assert.equal(a.size_steps, 200);
  assert.equal(a.time_in_force, 3);
  assert.equal(a.client_order_id, clientIdFor('risex', r.opId, 'a1'));
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.0137);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.014);
  assert.equal(s.store.openOps().length, 0);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 0);
});

test('retries leg B with wider slippage', async () => {
  // txflow best bid 4020: mid 4033.705, -30 bps = 4021.6 (no fill), -100 bps = 3993.37 (fills)
  const s = setup({ fakes: makeFakes({ txflow: { bids: [[4020, 10]] } }) });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:gold1' });
  assert.equal(r.status, 'hedged');
  const tx = txOrders(s.fx);
  assert.equal(tx.length, 2);
  assert.equal(tx[0].p, '4021.60');
  assert.equal(tx[1].p, '3993.36');
  assert.notEqual(tx[0].c, tx[1].c);
  near(s.fx.state.position, -0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'bot:*'), -0.02);
  near(s.store.ownedQty('risex', 'XAU', 'bot:gold1'), 0.02);
});

test('unwinds leg A when B keeps failing', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'unwound');
  near(s.fx.state.position, 0);
  near(s.fr.state.position, 0);
  const [open, undo] = s.fr.state.posted;
  assert.equal(open.reduce_only, false);
  assert.equal(undo.side, 1);
  assert.equal(undo.reduce_only, true);
  assert.equal(undo.size_steps, 200);
  assert.equal(s.fr.state.posted.length, 2);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 1);
  assert.ok(ofKind(s.alerts, 'venue_error').some((a) => a.key === 'txflow:XAU' && /Insufficient margin/.test(a.text)));
  assert.equal(s.store.openOps().length, 0);
});

test('resume after crash between legs completes the hedge', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  s1.venues.txflow.book = () => new Promise(() => {}); // process "dies" right after leg A is measured
  s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  for (let i = 0; i < 2000 && store.openOps()[0]?.step !== 'leg_a_filled'; i++) await new Promise((r) => setImmediate(r));
  const [op] = store.openOps();
  assert.equal(op.step, 'leg_a_filled');
  near(fakes.fr.state.position, 0.02);
  assert.equal(fakes.fx.state.position, 0);

  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  near(fakes.fx.state.position, -0.02);
  near(fakes.fr.state.position, 0.02);
  assert.equal(fakes.fr.state.posted.length, 1); // leg A is not sent again
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02); // not double-recorded
  near(store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  assert.equal(store.openOps().length, 0);
});

test('opening above notional cap is refused, closing is not', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  assert.equal((await s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'txflow', owner: 'manual' })).status, 'hedged');
  near(fakes.fr.state.position, -0.02);
  near(fakes.fx.state.position, 0.02);

  const s2 = setup({ fakes, store, limits: { maxLegNotionalUsd: 50, maxSlippageBps: 30 } }); // 0.02 * ~4050 = 81 > 50
  const posted = fakes.fr.state.posted.length;
  await assert.rejects(s2.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }), (e) => e.code === 'notional_cap');
  await assert.rejects(s2.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.02, tif: 'Ioc', reduceOnly: false, owner: 'manual' }), (e) => e.code === 'notional_cap');
  assert.equal(fakes.fr.state.posted.length, posted);

  const r = await s2.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(fakes.fr.state.position, 0);
  near(fakes.fx.state.position, 0);
  assert.ok(fakes.fr.state.posted.slice(posted).every((b) => b.reduce_only));
  assert.ok(txOrders(fakes.fx).slice(1).every((o) => o.r));
  near(store.ownedQty('risex', 'XAU', 'manual'), 0);
  near(store.ownedQty('txflow', 'XAU', 'manual'), 0);
});

test('paused asset refuses opens', async () => {
  const s = setup();
  s.store.setPaused('XAU', 'posición externa');
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' }), (e) => e.code === 'paused');
  await assert.rejects(s.exec.placeLeg({ asset: 'XAU', venue: 'risex', side: 'buy', size: 0.01, tif: 'Ioc', reduceOnly: false, owner: 'manual' }), (e) => e.code === 'paused');
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(txOrders(s.fx).length, 0);
});

test('maintenance rejection alerts maintenance and opens nothing', async () => {
  const s = setup({ fakes: makeFakes({ risex: { maintenanceMode: true } }) });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.filled, { risex: 0, txflow: 0 });
  assert.equal(ofKind(s.alerts, 'maintenance').length, 1);
  assert.equal(ofKind(s.alerts, 'maintenance')[0].key, 'risex');
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(txOrders(s.fx).length, 0);
  assert.equal(s.fx.state.position, 0);
  assert.equal(s.store.openOps().length, 0);
});

test('two concurrent openPair on same asset run sequentially', async () => {
  const s = setup();
  const log = [];
  for (const v of ['risex', 'txflow']) {
    const orig = s.venues[v].place;
    s.venues[v].place = async (o) => { log.push(v); return orig(o); };
  }
  const p1 = s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' });
  const p2 = s.exec.openPair({ asset: 'XAU', size: 0.005, longVenue: 'txflow', owner: 'bot:gold1' });
  assert.equal(s.exec.busy('XAU'), true);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(log, ['risex', 'txflow', 'risex', 'txflow']);
  assert.equal(r1.status, 'hedged');
  assert.equal(r2.status, 'hedged');
  near(r1.filled.risex, 0.01);
  near(r2.filled.risex, -0.005);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.01);
  near(s.store.ownedQty('risex', 'XAU', 'bot:gold1'), -0.005);
  assert.equal(s.exec.busy('XAU'), false);
});

test('idempotency key refuses a repeated open', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual', idempotencyKey: 'k1' });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual', idempotencyKey: 'k1' }), (e) => e.code === 'duplicate');
  assert.equal(s.fr.state.posted.length, 1);
});

test('flatten escalates slippage with reduce-only and alerts when it cannot close', async () => {
  // risex best bid far below mid: 30 and 100 bps do not reach it, 300 bps does
  const s = setup({ fakes: makeFakes({ risex: { position: 0.02, bids: [[3960, 10]] } }) });
  const r = await s.exec.flatten({ asset: 'XAU', venue: 'risex', qty: 0.02, owner: 'bot:gold1', reason: 'vigilante' });
  assert.equal(r.flat, true);
  near(r.filled, -0.02);
  near(s.fr.state.position, 0);
  assert.equal(s.fr.state.posted.length, 3);
  assert.ok(s.fr.state.posted.every((b) => b.reduce_only && b.side === 1));
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 0);

  const s2 = setup({ fakes: makeFakes({ risex: { position: 0.02, bids: [[1000, 10]] } }) });
  const r2 = await s2.exec.flatten({ asset: 'XAU', venue: 'risex', qty: 0.02, owner: 'bot:gold1', reason: 'vigilante' });
  assert.equal(r2.flat, false);
  assert.ok(s2.fr.state.posted.length > 3); // keeps retrying at 300 bps after the ladder
  assert.ok(ofKind(s2.alerts, 'leg_unhedged').length >= 1);
  assert.equal(s2.store.openOps().length, 0);
});

test('placeLeg sends one leg and records the measured fill', async () => {
  const s = setup();
  const r = await s.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.005, tif: 'Ioc', reduceOnly: false, owner: 'manual' });
  near(r.filled, 0.005);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0.005);
  assert.equal(s.fr.state.posted.length, 0);
});

test('maintenance on leg B stops the ladder and unwinds leg A', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 10001, message: 'Exchange is under maintenance', times: Infinity };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'unwound');
  assert.equal(s.fx.requests.filter((q) => q.url.endsWith('/exchange')).length, 1); // no ladder against a halted venue
  assert.deepEqual(ofKind(s.alerts, 'maintenance').map((a) => a.key), ['txflow']);
  near(s.fr.state.position, 0);
});

test('undo of leg A is not reduce-only when the account was short before', async () => {
  // an external short of 1 on RISEx: buying 0.02 then selling it back increases the short, reduce-only would never fill
  const s = setup({ fakes: makeFakes({ risex: { position: -1 } }) });
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'unwound');
  assert.equal(s.fr.state.posted[1].reduce_only, false);
  near(s.fr.state.position, -1);
});

test('closePair closes only the venue the owner still holds', async () => {
  const s = setup({ fakes: makeFakes({ txflow: { position: 0.01 } }) });
  s.store.recordFill({ opId: 'x', venue: 'txflow', asset: 'XAU', owner: 'manual', qty: 0.01, px: 4047, fee: 0, ts: 1 });
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, 0);
  assert.equal(s.fr.state.posted.length, 0);
  assert.ok(txOrders(s.fx).every((o) => o.r && !o.b));
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0);
});

test('resume after crash mid-unwind finishes undoing leg A', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  fakes.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  const orig = s1.venues.risex.book;
  let calls = 0;
  s1.venues.risex.book = (a) => (++calls > 2 ? new Promise(() => {}) : orig(a)); // caps + leg A read the book; dies before the undo order
  s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  for (let i = 0; i < 5000 && store.openOps()[0]?.step !== 'unwind'; i++) await new Promise((r) => setImmediate(r));
  assert.equal(store.openOps()[0].step, 'unwind');
  near(fakes.fr.state.position, 0.02);

  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  near(fakes.fr.state.position, 0);
  assert.equal(store.openOps().length, 0);
  near(store.ownedQty('risex', 'XAU', 'manual'), 0);
  assert.equal(fakes.fr.state.posted.at(-1).reduce_only, true);
});

// ---- review fixes ----

const tick = () => new Promise((r) => setImmediate(r));
async function waitFor(cond) {
  for (let i = 0; i < 5000 && !cond(); i++) await tick();
  assert.ok(cond(), 'condition not reached');
}
// TxFlow positions become unreadable (or hang) right after the first TxFlow order is sent.
function tripTxflowAfterPlace(s, mode = 'throw') {
  const state = { down: false, tripped: false };
  const origPos = s.venues.txflow.positions;
  const origPlace = s.venues.txflow.place;
  s.venues.txflow.positions = async () => {
    if (state.down && mode === 'hang') return new Promise(() => {});
    if (state.down) throw new VenueError('txflow', 503, 'gateway', 'unavailable');
    return origPos();
  };
  s.venues.txflow.place = async (o) => {
    const r = await origPlace(o);
    if (!state.tripped) { state.tripped = true; state.down = true; }
    return r;
  };
  return state;
}

test('unexpected error mid-op: the asset waits for recovery, refuses new ops meanwhile, nothing mis-attributed', async () => {
  const s = setup();
  const trip = tripTxflowAfterPlace(s);
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }), (e) => e instanceof VenueError);
  assert.equal(s.store.openOps().length, 1);
  assert.equal(s.store.openOps()[0].step, 'leg_b_sent');
  assert.ok(s.store.pausedAssets().has('XAU'));
  assert.ok(ofKind(s.alerts, 'leg_unhedged').some((a) => /no se pudo retomar/.test(a.text)));
  const posted = s.fr.state.posted.length;
  const sent = txOrders(s.fx).length;

  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'txflow', owner: 'bot:b' }), (e) => e.code === 'op_stuck');
  await assert.rejects(s.exec.closePair({ asset: 'XAU', owner: 'manual' }), (e) => e.code === 'op_stuck');
  assert.equal(s.fr.state.posted.length, posted);
  assert.equal(txOrders(s.fx).length, sent);

  trip.down = false; // TxFlow readable again: the next op on XAU first recovers op1
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.equal(s.store.openOps().length, 0);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0);
  near(s.store.ownedQty('risex', 'XAU', 'bot:b'), 0);
  near(s.store.ownedQty('txflow', 'XAU', 'bot:b'), 0);
});

test('resume refuses to absorb fills another op recorded after the snapshot', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  tripTxflowAfterPlace(s1);
  await assert.rejects(s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }));
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  // meanwhile another process hedges for bot:x: long TxFlow 0.01, short RISEx 0.01
  store.recordFill({ opId: 'op2', venue: 'txflow', asset: 'XAU', owner: 'bot:x', qty: 0.01, px: 4047, fee: 0, ts: 1 });
  store.recordFill({ opId: 'op2', venue: 'risex', asset: 'XAU', owner: 'bot:x', qty: -0.01, px: 4050, fee: 0, ts: 1 });
  fakes.fx.state.position = Number((fakes.fx.state.position + 0.01).toFixed(8));
  fakes.fr.state.position = Number((fakes.fr.state.position - 0.01).toFixed(8));
  const posted = fakes.fr.state.posted.length;
  const sent = txOrders(fakes.fx).length;

  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  assert.equal(store.openOps().length, 0);
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02); // nothing of op2 attributed to op1
  near(store.ownedQty('txflow', 'XAU', 'manual'), 0);
  near(store.ownedQty('txflow', 'XAU', 'bot:x'), 0.01);
  near(store.ownedQty('risex', 'XAU', 'bot:x'), -0.01);
  assert.equal(fakes.fr.state.posted.length, posted);
  assert.equal(txOrders(fakes.fx).length, sent);
  assert.ok(ofKind(s2.alerts, 'leg_unhedged').some((a) => /otras operaciones/.test(a.text)));
  assert.ok(store.pausedAssets().has('XAU'));
});

test('resume with leg B sent but not measured records it once and finishes', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  tripTxflowAfterPlace(s1, 'hang');
  s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  await waitFor(() => store.openOps()[0]?.step === 'leg_b_sent' && fakes.fx.state.position !== 0);
  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  assert.equal(txOrders(fakes.fx).length, 1); // B is not sent again
  near(store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.equal(store.openOps().length, 0);
});

test('resume with leg B partially filled completes the hedge', async () => {
  const fakes = makeFakes({ txflow: { bids: [[4046.75, 0.01], [3000, 10]] } });
  const store = openStore(':memory:');
  const s1 = setup({ fakes, store });
  tripTxflowAfterPlace(s1, 'hang');
  s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  await waitFor(() => store.openOps()[0]?.step === 'leg_b_sent' && fakes.fx.state.position !== 0);
  near(fakes.fx.state.position, -0.01);
  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  near(fakes.fx.state.position, -0.02);
  assert.equal(txOrders(fakes.fx).length, 2);
  near(store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.equal(store.openOps().length, 0);
});

test('resume after the store failed at the end does not re-record fills', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const flaky = { ...store, updateOp: (id, u) => { if (u.status === 'done') throw new Error('disk I/O error'); return store.updateOp(id, u); } };
  const s1 = setup({ fakes, store: flaky });
  await assert.rejects(s1.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }), /disk I\/O/);
  assert.equal(store.openOps().length, 1);
  const s2 = setup({ fakes, store });
  await s2.exec.resume();
  assert.equal(store.openOps().length, 0);
  near(store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  near(store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  assert.equal(fakes.fr.state.posted.length, 1);
  assert.equal(txOrders(fakes.fx).length, 1);
});

test('an exception in one op leaves the queue usable', async () => {
  const store = openStore(':memory:');
  let fail = true;
  const flaky = { ...store, createOp: (o) => { if (fail) { fail = false; throw new Error('database is locked'); } return store.createOp(o); } };
  const s = setup({ store: flaky });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' }), /locked/);
  assert.equal(s.exec.busy('XAU'), false);
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
});

test('different assets run independently', async () => {
  const agent = newAgent();
  const signerAddress = new Wallet(SIGNER_KEY).address;
  const fr = { XAU: createFakeRisex({ signerAddress }), BTC: createFakeRisex({ signerAddress, marketId: 1, step: 0.000001, tick: 0.1, minSize: 0.00015, bids: [[60000, 1]], asks: [[60010, 1]] }) };
  const fx = { XAU: createFakeTxflow({ agentAddress: agent.address }), BTC: createFakeTxflow({ agentAddress: agent.address, assetIndex: 1, tick: 0.1, szDecimals: 4, bids: [[60000, 1]], asks: [[60010, 1]] }) };
  const clock = { t: 1_793_206_589_468 };
  const now = () => clock.t;
  const rv = (f) => createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: f.fetchImpl, now });
  const tv = (f) => createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: f.fetchImpl, now });
  const per = { risex: { XAU: rv(fr.XAU), BTC: rv(fr.BTC) }, txflow: { XAU: tv(fx.XAU), BTC: tv(fx.BTC) } };
  // one account per venue, one strict fake per market behind it
  const route = (map) => ({
    book: (a) => map[a].book(a),
    place: (o) => map[o.asset].place(o),
    positions: async () => {
      const out = new Map();
      for (const [a, v] of Object.entries(map)) { const q = (await v.positions()).get(a); if (q) out.set(a, q); }
      return out;
    },
  });
  const venues = { risex: route(per.risex), txflow: route(per.txflow) };
  venues.txflow.book = (a) => (a === 'XAU' ? new Promise(() => {}) : per.txflow[a].book(a)); // XAU stalls before leg B
  const store = openStore(':memory:');
  const exec = createExecutor({ venues, store, registry, limits: WIDE, alert: () => {}, sleep: async (ms) => { clock.t += ms; }, now });
  exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' });
  await waitFor(() => store.openOps()[0]?.step === 'leg_a_filled');
  assert.equal(exec.busy('XAU'), true);
  const r = await exec.openPair({ asset: 'BTC', size: 0.001, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(fr.BTC.state.position, 0.001);
  near(fx.BTC.state.position, -0.001);
  assert.equal(exec.busy('XAU'), true);
  assert.equal(exec.busy('BTC'), false);
});

test('closePair walks leg A up the ladder and reports incomplete when nothing fills', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  s.fr.state.bids = [[3500, 10]]; // out of reach even at 300 bps
  const posted = s.fr.state.posted.length;
  const sent = txOrders(s.fx).length;
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'incomplete');
  assert.deepEqual(r.remaining, { risex: 0.02, txflow: 0.02 });
  const closes = s.fr.state.posted.slice(posted);
  assert.equal(closes.length, 3);
  assert.ok(closes.every((b) => b.reduce_only && b.side === 1));
  assert.ok(closes[0].price_ticks > closes[1].price_ticks && closes[1].price_ticks > closes[2].price_ticks);
  assert.equal(txOrders(s.fx).length, sent);
  assert.ok(ofKind(s.alerts, 'close_incomplete').some((a) => /cierre incompleto/.test(a.text)));
  assert.equal(s.store.openOps().length, 0);
});

test('closePair mirrors each partial fill of leg A and reports incomplete', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  s.fr.state.bids = [[4050.26, 0.005], [3500, 10]]; // 0.005 per IOC within reach
  const sent = txOrders(s.fx).length;
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'incomplete');
  near(r.remaining.risex, 0.005);
  near(r.remaining.txflow, 0.005);
  near(s.fr.state.position, 0.005);
  near(s.fx.state.position, -0.005);
  const mirrors = txOrders(s.fx).slice(sent);
  assert.deepEqual(mirrors.map((o) => o.s), ['0.005', '0.005', '0.005']);
  assert.ok(mirrors.every((o) => o.r && o.b));
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.005);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.005);
});

test('closePair when TxFlow cannot close: RISEx is not re-opened, alert, failed with the uncovered qty', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  const posted = s.fr.state.posted.length;
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.equal(r.status, 'failed');
  assert.equal(r.unhedged.venue, 'txflow');
  near(r.unhedged.qty, 0.02);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, -0.02);
  const after = s.fr.state.posted.slice(posted);
  assert.equal(after.length, 1);
  assert.ok(after.every((b) => b.reduce_only && b.side === 1));
  assert.ok(ofKind(s.alerts, 'leg_unhedged').length >= 1);
  assert.equal(s.store.openOps().length, 0);
});

test('single-venue close with fraction < 1 rounds down like the pair path', async () => {
  const s = setup({ fakes: makeFakes({ txflow: { position: 0.015 } }) });
  s.store.recordFill({ opId: 'x', venue: 'txflow', asset: 'XAU', owner: 'manual', qty: 0.015, px: 4047, fee: 0, ts: 1 });
  await s.exec.closePair({ asset: 'XAU', owner: 'manual', fraction: 0.5 }); // 0.0075 -> 0.007, not 0.008
  assert.equal(txOrders(s.fx)[0].s, '0.007');
  near(s.fx.state.position, 0.008);
});

test('recover(asset) retries a stuck op without waiting for a restart, and is a no-op when nothing is open', async () => {
  const s = setup();
  await s.exec.recover('XAU'); // nothing open: resolves
  const trip = tripTxflowAfterPlace(s);
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }), (e) => e instanceof VenueError);
  assert.equal(s.store.openOps().length, 1);
  await s.exec.recover('XAU'); // TxFlow still down: swallowed, op stays open
  assert.equal(s.store.openOps().length, 1);
  trip.down = false;
  await s.exec.recover('XAU');
  assert.equal(s.store.openOps().length, 0);
  near(s.fr.state.position, s.store.ownedQty('risex', 'XAU', 'manual'));
  near(s.fx.state.position, s.store.ownedQty('txflow', 'XAU', 'manual'));
});

// ---- final review fixes ----

// RISEx stops filling right after leg A: every undo IOC misses.
function killRisexAfterLegA(s) {
  const orig = s.venues.risex.place;
  let n = 0;
  s.venues.risex.place = async (o) => {
    const r = await orig(o);
    if (++n === 1) s.fr.state.bids = [[1000, 10]];
    return r;
  };
}

test('failed open whose unwind also fails: the operator receives both red messages, in order', async () => {
  const sent = [];
  const store = openStore(':memory:');
  const alerts = createAlerts({ send: async (t) => { sent.push(t); }, store, log: () => {} });
  const s = setup({ store, alert: alerts.alert });
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  killRisexAfterLegA(s);
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'failed');
  near(r.unhedged.qty, 0.02);
  const red = sent.filter((m) => m.startsWith('🔴'));
  const first = red.findIndex((m) => /no cubrió/.test(m));
  const last = red.findIndex((m) => /queda descubierto/.test(m));
  assert.ok(first >= 0 && last > first, red.join('\n'));
  assert.ok(red.some((m) => /no se pudo deshacer/.test(m)), red.join('\n'));
  // manual owner: the watchdog never flattens it, the text must say so
  assert.match(red[last], /requiere acción manual: ciérralo desde la mini app/);
  assert.ok(!red.some((m) => /vigilante debe aplanarlo/.test(m)), red.join('\n'));
});

test('a bot owner left unhedged is told the watchdog will flatten it', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: Infinity };
  killRisexAfterLegA(s);
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:gold1' });
  assert.ok(ofKind(s.alerts, 'leg_unhedged').some((a) => /queda descubierto .*el vigilante debe aplanarlo/.test(a.text)));
});

test('an error before any order was sent is executor_error, never leg_unhedged', async () => {
  const store = openStore(':memory:');
  let fail = true;
  const flaky = { ...store, createOp: (o) => { if (fail) { fail = false; throw new Error('database is locked'); } return store.createOp(o); } };
  const s = setup({ store: flaky });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' }), /locked/);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 0);
  assert.ok(ofKind(s.alerts, 'executor_error').some((a) => /ninguna orden/.test(a.text)));
  // once an order went out, the same kind of failure is red
  const trip = tripTxflowAfterPlace(s);
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }));
  assert.ok(ofKind(s.alerts, 'leg_unhedged').some((a) => /estado desconocido/.test(a.text)));
  trip.down = false;
});

test('a RISEx request timeout (real withTimeout) is not "nothing sent": the late fill is measured and hedged', async () => {
  const fakes = makeFakes();
  let late = null; // portfolio reads after the timeout; the fill lands on the second one
  const raw = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/v1/orders/place') {
      fakes.fr.state.nextStatus = 'PENDING'; // the venue took it but has not filled yet
      await fakes.fr.fetchImpl(url, init);
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => { late = 0; reject(init.signal.reason); }, { once: true }));
    }
    if (u.pathname === '/v1/portfolio/details' && late !== null && ++late === 2) {
      fakes.fr.state.position = Number((fakes.fr.state.position + 0.02).toFixed(8));
      const order = fakes.fr.state.posted.at(-1);
      fakes.fr.state.trades.unshift({
        time: String(BigInt(Date.now()) * 1_000_000n), market_id: String(order.market_id),
        client_order_id: order.client_order_id, size: '0.02',
      });
    }
    return fakes.fr.fetchImpl(url, init);
  };
  const s = setup({ fakes, risexFetch: withTimeout(raw, 50) });
  const release = keepAlive(); // the 50 ms AbortSignal.timeout alone would not keep the loop alive (Node 22)
  let r;
  try {
    r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  } finally { release(); }
  assert.equal(r.status, 'hedged');
  near(r.filled.risex, 0.02);
  near(r.filled.txflow, -0.02);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.ok(ofKind(s.alerts, 'venue_error').some((a) => /unreachable/.test(a.text)), JSON.stringify(s.alerts));
});

test('TxFlow orders carry confirm "executed" outside the signed action; a 202 pending fill landing later is measured', async () => {
  const s = setup();
  s.fx.state.pendingNext = { afterReads: 2 };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, -0.02);
  assert.equal(txOrders(s.fx).length, 1); // measured within the window, no second rung
  const req = s.fx.requests.find((q) => q.url.endsWith('/exchange'));
  assert.equal(req.body.confirm, 'executed');
  assert.ok(!('confirm' in req.body.action));
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
});

test('a hedge over-filled by a late TxFlow fill is trimmed back (fixExcessB after the B drive)', async () => {
  const s = setup();
  s.fx.state.pendingNext = { afterReads: 11 }; // lands after the first measurement window, during the second rung
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  const tx = txOrders(s.fx);
  assert.equal(tx.length, 3);
  assert.equal(tx[2].b, true);
  assert.equal(tx[2].r, true);
});

test('placeLeg is IOC only in phase 0-1', async () => {
  const s = setup();
  for (const tif of ['Gtc', 'Alo']) {
    await assert.rejects(s.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.005, tif, limitPx: 4000, owner: 'manual' }), (e) => e.code === 'bad_tif');
  }
  assert.equal(s.fx.requests.filter((q) => q.url.endsWith('/exchange')).length, 0);
});

test('beforeOpen runs before orders that open exposure, never on reduce / close / flatten, and never blocks', async () => {
  const seen = [];
  const s = setup({ beforeOpen: async (asset) => { seen.push(asset); throw new Error('leverage down'); } });
  await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' });
  assert.deepEqual(seen, ['XAU']);
  await s.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.005, owner: 'manual' });
  assert.deepEqual(seen, ['XAU', 'XAU']);
  await s.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'sell', size: 0.005, reduceOnly: true, owner: 'manual' });
  await s.exec.closePair({ asset: 'XAU', owner: 'manual' });
  assert.deepEqual(seen, ['XAU', 'XAU']);
  assert.equal(s.store.openOps().length, 0);
});

// Live finding 2026-10-28: a 0.0025 XAU pair filled RISEx 0.0025 and TxFlow 0.003 (TxFlow step 0.001), leaving a
// built-in 0.0005 imbalance. The pair size is rounded down to the coarser venue's step so both legs match exactly.
test('pair size is rounded down to the coarser venue step so both legs are equal', async () => {
  const s = setup();
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.0034, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.equal(r.filled.risex, 0.003);
  assert.equal(r.filled.txflow, -0.003);
});

test('a pair that rounds below a venue minimum is refused before any order', async () => {
  const fakes = makeFakes();
  const s = setup({ fakes });
  // 0.0025 → 0.002 on the TxFlow grid, below RISEx min_order_size 0.0025
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.0025, longVenue: 'risex', owner: 'manual' }), (e) => e.code === 'bad_size' && /mínimo/.test(e.message));
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.0009, longVenue: 'risex', owner: 'manual' }), (e) => e.code === 'bad_size');
  assert.equal(fakes.fr.requests.filter((r) => r.method === 'POST').length, 0);
  assert.equal(fakes.fx.requests.filter((r) => r.url.endsWith('/exchange')).length, 0);
});

test('global cap with two assets opening at the same time and room for only one: admission is serialized and in-flight openings count, so exactly one passes', async () => {
  const fakes = makeFakes();
  // CL has its own RISEx market (19): only its book is needed, because the second opening must be refused before any order
  const cl = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, marketId: 19, bids: [[80, 500]], asks: [[80.2, 500]] });
  const risexFetch = (url, init) => (new URL(String(url)).searchParams.get('market_id') === '19' ? cl.fetchImpl(url, init) : fakes.fr.fetchImpl(url, init));
  const s = setup({ fakes, risexFetch, limits: { ...WIDE, maxTotalNotionalUsd: 50 } });
  // XAU 0.01 ≈ 40 USD, CL 0.5 ≈ 40 USD: either fits under 50, both do not
  const results = await Promise.allSettled([
    s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:carry-XAU' }),
    s.exec.openPair({ asset: 'CL', size: 0.5, longVenue: 'risex', owner: 'bot:carry-CL' }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, JSON.stringify(results.map((r) => r.status === 'rejected' ? r.reason.message : r.value.status)));
  assert.equal(ok[0].value.status, 'hedged');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.code, 'total_notional_cap');
  assert.equal(cl.state.posted.length, 0, 'the refused opening sent nothing');
  // the in-flight reservations are released when the operations end: after closing, the same room is free again
  assert.equal((await s.exec.closePair({ asset: 'XAU', owner: 'bot:carry-XAU' })).status, 'hedged');
  assert.equal((await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:carry-XAU' })).status, 'hedged');
});

test('global bot notional cap: openings that would push the sum of all bot:* pairs (every asset, every strategy) over it are refused; closing and non-bot owners are not', async () => {
  const fakes = makeFakes();
  const store = openStore(':memory:');
  const lim = { ...WIDE, maxTotalNotionalUsd: 100 };
  const s = setup({ fakes, store, limits: lim });
  // one bot pair of 0.01 XAU ≈ 40 USD (each pair counted once, not once per leg)
  assert.equal((await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:spread-XAU' })).status, 'hedged');
  // a second strategy on the same asset adds up: 40 + 40 = 80 < 100 → allowed
  assert.equal((await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:carry-XAU' })).status, 'hedged');
  const posted = fakes.fr.state.posted.length;
  // a third (≈ 40 more = 120 > 100) is refused before any order is sent
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'bot:carry-XAU' }), (e) => e.code === 'total_notional_cap' && /FS_BOT_MAX_TOTAL_NOTIONAL_USD/.test(e.message));
  assert.equal(fakes.fr.state.posted.length, posted);
  // a manual (non-bot) owner is not counted by the cap and does not hit it
  assert.equal((await s.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: 'manual' })).status, 'hedged');
  // closing always wins over every cap
  assert.equal((await s.exec.closePair({ asset: 'XAU', owner: 'bot:carry-XAU' })).status, 'hedged');
  assert.equal((await s.exec.closePair({ asset: 'XAU', owner: 'bot:spread-XAU' })).status, 'hedged');
  // cap off (default): no limit
  const t = setup({ limits: WIDE });
  for (const o of ['bot:a-XAU', 'bot:b-XAU', 'bot:c-XAU']) assert.equal((await t.exec.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: o })).status, 'hedged');
});

// ---- TxFlow primero: la pata cuyo precio se mueve sale antes, con límite; si el pico se fue, no se ejecuta y no cuesta nada ----
test('first txflow: opens TxFlow first and RISEx mirrors what it filled', async () => {
  const s = setup({ fakes: makeFakes({ txflow: { bids: [[4046.75, 0.012], [4000, 10]] } }) });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow', limitPx: 4046.7 });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, -0.012);
  near(s.fr.state.position, 0.012);
  assert.equal(txOrders(s.fx)[0].b, false);
});

test('first txflow: price gone past the limit means no fill, RISEx untouched, soft failure', async () => {
  const s = setup();
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow', limitPx: 4060 });
  assert.equal(r.status, 'failed');
  assert.equal(r.noFill, true);
  near(s.fx.state.position, 0);
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 0);
  assert.equal(s.store.openOps().length, 0);
});

test('first txflow: RISEx cannot hedge, the TxFlow leg is undone', async () => {
  const s = setup({ fakes: makeFakes({ risex: { asks: [[9000, 10]] } }) });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  assert.equal(r.status, 'unwound');
  near(s.fx.state.position, 0);
  near(s.fr.state.position, 0);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 1);
});

test('first txflow: closePair closes TxFlow first and RISEx follows', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual', first: 'txflow' });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, 0);
  near(s.fr.state.position, 0);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0);
});

test('a stale owner position cannot turn a close or flatten into a new account position', async () => {
  const s = setup();
  s.store.recordFill({ opId: 'old', venue: 'risex', asset: 'XAU', owner: 'bot:spread-XAU', qty: 0.02, px: 4047, fee: 0, ts: 1 });
  const close = await s.exec.closePair({ asset: 'XAU', owner: 'bot:spread-XAU' });
  assert.equal(close.status, 'failed');
  assert.equal(s.fr.state.position, 0);
  assert.ok(s.fr.state.posted.every((order) => order.reduce_only));

  const flat = await s.exec.flatten({ asset: 'XAU', venue: 'risex', qty: 0.02, owner: 'bot:spread-XAU', reason: 'vigilante' });
  assert.equal(flat.flat, false);
  assert.equal(s.fr.state.position, 0);
  assert.ok(s.fr.state.posted.every((order) => order.reduce_only));
});

test('watchdog flatten rechecks owner size and venue positions inside the executor queue', async () => {
  const s = setup();
  const owner = 'bot:spread-XAU';
  s.store.recordFill({ opId: 'old', venue: 'risex', asset: 'XAU', owner, qty: 0.01, px: 4047, fee: 0, ts: 1 });
  s.store.setBaseline('risex', 'XAU', -0.01); // the account is actually flat
  s.store.setBaseline('txflow', 'XAU', 0);
  await assert.rejects(s.exec.flatten({ asset: 'XAU', venue: 'risex', qty: 0.02, owner, reason: 'watchdog' }),
    (e) => e.code === 'stale_flatten');
  assert.equal(s.fr.state.posted.length, 0);

  s.store.setBaseline('risex', 'XAU', 0); // stale ledger says +0.01; venue remains flat
  await assert.rejects(s.exec.flatten({ asset: 'XAU', venue: 'risex', qty: 0.01, owner, reason: 'watchdog' }),
    (e) => e.code === 'position_mismatch');
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

// Real (XAU, 2026-11-24/25): the ledger kept +4 RISEx / -4 TxFlow after a late maker fill and a manual close on the web; the
// account was flat and every close sent reduce-only orders that TxFlow rejected (~1,330 closes a day).
test('closePair refuses before any order when the account does not hold what the owner ledger closes; asset paused, red alert', async () => {
  const owner = 'bot:spread-XAU';
  for (const [name, txflowPos] of [['both venues flat', 0], ['RISEx flat, TxFlow still short (24-nov 13:09-16:43)', -0.02]]) {
    const s = setup();
    s.fx.state.position = txflowPos;
    s.store.recordFill({ opId: 'old', venue: 'risex', asset: 'XAU', owner, qty: 0.02, px: 4047, fee: 0, ts: 1 });
    s.store.recordFill({ opId: 'old', venue: 'txflow', asset: 'XAU', owner, qty: -0.02, px: 4047, fee: 0, ts: 1 });
    s.store.setBaseline('risex', 'XAU', 0);
    s.store.setBaseline('txflow', 'XAU', 0);
    for (const first of ['txflow', 'risex']) {
      await assert.rejects(s.exec.closePair({ asset: 'XAU', owner, first }), (e) => e instanceof ExecutorRefused && e.code === 'position_mismatch', name);
    }
    assert.equal(s.fr.state.posted.length, 0, name);
    assert.equal(txOrders(s.fx).length, 0, name);
    assert.equal(s.store.pauseReasons().get('XAU'), 'position_mismatch', name);
    assert.ok(ofKind(s.alerts, 'external_change').some((a) => /no se cierra/.test(a.text)), name);
    near(s.fx.state.position, txflowPos);
  }
});

test('closePair still closes when the account holds the owner position plus an accepted external one', async () => {
  const s = setup();
  const owner = 'bot:spread-XAU';
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner, first: 'txflow' });
  s.fr.state.position = Number((s.fr.state.position + 0.03).toFixed(10)); // external RISEx long the operator accepted (baseline)
  s.store.setBaseline('risex', 'XAU', 0.03);
  s.store.setBaseline('txflow', 'XAU', 0);
  const r = await s.exec.closePair({ asset: 'XAU', owner, first: 'txflow' });
  assert.equal(r.status, 'hedged');
  near(s.store.ownedQty('risex', 'XAU', owner), 0);
  near(s.store.ownedQty('txflow', 'XAU', owner), 0);
  near(s.fr.state.position, 0.03);
  assert.equal(s.store.pausedAssets().has('XAU'), false);
});

test('a RISEx 500 after closing TxFlow leaves a recorded leg that a later close can repair', async () => {
  const fakes = makeFakes();
  let failRisexOrders = false;
  const risexFetch = (url, init) => failRisexOrders && String(url).endsWith('/v1/orders/place')
    ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'Internal', message: 'reverted' } }), { status: 500 }))
    : fakes.fr.fetchImpl(url, init);
  const s = setup({ fakes, risexFetch });
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:spread-XAU', first: 'txflow' });
  failRisexOrders = true;
  const close = await s.exec.closePair({ asset: 'XAU', owner: 'bot:spread-XAU', first: 'txflow' });
  assert.equal(close.status, 'failed');
  near(s.fx.state.position, 0);
  near(s.fr.state.position, 0.02);
  near(s.store.ownedQty('risex', 'XAU', 'bot:spread-XAU'), 0.02);
  failRisexOrders = false;
  const retry = await s.exec.closePair({ asset: 'XAU', owner: 'bot:spread-XAU', first: 'txflow' });
  assert.equal(retry.status, 'hedged');
  near(s.fr.state.position, 0);
  assert.ok(s.fr.state.posted.at(-1).reduce_only);
});

test('a stale RISEx position after a close blocks the next opening before any order', async () => {
  const s = setup();
  const owner = 'bot:spread-XAU';
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner, first: 'txflow' });
  await s.exec.closePair({ asset: 'XAU', owner, first: 'txflow' });
  const realPositions = s.venues.risex.positions;
  s.venues.risex.positions = async () => new Map([['XAU', 0.02]]);
  const risexOrders = s.fr.state.posted.length;
  const txflowOrders = txOrders(s.fx).length;
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner, first: 'txflow' }),
    (e) => e.code === 'position_mismatch');
  assert.equal(s.fr.state.posted.length, risexOrders);
  assert.equal(txOrders(s.fx).length, txflowOrders);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
  s.venues.risex.positions = realPositions;
});

test('a stale RISEx snapshot after two good checks still blocks the next opening', async () => {
  const s = setup();
  const owner = 'bot:spread-XAU';
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner, first: 'txflow' });
  await s.exec.closePair({ asset: 'XAU', owner, first: 'txflow' });
  const realPositions = s.venues.risex.positions;
  let reads = 0;
  s.venues.risex.positions = async (...args) => ++reads === 3 ? new Map([['XAU', 0.02]]) : realPositions(...args);
  const risexOrders = s.fr.state.posted.length;
  const txflowOrders = txOrders(s.fx).length;
  const result = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner, first: 'txflow' });
  assert.equal(result.status, 'failed');
  assert.equal(s.fr.state.posted.length, risexOrders);
  assert.equal(txOrders(s.fx).length, txflowOrders);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

test('a position delta opposite to a new order is never recorded as its fill', async () => {
  const s = setup();
  let reads = 0;
  s.venues.risex.positions = async () => new Map([['XAU', reads++ === 0 ? 0 : -0.02]]);
  s.venues.risex.place = async () => ({ accepted: true });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:spread-XAU', first: 'txflow' }),
    /sentido contrario/);
  near(s.store.ownedQty('risex', 'XAU', 'bot:spread-XAU'), 0);
  near(s.store.ownedQty('txflow', 'XAU', 'bot:spread-XAU'), -0.02);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

test('RISEx portfolio movement without this order\'s trade-history fill stays unconfirmed', async () => {
  const s = setup();
  let reads = 0;
  s.venues.risex.positions = async () => new Map([['XAU', reads++ === 0 ? 0 : 0.02]]);
  s.venues.risex.place = async () => ({ accepted: true });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:spread-XAU', first: 'txflow' }),
    /fill incierto/);
  near(s.store.ownedQty('risex', 'XAU', 'bot:spread-XAU'), 0);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

test('RISEx trade-history indexing delay is retried before recording a real fill', async () => {
  const s = setup();
  const realOrderFills = s.venues.risex.orderFills.bind(s.venues.risex);
  let reads = 0;
  s.venues.risex.orderFills = async (...args) => ++reads < 3 ? { qty: 0, trades: 0 } : realOrderFills(...args);
  const result = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'bot:spread-XAU' });
  assert.equal(result.status, 'hedged');
  assert.ok(reads >= 3);
  near(s.store.ownedQty('risex', 'XAU', 'bot:spread-XAU'), 0.02);
});

test('first txflow: a limited close that misses stays open, quietly, with one single order', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  const sent = txOrders(s.fx).length;
  const posted = s.fr.state.posted.length;
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual', first: 'txflow', limitPx: 4000 }); // cerrar el corto: compra a 4000 o mejor
  assert.equal(r.status, 'incomplete');
  assert.equal(txOrders(s.fx).length, sent + 1);
  assert.equal(s.fr.state.posted.length, posted);
  assert.equal(ofKind(s.alerts, 'close_incomplete').length, 0);
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  assert.equal(s.store.openOps().length, 0);
});

test('first: an unknown venue is refused', async () => {
  const s = setup();
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'bybit' }), /first/);
});

test('resume after crash between legs with TxFlow first hedges on RISEx', async () => {
  const s = setup();
  const realOrder = s.venues.risex.place;
  s.venues.risex.place = async () => { throw new Error('boom local'); };
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' }).catch(() => {});
  s.venues.risex.place = realOrder;
  await s.exec.resume();
  const net = s.fx.state.position + s.fr.state.position;
  near(net, 0, 'cubierto o deshecho');
  assert.equal(s.store.openOps().length, 0);
});

test('first txflow with a limit: no TxFlow book read before the order (one queued request less on the critical path)', async () => {
  const s = setup({ fakes: makeFakes({ txflow: { bids: [[4046.75, 5], [4000, 10]] } }) });
  const books = () => s.fx.requests.filter((r) => r.body?.type === 'l2Book').length;
  const before = books();
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow', limitPx: 4046.7 });
  assert.equal(r.status, 'hedged');
  assert.equal(books(), before, 'the limit is the price; the book is not needed');
  const f = s.store.executorFillsOfOp(r.opId).find((x) => x.venue === 'txflow');
  near(f.px, 4046.7, 'executor price = the limit (the venue fill gives the real one)');
});

test('private stream hedges exact fills despite stale RISEx REST positions and unavailable history', async () => {
  const fakes = makeFakes();
  let s;
  const privateStream = {
    positions: () => new Map([[17, fakes.fr.state.position]]),
    orderFills: (_market, cloid) => {
      const rows = fakes.fr.state.trades.filter((t) => t.client_order_id === cloid);
      return { qty: rows.reduce((n, t) => n + Number(t.size), 0), trades: rows.length };
    },
    waitForChange: async (ms) => { s.clock.t += ms; },
  };
  s = setup({ fakes, privateStream, risexFetch: async (url, init) => {
    if (url.includes('/v1/portfolio/details') || url.includes('/v1/trade-history')) throw new Error('stale REST must not be used');
    return fakes.fr.fetchImpl(url, init);
  } });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  near(r.filled.risex, 0.02);
  near(r.filled.txflow, -0.02);
  assert.equal(s.store.openOps().length, 0);
  s.store.close();
});

test('a silent private stream cannot turn a real RISEx REST fill into no_fill', async () => {
  const fakes = makeFakes();
  let s;
  const privateStream = {
    positions: () => new Map(), // snapshot [] received before order; no updates arrive
    orderFills: () => ({ qty: 0, trades: 0 }), // covered cache, but stale for this order
    waitForChange: async (ms) => { s.clock.t += ms; },
  };
  s = setup({ fakes, privateStream });
  const result = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(result.status, 'hedged');
  near(result.filled.risex, 0.02);
  near(result.filled.txflow, -0.02);
  assert.ok(fakes.fr.requests.some((r) => r.url.includes('/v1/portfolio/details')), 'measurement used fresh REST positions');
  assert.ok(fakes.fr.requests.some((r) => r.url.includes('/v1/trade-history')), 'attribution used fresh REST trade history');
  assert.equal(s.store.openOps().length, 0);
  s.store.close();
});

test('unavailable RISEx REST leaves the order pending instead of declaring no_fill', async () => {
  const fakes = makeFakes();
  let s;
  const privateStream = {
    positions: () => new Map(),
    orderFills: () => ({ qty: 0, trades: 0 }),
    waitForChange: async (ms) => { s.clock.t += ms; },
  };
  const risexFetch = (url, init) => {
    if (String(url).includes('/v1/portfolio/details') || String(url).includes('/v1/trade-history')) throw new Error('REST unavailable');
    return fakes.fr.fetchImpl(url, init);
  };
  s = setup({ fakes, privateStream, risexFetch });
  await assert.rejects(s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' }));
  const [op] = s.store.openOps();
  assert.ok(op, 'uncertain operation stays open');
  assert.equal(op.step, 'leg_a_sent');
  assert.ok(JSON.parse(op.detail).pending, 'pending order remains persisted');
  assert.notEqual(op.step, 'no_fill');
  assert.equal(s.store.executorFillsOfOp(op.id).length, 0);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
  s.store.close();
});

test('recovery measures a pending RISEx fill from REST when the stream still has its pre-order snapshot', async () => {
  const fakes = makeFakes();
  let s;
  const privateStream = {
    positions: () => new Map(),
    orderFills: () => ({ qty: 0, trades: 0 }),
    waitForChange: async (ms) => { s.clock.t += ms; },
  };
  s = setup({ fakes, privateStream });
  await s.venues.risex.place({ asset: 'XAU', side: 'buy', size: 0.02, limitPx: 4051, tif: 'Ioc', clientId: '123' });
  const opId = 'pending-after-crash';
  s.store.createOp({ id: opId, kind: 'leg', owner: 'manual', asset: 'XAU', plan: { venue: 'risex', side: 'buy', size: 0.02 } });
  const state = {
    opId, kind: 'leg', asset: 'XAU', owner: 'manual', plan: { venue: 'risex', side: 'buy', size: 0.02 },
    before: { risex: 0, txflow: 0 }, fillSeq: s.store.fillSeq('XAU'), rec: { risex: 0, txflow: 0 },
    attempts: { risex: 1, txflow: 0 }, px: { risex: 4051 }, phase: 'leg_a_sent', pending: {
      venue: 'risex', side: 'buy', size: 0.02, clientId: '123', sentTs: s.clock.t, confirm: true,
    }, aRung: -1,
  };
  s.store.updateOp(opId, { status: 'running', step: 'leg_a_sent', detail: JSON.stringify(state) });
  await s.exec.resume();
  assert.equal(s.store.openOps().length, 0, JSON.stringify({ open: s.store.openOps(), alerts: s.alerts }));
  assert.equal(s.store.recentOps(10).find((op) => op.id === opId).status, 'done');
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.ok(fakes.fr.requests.some((r) => r.url.includes('/v1/portfolio/details')));
  assert.ok(fakes.fr.requests.some((r) => r.url.includes('/v1/trade-history')));
  s.store.close();
});

test('event wakes do not mistake closely spaced partial fills for a settled IOC', async () => {
  const s = setup();
  let reads = 0;
  s.venues.risex.positions = async () => new Map([['XAU', reads++ === 0 ? 0 : s.clock.t < 1_793_206_589_668 ? 0.01 : 0.02]]);
  s.venues.risex.orderFills = async () => ({ qty: s.clock.t < 1_793_206_589_668 ? 0.01 : 0.02, trades: 1 });
  s.venues.risex.place = async () => ({ accepted: true });
  s.venues.risex.waitForPositionChange = async () => { s.clock.t += 50; };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  near(r.filled.risex, 0.02);
  near(r.filled.txflow, -0.02);
  s.store.close();
});

// ---- tiempos por pata y nonce de RISEx por adelantado ----
const countPrepares = (s) => {
  const calls = { n: 0 };
  const real = s.venues.risex.prepareOrder;
  s.venues.risex.prepareOrder = () => { calls.n++; return real(); };
  return calls;
};

test('first txflow: precarga el nonce de RISEx una vez, y la cobertura de RISEx lo usa; los tiempos de cada pata quedan en op_orders', async () => {
  const s = setup({ fakes: makeFakes({ txflow: { bids: [[4046.75, 0.012], [4000, 10]] } }) });
  const prepares = countPrepares(s);
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow', limitPx: 4046.7 });
  assert.equal(r.status, 'hedged');
  assert.equal(prepares.n, 1);
  const tx = s.store.ordersSince('txflow', 0)[0];
  const rx = s.store.ordersSince('risex', 0)[0];
  for (const o of [tx, rx]) {
    assert.ok(Number.isFinite(o.post_ms) && o.post_ms >= 0, `post_ms ${o.post_ms}`);
    assert.ok(Number.isFinite(o.done_ts));
  }
  assert.ok(Number.isFinite(tx.queue_ms) && Number.isFinite(tx.sign_ms));
  assert.ok(Number.isFinite(rx.permit_ms) && Number.isFinite(rx.queue_ms));
  assert.equal(rx.nonce_pre, 1); // la orden de cobertura usó la lectura adelantada
  assert.equal(tx.nonce_pre, null);
});

test('prepareOrder solo se llama cuando la pata A es TxFlow y la B es RISEx', async () => {
  // RISEx primero: nada que adelantar
  const a = setup();
  const pa = countPrepares(a);
  await a.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(pa.n, 0);
  assert.equal(a.store.ordersSince('risex', 0)[0].nonce_pre, 0); // sin precarga: lectura propia, y queda anotado
  // una pata suelta de TxFlow no tiene pata siguiente
  const b = setup();
  const pb = countPrepares(b);
  await b.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.005, tif: 'Ioc', limitPx: 4060, owner: 'manual' });
  assert.equal(pb.n, 0);
  // una pata suelta de RISEx tampoco
  const c = setup();
  const pc = countPrepares(c);
  await c.exec.placeLeg({ asset: 'XAU', venue: 'risex', side: 'buy', size: 0.005, tif: 'Ioc', limitPx: 4060, owner: 'manual' });
  assert.equal(pc.n, 0);
});

test('first txflow: closePair también adelanta el nonce (A = TxFlow, B = RISEx)', async () => {
  const s = setup();
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  const prepares = countPrepares(s);
  const r = await s.exec.closePair({ asset: 'XAU', owner: 'manual', first: 'txflow' });
  assert.equal(r.status, 'hedged');
  assert.ok(prepares.n >= 1);
});

test('una precarga que falla (sincrónicamente o no) no cambia el resultado de la operación', async () => {
  const s = setup();
  s.venues.risex.prepareOrder = () => { throw new Error('boom'); };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  // y con la lectura del nonce caída de verdad: el permiso lee como siempre (la caída es de la precarga solo)
  const t = setup();
  const realFetch = t.fr.fetchImpl;
  let failed = 0;
  const flaky = setup({ fakes: t.fakes, risexFetch: async (url, init) => {
    if (String(url).includes('/v1/nonce-state/') && failed === 0) { failed++; throw new TypeError('fetch failed'); }
    return realFetch(url, init);
  } });
  const r2 = await flaky.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  assert.equal(r2.status, 'hedged');
  assert.equal(failed, 1);
  assert.equal(flaky.store.ordersSince('risex', 0)[0].nonce_pre, 0);
});

test('si guardar los tiempos falla, la orden y su registro siguen igual', async () => {
  const s = setup();
  s.store.setOrderTimings = () => { throw new Error('disco lleno'); };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  assert.equal(r.status, 'hedged');
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
});

test('los tiempos de una orden rechazada por el venue se guardan igualmente (vienen en el error)', async () => {
  const s = setup({ fakes: makeFakes({ risex: { asks: [[9000, 10]] } }) });
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow' });
  const rows = s.store.ordersSince('risex', 0);
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((o) => o.done_ts !== null));
});

// ---- sombra del WebSocket privado de TxFlow: solo log, nunca cambia la operación ----
const shadowLines = (logs) => logs.filter((l) => l.startsWith('[txflow-ws] sombra'));
function fakeShadowTimers() {
  const pending = [];
  return { pending, setTimeout: (fn, ms) => { const t = { fn, ms, unrefd: false, unref() { this.unrefd = true; } }; pending.push(t); return t; } };
}

test('sombra TxFlow: con estado terminal escribe una línea coincide, sin temporizador', async () => {
  const logs = [], timers = fakeShadowTimers();
  const s = setup({ log: (m) => logs.push(m), shadowTimers: timers });
  const calls = [];
  s.venues.txflow.orderSeen = (cloid) => { calls.push(cloid); return { status: 'Filled', filled: 0.02, firstAt: s.clock.t, terminalAt: s.clock.t, origSz: 0.02, sz: 0 }; };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  const lines = shadowLines(logs);
  assert.equal(lines.length, 1, logs.join(' | '));
  assert.match(lines[0], /^\[txflow-ws\] sombra XAU sell 0\.02: REST midió 0\.02 a los \d+ ms; WS: estado=Filled lleno=0\.02 visto a los \d+ ms, terminal a los \d+ ms; coincide$/);
  assert.equal(timers.pending.length, 0);
  assert.equal(calls[0], clientIdFor('txflow', r.opId, 'b1'));
});

test('sombra TxFlow: sin terminal programa UNA comprobación diferida (unref) y marca DIFIERE', async () => {
  const logs = [], timers = fakeShadowTimers();
  const s = setup({ log: (m) => logs.push(m), shadowTimers: timers });
  let terminal = false;
  s.venues.txflow.orderSeen = () => (terminal ? { status: 'Filled', filled: 0.01, firstAt: s.clock.t, terminalAt: s.clock.t } : { status: 'Open', filled: null, firstAt: s.clock.t, terminalAt: null });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.equal(shadowLines(logs).length, 0, 'la operación no espera a la línea');
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].ms, 3000);
  assert.ok(timers.pending[0].unrefd);
  terminal = true;
  timers.pending[0].fn();
  const lines = shadowLines(logs);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /REST midió 0\.02 .*estado=Filled lleno=0\.01 .*DIFIERE$/);
});

test('sombra TxFlow: sin registro del WS dice sin dato', async () => {
  const logs = [], timers = fakeShadowTimers();
  const s = setup({ log: (m) => logs.push(m), shadowTimers: timers });
  s.venues.txflow.orderSeen = () => null;
  await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  timers.pending[0].fn();
  assert.match(shadowLines(logs)[0], /estado=sin dato lleno=\? visto a los \? ms, terminal a los \? ms; sin dato$/);
});

test('sombra TxFlow: un orderSeen que lanza no cambia el resultado de la operación', async () => {
  const logs = [];
  const base = setup();
  const rBase = await base.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  const s = setup({ log: (m) => logs.push(m), shadowTimers: fakeShadowTimers() });
  s.venues.txflow.orderSeen = () => { throw new Error('boom'); };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, rBase.status);
  assert.deepEqual(r.filled, rBase.filled);
  assert.equal(shadowLines(logs).length, 0);
  assert.equal(s.store.openOps().length, 0);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  // también si lanza solo en la comprobación diferida
  const timers = fakeShadowTimers();
  const s2 = setup({ shadowTimers: timers });
  let n = 0;
  s2.venues.txflow.orderSeen = () => { if (n++ > 0) throw new Error('boom'); return null; };
  const r2 = await s2.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r2.status, 'hedged');
  assert.doesNotThrow(() => timers.pending[0].fn());
});

test('sombra TxFlow: sin orderSeen no se escribe nada ni se crea ningún temporizador', async () => {
  const logs = [], timers = fakeShadowTimers();
  const s = setup({ log: (m) => logs.push(m), shadowTimers: timers });
  assert.equal(s.venues.txflow.orderSeen, undefined);
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.equal(shadowLines(logs).length, 0);
  assert.equal(timers.pending.length, 0);
});

test('el venue TxFlow expone orderSeen y waitForOrder solo con stream privado', async () => {
  const agent = newAgent();
  const mk = (privateStream) => createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: async () => { throw new Error('sin red'); }, privateStream });
  assert.equal(mk(null).orderSeen, undefined);
  const v = mk({ orderSeen: (c) => ({ c }) });
  assert.deepEqual(v.orderSeen('fs1'), { c: 'fs1' });
  assert.equal(mk(null).waitForOrder, undefined);
  assert.equal(await mk({ orderSeen: () => null, waitForOrder: async (c, ms) => ({ c, ms }) }).waitForOrder('fs2', 500).then((r) => r.ms), 500);
});

// ---- TxFlow acepta la IOC y la ejecuta mucho después (14-nov-2026: 57-83 s): el ejecutor espera su estado final ----
const histCalls = (fx) => fx.requests.filter((r) => r.url.endsWith('/info') && r.body.type === 'historicalOrders').length;
// Monta un setup en el que la próxima orden de TxFlow se acepta pero se ejecuta (o se cancela) `afterMs` después de salir.
function delayedSetup({ afterMs, outcome = 'fill', ...opts } = {}) {
  const hook = { fn: null };
  const s = setup({ ...opts, onSleep: (t) => hook.fn?.(t) });
  s.fx.state.holdNext = 1;
  let heldAt = null;
  hook.fn = (t) => {
    if (s.fx.state.held.length && heldAt === null) heldAt = t - 1;
    if (heldAt !== null && t - heldAt >= afterMs) { heldAt = null; s.fx.releaseHeld(outcome); }
  };
  return s;
}
const FIRST_TX = { asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual', first: 'txflow', limitPx: 4046.7 };

test('TxFlow settle (a): fill parcial con estado final por WS enseguida: ni espera ni historicalOrders', async () => {
  const logs = [];
  const s = setup({ fakes: makeFakes({ txflow: { bids: [[4046.75, 0.012], [4000, 10]] } }), log: (m) => logs.push(m) });
  s.venues.txflow.orderSeen = () => ({ status: 'Canceled', filled: 0.012, firstAt: s.clock.t, terminalAt: s.clock.t });
  const t0 = s.clock.t;
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged');
  near(s.fx.state.position, -0.012);
  assert.equal(histCalls(s.fx), 0);
  assert.ok(!logs.some((l) => l.includes('aún no confirma')), logs.join(' | '));
  assert.ok(s.clock.t - t0 < 20000);
});

test('TxFlow settle (b): la IOC de la pata A se ejecuta a los 60 s: se espera, se registra el fill tardío, se cubre y no sale otra orden', async () => {
  const logs = [], cleared = [];
  const s = delayedSetup({ afterMs: 60_000, log: (m) => logs.push(m), clearAlert: (k, key) => cleared.push([k, key]) });
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.equal(txOrders(s.fx).length, 1, 'durante la espera no sale ninguna otra orden de TxFlow');
  assert.equal(logs.filter((l) => l.includes('aún no confirma la orden')).length, 1);
  assert.match(logs.find((l) => l.includes('aún no confirma')), /^\[op\] TxFlow aún no confirma la orden fs[0-9a-f]{8}… de XAU \(sell 0\.02\): se espera a su estado final sin enviar nada más en XAU$/);
  assert.ok(histCalls(s.fx) >= 2);
  assert.equal(ofKind(s.alerts, 'txflow_order_pending').length, 1);
  assert.deepEqual(cleared, [['txflow_order_pending', 'XAU']]);
  assert.equal(ofKind(s.alerts, 'txflow_order_unknown').length, 0);
  assert.equal(s.store.openOps().length, 0);
});

test('TxFlow settle (c): la orden retrasada acaba Canceled: no_fill como siempre, sin cobertura', async () => {
  const s = delayedSetup({ afterMs: 60_000, outcome: 'cancel' });
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'failed');
  assert.equal(r.noFill, true);
  near(s.fx.state.position, 0);
  assert.equal(s.fr.state.posted.length, 0);
  assert.equal(txOrders(s.fx).length, 1);
  assert.equal(ofKind(s.alerts, 'leg_unhedged').length, 0);
  assert.equal(s.store.openOps().length, 0);
});

test('TxFlow settle (d): la cobertura en TxFlow se ejecuta a los 30 s: no sale una segunda IOC y acaba cubierta sin exceso', async () => {
  const s = delayedSetup({ afterMs: 30_000 });
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  assert.equal(txOrders(s.fx).length, 1, 'ninguna segunda IOC de cobertura durante la espera');
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
});

test('TxFlow settle (e): sin estado final dentro de txflowSettleMs: alerta roja, activo en pausa y la op termina', async () => {
  const s = setup({ txflowSettleMs: 20_000 });
  s.fx.state.holdNext = 1; // nunca se ejecuta ni se cancela
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'failed');
  assert.equal(ofKind(s.alerts, 'txflow_order_unknown').length, 1);
  assert.match(ofKind(s.alerts, 'txflow_order_unknown')[0].text, /TxFlow no dio el estado final de la orden fs[0-9a-f]{8}… \(sell 0\.02\) en 20 s/);
  assert.ok(s.store.pausedAssets().has('XAU'));
  assert.equal(ofKind(s.alerts, 'txflow_order_pending').length, 1);
  assert.equal(s.store.openOps().length, 0);
  assert.equal(txOrders(s.fx).length, 1);
  assert.equal(s.fr.state.posted.length, 0);
});

test('TxFlow settle (f): sin orderSeen se usa REST orderByCloid; con WS terminal no se llama a REST', async () => {
  const s = delayedSetup({ afterMs: 6000 });
  assert.equal(s.venues.txflow.orderSeen, undefined);
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  assert.ok(histCalls(s.fx) >= 1);
  near(s.fx.state.position, -0.02);
  // con WS: el estado final lo da el WebSocket y REST no se toca
  const w = delayedSetup({ afterMs: 5000 });
  w.venues.txflow.orderSeen = (cloid) => {
    const o = w.fx.state.orders.get(cloid);
    return o && o.status !== 'open' ? { status: o.status === 'filled' ? 'Filled' : 'Canceled', filled: o.filled, terminalAt: w.clock.t } : { status: 'Open', filled: 0, terminalAt: null };
  };
  const r2 = await w.exec.openPair(FIRST_TX);
  assert.equal(r2.status, 'hedged', JSON.stringify(r2));
  assert.equal(histCalls(w.fx), 0);
  near(w.fx.state.position, -0.02);
});

test('TxFlow settle (g): fill completo medido: no se consulta ningún estado', async () => {
  const s = setup();
  let seen = 0;
  s.venues.txflow.orderSeen = () => { seen += 1; return null; }; // solo la sombra la llama (una vez)
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.equal(histCalls(s.fx), 0);
  assert.equal(seen, 1);
  const f = setup();
  const r2 = await f.exec.openPair(FIRST_TX);
  assert.equal(r2.status, 'hedged');
  assert.equal(histCalls(f.fx), 0);
});

test('TxFlow settle: una respuesta pending (202) deja una línea de log y timings.pending', async () => {
  const logs = [];
  const s = setup({ log: (m) => logs.push(m) });
  s.fx.state.pendingNext = { afterReads: 2 };
  const r = await s.exec.openPair({ asset: 'XAU', size: 0.02, longVenue: 'risex', owner: 'manual' });
  assert.equal(r.status, 'hedged');
  assert.ok(logs.some((l) => /^\[op\] TxFlow aceptó la orden fs[0-9a-f]{8}… de XAU sin confirmar su ejecución \(pending\)$/.test(l)), logs.join(' | '));
  const placed = createTxflowVenue({ account: ACCOUNT, agentKey: s.agent.key, registry, fetchImpl: s.fx.fetchImpl, now: () => s.clock.t });
  s.fx.state.pendingNext = { afterReads: 2 };
  const res = await placed.place({ asset: 'XAU', side: 'sell', size: 0.02, limitPx: 4046.7, tif: 'Ioc', reduceOnly: false, clientId: 'fsprueba1' });
  assert.equal(res.timings.pending, true);
});

test('TxFlow settle (h): orderByCloid interpreta historicalOrders (forma real) y devuelve null si el cloid no está', async () => {
  const cloid = 'fs0c01d42a4a5d09d576f4f039c688a45ceea6165a';
  const row = (c, status, sz) => ({
    order: { coin: 'XAU', symbol: 'XAU-USDC', side: 'A', limitPx: '3824.93', sz, oid: 386010973727, timestamp: 1794755025744, isTrigger: false, reduceOnly: true, dir: 'Sell', orderType: 'Limit', origSz: '1.218', tif: 'IOC', cloid: c, avgFillPrice: '3834.97', status: status[0].toUpperCase() + status.slice(1), instrumentId: 51, fee: '1.99684970415' },
    status, statusTimestamp: 1794755025744,
  });
  const calls = [];
  const mk = (data) => createTxflowVenue({
    account: ACCOUNT, agentKey: newAgent().key, registry,
    fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ success: true, code: 0, data }) }; },
  });
  const v = mk({ data: [row('otro', 'canceled', '1.218'), row(cloid, 'filled', '0.000')] });
  const got = await v.orderByCloid('XAU', cloid, { urgent: true });
  assert.deepEqual(calls[0], { type: 'historicalOrders', user: ACCOUNT });
  assert.deepEqual(got, { status: 'filled', origSz: 1.218, sz: 0, filled: 1.218, avgFillPrice: 3834.97, statusTimestamp: 1794755025744 });
  assert.equal(await v.orderByCloid('XAU', 'no-existe'), null);
  // tolerante: la lista puede venir directamente en `data`
  assert.equal((await mk([row(cloid, 'open', '1.218')]).orderByCloid('XAU', cloid)).filled, 0);
  assert.equal(await mk(null).orderByCloid('XAU', cloid), null);
});

// ---- FS_TXFLOW_WS_FILLS: el WebSocket privado de TxFlow DETECTA el fill; REST lo verifica sin retrasar la cobertura ----
// Doble del WebSocket sobre el reloj falso: el estado final de cada orden llega `wsAfterMs` después de su primer contacto (el envío).
// wsFilled/wsStatus fuerzan lo que dice el WS (por defecto, lo que la orden hizo en el doble de TxFlow); wsSilent: nunca da estado final;
// wsDown: stream caído (waitForOrder vuelve enseguida sin novedad). restAfterMs: REST ve el fill (la orden se retiene y se suelta entonces).
const WS_STATUS = { filled: 'Filled', partialcanceled: 'PartialCanceled', canceled: 'Canceled' };
function wsSetup({ wsAfterMs = 700, wsFilled, wsStatus, wsSilent = false, wsDown = false, restAfterMs, restOutcome = 'fill', switchOn = true, ...opts } = {}) {
  const hook = { fn: null };
  // yieldSleep: cada espera cede ANTES de avanzar el reloj, así la verificación en paralelo no adelanta el reloj compartido a la cobertura
  wsSilent = wsSilent || wsDown;
  const s = setup({ ...opts, txflowWsFills: switchOn, yieldSleep: true, onSleep: (t) => hook.fn?.(t) });
  const t0 = new Map();
  const calls = { orderSeen: 0, waitForOrder: 0 };
  const touch = (cloid) => { if (!t0.has(cloid)) t0.set(cloid, s.clock.t); return t0.get(cloid); };
  const rec = (cloid) => {
    const start = touch(cloid);
    const o = s.fx.state.orders.get(cloid);
    if (!o || wsSilent || s.clock.t - start < wsAfterMs) {
      return o ? { status: 'Open', origSz: o.origSz, sz: o.origSz, filled: 0, firstAt: start, terminalAt: null, at: start, statusTimestamp: start } : null;
    }
    const filled = wsFilled ?? o.filled;
    const at = start + wsAfterMs;
    return { status: wsStatus ?? WS_STATUS[o.status] ?? (filled >= o.origSz - 1e-9 ? 'Filled' : (filled > 0 ? 'PartialCanceled' : 'Canceled')), origSz: o.origSz, sz: o.origSz - filled, filled, firstAt: start, terminalAt: at, at, statusTimestamp: at };
  };
  const txPlace = s.venues.txflow.place.bind(s.venues.txflow);
  s.venues.txflow.place = (o) => { touch(o.clientId); return txPlace(o); };
  const advance = (dt) => { s.clock.t += dt; hook.fn?.(s.clock.t); };
  s.venues.txflow.orderSeen = (cloid) => { calls.orderSeen += 1; return rec(cloid); };
  s.venues.txflow.waitForOrder = async (cloid, ms) => {
    calls.waitForOrder += 1;
    const start = touch(cloid);
    if (!wsDown) {
      const target = start + wsAfterMs;
      if (!wsSilent && s.clock.t < target && target - s.clock.t <= ms) advance(target - s.clock.t);
      else advance(ms);
    }
    return rec(cloid);
  };
  if (restAfterMs !== undefined) {
    s.fx.state.holdNext = 1;
    hook.fn = (t) => {
      const first = [...t0.values()][0];
      if (s.fx.state.held.length && first !== undefined && t - first >= restAfterMs) s.fx.releaseHeld(restOutcome);
    };
  }
  // cuándo sale la pata B (RISEx) y qué ve REST en ese momento
  const risexOrders = [];
  const place = s.venues.risex.place.bind(s.venues.risex);
  s.venues.risex.place = (o) => { risexOrders.push({ t: s.clock.t, txflowPos: s.fx.state.position, openOps: s.store.openOps().length }); return place(o); };
  return Object.assign(s, { t0, calls, risexOrders });
}
const firstTouch = (s) => [...s.t0.values()][0];

test('WS fills (a): la pata B sale con el WebSocket, antes de que REST vea el fill, y la op acaba hedged tras verificar', async () => {
  const logs = [];
  const s = wsSetup({ wsAfterMs: 700, wsFilled: 0.02, restAfterMs: 1100, log: (m) => logs.push(m) });
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  assert.equal(s.risexOrders.length, 1);
  const sentAt = firstTouch(s);
  const bAt = s.risexOrders[0].t - sentAt;
  // la cobertura sale al llegar el WS (700 ms) y REST aún no ve el fill: con REST habría salido a >= 1100 ms
  assert.equal(s.risexOrders[0].txflowPos, 0, 'REST aún no veía el fill cuando salió la pata B');
  assert.ok(bAt >= 700 && bAt < 1100, `la pata B salió a los ${bAt} ms`);
  assert.equal(s.risexOrders[0].openOps, 1, 'la op seguía abierta al salir B');
  near(s.fx.state.position, -0.02);
  near(s.fr.state.position, 0.02);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.02);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.02);
  assert.equal(ofKind(s.alerts, 'txflow_ws_mismatch').length, 0);
  assert.ok(logs.some((l) => l.startsWith('[txflow-ws] fill por WS XAU sell 0.02: lleno=0.02; REST lo verificó')), logs.join(' | '));
  assert.equal(s.store.openOps().length, 0);
  console.log(`  [info] pata B a los ${bAt} ms del envío; REST veía el fill a los 1100 ms (${1100 - bAt} ms antes)`);
});

test('WS fills (b): una IOC sin ejecutar (Canceled, 0) termina sin esperar los 4 s de REST', async () => {
  const noFill = { ...FIRST_TX, limitPx: 4060 }; // vender por encima del libro: la IOC no llega
  const on = wsSetup({ wsAfterMs: 700 });
  const t0 = on.clock.t;
  const r = await on.exec.openPair(noFill);
  const elapsed = on.clock.t - t0;
  assert.equal(r.status, 'failed');
  assert.equal(r.noFill, true);
  assert.ok(elapsed < 1500, `tardó ${elapsed} ms`);
  assert.equal(on.fr.state.posted.length, 0);
  assert.equal(ofKind(on.alerts, 'txflow_ws_mismatch').length, 0);
  assert.equal(on.store.openOps().length, 0);
  // apagado: la misma op espera la ventana entera de REST
  const off = wsSetup({ wsAfterMs: 700, switchOn: false });
  const u0 = off.clock.t;
  const r2 = await off.exec.openPair(noFill);
  assert.equal(r2.status, 'failed');
  assert.ok(off.clock.t - u0 >= 4000, `apagado tardó ${off.clock.t - u0} ms`);
  console.log(`  [info] IOC sin ejecutar: ${elapsed} ms con WS, ${off.clock.t - u0} ms sin él`);
});

test('WS fills (c): el WS dice lleno pero REST no cuadra: alerta roja, activo en pausa y rec corregido a REST antes de terminar', async () => {
  const logs = [];
  const s = wsSetup({ wsAfterMs: 700, wsFilled: 0.02, restAfterMs: 1e9, log: (m) => logs.push(m) }); // la orden retenida nunca se ejecuta
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(s.risexOrders.length, 1, 'la cobertura salió con lo que dijo el WS');
  assert.equal(ofKind(s.alerts, 'txflow_ws_mismatch').length, 1);
  assert.match(ofKind(s.alerts, 'txflow_ws_mismatch')[0].text, /WebSocket de TxFlow dio -0\.02 .*REST midió 0\./);
  assert.ok(s.store.pausedAssets().has('XAU'));
  assert.equal(r.filled.txflow, 0, 'rec corregido al valor de REST');
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0);
  assert.ok(logs.some((l) => l.includes('WS -0.02, REST 0')), logs.join(' | '));
  assert.equal(s.store.openOps().length, 0);
  assert.equal(severityEmoji('txflow_ws_mismatch'), '🔴');
});

test('WS fills (d): sin estado final por WS (silencio o stream caído) el resultado es el de hoy: REST + settleTxflow', async () => {
  const fill = { txflow: { bids: [[4046.75, 0.012], [4000, 10]] } }; // fill parcial: 0.012 de 0.02
  const run = async (opts) => {
    const s = wsSetup({ fakes: makeFakes(fill), ...opts });
    const r = await s.exec.openPair(FIRST_TX);
    return { s, r };
  };
  const today = await run({ switchOn: false, wsSilent: true });
  for (const mode of [{ wsSilent: true }, { wsDown: true }]) {
    const { s, r } = await run({ switchOn: true, ...mode });
    assert.equal(r.status, today.r.status);
    assert.deepEqual(r.filled, today.r.filled);
    near(s.fx.state.position, today.s.fx.state.position);
    near(s.fr.state.position, today.s.fr.state.position);
    assert.equal(histCalls(s.fx), histCalls(today.s.fx));
    assert.equal(ofKind(s.alerts, 'txflow_ws_mismatch').length, 0);
    assert.ok(s.calls.waitForOrder >= 1);
  }
  assert.equal(today.r.status, 'hedged');
  near(today.s.fx.state.position, -0.012);
  assert.ok(histCalls(today.s.fx) >= 1, 'settleTxflow consultó REST');
});

test('WS fills (e): sin el interruptor no se usa waitForOrder y la pata B sale cuando REST ve el fill', async () => {
  const s = wsSetup({ wsAfterMs: 700, wsFilled: 0.02, restAfterMs: 1100, switchOn: false });
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  assert.equal(s.calls.waitForOrder, 0);
  assert.ok(s.risexOrders[0].t - firstTouch(s) >= 1100);
  assert.equal(s.risexOrders[0].txflowPos, -0.02);
  // con interruptor pero un venue sin waitForOrder (doble antiguo): tampoco
  const old = wsSetup({ restAfterMs: 1100 });
  old.venues.txflow.waitForOrder = undefined;
  const r2 = await old.exec.openPair(FIRST_TX);
  assert.equal(r2.status, 'hedged');
  assert.ok(old.risexOrders[0].t - firstTouch(old) >= 1100);
});

test('WS fills (f): la op no se da por terminada antes de que acabe la verificación por REST', async () => {
  const s = wsSetup({ wsAfterMs: 700, wsFilled: 0.02, restAfterMs: 3500 });
  const finals = [];
  const details = [];
  const orig = s.store.updateOp.bind(s.store);
  s.store.updateOp = (id, p) => {
    if (p.detail) details.push(p.detail);
    if (p.status && p.status !== 'running') finals.push({ t: s.clock.t, status: p.status });
    return orig(id, p);
  };
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged');
  assert.equal(finals.length, 1);
  const sentAt = firstTouch(s);
  assert.ok(s.risexOrders[0].t - sentAt < 1100, 'B salió pronto');
  assert.ok(finals[0].t - sentAt >= 3500, `la op se cerró a los ${finals[0].t - sentAt} ms: antes de que REST viera el fill`);
  assert.equal(finals[0].status, 'done');
  assert.ok(details.length > 0 && details.every((d) => !d.includes('verifs')), 'las verificaciones no van al detalle persistido');
});

test('WS fills: cierre con la pata A en TxFlow, placeLeg suelto, y todo cuadra con REST', async () => {
  const s = wsSetup({ wsAfterMs: 300 });
  const o = await s.exec.openPair(FIRST_TX);
  assert.equal(o.status, 'hedged', JSON.stringify(o));
  const c = await s.exec.closePair({ asset: 'XAU', owner: 'manual', first: 'txflow' });
  assert.equal(c.status, 'hedged', JSON.stringify(c));
  near(s.fx.state.position, 0);
  near(s.fr.state.position, 0);
  assert.equal(ofKind(s.alerts, 'txflow_ws_mismatch').length, 0);
  assert.equal(s.store.openOps().length, 0);
  const l = await s.exec.placeLeg({ asset: 'XAU', venue: 'txflow', side: 'sell', size: 0.01, limitPx: 4046.7, owner: 'manual' });
  assert.equal(l.status, 'done');
  near(l.filled, -0.01);
  near(s.fx.state.position, -0.01);
  assert.ok(s.calls.waitForOrder >= 3, 'las tres órdenes de TxFlow pasaron por el WS');
});

test('WS fills (g): con el WebSocket mudo la cobertura sale en cuanto REST ve el fill, sin esperar los 4 s del WS', { timeout: 10_000 }, async () => {
  // el WS no dice nada y su espera solo vence cuando el reloj (que avanzan las esperas de REST) pasa su plazo
  const waiters = [];
  const s = setup({
    txflowWsFills: true, yieldSleep: true,
    onSleep: (t) => { for (const w of [...waiters]) if (t >= w.until) { waiters.splice(waiters.indexOf(w), 1); w.r(null); } },
  });
  s.venues.txflow.orderSeen = () => null;
  s.venues.txflow.waitForOrder = (cloid, ms) => new Promise((r) => waiters.push({ until: s.clock.t + ms, r }));
  const risexAt = [];
  const place = s.venues.risex.place.bind(s.venues.risex);
  s.venues.risex.place = (o) => { risexAt.push(s.clock.t); return place(o); };
  const t0 = s.clock.t;
  const r = await s.exec.openPair(FIRST_TX);
  assert.equal(r.status, 'hedged', JSON.stringify(r));
  assert.equal(risexAt.length, 1);
  assert.ok(risexAt[0] - t0 < 1000, `la pata B salió a los ${risexAt[0] - t0} ms`);
  assert.equal(s.store.openOps().length, 0);
});
