import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createFakeRisex } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;

function setup(fakeOpts = {}) {
  const fake = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, ...fakeOpts });
  const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fake.fetchImpl, now: () => 1_793_206_589_468 });
  return { venue, fake };
}
const posts = (fake, path) => fake.requests.filter((r) => r.method === 'POST' && r.url.endsWith(path));
const base = { asset: 'XAU', side: 'buy', size: 0.1234, limitPx: 4050.7, tif: 'Ioc', reduceOnly: false };
const isVE = (kind) => (e) => e instanceof VenueError && e.venue === 'risex' && e.kind === kind;

test('ioc maps to limit+ioc body', async () => {
  const { venue, fake } = setup();
  const r = await venue.place({ ...base, clientId: '123456789012345678' });
  assert.equal(r.accepted, true);
  assert.match(r.orderId, /^0x[0-9a-f]+$/); // the venue's reply carries the order id (0x hex)
  const { permit, ...body } = posts(fake, '/v1/orders/place')[0].body;
  assert.deepEqual(body, {
    market_id: 17, side: 0, order_type: 1, price_ticks: 405070, size_steps: 1234, time_in_force: 3,
    post_only: false, reduce_only: false, stp_mode: 2, ttl_units: 0, client_order_id: '123456789012345678', builder_id: 0,
  });
  assert.equal(fake.state.position, 0.1234); // filled against the configured ask book
});

test('sell rounds size down and price down, bigint clientId accepted, absent clientId is 0', async () => {
  const { venue, fake } = setup({ position: 0.5 });
  await venue.place({ ...base, side: 'sell', size: 0.12349, limitPx: 4050.269, reduceOnly: true });
  await venue.place({ ...base, side: 'sell', size: 0.01, limitPx: 4050.26, reduceOnly: true, clientId: 42n });
  const [a, b] = posts(fake, '/v1/orders/place').map((r) => r.body);
  assert.equal(a.side, 1);
  assert.equal(a.size_steps, 1234);
  assert.equal(a.price_ticks, 405026);
  assert.equal(a.reduce_only, true);
  assert.equal(a.client_order_id, '0');
  assert.equal(b.client_order_id, '42');
});

test('alo maps to post_only gtc and a crossing alo is rejected by the venue', async () => {
  const { venue, fake } = setup();
  await venue.place({ ...base, tif: 'Alo', limitPx: 4050.5 }); // below best ask 4050.69: rests
  const body = posts(fake, '/v1/orders/place')[0].body;
  assert.equal(body.post_only, true);
  assert.equal(body.time_in_force, 0);
  assert.equal(fake.state.openOrders.length, 1);
  await assert.rejects(venue.place({ ...base, tif: 'Alo', limitPx: 4051 }),
    (e) => isVE('rejected')(e) && /cross/.test(e.message));
});

test('gtc maps to limit gtc without post_only', async () => {
  const { venue, fake } = setup();
  await venue.place({ ...base, tif: 'Gtc', limitPx: 4050.5 });
  const body = posts(fake, '/v1/orders/place')[0].body;
  assert.deepEqual([body.time_in_force, body.post_only, body.order_type], [0, false, 1]);
});

test('place validates inputs locally before signing anything', async () => {
  const { venue, fake } = setup();
  for (const clientId of ['0xabc', '-1', '1.5', 'abc', '', '18446744073709551616', -1n, 1.5, {}]) {
    await assert.rejects(venue.place({ ...base, clientId }), /clientId/, String(clientId));
  }
  await assert.rejects(venue.place({ ...base, side: 'long' }), /side/);
  await assert.rejects(venue.place({ ...base, tif: 'Fok' }), /tif/);
  await assert.rejects(venue.place({ ...base, size: 0.00004 }), isVE('rejected'));
  await assert.rejects(venue.place({ ...base, size: 0.001 }), (e) => isVE('rejected')(e) && /min/.test(e.message));
  await assert.rejects(venue.place({ ...base, asset: 'NOPE' }), /unknown asset/);
  assert.equal(fake.requests.length, 0);
});

test('ioc against a thin book fills only what is there (partial fill)', async () => {
  const { venue, fake } = setup({ asks: [[4050.69, 0.05], [4051.5, 5]] });
  await venue.place({ ...base, size: 0.2, limitPx: 4050.7 });
  assert.equal(fake.state.position, 0.05);
});

test('nonce collision is retried with a fresh index', async () => {
  const { venue, fake } = setup();
  fake.state.usedNonces.add('7:3'); // another process signed index 3 first; nonce-state still says 3
  await venue.place(base);
  const sent = posts(fake, '/v1/orders/place');
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((r) => r.body.permit.nonce_bitmap_index), [3, 4]);
  assert.equal(fake.state.position, 0.1234);
});

test('nonce retries are capped at 3', async () => {
  const { venue, fake } = setup();
  for (let i = 3; i < 12; i++) fake.state.usedNonces.add(`7:${i}`);
  await assert.rejects(venue.place(base), (e) => isVE('rejected')(e) && /nonce/.test(e.message));
  assert.equal(posts(fake, '/v1/orders/place').length, 4);
  assert.equal(fake.state.position, 0);
});

test('leverage 403 is reported not thrown', async () => {
  const { venue, fake } = setup({ leverage: 10 });
  const r = await venue.setLeverage('XAU', 10);
  assert.equal(r.applied, false);
  assert.equal(r.current, 10);
  const body = posts(fake, '/v1/account/leverage')[0].body;
  assert.deepEqual([body.market_id, body.leverage], [17, '10']);
});

test('leverage reports unknown current when the venue has none configured', async () => {
  const { venue } = setup({ leverage: 0 });
  assert.deepEqual(await venue.setLeverage('XAU', 10), { applied: false, current: null });
});

test('leverage applied when the venue accepts it', async () => {
  const { venue, fake } = setup({ leverageAccepts: true });
  const r = await venue.setLeverage('XAU', 10);
  assert.equal(r.applied, true);
  assert.equal(r.current, 10);
  assert.equal(fake.state.leverage, 10);
});

test('other leverage errors still throw', async () => {
  const { venue } = setup();
  await assert.rejects(venue.setLeverage('XAU', 300), isVE('rejected'));
});

test('book parses real orderbook shape', async () => {
  const { venue } = setup();
  const b = await venue.book('XAU');
  assert.equal(b.levels.bids[0].px, b.bid);
  assert.equal(b.levels.asks[0].sz, b.askSz);
  assert.deepEqual([b.bid, b.bidSz, b.ask, b.askSz], [4050.26, 8.2142, 4050.69, 8.0126]);
  assert.equal(b.ts, 1_793_206_589_468);
});

test('book of an empty side is unavailable', async () => {
  const { venue } = setup({ bids: [] });
  await assert.rejects(venue.book('XAU'), isVE('unavailable'));
});

test('positions parse sign and size from captured fixture', async () => {
  const { venue } = setup({ position: -0.1, entryPx: 4046.5 });
  const pos = await venue.positions();
  assert.ok(pos instanceof Map);
  assert.equal(pos.get('XAU'), -0.1);
  assert.equal(pos.get('CL'), -122.852); // captured row: side field is 0 even for shorts, sign comes from size
  assert.equal(pos.get('BZ'), 97.828);
  assert.equal(pos.has('BTC'), false); // size 0 omitted
  assert.equal(pos.has('XAG'), false); // not in the common registry
});

test('flat positions are omitted', async () => {
  const { venue } = setup();
  assert.equal((await venue.positions()).has('XAU'), false);
});

test('account maps equity, maintenance and liquidation', async () => {
  const { venue } = setup({ position: -0.1, entryPx: 4046.5, maintenance: 12.5 });
  const a = await venue.account();
  assert.equal(a.accountValue, 2602.997002);
  assert.equal(a.maintenanceUsed, 12.5);
  assert.deepEqual(a.positions.find((p) => p.asset === 'XAU'), { asset: 'XAU', qty: -0.1, entryPx: 4046.5, liquidationPx: 5000, markPx: 4050.5 });
  assert.equal(a.positions.find((p) => p.asset === 'BZ').liquidationPx, 21.072161807977523);
  assert.equal(a.positions.find((p) => p.asset === 'BTC'), undefined);
});

test('account: open position with liquidation_price "0" has liquidationPx null, never 0', async () => {
  const { venue } = setup({ maintenance: 1 });
  const a = await venue.account();
  const bz = a.positions.find((p) => p.asset === 'BZ');
  assert.equal(bz.liquidationPx, 21.072161807977523); // captured row with a real liquidation price
  const { venue: v2, fake } = setup({ maintenance: 1 });
  fake.state.rowPatch['20'] = { liquidation_price: '0' };
  const b = (await v2.account()).positions.find((p) => p.asset === 'BZ');
  assert.equal(b.qty, 97.828);
  assert.equal(b.liquidationPx, null);
});

test('account reads the live summary (total_account_value, total_maintenance_margin) in one portfolio call', async () => {
  const { venue, fake } = setup({ accountValue: 7491.118816194397, maintenance: 31.25 });
  const a = await venue.account();
  assert.equal(a.accountValue, 7491.118816194397);
  assert.equal(a.maintenanceUsed, 31.25);
  assert.equal(fake.requests.filter((r) => r.url.includes('/v1/')).length, 1);
  assert.ok(fake.requests[0].url.includes('/v1/portfolio/details'));
});

test('account: a summary missing either field is unavailable', async () => {
  for (const field of ['total_maintenance_margin', 'total_account_value']) {
    const { venue, fake } = setup();
    fake.state.summaryOmit = [field];
    await assert.rejects(venue.account(), isVE('unavailable'), field);
  }
});

test('side guard: side 1 with positive size is short; side 0 keeps the sign of size', async () => {
  const { venue, fake } = setup({ maintenance: 1 });
  fake.state.rowPatch['1'] = { size: '0.5', side: 1, avg_entry_price: '80000', liquidation_price: '90000' };
  const pos = await venue.positions();
  assert.equal(pos.get('BTC'), -0.5);
  assert.equal(pos.get('CL'), -122.852); // side 0, negative size
  assert.equal((await venue.account()).positions.find((p) => p.asset === 'BTC').qty, -0.5);
});

test('cancelAll signs cancel-all for the market', async () => {
  const { venue, fake } = setup();
  await venue.place({ ...base, tif: 'Gtc', limitPx: 4050.5 });
  assert.equal(fake.state.openOrders.length, 1);
  await venue.cancelAll('XAU');
  assert.equal(fake.state.openOrders.length, 0);
  assert.equal(posts(fake, '/v1/orders/cancel-all')[0].body.market_id, 17);
});

test('maintenance mode maps to kind maintenance and nothing is posted', async () => {
  const { venue, fake } = setup({ maintenanceMode: true });
  await assert.rejects(venue.place(base), isVE('maintenance'));
  assert.equal(posts(fake, '/v1/orders/place').length, 0);
});

test('5xx, 429 and network failures are unavailable', async () => {
  for (const status of [503, 429]) {
    const { venue, fake } = setup();
    fake.state.httpStatusNext = status;
    await assert.rejects(venue.book('XAU'), isVE('unavailable'), String(status));
  }
  const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(venue.book('XAU'), isVE('unavailable'));
  await assert.rejects(venue.place(base), isVE('unavailable'));
});

test('a wrong signer is a rejected 403, with no key in the message', async () => {
  const fake = createFakeRisex({ signerAddress: new Wallet(`0x${'ef'.repeat(32)}`).address });
  const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fake.fetchImpl });
  await assert.rejects(venue.place(base), (e) => isVE('rejected')(e) && !e.message.includes(SIGNER_KEY.slice(2)));
});

test('venue name', () => {
  assert.equal(setup().venue.name, 'risex');
});

// ---- final review fixes ----

test('a request timeout (DOMException TimeoutError / AbortError) is unavailable, never a local error', async () => {
  for (const name of ['TimeoutError', 'AbortError']) {
    const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: async () => { throw new DOMException('The operation was aborted due to timeout', name); } });
    await assert.rejects(venue.book('XAU'), isVE('unavailable'), name);
    await assert.rejects(venue.place(base), isVE('unavailable'), name);
  }
});

// ---------- resting orders (maker leg): shapes verified live 2026-11-03 ----------

test('place returns the resting order id; openOrders() reads the real shape; cancelOrder() cancels by id and the order is gone', async () => {
  const { venue, fake } = setup();
  const r = await venue.place({ asset: 'XAU', side: 'buy', size: 0.003, limitPx: 3900, tif: 'Alo', reduceOnly: false, clientId: '1793711481171619' });
  assert.equal(r.accepted, true);
  assert.match(r.orderId, /^0x[0-9a-f]+$/);
  const open = await venue.openOrders('XAU');
  assert.equal(open.length, 1);
  assert.equal(open[0].orderId, r.orderId);
  assert.equal(open[0].cloid, '1793711481171619');
  assert.equal(open[0].side, 'buy');
  assert.equal(open[0].size, 0.003);
  assert.equal(open[0].px, 3900);
  assert.equal(open[0].postOnly, true);
  assert.equal(open[0].reduceOnly, false);
  assert.match(open[0].restingOrderId, /^\d+$/);
  const c = await venue.cancelOrder('XAU', open[0]);
  assert.deepEqual(c, { ok: true, txHash: `0x${'24'.repeat(32)}` });
  assert.deepEqual(await venue.openOrders('XAU'), []);
  // the market_id query param is mandatory on the venue: the double is strict about it
  assert.ok(fake.requests.some((q) => /\/v1\/orders\/open\?account=0x[0-9a-fA-F]{40}&market_id=17$/.test(q.url)));
});

test('cancelOrder: the permit hash is built from resting_order_id; a wrong hash (or the hex id) is refused like the venue does', async () => {
  const { venue, fake } = setup();
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.003, limitPx: 3900, tif: 'Alo', reduceOnly: false, clientId: '55' });
  const [o] = await venue.openOrders('XAU');
  // an order object whose restingOrderId is wrong => the hash differs => the signer recovered is not the registered one
  await assert.rejects(venue.cancelOrder('XAU', { ...o, restingOrderId: '999' }), (e) => e.name === 'VenueError' && e.kind === 'rejected');
  assert.equal((await venue.openOrders('XAU')).length, 1);
  // a non-hex id is refused before anything else
  await assert.rejects(venue.cancelOrder('XAU', { ...o, orderId: '20669' }), /hex/);
  assert.equal((await venue.cancelOrder('XAU', o)).ok, true);
  void fake;
});

test('orderFills sums the fills of ONE client_order_id from trade-history (maker fills in several chunks)', async () => {
  const { venue, fake } = setup();
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 3900, tif: 'Alo', reduceOnly: false, clientId: '777' });
  assert.deepEqual(await venue.orderFills('XAU', '777'), { qty: 0, trades: 0 });
  fake.fillResting('777', 0.003);
  fake.fillResting('777', 0.002);
  assert.deepEqual(await venue.orderFills('XAU', '777'), { qty: 0.005, trades: 2 });
  assert.deepEqual(await venue.orderFills('XAU', '888'), { qty: 0, trades: 0 }); // another order
  const [rest] = await venue.openOrders('XAU');
  assert.equal(rest.cloid, '777'); // still resting with the remainder
  const t = (await venue.fillsPage(1, 100)).rows[0];
  assert.equal(t.liquidity_indicator, 'MAKER');
});

// ---- orderFills con paginación hasta la colocación de la orden ----
test('orderFills pages back (up to 5 pages) until it passes the order\'s placement time: a busy account does not hide our fills; without sinceTs it reads page 1 only', async () => {
  const { venue, fake } = setup();
  await venue.place({ asset: 'XAU', side: 'buy', size: 0.01, limitPx: 3900, tif: 'Alo', reduceOnly: false, clientId: '777' });
  fake.fillResting('777', 0.005);
  const ours = fake.state.trades[0];
  const tMs = Number(BigInt(ours.time) / 1_000_000n);
  // 230 newer trades of other orders push ours onto page 3 (100 per page)
  const others = Array.from({ length: 230 }, (_, i) => ({ ...ours, id: `o${i}`, client_order_id: `x${i}`, time: String(BigInt(tMs + 1000 + i) * 1_000_000n) }));
  fake.state.trades = [...others.reverse(), ours];
  assert.deepEqual(await venue.orderFills('XAU', '777'), { qty: 0, trades: 0 }); // page 1 only (compatible)
  const before = fake.requests.filter((r) => /trade-history/.test(r.url)).length;
  assert.deepEqual(await venue.orderFills('XAU', '777', tMs - 500), { qty: 0.005, trades: 1 });
  assert.equal(fake.requests.filter((r) => /trade-history/.test(r.url)).length - before, 3, 'stops at the page that passes sinceTs');
  // never more than 5 pages, however old sinceTs is
  fake.state.trades = [...Array.from({ length: 900 }, (_, i) => ({ ...ours, id: `z${i}`, client_order_id: `y${i}`, time: String(BigInt(tMs + 5000 + i) * 1_000_000n) }))];
  const b2 = fake.requests.filter((r) => /trade-history/.test(r.url)).length;
  await venue.orderFills('XAU', '777', 0);
  assert.equal(fake.requests.filter((r) => /trade-history/.test(r.url)).length - b2, 5);
});

test('funding() is cached for 10 s: several callers within the window share one /v1/markets request; after it, a new one', async () => {
  const clock = { t: 1_793_206_589_468 };
  const fake = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, fundingRate: 0.0000125 });
  const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fake.fetchImpl, now: () => clock.t });
  const markets = () => fake.requests.filter((r) => /\/v1\/markets/.test(r.url)).length;
  const m0 = markets();
  const a = await venue.funding('XAU');
  const b = await venue.funding('XAU');
  assert.deepEqual(a, b);
  assert.equal(markets() - m0, 1);
  clock.t += 9_000;
  await venue.funding('XAU');
  assert.equal(markets() - m0, 1);
  clock.t += 2_000;
  fake.state.fundingRate = 0.00005;
  const c = await venue.funding('XAU');
  assert.equal(markets() - m0, 2);
  assert.equal(c.rate, 0.00005);
});

test('private stream positions/fills fall back to REST on gaps; reconciliation always uses REST', async () => {
  const fake = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, position: 0.1 });
  let live = new Map([[17, -0.2]]), fills = { qty: 0.03, trades: 2 };
  const venue = createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fake.fetchImpl,
    privateStream: { positions: () => live, orderFills: () => fills, waitForChange: async () => {} } });
  assert.equal((await venue.positions({ urgent: true })).get('XAU'), -0.2);
  assert.equal((await venue.positions({ notBefore: 0 })).get('XAU'), 0.1);
  assert.equal((await venue.positions({ rest: true })).get('XAU'), 0.1);
  assert.deepEqual(await venue.orderFills('XAU', '123', 1), fills);
  live = null; fills = null;
  assert.equal((await venue.positions({ urgent: true })).get('XAU'), 0.1);
  assert.deepEqual(await venue.orderFills('XAU', '123', 1), { qty: 0, trades: 0 });
});

test('place returns its internal timings (queue, permit, post) and attaches them to the error when it fails', async () => {
  const { venue } = setup();
  const r = await venue.place(base);
  assert.deepEqual(Object.keys(r.timings).sort(), ['noncePre', 'permitMs', 'postMs', 'queueMs', 'retries']);
  assert.ok(r.timings.permitMs <= r.timings.postMs);
  assert.equal(r.timings.noncePre, 0);
  assert.equal(r.timings.retries, 0);
  const { venue: v2, fake } = setup();
  for (let i = 3; i < 12; i++) fake.state.usedNonces.add(`7:${i}`);
  await assert.rejects(v2.place(base), (e) => isVE('rejected')(e) && e.timings?.retries === 3 && Number.isFinite(e.timings.postMs));
});

test('prepareOrder preloads the nonce for the next order and never throws', async () => {
  const { venue, fake } = setup();
  const reads = () => fake.requests.filter((r) => r.url.includes('/v1/nonce-state/')).length;
  venue.prepareOrder();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads(), 1);
  const res = await venue.place(base);
  assert.equal(reads(), 1);
  assert.equal(res.timings.noncePre, 1);
  assert.equal(fake.state.position, 0.1234);
});
