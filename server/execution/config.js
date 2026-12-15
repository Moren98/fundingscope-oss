// Safety rails for the execution engine. Defaults are deliberately tiny; raise them in .env only once
// a strategy is validated with real minimum-size orders. In dry-run these produce warnings; once live
// wiring exists they become hard blocks.

const num = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

export const LIMITS = {
  maxLegNotionalUsd: num('FS_MAX_LEG_NOTIONAL_USD', 50),
  maxSlippageBps: num('FS_MAX_SLIPPAGE_BPS', 30),
  maxLeverage: num('FS_MAX_LEVERAGE', 3),
  minStrategyApr: num('FS_MIN_STRATEGY_APR', 5),
};

export const RISEX_REST = process.env.FS_RISEX_REST ?? 'https://api.rise.trade';

export const TXFLOW_REST = process.env.FS_TXFLOW_REST ?? 'https://api.txflow.com';
export const TXFLOW_API_VERSION = process.env.FS_TXFLOW_API_VERSION ?? '2026-08-16';
export const TXFLOW_NETWORK = process.env.FS_TXFLOW_NETWORK ?? 'mainnet';

// Never read from the chat. The runner loads these from the environment / a local .env only.
export const RISEX_CREDENTIALS = {
  account: process.env.FS_RISEX_ACCOUNT ?? null,
  signer: process.env.FS_RISEX_SIGNER_KEY ?? null,
  builderId: Number(process.env.FS_RISEX_BUILDER_ID) || 0,
};

export const TXFLOW_CREDENTIALS = {
  account: process.env.FS_TXFLOW_ACCOUNT ?? null,
  agentKey: process.env.FS_TXFLOW_AGENT_KEY ?? null,
  builderAddress: process.env.FS_TXFLOW_BUILDER_ADDRESS ?? null,
  builderFeeTenthsBp: Number(process.env.FS_TXFLOW_BUILDER_FEE_TBP) || 0,
};
