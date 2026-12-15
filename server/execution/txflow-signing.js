// TxFlow agent signing — docs https://docs.txflow.com/api/signing
//
// Scheme (Hyperliquid-style): connectionId = keccak256(msgpack(action without `type`) ‖ nonce u64 BE
// ‖ 0x00 vault flag), then EIP-712 Agent(string txflowNetwork,uint32 chainId,uint32 apiVersion,
// bytes32 connectionId) signed by the agent key. The protocol constants and the order-body key order
// below are verified against the byte test vectors in test/txflow-signing.test.ts (values cross-checked
// with HypurrQuant's MIT-licensed perp-cli reference implementation).
//
// Every signature is checked before it is returned: canonical low-S and recovery to the signer address.

import { keccak256, Signature, TypedDataEncoder, recoverAddress, Wallet } from 'ethers';
import { encode } from '@msgpack/msgpack';

export const TXFLOW_SIGNING_API_VERSION = 1;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export const TXFLOW_NETWORKS = {
  mainnet: { txflowNetwork: 'TxFlow-Mainnet', chainId: 869 },
  testnet: { txflowNetwork: 'TxFlow-Testnet', chainId: 2511 },
};

export const AGENT_TYPES = {
  Agent: [
    { name: 'txflowNetwork', type: 'string' },
    { name: 'chainId', type: 'uint32' },
    { name: 'apiVersion', type: 'uint32' },
    { name: 'connectionId', type: 'bytes32' },
  ],
};

export const APPROVE_AGENT_TYPES = {
  ApproveAgent: [
    { name: 'txflowNetwork', type: 'string' },
    { name: 'chainId', type: 'uint32' },
    { name: 'apiVersion', type: 'uint32' },
    { name: 'agentAddress', type: 'address' },
    { name: 'agentName', type: 'string' },
    { name: 'nonce', type: 'uint64' },
  ],
};

export function txflowDomain(net) {
  const n = TXFLOW_NETWORKS[net];
  if (!n) throw new Error(`Unknown TxFlow network: ${net}`);
  return { name: n.txflowNetwork, version: String(TXFLOW_SIGNING_API_VERSION), chainId: n.chainId, verifyingContract: ZERO_ADDRESS };
}

/** msgpack of the action with `type` stripped — the exact bytes the connectionId hashes. */
export function packAction(action) {
  const body = {};
  for (const [k, v] of Object.entries(action)) if (k !== 'type') body[k] = v;
  return encode(body);
}

/** connectionId = keccak256(msgpack ‖ nonce u64 BE ‖ 0x00). No-vault flag is always 0x00 here. */
export function connectionId(action, nonce) {
  if (!Number.isSafeInteger(nonce) || nonce <= 0) throw new Error(`TxFlow nonce must be a positive integer (got ${nonce})`);
  const packed = packAction(action);
  const data = new Uint8Array(packed.length + 9);
  data.set(packed);
  new DataView(data.buffer).setBigUint64(packed.length, BigInt(nonce), false);
  data[packed.length + 8] = 0;
  return keccak256(data);
}

async function checkedSignature(wallet, types, value) {
  const domain = txflowDomain(wallet._net);
  const raw = await wallet.signTypedData(domain, types, value);
  const sig = Signature.from(raw);
  if (BigInt(sig.s) > SECP256K1_HALF_N) throw new Error('TxFlow: non-canonical (high-S) signature — nothing sent');
  const digest = TypedDataEncoder.hash(domain, types, value);
  if (recoverAddress(digest, sig).toLowerCase() !== (await wallet.getAddress()).toLowerCase()) {
    throw new Error('TxFlow: signature does not recover to the signing key — nothing sent');
  }
  return { r: sig.r, s: sig.s, v: sig.v };
}

/** Sign a trading action (order/cancel/…) with the agent key. */
export async function signAgentAction(agentWallet, net, action, nonce) {
  const n = TXFLOW_NETWORKS[net];
  const cid = connectionId(action, nonce);
  agentWallet._net = net;
  return checkedSignature(agentWallet, AGENT_TYPES, {
    txflowNetwork: n.txflowNetwork, chainId: n.chainId, apiVersion: TXFLOW_SIGNING_API_VERSION, connectionId: cid,
  });
}

export function approveAgentAction(net, agentAddress, agentName, nonce) {
  if ((agentName ?? '').length > 64) throw new Error('TxFlow agent name is at most 64 characters');
  const n = TXFLOW_NETWORKS[net];
  return { type: 'approveAgent', txflowNetwork: n.txflowNetwork, chainId: n.chainId, apiVersion: TXFLOW_SIGNING_API_VERSION, agentAddress, agentName, nonce };
}

/** approveAgent is signed by the MASTER (account) key, not the agent. */
export async function signApproveAgent(masterWallet, net, action) {
  masterWallet._net = net;
  return checkedSignature(masterWallet, APPROVE_AGENT_TYPES, {
    txflowNetwork: action.txflowNetwork, chainId: action.chainId, apiVersion: action.apiVersion,
    agentAddress: action.agentAddress, agentName: action.agentName, nonce: action.nonce,
  });
}

let lastNonce = 0;
export function nextNonce(now = Date.now()) {
  lastNonce = Math.max(now, lastNonce + 1);
  return lastNonce;
}

// Never echo the value: ethers' own error prints the whole string, which may be a real key with a typo.
export const walletFromKey = (privateKey) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(privateKey ?? '').trim())) {
    throw new Error('private key is not 0x + 64 hex chars — check .env (placeholders like 0xYour… must be commented out)');
  }
  return new Wallet(String(privateKey).trim());
};
