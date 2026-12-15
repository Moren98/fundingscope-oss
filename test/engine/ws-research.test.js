import test from 'node:test';
import assert from 'node:assert/strict';
import { sweep, createWsResearch } from '../../server/engine/ws-research.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);
function fixture(options = {}, version = 2) {
  const research = createWsResearch({ halfBps: [3], latenciesMs: [0], windowMs: 10_000, warmupMs: 2000,
    maxWidthBps: 10, feesBps: { risex: 3, txflow: 4 }, ...options });
  let seq = 0;
  research.ingest({ type: 'meta', version, assets: ['TEST'], usd: 1000 });
  const book = (px, size = 1000) => ({ bid: px - 0.01, ask: px + 0.01, generation: 1,
    levels: { bids: [{ px: px - 0.01, sz: size }], asks: [{ px: px + 0.01, sz: size }] } });
  const row = (ts, delta = 0, more = {}) => ({ type: 'book', asset: 'TEST', seq: ++seq, ts, changedVenue: 'risex', usd: 1000,
    risex: book(100 + delta), txflow: book(100), ...more });
  const push = (ts, delta, more) => { const r = row(ts, delta, more); research.ingest(r); return r; };
  const warm = () => { for (let t = 0; t <= 3000; t += 500) push(t, 0); };
  const end = (extra = {}) => { research.ingest({ type: 'end', rows: seq, dropped: 0, ...extra }); return research.report(); };
  return { research, row, push, warm, end, book };
}

test('sweep uses a fixed base quantity, validates ordering and never extrapolates thin depth', () => {
  near(sweep([{ px: 100, sz: 1 }, { px: 110, sz: 1 }], 1.5, false), 155 / 1.5);
  near(sweep([{ px: 100, sz: 1 }, { px: 90, sz: 1 }], 2, true), 95);
  assert.equal(sweep([{ px: 100, sz: 1 }], 2, false), null);
  assert.equal(sweep([{ px: 100, sz: -1 }], 1, false), null);
  assert.equal(sweep([null], 1, false), null);
  assert.equal(sweep([{ px: 100, sz: 1 }, { px: 90, sz: 2 }], 2, false), null);
});

test('a closed long/short cycle uses common quantity and actual prices for all four fees', () => {
  const f = fixture(); f.warm();
  f.push(3500, -0.1); f.push(4000, 0.1);
  const report = f.end(), model = report.assets[0].simulations[0];
  assert.equal(model.closedCycles, 1);
  const qty = 1000 / 99.95;
  near(model.grossUsd, qty * ((100.09 - 99.91) - (100.01 - 99.99)));
  near(model.feesUsd, qty * ((99.91 + 100.09) * 3 + (99.99 + 100.01) * 4) / 1e4);
  near(model.netClosedUsd, model.grossUsd - model.feesUsd);
  assert.equal(report.assets[0].sampleStatus, 'short_sample');
});

test('a closed short/long cycle has the correct PnL sign', () => {
  const f = fixture(); f.warm(); f.push(3500, 0.1); f.push(4000, -0.1);
  const m = f.end().assets[0].simulations[0];
  assert.equal(m.closedCycles, 1); assert.ok(m.grossUsd > 0);
});

test('causal warmup prevents trading early and event bursts do not manufacture history', () => {
  const f = fixture();
  for (let t = 0; t < 2000; t++) f.push(t, t % 2 ? 0.1 : -0.1);
  const r = f.end().assets[0];
  assert.equal(r.centerReadyObservations, 0);
  assert.equal(r.simulations[0].closedCycles, 0);
});

test('latency does not use future data or fill at the end of the file', () => {
  const f = fixture({ latenciesMs: [1000] }); f.warm(); f.push(3500, -0.1);
  const m = f.end().assets[0].simulations[0];
  assert.equal(m.closedCycles, 0); assert.equal(m.pendingAtEnd, true);
  assert.equal(m.entryFeesOnCensoredUsd, 0);
});

test('a signal that disappears during latency is missed', () => {
  const f = fixture({ latenciesMs: [1000] }); f.warm(); f.push(3500, -0.1); f.push(4500, 0);
  const m = f.end().assets[0].simulations[0];
  assert.equal(m.missed, 1); assert.equal(m.censoredCycles, 0);
});

test('insufficient captured depth never becomes a zero-cost fill', () => {
  const f = fixture(); f.warm(); f.push(3500, -0.1, { risex: f.book(99.9, 0.01) });
  const m = f.end().assets[0].simulations[0];
  assert.ok(m.insufficientDepth > 0); assert.equal(m.closedCycles, 0); assert.equal(m.censoredCycles, 0);
});

test('gaps and changed socket generations censor a live position instead of inventing its exit', () => {
  for (const gapType of ['explicit', 'timeout', 'generation']) {
    const f = fixture(); f.warm(); f.push(3500, -0.1);
    if (gapType === 'explicit') f.research.ingest({ type: 'gap', asset: 'TEST', ts: 3600 });
    f.push(gapType === 'timeout' ? 6500 : 4000, 0.1, gapType === 'generation' ? { risex: { ...f.book(100.1), generation: 2 } } : {});
    const m = f.end().assets[0].simulations[0];
    assert.equal(m.closedCycles, 0, gapType); assert.ok(m.censoredCycles >= 1); assert.ok(m.entryFeesOnCensoredUsd > 0);
  }
});

test('observed mover attribution excludes both-moving and mismatched notifications', () => {
  const f = fixture(); f.push(0, 0); f.push(1000, 0.1);
  f.push(2000, 0.2, { txflow: f.book(100.05) });
  f.push(2500, 0.3, { txflow: f.book(100.05), changedVenue: 'txflow' });
  const observed = f.end().assets[0].observedJumps;
  assert.equal(observed.risex, 1); assert.equal(observed.ambiguous, 2); assert.equal(observed.risexShare, 1);
});

test('half-reversion times exclude censored excursions and never cross gaps', () => {
  const f = fixture(); f.push(0, 0); f.push(1000, 0.1); f.push(1500, 0.04);
  f.push(2000, 0.2); f.research.ingest({ type: 'gap', asset: 'TEST', ts: 2200 }); f.push(2500, 0);
  const r = f.end().assets[0].halfReversion;
  assert.equal(r.reverted, 1); assert.equal(r.medianMsRoundedUp100, 500); assert.equal(r.censored, 1);
});

test('legacy or incomplete captures do not get fabricated simulation results', () => {
  const old = fixture({}, 1); old.warm();
  assert.equal(old.end().assets[0].simulations, null);
  const incomplete = fixture(); incomplete.warm();
  assert.equal(incomplete.research.report().quality.complete, false);
  assert.equal(incomplete.research.report().assets[0].simulations, null);
});

test('discarded writes, sequence holes, or invalid rows invalidate performance output', () => {
  const dropped = fixture(); dropped.warm(); assert.equal(dropped.end({ dropped: 1 }).assets[0].simulations, null);
  const hole = fixture(); hole.push(0, 0); const row = hole.row(1000, 0); row.seq += 1; hole.research.ingest(row);
  assert.equal(hole.end().assets[0].simulations, null);
  const invalid = fixture(); invalid.push(0, 0); invalid.push(1000, 0, { usd: 9000 });
  assert.equal(invalid.end().quality.invalidRows, 1);
});

test('research validates grid, costs and duplicate capture headers', () => {
  assert.throws(() => createWsResearch({ feesBps: {} }));
  assert.throws(() => createWsResearch({ latenciesMs: [-1] }));
  assert.throws(() => createWsResearch({ halfBps: [] }));
  const f = fixture(); assert.throws(() => f.research.ingest({ type: 'meta', version: 2, assets: ['TEST'] }));
});

test('latency rejects an adverse executable price even when the band signal persists', () => {
  const f = fixture({ latenciesMs: [1000], toleranceBps: 1 }); f.warm();
  f.push(3500, -0.1);
  f.push(4500, 0, { risex: f.book(100), txflow: f.book(100.1) });
  const m = f.end().assets[0].simulations[0];
  assert.equal(m.missed, 1); assert.equal(m.censoredCycles, 0);
});

test('a contradictory footer disables simulations and data after the footer is refused', () => {
  const f = fixture(); f.warm();
  const r = f.end({ rows: 9999 });
  assert.equal(r.quality.footerMatches, false);
  assert.equal(r.assets[0].simulations, null);
  assert.throws(() => f.research.ingest({ type: 'gap', asset: 'TEST' }), /end marker/);
});

test('rotated segments retain trailing history but cannot bridge positions or hide an invalid segment', () => {
  const f = fixture(); f.warm(); f.push(3500, -0.1); f.end();
  f.research.ingest({ type: 'meta', version: 2, assets: ['TEST'], usd: 1000 });
  f.research.ingest({ ...f.row(4000, 0.1), seq: 1 });
  f.research.ingest({ type: 'end', rows: 1, dropped: 0 });
  const report = f.research.report();
  assert.equal(report.quality.segments.length, 2); assert.equal(report.quality.usableForSimulation, true);
  assert.ok(report.assets[0].centerReadyObservations > 0);
  assert.equal(report.assets[0].simulations[0].closedCycles, 0);
  assert.ok(report.assets[0].simulations[0].censoredCycles >= 1);
  const bad = fixture(); bad.warm(); bad.end({ dropped: 1 });
  bad.research.ingest({ type: 'meta', version: 2, assets: ['TEST'], usd: 1000 });
  bad.research.ingest({ ...bad.row(4000), seq: 1 }); bad.research.ingest({ type: 'end', rows: 1, dropped: 0 });
  assert.equal(bad.research.report().quality.usableForSimulation, false);
});

test('segments reject overlap and incompatible assets/notional', () => {
  const f = fixture(); f.warm(); f.end({ endedAt: 4000 });
  assert.throws(() => f.research.ingest({ type: 'meta', version: 2, assets: ['TEST'], usd: 2000 }), /Incompatible/);
  assert.throws(() => f.research.ingest({ type: 'meta', version: 2, assets: ['TEST'], usd: 1000, startedAt: 3500 }), /Overlapping/);
});

test('the selected scenario is frozen from exploration and is unaffected by validation outcomes', () => {
  const run = (activeValidation) => {
    const f = fixture({ validationAfterMs: 80000, windowMs: 100000 }); f.warm();
    for (let t = 3500; t <= 65000; t += 500) f.push(t, 0);
    for (let i = 0; i < 5; i++) { f.push(65500 + i * 1000, -0.1); f.push(66000 + i * 1000, 0.1); }
    for (let t = 70500; t < 80000; t += 500) f.push(t, 0);
    // A provisional report before the chronological boundary must never claim a frozen choice.
    assert.equal(f.research.report().assets[0].frozenSelection, null);
    f.push(80000, 0);
    for (let t = 80500; t <= 84000; t += 500) f.push(t, activeValidation ? t % 1000 ? -0.1 : 0.1 : 0);
    return f.end().assets[0];
  };
  const trading = run(true), quiet = run(false);
  assert.deepEqual(trading.frozenSelection, { halfBps: 3, latencyMs: 0 });
  assert.deepEqual(trading.frozenSelection, quiet.frozenSelection);
  assert.deepEqual(trading.trainingSimulations, quiet.trainingSimulations);
  assert.ok(trading.validationSimulations[0].closedCycles > quiet.validationSimulations[0].closedCycles);
});

test('an exploration position cannot turn into a completed validation cycle', () => {
  const f = fixture({ validationAfterMs: 5000 }); f.warm();
  f.push(4500, -0.1); f.push(5000, 0.1);
  const a = f.end().assets[0];
  assert.equal(a.trainingSimulations[0].closedCycles, 0);
  assert.equal(a.trainingSimulations[0].censoredCycles, 1);
  assert.equal(a.validationSimulations[0].closedCycles, 0);
  assert.equal(a.frozenSelection, null);
});
