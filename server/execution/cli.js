// Execution CLI.
//   Dry-run (default):  node server/execution/cli.js --symbol SOL --venue txflow --capital 1000 --leverage 2
//   Sign demo (safe):   add --sign-demo  → signs the planned order with a THROWAWAY key, prints the real
//                        signed envelope, sends nothing, uses none of your keys.
//   Live (guarded):     add --live --confirm  → signs with FS_TXFLOW_AGENT_KEY (TxFlow) or FS_RISEX_SIGNER_KEY
//                        (RiseX) and submits ONE leg.
//                        Requires creds in .env and all rails green. A lone leg is directional until the
//                        other venue's leg is placed — size it tiny.
// The server must be running so live funding data is available on 127.0.0.1:5173.

import { Wallet } from 'ethers';
import { planRiseXLeg, planTxflowLeg } from './plan.js';
import { signTxflowEnvelope, signTxflowEnvelopeWithKey, submitTxflow } from './submitter.js';
import { RiseXClient } from './risex-client.js';
import { TXFLOW_NETWORK, TXFLOW_CREDENTIALS, RISEX_CREDENTIALS } from './config.js';

const PLANNERS = { risex: planRiseXLeg, txflow: planTxflowLeg };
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
  const symbol = args.symbol;
  const venue = (args.venue === true ? '' : args.venue) || 'risex';
  if (!symbol || symbol === true || !PLANNERS[venue]) {
    console.error('Usage: node server/execution/cli.js --symbol <SYM> [--venue risex|txflow] [--capital N] [--leverage N] [--sign-demo] [--live --confirm]');
    process.exit(1);
  }
  const capital = Number(args.capital) || 1000;
  const leverage = Number(args.leverage) || 2;
  const plan = await PLANNERS[venue]({ opportunity: symbol, capital, leverage });
  printPlan(plan);

  if (args['sign-demo']) return signDemo(venue, plan);
  if (args.live) return goLive(venue, plan, args);
}

function printPlan(p) {
  console.log(`\n${line}\n  ${p.symbol} · strategy APR ${p.strategyApr}%\n${line}`);
  console.log(`  Capital $${p.capital} · leverage ${p.leverage}x · rails:`, p.rails);
  const leg = p.dexLeg;
  console.log(`\n  ${leg.venue} leg  →  ${leg.side.toUpperCase()} (${leg.side === 'long' ? 'Buy' : 'Sell'})`);
  console.log(`    mark $${leg.markPrice} · notional $${leg.notionalUsd} · size ${leg.baseSize} · IOC limit $${leg.limitPrice}`);
  console.log(`    ${leg.endpoint}`);
  console.log(indent(JSON.stringify(leg.body, null, 2), 4));
  console.log(`\n  Other leg  →  ${p.otherLeg.side.toUpperCase()} on ${p.otherLeg.venue} (funding ${p.otherLeg.fundingApr}% APR)`);
  console.log(`    match base size ${p.otherLeg.matchBaseSize}. ${p.otherLeg.note}`);
  console.log(p.railBreaches.length ? `\n  ⚠ RAIL BREACHES (block a live order):` : `\n  ✓ Within all configured rails.`);
  for (const b of p.railBreaches) console.log(`    - ${b}`);
  console.log(`  Credentials loaded: ${p.credentialsPresent ? 'yes' : 'no'}`);
}

async function signDemo(venue, plan) {
  const throwaway = Wallet.createRandom();
  let signed;
  if (venue === 'txflow') {
    signed = await signTxflowEnvelope(throwaway, TXFLOW_NETWORK, plan.dexLeg.body.action);
  } else {
    // Real domain, router and nonce-state from the public API; throwaway account + signer, nothing posted.
    const client = new RiseXClient({ account: Wallet.createRandom().address, signerKey: throwaway.privateKey });
    signed = await client.signOrder(plan.dexLeg.body);
  }
  console.log(`\n${line}\n  SIGN DEMO · signed with a throwaway key (${throwaway.address})\n${line}`);
  console.log('  This is a venue-valid signed request. It was NOT sent. Your keys were not used.');
  console.log(indent(JSON.stringify(signed, null, 2), 2));
  console.log(`${line}\n`);
}

async function goLive(venue, plan, args) {
  if (!args.confirm) { console.error('\nRefusing --live without --confirm.'); process.exit(2); }
  if (plan.railBreaches.length) { console.error('\nRefusing --live: rail breaches above. Lower capital/leverage or adjust FS_* limits.'); process.exit(2); }
  if (venue === 'txflow' && !TXFLOW_CREDENTIALS.agentKey) { console.error('\nRefusing --live: FS_TXFLOW_AGENT_KEY not set in .env.'); process.exit(2); }
  if (venue === 'risex' && !(RISEX_CREDENTIALS.account && RISEX_CREDENTIALS.signer)) {
    console.error('\nRefusing --live: FS_RISEX_ACCOUNT / FS_RISEX_SIGNER_KEY not set in .env.'); process.exit(2);
  }
  console.error(`\n⚠ Submitting ONE ${plan.dexLeg.venue} leg on mainnet. This is a directional position until you place the ${plan.otherLeg.venue} leg.`);
  let result;
  if (venue === 'txflow') {
    const envelope = await signTxflowEnvelopeWithKey(TXFLOW_CREDENTIALS.agentKey, TXFLOW_NETWORK, plan.dexLeg.body.action);
    result = await submitTxflow(envelope);
  } else {
    const client = new RiseXClient({ account: RISEX_CREDENTIALS.account, signerKey: RISEX_CREDENTIALS.signer });
    result = await client.placeOrder(plan.dexLeg.body);
  }
  console.log(`\n  ✓ Submitted. Venue response:`, JSON.stringify(result));
}

const indent = (s, n) => s.split('\n').map((l) => ' '.repeat(n) + l).join('\n');

main().catch((err) => {
  console.error(`\nFailed: ${err.message}\n`);
  process.exit(1);
});
