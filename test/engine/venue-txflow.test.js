import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRegistry } from '../../server/engine/assets.js';
import { createTxflowVenue, paced } from '../../server/engine/venues/txflow.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createFakeTxflow, newAgent } from './fakes.js';
import { signTxflowEnvelopeWithKey } from '../../server/execution/submitter.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';

function setup(fakeOpts = {}) {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address, ...fakeOpts });
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fake.fetchImpl, now: () => 1793206589468 });
  return { venue, fake, agent };
}
const exchangeReqs = (fake) => fake.requests.filter((r) => r.url.endsWith('/exchange'));

test('place sends keys in node order with cloid', async () => {
  const { venue, fake } = setup();
  const r = await venue.place({ asset: 'XAU', side: 'buy', size: 0.1234, limitPx: 4050.123, tif: 'Ioc', reduceOnly: false, clientId: 'fs-abc123' });
  const { timings, ...reply } = r;
  assert.deepEqual(reply, { accepted: true });
  assert.ok(['signMs', 'queueMs', 'postMs'].every((k) => Number.isFinite(timings[k]))); // los tiempos viajan aparte
  const order = exchangeReqs(fake)[0].body.action.orders[0];
  assert.deepEqual(Object.keys(order), ['a', 'b', 'p', 's', 'r', 't', 'c', 'm']);
  assert.deepEqual(order, { a: 51, b: true, p: '4050.13', s: '0.123', r: false, t: { limit: { tif: 'Ioc' } }, c: 'fs-abc123', m: 'cross' });
  assert.deepEqual(Object.keys(exchangeReqs(fake)[0].body.action), ['type', 'grouping', 'orders']);
  assert.equal(fake.state.position, 0.123); // filled against the configured ask book
});

test('place sell rounds price down and omits c without clientId', async () => {
  const { venue, fake } = setup({ position: 0.2 });
  await venue.place({ asset: 'XAU', side: 'sell', size: 0.1, limitPx: 4046.759, tif: 'Ioc', reduceOnly: true });
  const order = exchangeReqs(fake)[0].body.action.orders[0];
  assert.deepEqual(Object.keys(order), ['a', 'b', 'p', 's', 'r', 't', 'm']);
  assert.equal(order.p, '4046.75');
  assert.equal(order.r, true);
  assert.equal(fake.state.position, 0.1);
});

test('place rejects bad cloids locally', async () => {
  const { venue, fake } = setup();
  const base = { asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false };
  await assert.rejects(venue.place({ ...base, clientId: '0xabc' }), /cloid/);
  await assert.rejects(venue.place({ ...base, clientId: 'x'.repeat(65) }), /cloid/);
  assert.equal(exchangeReqs(fake).length, 0);
});

test('positions parse szi by numeric asset', async () => {
  const { venue } = setup({ position: -0.1, entryPx: 4046.5 });
  const pos = await venue.positions();
  assert.ok(pos instanceof Map);
  assert.equal(pos.get('XAU'), -0.1);
  // fixture also holds WLD (asset "26", szi -23); WLD is not in this registry subset only if absent from RISEx
  for (const [asset, q] of pos) assert.equal(typeof q, 'number', asset);
});

test('positions matches by asset index, not coin name', async () => {
  const { venue, fake } = setup({ position: 0.5 });
  const orig = fake.fetchImpl;
  const patched = async (url, init) => {
    const res = await orig(url, init);
    const body = await res.json();
    if (body.data?.assetPositions) body.data.assetPositions[0].position.coin = 'SOMETHING-ELSE';
    return { ok: true, status: 200, json: async () => body };
  };
  const v = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: patched });
  assert.equal((await v.positions()).get('XAU'), 0.5);
  void venue;
});

test('account returns equity, maintenance and positions', async () => {
  const { venue } = setup({ position: -0.1, entryPx: 4046.5, accountValue: 2602.997002, maintenance: 1.5 });
  const a = await venue.account();
  assert.equal(a.accountValue, 2602.997002);
  assert.equal(a.maintenanceUsed, 1.5);
  const xau = a.positions.find((p) => p.asset === 'XAU');
  assert.deepEqual(xau, { asset: 'XAU', qty: -0.1, entryPx: 4046.5, liquidationPx: 3700.1234, markPx: 4046.75 });
});

test('node rejection surfaces message and code', async () => {
  const { venue, fake } = setup();
  fake.state.rejectNext = { code: 27002, response: 'You must approve at least one builder to trade' };
  await assert.rejects(
    venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false }),
    (e) => e instanceof VenueError && e.venue === 'txflow' && e.code === 27002 && e.kind === 'rejected' && /approve at least one builder/.test(e.message),
  );
  fake.state.rejectNext = { code: 20002, message: 'Authorization failed: nope' };
  await assert.rejects(
    venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false }),
    (e) => e instanceof VenueError && e.code === 20002 && /Authorization failed/.test(e.message),
  );
});

test('error status objects inside statuses are rejections', async () => {
  const { venue, fake } = setup();
  fake.state.statusesNext = [{ error: 'Insufficient margin' }];
  await assert.rejects(
    venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false }),
    (e) => e instanceof VenueError && e.kind === 'rejected' && /Insufficient margin/.test(e.message),
  );
});

test('wrong agent key is rejected by the signature check', async () => {
  const { fake } = setup();
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: fake.fetchImpl });
  await assert.rejects(
    venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false }),
    (e) => e instanceof VenueError && e.code === 20002,
  );
});

test('http 429/503 and network errors are unavailable', async () => {
  const { venue, fake } = setup();
  for (const s of [429, 503]) {
    fake.state.httpStatusNext = s;
    await assert.rejects(
      venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false }),
      (e) => e instanceof VenueError && e.kind === 'unavailable',
    );
  }
  const down = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.book('XAU'), (e) => e instanceof VenueError && e.kind === 'unavailable');
});

test('book uses string coin', async () => {
  const { venue, fake } = setup({ bids: [[4046.75, 10.457]], asks: [[4047.41, 3.691]] });
  const b = await venue.book('XAU');
  assert.deepEqual(b, { bid: 4046.75, ask: 4047.41, bidSz: 10.457, askSz: 3.691, ts: 1793206589468, levels: { bids: [{ px: 4046.75, sz: 10.457 }], asks: [{ px: 4047.41, sz: 3.691 }] } });
  const req = fake.requests.find((r) => r.body.type === 'l2Book');
  assert.strictEqual(req.body.coin, '51');
});

test('book parses the captured l2Book fixture', async () => {
  const fx = load('txflow-l2book.json');
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx }) });
  const b = await venue.book('XAU');
  assert.equal(b.bid, Number(fx.data.levels[0][0].px));
  assert.equal(b.ask, Number(fx.data.levels[1][0].px));
  assert.ok(b.bid < b.ask);
});

test('setLeverage action passes the fake schema check', async () => {
  const { venue, fake } = setup();
  await venue.setLeverage('XAU', 10);
  assert.deepEqual(exchangeReqs(fake)[0].body.action, { type: 'updateLeverage', asset: 51, leverage: 10, marginMode: 'cross' });
  assert.deepEqual(fake.state.leverage, { leverage: 10, marginMode: 'cross' });
  await venue.setLeverage('XAU', 5, false);
  assert.equal(exchangeReqs(fake)[1].body.action.marginMode, 'isolated');
});

test('cancelAll lists open orders for the asset then cancels by oid', async () => {
  const { venue, fake } = setup({ openOrders: [
    { asset: 51, oid: 7, state: 'Open' }, { asset: 51, oid: 8, state: 'Open' }, { asset: 26, oid: 9, state: 'Open' },
  ] });
  const r = await venue.cancelAll('XAU');
  assert.equal(r.cancelled, 2);
  assert.deepEqual(exchangeReqs(fake)[0].body.action, { type: 'cancel', cancels: [{ a: 51, o: 7 }, { a: 51, o: 8 }] });
  const list = fake.requests.find((q) => q.body.type === 'frontendOpenOrders');
  assert.deepEqual([list.body.user, list.body.asset], [ACCOUNT, '51']);
  assert.deepEqual(fake.state.openOrders.map((o) => o.oid), [9]);
  assert.deepEqual(await venue.cancelAll('XAU'), { cancelled: 0 });
  assert.equal(exchangeReqs(fake).length, 1);
});

test('no request ever targets rpc.txflow.com', async () => {
  const { venue, fake } = setup();
  await venue.book('XAU');
  await venue.positions();
  await venue.account();
  await venue.setLeverage('XAU', 10);
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.1, limitPx: 4050, tif: 'Ioc', reduceOnly: false });
  await venue.cancelAll('XAU');
  assert.ok(fake.requests.length >= 6);
  for (const r of fake.requests) {
    assert.equal(new URL(r.url).hostname, 'api.txflow.com');
    assert.ok(!r.url.includes('rpc.txflow.com'));
  }
});

test('unknown asset throws', async () => {
  const { venue } = setup();
  await assert.rejects(venue.book('NOPE'), /unknown asset/i);
});

// Post a hand-built (correctly signed) order straight to the fake, bypassing place() rounding.
async function rawOrder(fake, agent, patch) {
  const order = { a: 51, b: true, p: '4048.87', s: '0.013', r: false, t: { limit: { tif: 'Ioc' } }, m: 'cross', ...patch };
  const env = await signTxflowEnvelopeWithKey(agent.key, 'mainnet', { type: 'order', grouping: 'na', orders: [order] }, 1793206589468);
  const res = await fake.fetchImpl('https://api.txflow.com/exchange', {
    method: 'POST', headers: { 'x-api-version': '2026-08-16' }, body: JSON.stringify(env),
  });
  return res.json();
}

test('fake rejects off-tick price, over-precise size and non-positive size', async () => {
  const { fake, agent } = setup();
  const off = await rawOrder(fake, agent, { p: '4048.873' });
  assert.equal(off.status, 'err');
  assert.match(off.message, /tick/);
  const prec = await rawOrder(fake, agent, { s: '0.0137' });
  assert.equal(prec.status, 'err');
  assert.match(prec.message, /decimals/);
  assert.equal((await rawOrder(fake, agent, { s: '0' })).status, 'err');
  assert.equal((await rawOrder(fake, agent, { s: '0.000' })).status, 'err');
  assert.equal((await rawOrder(fake, agent, {})).status, 'ok');
});

test('place rounds odd inputs so the strict fake accepts them', async () => {
  const { venue, fake } = setup();
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.0137, limitPx: 4048.8731, tif: 'Ioc', reduceOnly: false });
  const o = exchangeReqs(fake)[0].body.action.orders[0];
  assert.equal(o.s, '0.013'); // down
  assert.equal(o.p, '4048.88'); // buy rounds up to the tick
  await venue.place({ asset: 'XAU', side: 'sell', size: 0.0137, limitPx: 4048.8731, tif: 'Ioc', reduceOnly: false });
  assert.equal(exchangeReqs(fake)[1].body.action.orders[0].p, '4048.87'); // sell rounds down
});

test('account throws unavailable when accountValue or maintenance is missing', async () => {
  const mk = (mutate) => {
    const fx = load('txflow-clearinghouse.json');
    mutate(fx.data);
    return createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx }) });
  };
  const bad = (e) => e instanceof VenueError && e.kind === 'unavailable' && e.venue === 'txflow';
  await assert.rejects(mk((d) => { delete d.crossMaintenanceMarginUsed; }).account(), bad);
  await assert.rejects(mk((d) => { delete d.marginSummary; delete d.crossMarginSummary; }).account(), bad);
  await assert.rejects(mk((d) => { d.marginSummary.accountValue = 'abc'; }).account(), bad);
});

test('account maps absent liquidationPx / entryPx to null, not 0', async () => {
  const fx = load('txflow-clearinghouse.json');
  delete fx.data.assetPositions[0].position.liquidationPx;
  fx.data.assetPositions[0].position.entryPx = null;
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: async () => ({ ok: true, status: 200, json: async () => fx }) });
  const xau = (await venue.account()).positions.find((p) => p.asset === 'XAU');
  assert.strictEqual(xau.liquidationPx, null);
  assert.strictEqual(xau.entryPx, null);
  assert.equal(xau.markPx, 4046.75);
});

// ---- final review fixes ----

test('orders send confirm "executed" in the body, outside the signed action; other actions do not', async () => {
  const { venue, fake } = setup();
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false, clientId: 'fs-c1' });
  const [req] = exchangeReqs(fake);
  assert.deepEqual(Object.keys(req.body), ['action', 'signature', 'nonce', 'vaultAddress', 'signatureChainId', 'confirm']);
  assert.equal(req.body.confirm, 'executed');
  assert.ok(!('confirm' in req.body.action)); // the fake verified the signature over the action alone
  await venue.setLeverage('XAU', 5, true);
  assert.ok(!('confirm' in exchangeReqs(fake)[1].body));
});

test('a 202 pending reply is accepted-but-unknown and its fill lands later', async () => {
  const { venue, fake } = setup();
  fake.state.pendingNext = { afterReads: 1 };
  const r = await venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false, clientId: 'fs-c2' });
  const { timings, ...reply } = r;
  assert.deepEqual(reply, { accepted: true, pending: true });
  assert.ok(Number.isFinite(timings.postMs));
  assert.equal((await venue.positions()).get('XAU'), undefined);
  assert.equal((await venue.positions()).get('XAU'), 0.01);
});

test('a TxFlow request timeout is unavailable', async () => {
  const down = createTxflowVenue({ account: ACCOUNT, agentKey: newAgent().key, registry, fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } });
  await assert.rejects(down.book('XAU'), (e) => e instanceof VenueError && e.kind === 'unavailable');
  await assert.rejects(down.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false }), (e) => e instanceof VenueError && e.kind === 'unavailable');
});

// Live finding 2026-10-28: concurrent reads from the engine (collector, watchdog, reconcile, mini app, executor
// measurement) got HTTP 429 from api.txflow.com although serial reads at 4/s pass. Requests are paced per venue.
test('requests are paced: concurrent calls start at least minGapMs apart', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address });
  const starts = [];
  const fetchImpl = (url, init) => { starts.push(Date.now()); return fake.fetchImpl(url, init); };
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl, minGapMs: 40 });
  await Promise.all([venue.book('XAU'), venue.positions(), venue.account(), venue.book('XAU')]);
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i += 1) assert.ok(starts[i] - starts[i - 1] >= 38, `gap ${starts[i] - starts[i - 1]} ms`);
});

test('a read that gets 429 is retried once after a pause; a second 429 surfaces as unavailable', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address });
  let tooMany = 1;
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/info') && tooMany > 0) { tooMany -= 1; return new Response(JSON.stringify({ success: false, code: 10000, message: "rate limited" }), { status: 429 }); }
    return fake.fetchImpl(url, init);
  };
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl, retry429Ms: 5 });
  assert.ok((await venue.positions()) instanceof Map);
  tooMany = 2;
  await assert.rejects(venue.positions(), (e) => e instanceof VenueError && e.kind === 'unavailable');
});

test('an order that gets 429 is never retried (it did not execute; the executor decides)', async () => {
  const agent = newAgent();
  let exchangeCalls = 0;
  const fake = createFakeTxflow({ agentAddress: agent.address });
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/exchange')) { exchangeCalls += 1; return new Response(JSON.stringify({ status: 'err', response: 'Too many requests' }), { status: 429 }); }
    return fake.fetchImpl(url, init);
  };
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl, retry429Ms: 5 });
  await assert.rejects(venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false }), (e) => e.kind === 'unavailable');
  assert.equal(exchangeCalls, 1);
});

// ---- userFundings (documented in docs.txflow.com/api/info/userFundings; the live 403 of the older guesses is kept as a fixture) ----
test('fundingPage reads POST /info userFundings (offset / limit, newest first) and reports hasMore; a 403 "not allowed" is an unavailable endpoint, not a crash', async () => {
  const { venue, fake } = setup();
  const row = (i) => ({ time: 1_793_700_000_000 - i * 3_600_000, coin: 'XAU', usdc: '0.0123', szi: '-0.01', fundingRate: '0.00125', amount: '0.0123' });
  fake.state.fundingRows = Array.from({ length: 5 }, (_, i) => row(i));
  const p1 = await venue.fundingPage(0, 2);
  assert.equal(p1.rows.length, 2);
  assert.equal(p1.hasMore, true);
  const p3 = await venue.fundingPage(4, 2);
  assert.equal(p3.rows.length, 1);
  assert.equal(p3.hasMore, false);
  const body = fake.requests.filter((r) => r.body?.type === 'userFundings').at(-1).body;
  assert.deepEqual(Object.keys(body).sort(), ['limit', 'offset', 'type', 'user']);
  fake.state.userFundingsForbidden = true;
  await assert.rejects(venue.fundingPage(0, 2), (e) => e.name === 'VenueError' && e.venue === 'txflow');
});

test('paced: requests keep the minimum gap, and an action (/exchange) goes before the reads already queued', async () => {
  const clock = { t: 0 };
  const sent = [];
  const fetchImpl = async (url) => { sent.push({ url, t: clock.t }); return { ok: true }; };
  const f = paced(fetchImpl, 250, () => clock.t, async (ms) => { clock.t += ms; });
  const all = [f('https://x/info#1'), f('https://x/info#2'), f('https://x/info#3'), f('https://x/exchange')];
  await Promise.all(all);
  assert.deepEqual(sent.map((s) => s.url), ['https://x/info#1', 'https://x/exchange', 'https://x/info#2', 'https://x/info#3']);
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i].t - sent[i - 1].t >= 100, 'gap kept');
  for (let i = 2; i < sent.length; i++) assert.ok(sent[i].t - sent[i - 1].t >= 250, 'reads keep the read gap');
});

// reloj manual: las esperas solo terminan al avanzar el reloj (así se ve que una orden corta la espera de una lectura)
function manualClock() {
  const clock = { t: 0 };
  const timers = [];
  const tick = () => new Promise((r) => setImmediate(r));
  const wait = (ms) => new Promise((r) => timers.push({ at: clock.t + ms, r }));
  const advance = async (ms) => {
    const end = clock.t + ms;
    for (;;) {
      await tick();
      timers.sort((x, y) => x.at - y.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      clock.t = next.at;
      next.r();
    }
    clock.t = end;
    await tick();
  };
  return { clock, wait, advance };
}

test('paced: an order waits only ACTION_GAP_MS after a read, cutting short the wait of a queued read; actions never go out together', async () => {
  const { clock, wait, advance } = manualClock();
  const sent = [];
  const f = paced(async (url) => { sent.push(`${url.split(/[#?]/)[1]}@${clock.t}`); return url; }, 250, () => clock.t, wait);
  f('https://x/info#r1');
  f('https://x/info#r2'); // waits 250 ms behind r1
  await advance(50);
  f('https://x/exchange?o1'); // arrives at 50: goes at 100, before r2
  f('https://x/exchange?o2'); // a second order: 100 ms after the first
  await advance(1000);
  assert.deepEqual(sent, ['r1@0', 'o1@100', 'o2@200', 'r2@450']);
  // a custom action gap is capped by the read gap (an order never waits longer than a read would)
  const m = manualClock();
  const sent2 = [];
  const g = paced(async (url) => { sent2.push(m.clock.t); return url; }, 80, () => m.clock.t, m.wait, 500);
  g('https://x/info');
  g('https://x/exchange');
  await m.advance(1000);
  assert.deepEqual(sent2, [0, 80]);
});

test('paced: a failing request rejects only its caller and the queue keeps going', async () => {
  const clock = { t: 0 };
  const f = paced(async (url) => { if (url.endsWith('bad')) throw new Error('boom'); return url; }, 100, () => clock.t, async (ms) => { clock.t += ms; });
  const [a, b, c] = await Promise.allSettled([f('https://x/info/a'), f('https://x/info/bad'), f('https://x/info/c')]);
  assert.equal(a.value, 'https://x/info/a');
  assert.equal(b.status, 'rejected');
  assert.equal(c.value, 'https://x/info/c');
});

test('paced: a read marked urgent (the executor measuring its own order) also goes before the queued reads', async () => {
  const clock = { t: 0 };
  const sent = [];
  const f = paced(async (url) => { sent.push(url); return url; }, 250, () => clock.t, async (ms) => { clock.t += ms; });
  await Promise.all([f('https://x/info#1'), f('https://x/info#2'), f('https://x/info#3'), f('https://x/info#mine', {}, true)]);
  assert.deepEqual(sent, ['https://x/info#1', 'https://x/info#mine', 'https://x/info#2', 'https://x/info#3']);
});

test('txflow: book and positions with { urgent: true } skip the reads already queued', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address, position: 0.1, entryPx: 4000 });
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fake.fetchImpl, minGapMs: 30 });
  const order = [];
  const tag = (name, p) => p.then(() => order.push(name));
  await Promise.all([
    tag('collector1', venue.book('XAU')), tag('collector2', venue.book('XAU')), tag('collector3', venue.book('XAU')),
    tag('executorPos', venue.positions({ urgent: true })), tag('executorBook', venue.book('XAU', { urgent: true })),
  ]);
  assert.deepEqual(order.slice(0, 3), ['collector1', 'executorPos', 'executorBook']);
});

test('place reports queueMs (time waiting in the request queue), signMs and postMs', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address });
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fake.fetchImpl, minGapMs: 80 });
  const order = (id) => venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false, clientId: id });
  // dos órdenes a la vez: la segunda espera en la cola el hueco mínimo entre peticiones
  const [a, b] = await Promise.all([order('fs-q1'), order('fs-q2')]);
  assert.ok(a.timings.queueMs < 40, `primera ${a.timings.queueMs}`);
  assert.ok(b.timings.queueMs >= 50, `segunda ${b.timings.queueMs}`);
  assert.ok(b.timings.postMs >= b.timings.signMs + b.timings.queueMs - 5);
});

test('a failed place carries its timings on the error', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address });
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: async (url, init) => {
    if (String(url).endsWith('/exchange')) throw new TypeError('fetch failed');
    return fake.fetchImpl(url, init);
  } });
  await assert.rejects(venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 4050, tif: 'Ioc', reduceOnly: false, clientId: 'fs-q3' }),
    (e) => e instanceof VenueError && Number.isFinite(e.timings?.postMs) && Number.isFinite(e.timings.signMs));
});
