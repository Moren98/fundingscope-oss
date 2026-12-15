import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createHmac } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { openStore } from '../../server/engine/store.js';
import { loadConfig } from '../../server/engine/config.js';
import { startEngine, withTimeout, estadoText } from '../../server/engine/main.js';
import { createFakeRisex, createFakeTxflow, newAgent, keepAlive } from './fakes.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const TX_ACCOUNT = '0x2222222222222222222222222222222222222222';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const TG_TOKEN = '123456:TEST-token';

function makeEnv(agentKey, extra = {}) {
  return {
    FS_TXFLOW_ACCOUNT: TX_ACCOUNT,
    FS_TXFLOW_AGENT_KEY: agentKey,
    FS_RISEX_ACCOUNT: ACCOUNT,
    FS_RISEX_SIGNER_KEY: SIGNER_KEY,
    FS_ENGINE_DB: ':memory:',
    FS_ENGINE_PORT: '0',
    FS_TXFLOW_MIN_GAP_MS: '1', // los tests no necesitan el ritmo de producción (250 ms)
    FS_TG_BOT_TOKEN: TG_TOKEN,
    FS_TG_CHAT_IDS: '42,43',
    FS_TG_WEBAPP_URL: 'https://example.test/tg/',
    ...extra,
  };
}

// Fake Telegram Bot API: records every call; getUpdates hangs until aborted (long poll).
function fakeTelegram() {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    if (u.hostname !== 'api.telegram.org') throw new Error(`fake telegram: wrong host ${u.hostname}`);
    const method = u.pathname.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'getUpdates') {
      return new Promise((_, reject) => {
        const s = init.signal;
        const onAbort = () => reject(new Error('aborted'));
        if (s?.aborted) onAbort(); else s?.addEventListener('abort', onAbort, { once: true });
      });
    }
    if (!['sendMessage', 'setChatMenuButton'].includes(method)) throw new Error(`fake telegram: unknown method ${method}`);
    return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
  }
  return { fetchImpl, calls, sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text) };
}

// One fetch for the venues, routed by host to the strict doubles.
function venueRouter(fr, fx) {
  return (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'api.rise.trade') return fr.fetchImpl(url, init);
    if (host === 'api.txflow.com') return fx.fetchImpl(url, init);
    throw new Error(`unexpected host ${host}`);
  };
}

function setup({ env = {}, risex = {}, txflow = {} } = {}) {
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, ...risex });
  const fx = createFakeTxflow({ agentAddress: agent.address, ...txflow });
  const tg = fakeTelegram();
  const logs = [];
  const config = loadConfig(makeEnv(agent.key, env));
  const deps = { fetchImpl: venueRouter(fr, fx), telegramFetchImpl: tg.fetchImpl, log: (...a) => logs.push(a.join(' ')) };
  return { agent, fr, fx, tg, logs, config, deps };
}

// The directory is removed after the engine (registered later, so run later) has closed the database.
const tmpDb = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-engine-'));
  return { path: join(dir, 'engine.db'), remove: () => rmSync(dir, { recursive: true, force: true }) };
};

// Valid Telegram initData for chat/user 42 (FS_TG_CHAT_IDS) signed with TG_TOKEN.
function initData(token = TG_TOKEN, userId = 42) {
  const fields = { auth_date: String(Math.floor(Date.now() / 1000) - 5), query_id: 'AAH', user: JSON.stringify({ id: userId, first_name: 'A' }) };
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...fields, hash: createHmac('sha256', secret).update(dcs).digest('hex') }).toString();
}

const get = (port, path, headers = {}) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end();
});

// An op the process left with an order in flight: the RISEx IOC landed (position 0.02), nothing recorded yet.
function seedInterruptedLeg(store) {
  const st = {
    opId: 'op-crash', kind: 'leg', asset: 'XAU', owner: 'manual',
    plan: { venue: 'risex', side: 'buy', size: 0.02, tif: 'Ioc', limitPx: null, reduceOnly: false },
    before: { risex: 0, txflow: null }, fillSeq: 0, rec: { risex: 0, txflow: 0 }, attempts: { risex: 1, txflow: 0 },
    px: { risex: 4050.69 }, phase: 'start', pending: { venue: 'risex', side: 'buy', size: 0.02 }, aRung: -1,
  };
  store.createOp({ id: st.opId, kind: 'leg', owner: 'manual', asset: 'XAU', plan: st.plan });
  store.updateOp(st.opId, { status: 'running', step: 'leg_sent', detail: JSON.stringify(st) });
}

test('startup resumes an interrupted op before serving', async (t) => {
  const s = setup({ risex: { position: 0.02 } });
  const db = tmpDb();
  const seed = openStore(db.path);
  seedInterruptedLeg(seed);
  seed.close();

  const engine = await startEngine({ ...s.config, dbPath: db.path }, s.deps);
  t.after(async () => { await engine.stop(); db.remove(); });
  // startEngine resolves only once the server listens: by then the op must already be finished
  const ops = engine.store.openOps();
  assert.equal(ops.length, 0);
  assert.ok(Math.abs(engine.store.ownedQty('risex', 'XAU', 'manual') - 0.02) < 1e-9);
  assert.equal(s.fr.state.posted.length, 0); // nothing re-sent
  const started = s.tg.sent().find((m) => m.startsWith('🟢'));
  assert.ok(started, 'engine_started alert sent');
  assert.match(started, /Motor arrancado/);
  assert.match(started, /RISEx no aplicó el apalancamiento/);

  const r = await get(engine.port, '/api/state', { 'x-telegram-init-data': initData() });
  assert.equal(r.status, 200, r.text);
  const body = JSON.parse(r.text);
  assert.equal(body.ok, true);

  await engine.stop(); // idempotent: the after hook calls it again
  assert.ok(!s.logs.join('\n').includes(s.agent.key.slice(2)));
});

test('missing agent key fails fast without printing it', async () => {
  const agent = newAgent();
  assert.throws(() => loadConfig(makeEnv(undefined)), (e) => /FS_TXFLOW_AGENT_KEY/.test(e.message));
  const bad = `${agent.key}ff`; // 66 hex: invalid, and must never be echoed
  assert.throws(() => loadConfig(makeEnv(bad)), (e) => /FS_TXFLOW_AGENT_KEY/.test(e.message) && !e.message.includes(bad.slice(2, 40)));
  const badSigner = `0x${'zz'.repeat(32)}`;
  assert.throws(() => loadConfig({ ...makeEnv(agent.key), FS_RISEX_SIGNER_KEY: badSigner }),
    (e) => /FS_RISEX_SIGNER_KEY/.test(e.message) && !e.message.includes('zzzz'));
  assert.throws(() => loadConfig({ ...makeEnv(agent.key), FS_RISEX_ACCOUNT: 'nope' }), /FS_RISEX_ACCOUNT/);
  assert.throws(() => loadConfig({ ...makeEnv(agent.key), FS_TXFLOW_ACCOUNT: undefined }), /FS_TXFLOW_ACCOUNT/);

  // startEngine re-validates a hand-built config before touching anything
  const s = setup();
  await assert.rejects(startEngine({ ...s.config, txflow: { ...s.config.txflow, agentKey: bad } }, s.deps),
    (e) => /FS_TXFLOW_AGENT_KEY/.test(e.message) && !e.message.includes(bad.slice(2, 40)));
  assert.equal(s.fr.requests.length + s.fx.requests.length, 0);
});

test('dev-noauth is refused in production, and Telegram is required without it', async () => {
  const agent = newAgent();
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_ENGINE_DEV_NOAUTH: '1', NODE_ENV: 'production' })), /production/);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_TG_BOT_TOKEN: undefined })), /FS_TG_BOT_TOKEN/);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_TG_CHAT_IDS: '' })), /FS_TG_CHAT_IDS/);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_TG_CHAT_IDS: '42,abc' })), /FS_TG_CHAT_IDS/);
  // without Telegram, dev mode is accepted outside production
  const cfg = loadConfig(makeEnv(agent.key, { FS_TG_BOT_TOKEN: undefined, FS_ENGINE_DEV_NOAUTH: '1' }));
  assert.equal(cfg.devNoAuth, true);
  assert.equal(cfg.telegram, null);
  const s = setup();
  await assert.rejects(startEngine({ ...s.config, devNoAuth: true, nodeEnv: 'production' }, s.deps), /production/);
});

test('config defaults and env values', () => {
  const agent = newAgent();
  const c = loadConfig({ ...makeEnv(agent.key), FS_ENGINE_DB: undefined, FS_ENGINE_PORT: undefined });
  assert.equal(c.dbPath, 'data/engine.db');
  assert.equal(c.port, 5180);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.leverage, 10);
  assert.deepEqual(c.assets, ['XAU']);
  assert.deepEqual(c.telegram.chatIds, [42, 43]);
  assert.equal(c.venueTimeoutMs, 10000);
  const d = loadConfig(makeEnv(agent.key, { FS_LEVERAGE: '5', FS_MAX_LEG_NOTIONAL_USD: '80', FS_MAX_SLIPPAGE_BPS: '20', FS_ENGINE_ASSETS: 'XAU, BTC' }));
  assert.equal(d.leverage, 5);
  assert.equal(d.maxLegNotionalUsd, 80);
  assert.equal(d.maxSlippageBps, 20);
  assert.deepEqual(d.assets, ['XAU', 'BTC']);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_LEVERAGE: '30' })), /FS_LEVERAGE/);
  // nothing in the config's printable form carries a key
  const shown = JSON.stringify(c);
  assert.ok(!shown.includes(agent.key.slice(2)) && !shown.includes(SIGNER_KEY.slice(2)));
});

test('settings saved from the mini app override env defaults at start', async (t) => {
  const s = setup({ env: { FS_LEVERAGE: '10', FS_MAX_LEG_NOTIONAL_USD: '50' } });
  const db = tmpDb();
  const seed = openStore(db.path);
  seed.setSetting('settings', { leverage: 7, maxLegNotionalUsd: 123 });
  seed.close();
  const engine = await startEngine({ ...s.config, dbPath: db.path }, s.deps);
  t.after(async () => { await engine.stop(); db.remove(); });
  assert.deepEqual(s.fx.state.leverage, { leverage: 7, marginMode: 'cross' });
  const rxLev = s.fr.requests.find((r) => r.url.endsWith('/v1/account/leverage'));
  assert.equal(rxLev.body.leverage, '7');
  const started = s.tg.sent().find((m) => m.startsWith('🟢'));
  assert.match(started, /7x/);
  assert.match(started, /123 USD/);
  assert.ok(s.logs.some((l) => /7x/.test(l) && /123 USD/.test(l)), s.logs.join('\n'));
});

test('a TxFlow leverage failure alerts and the engine still starts', async (t) => {
  const s = setup();
  s.fx.state.rejectNext = { code: 27004, message: 'Cannot update leverage while you have open orders' };
  const engine = await startEngine(s.config, s.deps);
  t.after(() => engine.stop());
  assert.ok(s.tg.sent().some((m) => m.startsWith('🟠') && /TxFlow|txflow/.test(m) && /apalancamiento/.test(m)), s.tg.sent().join('\n'));
  assert.ok(s.tg.sent().some((m) => m.startsWith('🟢')));
  assert.ok(s.tg.calls.some((c) => c.method === 'setChatMenuButton'));
});

test('startup without Telegram in dev mode sends alerts to the log', async (t) => {
  const s = setup({ env: { FS_TG_BOT_TOKEN: undefined, FS_ENGINE_DEV_NOAUTH: '1' } });
  const engine = await startEngine(s.config, s.deps);
  t.after(() => engine.stop());
  assert.equal(s.tg.calls.length, 0);
  assert.ok(s.logs.some((l) => /Motor arrancado/.test(l)));
});

test('stop() leaves no open handles: the process exits on its own', () => {
  const fakes = new URL('./fakes.js', import.meta.url).href;
  const main = new URL('../../server/engine/main.js', import.meta.url).href;
  const config = new URL('../../server/engine/config.js', import.meta.url).href;
  const code = `
    import { Wallet } from 'ethers';
    import { createFakeRisex, createFakeTxflow, newAgent } from ${JSON.stringify(fakes)};
    import { startEngine } from ${JSON.stringify(main)};
    import { loadConfig } from ${JSON.stringify(config)};
    const agent = newAgent();
    const fr = createFakeRisex({ signerAddress: new Wallet(${JSON.stringify(SIGNER_KEY)}).address });
    const fx = createFakeTxflow({ agentAddress: agent.address });
    const route = (u, i) => (new URL(u).hostname === 'api.rise.trade' ? fr.fetchImpl(u, i) : fx.fetchImpl(u, i));
    const tg = (u, init) => new URL(u).pathname.endsWith('/getUpdates')
      ? new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }))
      : Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: true }) });
    const cfg = loadConfig({
      FS_TXFLOW_ACCOUNT: ${JSON.stringify(TX_ACCOUNT)}, FS_TXFLOW_AGENT_KEY: agent.key,
      FS_RISEX_ACCOUNT: ${JSON.stringify(ACCOUNT)}, FS_RISEX_SIGNER_KEY: ${JSON.stringify(SIGNER_KEY)},
      FS_ENGINE_DB: ':memory:', FS_ENGINE_PORT: '0', FS_TG_BOT_TOKEN: 'x:y', FS_TG_CHAT_IDS: '1', FS_TG_WEBAPP_URL: 'https://e.test/',
    });
    const engine = await startEngine(cfg, { fetchImpl: route, telegramFetchImpl: tg, log: () => {} });
    await new Promise((r) => setTimeout(r, 300));
    await engine.stop();
    console.log('stopped');
  `;
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { cwd, timeout: 20000, encoding: 'utf8' });
  assert.equal(r.error, undefined, `child did not exit: ${r.error?.message}`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stopped/);
});

test('withTimeout aborts a hung request and honours the caller signal', async () => {
  const hung = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true });
  });
  const f = withTimeout(hung, 30);
  const t0 = Date.now();
  const release = keepAlive(); // AbortSignal.timeout does not hold the event loop in Node 22
  try {
    await assert.rejects(f('https://api.txflow.com/info', { method: 'POST' }), (e) => e.name === 'TimeoutError' || e.name === 'AbortError');
  } finally { release(); }
  assert.ok(Date.now() - t0 < 2000);
  // caller abort wins before the timeout
  const ctl = new AbortController();
  const g = withTimeout(hung, 10000);
  const p = g('https://api.rise.trade/v1/markets', { signal: ctl.signal });
  ctl.abort(new Error('caller'));
  await assert.rejects(p, /caller/);
  // a fast response passes through untouched, with the original init fields
  let seen;
  const ok = withTimeout(async (url, init) => { seen = init; return { ok: true }; }, 1000);
  assert.deepEqual(await ok('https://x.test', { method: 'POST', body: '{}' }), { ok: true });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.body, '{}');
  assert.ok(seen.signal instanceof AbortSignal);
});

test('estado summary lists venues and bot imbalance per asset', async () => {
  const store = openStore(':memory:');
  store.recordFill({ opId: 'x', venue: 'risex', asset: 'XAU', owner: 'bot:arb', qty: 0.02, px: 4050, fee: 0, ts: 1 });
  store.recordFill({ opId: 'x', venue: 'txflow', asset: 'XAU', owner: 'bot:arb', qty: -0.01, px: 4050, fee: 0, ts: 1 });
  const venues = {
    risex: { account: async () => ({ accountValue: 1000.5, maintenanceUsed: 1, positions: [] }) },
    txflow: { account: async () => { throw new Error('caído'); } },
  };
  const text = await estadoText({ venues, store });
  assert.match(text, /RISEx: OK/);
  assert.match(text, /1000\.50/);
  assert.match(text, /TxFlow: error/);
  assert.match(text, /XAU/);
  assert.match(text, /0\.01/);
  store.close();
});

// ---- review fixes ----

const post = (port, path, body, headers = {}) => new Promise((resolve, reject) => {
  const data = JSON.stringify(body);
  const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(data);
});

test('production with Telegram requires an https FS_TG_WEBAPP_URL', () => {
  const agent = newAgent();
  const prod = { NODE_ENV: 'production' };
  assert.throws(() => loadConfig(makeEnv(agent.key, { ...prod, FS_TG_WEBAPP_URL: undefined })),
    (e) => /FS_TG_WEBAPP_URL/.test(e.message) && !e.message.includes(TG_TOKEN));
  assert.throws(() => loadConfig(makeEnv(agent.key, { ...prod, FS_TG_WEBAPP_URL: 'http://example.test/tg/' })), /https/);
  assert.equal(loadConfig(makeEnv(agent.key, prod)).telegram.webAppUrl, 'https://example.test/tg/');
  // outside production a missing URL is still allowed (local work)
  assert.equal(loadConfig(makeEnv(agent.key, { FS_TG_WEBAPP_URL: undefined })).telegram.webAppUrl, null);
});

test('the stored maxLegNotionalUsd reaches the executor', async (t) => {
  // env allows 1000 USD per leg; the mini app saved 50: 0.02 XAU (~81 USD) must be refused
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined, FS_MAX_LEG_NOTIONAL_USD: '1000' } });
  const db = tmpDb();
  const seed = openStore(db.path);
  seed.setSetting('settings', { maxLegNotionalUsd: 50 });
  seed.close();
  const engine = await startEngine({ ...s.config, dbPath: db.path }, s.deps);
  t.after(async () => { await engine.stop(); db.remove(); });
  const r = await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.02, longVenue: 'risex', idempotencyKey: 'abcdefgh-1' });
  assert.equal(r.status, 422, r.text);
  assert.equal(JSON.parse(r.text).error, 'notional_cap');
  assert.equal(s.fr.state.posted.length, 0);
  // below the cap it opens
  const ok = await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'abcdefgh-2' });
  assert.equal(ok.status, 200, ok.text);
});

test('a start failure after alerts exist cleans up and sends engine_error, never engine_started', async () => {
  const blocker = createNetServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const { port } = blocker.address();
  try {
    const s = setup({ env: { FS_ENGINE_PORT: String(port) } });
    await assert.rejects(startEngine(s.config, s.deps), (e) => e.code === 'EADDRINUSE');
    const sent = s.tg.sent();
    assert.ok(!sent.some((m) => m.startsWith('🟢')), sent.join('\n'));
    assert.ok(sent.some((m) => m.startsWith('🟠') && /no arrancó/.test(m)), sent.join('\n'));
    assert.ok(sent.every((m) => !m.includes(s.agent.key.slice(2))));
    // cleanup ran: the long poll was aborted and the loops are stopped (no venue traffic afterwards)
    const polls = s.tg.calls.filter((c) => c.method === 'getUpdates').length;
    const before = s.fr.requests.length + s.fx.requests.length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(s.fr.requests.length + s.fx.requests.length, before);
    assert.equal(s.tg.calls.filter((c) => c.method === 'getUpdates').length, polls);
  } finally {
    await new Promise((r) => blocker.close(r));
  }
});

test('an abort signal during startup stops in order and leaves the op recoverable', async (t) => {
  const s = setup({ risex: { position: 0.02 } });
  const db = tmpDb();
  t.after(() => db.remove());
  const seed = openStore(db.path);
  seedInterruptedLeg(seed);
  seed.close();
  const ctl = new AbortController();
  ctl.abort(); // the signal arrived before any step
  await assert.rejects(startEngine({ ...s.config, dbPath: db.path }, { ...s.deps, signal: ctl.signal }), (e) => e.name === 'StartAborted');
  assert.equal(s.fr.requests.length + s.fx.requests.length, 0);
  const check = openStore(db.path); // the store was closed: reopening works and the op is still there for resume()
  assert.equal(check.openOps().length, 1);
  check.close();
});

test('a stop signal mid-step lets that step finish, then stops before resume()', async (t) => {
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined }, risex: { position: 0.02 } });
  const db = tmpDb();
  t.after(() => db.remove());
  const seed = openStore(db.path);
  seedInterruptedLeg(seed);
  seed.close();
  const ctl = new AbortController();
  const route = s.deps.fetchImpl;
  const fetchImpl = (url, init) => {
    if (String(url).endsWith('/v1/markets')) ctl.abort(); // SIGTERM arrives while the registry is being loaded
    return route(url, init);
  };
  await assert.rejects(startEngine({ ...s.config, dbPath: db.path }, { ...s.deps, fetchImpl, signal: ctl.signal }), (e) => e.name === 'StartAborted');
  assert.ok(s.fx.requests.some((r) => r.body?.type === 'perpMeta')); // the registry step completed
  assert.equal(s.fx.state.leverage, null); // nothing after it ran (resume, then leverage)
  assert.equal(s.fr.state.posted.length, 0);
  const check = openStore(db.path);
  assert.equal(check.openOps().length, 1); // resume() never ran: the op waits for the next start
  check.close();
  assert.ok(s.logs.some((l) => /arranque interrumpido/.test(l)));
  assert.ok(!s.logs.some((l) => /Motor arrancado|no arrancó/.test(l)));
});

test('a stop requested while engine_started is being sent still stops the engine', async () => {
  const s = setup();
  const ctl = new AbortController();
  const tgFetch = (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (String(url).endsWith('/sendMessage') && String(body.text).startsWith('🟢')) {
      // the signal lands while the start alert is in flight; the send then completes normally
      return new Promise((r) => setTimeout(r, 20)).then(() => { ctl.abort(); return s.tg.fetchImpl(url, init); });
    }
    return s.tg.fetchImpl(url, init);
  };
  await assert.rejects(startEngine(s.config, { ...s.deps, telegramFetchImpl: tgFetch, signal: ctl.signal }), (e) => e.name === 'StartAborted');
  assert.ok(s.tg.sent().some((m) => m.startsWith('🟢')));
  const port = Number(s.logs.map((l) => /escuchando en http:\/\/[^:]+:(\d+)/.exec(l)?.[1]).find(Boolean));
  assert.ok(port > 0, s.logs.join('\n'));
  assert.ok(s.logs.some((l) => /\[engine\] parado/.test(l)), s.logs.join('\n'));
  // server closed
  await assert.rejects(get(port, '/api/state'), (e) => e.code === 'ECONNREFUSED');
  // loops and long poll stopped
  const polls = s.tg.calls.filter((c) => c.method === 'getUpdates').length;
  const before = s.fr.requests.length + s.fx.requests.length;
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(s.fr.requests.length + s.fx.requests.length, before);
  assert.equal(s.tg.calls.filter((c) => c.method === 'getUpdates').length, polls);
});

// ---- final review fixes ----

test('FS_MAX_LEVERAGE caps FS_LEVERAGE, its default, and the saved setting', async (t) => {
  const agent = newAgent();
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_MAX_LEVERAGE: '3', FS_LEVERAGE: '5' })),
    (e) => /FS_LEVERAGE=5 supera FS_MAX_LEVERAGE=3/.test(e.message));
  assert.equal(loadConfig(makeEnv(agent.key, { FS_MAX_LEVERAGE: '3' })).leverage, 3); // default 10 capped
  assert.equal(loadConfig(makeEnv(agent.key, { FS_MAX_LEVERAGE: '3', FS_LEVERAGE: '2' })).leverage, 2);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_MAX_LEVERAGE: '30' })), /FS_MAX_LEVERAGE/);
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_MAX_LEVERAGE: 'x' })), /FS_MAX_LEVERAGE/);
  const free = loadConfig(makeEnv(agent.key));
  assert.equal(free.maxLeverage, 25); // not set: the venue max
  assert.equal(free.leverage, 10);
  // a hand-built config above the cap is refused by startEngine too
  const s = setup({ env: { FS_MAX_LEVERAGE: '3' } });
  await assert.rejects(startEngine({ ...s.config, leverage: 5 }, s.deps), /FS_MAX_LEVERAGE=3/);
  // a saved leverage above the cap is ignored (logged) and the capped env value applies; the API refuses it too
  const db = tmpDb();
  const seed = openStore(db.path);
  seed.setSetting('settings', { leverage: 7 });
  seed.close();
  const s2 = setup({ env: { FS_MAX_LEVERAGE: '3' } });
  const engine = await startEngine({ ...s2.config, dbPath: db.path }, s2.deps);
  t.after(async () => { await engine.stop(); db.remove(); });
  assert.ok(s2.logs.some((l) => /ajuste guardado ignorado/.test(l) && /FS_MAX_LEVERAGE=3/.test(l)), s2.logs.join('\n'));
  assert.deepEqual(s2.fx.state.leverage, { leverage: 3, marginMode: 'cross' });
  const r = await post(engine.port, '/api/settings', { leverage: 4 }, { 'x-telegram-init-data': initData() });
  assert.equal(r.status, 422, r.text);
});

test('dev-noauth is refused with a Telegram bot token or a non-loopback bind host', () => {
  const agent = newAgent();
  assert.throws(() => loadConfig(makeEnv(agent.key, { FS_ENGINE_DEV_NOAUTH: '1' })), /FS_TG_BOT_TOKEN/);
  const dev = { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined };
  assert.throws(() => loadConfig(makeEnv(agent.key, { ...dev, FS_ENGINE_HOST: '0.0.0.0' })), /loopback/);
  assert.throws(() => loadConfig(makeEnv(agent.key, { ...dev, FS_ENGINE_HOST: '192.168.1.5' })), /loopback/);
  for (const host of ['127.0.0.1', '::1', 'localhost']) {
    assert.equal(loadConfig(makeEnv(agent.key, { ...dev, FS_ENGINE_HOST: host })).devNoAuth, true, host);
  }
});

test('leverage is set lazily on the first open of an asset not configured at startup, never on a close', async (t) => {
  // XAU is not followed and not in use: startup sets no leverage
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined, FS_ENGINE_ASSETS: 'NOPE', FS_MAX_LEG_NOTIONAL_USD: '1000' } });
  const engine = await startEngine(s.config, s.deps);
  t.after(() => engine.stop());
  const levCalls = () => ({
    risex: s.fr.requests.filter((r) => r.url.endsWith('/v1/account/leverage')).length,
    txflow: s.fx.requests.filter((r) => r.body?.action?.type === 'updateLeverage').length,
  });
  assert.equal(s.fx.state.leverage, null);
  const before = levCalls();
  const r = await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'lazy-lev-1' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(s.fx.state.leverage, { leverage: 10, marginMode: 'cross' });
  const after = levCalls();
  assert.equal(after.risex, before.risex + 1);
  assert.equal(after.txflow, before.txflow + 1);
  // RISEx refusing the permit (applied:false) is noted once, as an orange alert
  assert.ok(s.logs.some((l) => /🟠/.test(l) && /RISEx no aplicó el apalancamiento 10x en XAU/.test(l)), s.logs.join('\n'));
  // second open: already configured in this process; close: never
  await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'lazy-lev-2' });
  await post(engine.port, '/api/manual/close', { asset: 'XAU', idempotencyKey: 'lazy-lev-3' });
  assert.deepEqual(levCalls(), after);
});

test('startup recovers ops before setting leverage', async (t) => {
  const s = setup({ risex: { position: 0.02 } });
  const db = tmpDb();
  const seed = openStore(db.path);
  seedInterruptedLeg(seed);
  seed.close();
  let openAtLeverage = null;
  let store = null;
  const route = s.deps.fetchImpl;
  const fetchImpl = (url, init) => {
    if (openAtLeverage === null && String(url).endsWith('/v1/account/leverage')) {
      const check = openStore(db.path);
      openAtLeverage = check.openOps().length;
      check.close();
    }
    return route(url, init);
  };
  const engine = await startEngine({ ...s.config, dbPath: db.path }, { ...s.deps, fetchImpl });
  store = engine.store;
  t.after(async () => { await engine.stop(); db.remove(); });
  assert.equal(openAtLeverage, 0);
  assert.equal(store.openOps().length, 0);
});

test('stop() that gives up with ops in flight logs and alerts that they resume at next start', async () => {
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined, FS_VENUE_TIMEOUT_MS: '600000' } });
  const route = s.deps.fetchImpl;
  let hung = false;
  const fetchImpl = (url, init) => {
    if (String(url).endsWith('/v1/orders/place')) { hung = true; return new Promise(() => {}); } // leg A never answers
    return route(url, init);
  };
  const engine = await startEngine(s.config, { ...s.deps, fetchImpl, stopWaitMs: 200 });
  post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'stop-inflight-1' }).catch(() => {});
  for (let i = 0; i < 500 && !hung; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(hung);
  await engine.stop();
  assert.ok(s.logs.some((l) => /\[engine\] Parada con operaciones en vuelo/.test(l)), s.logs.join('\n'));
  assert.ok(s.logs.some((l) => /\[alerta\] 🟠 Parada con operaciones en vuelo .*XAU.*se retomarán/.test(l)), s.logs.join('\n'));
});

test('critical liquidation over several watchdog ticks with a moving mark sends ONE red message (sig reaches alerts)', async (t) => {
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined }, risex: { position: 0.02 }, txflow: { position: -0.02 } });
  const db = tmpDb();
  const seed = openStore(db.path);
  seed.recordFill({ opId: 'x', venue: 'risex', asset: 'XAU', owner: 'manual', qty: 0.02, px: 4050, fee: 0, ts: 1 });
  seed.recordFill({ opId: 'x', venue: 'txflow', asset: 'XAU', owner: 'manual', qty: -0.02, px: 4047, fee: 0, ts: 1 });
  seed.close();
  // the mark moves on every portfolio read: 1.10 %, 1.11 %, 1.12 % ... from a liquidation price of 4000
  let reads = 0;
  const route = s.deps.fetchImpl;
  const fetchImpl = (url, init) => {
    if (String(url).includes('/v1/portfolio/details')) {
      const mark = 4044.5 + 0.3 * reads++;
      s.fr.state.rowPatch['17'] = { mark_price: String(mark), liquidation_price: '4000' };
    }
    return route(url, init);
  };
  const engine = await startEngine({ ...s.config, dbPath: db.path }, { ...s.deps, fetchImpl, watchdogMs: 40 });
  t.after(async () => { await engine.stop(); db.remove(); });
  const liqMsgs = () => s.logs.filter((l) => /\[alerta\] 🔴 XAU: a [\d.]+ % de la liquidación en risex/.test(l));
  for (let i = 0; i < 200 && reads < 12; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(reads >= 12, `watchdog ticks ran (${reads} reads)`);
  const marks = new Set(liqMsgs().map((l) => /mark ([\d.]+)/.exec(l)?.[1]));
  assert.equal(liqMsgs().length, 1, s.logs.filter((l) => l.includes('[alerta]')).join('\n'));
  assert.equal(marks.size, 1);
});

test('a lazy leverage failure says the open went ahead at the venue current leverage', async (t) => {
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined, FS_ENGINE_ASSETS: 'NOPE' } });
  const engine = await startEngine(s.config, s.deps);
  t.after(() => engine.stop());
  s.fx.state.rejectNext = { code: 27004, message: 'Cannot update leverage while you have open orders' };
  const r = await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'lazy-fail-1' });
  assert.equal(r.status, 200, r.text);
  assert.ok(s.logs.some((l) => /\[alerta\] 🟠 TxFlow XAU: no se pudo fijar el apalancamiento 10x: .*la apertura sigue adelante con el apalancamiento actual del venue/.test(l)), s.logs.join('\n'));
  assert.ok(s.logs.some((l) => /RISEx no aplicó el apalancamiento 10x en XAU .*la apertura sigue adelante/.test(l)), s.logs.join('\n'));
});

test('the engine syncs the real fills of a manual pair, links them to their op and serves them in /api/farming', async (t) => {
  const s = setup({ env: { FS_ENGINE_DEV_NOAUTH: '1', FS_TG_BOT_TOKEN: undefined, FS_FILLS_POLL_MS: '50', FS_FILLS_FAST_MS: '50' } });
  const engine = await startEngine(s.config, s.deps);
  t.after(() => engine.stop());
  const r = await post(engine.port, '/api/manual/pair', { asset: 'XAU', size: 0.01, longVenue: 'risex', idempotencyKey: 'fills-int-1' });
  assert.equal(r.status, 200, r.text);
  const opId = JSON.parse(r.text).result.opId;
  for (let i = 0; i < 300 && (engine.store.venueFillsOfOp(opId).length < 2); i++) await new Promise((res) => setTimeout(res, 20));
  const linked = engine.store.venueFillsOfOp(opId);
  assert.deepEqual(linked.map((f) => f.venue).sort(), ['risex', 'txflow']);
  assert.deepEqual(linked.map((f) => f.link).sort(), ['cloid', 'window']);
  const farm = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: engine.port, path: '/api/farming', method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
    }).on('error', reject).end();
  });
  assert.ok(farm.farming.venues.risex.today.volume > 30 && farm.farming.venues.txflow.today.volume > 30, JSON.stringify(farm.farming.total));
  assert.ok(farm.farming.venues.risex.today.fees > 0);
});

test('despliegue escalonado: el libro público de RISEx va encendido; el stream privado y los eventos de libro, apagados salvo =1', () => {
  const agent = newAgent();
  const base = makeEnv(agent.key);
  const d = loadConfig(base);
  assert.equal(d.risexBookStream, true);
  assert.equal(d.risexPrivateStream, false);
  assert.equal(d.bookEvents, false);
  const on = loadConfig({ ...base, FS_RISEX_PRIVATE_WS: '1', FS_BOOK_EVENTS: '1' });
  assert.equal(on.risexPrivateStream, true);
  assert.equal(on.bookEvents, true);
  assert.equal(loadConfig({ ...base, FS_RISEX_PRIVATE_WS: '0', FS_BOOK_EVENTS: '0' }).risexPrivateStream, false);
  assert.equal(loadConfig({ ...base, FS_RISEX_WS: '0' }).risexBookStream, false);
});

test('el stream privado de TxFlow (sombra) va apagado salvo FS_TXFLOW_PRIVATE_WS=1', () => {
  const base = makeEnv(newAgent().key);
  assert.equal(loadConfig(base).txflowPrivateStream, false);
  assert.equal(loadConfig({ ...base, FS_TXFLOW_PRIVATE_WS: '0' }).txflowPrivateStream, false);
  assert.equal(loadConfig({ ...base, FS_TXFLOW_PRIVATE_WS: '1' }).txflowPrivateStream, true);
});

test('FS_TXFLOW_WS_FILLS va apagado por defecto y exige FS_TXFLOW_PRIVATE_WS=1', () => {
  const base = makeEnv(newAgent().key);
  assert.equal(loadConfig(base).txflowWsFills, false);
  assert.equal(loadConfig({ ...base, FS_TXFLOW_WS_FILLS: '0' }).txflowWsFills, false);
  assert.equal(loadConfig({ ...base, FS_TXFLOW_PRIVATE_WS: '1', FS_TXFLOW_WS_FILLS: '1' }).txflowWsFills, true);
  assert.throws(() => loadConfig({ ...base, FS_TXFLOW_WS_FILLS: '1' }), /FS_TXFLOW_WS_FILLS=1 exige FS_TXFLOW_PRIVATE_WS=1/);
  assert.throws(() => loadConfig({ ...base, FS_TXFLOW_PRIVATE_WS: '0', FS_TXFLOW_WS_FILLS: '1' }), /exige FS_TXFLOW_PRIVATE_WS=1/);
});

test('FS_TXFLOW_BLOCK_MS: 10 min por defecto; un valor no positivo se rechaza', () => {
  const base = makeEnv(newAgent().key);
  assert.equal(loadConfig(base).txflowBlockMs, 600_000);
  assert.equal(loadConfig({ ...base, FS_TXFLOW_BLOCK_MS: '300000' }).txflowBlockMs, 300_000);
  assert.throws(() => loadConfig({ ...base, FS_TXFLOW_BLOCK_MS: '0' }), /FS_TXFLOW_BLOCK_MS/);
});
