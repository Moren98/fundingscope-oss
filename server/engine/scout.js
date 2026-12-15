// Explorador de pares (solo lectura): un activo por paso, por turnos, lee el libro de ambos venues y lo guarda en `scout_books`.
// Sirve para decidir qué pares merecen el colector rápido sin cargar la cola de TxFlow, por la que salen las órdenes: TxFlow no tiene
// lectura de libros en lote (allMids y bbo dan «not allowed»), así que vigilarlos todos a ritmo de colector dejaría las órdenes detrás.
// Con una orden en vuelo no lee nada. step() nunca lanza. Un fallo se avisa una vez por activo y venue. Purga a 14 días cada hora.
const RETENTION_MS = 14 * 864e5;
const PRUNE_EVERY_MS = 3600 * 1000;

export function createScout({ venues, store, assets = () => [], busy = () => false, now = Date.now, log = () => {} }) {
  let turn = 0;
  let lastPrune = -Infinity;
  const told = new Set();

  async function step() {
    try {
      if (busy()) return;
      const list = assets();
      if (!list.length) return;
      const asset = list[turn++ % list.length];
      const t = now();
      if (t - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = t;
        store.pruneScout(t - RETENTION_MS);
      }
      const [rx, tx] = await Promise.all([venues.risex.book(asset), venues.txflow.book(asset)]);
      store.insertScout({
        asset, ts: t, risexBid: rx.bid, risexAsk: rx.ask, txflowBid: tx.bid, txflowAsk: tx.ask,
        risexBidSz: rx.bidSz, risexAskSz: rx.askSz, txflowBidSz: tx.bidSz, txflowAskSz: tx.askSz,
      });
    } catch (e) {
      const key = String(e?.message ?? e);
      if (!told.has(key)) {
        told.add(key);
        log(`[scout] ${key}`);
      }
    }
  }
  return { step };
}
