// One-time TxFlow agent setup. Your MASTER (account) wallet signs an `approveAgent` action that
// authorises a scoped AGENT key to place orders on its behalf. Run it once per agent key.
//
//   # preview only (signs locally with the master key, sends nothing):
//   FS_TXFLOW_MASTER_KEY=0x... node server/execution/approve-agent.js --name fundingscope
//   # actually register on-chain:
//   FS_TXFLOW_MASTER_KEY=0x... node server/execution/approve-agent.js --name fundingscope --confirm
//
// If FS_TXFLOW_AGENT_KEY is set, its address is approved. Otherwise a fresh agent key is generated and
// printed once — save it in .env as FS_TXFLOW_AGENT_KEY and keep it secret. The master key is only ever
// needed for this approval; remove it from the environment afterwards.

import { Wallet } from 'ethers';
import { approveAgentAction, signApproveAgent, nextNonce, walletFromKey } from './txflow-signing.js';
import { submitTxflow } from './submitter.js';
import { TXFLOW_NETWORK, TXFLOW_CREDENTIALS } from './config.js';

const line = '─'.repeat(60);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[key] = next; i += 1; } else { args[key] = true; }
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const agentName = (args.name === true ? '' : args.name) || 'fundingscope';
  const masterKey = process.env.FS_TXFLOW_MASTER_KEY;

  if (!masterKey) {
    console.error(`\nSet FS_TXFLOW_MASTER_KEY (your account wallet private key) to sign the approval.`);
    console.error(`It is used only for this one-time action; remove it afterwards.\n`);
    process.exit(2);
  }

  const master = walletFromKey(masterKey);
  const { agent, generated } = resolveAgent();
  if (agent.address.toLowerCase() === master.address.toLowerCase()) {
    console.error('\nThe agent address must differ from the master address.');
    process.exit(2);
  }

  const nonce = nextNonce();
  const action = approveAgentAction(TXFLOW_NETWORK, agent.address, agentName, nonce);
  const signature = await signApproveAgent(master, TXFLOW_NETWORK, action);
  const envelope = { action, signature, nonce, vaultAddress: null, signatureChainId: null };

  console.log(`\n${line}\n  approveAgent · ${TXFLOW_NETWORK}\n${line}`);
  console.log(`  Master (account): ${master.address}`);
  console.log(`  Agent label:      ${agentName}`);
  console.log(`  Agent address:    ${agent.address}`);
  if (generated) {
    console.log(`\n  ⚠ New agent key generated — SAVE THIS, it is shown once:`);
    console.log(`    FS_TXFLOW_ACCOUNT=${master.address}`);
    console.log(`    FS_TXFLOW_AGENT_KEY=${agent.privateKey}`);
  }
  console.log(`\n  Signed envelope:`);
  console.log(indent(JSON.stringify(envelope, null, 2), 4));

  if (!args.confirm) {
    console.log(`\n${line}\n  Preview only — not sent. Re-run with --confirm to register on-chain.\n`);
    return;
  }
  const result = await submitTxflow(envelope);
  console.log(`\n  ✓ Agent approved. Node response:`, JSON.stringify(result));
  console.log(`  You can now trade with FS_TXFLOW_AGENT_KEY and remove FS_TXFLOW_MASTER_KEY from your env.\n`);
}

function resolveAgent() {
  if (TXFLOW_CREDENTIALS.agentKey) return { agent: walletFromKey(TXFLOW_CREDENTIALS.agentKey), generated: false };
  return { agent: Wallet.createRandom(), generated: true };
}

const indent = (s, n) => s.split('\n').map((l) => ' '.repeat(n) + l).join('\n');

main().catch((err) => {
  console.error(`\napproveAgent failed: ${err.message}\n`);
  process.exit(1);
});
