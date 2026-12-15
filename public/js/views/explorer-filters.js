const round2 = (n) => Math.round(n * 100) / 100;

/** Recompute long/short legs using only the venues the user kept. */
export function strategyFor(exchanges) {
  if (exchanges.length < 2) return null;
  const sorted = [...exchanges].sort((a, b) => a.apr - b.apr);
  const long = sorted[0];
  const short = sorted[sorted.length - 1];
  return {
    apr: round2(short.apr - long.apr),
    long: { exchange: long.exchange, apr: long.apr },
    short: { exchange: short.exchange, apr: short.apr },
  };
}

/**
 * @param {Array<{symbol, exchanges: Array<{exchange, apr}>}>} items
 * @param {{tokens: string[], venueIds: string[], minApr: number, minVenues: number}} filters
 */
export function filterRows(items, { tokens = [], venueIds, minApr = 0, minVenues = 1 }) {
  const allowed = new Set(venueIds);
  return items
    .filter((row) => !tokens.length || tokens.some((t) => row.symbol.startsWith(t)))
    .map((row) => {
      const exchanges = row.exchanges.filter((e) => allowed.has(e.exchange));
      return { ...row, exchanges, bestStrategy: strategyFor(exchanges) };
    })
    .filter((row) => row.exchanges.length >= Math.max(1, minVenues))
    .filter((row) => (row.bestStrategy?.apr ?? 0) >= minApr)
    .sort((a, b) => (b.bestStrategy?.apr ?? -1) - (a.bestStrategy?.apr ?? -1) || a.symbol.localeCompare(b.symbol));
}
