import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { createRisexBookStream, crc32, toWei, bookChecksum } from '../../server/engine/venues/risex-stream.js';
import { buildRegistry } from '../../server/engine/assets.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createFakeRisex } from './fakes.js';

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
const lv = (price, quantity, n = 1) => ({ price: String(price), quantity: String(quantity), order_count: n });
const snap = (id, bids, asks, block = 100, log = 0) => ({ method: 'snapshot', channel: 'orderbook', type: 'snapshot', market_id: String(id), data: { market_id: id, bids, asks }, level_count: bids.length + asks.length, block_number: block, log_index: log, worker_timestamp: '1' });
// checksum esperado con nuestra propia función sobre un libro dado como [precio, cantidad] ordenado
const sum = (bids, asks) => {
  const w = (rows) => rows.map(([p, q]) => ({ pw: toWei(p), qw: toWei(q) }));
  return bookChecksum(w(bids), w(asks));
};
const upd = (id, bids, asks, block, log, checksum) => ({ channel: 'orderbook', type: 'update', market_id: String(id), data: { market_id: id, bids, asks }, checksum, block_number: block, log_index: log, worker_timestamp: '2' });

function setup(opts = {}) {
  const { FakeWebSocket, sockets } = fakeWs();
  const clock = { t: 1000 };
  const m = manualTimers();
  const logs = [];
  const s = createRisexBookStream({ WebSocketImpl: FakeWebSocket, now: () => clock.t, timers: m.timers, log: (x) => logs.push(x), ...opts });
  return { s, sockets, clock, m, logs };
}
// pide el mercado 17, abre y entrega un snapshot 10/9.5 contra 10.5/11
function ready() {
  const ctx = setup();
  ctx.s.book(17);
  ctx.sockets[0].open();
  ctx.sockets[0].push(snap(17, [lv(10, 2), lv(9.5, 1)], [lv(10.5, 3), lv(11, 4)]));
  return ctx;
}

test('crc32 y toWei: valores conocidos y sin floats', () => {
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(toWei('4122.67'), '4122670000000000000000');
  assert.equal(toWei('0.0122'), '12200000000000000');
  assert.equal(toWei('0.1'), '100000000000000000');
  assert.equal(toWei('5'), '5000000000000000000');
  assert.equal(toWei('0.1234567890123456789'), '123456789012345678', 'trunca más allá de 18 decimales');
  // referencia independiente (Python: zlib.crc32 de los valores x10^18 intercalados bid0:ask0:bid1 unidos con ":")
  assert.equal(sum([['10', '2'], ['9.5', '1']], [['10.5', '3']]), 921476328);
});

test('stream: suscribe con la lista de mercados, snapshot, y updates (insertar, modificar, borrar)', () => {
  const { s, sockets } = setup();
  assert.equal(s.book(17), null, 'sin socket todavía: REST');
  assert.equal(sockets.length, 1);
  sockets[0].open();
  assert.deepEqual(sockets[0].sent[0], { method: 'subscribe', params: { channel: 'orderbook', market_ids: [17] } });
  // el snapshot llega antes de cualquier ack: no se descarta
  sockets[0].push(snap(17, [lv(9.5, 1), lv(10, 2)], [lv(11, 4), lv(10.5, 3)])); // desordenado a propósito
  let b = s.book(17);
  assert.equal(b.bid, 10);
  assert.equal(b.ask, 10.5);
  assert.equal(b.bidSz, 2);
  assert.equal(b.askSz, 3);
  assert.deepEqual(b.levels.bids.map((l) => l.px), [10, 9.5]);
  assert.deepEqual(b.levels.asks.map((l) => l.px), [10.5, 11]);
  sockets[0].push({ type: 'subscribed', channel: 'orderbook', status: 'ok' });
  assert.ok(s.book(17));
  // insertar un bid mejor + modificar un ask
  sockets[0].push(upd(17, [lv(10.2, 5)], [lv(10.5, 7)], 101, 0, sum([['10.2', '5'], ['10', '2'], ['9.5', '1']], [['10.5', '7'], ['11', '4']])));
  b = s.book(17);
  assert.equal(b.bid, 10.2);
  assert.equal(b.bidSz, 5);
  assert.equal(b.askSz, 7);
  assert.deepEqual(b.levels.bids.map((l) => l.px), [10.2, 10, 9.5]);
  assert.deepEqual(b.block, { number: 101, log: 0 });
  // borrar el mejor ask (cantidad 0)
  sockets[0].push(upd(17, [], [lv(10.5, 0, 0)], 101, 1, sum([['10.2', '5'], ['10', '2'], ['9.5', '1']], [['11', '4']])));
  b = s.book(17);
  assert.equal(b.ask, 11);
  assert.deepEqual(b.levels.asks.map((l) => l.px), [11]);
  assert.equal(s.stats().checksumFails, 0);
});

test('stream: un update viejo o repetido (block, log) se ignora', () => {
  const { s, sockets } = ready();
  const cs = sum([['10.2', '5'], ['10', '2'], ['9.5', '1']], [['10.5', '3'], ['11', '4']]);
  sockets[0].push(upd(17, [lv(10.2, 5)], [], 101, 5, cs));
  assert.equal(s.book(17).bid, 10.2);
  sockets[0].push(upd(17, [lv(10.3, 9)], [], 101, 5, 1)); // mismo (block, log)
  sockets[0].push(upd(17, [lv(10.3, 9)], [], 100, 99, 1)); // bloque anterior
  sockets[0].push(upd(17, [lv(10.3, 9)], [], 101, 4, 1)); // log anterior
  assert.equal(s.book(17).bid, 10.2);
  assert.equal(s.stats().stale, 3);
  assert.equal(s.stats().checksumFails, 0, 'los ignorados ni se comprueban');
});

test('stream: checksum distinto -> libro null, aviso una vez y unsubscribe + subscribe; un snapshot nuevo lo recupera', () => {
  const { s, sockets, logs } = ready();
  const before = sockets[0].sent.length;
  sockets[0].push(upd(17, [lv(10.2, 5)], [], 101, 0, 12345));
  assert.equal(s.book(17), null);
  assert.deepEqual(sockets[0].sent.slice(before), [
    { method: 'unsubscribe', params: { channel: 'orderbook' } },
    { method: 'subscribe', params: { channel: 'orderbook', market_ids: [17] } },
  ]);
  assert.equal(logs.filter((l) => l.includes('checksum')).length, 1);
  // updates sueltos mientras se espera el snapshot no resucitan el libro
  sockets[0].push(upd(17, [lv(10.2, 5)], [], 102, 0, 1));
  assert.equal(s.book(17), null);
  sockets[0].push(snap(17, [lv(10.1, 1)], [lv(10.6, 1)], 103, 0));
  assert.equal(s.book(17).bid, 10.1);
});

test('stream: checksum correcto aceptado; el calculado sobre el libro completo (no solo lo cambiado)', () => {
  const { s, sockets } = ready();
  const good = sum([['10', '2'], ['9.5', '1']], [['10.5', '3'], ['11', '4'], ['11.5', '1']]);
  sockets[0].push(upd(17, [], [lv(11.5, 1)], 101, 0, good));
  assert.equal(s.stats().checksumFails, 0);
  assert.equal(s.book(17).levels.asks.length, 3);
});

test('stream: un snapshot de un mercado ya conocido reemplaza su libro', () => {
  const { s, sockets } = ready();
  sockets[0].push(snap(17, [lv(20, 1)], [lv(21, 1)], 200, 0));
  const b = s.book(17);
  assert.equal(b.bid, 20);
  assert.equal(b.levels.bids.length, 1);
});

test('stream: libro cruzado, vacío o con tamaños no positivos -> null', () => {
  const { s, sockets } = ready();
  sockets[0].push(snap(17, [lv(11, 1)], [lv(10, 1)]));
  assert.equal(s.book(17), null);
  sockets[0].push(snap(17, [], [lv(10, 1)]));
  assert.equal(s.book(17), null);
  sockets[0].push(snap(17, [lv(9, 0.5)], [lv(10, 1)]));
  assert.ok(s.book(17));
});

test('stream: un mercado nuevo reenvía subscribe con la lista completa', () => {
  const { s, sockets } = ready();
  s.book(4);
  assert.deepEqual(sockets[0].sent.at(-1), { method: 'subscribe', params: { channel: 'orderbook', market_ids: [17, 4] } });
  sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)]));
  assert.equal(s.book(4).bid, 100);
  assert.ok(s.book(17), 'el otro libro sigue');
});

test('stream: tras un cierre se tiran los libros, se reconecta y se resuscriben todos los mercados', () => {
  const { s, sockets, m, clock } = ready();
  s.book(4);
  sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)]));
  sockets[0].close();
  assert.equal(s.book(17), null);
  assert.equal(s.book(4), null);
  assert.equal(sockets.length, 1);
  clock.t += 1000;
  m.fire('timeout');
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.deepEqual(sockets[1].sent[0], { method: 'subscribe', params: { channel: 'orderbook', market_ids: [17, 4] } });
  assert.equal(s.book(17), null, 'hasta el snapshot nuevo, REST');
  sockets[1].push(snap(17, [lv(10, 1)], [lv(11, 1)], 500, 0));
  assert.equal(s.book(17).bid, 10);
});

test('stream: ping periódico; un libro quieto es válido mientras llegue tráfico y sin tráfico se reconecta', () => {
  const { s, sockets, m, clock } = ready();
  clock.t += 20_000;
  m.fire('interval');
  assert.deepEqual(sockets[0].sent.at(-1), { method: 'ping' });
  sockets[0].push({ method: 'pong' }); // solo el pong: el libro quieto sigue valiendo
  clock.t += 30_000;
  assert.ok(s.book(17), 'sin updates pero con pong reciente');
  // ahora el tráfico se corta
  clock.t += 46_000;
  assert.equal(s.book(17), null, 'callado más de maxSilenceMs: REST');
  m.fire('interval');
  assert.equal(sockets.length, 1);
  m.fire('timeout');
  assert.equal(sockets.length, 2, 'reconecta');
});

test('stream: stop() cierra, tira los libros y no reconecta', () => {
  const { s, sockets, m } = ready();
  s.stop();
  assert.equal(s.book(17), null);
  m.fire('timeout');
  assert.equal(sockets.length, 1);
  assert.equal(s.stats().open, false);
});

test('stream: mensajes basura no tumban nada', () => {
  const { s, sockets } = ready();
  sockets[0].onmessage({ data: 'no json' });
  sockets[0].push(upd(17, [{ price: 'abc', quantity: '1' }], [], 101, 0, 1));
  assert.equal(s.book(17), null, 'update ilegible: se resincroniza');
  assert.ok(s.stats().bad >= 2);
});

// ---- venue ----
const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;

test('risex venue: book() usa el stream solo con { stream: true } y sin urgent; REST si el stream da null', async () => {
  const fake = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address });
  const asked = [];
  const wsBook = { bid: 4000, ask: 4001, bidSz: 1, askSz: 2, ts: 7, levels: { bids: [{ px: 4000, sz: 1 }], asks: [{ px: 4001, sz: 2 }] } };
  let serve = wsBook;
  const venue = createRisexVenue({ account: '0x1111111111111111111111111111111111111111', signerKey: SIGNER_KEY, registry, fetchImpl: fake.fetchImpl, now: () => 1, bookStream: { book: (id) => { asked.push(id); return serve; } } });
  const restCount = () => fake.requests.filter((r) => r.url.includes('/v1/orderbook')).length;

  const a = await venue.book('XAU', { stream: true });
  assert.equal(a.source, 'ws');
  assert.equal(a.bid, 4000);
  assert.deepEqual(a.levels, wsBook.levels);
  assert.deepEqual(asked, [17], 'pide el marketId de RISEx');
  assert.equal(restCount(), 0);

  serve = null;
  const b = await venue.book('XAU', { stream: true });
  assert.equal(b.source, undefined, 'stream sin libro: REST');
  assert.equal(restCount(), 1);

  serve = wsBook;
  await venue.book('XAU', { stream: true, urgent: true });
  await venue.book('XAU', { urgent: true });
  await venue.book('XAU');
  assert.equal(restCount(), 4, 'urgent y sin stream siempre por REST');
  assert.deepEqual(asked, [17, 17], 'el stream ni se consulta en esas lecturas');
});

test('stream: snapshots atrasados no hacen retroceder el libro', () => {
  const { s, sockets } = ready();
  sockets[0].push(snap(17, [lv(8, 1)], [lv(9, 1)], 99, 0));
  assert.equal(s.book(17).bid, 10);
  assert.equal(s.stats().stale, 1);
});

test('stream: metadatos o checksum ausentes invalidan el libro', () => {
  for (const field of ['checksum', 'block_number', 'log_index']) {
    const { s, sockets } = ready();
    const msg = upd(17, [lv(10.2, 1)], [], 101, 0, 0);
    delete msg[field];
    sockets[0].push(msg);
    assert.equal(s.book(17), null, field);
    s.stop();
  }
});

test('stream: resincronizar el canal invalida todos los mercados hasta sus snapshots', () => {
  const { s, sockets } = ready();
  s.book(4);
  sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)]));
  sockets[0].push(upd(17, [], [], 101, 0, 123));
  assert.equal(s.book(4), null);
  sockets[0].push(upd(4, [lv(100.5, 1)], [], 101, 0, 0));
  assert.equal(s.book(4), null);
  sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)], 102, 0));
  assert.equal(s.book(4).bid, 100);
});

test('RISEx emits book events only after a valid snapshot or checksum-verified update', () => {
  const seen = [];
  const { s, sockets } = setup({ onBook: (id) => seen.push(id) });
  s.book(17); sockets[0].open();
  sockets[0].push(snap(17, [lv(10, 1)], [lv(11, 1)]));
  assert.deepEqual(seen, [17]);
  sockets[0].push(upd(17, [lv(10, 2)], [], 101, 0, sum([['10', '2']], [['11', '1']])));
  assert.deepEqual(seen, [17, 17]);
  sockets[0].push(upd(17, [lv(10, 3)], [], 100, 0, 123));
  sockets[0].push(upd(17, [lv(10, 3)], [], 102, 0, 123));
  assert.deepEqual(seen, [17, 17], 'stale or corrupt updates never reach the strategy');
  s.stop();
});

// ---------- autocuración: mercado sin libro con el socket abierto ----------

// mercados 17 y 4 pedidos; el 17 tiene libro y el 4 nunca recibe snapshot (hay tráfico del 17: maxSilenceMs no salta)
function stuckSetup(opts = {}) {
  const ctx = setup(opts);
  ctx.s.book(17);
  ctx.s.book(4);
  ctx.sockets[0].open();
  ctx.sockets[0].push(snap(17, [lv(10, 2)], [lv(11, 3)]));
  return ctx;
}
const tick = (ctx, ms) => { ctx.clock.t += ms; ctx.sockets.at(-1).push({ method: 'pong' }); ctx.m.fire('interval'); };

test('stream: un mercado sin libro más de marketStuckMs con el socket abierto fuerza la reconexión y deja el diagnóstico', () => {
  const ctx = stuckSetup();
  const { s, sockets, m, logs } = ctx;
  tick(ctx, 20_000); // dentro del margen (desde que se pidió / se abrió)
  assert.equal(sockets.length, 1);
  assert.equal(s.stats().stuckReconnects, 0);
  assert.deepEqual(Object.keys(s.stats().noBookSince), ['4'], 'solo el mercado sin libro, con el instante de inicio');
  tick(ctx, 20_000); // 40 s > 30 s
  assert.equal(s.stats().stuckReconnects, 1);
  assert.equal(s.stats().open, false);
  const line = logs.find((l) => l.includes('mercado 4 sin libro usable'));
  assert.ok(line, 'línea de diagnóstico');
  assert.match(line, /resyncing=false/);
  assert.match(line, /libro=false/);
  assert.match(line, /último mensaje del mercado hace nunca/);
  assert.match(line, /stats=\{/);
  m.fire('timeout');
  assert.equal(sockets.length, 2, 'reconecta por la misma vía de backoff');
});

test('stream: tras reconectar el margen vuelve a contar desde la apertura y no hay bucle de reconexiones', () => {
  const ctx = stuckSetup();
  const { s, sockets, m } = ctx;
  tick(ctx, 40_000);
  assert.equal(s.stats().stuckReconnects, 1);
  m.fire('timeout');
  sockets[1].open();
  sockets[1].push(snap(17, [lv(10, 2)], [lv(11, 3)], 500, 0));
  tick(ctx, 20_000); // 20 s desde la apertura: aún dentro del margen
  assert.equal(s.stats().stuckReconnects, 1);
  assert.equal(sockets.length, 2);
  tick(ctx, 20_000); // 40 s: vuelve a saltar (una por periodo)
  assert.equal(s.stats().stuckReconnects, 2);
});

test('stream: un mercado en resincronización sin snapshot nuevo también se cura, y si llega el snapshot no salta', () => {
  const a = ready();
  a.s.book(4);
  a.sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)]));
  a.sockets[0].push(upd(17, [lv(10, 5)], [], 101, 0, 1)); // checksum malo -> resyncing
  assert.equal(a.s.book(17), null);
  a.clock.t += 3000;
  a.m.fire('timeout'); // la resuscripción
  a.sockets[0].push(snap(4, [lv(100, 1)], [lv(101, 1)], 600, 0)); // el 4 vuelve, el 17 no
  tick(a, 40_000);
  assert.equal(a.s.stats().stuckReconnects, 1);
  assert.match(a.logs.find((l) => l.includes('mercado 17 sin libro usable')), /resyncing=true/);

  const b = ready();
  b.sockets[0].push(upd(17, [lv(10, 5)], [], 101, 0, 1));
  b.clock.t += 3000;
  b.m.fire('timeout');
  tick(b, 20_000);
  b.sockets[0].push(snap(17, [lv(10, 2)], [lv(11, 3)], 700, 0)); // llega a tiempo
  tick(b, 20_000);
  assert.equal(b.s.stats().stuckReconnects, 0);
  assert.deepEqual(b.s.stats().noBookSince, {});
});

test('stream: un mercado pedido con el socket ya abierto tiene su propio margen desde que se pidió', () => {
  const ctx = ready();
  tick(ctx, 25_000);
  ctx.s.book(4); // llega tarde: 25 s después de abrir
  tick(ctx, 20_000); // 45 s desde la apertura pero solo 20 s desde que se pidió
  assert.equal(ctx.s.stats().stuckReconnects, 0);
  tick(ctx, 20_000);
  assert.equal(ctx.s.stats().stuckReconnects, 1);
});

test('stream: marketStuckMs configurable', () => {
  const ctx = stuckSetup({ marketStuckMs: 100_000, maxSilenceMs: 45_000 });
  tick(ctx, 40_000); tick(ctx, 40_000);
  assert.equal(ctx.s.stats().stuckReconnects, 0);
  tick(ctx, 40_000);
  assert.equal(ctx.s.stats().stuckReconnects, 1);
});
