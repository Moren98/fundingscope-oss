// Coste neto del día (UTC) de un PAR: ciclos de spread reales de ese activo cerrados hoy (PnL real o, si aún no llegó, el estimado)
// + posiciones de carry reales de ese activo cerradas hoy (neto = funding − comisiones + PnL de precio). Negativo = pérdida.
// Cada par tiene su tope (2026-11-09): antes se sumaban todos y las pérdidas de XAU paraban SOL y XRP. Sin activo: toda la cuenta.
export const DAY_MS = 86_400_000;
export const utcDay = (t) => Math.floor(t / DAY_MS) * DAY_MS;

// A manual reset only changes the cap's accounting window. Historical cycles and the configured limit stay intact.
export function dailyCostSince(store, t) {
  const day = utcDay(t);
  const resetTs = store.getSetting('dailyCostResetTs', null);
  return Number.isSafeInteger(resetTs) && resetTs >= day && resetTs <= t ? resetTs + 1 : day;
}

export function todaysNetUsd(store, t, asset = null) {
  const since = dailyCostSince(store, t);
  const mine = (r) => asset == null || r.asset === asset;
  const spread = store.recentRealCycles(since).filter(mine).reduce((n, r) => n + (r.realPnlUsd ?? r.pnlUsd ?? 0), 0);
  const carry = store.recentRealCarry(since).filter(mine).reduce((n, r) => n + (r.netUsd ?? 0), 0);
  return spread + carry;
}
