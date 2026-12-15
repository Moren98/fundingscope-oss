import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTxflowBookStream } from '../../server/engine/venues/txflow-stream.js';
import { buildRegistry } from '../../server/engine/assets.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createFakeTxflow, newAgent } from './fakes.js';

// WebSocket falso: guarda lo enviado y deja empujar mensajes y cerrar a mano
function fakeWs() {
  const sockets = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.onclose?.({ code: 1000 }); }
    open() { this.onopen?.(); }
    push(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
  }
  return { FakeWebSocket, sockets };
}
const manualTimers = () => {
  const list = [];
  const add = (fn, ms, every) => { const t = { fn, ms, every, unref() {} }; list.push(t); return t; };
  return {
    list,
    timers: { setTimeout: (fn, ms) => add(fn, ms, false), clearTimeout: (t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); }, setInterval: (fn, ms) => add(fn, ms, true), clearInterval: (t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); } },
    fire(kind) { for (const t of [...list]) if (t.every === (kind === 'interval')) { if (!t.every) list.splice(list.indexOf(t), 1); t.fn(); } },
  };
};
const level = (px, sz) => ({ px: String(px), sz: String(sz), n: 1 });
const pushBook = (sock, id, bid, ask) => sock.push({ channel: 'l2Book', data: { coin: 'XAU-USDC', id, time: 1, levels: [[level(bid, 1), level(bid - 1, 2)], [level(ask, 3), level(ask + 1, 4)]] } });

test('stream: subscribes on first request, serves a fresh book, and returns null when it is old', () => {
  const { FakeWebSocket, sockets } = fakeWs();
  const clock = { t: 1000 };
  const m = manualTimers();
  const s = createTxflowBookStream({ WebSocketImpl: FakeWebSocket, now: () => clock.t, timers: m.timers, maxAgeMs: 2000 });
  assert.equal(s.book(51), null, 'nothing yet: the caller reads REST');
  assert.equal(sockets.length, 1);
  sockets[0].open();
  assert.deepEqual(sockets[0].sent[0], { method: 'subscribe', type: 'l2Book', subscription: { type: 'l2Book', coin: '51' } });
  pushBook(sockets[0], 51, 4000, 4000.5);
  const b = s.book(51);
  assert.equal(b.bid, 4000);
  assert.equal(b.ask, 4000.5);
  assert.equal(b.askSz, 3);
  assert.equal(b.levels.bids[1].px, 3999);
  clock.t += 2001;
  assert.equal(s.book(51), null, 'older than maxAgeMs: REST again');
  s.book(13);
  assert.deepEqual(sockets[0].sent.at(-1).subscription.coin, '13', 'a new asset subscribes on the open socket');
});

test('stream: ignores crossed, empty or unrequested books', () => {
  const { FakeWebSocket, sockets } = fakeWs();
  const m = manualTimers();
  const s = createTxflowBookStream({ WebSocketImpl: FakeWebSocket, timers: m.timers });
  s.book(51);
  sockets[0].open();
  pushBook(sockets[0], 51, 4001, 4000); // cruzado
  assert.equal(s.book(51), null);
  sockets[0].push({ channel: 'l2Book', data: { id: 51, levels: [[], [level(4000, 1)]] } });
  assert.equal(s.book(51), null);
  pushBook(sockets[0], 99, 1, 2); // no pedido
  assert.equal(s.stats().fresh.length, 0);
  sockets[0].onmessage({ data: 'no json' });
  assert.ok(s.stats().bad >= 3);
});

test('stream: after a close the old books are dropped and it reconnects and resubscribes', () => {
  const { FakeWebSocket, sockets } = fakeWs();
  const m = manualTimers();
  const s = createTxflowBookStream({ WebSocketImpl: FakeWebSocket, timers: m.timers });
  s.book(51);
  sockets[0].open();
  pushBook(sockets[0], 51, 4000, 4000.5);
  assert.ok(s.book(51));
  sockets[0].close();
  assert.equal(s.book(51), null, 'no book from before the cut');
  m.fire('timeout'); // reconexión
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(sockets[1].sent[0].subscription.coin, '51');
  s.stop();
});

test('stream: connected but silent is treated as down', () => {
  const { FakeWebSocket, sockets } = fakeWs();
  const clock = { t: 0 };
  const m = manualTimers();
  const s = createTxflowBookStream({ WebSocketImpl: FakeWebSocket, now: () => clock.t, timers: m.timers, silenceMs: 8000 });
  s.book(51);
  sockets[0].open();
  clock.t += 5000;
  m.fire('interval');
  assert.equal(sockets[0].sent.at(-1).method, 'ping');
  clock.t += 5000; // 10 s sin nada
  m.fire('interval');
  m.fire('timeout');
  assert.equal(sockets.length, 2, 'reconnected');
});

test('txflow venue: book() uses the stream when fresh, REST when not, and urgent reads always go to REST', async () => {
  const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
  const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address });
  let wsBook = { bid: 4100, ask: 4100.2, bidSz: 1, askSz: 1, levels: { bids: [], asks: [] }, ts: 1, time: 1 };
  const venue = createTxflowVenue({ account: '0x1111111111111111111111111111111111111111', agentKey: agent.key, registry, fetchImpl: fake.fetchImpl, bookStream: { book: () => wsBook } });
  const rest = () => fake.requests.filter((r) => r.body?.type === 'l2Book').length;
  assert.equal((await venue.book('XAU', { stream: true })).bid, 4100);
  assert.equal(rest(), 0);
  assert.notEqual((await venue.book('XAU', { stream: true, urgent: true })).bid, 4100);
  assert.equal(rest(), 1);
  await venue.book('XAU'); // sin pedir stream (explorador, API): REST
  assert.equal(rest(), 2);
  wsBook = null;
  await venue.book('XAU', { stream: true });
  assert.equal(rest(), 3);
});

test('TxFlow book events reject older venue timestamps and isolate consumer failures', () => {
  const { FakeWebSocket, sockets } = fakeWs();
  const m = manualTimers();
  let count = 0;
  const s = createTxflowBookStream({ WebSocketImpl: FakeWebSocket, timers: m.timers, onBook: () => { count++; throw new Error('consumer'); } });
  s.book(51); sockets[0].open();
  const msg = (time, bid = 100) => ({ channel: 'l2Book', data: { id: 51, time, levels: [[level(bid, 1)], [level(bid + 1, 1)]] } });
  sockets[0].push(msg(200));
  assert.equal(count, 1);
  sockets[0].push(msg(100, 90));
  assert.equal(count, 1);
  assert.equal(s.book(51).bid, 100);
  assert.equal(s.stats().stale, 1);
  s.stop();
});
