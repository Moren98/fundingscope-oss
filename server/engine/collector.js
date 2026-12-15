// Spread collector (spec §5.5): every intervalMs it reads both venues' top of book for each followed asset and
// stores the cross-venue spread in %, positive = that direction captures price in our favour:
//   buyRisexPct  = (txflowBid - risexAsk) / mid * 100   (buy on RISEx, sell on TxFlow)
//   sellRisexPct = (risexBid - txflowAsk) / mid * 100   (sell on RISEx, buy on TxFlow)
// mid = mean of the four prices. A row is written only when both books of that tick succeeded.
// Freshness is tracked per (asset, venue) from the last successful book; fresh(asset) needs both within staleMs.
// tick() never throws; the loop awaits the tick, then sleeps (no overlap, no accumulation).
// The assets of a tick are read in parallel: in series a round of three pairs took ~1 s, and with the pause the books were
// read every ~2 s (live 2026-11-09). The TxFlow queue still spaces the requests.

const VENUES = ['risex', 'txflow'];
const RETENTION_MS = 7 * 24 * 3600 * 1000;
const PRUNE_EVERY_MS = 3600 * 1000;
const isWsBook = (b) => b?.source === 'ws';
const ok = (x) => Number.isFinite(x) && x > 0;

export function createCollector({
  venues, store, alert, clearAlert, assets = () => ['XAU'], paused = () => false,
  intervalMs = 1000, pausedIntervalMs = 5000, staleMs = 10_000, now = Date.now, sleep,
  liveBooks = null,
}) {
  const lastOk = new Map(); // `${asset}|${venue}` -> ts of the last successful book
  const firstSeen = new Map(); // asset -> ts of its first tick (grace before "never had data" counts as stale)
  const alerted = new Set(); // assets with a collector_stale alert currently raised
  const lastAttempt = new Map(); // paused assets need fewer read-only book requests
  const refreshOnResume = new Set(); // never trade on a paused asset's last sample after unpausing
  const pendingRows = []; // filas del tick en curso: se escriben juntas, en una transacción, al terminar el tick
  const depthOf = new Map(); // asset -> { ts, risex, txflow }: the levels of the last stored row (same ts as the row)
  let lastPrune = -Infinity;
  const latest = new Map();
  const revisions = new Map();
  const liveAssets = new Set();

  const age = (asset, venue, t) => t - (lastOk.get(`${asset}|${venue}`) ?? firstSeen.get(asset) ?? t);
  const fresh = (asset) => {
    if (paused(asset)) { refreshOnResume.add(asset); return false; }
    const t = now();
    if (liveAssets.has(asset) && !liveBooks?.(asset)) return false;
    return !refreshOnResume.has(asset) && VENUES.every((v) => lastOk.has(`${asset}|${v}`) && t - lastOk.get(`${asset}|${v}`) <= staleMs);
  };
  const safe = (fn) => { try { fn(); } catch { /* alert plumbing must not break the loop */ } };

  // risexWs: el libro de RISEx de esta fila viene del WebSocket verificado (el REST de RISEx a veces sirve un libro viejo sin
  // marca de tiempo). Solo vive en la fila en memoria; no se guarda en el histórico.
  function publish(asset, books, t, persist, risexWs = isWsBook(books.risex)) {
    const rx = books.risex, tx = books.txflow;
    if (![rx, tx].every((b) => b && ok(b.bid) && ok(b.ask) && b.ask > b.bid)) return false;
    const mid = (rx.bid + rx.ask + tx.bid + tx.ask) / 4;
    const row = {
      asset, ts: t,
      buyRisexPct: (tx.bid - rx.ask) / mid * 100,
      sellRisexPct: (rx.bid - tx.ask) / mid * 100,
      risexBid: rx.bid, risexAsk: rx.ask, txflowBid: tx.bid, txflowAsk: tx.ask,
    };
    if (persist) pendingRows.push(row); // la fila en memoria (latest) se actualiza ya; solo el disco espera al final del tick
    latest.set(asset, { ...row, risexWs });
    if (rx.levels && tx.levels) depthOf.set(asset, { ts: t, risex: rx.levels, txflow: tx.levels });
    else depthOf.delete(asset);
    for (const v of VENUES) lastOk.set(`${asset}|${v}`, t);
    return true;
  }

  function update(asset) {
    // Synchronous cache reads only: a socket event must never trigger REST traffic.
    if (!liveBooks || !assets().includes(asset)) return false;
    if (paused(asset)) { refreshOnResume.add(asset); return false; }
    const books = liveBooks(asset);
    if (!books || !publish(asset, books, now(), false, true)) return false; // los libros en vivo salen de las cachés WS (sin `source`)
    liveAssets.add(asset);
    revisions.set(asset, (revisions.get(asset) ?? 0) + 1);
    refreshOnResume.delete(asset);
    return true;
  }

  async function collect(asset) {
    const t = now();
    const revision = revisions.get(asset);
    if (!firstSeen.has(asset)) firstSeen.set(asset, t);
    const res = await Promise.allSettled(VENUES.map((v) => Promise.resolve().then(() => venues[v].book(asset, { stream: true }))));
    // A REST read started before a stream event cannot overwrite that event's prices or depth.
    if (revisions.get(asset) !== revision) return false;
    const books = {};
    res.forEach((r, i) => {
      const b = r.status === 'fulfilled' ? r.value : null;
      if (b && ok(b.bid) && ok(b.ask) && b.ask > b.bid) {
        books[VENUES[i]] = b;
      }
    });
    const bothOk = Boolean(books.risex && books.txflow);
    if (bothOk) {
      const published = publish(asset, books, t, true);
      if (!published) return false;
      if (books.risex.source === 'ws' && books.txflow.source === 'ws' && liveBooks) liveAssets.add(asset);
      else liveAssets.delete(asset);
    }
    const stale = VENUES.filter((v) => age(asset, v, t) > staleMs);
    if (stale.length) {
      if (!alerted.has(asset)) {
        alerted.add(asset);
        safe(() => alert('collector_stale', asset, `Colector ${asset}: sin libro de ${stale.join(' y ')} desde hace más de ${Math.round(staleMs / 1000)} s; el spread no es fiable`));
      }
    } else if (alerted.delete(asset)) {
      safe(() => clearAlert?.('collector_stale', asset));
    }
    return bothOk;
  }

  // Una transacción por tick (un fsync en vez de uno por activo). Si falla, se reintenta fila a fila: una fila mala no pierde las de los
  // demás activos, y cada fallo avisa con collector_error de su activo, como cuando se escribía fila a fila.
  function flushRows() {
    const rows = pendingRows.splice(0);
    if (!rows.length) return;
    if (typeof store.insertSpreads === 'function') {
      try { store.insertSpreads(rows); return; } catch { /* se aísla abajo */ }
    }
    for (const row of rows) {
      try { store.insertSpread(row); } catch (e) {
        safe(() => alert('collector_error', row.asset, `Colector ${row.asset}: ${e?.message ?? e}`));
      }
    }
  }

  async function runTick() {
    try {
      await Promise.all(assets().map(async (asset) => {
        try {
          const isPaused = paused(asset);
          if (isPaused) refreshOnResume.add(asset);
          const t = now();
          if (isPaused && t - (lastAttempt.get(asset) ?? -Infinity) < pausedIntervalMs) return;
          lastAttempt.set(asset, t);
          const bothOk = await collect(asset);
          if (!isPaused && bothOk) refreshOnResume.delete(asset);
        } catch (e) {
          safe(() => alert('collector_error', asset, `Colector ${asset}: ${e?.message ?? e}`));
        }
      }));
      flushRows();
      const t = now();
      if (t - lastPrune >= PRUNE_EVERY_MS) {
        lastPrune = t;
        try { store.pruneSpreads(t - RETENTION_MS); store.pruneIdempotency(t - RETENTION_MS); } catch (e) {
          safe(() => alert('collector_error', '*', `Colector: no se pudo purgar spreads: ${e?.message ?? e}`));
        }
      }
    } catch (e) {
      safe(() => alert('collector_error', '*', `Colector: ${e?.message ?? e}`));
    }
  }

  let inflight = null;
  function tick() {
    if (!inflight) inflight = runTick().finally(() => { inflight = null; });
    return inflight;
  }

  let gen = 0;
  let running = false;
  let timer = null;
  let wake = null;
  const pause = sleep ?? ((ms) => new Promise((resolve) => {
    wake = resolve;
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  async function loop(mine) {
    while (gen === mine) {
      try { await tick(); } catch { /* tick() never rejects; last guard */ }
      if (gen !== mine) break;
      try { await pause(intervalMs); } catch { /* keep looping */ }
    }
  }

  return {
    tick,
    update,
    latest: (asset) => latest.get(asset) ?? null,
    fresh,
    /** Niveles de los dos libros de la última fila guardada de ese activo (o null). */
    depth: (asset) => depthOf.get(asset) ?? null,
    start() {
      if (running) return;
      running = true;
      void loop(++gen);
    },
    stop() {
      running = false;
      gen++;
      if (timer) clearTimeout(timer);
      timer = null;
      wake?.();
      wake = null;
    },
  };
}
