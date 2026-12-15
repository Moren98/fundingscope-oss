// Pure finance helpers shared by the views (unit-tested under /test).

/** Simple (non-compounding) carry earned on `notional` at `aprPct` over `days`. */
export function carryEarnings(notional, aprPct, days) {
  if (!(notional > 0) || !Number.isFinite(aprPct) || !(days > 0)) return 0;
  return notional * (aprPct / 100) * (days / 365);
}

/** Delta-neutral: capital is split across two legs, each leg earns its side of the spread. */
export function deltaNeutralEarnings(capital, spreadAprPct, days, leverage = 1) {
  const perLegNotional = (capital / 2) * Math.max(1, leverage);
  return carryEarnings(perLegNotional, spreadAprPct, days);
}

export function valuePerPoint(poolUsd, totalPoints) {
  if (!(poolUsd > 0) || !(totalPoints > 0)) return 0;
  return poolUsd / totalPoints;
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Price gap between legs in %, positive when the short leg trades richer (entry tailwind). */
export function entrySpreadPct(longPrice, shortPrice) {
  if (!(longPrice > 0) || !(shortPrice > 0)) return null;
  return ((shortPrice - longPrice) / longPrice) * 100;
}
