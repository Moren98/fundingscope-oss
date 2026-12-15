// Escáner de funding (de solo lectura): cada tick lee el tipo de funding de cada activo seguido en ambos venues y lo guarda en
// `funding_rates` (tipo por intervalo, intervalo, APR %, próximo cobro). Alimenta a la estrategia de carry y al paper.
//  - RISEx: una sola llamada a /v1/markets por pasada (la caché de 10 s del venue la comparte entre activos).
//  - TxFlow: activeAssetCtx por activo, por su cola de peticiones (respeta el límite del venue).
//  - Un venue que falla no detiene al otro; lastOk(asset, venue) guarda la última lectura buena (para «funding ilegible»).
//  - tick() nunca lanza. Purga a 30 días cada hora.
//  - stop(): corta la pasada en curso entre activos (y la espera entre ellos). Sin esto, una pasada del universo (decenas de
//    activos con 1 s de pausa) retenía la parada del motor hasta agotar su plazo de 30 s.
const VENUES = ['risex', 'txflow'];
const YEAR_MS = 365 * 24 * 3600 * 1000;
const RETENTION_MS = 30 * 24 * 3600 * 1000;
const PRUNE_EVERY_MS = 3600 * 1000;

/** APR % de un tipo por intervalo (fracción): rate × intervalos al año × 100. NaN si el intervalo no es válido. */
export const aprOf = (rate, intervalMs) => (intervalMs > 0 && Number.isFinite(rate) ? rate * (YEAR_MS / intervalMs) * 100 : NaN);

export function createFundingScanner({ venues, store, assets = () => ['XAU'], now = Date.now, log = () => {}, gapMs = 0 }) {
  const lastOkTs = new Map(); // `${asset}|${venue}` -> ts
  let lastPrune = -Infinity;
  let stopped = false;
  let wakeGap = null;

  async function scanOne(asset, venue) {
    try {
      const f = await venues[venue].funding(asset);
      const apr = aprOf(f.rate, f.intervalMs);
      if (!Number.isFinite(apr)) throw new Error('funding sin APR válido');
      const ts = now();
      store.insertFundingRate({ asset, venue, ts, rate: f.rate, intervalMs: f.intervalMs, apr, nextTs: f.nextTs ?? null });
      lastOkTs.set(`${asset}|${venue}`, ts);
    } catch (e) {
      log(`[funding] ${venue} ${asset}: ${e?.message ?? e}`);
    }
  }

  async function tick() {
    try {
      for (const asset of assets()) {
        if (stopped) return;
        // los dos venues a la vez: RISEx comparte su caché, TxFlow va por su cola
        await Promise.all(VENUES.map((v) => scanOne(asset, v)));
        if (stopped) return;
        if (gapMs > 0) {
          await new Promise((r) => { wakeGap = r; setTimeout(r, gapMs).unref?.(); });
          wakeGap = null;
        }
      }
      const t = now();
      if (t - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = t;
        store.pruneFundingRates(t - RETENTION_MS);
      }
    } catch (e) {
      log(`[funding] escáner: ${e?.message ?? e}`);
    }
  }

  return { tick, stop() { stopped = true; wakeGap?.(); }, lastOk: (asset, venue) => lastOkTs.get(`${asset}|${venue}`) ?? null };
}
