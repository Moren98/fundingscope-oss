import test from 'node:test';
import assert from 'node:assert/strict';
import { createTxflowPrivateStream } from '../../server/engine/venues/txflow-private-stream.js';

const account = '0x1111111111111111111111111111111111111111';

function setup(opts = {}) {
  const sockets = [], jobs = new Set(), logs = [];
  const clock = { t: 1000 };
  class Socket {
    constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.onclose?.(); }
    push(m) { this.onmessage({ data: typeof m === 'string' ? m : JSON.stringify(m) }); }
  }
  const add = (fn, ms, repeat = false) => { const job = { fn, ms, repeat, unref() {} }; jobs.add(job); return job; };
  const timers = { setTimeout: (f, ms) => add(f, ms), clearTimeout: (j) => jobs.delete(j), setInterval: (f, ms) => add(f, ms, true), clearInterval: (j) => jobs.delete(j) };
  const stream = createTxflowPrivateStream({ account, now: () => clock.t, WebSocketImpl: Socket, timers, log: (m) => logs.push(m), ...opts });
  const fire = (repeat) => { for (const j of [...jobs]) if (j.repeat === repeat) { if (!repeat) jobs.delete(j); j.fn(); } };
  stream.start();
  return { stream, sockets, jobs, clock, fire, logs };
}

const order = (cloid, extra = {}) => ({ cloid, coin: 'XAU', side: 'B', origSz: '0.5', sz: '0.5', avgFillPrice: '0', ...extra });
const wrapped = (cloid, status, sz, ts, extra) => ({ channel: 'orderUpdates', data: [{ order: order(cloid, { sz, ...extra }), status, statusTimestamp: ts }] });
const flat = (cloid, status, sz, ts, extra) => ({ channel: 'orderUpdates', data: [order(cloid, { status, sz, statusTimestamp: ts, ...extra })] });
const single = (cloid, status, sz, ts, extra) => ({ channel: 'orderUpdates', data: order(cloid, { status, sz, statusTimestamp: ts, ...extra }) });

test('suscribe a los dos canales con el tipo arriba y abajo, y hace ping cada 10 s', async () => {
  const { sockets, fire, jobs } = setup();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'wss://rpc.txflow.com/ws');
  sockets[0].onopen();
  assert.deepEqual(sockets[0].sent, [
    { method: 'subscribe', type: 'orderUpdates', subscription: { type: 'orderUpdates', user: account } },
    { method: 'subscribe', type: 'positionUpdates', subscription: { type: 'positionUpdates', user: account } },
  ]);
  const pinger = [...jobs].find((j) => j.repeat);
  assert.equal(pinger.ms, 10_000);
  fire(true);
  assert.deepEqual(sockets[0].sent.at(-1), { method: 'ping' });
});

test('al caer reconecta con espera creciente y vuelve a suscribir; stop() no reconecta', () => {
  const { sockets, fire, jobs, stream, logs } = setup();
  sockets[0].onopen();
  assert.equal(logs.filter((l) => l.includes('conectado')).length, 1);
  sockets[0].onclose();
  assert.ok(logs.some((l) => l.includes('caída')));
  const wait1 = [...jobs].find((j) => !j.repeat).ms;
  assert.equal(wait1, 1000);
  fire(false);
  assert.equal(sockets.length, 2);
  sockets[1].onclose(); // cae sin haber abierto: la espera sigue creciendo
  assert.equal([...jobs].find((j) => !j.repeat).ms, 2000);
  fire(false);
  sockets[2].onopen();
  assert.equal(sockets[2].sent.length, 2);
  assert.equal(logs.filter((l) => l.includes('conectado')).length, 1, 'solo se loguea la primera conexión');
  assert.equal(stream.stats().connects, 2);
  sockets[2].onclose();
  assert.equal([...jobs].find((j) => !j.repeat).ms, 1000, 'tras conectar la espera vuelve a 1 s');
  stream.stop();
  fire(false);
  assert.equal(sockets.length, 3);
});

test('el parser da el mismo resultado con los tres envoltorios', () => {
  const results = [];
  for (const make of [wrapped, flat, single]) {
    const { stream, sockets, clock } = setup();
    sockets[0].onopen();
    sockets[0].push(make('fs1', 'Open', '0.5', 5000));
    clock.t = 1300;
    sockets[0].push(make('fs1', 'Filled', '0', 5200, { avgFillPrice: '4000.5' }));
    results.push(stream.orderSeen('fs1'));
  }
  assert.deepEqual(results[0], {
    firstAt: 1000, status: 'Filled', origSz: 0.5, sz: 0, avgFillPrice: 4000.5, statusTimestamp: 5200, at: 1300, terminalAt: 1300, filled: 0.5,
  });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
});

test('filled = origSz - sz; null si falta alguno; orderSeen devuelve copia o null', () => {
  const { stream, sockets } = setup();
  sockets[0].onopen();
  sockets[0].push(flat('fs1', 'PartialFilled', '0.2', 1));
  assert.ok(Math.abs(stream.orderSeen('fs1').filled - 0.3) < 1e-12);
  sockets[0].push({ channel: 'orderUpdates', data: [{ cloid: 'fs2', status: 'Open', origSz: '1' }] });
  assert.equal(stream.orderSeen('fs2').filled, null);
  assert.equal(stream.orderSeen('nada'), null);
  stream.orderSeen('fs1').status = 'manipulado';
  assert.equal(stream.orderSeen('fs1').status, 'PartialFilled');
});

test('el primer estado terminal conserva su terminalAt aunque lleguen más mensajes', () => {
  const { stream, sockets, clock } = setup();
  sockets[0].onopen();
  sockets[0].push(wrapped('fs1', 'Open', '0.5', 10));
  clock.t = 1100;
  sockets[0].push(wrapped('fs1', 'PartialCanceled', '0.2', 20));
  clock.t = 1900;
  sockets[0].push(wrapped('fs1', 'Canceled', '0.2', 30));
  const r = stream.orderSeen('fs1');
  assert.equal(r.terminalAt, 1100);
  assert.equal(r.firstAt, 1000);
  assert.equal(r.at, 1900);
  assert.equal(r.status, 'Canceled');
});

test('un mensaje atrasado no pisa el último estado', () => {
  const { stream, sockets } = setup();
  sockets[0].onopen();
  sockets[0].push(wrapped('fs1', 'Filled', '0', 200));
  sockets[0].push(wrapped('fs1', 'Open', '0.5', 100));
  assert.equal(stream.orderSeen('fs1').status, 'Filled');
});

test('mensajes basura no rompen y cuentan en unparsed; los PONG no cuentan', () => {
  const { stream, sockets, logs } = setup();
  sockets[0].onopen();
  sockets[0].push('no es json {{');
  sockets[0].push('42');
  sockets[0].push('null');
  sockets[0].push({ method: 'PONG' });
  sockets[0].push({ channel: 'orderUpdates', data: [{ order: { cloid: 7 } }, null, 'x'] });
  const s = stream.stats();
  assert.equal(s.unparsed, 3);
  assert.equal(s.orders, 0);
  assert.equal(s.messages, 1);
  assert.ok(!logs.some((l) => l.includes('PONG')));
  sockets[0].onmessage({ data: undefined });
  sockets[0].onmessage({});
});

test('la búsqueda tiene profundidad acotada', () => {
  const { stream, sockets } = setup();
  sockets[0].onopen();
  let deep = order('fs-hondo');
  for (let i = 0; i < 10; i++) deep = { x: deep };
  sockets[0].push(deep);
  assert.equal(stream.orderSeen('fs-hondo'), null);
  sockets[0].push({ a: { b: { c: order('fs-cerca') } } });
  assert.ok(stream.orderSeen('fs-cerca'));
});

test('memoria acotada: como mucho 2000 cloids y 30 minutos', () => {
  const { stream, sockets, clock } = setup();
  sockets[0].onopen();
  for (let i = 0; i < 2100; i++) sockets[0].push(flat(`fs${i}`, 'Open', '0.5', i));
  assert.equal(stream.stats().orders, 2000);
  assert.equal(stream.orderSeen('fs0'), null);
  assert.ok(stream.orderSeen('fs2099'));
  clock.t += 31 * 60_000;
  assert.equal(stream.orderSeen('fs2099'), null);
  sockets[0].push(flat('nueva', 'Open', '0.5', 1));
  assert.equal(stream.stats().orders, 1, 'las viejas se purgan al llegar una nueva');
});

test('las muestras en bruto enmascaran 0x… y no pasan de 8 por canal ni se repiten al reconectar', () => {
  const { stream, sockets, logs, fire } = setup();
  sockets[0].onopen();
  const addr = '0xabcdef0123456789abcdef0123456789abcdef01';
  for (let i = 0; i < 12; i++) sockets[0].push({ channel: 'orderUpdates', user: addr, data: [order(`fs${i}`)] });
  for (let i = 0; i < 12; i++) sockets[0].push({ channel: 'positionUpdates', user: addr, data: { size: '1', key: '0x12345' } });
  sockets[0].push({ channel: 'orderUpdates', data: 'x'.repeat(5000) });
  const muestras = () => logs.filter((l) => l.startsWith('[txflow-private-ws] muestra '));
  assert.equal(muestras().filter((l) => l.startsWith('[txflow-private-ws] muestra orderUpdates:')).length, 8);
  assert.equal(muestras().filter((l) => l.startsWith('[txflow-private-ws] muestra positionUpdates:')).length, 8);
  assert.ok(muestras().some((l) => l.includes('"user":"0x…"')));
  assert.ok(muestras().every((l) => !l.includes(addr)));
  assert.ok(muestras().some((l) => l.includes('"key":"0x12345"')), '0x con menos de 6 hex no se toca');
  sockets[0].onclose();
  fire(false);
  sockets[1].onopen();
  sockets[1].push({ channel: 'orderUpdates', data: [order('otra')] });
  assert.equal(muestras().length, 16, 'el tope es desde el arranque del proceso, no por conexión');
  assert.equal(stream.stats().samples.orderUpdates, 8);
});

test('una muestra se recorta a 1500 caracteres', () => {
  const { sockets, logs } = setup();
  sockets[0].onopen();
  sockets[0].push({ channel: 'orderUpdates', data: 'x'.repeat(5000) });
  const l = logs.find((m) => m.includes('muestra orderUpdates:'));
  assert.ok(l.length <= '[txflow-private-ws] muestra orderUpdates: '.length + 1500);
});

test('el log de conexión y caída no lleva la cuenta', () => {
  const { sockets, logs } = setup();
  sockets[0].onopen();
  sockets[0].onclose();
  assert.ok(logs.length >= 2);
  assert.ok(logs.every((l) => !l.includes(account) && !l.includes('0x1111')));
});

test('sin PONG ni mensajes durante 3 pings la conexión se da por muerta: se cierra y se reconecta; con PONG sigue viva', async () => {
  const { sockets, fire, clock, logs } = setup();
  sockets[0].onopen();
  // con PONG a cada ping no pasa nada
  for (let i = 0; i < 5; i++) { clock.t += 10_000; fire(true); sockets[0].push({ method: 'PONG' }); }
  assert.equal(sockets.length, 1);
  // deja de contestar: al cuarto ping sin respuesta (> 31 s de silencio) se tira
  for (let i = 0; i < 4; i++) { clock.t += 10_000; fire(true); }
  assert.ok(logs.some((l) => l.includes('conexión caída')));
  fire(false); // el temporizador de reconexión
  assert.equal(sockets.length, 2);
});

test('waitForOrder: se resuelve al llegar el mensaje de ese cloid, sin sondear; el de otra orden no lo despierta', async () => {
  const { sockets, stream, jobs } = setup();
  sockets[0].onopen();
  let got;
  const p = stream.waitForOrder('c1', 4000).then((r) => { got = r; });
  await Promise.resolve();
  assert.equal(got, undefined);
  sockets[0].push(wrapped('otra', 'Filled', '0', 1));
  await Promise.resolve();
  assert.equal(got, undefined, 'otro cloid no despierta');
  sockets[0].push(wrapped('c1', 'Filled', '0.0', 5));
  await p;
  assert.equal(got.status, 'Filled');
  assert.equal(got.filled, 0.5);
  assert.ok(![...jobs].some((j) => j.ms === 4000), 'el temporizador de espera se retira');
});

test('waitForOrder: al vencer devuelve lo que haya (null sin dato) y se retira', async () => {
  const { sockets, stream, jobs } = setup();
  sockets[0].onopen();
  const p = stream.waitForOrder('c2', 700);
  const timer = [...jobs].find((j) => j.ms === 700);
  assert.ok(timer);
  jobs.delete(timer);
  timer.fn();
  assert.equal(await p, null);
  sockets[0].push(wrapped('c3', 'Open', '0.5', 1));
  const p2 = stream.waitForOrder('c3', 700);
  const t2 = [...jobs].find((j) => j.ms === 700);
  jobs.delete(t2);
  t2.fn();
  assert.equal((await p2).status, 'Open');
});

test('waitForOrder: con el stream caído (nunca abierto o cerrado) se resuelve enseguida, y una espera en curso se libera al caer', async () => {
  const { sockets, stream } = setup();
  assert.equal(await stream.waitForOrder('c4', 4000), null, 'sin abrir');
  sockets[0].onopen();
  const p = stream.waitForOrder('c5', 4000);
  let done = false;
  p.then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  sockets[0].onclose();
  await p;
  assert.equal(done, true);
  assert.equal(await stream.waitForOrder('c5', 4000), null, 'ya caído');
});
