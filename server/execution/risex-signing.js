// RiseX v3 order signing — docs https://developer.rise.trade, layouts from the official risex-ts SDK.
//
// Two layers: an action hash keccak256(abi.encode(actionTypeHash, headerFlags, orderData, builderId,
// clientOrderId, ttlUnits)), then an EIP-712 VerifyWitness permit over that hash signed by the session
// SIGNER key. The hashes are verified against SDK vectors in test/risex-signing.test.js, and the
// signature byte-for-byte against perp-farming-bot's Python signer, which places real mainnet orders.
//
// Pure: no network here. The permit's domain, target and nonce come from the API (see risex-client.js).

import { AbiCoder, Signature, TypedDataEncoder, Wallet, keccak256, recoverAddress, toUtf8Bytes } from 'ethers';

const abi = AbiCoder.defaultAbiCoder();
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const PLACE_ORDER_TYPEHASH = keccak256(toUtf8Bytes('RISE_PERPS_PLACE_ORDER_V1'));
const CANCEL_ORDER_TYPEHASH = keccak256(toUtf8Bytes('RISE_PERPS_CANCEL_ORDER_V1'));
const CANCEL_ALL_TYPEHASH = keccak256(toUtf8Bytes('RISE_PERPS_CANCEL_ALL_ORDERS_V1'));

// Header flags (risex-ts encoder.ts).
const FLAG_PERMIT = 0x01;
const FLAG_BUILDER = 0x02;
const FLAG_CLIENT_ID = 0x04;
const FLAG_TTL = 0x10;

export const ORDER_TYPE = { market: 0, limit: 1 };
export const TIF = { gtc: 0, ioc: 3 };
export const STP = { expireMaker: 0, expireTaker: 1, expireBoth: 2 };
export const MAX_BITMAP_INDEX = 207;

export const VERIFY_WITNESS_TYPES = {
  VerifyWitness: [
    { name: 'account', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'hash', type: 'bytes32' },
    { name: 'nonceAnchor', type: 'uint48' },
    { name: 'nonceBitmap', type: 'uint8' },
    { name: 'deadline', type: 'uint32' },
  ],
};

function bits(name, value, width) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error(`RiseX ${name} must be an integer (got ${value})`);
  const v = BigInt(value);
  if (v < 0n || v >= 1n << BigInt(width)) throw new Error(`RiseX ${name} ${value} does not fit in ${width} bits`);
  return v;
}

/**
 * Pack an order into the 88-bit v3 orderData (big-endian):
 *   [87:70] marketId(16) | [69:38] sizeSteps(32) | [37:14] priceTicks(24) | [13:6] flags(8) | [5:1] version=1 | [0] 0
 * flags: bit0 side, bit1 postOnly, bit2 reduceOnly, bits3-4 stpMode, bit5 orderType, bits6-7 timeInForce.
 */
export function encodeOrderDataV3({ marketId, sizeSteps, priceTicks, side, orderType, timeInForce, postOnly = false, reduceOnly = false, stpMode = 0 }) {
  const flags = bits('side', side, 1)
    | (postOnly ? 1n : 0n) << 1n
    | (reduceOnly ? 1n : 0n) << 2n
    | bits('stpMode', stpMode, 2) << 3n
    | bits('orderType', orderType, 1) << 5n
    | bits('timeInForce', timeInForce, 2) << 6n;
  return bits('marketId', marketId, 16) << 70n
    | bits('sizeSteps', sizeSteps, 32) << 38n
    | bits('priceTicks', priceTicks, 24) << 14n
    | flags << 6n
    | 1n << 1n;
}

/** Action hash for POST /v1/orders/place. */
export function placeOrderHashV3({ builderId = 0, clientOrderId = 0, ttlUnits = 0, ...order }) {
  // With a builder the SDK also encodes builderFeeBps — not covered by our vectors, so refuse rather than guess.
  if (Number(builderId) !== 0) throw new Error('RiseX builder attribution is not verified — set FS_RISEX_BUILDER_ID=0');
  const coid = bits('clientOrderId', clientOrderId, 64);
  const ttl = bits('ttlUnits', ttlUnits, 16);
  let header = FLAG_PERMIT;
  if (coid !== 0n) header |= FLAG_CLIENT_ID;
  if (ttl !== 0n) header |= FLAG_TTL;
  return keccak256(abi.encode(
    ['bytes32', 'uint8', 'uint256', 'uint16', 'uint64', 'uint16'],
    [PLACE_ORDER_TYPEHASH, header, encodeOrderDataV3(order), 0, coid, ttl],
  ));
}

/** Action hash for POST /v1/orders/cancel (restingOrderId from open orders). */
export const cancelOrderHashV3 = (marketId, restingOrderId) =>
  keccak256(abi.encode(['bytes32', 'uint256', 'uint256'], [CANCEL_ORDER_TYPEHASH, marketId, restingOrderId]));

/** Action hash for POST /v1/orders/cancel-all (marketId 0 = every market). */
export const cancelAllHashV3 = (marketId) =>
  keccak256(abi.encode(['bytes32', 'uint256'], [CANCEL_ALL_TYPEHASH, marketId]));

/** Sign the VerifyWitness permit with the signer key. Returns the 65-byte signature in BASE64 (the API rejects hex). */
export async function signVerifyWitness(signerKey, domain, message) {
  const wallet = new Wallet(signerKey);
  const raw = await wallet.signTypedData(domain, VERIFY_WITNESS_TYPES, message);
  const sig = Signature.from(raw);
  if (BigInt(sig.s) > SECP256K1_HALF_N) throw new Error('RiseX: non-canonical (high-S) signature — nothing sent');
  const digest = TypedDataEncoder.hash(domain, VERIFY_WITNESS_TYPES, message);
  if (recoverAddress(digest, sig).toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error('RiseX: signature does not recover to the signer key — nothing sent');
  }
  return Buffer.from(sig.serialized.slice(2), 'hex').toString('base64');
}

/**
 * Pick the permit nonce from GET /v1/nonce-state. Never reuse one we already signed even if nonce-state
 * lags (skipping bitmap indices is valid, repeating one is rejected); past index 207 roll the anchor.
 */
export function nextBitmapNonce(state, last) {
  let anchor = Number(state.nonce_anchor);
  let bitmap = Number(state.current_bitmap_index);
  if (last && (anchor < last.anchor || (anchor === last.anchor && bitmap <= last.bitmap))) {
    anchor = last.anchor;
    bitmap = last.bitmap + 1;
  }
  if (bitmap > MAX_BITMAP_INDEX) { anchor += 1; bitmap = 0; }
  return { anchor, bitmap };
}
