// Grabación de libros (solo lectura): pares candidatos a las bandas, por turnos, a un ritmo mucho mayor que el explorador pero sin operar.
// Guarda en `record_books` el mejor precio de cada venue y lo que costaría llenar sizeUsd por cada lado, porque el primer nivel engaña: en SOL el
// cruce a 8.000 USD es el doble que el de L1. Una lectura por paso y ninguna con una orden en vuelo: las órdenes de TxFlow salen por la misma cola.
// step() nunca lanza. Un fallo se avisa una vez. Purga a 14 días cada hora.
const RETENTION_MS = 14 * 864e5;
const PRUNE_EVERY_MS = 3600 * 1000;

/** Coste en pb respecto a mid de llenar usd contra los niveles (mejor precio primero); null si el libro no llega. */
export function fillCostBps(levels, mid, usd, side) {
  let left = usd;
  let qty = 0;
  for (const { px, sz } of levels ?? []) {
    const take = Math.min(left, px * sz);
    left -= take;
    qty += take / px;
    if (left <= 1e-9) {
      const avg = usd / qty;
      return (side === 'buy' ? avg - mid : mid - avg) / mid * 1e4;
    }
  }
  return null;
}

const costs = (b, usd) => {
  const mid = (b.bid + b.ask) / 2;
  return { buy: fillCostBps(b.levels?.asks, mid, usd, 'buy'), sell: fillCostBps(b.levels?.bids, mid, usd, 'sell') };
};

export function createRecorder({ venues, store, assets = () => [], busy = () => false, sizeUsd = 8000, now = Date.now, log = () => {} }) {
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
        store.pruneRecord(t - RETENTION_MS);
      }
      const [rx, tx] = await Promise.all([venues.risex.book(asset), venues.txflow.book(asset)]);
      const r = costs(rx, sizeUsd);
      const x = costs(tx, sizeUsd);
      store.insertRecord({
        asset, ts: t, risexBid: rx.bid, risexAsk: rx.ask, txflowBid: tx.bid, txflowAsk: tx.ask,
        risexBuyBps: r.buy, risexSellBps: r.sell, txflowBuyBps: x.buy, txflowSellBps: x.sell,
      });
    } catch (e) {
      const key = String(e?.message ?? e);
      if (!told.has(key)) {
        told.add(key);
        log(`[record] ${key}`);
      }
    }
  }
  return { step };
}
