import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TypedDataEncoder, hexlify } from 'ethers';
import {
  txflowDomain, packAction, connectionId, signAgentAction, approveAgentAction, signApproveAgent,
  AGENT_TYPES, nextNonce, walletFromKey,
} from '../server/execution/txflow-signing.js';

// Documented order action and a fixed nonce — the byte vectors come from the TxFlow signing docs /
// perp-cli reference. Reproducing them proves our msgpack + EIP-712 is byte-identical to the node.
const DOC_ORDER = { type: 'order', grouping: 'na', orders: [{ a: 1, b: true, p: '50000.0', s: '0.01', r: false, t: { limit: { tif: 'Gtc' } } }] };
const NONCE = 1_700_000_000_000;
const DOC_KEY = `0x${'ab'.repeat(32)}`;

test('EIP-712 domain hashes match the published values', () => {
  assert.equal(TypedDataEncoder.hashDomain(txflowDomain('mainnet')), '0x878a21f7c464d592bad925771b5ab6f52897c4321b30eb6cfdf4ea55c749ad8d');
  assert.equal(TypedDataEncoder.hashDomain(txflowDomain('testnet')), '0x839dd579adc05b1545a37213db5dd3dc6928532ddf73dfa1b53f647421060a8f');
});

test('msgpack of the action (type stripped) matches the documented bytes', () => {
  assert.equal(
    hexlify(packAction(DOC_ORDER)),
    '0x82a867726f7570696e67a26e61a66f72646572739186a16101a162c3a170a735303030302e30a173a4302e3031a172c2a17481a56c696d697481a3746966a3477463',
  );
});

test('connectionId = keccak(msgpack ‖ nonce BE8 ‖ 0x00) matches the vector', async () => {
  assert.equal(await connectionId(DOC_ORDER, NONCE), '0x6546d1c3acf430a28a0b2552c66e985f6543646660874734732ae9e9daf4d806');
});

test('agent digest and signature match the reference vector', async () => {
  const cid = await connectionId(DOC_ORDER, NONCE);
  const digest = TypedDataEncoder.hash(txflowDomain('testnet'), AGENT_TYPES, { txflowNetwork: 'TxFlow-Testnet', chainId: 2511, apiVersion: 1, connectionId: cid });
  assert.equal(digest, '0xeae1ae63709636fb9567accd33bc5dd2717bfac4d97e9a853f91c7fb391e1cc6');
  const sig = await signAgentAction(walletFromKey(DOC_KEY), 'testnet', DOC_ORDER, NONCE);
  assert.equal(sig.r, '0x4064848dd881985c52dacdc00f7046f1010f7f370e34620d36fcf3b2d1ecb3e0');
  assert.equal(sig.s, '0x25c45ad67b9506ac653fc3658f47aa8b6002bfa86a31ae619b334d71aa8b4f6f');
});

test('approveAgent action and signature match the reference vector', async () => {
  const action = approveAgentAction('testnet', '0x0202020202020202020202020202020202020202', 'my-trading-bot', 2000);
  const sig = await signApproveAgent(walletFromKey(DOC_KEY), 'testnet', action);
  assert.equal(sig.r, '0x4431d4afb9fcd0dcd619afd55a7044cc26cb0ee1d436a1b06d836da217842ead');
  assert.equal(sig.s, '0x54a0755ee3d8c241235a1828a2be732d72e9c152b5de25fc7c169966de4210f7');
});

test('nonces are millisecond timestamps, strictly increasing', () => {
  const a = nextNonce(1000);
  const b = nextNonce(1000);
  assert.ok(b > a);
});

test('walletFromKey rejects placeholders without echoing the value', () => {
  assert.throws(() => walletFromKey('0xYourScopedAgentPrivateKey'), (e) => /64 hex/.test(e.message) && !e.message.includes('YourScoped'));
  assert.equal(walletFromKey(` ${DOC_KEY} `).privateKey, DOC_KEY);
});
