import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Signature, TypedDataEncoder, Wallet, recoverAddress } from 'ethers';
import { RiseXClient, orderHashFromBody } from '../server/execution/risex-client.js';
import { VERIFY_WITNESS_TYPES } from '../server/execution/risex-signing.js';
import { buildRiseXOrder, SIDE } from '../server/execution/risex.js';

// Precarga del nonce: se usa una sola vez, caduca, la invalida cualquier escritura firmada y el reintento por choque siempre relee.
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const ACCOUNT = '0x4444444444444444444444444444444444444444';
const ROUTER = '0xaadde0cea454f2bcb26f46ed54c5709b7bb34a7e';
const domain = { name: 'RISEx', version: '1', chainId: 4153, verifyingContract: '0x0D919DAA3f12AE715744Eb648c00066c5DBd66f0' };

// Doble estricto: como el de risex-client.test.js (valida el permiso y no admite reutilizar un nonce), más contadores y puntos de control.
function fakeVenue({ nonceState = { nonce_anchor: '7', current_bitmap_index: 3 }, used = [] } = {}) {
  const posted = [];
  const usedNonces = new Set(used);
  const calls = { nonceGets: 0, nonceFail: 0, nonceHang: false, holdPost: null };
  const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => ({ data, request_id: 'x' }) });
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/eip712-domain') return reply({ name: 'RISEx', version: '1', chain_id: '4153', verifying_contract: domain.verifyingContract });
    if (path === '/v1/system/config') return reply({ addresses: { router: ROUTER }, is_maintenance_mode: false });
    if (path.startsWith('/v1/nonce-state/')) {
      calls.nonceGets++;
      if (calls.nonceHang) return new Promise(() => {});
      if (calls.nonceFail > 0) { calls.nonceFail--; return reply({ message: 'down' }, 503); }
      return reply({ ...nonceState, bitmap: '0x0' });
    }
    if (path === '/v1/orders/cancel-all' && init?.method === 'POST') return reply({ success: true });
    if (path === '/v1/orders/place' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      const p = body.permit;
      const raw = Buffer.from(p.signature, 'base64');
      const { permit, ...order } = body;
      const message = { account: p.account, target: ROUTER, hash: orderHashFromBody(order), nonceAnchor: p.nonce_anchor, nonceBitmap: p.nonce_bitmap_index, deadline: p.deadline };
      const recovered = recoverAddress(TypedDataEncoder.hash(domain, VERIFY_WITNESS_TYPES, message), Signature.from(`0x${raw.toString('hex')}`));
      if (recovered.toLowerCase() !== new Wallet(SIGNER_KEY).address.toLowerCase()) return reply({ message: 'permit signature mismatch' }, 403);
      if (calls.holdPost) await calls.holdPost;
      const key = `${p.nonce_anchor}:${p.nonce_bitmap_index}`;
      if (usedNonces.has(key)) return reply({ message: 'nonce already used' }, 400);
      usedNonces.add(key);
      posted.push(body);
      return reply({ order_id: String(posted.length), status: 'FILLED' });
    }
    return reply({ message: 'not found' }, 404);
  };
  return { fetchImpl, posted, calls };
}

const MARKET = { market_id: '1', mark_price: '80000', config: { step_size: '0.000001', step_price: '0.1', min_order_size: '0.00015', max_leverage: '25' } };
const order = () => buildRiseXOrder({ market: MARKET, side: SIDE.long, baseSize: 0.0005, markPrice: 80000, slippageBps: 30, deadlineSec: 0 }).body;
const make = (venue, extra = {}) => {
  const clock = { t: 1_700_000_000_000 };
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl, now: () => clock.t, ...extra });
  return { client, clock };
};
const indices = (venue) => venue.posted.map((b) => b.permit.nonce_bitmap_index);

test('una precarga se usa una sola vez: la orden siguiente la gasta, la otra relee', async () => {
  const venue = fakeVenue();
  const { client } = make(venue);
  await client.prefetchNonce();
  assert.equal(venue.calls.nonceGets, 1);
  const t1 = {};
  await client.placeOrder(order(), t1);
  assert.equal(venue.calls.nonceGets, 1); // sin lectura propia
  assert.equal(t1.noncePre, 1);
  const t2 = {};
  await client.placeOrder(order(), t2);
  assert.equal(venue.calls.nonceGets, 2); // la segunda ya no tiene precarga
  assert.equal(t2.noncePre, 0);
  assert.deepEqual(indices(venue), [3, 4]); // y el nonce nunca se repite
});

test('sin precarga el permiso lee el nonce como siempre', async () => {
  const venue = fakeVenue();
  const { client } = make(venue);
  const t = {};
  await client.placeOrder(order(), t);
  assert.equal(venue.calls.nonceGets, 1);
  assert.equal(t.noncePre, 0);
  assert.ok(t.permitMs >= 0 && t.postMs >= t.permitMs && t.queueMs >= 0);
});

test('una precarga caducada se ignora y se relee', async () => {
  const venue = fakeVenue();
  const { client, clock } = make(venue, { nonceTtlMs: 5000 });
  await client.prefetchNonce();
  clock.t += 5001;
  const t = {};
  await client.placeOrder(order(), t);
  assert.equal(venue.calls.nonceGets, 2);
  assert.equal(t.noncePre, 0);
  // dentro del TTL sí vale
  await client.prefetchNonce();
  clock.t += 4999;
  const t2 = {};
  await client.placeOrder(order(), t2);
  assert.equal(venue.calls.nonceGets, 3);
  assert.equal(t2.noncePre, 1);
});

test('una escritura firmada que termina después de lanzar la precarga la invalida', async () => {
  const venue = fakeVenue();
  const { client } = make(venue);
  let release;
  venue.calls.holdPost = new Promise((r) => { release = r; });
  const a = client.placeOrder(order()); // en vuelo: ya gastó su nonce, el estado que lea la precarga puede ir atrás
  while (venue.calls.nonceGets < 1) await new Promise((r) => setImmediate(r));
  await client.prefetchNonce();
  assert.equal(venue.calls.nonceGets, 2);
  release();
  await a;
  venue.calls.holdPost = null;
  const t = {};
  await client.placeOrder(order(), t);
  assert.equal(venue.calls.nonceGets, 3); // la precarga no se usó: lectura propia
  assert.equal(t.noncePre, 0);
  assert.deepEqual(indices(venue), [3, 4]);
});

test('cualquier escritura firmada gasta o invalida la precarga: ni cancel-all ni la orden posterior la reutilizan', async () => {
  const venue = fakeVenue();
  const { client } = make(venue);
  await client.prefetchNonce();
  await client.cancelAll(1); // escritura firmada: usa la precarga (uso único)
  const t = {};
  await client.placeOrder(order(), t);
  assert.equal(t.noncePre, 0);
  assert.equal(venue.calls.nonceGets, 2);
});

test('el reintento por choque de nonce nunca usa la precarga: relee y vuelve a firmar', async () => {
  const venue = fakeVenue({ used: ['7:3'] }); // otro proceso gastó el índice 3; nonce-state sigue diciendo 3
  const { client } = make(venue);
  await client.prefetchNonce(); // nonceGets = 1
  const t = {};
  await client.placeOrder(order(), t);
  assert.equal(venue.calls.nonceGets, 2); // el primer intento usó la precarga (choca) y el reintento leyó de nuevo
  assert.deepEqual(indices(venue), [4]);
  assert.equal(t.retries, 1);
  assert.equal(t.noncePre, 0); // el que valió fue el reintento, con lectura propia
});

test('si la precarga falla se ignora en silencio y el permiso lee como hoy', async () => {
  const venue = fakeVenue();
  const { client } = make(venue);
  venue.calls.nonceFail = 1;
  await client.prefetchNonce(); // no lanza
  const t = {};
  const res = await client.placeOrder(order(), t);
  assert.equal(res.status, 'FILLED');
  assert.equal(venue.calls.nonceGets, 2);
  assert.equal(t.noncePre, 0);
});

test('una precarga colgada no frena la orden más allá de su vida', async () => {
  const venue = fakeVenue();
  const { client } = make(venue, { nonceTtlMs: 40 });
  venue.calls.nonceHang = true;
  void client.prefetchNonce();
  setTimeout(() => { venue.calls.nonceHang = false; }, 10); // las lecturas siguientes ya responden
  // El temporizador del TTL va con unref (no retiene el proceso): en el motor siempre hay otros handles vivos
  // (HTTP, intervalos). Aquí no, y Node 22 cancelaría la prueba con el bucle vacío: lo mantenemos vivo a mano.
  const keepAlive = setTimeout(() => {}, 1_000);
  try {
    const t = {};
    const res = await client.placeOrder(order(), t); // espera como mucho el TTL y relee
    assert.equal(res.status, 'FILLED');
    assert.equal(t.noncePre, 0);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('un estado de nonce precargado ilegible se descarta y se relee', async () => {
  const venue = fakeVenue();
  let first = true;
  const fetchImpl = async (url, init) => {
    if (first && new URL(url).pathname.startsWith('/v1/nonce-state/')) { first = false; return { ok: true, status: 200, json: async () => ({ data: { foo: 1 } }) }; }
    return venue.fetchImpl(url, init);
  };
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl, now: () => 1_700_000_000_000 });
  await client.prefetchNonce();
  assert.equal((await client.placeOrder(order())).status, 'FILLED');
  assert.deepEqual(indices(venue), [3]);
});
