import test from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, verifyTypedData } from 'ethers';
import { createRisexPrivateStream, risexSocketAuth, REGISTER_V2_TYPES } from '../../server/engine/venues/risex-private-stream.js';

const account = '0x1111111111111111111111111111111111111111';
const signerKey = `0x${'cd'.repeat(32)}`;
function setup(opts = {}) {
  const sockets = [], jobs = new Set(), logs = [];
  const clock = { t: 1000 };
  class Socket {
    constructor() { this.sent = []; sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.onclose?.(); }
    push(m) { this.onmessage({ data: JSON.stringify(m) }); }
  }
  const add = (fn, ms, repeat = false) => { const job = { fn, ms, repeat, unref() {} }; jobs.add(job); return job; };
  const timers = { setTimeout: (f, ms) => add(f, ms), clearTimeout: (j) => jobs.delete(j), setInterval: (f, ms) => add(f, ms, true), clearInterval: (j) => jobs.delete(j) };
  const stream = createRisexPrivateStream({ account, signerKey, now: () => clock.t, WebSocketImpl: Socket, timers,
    authenticate: async () => ({ method: 'auth_v2', params: { signature: 'secret' } }), log: (m) => logs.push(m), ...opts });
  const fire = (repeat) => { for (const j of [...jobs]) if (j.repeat === repeat) { if (!repeat) jobs.delete(j); j.fn(); } };
  stream.start();
  return { stream, sockets, jobs, clock, fire, logs };
}
const pos = (size, market_id = '17') => ({ account, market_id, size: String(size), side: 'BUY' });
const snapshot = (rows) => ({ channel: 'positions', type: 'snapshot', data: rows });
const update = (size, block = 100, log = 0) => ({ channel: 'positions', type: 'update', data: [pos(size)], block_number: block, log_index: log });
const trade = (id = 'trade1', size = '0.2', cloid = '123') => ({ channel: 'fills', type: 'update', data: { id, order_id: 'order1', market_id: '17', client_order_id: cloid, side: 'SELL', size, price: '4000' } });
async function ready(opts) {
  const ctx = setup(opts), sock = ctx.sockets[0];
  await sock.onopen();
  sock.push({ method: 'auth_v2', status: 'success' });
  sock.push(snapshot([pos(-0.5)])); // snapshot may precede the subscription acknowledgement
  sock.push({ method: 'subscribe', type: 'subscribed', channel: 'fills', status: 'success' });
  ctx.clock.t += 2000;
  return ctx;
}

test('auth_v2 signs the server nonce under RegisterV2 with the session key', async () => {
  const requests = [];
  const row = { name: 'RISEx', version: '1', chain_id: '123', verifying_contract: account };
  const nonce = 'ab'.repeat(32);
  const frame = await risexSocketAuth({ account, signerKey, fetchImpl: async (url, init) => {
    requests.push({ url, init });
    return { ok: true, json: async () => ({ data: url.includes('eip712-domain') ? row : { nonce } }) };
  } });
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => !r.init.method && !r.init.body));
  const { signer, signature, message } = frame.params;
  assert.equal(verifyTypedData({ name: row.name, version: row.version, chainId: 123, verifyingContract: account }, REGISTER_V2_TYPES,
    { signer, message, nonce: `0x${nonce}` }, signature), new Wallet(signerKey).address);
  assert.equal(frame.method, 'auth_v2');
  assert.equal(frame.params.account, account);
});

test('private stream subscribes only after authentication; signed positions and zero are authoritative', async () => {
  const { stream, sockets } = setup();
  const sock = sockets[0];
  assert.equal(stream.positions(), null);
  await sock.onopen();
  assert.deepEqual(sock.sent.map((m) => m.method), ['auth_v2']);
  sock.push({ method: 'auth_v2', status: 'success' });
  assert.deepEqual(sock.sent.slice(1).map((m) => m.params.channel), ['positions', 'fills']);
  assert.equal(stream.positions(), null);
  sock.push(snapshot([pos(-0.5)]));
  assert.equal(stream.positions().get(17), -0.5);
  const copy = stream.positions(); copy.clear();
  assert.equal(stream.positions().get(17), -0.5);
  sock.push(update(0));
  assert.equal(stream.positions().get(17), 0);
  sock.push(update(0.2, 99));
  sock.push(update(0.3));
  assert.equal(stream.positions().get(17), 0);
  assert.equal(stream.stats().stale, 2);
  stream.stop();
});

test('fills use exact market/client ID and deduplicate deliveries; uncovered history uses REST', async () => {
  const { stream, sockets, clock } = await ready();
  const sock = sockets[0];
  assert.equal(stream.orderFills(17, '123', 999), null);
  sock.push(trade()); sock.push(trade()); sock.push(trade('trade2', '0.1')); sock.push(trade('trade3', '0.8', 'other'));
  assert.ok(Math.abs(stream.orderFills(17, '123', 2000).qty - 0.3) < 1e-10);
  assert.equal(stream.orderFills(17, '123', 2000).trades, 2);
  assert.equal(stream.orderFills(4, '123', 2000).qty, 0);
  assert.equal(stream.stats().duplicates, 1);
  clock.t += 46_000;
  assert.equal(stream.positions(), null);
  assert.equal(stream.orderFills(17, '123', 2000), null);
  stream.stop();
});

test('reading fills before its subscribe ack never creates fictitious coverage', async () => {
  const { stream, sockets } = setup();
  await sockets[0].onopen(); sockets[0].push({ method: 'auth_v2', status: 'success' });
  sockets[0].push(snapshot([]));
  assert.equal(stream.orderFills(17, '123', 2000), null);
  assert.equal(stream.stats().fillsSince, null);
  stream.stop();
});

test('reconnect clears positions and fill coverage, ignores the old socket, stop clears timers', async () => {
  const { stream, sockets, fire, clock, jobs } = await ready();
  const first = sockets[0]; first.push(trade()); first.close();
  assert.equal(stream.positions(), null);
  fire(false);
  await sockets[1].onopen();
  first.push(snapshot([pos(999)]));
  assert.equal(stream.positions(), null);
  sockets[1].push({ method: 'auth_v2', status: 'success' });
  sockets[1].push(snapshot([]));
  sockets[1].push({ method: 'subscribe', channel: 'fills', status: 'success' });
  clock.t += 1;
  assert.deepEqual([...stream.positions()], []);
  assert.equal(stream.orderFills(17, '123', 2000), null);
  stream.stop(); fire(false);
  assert.equal(jobs.size, 0);
  assert.equal(sockets.length, 2);
});

test('invalid data or subscription rejection invalidates session without leaking server text', async () => {
  for (const msg of [snapshot([{ ...pos(1), account: 'foreign' }]), update('bad'), { channel: 'fills', type: 'subscribed', status: 'error', message: 'secret' }]) {
    const { stream, sockets, logs } = await ready();
    sockets[0].push(msg);
    assert.equal(stream.positions(), null);
    assert.ok(logs.every((m) => !m.includes('secret')));
    stream.stop();
  }
});

test('handshake timeout and silence reconnect, quiet healthy positions remain valid with pong', async () => {
  const { stream, sockets, clock, fire } = await ready();
  clock.t += 20_000; sockets[0].push({ method: 'pong' });
  fire(true);
  assert.deepEqual(sockets[0].sent.at(-1), { method: 'ping' });
  assert.ok(stream.positions());
  clock.t += 46_000; fire(true);
  assert.equal(stream.positions(), null);
  fire(false); assert.equal(sockets.length, 2);
  clock.t += 16_000; fire(true);
  assert.equal(stream.stats().errors, 2);
  stream.stop();
});

test('position or fill events wake the executor before its poll deadline', async () => {
  const { stream, sockets, jobs } = await ready();
  let woke = false;
  const pending = stream.waitForChange(400).then(() => { woke = true; });
  sockets[0].push(update(-0.4));
  await pending;
  assert.ok(woke);
  assert.ok([...jobs].every((j) => j.repeat));
  stream.stop();
});

test('bounded fill cache invalidates coverage when retained fills are evicted', async () => {
  const { stream, sockets, clock } = await ready({ maxFills: 1, retentionMs: 5000 });
  sockets[0].push(trade());
  sockets[0].push(trade('trade2'));
  assert.equal(stream.orderFills(17, '123', 2000), null);
  clock.t += 6000; sockets[0].push({ method: 'pong' });
  assert.equal(stream.orderFills(17, '123', 4000), null);
  stream.stop();
});

test('stop during asynchronous authentication cannot send the stale signature', async () => {
  let resolve;
  const { stream, sockets } = setup({ authenticate: () => new Promise((r) => { resolve = r; }) });
  const pending = sockets[0].onopen();
  stream.stop(); resolve({ method: 'auth_v2' }); await pending;
  assert.equal(sockets[0].sent.length, 0);
});
