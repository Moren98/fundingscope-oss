import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createCollector } from '../../server/engine/collector.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const D = 24 * 3600 * 1000;

function setup(opts = {}) {
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, bids: [[4048.8, 5]], asks: [[4048.9, 5]] });
  const fx = createFakeTxflow({ agentAddress: agent.address, bids: [[4049.2, 5]], asks: [[4049.4, 5]] });
  const clock = { t: 1_793_206_589_468 };
  const now = () => clock.t;
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const store = openStore(':memory:');
  const alerts = [];
  const cleared = [];
  const col = createCollector({
    venues, store, assets: () => ['XAU'], now, sleep: async (ms) => { clock.t += ms; },
    alert: (kind, key, text) => alerts.push({ kind, key, text }),
    clearAlert: (kind, key) => cleared.push({ kind, key }),
    ...opts,
  });
  return { col, store, fr, fx, clock, alerts, cleared };
}

test('spread math on a known book', async () => {
  const s = setup();
  await s.col.tick();
  const rows = s.store.spreadsSince('XAU', 0);
  assert.equal(rows.length, 1);
  assert.ok(Math.abs(rows[0].buyRisexPct - 0.00741) < 1e-5, String(rows[0].buyRisexPct));
  assert.ok(Math.abs(rows[0].sellRisexPct - -0.01482) < 1e-5, String(rows[0].sellRisexPct));
  assert.equal(rows[0].risexBid, 4048.8);
  assert.equal(rows[0].txflowAsk, 4049.4);
  assert.equal(rows[0].ts, s.clock.t);
  assert.equal(s.col.fresh('XAU'), true);
});

test('paused assets sample every 5 s and require a successful new book after resuming', async () => {
  let paused = true;
  const s = setup({ paused: () => paused });
  await s.col.tick();
  assert.equal(s.store.spreadsSince('XAU', 0).length, 1);
  assert.equal(s.col.fresh('XAU'), false);
  for (let i = 1; i < 5; i++) {
    s.clock.t += 1000;
    await s.col.tick();
  }
  assert.equal(s.store.spreadsSince('XAU', 0).length, 1);
  s.clock.t += 1000;
  await s.col.tick();
  assert.equal(s.store.spreadsSince('XAU', 0).length, 2);
  paused = false;
  assert.equal(s.col.fresh('XAU'), false, 'the paused book cannot authorize trading after unpause');
  s.fx.state.httpStatusNext = 503;
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), false, 'a failed resume read must remain stale');
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), true);
  assert.equal(s.store.spreadsSince('XAU', 0).length, 3);
});

test('a crossed resume book does not refresh freshness or clear the pause gate', async () => {
  let paused = false;
  const s = setup({ paused: () => paused });
  await s.col.tick(); // healthy sample at t0
  const originalTs = s.col.latest('XAU').ts;
  paused = true;
  assert.equal(s.col.fresh('XAU'), false);
  paused = false;
  s.clock.t += 1000;
  s.fx.state.bids = [[4050, 5]];
  s.fx.state.asks = [[4049, 5]]; // crossed book must not count as a successful sample
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), false);
  assert.equal(s.col.latest('XAU').ts, originalTs);
  s.fx.state.bids = [[4049.2, 5]];
  s.fx.state.asks = [[4049.4, 5]];
  s.clock.t += 1000;
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), true);
  assert.equal(s.col.latest('XAU').ts, s.clock.t);
});

test('stale book flags and alerts once, re-arms on recovery', async () => {
  const s = setup({ staleMs: 10_000 });
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), true);
  s.fx.state.httpStatusNext = 503; // one failure is not stale yet
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), true);
  assert.equal(s.store.spreadsSince('XAU', 0).length, 1, 'no row on a failed tick');
  s.clock.t += 11_000;
  s.fx.state.bids = []; // empty book: also a failure
  await s.col.tick();
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), false);
  assert.equal(s.store.spreadsSince('XAU', 0).length, 1);
  const stale = s.alerts.filter((a) => a.kind === 'collector_stale' && a.key === 'XAU');
  assert.equal(stale.length, 1, 'alerts once');
  assert.match(stale[0].text, /XAU/);
  s.fx.state.bids = [[4049.2, 5]];
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), true);
  assert.deepEqual(s.cleared.at(-1), { kind: 'collector_stale', key: 'XAU' });
});

test('one venue down does not throw and never writes a row', async () => {
  const s = setup();
  s.fr.state.httpStatusNext = 503;
  await s.col.tick();
  assert.equal(s.store.spreadsSince('XAU', 0).length, 0);
  assert.equal(s.col.fresh('XAU'), false);
});

test('rows older than 7 days are pruned, at most once per hour', async () => {
  const s = setup();
  const row = { asset: 'XAU', buyRisexPct: 0, sellRisexPct: 0, risexBid: 1, risexAsk: 2, txflowBid: 3, txflowAsk: 4 };
  s.store.insertSpread({ ...row, ts: s.clock.t - 8 * D });
  s.store.insertSpread({ ...row, ts: s.clock.t - 6 * D });
  await s.col.tick();
  assert.equal(s.store.spreadsSince('XAU', 0).length, 2); // the 8-day row is gone; the 6-day row and the new one remain
  assert.ok(s.store.spreadsSince('XAU', 0).every((r) => r.ts >= s.clock.t - 7 * D));
  s.store.insertSpread({ ...row, ts: s.clock.t - 9 * D });
  s.clock.t += 60_000;
  await s.col.tick();
  assert.ok(s.store.spreadsSince('XAU', 0).some((r) => r.ts === s.clock.t - 60_000 - 9 * D), 'not pruned again within the hour');
  s.clock.t += 3600_000;
  await s.col.tick();
  assert.ok(s.store.spreadsSince('XAU', 0).every((r) => r.ts >= s.clock.t - 7 * D));
});

test('start/stop never overlap loops', async () => {
  let active = 0, maxActive = 0, ticks = 0;
  const s = setup();
  const col = createCollector({
    venues: {
      risex: { book: async (a) => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setImmediate(r)); active--; ticks++; return { bid: 1, ask: 2 }; } },
      txflow: { book: async () => ({ bid: 1, ask: 2 }) },
    },
    store: s.store, assets: () => ['XAU'], alert() {}, now: () => 1, sleep: () => new Promise((r) => setImmediate(r)),
  });
  col.start(); col.start();
  col.stop(); col.start();
  // wait for several ticks instead of a fixed 30 ms: under a loaded full-suite run 30 ms was sometimes < 2 ticks
  for (const end = Date.now() + 2000; ticks < 3 && Date.now() < end;) await new Promise((r) => setTimeout(r, 5));
  col.stop();
  assert.equal(maxActive, 1);
  assert.ok(ticks > 1);
});

const bookOf = (bid, ask) => ({ bid, ask });
const mk = (venues, extra = {}) => {
  const store = openStore(':memory:');
  const alerts = [];
  const col = createCollector({ venues, store, assets: () => ['XAU'], alert: (kind, key, text) => alerts.push({ kind, key, text }), now: () => 1_000_000, sleep: () => new Promise((r) => setImmediate(r)), ...extra });
  return { col, store, alerts };
};

test('tick never rejects when assets() throws; the loop keeps running', async () => {
  let calls = 0;
  const s = mk({ risex: { book: async () => bookOf(1, 2) }, txflow: { book: async () => bookOf(1, 2) } }, {
    assets: () => { calls++; throw new Error('boom'); },
  });
  await s.col.tick();
  assert.ok(s.alerts.some((a) => a.kind === 'collector_error' && /boom/.test(a.text)));
  s.col.start();
  await new Promise((r) => setTimeout(r, 30));
  s.col.stop();
  assert.ok(calls > 2, `loop kept running (${calls})`);
});

test('a synchronous throw in book() is captured and stale logic still runs', async () => {
  let t = 1_000_000;
  const s = mk({ risex: { book: () => { throw new Error('sync'); } }, txflow: { book: async () => bookOf(1, 2) } }, { now: () => t });
  await s.col.tick();
  assert.equal(s.store.spreadsSince('XAU', 0).length, 0);
  t += 11_000;
  await s.col.tick();
  assert.equal(s.col.fresh('XAU'), false);
  assert.equal(s.alerts.filter((a) => a.kind === 'collector_stale').length, 1);
});

test('non-finite or zero prices skip the row', async () => {
  for (const bad of [0, NaN, Infinity, -1, undefined]) {
    const s = mk({ risex: { book: async () => bookOf(bad, 2) }, txflow: { book: async () => bookOf(1, 2) } });
    await s.col.tick();
    assert.equal(s.store.spreadsSince('XAU', 0).length, 0, String(bad));
    assert.equal(s.col.fresh('XAU'), false);
  }
});

test('prune boundary: exactly 7 days old is kept, older is deleted', async () => {
  const s = mk({ risex: { book: async () => bookOf(1, 2) }, txflow: { book: async () => bookOf(1, 2) } }, { now: () => 10 * D });
  const row = { asset: 'XAU', buyRisexPct: 0, sellRisexPct: 0, risexBid: 1, risexAsk: 2, txflowBid: 3, txflowAsk: 4 };
  s.store.insertSpread({ ...row, ts: 3 * D - 1 });
  s.store.insertSpread({ ...row, ts: 3 * D });
  await s.col.tick();
  const ts = s.store.spreadsSince('XAU', 0).map((r) => r.ts);
  assert.ok(!ts.includes(3 * D - 1));
  assert.ok(ts.includes(3 * D));
});

test('idempotency keys older than 7 days are pruned together with the spreads (hourly), recent ones are kept', async () => {
  const s = setup();
  s.store.seenIdempotencyKey('old', s.clock.t - 8 * D);
  s.store.seenIdempotencyKey('new', s.clock.t - 1 * D);
  await s.col.tick();
  assert.equal(s.store.seenIdempotencyKey('old', s.clock.t), false, 'the old key was pruned (seen again = fresh)');
  assert.equal(s.store.seenIdempotencyKey('new', s.clock.t), true, 'the recent key is still remembered');
});

test('collector: the assets of a tick are read in parallel, not one after another', async () => {
  const store = openStore(':memory:');
  let inFlight = 0;
  let peak = 0;
  const slowBook = async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;
    return { bid: 100, ask: 100.1 };
  };
  const venues = { risex: { book: slowBook }, txflow: { book: slowBook } };
  const col = createCollector({ venues, store, assets: () => ['XAU', 'SOL', 'XRP'], alert: () => {}, clearAlert: () => {} });
  await col.tick();
  assert.equal(peak, 6, 'three assets × two venues at once');
  for (const a of ['XAU', 'SOL', 'XRP']) assert.ok(store.lastSpread(a), a);
});

const liveBook = (bid, ask) => ({ bid, ask, source: 'ws', levels: { bids: [{ px: bid, sz: 10 }], asks: [{ px: ask, sz: 10 }] } });
test('stream events update live prices and depth without REST or extra historical samples', async () => {
  let books = { risex: liveBook(100, 101), txflow: liveBook(102, 103) };
  const s = setup({ liveBooks: () => books });
  assert.equal(s.col.update('XAU'), true);
  assert.equal(s.fr.requests.length + s.fx.requests.length, 0);
  assert.equal(s.store.spreadsSince('XAU', 0).length, 0);
  assert.equal(s.col.latest('XAU').risexBid, 100);
  assert.equal(s.col.depth('XAU').ts, s.col.latest('XAU').ts);
  assert.equal(s.col.fresh('XAU'), true);
  books = { risex: liveBook(104, 105), txflow: liveBook(102, 103) };
  s.clock.t += 1; s.col.update('XAU');
  assert.equal(s.col.latest('XAU').risexBid, 104);
  assert.equal(s.col.depth('XAU').risex.bids[0].px, 104);
  assert.equal(s.store.spreadsSince('XAU', 0).length, 0);
  books = null;
  assert.equal(s.col.fresh('XAU'), false, 'a disconnected/stale peer invalidates live freshness immediately');
  assert.equal(s.col.update('XAU'), false);
});

test('a REST request in flight cannot overwrite a newer event', async () => {
  let release;
  const old = liveBook(1, 2);
  const store = openStore(':memory:');
  const books = { risex: liveBook(100, 101), txflow: liveBook(102, 103) };
  const col = createCollector({ store, assets: () => ['XAU'], now: () => 1000, alert() {}, liveBooks: () => books,
    venues: { risex: { book: () => new Promise((r) => { release = r; }) }, txflow: { book: async () => old } } });
  const pending = col.tick();
  await new Promise(setImmediate);
  col.update('XAU');
  release(old); await pending;
  assert.equal(col.latest('XAU').risexBid, 100);
  assert.equal(col.depth('XAU').risex.bids[0].px, 100);
  store.close();
});

test('events respect pause, resume, followed assets and malformed books', () => {
  let paused = true;
  let books = { risex: liveBook(100, 101), txflow: liveBook(102, 103) };
  const s = setup({ paused: () => paused, liveBooks: () => books });
  assert.equal(s.col.update('XAU'), false);
  paused = false;
  assert.equal(s.col.fresh('XAU'), false);
  assert.equal(s.col.update('OTHER'), false);
  books.risex = liveBook(101, 100);
  assert.equal(s.col.update('XAU'), false);
  books.risex = liveBook(100, 101);
  assert.equal(s.col.update('XAU'), true);
  assert.equal(s.col.fresh('XAU'), true);
});

test('risexWs: la fila en memoria dice si el libro de RISEx era WebSocket y no se persiste', async () => {
  const restBook = (bid, ask) => ({ bid, ask });
  const wsBook = (bid, ask) => ({ bid, ask, source: 'ws', levels: { bids: [{ px: bid, sz: 10 }], asks: [{ px: ask, sz: 10 }] } });
  let risex = restBook(100, 101);
  const store = openStore(':memory:');
  const col = createCollector({ store, assets: () => ['XAU'], now: () => 1000, alert() {}, venues: { risex: { book: async () => risex }, txflow: { book: async () => restBook(102, 103) } } });
  await col.tick();
  assert.equal(col.latest('XAU').risexWs, false);
  risex = wsBook(100, 101);
  await col.tick();
  assert.equal(col.latest('XAU').risexWs, true);
  for (const r of store.spreadsSince('XAU', 0)) assert.equal('risexWs' in r, false);
  store.close();
  // un evento del stream (los libros en vivo no llevan `source`) cuenta como WebSocket
  const s = setup({ liveBooks: () => ({ risex: { bid: 100, ask: 101 }, txflow: { bid: 102, ask: 103 } }) });
  assert.equal(s.col.update('XAU'), true);
  assert.equal(s.col.latest('XAU').risexWs, true);
});

// ---- escritura de las filas de un tick en una sola transacción ----
function stubSetup({ assets = ['XAU', 'BTC'], store }) {
  const clock = { t: 1_793_206_589_468 };
  const book = (px) => async () => ({ bid: px, ask: px + 0.1, bidSz: 1, askSz: 1, ts: clock.t });
  const venues = { risex: { book: book(100) }, txflow: { book: book(100.2) } };
  const alerts = [];
  const col = createCollector({ venues, store, assets: () => assets, now: () => clock.t, sleep: async () => {}, alert: (kind, key, text) => alerts.push({ kind, key, text }) });
  return { col, alerts, clock };
}

test('las filas de un tick se escriben juntas al final del tick; la fila en memoria se actualiza al instante', async () => {
  const calls = [];
  let col;
  const store = {
    insertSpreads: (rows) => calls.push(rows.map((r) => r.asset)),
    insertSpread: () => assert.fail('con insertSpreads no se escribe fila a fila'),
    pruneSpreads: () => {}, pruneIdempotency: () => {},
  };
  const s = stubSetup({ store });
  col = s.col;
  const p = col.tick();
  await p;
  assert.deepEqual(calls.length, 1); // una sola escritura por tick
  assert.deepEqual([...calls[0]].sort(), ['BTC', 'XAU']);
  assert.ok(col.latest('XAU') && col.latest('BTC')); // y la fila en memoria está
  await col.tick();
  assert.equal(calls.length, 2);
});

test('la fila en memoria ya está cuando todavía no se ha escrito nada en disco', async () => {
  let latestAtWrite = null;
  let col;
  const store = {
    insertSpreads: () => { latestAtWrite = { xau: col.latest('XAU'), btc: col.latest('BTC') }; },
    pruneSpreads: () => {}, pruneIdempotency: () => {},
  };
  ({ col } = stubSetup({ store }));
  await col.tick();
  assert.ok(latestAtWrite.xau && latestAtWrite.btc);
});

test('con un store sin insertSpreads (los falsos de los tests) se cae al método antiguo, fila a fila', async () => {
  const rows = [];
  const store = { insertSpread: (r) => rows.push(r.asset), pruneSpreads: () => {}, pruneIdempotency: () => {} };
  const s = stubSetup({ store });
  await s.col.tick();
  assert.deepEqual(rows.sort(), ['BTC', 'XAU']);
});

test('si falla la escritura agrupada se reintenta fila a fila: avisa del activo que falla y no pierde las de los demás', async () => {
  const saved = [];
  const store = {
    insertSpreads: () => { throw new Error('lote roto'); },
    insertSpread: (r) => { if (r.asset === 'BTC') throw new Error('fila mala'); saved.push(r.asset); },
    pruneSpreads: () => {}, pruneIdempotency: () => {},
  };
  const s = stubSetup({ store, assets: ['XAU', 'BTC', 'ETH'] });
  await s.col.tick();
  assert.deepEqual(saved.sort(), ['ETH', 'XAU']);
  const errs = s.alerts.filter((a) => a.kind === 'collector_error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].key, 'BTC');
  assert.match(errs[0].text, /fila mala/);
  // el tick siguiente no arrastra filas viejas
  saved.length = 0;
  await s.col.tick();
  assert.deepEqual(saved.sort(), ['ETH', 'XAU']);
});

test('con el store real los spreads de un tick quedan guardados (una transacción)', async () => {
  const store = openStore(':memory:');
  const s = stubSetup({ store });
  await s.col.tick();
  assert.equal(store.spreadsSince('XAU', 0).length, 1);
  assert.equal(store.spreadsSince('BTC', 0).length, 1);
});
