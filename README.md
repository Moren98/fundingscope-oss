# FundingScope

Delta-neutral funding-rate and price-spread arbitrage between two perpetual DEXs, [TxFlow](https://docs.txflow.com)
and [RISEx](https://developer.rise.trade), plus a read-only funding-rate explorer across eight venues.

> **Status.** FundingScope is a personal tool with a single operator. It has traded real funds in production
> since November 2026, but it is young, its operator UI and most code comments are in Spanish, and nothing about
> its interfaces is stable yet. It signs and sends real orders: read the safety section before giving it keys.

## What is in the repo

| Part | Entry point | Needs keys? |
|---|---|---|
| Funding explorer (web app + JSON API) | `npm start` | No, public APIs only |
| Single-leg execution CLI | `node server/execution/cli.js` | Only for `--live` |
| Trading engine (24/7 service + Telegram mini app) | `npm run engine` | Yes |

Requirements: Node.js **22.13 or newer** (the engine uses the built-in `node:sqlite`). Runtime dependencies are
`ethers` and `@msgpack/msgpack`.

```bash
npm ci
npm test         # 834 tests with Node's built-in runner and coverage
npm start        # funding explorer at http://localhost:5173
```

## Funding explorer

- `server/exchanges/` has one fetcher per venue: Hyperliquid, Backpack, Pacifica, Lighter, Binance, Bybit, TxFlow
  and RISEx. It uses public endpoints only.
- `server/aggregator.js` annualises every rate to APR (`rate × periods per year × 100`). For each token it picks
  **long = lowest APR venue** and **short = highest APR venue**, so the strategy APR is short − long.
- `server/history.js` snapshots every 15 min to `data/history.json`, keeping 7 days, for 8h / 24h / 7d averages.
- API endpoints:
  - `GET /api/v1/funding-explorer?timeframe=live|8h|24h|7d&sortBy=apr|symbol|venues&sortOrder=asc|desc`
  - `GET /api/v1/exchanges`
- `public/` is a vanilla ES-module SPA with a home page, the explorer (filters, search, timeframes) and calculators.

To add a venue, write an async fetcher that returns `{ symbol, fundingRate, intervalMs, markPrice }[]` and register
it in `EXCHANGES`. Then add its badge and trade URL in `public/js/lib/exchanges.js`.

## Execution CLI

The CLI builds the exact on-exchange order for one leg. Keys are read only from the environment or a local `.env`,
never from the command line.

```bash
# Dry run: builds the order and checks the safety rails; signs and sends nothing.
node server/execution/cli.js --symbol SOL --venue txflow --capital 1000 --leverage 2

# Sign demo: signs with a throwaway key to prove the pipeline; sends nothing and uses none of your keys.
node server/execution/cli.js --symbol SOL --venue txflow --sign-demo

# Live: signs with your configured key and submits ONE leg. It needs credentials in .env and green rails.
node server/execution/cli.js --symbol XRP --venue risex --capital 20 --leverage 1 --live --confirm
```

Order signing is checked against published vectors:
- **TxFlow** (`server/execution/txflow-signing.js`): byte-verified against the vectors in TxFlow's signing docs
  (`test/txflow-signing.test.js`).
- **RISEx** (`server/execution/risex-signing.js`): EIP-712 signing checked against the hash vectors of the official
  `risex-ts` SDK (`test/risex-signing.test.js`).

The CLI places single legs only; two-leg execution with rollback lives in the engine.

## Trading engine

`server/engine/main.js` runs one long-lived process that wires these modules together:

- **Venue adapters** (`venues/txflow.js`, `venues/risex.js`): one interface for both venues, with REST and
  WebSocket order books plus private account streams.
- **Executor** (`executor.js`): the only module that sends orders. Its rule is that a leg never stays unhedged.
  - Leg A goes first. Its fill is measured from the change in position.
  - Leg B mirrors exactly what A filled, with increasing slippage. If B still cannot cover, the uncovered part of A
    is undone and an alert goes out.
  - Every step is saved before it runs, so an interrupted operation is recovered at startup.
  - It can also open or close with a post-only maker leg on RISEx hedged by a taker leg on TxFlow (`maker.js`).
- **Attribution and reconciliation** (`attribution.js`, `fillsync.js`): each venue position is split into bot-owned,
  manual and external parts. Real fills and funding payments are pulled from the venues and tied back to the
  operations that caused them.
- **Strategies** (`strategies/`):
  - `spread-arb.js` enters when the cross-venue spread beats a rolling 24 h percentile and exits once the captured
    spread covers a target multiple of round-trip fees.
  - `funding-carry.js` holds a delta-neutral position to collect the funding difference.
  - Both have paper instances that follow live prices with the same rules without sending orders.
- **Watchdog and alerts** (`watchdog.js`, `alerts.js`, `telegram.js`): leg imbalance checks, pauses and Telegram
  alerts with key redaction.
- **Operator API and mini app** (`api.js`, `public/tg/`): a Telegram Web App to start and stop strategies, place
  manual legs, see state, costs and cycles, and change settings. Requests must carry Telegram-signed `initData`.
- **Store** (`store.js`): SQLite (WAL) holding operations, orders, fills, cycles, settings, spreads and funding rates.

### Safety model

- **Scoped keys.** The engine uses a TxFlow **agent key** approved by your main wallet, and a RISEx **session
  signer** registered in the RISEx web app. Your main wallet key is never needed at runtime.
  - To approve a TxFlow agent once: `FS_TXFLOW_MASTER_KEY=0x… node server/execution/approve-agent.js --name fundingscope`.
    Add `--confirm` to register it on-chain, then remove the master key from the environment.
- **Rails.** `FS_MAX_LEG_NOTIONAL_USD`, `FS_MAX_SLIPPAGE_BPS`, `FS_MAX_LEVERAGE` and optional total and daily cost
  caps. The defaults are test-sized and refuse anything bigger.
- **Strategies start disabled.** Paper instances run, but nothing trades until you start a strategy.
- **Stopping never closes positions.** On SIGTERM the engine waits up to 30 s for in-flight operations and resumes
  any leftovers on the next start. Closing is always an explicit action.
- **No order for a position the account does not hold.** Before a close, the engine checks the account. If the
  position is missing, it pauses the asset (`position_mismatch`) instead of retrying.
- **TxFlow market blocks.** When TxFlow blocks a market ("instrument N is not allowed"), the engine stops opening
  in that asset. A close that would start on RISEx starts on TxFlow instead.

### Configuration and running

Copy `.env.example` to `.env`. It documents every variable; most of its comments are in Spanish.

The engine needs:
- `FS_TXFLOW_ACCOUNT` and `FS_TXFLOW_AGENT_KEY`;
- `FS_RISEX_ACCOUNT` and `FS_RISEX_SIGNER_KEY`;
- `FS_TG_BOT_TOKEN` and `FS_TG_CHAT_IDS`;
- in production, `FS_TG_WEBAPP_URL` (https).

For local development without Telegram, set `FS_ENGINE_DEV_NOAUTH=1`. The engine accepts it only on loopback and
outside `NODE_ENV=production`.

```bash
npm run engine   # node --env-file=.env server/engine/main.js, API on 127.0.0.1:5180
```

Invalid or missing configuration stops the engine at startup with an explicit error.

### Deployment

`deploy/` holds:
- a Dockerfile and a Compose file for running behind Traefik;
- `update.sh`, a git-based update script with rollback;
- a systemd unit;
- `vigia.sh` / `vigia.js`, a host-side cron watchdog that reports engine downtime, closed cycles, loops and
  accounting mismatches to Telegram.

Secrets go in a separate env file outside the repo (`/etc/fundingscope/secrets.env`, mode 600). Step-by-step
instructions are in [`deploy/DEPLOY.md`](deploy/DEPLOY.md) (Spanish).

## Repository layout

```
server/exchanges/   funding fetchers for the explorer
server/execution/   order construction, signing and the single-leg CLI
server/engine/      trading engine (venues, executor, strategies, API, store)
public/             explorer SPA; public/tg/ is the Telegram mini app
scripts/            read-only capture, research and diagnostics scripts
test/               node:test suites and recorded venue responses (test/engine/fixtures)
deploy/             Docker, Compose, systemd, update script and watchdog
docs/               WebSocket research notes
```

## Contributing and security

Issues and pull requests are welcome. Run `npm test` before opening a PR. Changes to signing, the executor or
reconciliation need a test that fails without the change.

Please report security problems privately through a GitHub security advisory, not in a public issue. Never paste
keys, `.env` contents or account addresses into an issue.

## Credits

TxFlow protocol constants and order-body key order were cross-checked against HypurrQuant's MIT-licensed
`perp-cli`. RISEx signing layouts follow the official `risex-ts` SDK.

## License

MIT, see [LICENSE](LICENSE). This software signs and sends real orders that move real funds. It comes with no
warranty and is not financial advice: run it in paper mode first and use it at your own risk.
