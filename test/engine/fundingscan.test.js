import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createFundingScanner, aprOf } from '../../server/engine/fundingscan.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function setup({ risex = {}, txflow = {}, scan = {} } = {}) {
  const clock = { t: 1_793_206_000_000 };
  const now = () => clock.t;
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, now, fundingRate: 0.000051737142453908, ...risex });
  const fx = createFakeTxflow({ agentAddress: agent.address, now, fundingPct: 0.00125, ...txflow });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const store = openStore(':memory:');
  const scanner = createFundingScanner({ venues, store, assets: () => ['XAU'], now, ...scan });
  return { clock, fr, fx, venues, store, scanner };
}

test('aprOf: a rate per interval annualised in %: 1 h interval x 8760', () => {
  assert.ok(Math.abs(aprOf(0.0000125, HOUR) - 10.95) < 1e-9);
  assert.ok(Math.abs(aprOf(-0.0000125, HOUR) + 10.95) < 1e-9);
  assert.ok(Math.abs(aprOf(0.0001, 8 * HOUR) - 10.95) < 1e-9); // same APR with an 8 h interval
  assert.ok(Number.isNaN(aprOf(0.1, 0)));
});

test('a scan stores one row per asset and venue: rate, interval, APR and the next payment time; the real shapes of both venues', async () => {
  const s = setup();
  await s.scanner.tick();
  const rx = s.store.lastFundingRate('XAU', 'risex');
  const tx = s.store.lastFundingRate('XAU', 'txflow');
  assert.equal(rx.ts, s.clock.t);
  assert.equal(rx.intervalMs, HOUR);
  assert.ok(Math.abs(rx.rate - 0.000051737142453908) < 1e-15);
  assert.ok(Math.abs(rx.apr - 0.000051737142453908 * 8760 * 100) < 1e-9);
  assert.equal(rx.nextTs, 1793206800000); // next_funding_time (ns) of /v1/markets in ms
  assert.ok(Math.abs(tx.rate - 0.0000125) < 1e-12); // activeAssetCtx funding is a PERCENT: 0.00125 % = 0.0000125
  assert.ok(Math.abs(tx.apr - 10.95) < 1e-9);
  assert.equal(tx.nextTs, 1793206800000 + HOUR); // prevFundingTime + interval of the double
});

test('RISEx is read with a single /v1/markets call per scan (shared cache) however many assets; TxFlow once per asset', async () => {
  const s = setup();
  const before = s.fr.requests.filter((r) => /\/v1\/markets/.test(r.url)).length;
  await s.scanner.tick();
  assert.equal(s.fr.requests.filter((r) => /\/v1\/markets/.test(r.url)).length - before, 1);
  assert.equal(s.fx.requests.filter((r) => JSON.stringify(r.body ?? '').includes('activeAssetCtx')).length, 1);
});

test('one venue failing does not stop the other; the last good read time per venue is kept (for "funding unreadable")', async () => {
  const s = setup();
  await s.scanner.tick();
  const t0 = s.clock.t;
  s.clock.t += 5 * 60_000;
  s.fx.state.httpStatusNext = 503;
  await s.scanner.tick();
  assert.equal(s.store.lastFundingRate('XAU', 'risex').ts, s.clock.t);
  assert.equal(s.store.lastFundingRate('XAU', 'txflow').ts, t0);
  assert.equal(s.scanner.lastOk('XAU', 'risex'), s.clock.t);
  assert.equal(s.scanner.lastOk('XAU', 'txflow'), t0);
  assert.equal(s.scanner.lastOk('XAU', 'nope'), null);
});

test('averages over a window: mean APR of the samples, and the number of samples; old rows are pruned beyond 30 days', async () => {
  const s = setup();
  for (let i = 0; i < 10; i++) {
    s.store.insertFundingRate({ asset: 'XAU', venue: 'risex', ts: s.clock.t - i * HOUR, rate: 0.00001 * (i + 1), intervalMs: HOUR, apr: 0.00001 * (i + 1) * 8760 * 100, nextTs: null });
  }
  const a = s.store.fundingAvg('XAU', 'risex', s.clock.t - 4.5 * HOUR); // i = 0..4 -> rates 1..5 e-5
  assert.equal(a.n, 5);
  assert.ok(Math.abs(a.apr - 0.00003 * 8760 * 100) < 1e-9);
  assert.equal(s.store.fundingAvg('XAU', 'txflow', 0).n, 0);
  assert.ok(Number.isNaN(s.store.fundingAvg('XAU', 'txflow', 0).apr));
  s.store.insertFundingRate({ asset: 'XAU', venue: 'risex', ts: s.clock.t - 40 * DAY, rate: 1, intervalMs: HOUR, apr: 1, nextTs: null });
  s.store.pruneFundingRates(s.clock.t - 30 * DAY);
  assert.equal(s.store.fundingAvg('XAU', 'risex', 0).n, 10);
});

test('the scanner prunes old rows hourly, and tick never throws (both venues down)', async () => {
  const s = setup();
  s.store.insertFundingRate({ asset: 'XAU', venue: 'risex', ts: s.clock.t - 31 * DAY, rate: 1, intervalMs: HOUR, apr: 1, nextTs: null });
  s.fx.state.httpStatusNext = 503;
  await s.scanner.tick();
  assert.equal(s.store.fundingAvg('XAU', 'risex', 0).n, 1); // only the fresh RISEx row remains
  s.fr.state.httpStatusNext = 503;
  s.clock.t += 5 * 60_000;
  await assert.doesNotReject(s.scanner.tick());
});

test('stop() cuts a scan in flight between assets and wakes the pause between them: engine shutdown does not wait for a whole universe pass', async () => {
  const scanned = [];
  const venue = (name) => ({ funding: async (asset) => { scanned.push(`${name}:${asset}`); return { rate: 0.00001, intervalMs: HOUR, nextTs: null }; } });
  const scanner = createFundingScanner({
    venues: { risex: venue('risex'), txflow: venue('txflow') }, store: openStore(':memory:'),
    assets: () => ['A', 'B', 'C', 'D'], gapMs: 60_000, // real timers: without stop() this pass would take 4 minutes
  });
  const t0 = Date.now();
  const pass = scanner.tick();
  await new Promise((r) => setTimeout(r, 50)); // the first asset is read and the scan is sitting in its pause
  scanner.stop();
  await pass;
  assert.ok(Date.now() - t0 < 2000, `the scan took ${Date.now() - t0} ms to stop`);
  assert.deepEqual(scanned.sort(), ['risex:A', 'txflow:A']);
  // a later tick (the loop may call it once more while stopping) does nothing
  await scanner.tick();
  assert.equal(scanned.length, 2);
});
