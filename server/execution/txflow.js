// Pure TxFlow order construction + market lookup. No signing and no order submission here — it returns
// the exact `/exchange` envelope that would be POSTed, with the agent signature left as a dry-run stub.

import { fetchJson } from '../exchanges/http.js';
import { TXFLOW_REST, TXFLOW_API_VERSION } from './config.js';

const HEADERS = { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION };

async function txflowInfo(body) {
  const res = await fetchJson(`${TXFLOW_REST}/info`, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
  if (res?.success === false) throw new Error(res.message ?? 'txflow info error');
  return res.data ?? res;
}

export async function txflowMarket(symbol) {
  const target = String(symbol).toUpperCase();
  const meta = await txflowInfo({ type: 'perpMeta' });
  const m = (meta.universe ?? []).find((u) => (u.baseCurrency ?? u.name).toUpperCase() === target && !u.delisted);
  if (!m) return null;
  const ctx = await txflowInfo({ type: 'activeAssetCtx', coin: String(m.index) });
  const markPrice = Number(ctx.markPx ?? ctx.nodeCtx?.markPx);
  return {
    index: m.index,
    priceTick: Number(m.priceTick),
    szDecimals: m.szDecimals,
    maxMarketOrderSize: m.maxMarketOrderSize,
    markPrice,
  };
}

export const floorToDecimals = (value, decimals) => {
  const f = 10 ** decimals;
  return Math.floor(value * f + 1e-9) / f; // epsilon: 0.29 × 100 = 28.999… must stay 0.29
};
export const roundPriceToTick = (price, tick) => Math.round(price / tick) * tick;
// Decimal places implied by a tick/step string like "0.1" or "0.001", to emit clean price/size strings.
export const decimalsOf = (step) => {
  const s = String(step);
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.length - dot - 1;
};

/**
 * @param {{ market, legSide, baseSize, markPrice, slippageBps, nonce }} p
 * @returns {{ endpoint, order, envelope, size, limitPx, warnings }}
 */
export function buildTxflowOrder({ market, legSide, baseSize, markPrice, slippageBps, nonce }) {
  const isBuy = legSide === 'long';
  const slip = slippageBps / 10_000;
  const bounded = isBuy ? markPrice * (1 + slip) : markPrice * (1 - slip);
  const pxDecimals = decimalsOf(market.priceTick);
  const limitPx = Number(roundPriceToTick(bounded, market.priceTick).toFixed(pxDecimals));
  const size = Number(floorToDecimals(baseSize, market.szDecimals).toFixed(market.szDecimals));

  const warnings = [];
  if (size <= 0) warnings.push('size rounds down to zero — increase capital or leverage');
  if (market.maxMarketOrderSize && size > market.maxMarketOrderSize) {
    warnings.push(`size ${size} exceeds market maxMarketOrderSize ${market.maxMarketOrderSize}`);
  }
  if (!(limitPx > 0)) warnings.push('limit price is not positive');

  // Abbreviated keys in the node's exact key order (a, b, p, s, r, t, m) — this order is what the agent
  // signature's msgpack hashes, so it must not change. Builder attribution is intentionally omitted:
  // its byte position isn't covered by the verified vectors, and a wrong order would break the signature.
  const order = {
    a: market.index,
    b: isBuy,
    p: String(limitPx),
    s: String(size),
    r: false,
    t: { limit: { tif: 'Ioc' } },
    m: 'cross',
  };

  const envelope = {
    action: { type: 'order', grouping: 'na', orders: [order] },
    nonce,
    signature: { r: '0xDRY-RUN', s: '0xDRY-RUN', v: 0 },
    vaultAddress: null,
    signatureChainId: null,
  };
  return { endpoint: 'POST /exchange', order, envelope, size, limitPx, warnings };
}
