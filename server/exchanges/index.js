import { fetchJson, toNumber, normalizeSymbol, mapPool, sleep, HOUR_MS } from './http.js';

const rate = (symbol, fundingRate, intervalMs, markPrice) => ({
  symbol: normalizeSymbol(symbol),
  fundingRate: toNumber(fundingRate),
  intervalMs,
  markPrice: toNumber(markPrice),
});

async function hyperliquid() {
  const [meta, ctxs] = await fetchJson('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  });
  return meta.universe
    .map((asset, i) => ({ asset, ctx: ctxs[i] }))
    .filter(({ asset, ctx }) => ctx && !asset.isDelisted)
    .map(({ asset, ctx }) => rate(asset.name, ctx.funding, HOUR_MS, ctx.markPx));
}

async function backpack() {
  const [prices, markets] = await Promise.all([
    fetchJson('https://api.backpack.exchange/api/v1/markPrices'),
    fetchJson('https://api.backpack.exchange/api/v1/markets'),
  ]);
  const intervals = new Map(markets.map((m) => [m.symbol, toNumber(m.fundingInterval)]));
  return prices
    .filter((p) => p.symbol.endsWith('_PERP'))
    .map((p) => rate(p.symbol, p.fundingRate, intervals.get(p.symbol) ?? HOUR_MS, p.markPrice));
}

async function pacifica() {
  const { data } = await fetchJson('https://api.pacifica.fi/api/v1/info/prices');
  return data.map((p) => rate(p.symbol, p.funding, HOUR_MS, p.mark));
}

// Lighter's endpoint reports every venue normalised to an 8h rate.
async function lighter() {
  const { funding_rates: rows } = await fetchJson('https://mainnet.zklighter.elliot.ai/api/v1/funding-rates');
  return rows
    .filter((r) => r.exchange === 'lighter')
    .map((r) => rate(r.symbol, r.rate, 8 * HOUR_MS, null));
}

async function binance() {
  const [premium, info] = await Promise.all([
    fetchJson('https://fapi.binance.com/fapi/v1/premiumIndex'),
    fetchJson('https://fapi.binance.com/fapi/v1/fundingInfo'),
  ]);
  const hours = new Map(info.map((i) => [i.symbol, i.fundingIntervalHours]));
  return premium
    .filter((p) => p.symbol.endsWith('USDT') && !p.symbol.includes('_'))
    .map((p) => rate(p.symbol, p.lastFundingRate, (hours.get(p.symbol) ?? 8) * HOUR_MS, p.markPrice));
}

async function bybit() {
  const { result } = await fetchJson('https://api.bybit.com/v5/market/tickers?category=linear');
  return result.list
    .filter((t) => t.symbol.endsWith('USDT') && t.fundingRate !== '')
    .map((t) => rate(t.symbol, t.fundingRate, (toNumber(t.fundingIntervalHour) ?? 8) * HOUR_MS, t.markPrice));
}

const TXFLOW_HEADERS = { 'content-type': 'application/json', 'x-api-version': '2026-08-16' };

async function txflowInfo(body) {
  const res = await fetchJson('https://api.txflow.com/info', { method: 'POST', headers: TXFLOW_HEADERS, body: JSON.stringify(body) });
  if (res?.success === false) throw new Error(res.message ?? 'txflow info error');
  return res.data ?? res;
}

// TxFlow has no batch funding endpoint, so funding is one request per market and the API rate-limits
// hard. We cache the market list, rank by 24h volume, and only pull contexts for the most liquid names
// (the only ones with arbitrage-worthy depth), throttled well under the limit.
const TXFLOW_TOP_N = 60;
const TXFLOW_META_TTL_MS = 10 * 60_000;
let txflowMetaCache = { at: 0, markets: [] };

async function txflowMarkets() {
  if (Date.now() - txflowMetaCache.at < TXFLOW_META_TTL_MS) return txflowMetaCache.markets;
  const [meta, web] = await Promise.all([txflowInfo({ type: 'perpMeta' }), txflowInfo({ type: 'webData2' })]);
  const volume = new Map((web.assetCtxs ?? []).map((c) => [normalizeSymbol(c.coin), toNumber(c.dayNtlVlm) ?? 0]));
  const markets = (meta.universe ?? [])
    .filter((m) => !m.delisted && !m.haltTrading)
    .map((m) => ({ index: m.index, base: m.baseCurrency ?? m.name }))
    .sort((a, b) => (volume.get(normalizeSymbol(b.base)) ?? 0) - (volume.get(normalizeSymbol(a.base)) ?? 0))
    .slice(0, TXFLOW_TOP_N);
  txflowMetaCache = { at: Date.now(), markets };
  return markets;
}

async function txflow() {
  const markets = await txflowMarkets();
  // TxFlow rate-limits bursts; serialised at ~2 req/s it is reliable, and this runs on a slow cadence.
  const ctxs = await mapPool(markets, 1, async (m) => {
    await sleep(450);
    try {
      const d = await txflowInfo({ type: 'activeAssetCtx', coin: String(m.index) });
      const n = d.nodeCtx;
      if (!n || n.funding == null) return null;
      const intervalMs = n.nextFundingTime && n.prevFundingTime ? n.nextFundingTime - n.prevFundingTime : HOUR_MS;
      // TxFlow reports funding as a percent per interval (e.g. 0.00125 = 0.00125%/h); others use a fraction.
      const fundingFraction = toNumber(n.funding) / 100;
      return rate(m.base, fundingFraction, intervalMs, n.markPx ?? d.markPx);
    } catch {
      return null;
    }
  });
  return ctxs.filter(Boolean);
}

async function risex() {
  const { data } = await fetchJson('https://api.rise.trade/v1/markets');
  return (data.markets ?? [])
    .filter((m) => m.active && m.current_funding_rate != null)
    .map((m) => rate(m.base_asset_symbol.split('/')[0], m.current_funding_rate, toNumber(m.funding_interval) / 1e6, m.mark_price));
}

export const EXCHANGES = [
  { id: 'hyperliquid', name: 'Hyperliquid', kind: 'DEX', fetch: hyperliquid, trade: (s) => `https://app.hyperliquid.xyz/trade/${s}` },
  { id: 'backpack', name: 'Backpack', kind: 'DEX', fetch: backpack, trade: (s) => `https://backpack.exchange/trade/${s}_USD_PERP` },
  { id: 'pacifica', name: 'Pacifica', kind: 'DEX', fetch: pacifica, trade: (s) => `https://app.pacifica.fi/trade/${s}` },
  { id: 'lighter', name: 'Lighter', kind: 'DEX', fetch: lighter, trade: (s) => `https://app.lighter.xyz/trade/${s}` },
  { id: 'binance', name: 'Binance', kind: 'CEX', fetch: binance, trade: (s) => `https://www.binance.com/en/futures/${s}USDT` },
  { id: 'bybit', name: 'Bybit', kind: 'CEX', fetch: bybit, trade: (s) => `https://www.bybit.com/trade/usdt/${s}USDT` },
  { id: 'txflow', name: 'TxFlow', kind: 'DEX', fetch: txflow, refreshMs: 150_000, trade: (s) => `https://app.txflow.com/trade/${s}-USDC` },
  { id: 'risex', name: 'RiseX', kind: 'DEX', fetch: risex, trade: (s) => `https://rise.trade/trade/${s}` },
];
