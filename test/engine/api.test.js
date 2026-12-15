import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor } from '../../server/engine/executor.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createApi } from '../../server/engine/api.js';
import { createSpreadArb } from '../../server/engine/strategies/spread-arb.js';
import { createFundingCarry } from '../../server/engine/strategies/funding-carry.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const TOKEN = '123456:TEST';
const USER = 42;
const PUBLIC_DIR = fileURLToPath(new URL('../../public/tg/', import.meta.url));
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} ${a} != ${b}`);

function initData({ userId = USER, token = TOKEN } = {}) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000) - 5), query_id: 'AAH', user: JSON.stringify({ id: userId, first_name: 'Ánge' }) };
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

// Real adapters on strict fakes + real executor (wrapped to count calls) + the API on an ephemeral port.
async function setup({ risex = {}, txflow = {}, apiOpts = {}, wrapExecutor, wrapVenues, makeSpread, makeCarry } = {}) {
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, fundingRate: 0.0000125, ...risex });
  const fx = createFakeTxflow({ agentAddress: agent.address, ...txflow });
  const store = openStore(':memory:');
  const clock = { t: Date.now() };
  const now = () => clock.t;
  let venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  if (wrapVenues) venues = wrapVenues(venues);
  const alerts = [];
  const real = createExecutor({
    venues, store, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 },
    alert: (kind, key, text) => alerts.push({ kind, key, text }),
    sleep: async (ms) => { clock.t += ms; },
    now,
  });
  const calls = { openPair: [], closePair: [], placeLeg: [] };
  let executor = {
    ...real,
    openPair: (a) => { calls.openPair.push(a); return real.openPair(a); },
    closePair: (a) => { calls.closePair.push(a); return real.closePair(a); },
    placeLeg: (a) => { calls.placeLeg.push(a); return real.placeLeg(a); },
  };
  if (wrapExecutor) executor = wrapExecutor(executor);
  const logs = [];
  let carry = null;
  const spread = makeSpread ? makeSpread({ executor, venues, store, now, alert: (kind, key, text) => alerts.push({ kind, key, text }), otherActive: (a) => carry?.active(a) ?? false }) : null;
  carry = makeCarry ? makeCarry({ executor, venues, store, now, alert: (kind, key, text) => alerts.push({ kind, key, text }), otherActive: (a) => spread?.active(a) ?? false }) : null;
  const handler = createApi({
    executor, store, venues, registry, spread, carry, botToken: TOKEN, allowedUserIds: new Set([USER]),
    publicDir: PUBLIC_DIR, defaults: { leverage: 10, maxLegNotionalUsd: 1000 }, log: (...a) => logs.push(a.join(' ')),
    env: {}, ...apiOpts,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const call = (method, path, { body, auth = true, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const h = { ...(data !== undefined && raw === undefined ? { 'content-type': 'application/json' } : {}), ...headers };
    if (auth) h['x-telegram-init-data'] = typeof auth === 'string' ? auth : initData();
    const req = request({ host: '127.0.0.1', port, path, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
  const close = () => new Promise((r) => server.close(r));
  const fill = (venue, owner, qty) => store.recordFill({ opId: 'seed', venue, asset: 'XAU', owner, qty, px: 4050, fee: 0, ts: 1 });
  return { call, close, fill, store, fr, fx, calls, alerts, logs, venues, executor, real, spread, carry, clock };
}

const key = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;

test('no initData -> 401 and nothing executed', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.call('POST', '/api/manual/pair', { auth: false, body: { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: key() } });
  assert.equal(r.status, 401);
  assert.ok(r.json.error);
  const bad = await s.call('POST', '/api/close-all', { auth: 'hash=abc&user=%7B%22id%22%3A42%7D', body: { idempotencyKey: key() } });
  assert.equal(bad.status, 401);
  const other = await s.call('GET', '/api/state', { auth: initData({ userId: 7 }) });
  assert.equal(other.status, 401);
  assert.equal(s.calls.openPair.length + s.calls.closePair.length, 0);
  assert.equal(s.fr.state.posted.length, 0);
});

test('duplicate idempotencyKey executes once', async (t) => {
  const s = await setup();
  t.after(s.close);
  const body = { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: key() };
  const a = await s.call('POST', '/api/manual/pair', { body });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.json.result.status, 'hedged');
  const b = await s.call('POST', '/api/manual/pair', { body });
  assert.equal(b.status, 409);
  assert.equal(b.json.error, 'duplicada');
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.fr.state.posted.length, 1);
});

test('manual pair is recorded as owner manual', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'txflow', idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(s.calls.openPair[0].owner, 'manual');
  near(s.store.ownedQty('risex', 'XAU', 'manual'), -0.01);
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), 0.01);
  near(s.store.ownedQty('risex', 'XAU', 'bot:*'), 0);
  const st = await s.call('GET', '/api/state');
  assert.equal(st.status, 200);
  const xau = st.json.assets.find((a) => a.asset === 'XAU');
  near(xau.risex.manual, -0.01);
  near(xau.txflow.manual, 0.01);
  near(xau.risex.external, 0);
  near(xau.txflow.external, 0);
  near(xau.imbalance, 0);
});

test('close-all only closes bot owners', async (t) => {
  const s = await setup({ risex: { position: 0.015 }, txflow: { position: -0.015 } });
  t.after(s.close);
  s.store.recordFill({ opId: 'seed', venue: 'risex', asset: 'XAU', owner: 'bot:arb', qty: 0.01, px: 4050, fee: 0, ts: 1 });
  s.store.recordFill({ opId: 'seed', venue: 'txflow', asset: 'XAU', owner: 'bot:arb', qty: -0.01, px: 4047, fee: 0, ts: 1 });
  s.store.recordFill({ opId: 'seed', venue: 'risex', asset: 'XAU', owner: 'manual', qty: 0.005, px: 4050, fee: 0, ts: 1 });
  s.store.recordFill({ opId: 'seed', venue: 'txflow', asset: 'XAU', owner: 'manual', qty: -0.005, px: 4047, fee: 0, ts: 1 });
  const r = await s.call('POST', '/api/close-all', { body: { idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(s.calls.closePair.map((c) => c.owner), ['bot:arb']);
  assert.deepEqual(r.json.results.map((x) => [x.asset, x.owner, x.status]), [['XAU', 'bot:arb', 'hedged']]);
  near(s.store.ownedQty('risex', 'XAU', 'bot:*'), 0);
  near(s.store.ownedQty('txflow', 'XAU', 'bot:*'), 0);
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0.005);
  near(s.fr.state.position, 0.005);
  near(s.fx.state.position, -0.005);
});

test('close-all needs an idempotencyKey and runs once per key', async (t) => {
  const s = await setup();
  t.after(s.close);
  assert.equal((await s.call('POST', '/api/close-all', { body: {} })).status, 422);
  const k = key();
  assert.equal((await s.call('POST', '/api/close-all', { body: { idempotencyKey: k } })).status, 200);
  assert.equal((await s.call('POST', '/api/close-all', { body: { idempotencyKey: k } })).status, 409);
});

test('leverage outside 1-25 is rejected', async (t) => {
  const s = await setup();
  t.after(s.close);
  for (const leverage of [0, 26, 2.5, -1, '10', null]) {
    const r = await s.call('POST', '/api/settings', { body: { leverage } });
    assert.equal(r.status, 422, `leverage ${leverage}`);
  }
  for (const maxLegNotionalUsd of [0, -5, '100']) {
    assert.equal((await s.call('POST', '/api/settings', { body: { maxLegNotionalUsd } })).status, 422);
  }
  assert.equal((await s.call('POST', '/api/settings', { body: { leverage: 10, foo: 1 } })).status, 422);
  const ok = await s.call('POST', '/api/settings', { body: { leverage: 25, maxLegNotionalUsd: 500 } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.settings, { leverage: 25, maxLegNotionalUsd: 500 });
  assert.deepEqual(s.store.getSetting('settings'), { leverage: 25, maxLegNotionalUsd: 500 });
  const st = await s.call('GET', '/api/state');
  assert.deepEqual(st.json.settings, { leverage: 25, maxLegNotionalUsd: 500 });
});

test('devNoAuth allows requests without initData; refused in production', async (t) => {
  const s = await setup({ apiOpts: { devNoAuth: true, env: { NODE_ENV: 'development' } } });
  t.after(s.close);
  const r = await s.call('GET', '/api/state', { auth: false });
  assert.equal(r.status, 200);
  assert.equal(r.json.dev, true);
  // a header that is present is still verified
  assert.equal((await s.call('GET', '/api/state', { auth: 'hash=bad' })).status, 401);
  assert.throws(() => createApi({
    executor: s.executor, store: s.store, venues: s.venues, registry, botToken: TOKEN, allowedUserIds: new Set([USER]),
    publicDir: PUBLIC_DIR, devNoAuth: true, env: { NODE_ENV: 'production' },
  }), /production/);
});

test('devNoAuth only answers requests whose Host and Origin are loopback (DNS rebinding)', async (t) => {
  const s = await setup({ apiOpts: { devNoAuth: true, env: { NODE_ENV: 'development' } } });
  t.after(s.close);
  assert.equal((await s.call('GET', '/api/state', { auth: false, headers: { host: 'localhost:5180' } })).status, 200);
  assert.equal((await s.call('GET', '/api/state', { auth: false, headers: { host: 'attacker.example:5180' } })).status, 401);
  assert.equal((await s.call('GET', '/api/state', { auth: false, headers: { origin: 'http://attacker.example:5180' } })).status, 401);
  assert.equal((await s.call('GET', '/api/state', { auth: false, headers: { 'sec-fetch-site': 'cross-site' } })).status, 401);
  const r = await s.call('POST', '/api/manual/pair', {
    auth: false, headers: { host: 'attacker.example:5180', origin: 'http://attacker.example:5180' },
    body: { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'rebind0001' },
  });
  assert.equal(r.status, 401);
  assert.equal(s.calls.openPair.length, 0);
});

test('POST /api/spread/config accepts the bands rule and its parameters', async (t) => {
  const s = await setup({ makeSpread: (d) => createSpreadArb({ ...d, registry, collector: { fresh: () => true }, limits: { maxLegNotionalUsd: 1000 }, config: { assets: ['XAU'] } }) });
  t.after(s.close);
  const r = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', rule: 'bands', bandWindowH: 3, bandHalfBps: 6, bandMaxWidthBps: 3.7, bandTolBps: 1.5 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.cfg.rule, 'bands');
  assert.equal(r.json.cfg.bandWindowH, 3);
  assert.equal(r.json.cfg.bandHalfBps, 6);
  assert.equal((await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', rule: 'otra' } })).status, 422);
});

test('the per-leg cap saved from the mini app cannot pass the ceiling', async (t) => {
  const s = await setup({ apiOpts: { maxLegNotionalCeilingUsd: 50_000 } });
  t.after(s.close);
  const over = await s.call('POST', '/api/settings', { body: { maxLegNotionalUsd: 200_000 } });
  assert.equal(over.status, 422);
  assert.match(over.json.message, /50000/);
  assert.equal((await s.call('POST', '/api/settings', { body: { maxLegNotionalUsd: 20_000 } })).status, 200);
});

test('state reports venues, attribution per asset, pause reason and open ops', async (t) => {
  const s = await setup({ risex: { position: 0.02 }, txflow: { position: -0.01 } });
  t.after(s.close);
  s.store.recordFill({ opId: 'seed', venue: 'risex', asset: 'XAU', owner: 'bot:arb', qty: 0.01, px: 4050, fee: 0, ts: 1 });
  s.store.recordFill({ opId: 'seed', venue: 'txflow', asset: 'XAU', owner: 'bot:arb', qty: -0.01, px: 4047, fee: 0, ts: 1 });
  s.store.setPaused('XAU', 'external_change');
  s.store.createOp({ id: 'op-1', kind: 'pair', owner: 'bot:arb', asset: 'XAU', plan: {} });
  s.store.updateOp('op-1', { status: 'running', step: 'leg_a', detail: JSON.stringify({ secretish: 'x' }) });
  const r = await s.call('GET', '/api/state');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.json.venues.risex.ok, true);
  assert.equal(r.json.venues.risex.accountValue, 2602.997002);
  assert.equal(r.json.venues.txflow.ok, true);
  const xau = r.json.assets.find((a) => a.asset === 'XAU');
  near(xau.risex.bot, 0.01);
  near(xau.risex.external, 0.01);
  near(xau.txflow.external, 0);
  near(xau.imbalance, 0);
  assert.deepEqual(xau.paused, { reason: 'external_change' });
  assert.equal(r.json.ops.length, 1);
  assert.equal(r.json.ops[0].id, 'op-1');
  assert.equal(r.json.ops[0].stuck, true);
  assert.equal('detail' in r.json.ops[0], false);
});

test('operation history links orders and both fill sources without exposing raw venue data', async (t) => {
  const s = await setup();
  t.after(s.close);
  const ts = Date.now();
  s.store.createOp({ id: 'history-1', kind: 'close_pair', owner: 'bot:spread-XAU', asset: 'XAU', plan: { secretish: 'hidden' }, ts });
  s.store.updateOp('history-1', { status: 'done', step: 'complete', detail: 'secret detail' });
  s.store.recordOrder({ opId: 'history-1', venue: 'risex', cloid: 'secret-cloid', asset: 'XAU', side: 'sell', size: 0.01, ts, reduceOnly: true });
  s.store.recordFill({ opId: 'history-1', venue: 'risex', asset: 'XAU', owner: 'bot:spread-XAU', qty: -0.01, px: 4050, fee: 0.01, ts });
  s.store.insertVenueFill({ venue: 'risex', venueId: 'secret-fill-id', asset: 'XAU', ts, side: 'sell', qty: 0.01, px: 4049, fee: 0.02, raw: { secretish: 'hidden' } });
  s.store.linkVenueFill(s.store.venueFills('risex', ts)[0].id, 'history-1', 'cloid');
  const r = await s.call('GET', '/api/operations?asset=XAU&limit=1');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.operations[0].orders[0].reduceOnly, true);
  assert.equal(r.json.operations[0].executorFills[0].qty, 0.01);
  assert.equal(r.json.operations[0].venueFills[0].px, 4049);
  for (const secret of ['secretish', 'secret-cloid', 'secret-fill-id', 'secret detail']) assert.equal(r.text.includes(secret), false);
  assert.equal((await s.call('GET', '/api/operations?limit=0')).status, 422);
  assert.equal((await s.call('GET', '/api/operations?asset=BAD')).status, 422);
  assert.equal((await s.call('GET', '/api/operations', { auth: false })).status, 401);
});

test('state reports the live risk of each venue', async (t) => {
  const s = await setup({ risex: { position: 0.02, entryPx: 4000 } });
  t.after(s.close);
  const { risk } = (await s.call('GET', '/api/state')).json.venues.risex;
  near(risk.positions.find((p) => p.asset === 'XAU').unrealizedUsd, 0.02 * 50.5);
  near(risk.positions.find((p) => p.asset === 'XAU').liqDistPct, 1050.5 / 4050.5 * 100);
  assert.equal(typeof risk.marginPct, 'number');
});

test('state survives a venue that does not answer', async (t) => {
  const s = await setup();
  t.after(s.close);
  s.fr.state.httpStatusNext = 503;
  s.fill('txflow', 'bot:arb', -0.01);
  const r = await s.call('GET', '/api/state');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.venues.risex.ok, false);
  const xau = r.json.assets.find((a) => a.asset === 'XAU');
  assert.equal(xau.risex.external, null);
  near(xau.txflow.bot, -0.01);
});

test('assets lists the common registry with marks', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.call('GET', '/api/assets', {});
  assert.equal(r.status, 200);
  const xau = r.json.assets.find((a) => a.asset === 'XAU');
  assert.ok(xau.risex.mark > 4000 && xau.txflow.mark > 4000);
  assert.equal(r.json.assets.length, registry.common().length);
});

test('manual leg goes through placeLeg as manual; tif/side/venue validated', async (t) => {
  const s = await setup();
  t.after(s.close);
  const base = { asset: 'XAU', venue: 'txflow', side: 'sell', size: 0.01, tif: 'Ioc', reduceOnly: false };
  for (const bad of [{ venue: 'binance' }, { side: 'short' }, { tif: 'Fok' }, { size: -1 }, { size: '0.01' }, { asset: 'NOPE' }, { tif: 'Gtc' }, { limitPx: 0 }, { reduceOnly: 'no' }, { extra: 1 }]) {
    const r = await s.call('POST', '/api/manual/leg', { body: { ...base, ...bad, idempotencyKey: key() } });
    assert.equal(r.status, 422, JSON.stringify(bad));
  }
  assert.equal(s.calls.placeLeg.length, 0);
  const r = await s.call('POST', '/api/manual/leg', { body: { ...base, idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(s.calls.placeLeg[0].owner, 'manual');
  near(s.store.ownedQty('txflow', 'XAU', 'manual'), -0.01);
});

test('manual close closes only the manual owner', async (t) => {
  const s = await setup({ risex: { position: 0.015 }, txflow: { position: -0.015 } });
  t.after(s.close);
  s.fill('risex', 'bot:arb', 0.01);
  s.fill('txflow', 'bot:arb', -0.01);
  s.fill('risex', 'manual', 0.005);
  s.fill('txflow', 'manual', -0.005);
  const r = await s.call('POST', '/api/manual/close', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(s.calls.closePair[0].owner, 'manual');
  near(s.store.ownedQty('risex', 'XAU', 'manual'), 0);
  near(s.store.ownedQty('risex', 'XAU', 'bot:*'), 0.01);
  const again = await s.call('POST', '/api/manual/close', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(again.status, 422);
  assert.equal(again.json.error, 'nothing_to_close');
});

test('body rules: JSON only, 16 KB max, numbers finite and positive', async (t) => {
  const s = await setup();
  t.after(s.close);
  const k = key();
  assert.equal((await s.call('POST', '/api/manual/pair', { raw: 'asset=XAU', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await s.call('POST', '/api/manual/pair', { raw: '{nope', headers: { 'content-type': 'application/json' } })).status, 400);
  assert.equal((await s.call('POST', '/api/manual/pair', { raw: '[1]', headers: { 'content-type': 'application/json' } })).status, 400);
  const big = JSON.stringify({ asset: 'XAU', pad: 'x'.repeat(17 * 1024) });
  assert.equal((await s.call('POST', '/api/manual/pair', { raw: big, headers: { 'content-type': 'application/json' } })).status, 413);
  for (const size of ['0', '-0.01', '1e400', '"NaN"', 'null']) {
    const r = await s.call('POST', '/api/manual/pair', { raw: `{"asset":"XAU","size":${size},"longVenue":"risex","idempotencyKey":"${k}"}`, headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 422, `size ${size}`);
  }
  assert.equal((await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'kraken', idempotencyKey: k } })).status, 422);
  assert.equal((await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'risex' } })).status, 422);
  assert.equal(s.calls.openPair.length, 0);
  // validation failures do not burn the key
  assert.equal((await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: k } })).status, 200);
  assert.equal((await s.call('GET', '/api/nope')).status, 404);
  assert.equal((await s.call('DELETE', '/api/state')).status, 405);
});

test('executor refusals map to 423 / 422; venue errors to 502; anything else to a generic 500', async (t) => {
  const s = await setup();
  t.after(s.close);
  s.store.setPaused('XAU', 'external_change');
  const p = await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: key() } });
  assert.equal(p.status, 423);
  assert.equal(p.json.error, 'paused');
  assert.ok(p.json.message.includes('pausa'));
  s.store.setPaused('XAU', null);
  const cap = await s.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 1, longVenue: 'risex', idempotencyKey: key() } });
  assert.equal(cap.status, 422);
  assert.equal(cap.json.error, 'notional_cap');

  const boom = await setup({
    wrapExecutor: (e) => ({ ...e, openPair: async () => { throw new Error('kaput 0xdeadbeefsecret'); } }),
  });
  t.after(boom.close);
  const r = await boom.call('POST', '/api/manual/pair', { body: { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: key() } });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'internal');
  assert.ok(!r.text.includes('deadbeef') && !r.text.includes('at '), r.text);
  assert.ok(boom.logs.some((l) => l.includes('kaput')));

  const down = await setup({
    wrapExecutor: (e) => ({ ...e, closePair: async () => { throw new VenueError('risex', 503, 'risex unreachable', 'unavailable'); } }),
  });
  t.after(down.close);
  down.fill('risex', 'manual', 0.01);
  const v = await down.call('POST', '/api/manual/close', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(v.status, 502);
  assert.equal(v.json.error, 'venue');
});

test('force-fail marks a stuck open op failed and leaves the asset paused', async (t) => {
  const s = await setup({ risex: { position: 0.01 }, txflow: { position: -0.01 } });
  t.after(s.close);
  s.fill('risex', 'manual', 0.01);
  s.fill('txflow', 'manual', -0.01);
  s.store.createOp({ id: 'op-stuck', kind: 'pair', owner: 'bot:arb', asset: 'XAU', plan: {} });
  s.store.updateOp('op-stuck', { status: 'running', step: 'leg_b_sent', detail: JSON.stringify({ opId: 'op-stuck' }) });
  assert.equal((await s.call('POST', '/api/op/force-fail', { body: { opId: 'nope', idempotencyKey: key() } })).status, 404);
  assert.equal((await s.call('POST', '/api/op/force-fail', { body: { opId: 'op-stuck' } })).status, 422);
  const r = await s.call('POST', '/api/op/force-fail', { body: { opId: 'op-stuck', idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.equal(s.store.openOps().length, 0);
  assert.ok(s.store.pausedAssets().has('XAU'));
  // the asset no longer has an open op blocking closes
  const c = await s.call('POST', '/api/manual/close', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(c.status, 200, c.text);
  assert.equal(c.json.result.status, 'hedged');
});

test('force-fail refuses an op that is executing right now', async (t) => {
  const s = await setup({ wrapExecutor: (e) => ({ ...e, busy: () => true }) });
  t.after(s.close);
  s.store.createOp({ id: 'op-live', kind: 'pair', owner: 'manual', asset: 'XAU', plan: {} });
  s.store.updateOp('op-live', { status: 'running', step: 'leg_a' });
  const r = await s.call('POST', '/api/op/force-fail', { body: { opId: 'op-live', idempotencyKey: key() } });
  assert.equal(r.status, 409);
  assert.equal(s.store.openOps().length, 1);
});

test('unpause clears the pause and re-baselines; refused while an op is open', async (t) => {
  const s = await setup({ risex: { position: 0.03 }, txflow: { position: -0.01 } });
  t.after(s.close);
  s.fill('risex', 'bot:arb', 0.01);
  s.fill('txflow', 'bot:arb', -0.01);
  s.store.setBaseline('risex', 'XAU', 0);
  s.store.setPaused('XAU', 'external_change');
  s.store.createOp({ id: 'op-open', kind: 'pair', owner: 'bot:arb', asset: 'XAU', plan: {} });
  s.store.updateOp('op-open', { status: 'running' });
  const busy = await s.call('POST', '/api/unpause', { body: { asset: 'XAU' } });
  assert.equal(busy.status, 409);
  assert.ok(s.store.pausedAssets().has('XAU'));
  s.store.updateOp('op-open', { status: 'failed' });
  const r = await s.call('POST', '/api/unpause', { body: { asset: 'XAU' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(s.store.pausedAssets().has('XAU'), false);
  near(s.store.baseline('risex', 'XAU'), 0.02);
  near(s.store.baseline('txflow', 'XAU'), 0);
});

// Real (XAU, 2026-11-24/25): ledger +4/-4 with a flat account; a re-baseline would hide it as "external" and the closes would
// go back to sending reduce-only orders the venue rejects
test('unpause refuses (409 ledger_mismatch) while the account cannot hold what an owner ledger says; nothing is re-baselined', async (t) => {
  const s = await setup({ risex: { position: 0 }, txflow: { position: 0 } });
  t.after(s.close);
  s.fill('risex', 'bot:spread-XAU', 0.01);
  s.fill('txflow', 'bot:spread-XAU', -0.01);
  s.store.setBaseline('risex', 'XAU', 0);
  s.store.setBaseline('txflow', 'XAU', 0);
  s.store.setPaused('XAU', 'position_mismatch');
  const r = await s.call('POST', '/api/unpause', { body: { asset: 'XAU' } });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.error, 'ledger_mismatch');
  assert.ok(s.store.pausedAssets().has('XAU'));
  near(s.store.baseline('risex', 'XAU'), 0);
  near(s.store.baseline('txflow', 'XAU'), 0);
});

test('unpause keeps the pause when a venue cannot be read', async (t) => {
  const s = await setup({
    wrapVenues: (v) => ({ ...v, txflow: { ...v.txflow, positions: async () => { throw new VenueError('txflow', 503, 'txflow caído', 'unavailable'); } } }),
  });
  t.after(s.close);
  s.store.setPaused('XAU', 'external_change');
  const r = await s.call('POST', '/api/unpause', { body: { asset: 'XAU' } });
  assert.equal(r.status, 502);
  assert.ok(s.store.pausedAssets().has('XAU'));
});

test('serves public/tg statically without path traversal', async (t) => {
  const s = await setup();
  t.after(s.close);
  const idx = await s.call('GET', '/', { auth: false });
  assert.equal(idx.status, 200);
  assert.match(idx.headers['content-type'], /text\/html/);
  assert.ok(idx.text.includes('telegram-web-app.js'));
  const js = await s.call('GET', '/app.js', { auth: false });
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);
  for (const p of ['/../../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/..\\..\\package.json']) {
    const r = await s.call('GET', p, { auth: false });
    assert.ok(r.status === 403 || r.status === 404, `${p} -> ${r.status}`);
    assert.ok(!r.text.includes('"dependencies"'), p);
  }
  assert.equal((await s.call('GET', '/missing.js', { auth: false })).status, 404);
});

test('manual close requires an idempotencyKey', async (t) => {
  const s = await setup({ risex: { position: 0.01 }, txflow: { position: -0.01 } });
  t.after(s.close);
  s.fill('risex', 'manual', 0.01);
  s.fill('txflow', 'manual', -0.01);
  const r = await s.call('POST', '/api/manual/close', { body: { asset: 'XAU' } });
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'bad_idempotencyKey');
  assert.equal(s.calls.closePair.length, 0);
});

test('unpause keeps the pause if work started on the asset while re-baselining', async (t) => {
  let s;
  s = await setup({
    apiOpts: {
      rebaseline: async ({ store }) => {
        store.createOp({ id: 'op-race', kind: 'pair', owner: 'bot:arb', asset: 'XAU', plan: {} });
        store.updateOp('op-race', { status: 'running' });
      },
    },
  });
  t.after(s.close);
  s.store.setPaused('XAU', 'external_change');
  const r = await s.call('POST', '/api/unpause', { body: { asset: 'XAU' } });
  assert.equal(r.status, 409);
  assert.ok(s.store.pausedAssets().has('XAU'));

  let busy = false;
  const b = await setup({
    wrapExecutor: (e) => ({ ...e, busy: () => busy }),
    apiOpts: { rebaseline: async () => { busy = true; } },
  });
  t.after(b.close);
  b.store.setPaused('XAU', 'external_change');
  assert.equal((await b.call('POST', '/api/unpause', { body: { asset: 'XAU' } })).status, 409);
  assert.ok(b.store.pausedAssets().has('XAU'));
});

test('close-all walks every asset with bot owners in the store, continues past failures and reports them', async (t) => {
  const seen = [];
  const s = await setup({
    wrapExecutor: (e) => ({
      ...e,
      closePair: async ({ asset, owner }) => {
        seen.push(`${asset}/${owner}`);
        if (owner === 'bot:a') throw new Error('boom');
        if (asset === 'OLD') throw new (await import('../../server/engine/executor.js')).ExecutorRefused('unknown_asset', 'activo desconocido: OLD');
        return { status: 'hedged' };
      },
    }),
  });
  t.after(s.close);
  s.fill('risex', 'bot:a', 0.01);
  s.fill('risex', 'bot:b', 0.02);
  s.fill('risex', 'manual', 0.03);
  s.store.recordFill({ opId: 'seed', venue: 'risex', asset: 'OLD', owner: 'bot:old', qty: 1, px: 1, fee: 0, ts: 1 });
  const r = await s.call('POST', '/api/close-all', { body: { idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(seen.sort(), ['OLD/bot:old', 'XAU/bot:a', 'XAU/bot:b']);
  const by = Object.fromEntries(r.json.results.map((x) => [`${x.asset}/${x.owner}`, x]));
  assert.equal(by['XAU/bot:a'].status, 'error');
  assert.equal(by['XAU/bot:a'].error, 'internal');
  assert.equal(by['XAU/bot:b'].status, 'hedged');
  assert.equal(by['OLD/bot:old'].status, 'error');
  assert.equal(by['OLD/bot:old'].error, 'unknown_asset');
});

test('413 from content-length before reading the body', async (t) => {
  const s = await setup();
  t.after(s.close);
  const big = JSON.stringify({ asset: 'XAU', pad: 'x'.repeat(17 * 1024) });
  const r = await s.call('POST', '/api/manual/pair', { raw: big, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) } });
  assert.equal(r.status, 413);
  assert.equal(s.calls.openPair.length, 0);
});

test('static responses carry a Content-Security-Policy', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.call('GET', '/', { auth: false });
  const csp = r.headers['content-security-policy'];
  assert.ok(csp, 'csp header');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
  assert.match(csp, /connect-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.ok(r.text.includes('keys.js'));
  assert.equal((await s.call('GET', '/keys.js', { auth: false })).status, 200);
});

// ---- final review fixes ----

test('manual legs are IOC only: Gtc / Alo are 422 even with limitPx, nothing executed', async (t) => {
  const s = await setup();
  t.after(s.close);
  const base = { asset: 'XAU', venue: 'txflow', side: 'buy', size: 0.01, limitPx: 4000, reduceOnly: false };
  for (const tif of ['Gtc', 'Alo']) {
    const r = await s.call('POST', '/api/manual/leg', { body: { ...base, tif, idempotencyKey: key() } });
    assert.equal(r.status, 422, tif);
    assert.equal(r.json.error, 'bad_tif');
  }
  assert.equal(s.calls.placeLeg.length, 0);
  // an IOC with a price cap is still accepted
  const ok = await s.call('POST', '/api/manual/leg', { body: { ...base, tif: 'Ioc', limitPx: 4100, idempotencyKey: key() } });
  assert.equal(ok.status, 200, ok.text);
});

test('saved leverage is capped at FS_MAX_LEVERAGE (maxLeverage) and the cap is exposed in state', async (t) => {
  const s = await setup({ apiOpts: { maxLeverage: 3 } });
  t.after(s.close);
  assert.equal((await s.call('POST', '/api/settings', { body: { leverage: 4 } })).status, 422);
  assert.equal(s.store.getSetting('settings', null), null);
  assert.equal((await s.call('POST', '/api/settings', { body: { leverage: 3 } })).status, 200);
  assert.equal((await s.call('GET', '/api/state')).json.maxLeverage, 3);
});

test('initData older than 1 h is refused by default', async (t) => {
  const s = await setup();
  t.after(s.close);
  const fields = { auth_date: String(Math.floor(Date.now() / 1000) - 3700), query_id: 'AAH', user: JSON.stringify({ id: USER, first_name: 'A' }) };
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const old = new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(dcs).digest('hex') }).toString();
  assert.equal((await s.call('GET', '/api/state', { auth: old })).status, 401);
});

test('mini app: manual imbalance shown next to the bot one, IOC-only leg form, honest force-fail warning', async (t) => {
  const s = await setup();
  t.after(s.close);
  s.store.recordFill({ opId: 'x', venue: 'risex', asset: 'XAU', owner: 'manual', qty: 0.02, px: 4050, fee: 0, ts: 1 });
  const st = await s.call('GET', '/api/state');
  near(st.json.assets.find((a) => a.asset === 'XAU').imbalanceManual, 0.02);
  const js = (await s.call('GET', '/app.js', { auth: false })).text;
  assert.ok(js.includes('DESCUADRE MANUAL') && js.includes('a.imbalanceManual'));
  assert.ok(/EXTERNA/.test(js) && /REANUDAR/.test(js));
  const html = (await s.call('GET', '/', { auth: false })).text;
  assert.ok(!/value="(Gtc|Alo)"/.test(html) && !html.includes('limitPx'));
});

// ---------- estrategia de spread ----------

const spreadFactory = (config = {}) => ({ executor, venues, store, now, alert, otherActive }) => createSpreadArb({
  otherActive, store, executor, venues, registry, collector: { fresh: () => true }, alert, now, viewRefreshMs: 0, openCooldownMs: 0,
  limits: { maxLegNotionalUsd: 1000 }, getLeverage: () => 10,
  config: { assets: ['XAU'], defaults: { size: 0.01 }, ...config },
});
function seedSpreads(s, hours = 7) {
  const n = Math.floor(hours * 360);
  for (let i = 0; i < n; i++) {
    s.store.insertSpread({
      asset: 'XAU', ts: s.clock.t - 10_000 - (n - 1 - i) * 10_000, buyRisexPct: (i % 100) / 99 * 0.2 - 0.2, sellRisexPct: ((i * 7) % 100) / 99 * 0.2 - 0.2,
      risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41,
    });
  }
}
const pushSpread = (s, buy, sell) => s.store.insertSpread({
  asset: 'XAU', ts: s.clock.t, buyRisexPct: buy, sellRisexPct: sell, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41,
});

test('spread endpoints need initData like the rest of the API', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  for (const [m, p, body] of [['GET', '/api/spread'], ['GET', '/api/spread/cycles'], ['GET', '/api/spread/paper'], ['POST', '/api/spread/start', { asset: 'XAU', idempotencyKey: key() }], ['POST', '/api/spread/stop', { asset: 'XAU', idempotencyKey: key() }], ['POST', '/api/spread/config', { asset: 'XAU', size: 0.02 }]]) {
    const r = await s.call(m, p, { auth: false, body });
    assert.equal(r.status, 401, `${m} ${p}`);
  }
  assert.equal(s.store.getSetting('spread:XAU', null), null);
  const wrong = await s.call('GET', '/api/spread', { auth: initData({ userId: 7 }) });
  assert.equal(wrong.status, 401);
});

test('without a strategy wired the spread endpoints answer 404', async (t) => {
  const s = await setup();
  t.after(s.close);
  const r = await s.call('GET', '/api/spread');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'no_spread');
});

test('GET /api/spread returns state, zones, paper table and the strategy cycles', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  seedSpreads(s);
  pushSpread(s, -0.1, -0.1);
  await s.spread.tick();
  const r = await s.call('GET', '/api/spread?asset=XAU');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.assets, ['XAU']);
  const st = r.json.spread;
  assert.equal(st.asset, 'XAU');
  assert.equal(st.enabled, false);
  assert.equal(st.cfg.percentile, 90);
  assert.equal(st.zones.histogram.buy.counts.length, 40);
  assert.equal(st.paper.length, 5);
  assert.equal(st.cycle, null);
  assert.ok(!r.text.includes(SIGNER_KEY));
  const dflt = await s.call('GET', '/api/spread'); // asset defaults to the first one
  assert.equal(dflt.json.spread.asset, 'XAU');
  assert.equal((await s.call('GET', '/api/spread?asset=CL')).status, 422);
  const paper = await s.call('GET', '/api/spread/paper?asset=XAU');
  assert.equal(paper.status, 200);
  assert.deepEqual(paper.json.paper.map((p) => p.targetPct), [25, 50, 75, 100, 150]);
  assert.ok(Math.abs(paper.json.feesPct - 0.1455) < 1e-9);
  const cyc = await s.call('GET', '/api/spread/cycles?asset=XAU&mode=paper&limit=5');
  assert.equal(cyc.status, 200);
  assert.deepEqual(cyc.json.cycles, []);
  assert.equal((await s.call('GET', '/api/spread/cycles?mode=other')).status, 422);
  assert.equal((await s.call('GET', '/api/spread/cycles?limit=0')).status, 422);
});

test('start arms the strategy, which then opens through the executor; a repeated key executes once', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  seedSpreads(s);
  const body = { asset: 'XAU', idempotencyKey: key() };
  const a = await s.call('POST', '/api/spread/start', { body });
  assert.equal(a.status, 200, a.text);
  assert.equal(a.json.spread.enabled, true);
  const b = await s.call('POST', '/api/spread/start', { body });
  assert.equal(b.status, 409);
  assert.equal(b.json.error, 'duplicada');
  pushSpread(s, 0.3, -0.3);
  await s.spread.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.calls.openPair[0].owner, 'bot:spread-XAU');
  const st = await s.call('GET', '/api/spread');
  assert.equal(st.json.spread.cycle.direction, 'buyRisex');
});

test('start with an invalid size is a 422 that does not consume the key', async (t) => {
  const s = await setup({ makeSpread: spreadFactory({ defaults: { size: 0.0005 } }) });
  t.after(s.close);
  const body = { asset: 'XAU', idempotencyKey: key() };
  const r = await s.call('POST', '/api/spread/start', { body });
  assert.equal(r.status, 422);
  assert.equal(r.json.error, 'bad_size');
  assert.equal(s.store.getSetting('spread:XAU', null), null);
  const fixed = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', size: 0.01 } });
  assert.equal(fixed.status, 200, fixed.text);
  const again = await s.call('POST', '/api/spread/start', { body });
  assert.equal(again.status, 200, again.text); // same key: the failed attempt did not consume it
});

test('stop closes the open cycle through closePair and leaves the strategy disabled', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  seedSpreads(s);
  await s.call('POST', '/api/spread/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  pushSpread(s, 0.3, -0.3);
  await s.spread.tick();
  near(s.fr.state.position, 0.01);
  const body = { asset: 'XAU', idempotencyKey: key() };
  const r = await s.call('POST', '/api/spread/stop', { body });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.result.status, 'hedged');
  assert.equal(r.json.spread.enabled, false);
  assert.equal(r.json.spread.cycle, null);
  assert.deepEqual(s.calls.closePair, [{ asset: 'XAU', owner: 'bot:spread-XAU' }]);
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  const dup = await s.call('POST', '/api/spread/stop', { body });
  assert.equal(dup.status, 409);
  assert.equal(s.calls.closePair.length, 1);
  const hist = await s.call('GET', '/api/spread/cycles?asset=XAU');
  assert.equal(hist.json.cycles.length, 1);
  assert.equal(hist.json.cycles[0].reason, 'parada');
});

test('config changes size, target, percentile and caps; invalid values are 422 and change nothing', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  const ok = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', size: 0.02, targetPct: 75, percentile: 95, maxLossPct: 2, maxCycleHours: 6, minHours: 4, closeOnMaxHours: true } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.cfg, { size: 0.02, targetPct: 75, percentile: 95, minHours: 4, maxCycleHours: 6, closeOnMaxHours: true, maxLossPct: 2, slippageAlertBps: 5, maxAdverseFundingApr: 30, useMaker: false, evFilter: false, evPercentile: 75, maxDailyCostUsd: 0, rule: 'percentile', bandWindowH: 12, bandHalfBps: 6.1, bandMaxWidthBps: 3.7, bandTolBps: 1.5, bandPersistS: 2, bandMaxCostBps: 5, bandFundingBias: false, bandFundingMinApr: 3, bandUnfundedHalfBps: 0, lossConfirmS: 90, lossMaxWidthBps: 10, lossTolBps: 10, lossLimitS: 300, volPauseWidthBps: 20, volPauseMoveBps: 30, volPauseS: 120 });
  assert.equal(s.store.getSetting('spread:XAU').cfg.percentile, 95);
  for (const bad of [{ size: 0 }, { size: 'a' }, { targetPct: -5 }, { percentile: 20 }, { percentile: 100 }, { minHours: 100 }, { maxLossPct: 0 }, { closeOnMaxHours: 1 }, { slippageAlertBps: -1 }, { maxAdverseFundingApr: -1 }, { nope: 1 }, {}]) {
    const r = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', ...bad } });
    assert.equal(r.status, 422, JSON.stringify(bad));
  }
  assert.equal(s.store.getSetting('spread:XAU').cfg.size, 0.02);
  const cap = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', size: 5 } });
  assert.equal(cap.status, 200); // no price yet: the cap is checked once there is one (and by the executor on every open)
  seedSpreads(s, 1);
  const over = await s.call('POST', '/api/spread/config', { body: { asset: 'XAU', size: 10 } });
  assert.equal(over.status, 422);
  assert.equal(over.json.error, 'notional_cap');
});

test('close-all also disables the strategy so it does not reopen what was just closed', async (t) => {
  const s = await setup({ makeSpread: spreadFactory() });
  t.after(s.close);
  seedSpreads(s);
  await s.call('POST', '/api/spread/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  pushSpread(s, 0.3, -0.3);
  await s.spread.tick();
  const r = await s.call('POST', '/api/close-all', { body: { idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.results.map((x) => [x.owner, x.status]), [['bot:spread-XAU', 'hedged']]);
  assert.equal(s.spread.status('XAU').enabled, false);
  s.clock.t += 1000;
  pushSpread(s, 0.5, -0.5);
  await s.spread.tick();
  assert.equal(s.calls.openPair.length, 1);
});

// ---------- farmeo ----------

test('GET /api/farming needs initData and returns volume, fees, funding and VIP progress from the real fills', async (t) => {
  const s = await setup();
  t.after(s.close);
  assert.equal((await s.call('GET', '/api/farming', { auth: false })).status, 401);
  const now = Date.now();
  s.store.insertVenueFill({ venue: 'txflow', venueId: 'a', asset: 'XAU', ts: now - 1000, side: 'buy', qty: 2, px: 4000, fee: 3.42, liquidity: 'taker', raw: {} });
  s.store.insertVenueFill({ venue: 'risex', venueId: 'b', asset: 'XAU', ts: now - 1000, side: 'sell', qty: 2, px: 4000, fee: 2.4, liquidity: 'taker', raw: {} });
  s.store.upsertVenueFunding({ venue: 'risex', venueId: 'f', asset: 'XAU', ts: now - 1000, amount: -0.25, settled: true, raw: {} });
  const r = await s.call('GET', '/api/farming');
  assert.equal(r.status, 200, r.text);
  const f = r.json.farming;
  near(f.venues.txflow.d7.volume, 8000);
  near(f.venues.risex.d7.fees, 2.4);
  near(f.venues.risex.d7.funding, -0.25);
  near(f.total.d7.volume, 16000);
  near(f.total.d7.netCost, 3.42 + 2.4 + 0.25);
  assert.equal(f.vip.targetUsd, 5_000_000);
  assert.equal(f.vip.partial, true);
  assert.ok(!r.text.includes('raw'));
  // both costs are served: fees − funding, and the real one (fees − funding − price PnL of the cycles)
  near(f.total.d7.pricePnl, 0);
  near(f.total.d7.realCost, f.total.d7.netCost);
  assert.deepEqual(f.total.d7.cycles, { withReal: 0, withoutReal: 0 });
});

// ---------- pata maker ----------

test('maker endpoints answer 409 maker_disabled without consuming the key while FS_MAKER_ENABLED=0; the state says so', async (t) => {
  const s = await setup();
  t.after(s.close);
  assert.equal((await s.call('GET', '/api/state')).json.maker.enabled, false);
  const body = { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: key() };
  const r = await s.call('POST', '/api/manual/pair-maker', { body });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'maker_disabled');
  const c = await s.call('POST', '/api/manual/close-maker', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(c.status, 409);
  assert.equal(s.fr.state.posted.length, 0);
  // it needs auth like everything else
  assert.equal((await s.call('POST', '/api/manual/pair-maker', { auth: false, body })).status, 401);
  // the same key is still usable once the maker leg is enabled (it was not consumed)
  assert.equal(s.store.seenIdempotencyKey(`api:${body.idempotencyKey}`), false);
});

test('with the maker leg enabled the manual maker pair runs through the executor as owner manual; a resting order that never fills ends cleanly', async (t) => {
  const s = await setup({
    apiOpts: { makerEnabled: true },
    wrapExecutor: (ex) => ex,
  });
  t.after(s.close);
  // the setup executor was built without maker: build one with it on the same venues/store
  const exec = createExecutor({
    venues: s.venues, store: s.store, registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 }, alert: () => {},
    sleep: async () => {}, maker: { enabled: true, lifeMs: 3000, pollMs: 1000, maxReprices: 0, placeGraceMs: 0 },
  });
  const calls = [];
  const handler = createApi({
    executor: { ...exec, openPairMaker: (a) => { calls.push(a); return exec.openPairMaker(a); } }, store: s.store, venues: s.venues, registry,
    botToken: TOKEN, allowedUserIds: new Set([USER]), publicDir: PUBLIC_DIR, defaults: { leverage: 10, maxLegNotionalUsd: 1000 }, env: {}, makerEnabled: true,
  });
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const { port } = server.address();
  const post = (path, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-init-data': initData() } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(data);
  });
  const k = key();
  const r = await post('/api/manual/pair-maker', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: k });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.result.status, 'failed'); // nothing filled the resting order: no exposure
  assert.match(r.json.result.note, /no se ejecutó/);
  assert.equal(calls[0].owner, 'manual');
  assert.deepEqual(s.fr.state.openOrders, []); // cancelled and confirmed gone
  assert.equal(s.fr.state.position, 0);
  assert.equal(s.fx.state.position, 0);
  const again = await post('/api/manual/pair-maker', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: k });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'duplicada');
});

// ---------- estrategia de carry de funding ----------

const HOUR_MS = 3_600_000;
const carryFactory = (config = {}) => ({ executor, venues, store, now, alert, otherActive }) => createFundingCarry({
  store, executor, venues, registry, collector: { fresh: () => true }, alert, now, openCooldownMs: 0, closeRetryMs: 0, otherActive,
  limits: { maxLegNotionalUsd: 1000 }, getLeverage: () => 10, config: { assets: ['XAU'], defaults: { size: 0.01 }, ...config },
});
// 24 h of funding (RISEx 10 % APR, TxFlow 40 %) and a fresh spread row consistent with the books of the doubles
function seedCarry(s) {
  const nextB = (t) => (Math.floor(t / HOUR_MS) + 1) * HOUR_MS;
  for (let i = 288; i >= 0; i--) {
    const ts = s.clock.t - i * 300_000;
    for (const [venue, apr] of [['risex', 10], ['txflow', 40]]) s.store.insertFundingRate({ asset: 'XAU', venue, ts, rate: apr / 100 / 8760, intervalMs: HOUR_MS, apr, nextTs: nextB(ts) });
  }
  s.store.insertSpread({ asset: 'XAU', ts: s.clock.t, buyRisexPct: 0.01, sellRisexPct: -0.01, risexBid: 4050.26, risexAsk: 4050.69, txflowBid: 4046.75, txflowAsk: 4047.41 });
}

test('carry endpoints need initData like the rest of the API, and answer 404 when no carry is wired', async (t) => {
  const s = await setup({ makeCarry: carryFactory() });
  t.after(s.close);
  for (const [m, p, body] of [['GET', '/api/carry'], ['GET', '/api/carry/cycles'], ['GET', '/api/carry/paper'], ['POST', '/api/carry/start', { asset: 'XAU', idempotencyKey: key() }], ['POST', '/api/carry/stop', { asset: 'XAU', idempotencyKey: key() }], ['POST', '/api/carry/config', { asset: 'XAU', minApr: 8 }]]) {
    const r = await s.call(m, p, { auth: false, body });
    assert.equal(r.status, 401, `${m} ${p}`);
  }
  assert.equal(s.store.getSetting('carry:XAU', null), null);
  const n = await setup();
  t.after(n.close);
  const r = await n.call('GET', '/api/carry');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'no_carry');
});

test('GET /api/carry returns the funding by direction (current / 24 h / 7 d), the next payment, entry checks, totals and the paper table', async (t) => {
  const s = await setup({ makeCarry: carryFactory() });
  t.after(s.close);
  seedCarry(s);
  await s.carry.tick();
  const r = await s.call('GET', '/api/carry?asset=XAU');
  assert.equal(r.status, 200, r.text);
  const c = r.json.carry;
  assert.equal(c.asset, 'XAU');
  assert.equal(c.enabled, false);
  assert.equal(c.why, 'parada');
  assert.ok(Math.abs(c.funding.directions.buyRisex.h24 - 30) < 1e-6);
  assert.ok(Math.abs(c.funding.directions.sellRisex.h24 + 30) < 1e-6);
  assert.ok(c.funding.nextRisex > s.clock.t);
  assert.equal(c.position, null);
  assert.equal(c.paper.length, 3);
  assert.deepEqual(r.json.assets, ['XAU']);
  const paper = await s.call('GET', '/api/carry/paper?asset=XAU');
  assert.equal(paper.json.paper.length, 3);
  const bad = await s.call('GET', '/api/carry?asset=BTC');
  assert.equal(bad.status, 422);
});

test('POST /api/carry/start opens on the next tick (owner bot:carry-XAU); each idempotency key works once; stop closes the pair', async (t) => {
  const s = await setup({ makeCarry: carryFactory() });
  t.after(s.close);
  seedCarry(s);
  const k = key();
  const st = await s.call('POST', '/api/carry/start', { body: { asset: 'XAU', idempotencyKey: k } });
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.carry.enabled, true);
  const again = await s.call('POST', '/api/carry/start', { body: { asset: 'XAU', idempotencyKey: k } });
  assert.equal(again.status, 409);
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  assert.equal(s.calls.openPair[0].owner, 'bot:carry-XAU');
  const pos = (await s.call('GET', '/api/carry?asset=XAU')).json.carry.position;
  assert.equal(pos.direction, 'buyRisex');
  const stop = await s.call('POST', '/api/carry/stop', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(stop.status, 200, stop.text);
  assert.equal(stop.json.result.status, 'hedged');
  assert.equal(s.calls.closePair[0].owner, 'bot:carry-XAU');
  const cyc = await s.call('GET', '/api/carry/cycles?asset=XAU&mode=real');
  assert.equal(cyc.json.cycles.length, 1);
  assert.equal(cyc.json.cycles[0].reason, 'parada');
  const badMode = await s.call('GET', '/api/carry/cycles?asset=XAU&mode=x');
  assert.equal(badMode.status, 422);
});

test('POST /api/carry/config validates (422 consumes nothing), persists and refuses unknown fields; start is refused while the spread strategy is active in the asset', async (t) => {
  const s = await setup({ makeSpread: spreadFactory(), makeCarry: carryFactory() });
  t.after(s.close);
  const bad = await s.call('POST', '/api/carry/config', { body: { asset: 'XAU', minApr: -3, idempotencyKey: key() } });
  assert.equal(bad.status, 422);
  const unknown = await s.call('POST', '/api/carry/config', { body: { asset: 'XAU', nope: 1 } });
  assert.equal(unknown.status, 422);
  const empty = await s.call('POST', '/api/carry/config', { body: { asset: 'XAU' } });
  assert.equal(empty.status, 422);
  assert.equal(empty.json.error, 'empty_patch');
  const ok = await s.call('POST', '/api/carry/config', { body: { asset: 'XAU', minApr: 8, rotate: true, flipApr: 3 } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.cfg.minApr, 8);
  assert.equal(s.store.getSetting('carry:XAU').cfg.rotate, true);
  // exclusion: the spread is enabled in XAU → the carry cannot start (409) and the key is not consumed
  seedSpreads(s);
  await s.call('POST', '/api/spread/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  const k = key();
  const refused = await s.call('POST', '/api/carry/start', { body: { asset: 'XAU', idempotencyKey: k } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'exclusive');
  assert.equal(s.carry.status('XAU').enabled, false);
  // and the other way round
  await s.call('POST', '/api/spread/stop', { body: { asset: 'XAU', idempotencyKey: key() } });
  const go = await s.call('POST', '/api/carry/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(go.status, 200, go.text);
  const back = await s.call('POST', '/api/spread/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  assert.equal(back.status, 409);
  assert.equal(back.json.error, 'exclusive');
});

test('close-all also leaves the carry stopped so it does not reopen what was just closed', async (t) => {
  const s = await setup({ makeCarry: carryFactory() });
  t.after(s.close);
  seedCarry(s);
  await s.call('POST', '/api/carry/start', { body: { asset: 'XAU', idempotencyKey: key() } });
  await s.carry.tick();
  assert.equal(s.calls.openPair.length, 1);
  const r = await s.call('POST', '/api/close-all', { body: { idempotencyKey: key() } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.results.map((x) => [x.owner, x.status]), [['bot:carry-XAU', 'hedged']]);
  assert.equal(s.carry.status('XAU').enabled, false);
});
