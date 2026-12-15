import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Signature, TypedDataEncoder, Wallet, recoverAddress } from 'ethers';
import { RiseXClient, orderHashFromBody } from '../server/execution/risex-client.js';
import { VERIFY_WITNESS_TYPES } from '../server/execution/risex-signing.js';
import { buildRiseXOrder, SIDE } from '../server/execution/risex.js';

const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const ACCOUNT = '0x4444444444444444444444444444444444444444';
const ROUTER = '0xaadde0cea454f2bcb26f46ed54c5709b7bb34a7e';
const PERPS_MANAGER = '0x53f10facfc8965750494e6965f5d6da39b41d852';

// Strict double: response shapes captured from the live mainnet API ({data, request_id} envelope,
// chain_id as a string, nonce_anchor as a string). It validates every permit the way the venue does —
// router target, base64 65-byte signature recovering to the registered signer, no nonce reuse.
function fakeVenue({ maintenance = false, routerMissing = false, nonceState = { nonce_anchor: '7', current_bitmap_index: 3 } } = {}) {
  const posted = [];
  const usedNonces = new Set();
  const domain = { name: 'RISEx', version: '1', chainId: 4153, verifyingContract: '0x0D919DAA3f12AE715744Eb648c00066c5DBd66f0' };
  const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => ({ data, request_id: 'x' }) });
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/v1/auth/eip712-domain') {
      return reply({ name: 'RISEx', version: '1', chain_id: '4153', verifying_contract: domain.verifyingContract });
    }
    if (path === '/v1/system/config') {
      return reply({ addresses: { ...(routerMissing ? {} : { router: ROUTER }), perps_manager: PERPS_MANAGER, auth: domain.verifyingContract }, is_maintenance_mode: maintenance, maintenance_message: 'upgrade' });
    }
    if (path.startsWith('/v1/nonce-state/')) return reply({ ...nonceState, bitmap: '0x0' });
    if (path === '/v1/orders/place' && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      const p = body.permit;
      const raw = Buffer.from(p.signature, 'base64');
      if (raw.length !== 65) return reply({ message: `signature must be 64 or 65 bytes, got ${raw.length}` }, 400);
      const { permit, ...order } = body;
      const message = { account: p.account, target: ROUTER, hash: orderHashFromBody(order), nonceAnchor: p.nonce_anchor, nonceBitmap: p.nonce_bitmap_index, deadline: p.deadline };
      const recovered = recoverAddress(TypedDataEncoder.hash(domain, VERIFY_WITNESS_TYPES, message), Signature.from(`0x${raw.toString('hex')}`));
      if (recovered.toLowerCase() !== new Wallet(SIGNER_KEY).address.toLowerCase()) return reply({ message: 'permit signature mismatch' }, 403);
      const key = `${p.nonce_anchor}:${p.nonce_bitmap_index}`;
      if (usedNonces.has(key)) return reply({ message: 'nonce already used' }, 400);
      usedNonces.add(key);
      posted.push(body);
      return reply({ order_id: String(posted.length), status: 'FILLED' });
    }
    return reply({ message: 'not found' }, 404);
  };
  return { fetchImpl, posted };
}

const MARKET = { market_id: '1', mark_price: '80000', config: { step_size: '0.000001', step_price: '0.1', min_order_size: '0.00015', max_leverage: '25' } };
const order = () => buildRiseXOrder({ market: MARKET, side: SIDE.long, baseSize: 0.0005, markPrice: 80000, slippageBps: 30, deadlineSec: 0 }).body;

test('placeOrder signs a permit the venue accepts (router target, base64, signer recovers)', async () => {
  const venue = fakeVenue();
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl, now: () => 1_700_000_000_000 });
  const res = await client.placeOrder(order());
  assert.equal(res.status, 'FILLED');
  const sent = venue.posted[0];
  assert.equal(sent.permit.account, ACCOUNT);
  assert.equal(sent.permit.signer, new Wallet(SIGNER_KEY).address);
  assert.equal(sent.permit.nonce_anchor, 7);
  assert.equal(sent.permit.nonce_bitmap_index, 3);
  assert.equal(sent.permit.deadline, 1_700_000_060);
  assert.equal(sent.size_steps, 500);
});

test('concurrent orders get distinct nonces even when nonce-state lags', async () => {
  const venue = fakeVenue();
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl });
  await Promise.all([client.placeOrder(order()), client.placeOrder(order())]);
  assert.deepEqual(venue.posted.map((b) => b.permit.nonce_bitmap_index), [3, 4]);
});

test('a rejected write does not wedge the queue', async () => {
  const venue = fakeVenue();
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl });
  const bad = { ...order(), market_id: 70000 }; // does not fit uint16 → fails before sending
  await assert.rejects(client.placeOrder(bad), /marketId/);
  assert.equal((await client.placeOrder(order())).status, 'FILLED');
});

test('refuses to sign while RiseX is in maintenance', async () => {
  const venue = fakeVenue({ maintenance: true });
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl });
  await assert.rejects(client.placeOrder(order()), /maintenance/);
  assert.equal(venue.posted.length, 0);
});

test('refuses to sign if RiseX omits the UniversalRouter instead of using the orders manager', async () => {
  const venue = fakeVenue({ routerMissing: true });
  const client = new RiseXClient({ account: ACCOUNT, signerKey: SIGNER_KEY, fetchImpl: venue.fetchImpl });
  await assert.rejects(client.placeOrder(order()), /UniversalRouter/);
  assert.equal(venue.posted.length, 0);
});

test('a permit signed by the wrong key is surfaced as the venue error', async () => {
  const venue = fakeVenue();
  const client = new RiseXClient({ account: ACCOUNT, signerKey: `0x${'ef'.repeat(32)}`, fetchImpl: venue.fetchImpl });
  await assert.rejects(client.placeOrder(order()), /403.*permit signature mismatch/);
});

test('requires both account and signer key', () => {
  assert.throws(() => new RiseXClient({ account: ACCOUNT, signerKey: null }), /FS_RISEX_SIGNER_KEY/);
});
