const YEAR_MS = 365 * 24 * 3_600_000;

export function toApr(fundingRate, intervalMs) {
  if (fundingRate == null || !intervalMs) return null;
  return fundingRate * (YEAR_MS / intervalMs) * 100;
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {Record<string, Array<{symbol, fundingRate, intervalMs, markPrice}>>} ratesByExchange
 * @returns {Map<string, Map<string, {apr, fundingRate, intervalMs, markPrice}>>} symbol -> exchange -> quote
 */
export function indexBySymbol(ratesByExchange) {
  const bySymbol = new Map();
  for (const [exchange, rows] of Object.entries(ratesByExchange)) {
    for (const row of rows) {
      const apr = toApr(row.fundingRate, row.intervalMs);
      if (apr == null || !row.symbol) continue;
      const quotes = bySymbol.get(row.symbol) ?? new Map();
      if (!quotes.has(exchange)) quotes.set(exchange, { ...row, apr });
      bySymbol.set(row.symbol, quotes);
    }
  }
  return bySymbol;
}

// Long the venue that pays longs most (lowest APR), short the one paying shorts most.
export function bestStrategy(aprByExchange) {
  const entries = Object.entries(aprByExchange).filter(([, apr]) => apr != null);
  if (entries.length < 2) return null;
  const sorted = [...entries].sort((a, b) => a[1] - b[1]);
  const [longEx, longApr] = sorted[0];
  const [shortEx, shortApr] = sorted[sorted.length - 1];
  return {
    apr: round2(shortApr - longApr),
    long: { exchange: longEx, apr: round2(longApr) },
    short: { exchange: shortEx, apr: round2(shortApr) },
  };
}

export function buildRows(aprBySymbol, quotesBySymbol = new Map()) {
  return [...aprBySymbol.entries()].map(([symbol, aprByExchange]) => {
    const quotes = quotesBySymbol.get(symbol) ?? new Map();
    const exchanges = Object.entries(aprByExchange).map(([exchange, apr]) => {
      const q = quotes.get(exchange);
      return {
        exchange,
        apr: round2(apr),
        fundingRate: q?.fundingRate ?? null,
        fundingIntervalMs: q?.intervalMs ?? null,
        markPrice: q?.markPrice ?? null,
      };
    });
    return { symbol, bestStrategy: bestStrategy(aprByExchange), exchanges };
  });
}

const SORTERS = {
  apr: (r) => r.bestStrategy?.apr ?? -Infinity,
  symbol: (r) => r.symbol,
  venues: (r) => r.exchanges.length,
};

export function sortRows(rows, sortBy = 'apr', order = 'desc') {
  const key = SORTERS[sortBy] ?? SORTERS.apr;
  const dir = order === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka === kb) return a.symbol.localeCompare(b.symbol);
    return ka > kb ? dir : -dir;
  });
}
