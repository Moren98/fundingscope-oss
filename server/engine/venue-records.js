// Normalizers from the REAL read responses of the venues (shapes captured with scripts/capture-fills.js on 2026-11-03)
// to the rows stored in venue_fills / venue_funding. Pure; each throws on a malformed row (the sync counts and alerts).
//
//  TxFlow  POST /info {type:'userFills', user, offset, limit} -> data: { data: [fill], hasMore, total } (paged, newest first)
//          fill: coin, px, sz (strings), side 'B'|'A', time (ms), fee (USD string), tid (trade id), oid (order id),
//                tradeSide 'Taker'|'Maker', instrumentId (= perp index), reduceOnly ... There is NO cloid in a fill.
//  RISEx   GET /v1/trade-history?account&sorted_by=-time&limit&page -> data: { trades: [trade], page, has_next_page }
//          trade: id (unique), market_id, order_id, side 'BUY'|'SELL', price, size, fee (USD), liquidity_indicator,
//                 time (ns string), client_order_id ('' when none; our uint64 clientIdFor otherwise)
//  RISEx   GET /v1/account/funding-payments?account -> data: { records: [rec], page, has_next_page }
//          rec: market_id, funding_payment, position_size, block_time (ns), funding_rate, is_settled, entry_type
//  TxFlow funding: userFunding / userFillsByTime / userFundingHistory answer HTTP 403 "This action is not allowed": no
//          funding endpoint is known for TxFlow, so none is stored for it.
//
// RISEx funding sign: `funding_payment` has the sign of (funding_rate x long position) in every captured record (positive =
// the account PAID), so amount (USD received +) = -funding_payment. UNVERIFIED against the web for a single record:
// RISEX_FUNDING_PAID_POSITIVE flips it in one place.

export const RISEX_FUNDING_PAID_POSITIVE = true;

const maps = new WeakMap();
function assetMaps(registry) {
  let m = maps.get(registry);
  if (!m) {
    m = { txIndex: new Map(), rxMarket: new Map() };
    for (const asset of registry.common()) {
      const meta = registry.get(asset);
      m.txIndex.set(meta.txflow.index, asset);
      m.rxMarket.set(meta.risex.marketId, asset);
    }
    maps.set(registry, m);
  }
  return m;
}

const num = (x, what) => {
  const n = Number(x);
  if (x === null || x === undefined || x === '' || !Number.isFinite(n)) throw new Error(`${what} inválido: ${JSON.stringify(x)}`);
  return n;
};
const pos = (x, what) => {
  const n = num(x, what);
  if (!(n > 0)) throw new Error(`${what} debe ser > 0: ${x}`);
  return n;
};
const liquidityOf = (x) => {
  const l = String(x ?? '').toLowerCase();
  return l === 'maker' || l === 'taker' ? l : null;
};
/** ns (string or number) -> ms. */
export const nsToMs = (ns) => Number(BigInt(String(ns)) / 1_000_000n);

export function normalizeTxflowFill(row, registry) {
  const side = row.side === 'B' ? 'buy' : row.side === 'A' ? 'sell' : null;
  if (!side) throw new Error(`txflow fill: side desconocido ${JSON.stringify(row.side)}`);
  if (row.tid === undefined || row.tid === null || row.tid === '') throw new Error('txflow fill sin tid');
  const asset = assetMaps(registry).txIndex.get(Number(row.instrumentId)) ?? String(row.coin ?? '');
  if (!asset) throw new Error('txflow fill sin activo');
  return {
    venue: 'txflow', venueId: String(row.tid), asset, ts: pos(row.time, 'time'), side,
    qty: pos(row.sz, 'sz'), px: pos(row.px, 'px'), fee: num(row.fee, 'fee'), liquidity: liquidityOf(row.tradeSide),
    orderId: row.oid === undefined || row.oid === null ? null : String(row.oid), cloid: null, raw: row,
  };
}

export function normalizeRisexTrade(row, registry) {
  const side = row.side === 'BUY' ? 'buy' : row.side === 'SELL' ? 'sell' : null;
  if (!side) throw new Error(`risex trade: side desconocido ${JSON.stringify(row.side)}`);
  if (!row.id) throw new Error('risex trade sin id');
  const asset = assetMaps(registry).rxMarket.get(Number(row.market_id)) ?? `m${row.market_id}`;
  return {
    venue: 'risex', venueId: String(row.id), asset, ts: nsToMs(row.time), side,
    qty: pos(row.size, 'size'), px: pos(row.price, 'price'), fee: num(row.fee, 'fee'), liquidity: liquidityOf(row.liquidity_indicator),
    orderId: row.order_id ? String(row.order_id) : null, cloid: row.client_order_id ? String(row.client_order_id) : null, raw: row,
  };
}

// TxFlow userFundings row (documented shape): amount is signed, positive = USD COLLECTED (opposite sign to RISEx's funding_payment, which
// is positive when PAID). fundingRate viene en PORCENTAJE (como activeAssetCtx). Verificado en real el 2026-11-04. The key is coin + time (one settlement per coin and instant). szi is signed: the snapshot size is |szi|.
export function normalizeTxflowFunding(row, registry) {
  if (!Number.isFinite(Number(row.time)) || !(Number(row.time) > 0)) throw new Error('txflow funding sin time');
  const amount = num(row.amount, 'amount');
  const base = String(row.coin ?? '').split('-')[0].toUpperCase();
  if (!base) throw new Error('txflow funding sin coin');
  const asset = registry.get(base) ? base : base;
  return {
    venue: 'txflow', venueId: `${base}:${Number(row.time)}`, asset, ts: Number(row.time), amount,
    rate: row.fundingRate === '' || row.fundingRate == null ? null : num(row.fundingRate, 'fundingRate') / 100, // PORCENTAJE (verificado en real) -> fracción
    positionSize: row.szi === '' || row.szi == null ? null : Math.abs(num(row.szi, 'szi')),
    settled: true, raw: row,
  };
}

export function normalizeRisexFunding(rec, registry) {
  if (rec.market_id === undefined || !rec.block_time) throw new Error('risex funding sin market_id / block_time');
  const paid = num(rec.funding_payment, 'funding_payment');
  const asset = assetMaps(registry).rxMarket.get(Number(rec.market_id)) ?? `m${rec.market_id}`;
  return {
    venue: 'risex', venueId: `${rec.market_id}:${rec.block_time}:${rec.entry_type ?? ''}`, asset, ts: nsToMs(rec.block_time),
    amount: Object.is(paid, 0) ? 0 : (RISEX_FUNDING_PAID_POSITIVE ? -paid : paid),
    rate: rec.funding_rate === '' || rec.funding_rate == null ? null : num(rec.funding_rate, 'funding_rate'),
    positionSize: rec.position_size === '' || rec.position_size == null ? null : num(rec.position_size, 'position_size'),
    settled: rec.is_settled === true, raw: rec,
  };
}
