import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeOrderDataV3, placeOrderHashV3, cancelOrderHashV3, cancelAllHashV3, signVerifyWitness,
  nextBitmapNonce, MAX_BITMAP_INDEX,
} from '../server/execution/risex-signing.js';

// Action-hash vectors cross-checked against the official risex-ts SDK (ethers v6), as pinned in
// perp-farming-bot tests/test_risex_signing.py — that Python port places real mainnet orders.
test('place-order hash matches SDK vector: market IOC buy', () => {
  const h = placeOrderHashV3({ marketId: 1, sizeSteps: 1428, priceTicks: 0, side: 0, orderType: 0, timeInForce: 3 });
  assert.equal(h, '0xaa65bd47e91a2b93d09d4b08dcc91cd8e1e1c22f3546348b600366c35cae5adc');
});

test('place-order hash matches SDK vector: post-only limit sell, ExpireBoth', () => {
  const h = placeOrderHashV3({
    marketId: 2, sizeSteps: 500000, priceTicks: 350000, side: 1, orderType: 1, timeInForce: 0, postOnly: true, stpMode: 2,
  });
  assert.equal(h, '0xc6e53f74de519b4b307c78e4ddc5bd4679ba70d65dc925fa5d7c822c0d4833af');
});

test('place-order hash with a client order id matches the Python reference', () => {
  const h = placeOrderHashV3({
    marketId: 1, sizeSteps: 12500, priceTicks: 802400, side: 0, orderType: 1, timeInForce: 3, stpMode: 2, clientOrderId: 987654321n,
  });
  assert.equal(h, '0x2d8da6057c55c817a27154ac5091bd9c28da7c7a769e791a5899b366c4fbf4a2');
});

test('cancel hashes match SDK vectors', () => {
  assert.equal(cancelOrderHashV3(1, 12345n), '0x911e447909441fdc8da81ba5631a1b50ff2e0b195b20cff7d1fc4bfd39d15e1d');
  assert.equal(cancelAllHashV3(0), '0xddb18d9e3484b54701ebb021e3e9064fb01635efcde9cc600f924aa3378253cd');
});

test('orderData packs every field into its bit range', () => {
  const d = encodeOrderDataV3({ marketId: 3, sizeSteps: 7, priceTicks: 9, side: 1, orderType: 1, timeInForce: 3, reduceOnly: true, stpMode: 1 });
  assert.equal(d >> 70n, 3n);
  assert.equal((d >> 38n) & 0xffffffffn, 7n);
  assert.equal((d >> 14n) & 0xffffffn, 9n);
  // flags: side | reduceOnly<<2 | stp<<3 | orderType<<5 | tif<<6
  assert.equal((d >> 6n) & 0xffn, BigInt(1 | (1 << 2) | (1 << 3) | (1 << 5) | (3 << 6)));
  assert.equal((d >> 1n) & 0x1fn, 1n); // header version
  assert.ok(d < 1n << 88n);
});

test('orderData rejects values that would silently truncate', () => {
  assert.throws(() => encodeOrderDataV3({ marketId: 1, sizeSteps: 2 ** 32, priceTicks: 1, side: 0, orderType: 1, timeInForce: 3 }), /sizeSteps/);
  assert.throws(() => encodeOrderDataV3({ marketId: 1, sizeSteps: 1, priceTicks: 2 ** 24, side: 0, orderType: 1, timeInForce: 3 }), /priceTicks/);
  assert.throws(() => encodeOrderDataV3({ marketId: 70000, sizeSteps: 1, priceTicks: 1, side: 0, orderType: 1, timeInForce: 3 }), /marketId/);
  assert.throws(() => encodeOrderDataV3({ marketId: 1, sizeSteps: 1, priceTicks: 1, side: 2, orderType: 1, timeInForce: 3 }), /side/);
  assert.throws(() => encodeOrderDataV3({ marketId: 1, sizeSteps: 1.5, priceTicks: 1, side: 0, orderType: 1, timeInForce: 3 }), /sizeSteps/);
});

test('builder attribution is refused until it has its own verified vector', () => {
  assert.throws(() => placeOrderHashV3({ marketId: 1, sizeSteps: 1, priceTicks: 1, side: 0, orderType: 1, timeInForce: 3, builderId: 7 }), /builder/i);
});

test('VerifyWitness signature is byte-identical to the Python signer and base64-encoded', async () => {
  const hash = placeOrderHashV3({
    marketId: 2, sizeSteps: 500000, priceTicks: 350000, side: 1, orderType: 1, timeInForce: 0, postOnly: true, stpMode: 2,
  });
  const domain = { name: 'RISEx', version: '1', chainId: 4153, verifyingContract: `0x${'11'.repeat(20)}` };
  const sig = await signVerifyWitness(`0x${'ab'.repeat(32)}`, domain, {
    account: `0x${'44'.repeat(20)}`, target: `0x${'22'.repeat(20)}`, hash, nonceAnchor: 114, nonceBitmap: 5, deadline: 1735689600,
  });
  assert.equal(sig, 'V6QgHUYpdfQHxinOuK8DhRmOekitUC4Gw7imLEwKiiAbGsW3p0MJUQYBAJKmPSd1jn0ieQjT6dK3a7GurKvXShw=');
  assert.equal(Buffer.from(sig, 'base64').length, 65);
});

test('bitmap nonces never repeat and roll the anchor past index 207', () => {
  assert.deepEqual(nextBitmapNonce({ nonce_anchor: '10', current_bitmap_index: '4' }, null), { anchor: 10, bitmap: 4 });
  // nonce-state not yet updated after our last order → skip forward, never reuse
  assert.deepEqual(nextBitmapNonce({ nonce_anchor: '10', current_bitmap_index: '4' }, { anchor: 10, bitmap: 4 }), { anchor: 10, bitmap: 5 });
  assert.deepEqual(nextBitmapNonce({ nonce_anchor: '10', current_bitmap_index: '9' }, { anchor: 10, bitmap: 4 }), { anchor: 10, bitmap: 9 });
  assert.deepEqual(
    nextBitmapNonce({ nonce_anchor: '10', current_bitmap_index: String(MAX_BITMAP_INDEX) }, { anchor: 10, bitmap: MAX_BITMAP_INDEX }),
    { anchor: 11, bitmap: 0 },
  );
});
