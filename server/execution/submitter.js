// Signs a TxFlow order action with the agent key and (only when explicitly asked) submits it to the
// node. Signing is byte-verified in test/txflow-signing.test.js. Submission is guarded in the CLI.

import { signAgentAction, nextNonce, walletFromKey } from './txflow-signing.js';
import { TXFLOW_REST, TXFLOW_API_VERSION } from './config.js';

/** Produce the full /exchange envelope with a real agent signature over the given action. */
export async function signTxflowEnvelope(agentWallet, net, action, nonce = nextNonce()) {
  const signature = await signAgentAction(agentWallet, net, action, nonce);
  return { action, signature, nonce, vaultAddress: null, signatureChainId: null };
}

/** Sign using a private key string (from .env — never from the chat). */
export async function signTxflowEnvelopeWithKey(agentKey, net, action, nonce) {
  return signTxflowEnvelope(walletFromKey(agentKey), net, action, nonce);
}

/** POST a signed envelope to the TxFlow node. fetchImpl is injectable for tests. */
export async function submitTxflow(envelope, fetchImpl = fetch) {
  const res = await fetchImpl(`${TXFLOW_REST}/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION },
    body: JSON.stringify(envelope),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.status === 'err') {
    const text = body?.message ?? body?.response ?? `HTTP ${res.status}`;
    const err = new Error(`TxFlow /exchange rejected: ${text} (code ${body?.code ?? '?'})`);
    err.txflowCode = body?.code ?? null;
    err.txflowText = text;
    err.httpStatus = res.status;
    throw err;
  }
  return body;
}
