import { fetchJson } from '../exchanges/http.js';
import { EXCHANGES } from '../exchanges/index.js';
import { LIMITS, RISEX_REST, RISEX_CREDENTIALS, TXFLOW_REST, TXFLOW_CREDENTIALS } from './config.js';
import { SIDE, sizeLeg, buildRiseXOrder } from './risex.js';
import { txflowMarket, buildTxflowOrder } from './txflow.js';

const DEADLINE_WINDOW_SEC = 60;
const venueName = (id) => EXCHANGES.find((e) => e.id === id)?.name ?? id;
const round2 = (n) => Math.round(n * 100) / 100;

async function riseXMarket(symbol) {
  const { data } = await fetchJson(`${RISEX_REST}/v1/markets`);
  const target = String(symbol).toUpperCase();
  return (data.markets ?? []).find((m) => m.base_asset_symbol.split('/')[0].toUpperCase() === target) ?? null;
}

/** Build a dry-run plan for the leg that lives on `venueId`; the opposite leg is described for mirroring. */
export async function planRiseXLeg(opts) {
  return planLeg('risex', opts, async ({ row, legSide, cappedLeverage, strat }) => {
    const market = await riseXMarket(row.symbol);
    if (!market) throw new Error(`${row.symbol} is not listed on RiseX`);
    const maxLev = Math.min(cappedLeverage, Number(market.config.max_leverage));
    const markPrice = Number(market.mark_price);
    const { notional, baseSize } = sizeLeg({ capital: opts.capital, leverage: maxLev, price: markPrice });
    const order = buildRiseXOrder({
      market,
      side: SIDE[legSide],
      baseSize,
      markPrice,
      slippageBps: LIMITS.maxSlippageBps,
      builderId: RISEX_CREDENTIALS.builderId,
      deadlineSec: Math.floor(Date.now() / 1000) + DEADLINE_WINDOW_SEC,
    });
    return {
      leverage: maxLev,
      notional,
      warnings: order.warnings,
      baseSize: order.effectiveBaseSize,
      dexLeg: {
        side: legSide, venue: 'RiseX', markPrice, notionalUsd: round2(notional),
        baseSize: order.effectiveBaseSize, limitPrice: order.limitPrice,
        endpoint: `POST ${RISEX_REST}/v1/orders/place`, body: order.body,
      },
      credentialsPresent: Boolean(RISEX_CREDENTIALS.account && RISEX_CREDENTIALS.signer),
    };
  });
}

export async function planTxflowLeg(opts) {
  return planLeg('txflow', opts, async ({ row, legSide, cappedLeverage }) => {
    const market = await txflowMarket(row.symbol);
    if (!market) throw new Error(`${row.symbol} is not listed on TxFlow`);
    if (!(market.markPrice > 0)) throw new Error(`No mark price for ${row.symbol} on TxFlow`);
    const { notional, baseSize } = sizeLeg({ capital: opts.capital, leverage: cappedLeverage, price: market.markPrice });
    const order = buildTxflowOrder({
      market, legSide, baseSize, markPrice: market.markPrice, slippageBps: LIMITS.maxSlippageBps, nonce: Date.now(),
    });
    return {
      leverage: cappedLeverage,
      notional,
      warnings: order.warnings,
      baseSize: order.size,
      dexLeg: {
        side: legSide, venue: 'TxFlow', markPrice: market.markPrice, notionalUsd: round2(notional),
        baseSize: order.size, limitPrice: order.limitPx,
        endpoint: `POST ${TXFLOW_REST}/exchange`, body: order.envelope,
      },
      credentialsPresent: Boolean(TXFLOW_CREDENTIALS.account && TXFLOW_CREDENTIALS.agentKey),
    };
  });
}

async function planLeg(venueId, { opportunity, capital, leverage, apiBase = 'http://127.0.0.1:5173' }, buildLeg) {
  const row = await fetchOpportunity(opportunity, apiBase);
  const strat = row.bestStrategy;
  if (!strat) throw new Error(`${row.symbol} has no two-venue strategy right now`);
  const legSide = strat.long.exchange === venueId ? 'long' : strat.short.exchange === venueId ? 'short' : null;
  if (!legSide) throw new Error(`Best strategy for ${row.symbol} does not use ${venueName(venueId)} (${strat.long.exchange} / ${strat.short.exchange})`);

  const cappedLeverage = Math.min(leverage, LIMITS.maxLeverage);
  const built = await buildLeg({ row, legSide, cappedLeverage, strat });

  const otherSide = legSide === 'long' ? 'short' : 'long';
  const otherLeg = strat[otherSide];
  return {
    symbol: row.symbol,
    strategyApr: strat.apr,
    capital,
    leverage: built.leverage,
    rails: { ...LIMITS },
    railBreaches: railBreaches(built.notional, built.leverage, leverage, strat.apr, built.warnings),
    dexLeg: built.dexLeg,
    otherLeg: {
      side: otherSide, venue: venueName(otherLeg.exchange), venueId: otherLeg.exchange,
      fundingApr: otherLeg.apr, matchBaseSize: built.baseSize,
      note: 'Mirror this base size on the other venue to stay delta-neutral.',
    },
    credentialsPresent: built.credentialsPresent,
  };
}

async function fetchOpportunity(opportunity, apiBase) {
  if (opportunity && typeof opportunity === 'object') return opportunity;
  const { data } = await fetchJson(`${apiBase}/api/v1/funding-explorer?timeframe=live`);
  const row = data.items.find((r) => r.symbol === String(opportunity).toUpperCase());
  if (!row) throw new Error(`Symbol ${opportunity} not found in live funding data`);
  return row;
}

function railBreaches(notional, cappedLeverage, requestedLeverage, apr, orderWarnings) {
  const breaches = [...orderWarnings];
  if (notional > LIMITS.maxLegNotionalUsd) breaches.push(`leg notional $${round2(notional)} exceeds cap $${LIMITS.maxLegNotionalUsd}`);
  if (requestedLeverage > cappedLeverage) breaches.push(`leverage clamped ${requestedLeverage}x → ${cappedLeverage}x`);
  if (apr < LIMITS.minStrategyApr) breaches.push(`strategy APR ${apr}% below floor ${LIMITS.minStrategyApr}%`);
  return breaches;
}
