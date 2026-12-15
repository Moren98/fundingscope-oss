// TxFlow venue adapter. Same Venue interface as the RISEx adapter; the executor drives both through it.
// Signing lives in server/execution (byte-verified); this file only builds actions in the node's key order.

import { signTxflowEnvelopeWithKey, submitTxflow } from '../../execution/submitter.js';
import { nextNonce } from '../../execution/txflow-signing.js';
import { TXFLOW_REST, TXFLOW_API_VERSION, TXFLOW_NETWORK } from '../../execution/config.js';
import { roundSize, roundPx, formatTxflowNumber } from '../assets.js';
import { VenueError } from './errors.js';

const VENUE = 'txflow';
const TIFS = new Set(['Ioc', 'Gtc', 'Alo']);
const MAINTENANCE_RE = /maintenance|halt|paused|disabled/i;

// Concurrent bursts from the engine got HTTP 429 from api.txflow.com live (2026-10-28) while serial reads at 4/s
// passed: every request of this venue goes through one queue, starting at least minGapMs after the previous one.
// Actions (/exchange: orders, cancels, leverage) go before any queued read: with several pairs the collector, the scanners
// and the polls keep the queue full, and an order must not wait behind them (live 2026-11-08: ~4 reads/s queued).
// The executor's own reads (the book just before its order, the position that measures the fill) pass `urgent` and go
// there too: while it waits for them the other leg is not hedged yet (live 2026-11-08: ~1 s per read in the queue).
// El 4.º argumento opcional de la función devuelta (`onStart`) se llama justo cuando la petición sale de la cola.
// Las acciones solo esperan actionGapMs desde la petición anterior (no los minGapMs de las lecturas): con la cola ocupada por lecturas,
// la mitad de las órdenes esperaban ~0,2 s (p50 197 ms, 12-15 nov 2026) y en TxFlow el precio se mueve ~1 s después que en RISEx.
// Siguen saliendo de una en una, nunca a la vez (los 429 de 2026-10-28 fueron con peticiones simultáneas).
export const ACTION_GAP_MS = 100;
export function paced(fetchImpl, minGapMs, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)), actionGapMs = ACTION_GAP_MS) {
  if (!(minGapMs > 0)) return fetchImpl;
  const actions = [];
  const urgent = [];
  const normal = [];
  const actionGap = Math.min(minGapMs, actionGapMs);
  let last = -Infinity;
  let pumping = false;
  let kick = null; // corta la espera en curso cuando llega una acción: su hueco es más corto y se recalcula
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (actions.length || urgent.length || normal.length) {
        const gap = last + (actions.length ? actionGap : minGapMs) - now();
        if (gap > 0) {
          await Promise.race([wait(gap), new Promise((r) => { kick = r; })]);
          kick = null;
          continue; // se vuelve a elegir: una orden llegada durante la espera sale con su propio hueco
        }
        const job = actions.shift() ?? urgent.shift() ?? normal.shift();
        last = now();
        job();
      }
    } finally {
      pumping = false;
    }
  }
  return (url, init, priority = false, onStart = null) => new Promise((resolve, reject) => {
    const job = () => {
      try {
        onStart?.();
        Promise.resolve(fetchImpl(url, init)).then(resolve, reject); // sale en su turno, sin esperar a otro tick
      } catch (e) {
        reject(e);
      }
    };
    const action = /\/exchange(\?|$)/.test(String(url));
    (action ? actions : priority ? urgent : normal).push(job);
    if (action) kick?.();
    void pump();
  });
}

import { createSnapshot } from './snapshot.js';

export function createTxflowVenue({
  account, agentKey, registry, fetchImpl: rawFetch = fetch, now = Date.now, net = TXFLOW_NETWORK,
  minGapMs = 0, retry429Ms = 1000, bookStream = null, privateStream = null,
}) {
  const fetchImpl = paced(rawFetch, minGapMs);
  const pacing = minGapMs > 0;
  const meta = (asset) => {
    const m = registry.get(asset)?.txflow;
    if (!m) throw new Error(`unknown asset for txflow: ${asset}`);
    return m;
  };
  const assetOfIndex = (() => {
    let map = null;
    return (index) => {
      if (!map) {
        map = new Map();
        for (const a of registry.common()) map.set(registry.get(a).txflow.index, a);
      }
      return map.get(index) ?? null;
    };
  })();

  const kindOf = (code, text, httpStatus) => {
    if (httpStatus === 429 || httpStatus >= 500) return 'unavailable';
    return MAINTENANCE_RE.test(text) ? 'maintenance' : 'rejected';
  };

  // Reads that hit 429 are retried once after a pause (a read has no side effect). Orders never are: a rate-limited
  // action did not execute (docs) and the executor measures the outcome itself.
  async function info(body, opts) {
    try {
      return await infoOnce(body, opts);
    } catch (e) {
      if (!(e instanceof VenueError) || e.httpStatus !== 429) throw e;
      await new Promise((r) => setTimeout(r, retry429Ms));
      return infoOnce(body, opts);
    }
  }

  async function infoOnce(body, opts) {
    let res;
    try {
      res = await fetchImpl(`${TXFLOW_REST}/info`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION },
        body: JSON.stringify(body),
      }, opts?.urgent === true);
    } catch (e) {
      throw new VenueError(VENUE, null, `txflow /info unreachable: ${e.message}`, 'unavailable');
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const text = json?.message ?? json?.response ?? `HTTP ${res.status}`;
      const err = new VenueError(VENUE, json?.code ?? res.status, text, kindOf(json?.code, text, res.status));
      err.httpStatus = res.status;
      throw err;
    }
    return json.data;
  }

  // confirm: send "confirm":"executed" NEXT TO the action in the request body (docs: Exchange API § Response). It is not
  // part of the signed action, so the signature is unchanged. The node then answers after execution; if that wait times
  // out it answers HTTP 202 { status: 'pending', txHash }: accepted, outcome unknown -> { pending: true }.
  // timing (opcional) se va rellenando, en ms desde t0: signMs (firma hecha), queueMs (esperando la cola de peticiones) y postMs
  // (respuesta recibida; con confirm incluye la espera de ejecución del nodo).
  async function exchange(action, { confirm = false, timing = null, t0 = now() } = {}) {
    const signed = await signTxflowEnvelopeWithKey(agentKey, net, action, nextNonce(now()));
    const envelope = confirm ? { ...signed, confirm: 'executed' } : signed;
    let body;
    let queuedAt = null;
    let leftQueueAt = null;
    // sin pacing no hay cola: la petición sale al instante y queueMs = 0
    const timedFetch = timing ? (url, init) => {
      queuedAt = now();
      timing.signMs = queuedAt - t0;
      return pacing ? fetchImpl(url, init, false, () => { leftQueueAt = now(); }) : fetchImpl(url, init);
    } : fetchImpl;
    const stamp = () => {
      if (!timing) return;
      if (queuedAt !== null) timing.queueMs = (leftQueueAt ?? queuedAt) - queuedAt;
      timing.postMs = now() - t0;
    };
    try {
      body = await submitTxflow(envelope, timedFetch);
      stamp();
    } catch (e) {
      stamp();
      // any transport failure (TypeError, AbortError, TimeoutError...) may have reached the node: 'unavailable'
      if (e.txflowText === undefined && e.httpStatus === undefined) {
        throw new VenueError(VENUE, null, `txflow /exchange unreachable: ${e.message}`, 'unavailable');
      }
      throw new VenueError(VENUE, e.txflowCode ?? e.httpStatus ?? null, e.txflowText, kindOf(e.txflowCode, e.txflowText, e.httpStatus));
    }
    if (body?.status === 'pending') return { pending: true, txHash: body.txHash ?? null };
    const statuses = body?.data?.data?.statuses;
    if (!Array.isArray(statuses) || statuses.length === 0) {
      throw new VenueError(VENUE, body?.code ?? null, `txflow: unexpected /exchange response ${JSON.stringify(body)}`, 'rejected');
    }
    for (const s of statuses) {
      if (s !== 'success') {
        const text = typeof s === 'object' && s?.error ? s.error : JSON.stringify(s);
        throw new VenueError(VENUE, body.code ?? null, text, kindOf(null, text, 200));
      }
    }
    return body;
  }

  const clearinghouse = createSnapshot((o) => info({ type: 'clearinghouseState', user: account }, o), now);

  return {
    name: VENUE,

    // solo con el stream privado encendido: lo que dijo el WebSocket de esa orden (sombra; el ejecutor solo lo compara en el log)
    ...(privateStream ? { orderSeen: (cloid) => privateStream.orderSeen(cloid), waitForOrder: (cloid, ms) => privateStream.waitForOrder(cloid, ms) } : {}),

    async book(asset, opts) {
      const m = meta(asset);
      // { stream: true } (el colector): el libro del WebSocket si es reciente. Solo los activos del colector se suscriben (el
      // explorador recorre decenas de pares de vez en cuando: por REST). Las lecturas urgentes (el ejecutor), siempre por REST.
      const s = opts?.stream && !opts?.urgent ? bookStream?.book(m.index) : null;
      if (s) return { bid: s.bid, ask: s.ask, bidSz: s.bidSz, askSz: s.askSz, ts: s.time ?? s.ts, levels: s.levels, source: 'ws' };
      const d = await info({ type: 'l2Book', coin: String(m.index) }, opts);
      const [bids, asks] = d.levels ?? [];
      if (!bids?.length || !asks?.length) throw new VenueError(VENUE, null, `txflow: empty book for ${asset}`, 'unavailable');
      const side = (rows) => rows.map((l) => ({ px: Number(l.px), sz: Number(l.sz) }));
      return { bid: Number(bids[0].px), ask: Number(asks[0].px), bidSz: Number(bids[0].sz), askSz: Number(asks[0].sz), ts: Number(d.time) || now(), levels: { bids: side(bids), asks: side(asks) } };
    },

    // Read-only: `activeAssetCtx.nodeCtx.funding` is a PERCENT per interval (0.00125 = 0.00125 %); the interval is
    // nextFundingTime - prevFundingTime (1 h when absent). Positive = longs pay shorts.
    async funding(asset) {
      const m = meta(asset);
      const d = await info({ type: 'activeAssetCtx', coin: String(m.index) });
      const n = d?.nodeCtx;
      const rate = Number(n?.funding) / 100;
      const span = Number(n?.nextFundingTime) - Number(n?.prevFundingTime);
      const intervalMs = span > 0 ? span : 3600_000;
      if (!n || n.funding == null || !Number.isFinite(rate)) {
        throw new VenueError(VENUE, null, `txflow: no funding for ${asset} in activeAssetCtx`, 'unavailable');
      }
      const next = Number(n.nextFundingTime);
      return { rate, intervalMs, nextTs: Number.isFinite(next) && next > 0 ? next : null };
    },

    // Read-only: /info userFundings (documented, docs.txflow.com/api/info/userFundings): the account's funding settlements, newest first,
    // paged by offset / limit (max 2000) as { data: FundingRow[], hasMore }. FundingRow = { time, coin, usdc, szi, fundingRate, amount };
    // amount is SIGNED: positive = COLLECTED. The older guesses (userFunding & co) answered 403 on the live host; if this one does too the
    // caller keeps estimating. Verified live 2026-11-04 (fixture txflow-userfundings.json): 200, payments on the hour, fundingRate in PERCENT.
    async fundingPage(offset = 0, limit = 300) {
      const d = await info({ type: 'userFundings', user: account, offset, limit });
      return { rows: Array.isArray(d?.data) ? d.data : [], hasMore: d?.hasMore === true };
    },

    // Read-only: /info userFills is paged newest-first; limit up to 2000, offset up to 200000.
    async fillsPage(offset = 0, limit = 300) {
      const d = await info({ type: 'userFills', user: account, offset, limit });
      return { rows: Array.isArray(d?.data) ? d.data : [], hasMore: d?.hasMore === true, total: Number.isFinite(d?.total) ? d.total : null };
    },

    // Read-only: estado de UNA orden por su cloid, desde /info historicalOrders (orderStatus por cloid da 403). Los más recientes
    // vienen primero; busca por order.cloid. { status (minúsculas), origSz, sz, filled (= origSz - sz), avgFillPrice, statusTimestamp }
    // o null si la orden no está en la lista. `asset` solo documenta la llamada (la consulta es de toda la cuenta).
    async orderByCloid(asset, cloid, opts) {
      const d = await info({ type: 'historicalOrders', user: account }, opts);
      const rows = Array.isArray(d?.data) ? d.data : (Array.isArray(d) ? d : []);
      const row = rows.find((r) => r?.order?.cloid === cloid);
      if (!row) return null;
      const o = row.order;
      const num = (v) => (v == null || v === '' ? NaN : Number(v));
      const origSz = num(o.origSz);
      const sz = num(o.sz);
      const avg = num(o.avgFillPrice);
      const ts = num(row.statusTimestamp);
      return {
        status: String(row.status ?? o.status ?? '').toLowerCase(),
        origSz: Number.isFinite(origSz) ? origSz : null,
        sz: Number.isFinite(sz) ? sz : null,
        filled: Number.isFinite(origSz) && Number.isFinite(sz) ? Math.round((origSz - sz) * 1e12) / 1e12 : null,
        avgFillPrice: Number.isFinite(avg) ? avg : null,
        statusTimestamp: Number.isFinite(ts) ? ts : null,
      };
    },

    async positions(opts) {
      const d = await clearinghouse(opts);
      const out = new Map();
      for (const ap of d.assetPositions ?? []) {
        const asset = assetOfIndex(Number(ap.position.asset)); // numeric index, never the display coin
        const qty = Number(ap.position.szi);
        if (asset && qty !== 0) out.set(asset, qty);
      }
      return out;
    },

    async account(opts) {
      const d = await clearinghouse(opts);
      const accountValue = finiteOrNull(d.marginSummary?.accountValue ?? d.crossMarginSummary?.accountValue);
      const maintenanceUsed = finiteOrNull(d.crossMaintenanceMarginUsed);
      if (accountValue === null || maintenanceUsed === null) {
        throw new VenueError(VENUE, null, 'txflow clearinghouseState lacks accountValue or crossMaintenanceMarginUsed', 'unavailable');
      }
      const positions = [];
      for (const ap of d.assetPositions ?? []) {
        const p = ap.position;
        const asset = assetOfIndex(Number(p.asset));
        const qty = Number(p.szi);
        if (!asset || qty === 0) continue;
        positions.push({ asset, qty, entryPx: finiteOrNull(p.entryPx), liquidationPx: finiteOrNull(p.liquidationPx), markPx: finiteOrNull(p.markPx) });
      }
      return { accountValue, maintenanceUsed, positions };
    },

    async place({ asset, side, size, limitPx, tif, reduceOnly, clientId }) {
      const m = meta(asset);
      if (side !== 'buy' && side !== 'sell') throw new Error(`invalid side: ${side}`);
      if (!TIFS.has(tif)) throw new Error(`invalid tif: ${tif}`);
      if (clientId != null && (typeof clientId !== 'string' || clientId.length === 0 || clientId.startsWith('0x') || Buffer.byteLength(clientId) > 64)) {
        throw new Error('invalid cloid: non-empty string up to 64 bytes, not starting with 0x');
      }
      const sz = roundSize(m, size, 'down');
      if (!(sz > 0)) throw new VenueError(VENUE, null, `size ${size} rounds to 0 at ${m.szDecimals} decimals`, 'rejected');
      const px = roundPx(m, limitPx, side);
      const t0 = now();
      const order = {
        a: m.index,
        b: side === 'buy',
        p: formatTxflowNumber(px, decimalsOf(m.tick)),
        s: formatTxflowNumber(sz, m.szDecimals),
        r: Boolean(reduceOnly),
        t: { limit: { tif } },
      };
      if (clientId != null) order.c = clientId;
      order.m = 'cross';
      const timing = {};
      try {
        const r = await exchange({ type: 'order', grouping: 'na', orders: [order] }, { confirm: true, timing, t0 });
        // pending: accepted, execution not confirmed yet; the executor measures it with the full fill window
        return r?.pending ? { accepted: true, pending: true, timings: { ...timing, pending: true } } : { accepted: true, timings: { ...timing } };
      } catch (e) {
        if (e && typeof e === 'object') e.timings = { ...timing };
        throw e;
      }
    },

    async setLeverage(asset, leverage, cross = true) {
      const m = meta(asset);
      await exchange({ type: 'updateLeverage', asset: m.index, leverage: Math.trunc(leverage), marginMode: cross ? 'cross' : 'isolated' });
      return { ok: true };
    },

    // The docs offer no cancel-all action: list this asset's resting orders, then cancel them in one action (<= 200 per action).
    async cancelAll(asset) {
      const m = meta(asset);
      const rows = await info({ type: 'frontendOpenOrders', user: account, asset: String(m.index) });
      const oids = (rows ?? []).filter((r) => Number(r.asset) === m.index).map((r) => r.oid);
      for (let i = 0; i < oids.length; i += 200) {
        await exchange({ type: 'cancel', cancels: oids.slice(i, i + 200).map((o) => ({ a: m.index, o })) });
      }
      return { cancelled: oids.length };
    },
  };
}

const decimalsOf = (step) => {
  for (let d = 0; d <= 12; d++) if (Math.round(step * 10 ** d) / 10 ** d === step) return d;
  return 12;
};

// Absent / null / non-numeric -> null (never 0: a liquidation price of 0 would read as "safe").
const finiteOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
