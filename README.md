# FundingScope

Cross-exchange perpetual funding-rate explorer and delta-neutral arbitrage finder.

## Run

```bash
npm start        # http://localhost:5173  (Node >= 20, no dependencies)
npm test         # unit tests + coverage
```

## How it works

- `server/exchanges/` – one adapter per venue (Hyperliquid, Backpack, Pacifica, Lighter, Binance, Bybit), public APIs only.
- `server/aggregator.js` – annualises every rate to APR (`rate × periods per year × 100`), then per token picks
  **long = lowest APR venue, short = highest APR venue**; strategy APR = short − long.
- `server/history.js` – snapshots every 15 min to `data/history.json` (7-day retention) for 8h / 24h / 7d averages.
- `GET /api/v1/funding-explorer?timeframe=live|8h|24h|7d&sortBy=apr|symbol|venues&sortOrder=asc|desc`
- `public/` – vanilla ES-module SPA: Home, Funding explorer (filters, search, timeframes, Execute modal), Calculators.

Adding a venue: write an async fetcher returning `{ symbol, fundingRate, intervalMs, markPrice }[]`,
register it in `EXCHANGES`, and add its badge/trade URL in `public/js/lib/exchanges.js`.

## Execution engine (`server/execution/`)

Turns an opportunity into the exact on-exchange order for its DEX leg. Keys are read only from the
environment / a local `.env`, never passed inline.

```bash
# Dry run — builds the exact order, checks rails, signs/sends nothing:
node server/execution/cli.js --symbol SOL --venue txflow --capital 1000 --leverage 2
node server/execution/cli.js --symbol SOL --venue risex  --capital 1000 --leverage 2

# Sign demo — signs with a throwaway key to prove the pipeline, sends nothing, uses none of your keys:
node server/execution/cli.js --symbol SOL --venue txflow --sign-demo

# Live — signs with FS_TXFLOW_AGENT_KEY / FS_RISEX_SIGNER_KEY and submits ONE leg. Needs .env creds + green rails:
node server/execution/cli.js --symbol SOL --venue txflow --capital 20 --leverage 1 --live --confirm
node server/execution/cli.js --symbol XRP --venue risex  --capital 20 --leverage 1 --live --confirm
```

Safety rails (env, tiny defaults): `FS_MAX_LEG_NOTIONAL_USD` (50), `FS_MAX_SLIPPAGE_BPS` (30),
`FS_MAX_LEVERAGE` (3), `FS_MIN_STRATEGY_APR` (5). TxFlow live creds: `FS_TXFLOW_ACCOUNT`,
`FS_TXFLOW_AGENT_KEY` (a scoped agent key from `approveAgent`, not your main wallet), `FS_TXFLOW_NETWORK`.
RiseX live creds: `FS_RISEX_ACCOUNT`, `FS_RISEX_SIGNER_KEY` (a registered session signer, not your main wallet).

TxFlow agent signing (`txflow-signing.js`) is byte-verified against the published vectors in
`test/txflow-signing.test.js`. Protocol constants and the order-body key order were cross-checked with
HypurrQuant's MIT-licensed `perp-cli` reference implementation. RiseX order signing
(`risex-signing.js`, EIP-712 `VerifyWitness`) is verified against the risex-ts SDK hash vectors. Each
leg is placed on its own; the two-leg orchestrator (with rollback) is not built yet.

## License

MIT, see [LICENSE](LICENSE). This software signs and sends real orders that move real funds. It comes with no warranty and is not financial advice: run it in paper mode first and use it at your own risk.
