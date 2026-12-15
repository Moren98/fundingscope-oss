// RISEx venue adapter. Same Venue interface as the TxFlow adapter; the executor drives both through it.
// Signing, permit and nonce handling live in server/execution/risex-client.js (byte-verified); this file only
// builds the /v1/orders/place body on the market grid and parses the read endpoints.

import { RiseXClient } from '../../execution/risex-client.js';
import { RISEX_REST } from '../../execution/config.js';
import { roundSize, roundPx } from '../assets.js';
import { VenueError } from './errors.js';

const VENUE = 'risex';
const TIFS = new Set(['Ioc', 'Gtc', 'Alo']);
const SIDE = { buy: 0, sell: 1 }; // 0 = buy/long, 1 = sell/short
const TIF_GTC = 0;
const TIF_IOC = 3;
const ORDER_TYPE_LIMIT = 1;
const STP_EXPIRE_BOTH = 2; // same as buildRiseXOrder
const UINT64_MAX = (1n << 64n) - 1n;
const UINT24_MAX = (1 << 24) - 1;
const MARKETS_CACHE_MS = 10_000;
const ORDER_FILLS_MAX_PAGES = 5;
// Las fechas de boost de /v1/markets vienen en SEGUNDOS (visto en real el 2026-11-07), a diferencia de otros campos de RISEx en ns: se
// deduce la unidad por la magnitud para no volver a perder todos los boosts si cambia.
export const epochToMs = (v) => {
  const n = Number(v);
  if (!(n > 0)) return 0;
  if (n < 1e11) return n * 1000;
  if (n < 1e14) return n;
  return n / 1e6;
};

import { createSnapshot } from './snapshot.js';

export function createRisexVenue({ account, signerKey, registry, rest = RISEX_REST, fetchImpl = fetch, now = Date.now, bookStream = null, privateStream = null }) {
  let marketsCache = null; // { at, d }: respuesta de /v1/markets compartida por funding()
  // /v1/markets pesa mucho y varios llamadores lo piden a la vez: se comparte 10 s (el funding cambia por hora)
  async function loadMarkets() {
    if (!marketsCache || now() - marketsCache.at >= MARKETS_CACHE_MS) {
      const fresh = await call(() => client.get('/v1/markets'));
      marketsCache = { at: now(), d: fresh };
    }
    return marketsCache.d;
  }
  // Tag transport failures so they are told apart from the strict-double / signing errors thrown by our own code.
  // AbortSignal.timeout() rejects with a DOMException named 'TimeoutError' (not a TypeError): the request may have
  // reached the venue, so it is 'unavailable', never "nothing sent".
  const tagged = async (...args) => {
    try {
      return await fetchImpl(...args);
    } catch (e) {
      if (e instanceof TypeError || e?.name === 'AbortError' || e?.name === 'TimeoutError' || e?.cause?.code) e.network = true;
      throw e;
    }
  };
  const client = new RiseXClient({ account, signerKey, rest, fetchImpl: tagged, now });

  const meta = (asset) => {
    const m = registry.get(asset)?.risex;
    if (!m) throw new Error(`unknown asset for risex: ${asset}`);
    return m;
  };
  const assetOfMarket = (() => {
    let map = null;
    return (id) => {
      if (!map) {
        map = new Map();
        for (const a of registry.common()) map.set(registry.get(a).risex.marketId, a);
      }
      return map.get(id) ?? null;
    };
  })();

  // client errors -> VenueError. Anything else (bad local input, strict-double complaints) propagates untouched.
  const wrap = (e) => {
    if (e instanceof VenueError) return e;
    if (e?.network) return new VenueError(VENUE, null, `risex unreachable: ${e.message}`, 'unavailable');
    if (e?.maintenance) return new VenueError(VENUE, null, e.message, 'maintenance');
    if (e?.status !== undefined) {
      const kind = e.status === 429 || e.status >= 500 ? 'unavailable' : 'rejected';
      return new VenueError(VENUE, e.status, e.message, kind);
    }
    return e;
  };
  const call = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      throw wrap(e);
    }
  };

  const portfolio = createSnapshot(() => call(() => client.get(`/v1/portfolio/details?account=${account}`)), now);
  const levels = (rows) => (rows ?? []).map((l) => (Array.isArray(l)
    ? { px: Number(l[0]), sz: Number(l[1]) }
    : { px: Number(l.price), sz: Number(l.quantity ?? l.size) }));

  return {
    name: VENUE,
    ...(privateStream ? { waitForPositionChange: (ms) => privateStream.waitForChange(ms) } : {}),

    async book(asset, opts) {
      const m = meta(asset);
      // { stream: true } (el colector): el libro del WebSocket si es de fiar (el REST a veces sirve un libro viejo). Las lecturas
      // urgentes (el ejecutor) y las que no piden stream, siempre por REST.
      const s = opts?.stream && !opts?.urgent ? bookStream?.book(m.marketId) : null;
      if (s) return { bid: s.bid, ask: s.ask, bidSz: s.bidSz, askSz: s.askSz, ts: s.ts, levels: s.levels, source: 'ws' };
      const d = await call(() => client.get(`/v1/orderbook?market_id=${m.marketId}`));
      const bids = levels(d.bids ?? d.buy);
      const asks = levels(d.asks ?? d.sell);
      if (!bids.length || !asks.length || !(bids[0].px > 0) || !(asks[0].px > 0)) {
        throw new VenueError(VENUE, null, `risex: empty book for ${asset}`, 'unavailable');
      }
      return { bid: bids[0].px, ask: asks[0].px, bidSz: bids[0].sz, askSz: asks[0].sz, ts: now(), levels: { bids, asks } };
    },

    // Read-only: current funding of the market from /v1/markets (`current_funding_rate` is a fraction per interval,
    // `funding_interval` is in nanoseconds). Positive = longs pay shorts.
    async funding(asset) {
      const m = meta(asset);
      const d = await loadMarkets();
      const row = (d.markets ?? []).find((x) => Number(x.market_id) === m.marketId);
      const rate = Number(row?.current_funding_rate);
      const intervalMs = Number(row?.funding_interval) / 1e6;
      if (!row || !Number.isFinite(rate) || !(intervalMs > 0)) {
        throw new VenueError(VENUE, null, `risex: no funding for ${asset} in /v1/markets`, 'unavailable');
      }
      const nextNs = Number(row.next_funding_time);
      const nextTs = Number.isFinite(nextNs) && nextNs > 0 ? Math.round(nextNs / 1e6) : null; // ns -> ms
      return { rate, intervalMs, nextTs };
    },

    // Read-only: points boost of every active market, from the same /v1/markets response (`boost_pct`, `boost_starts_at`,
    // `boost_ends_at` in ns; 0 = none). Returns only markets whose boost is > 0 and not yet over.
    async boosts() {
      const d = await loadMarkets();
      const t = now();
      const out = [];
      for (const row of d.markets ?? []) {
        const pct = Number(row.boost_pct);
        if (!(pct > 0) || row.active === false) continue;
        const startsAt = epochToMs(row.boost_starts_at);
        const endsAt = epochToMs(row.boost_ends_at);
        if (endsAt > 0 && endsAt <= t) continue; // ya terminó
        const asset = String(row.base_asset_symbol ?? row.config?.name ?? '').split('/')[0];
        if (!asset) continue;
        out.push({ asset, pct, startsAt: startsAt > 0 ? Math.round(startsAt) : null, endsAt: endsAt > 0 ? Math.round(endsAt) : null, active: !(startsAt > t) });
      }
      return out;
    },

    // Read-only: hourly funding-rate history of a market (`/v1/markets/id/{id}/funding-rate-history`, newest first, ~7 days).
    // Returns [{ ts (ms, end of the interval), rate (fraction per interval), intervalMs }].
    async fundingHistory(asset) {
      const m = meta(asset);
      const d = await call(() => client.get(`/v1/markets/id/${m.marketId}/funding-rate-history`));
      return (d.records ?? []).map((r) => {
        const end = Number(r.end_time) / 1e6;
        const start = Number(r.start_time) / 1e6;
        return { ts: Math.round(end), rate: Number(r.funding_rate), intervalMs: Math.round(end - start) };
      }).filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.rate) && r.intervalMs > 0);
    },

    // Read-only history of the account (real shapes captured 2026-11-03): newest first, 1-based pages.
    //   /v1/trade-history -> { trades: [..], page, has_next_page }; /v1/account/funding-payments -> { records: [..], ... }
    async fillsPage(page = 1, limit = 100) {
      const d = await call(() => client.get(`/v1/trade-history?account=${account}&sorted_by=-time&limit=${limit}&page=${page}`));
      return { rows: Array.isArray(d.trades) ? d.trades : [], hasNext: d.has_next_page === true };
    },
    async fundingPage(page = 1, limit = 100) {
      const d = await call(() => client.get(`/v1/account/funding-payments?account=${account}&sorted_by=-time&limit=${limit}&page=${page}`));
      return { rows: Array.isArray(d.records) ? d.records : [], hasNext: d.has_next_page === true };
    },

    // portfolio/details gives plain decimals; the direction is the sign of size (its `side` field is unreliable).
    async positions(opts) {
      const out = new Map();
      // Reconciliation asks for a REST request within its own time window. Executor reads can use the live session.
      const live = opts?.notBefore == null && !opts?.rest ? privateStream?.positions() : null;
      if (live) {
        for (const [id, qty] of live) {
          const asset = assetOfMarket(id);
          if (asset && qty !== 0) out.set(asset, qty);
        }
        return out;
      }
      for (const p of (await portfolio(opts)).positions ?? []) {
        const asset = assetOfMarket(Number(p.market_id));
        const qty = signedSize(p);
        if (asset && qty !== 0 && Number.isFinite(qty)) out.set(asset, qty);
      }
      return out;
    },

    async account(opts) {
      const pf = await portfolio(opts); // one snapshot: equity and maintenance margin come from the same response
      const accountValue = finiteOrNull(pf.summary?.total_account_value);
      const maintenanceUsed = finiteOrNull(pf.summary?.total_maintenance_margin);
      if (accountValue === null || maintenanceUsed === null) {
        throw new VenueError(VENUE, null, 'risex portfolio/details summary lacks total_account_value or total_maintenance_margin', 'unavailable');
      }
      const positions = [];
      for (const p of pf.positions ?? []) {
        const asset = assetOfMarket(Number(p.market_id));
        const qty = signedSize(p);
        if (!asset || !(qty !== 0) || !Number.isFinite(qty)) continue;
        positions.push({ asset, qty, entryPx: positiveOrNull(p.avg_entry_price), liquidationPx: positiveOrNull(p.liquidation_price), markPx: positiveOrNull(p.mark_price) });
      }
      return { accountValue, maintenanceUsed, positions };
    },

    async place({ asset, side, size, limitPx, tif, reduceOnly, clientId }) {
      const m = meta(asset);
      if (side !== 'buy' && side !== 'sell') throw new Error(`invalid side: ${side}`);
      if (!TIFS.has(tif)) throw new Error(`invalid tif: ${tif}`);
      const coid = parseClientId(clientId);
      const sz = roundSize(m, size, 'down');
      if (!(sz > 0)) throw new VenueError(VENUE, null, `size ${size} rounds to 0 at step ${m.step}`, 'rejected');
      // min_order_size is a venue check on opening orders; whether reduce-only dust is exempt is unverified, so it is left to the venue.
      if (!reduceOnly && sz < m.minSize) throw new VenueError(VENUE, null, `size ${sz} below min_order_size ${m.minSize}`, 'rejected');
      const px = roundPx(m, limitPx, side);
      const sizeSteps = Math.round(sz / m.step);
      const priceTicks = Math.round(px / m.tick);
      if (!(priceTicks > 0) || priceTicks > UINT24_MAX) throw new VenueError(VENUE, null, `price ${limitPx} out of range (${priceTicks} ticks)`, 'rejected');
      const body = {
        market_id: m.marketId,
        side: SIDE[side],
        order_type: ORDER_TYPE_LIMIT,
        price_ticks: priceTicks,
        size_steps: sizeSteps,
        time_in_force: tif === 'Ioc' ? TIF_IOC : TIF_GTC,
        post_only: tif === 'Alo',
        reduce_only: Boolean(reduceOnly),
        stp_mode: STP_EXPIRE_BOTH,
        ttl_units: 0,
        client_order_id: coid,
        builder_id: 0,
      };
      // tiempos (ms desde aquí): queueMs, permitMs, postMs, noncePre, retries. Van en la respuesta y, si falla, en el error.
      const t0 = now();
      const timing = {};
      try {
        const res = await call(() => client.placeOrder(body, timing, t0));
        if (/reject/i.test(String(res?.status ?? ''))) throw new VenueError(VENUE, null, `risex: order ${res.status}`, 'rejected');
        return { accepted: true, orderId: res?.order_id ?? null, timings: { ...timing } }; // a resting order's id (0x hex); null when the reply has none
      } catch (e) {
        if (e && typeof e === 'object') e.timings = { ...timing };
        throw e;
      }
    },

    // Adelanta la lectura del nonce para la siguiente orden (ver RiseXClient.prefetchNonce). Sin espera y sin lanzar nunca.
    prepareOrder() {
      try {
        void client.prefetchNonce().catch(() => {});
      } catch { /* una precarga fallida no cambia nada: el permiso lee como siempre */ }
    },

    // ---- resting orders (maker leg). Shapes verified live 2026-11-03 (scripts/capture-maker.js) ----
    // GET /v1/orders/open?account&market_id (market_id is mandatory; its `total_orders` is unreliable and never used).
    async openOrders(asset) {
      const m = meta(asset);
      const d = await call(() => client.get(`/v1/orders/open?account=${account}&market_id=${m.marketId}`));
      if (!Array.isArray(d?.orders)) throw new VenueError(VENUE, null, 'risex: /v1/orders/open without an orders list', 'unavailable');
      return d.orders.map((o) => ({
        orderId: String(o.order_id), restingOrderId: String(o.resting_order_id), cloid: o.client_order_id ? String(o.client_order_id) : null,
        side: Number(o.side) === 0 ? 'buy' : 'sell', size: roundSize(m, Number(o.size_steps) * m.step, 'nearest'), px: Number(o.price_ticks) * m.tick,
        postOnly: o.post_only === true, reduceOnly: o.reduce_only === true,
      }));
    },

    // Cancels one resting order (an element of openOrders()). ok:false = the venue did not confirm; the caller must
    // read openOrders() to know whether the order still exists.
    async cancelOrder(asset, order) {
      const m = meta(asset);
      const r = await call(() => client.cancelOrder(m.marketId, order.orderId, order.restingOrderId));
      return { ok: r?.success === true, txHash: r?.tx_hash ?? null };
    },

    // Fills of ONE order (by its client_order_id) from the newest trade-history page: { qty (base units, positive), trades }.
    // Con sinceTs (ms) pagina hacia atrás (máx. 5 páginas) hasta pasar ese instante: en una cuenta con mucha actividad los fills de
    // la orden pueden no estar ya en la primera página. Sin sinceTs solo lee la primera.
    async orderFills(asset, cloid, sinceTs = null, opts = {}) {
      const m = meta(asset);
      const live = opts.rest ? null : privateStream?.orderFills(m.marketId, cloid, sinceTs);
      if (live) return { ...live, qty: roundSize(m, live.qty, 'nearest') };
      let qty = 0;
      let trades = 0;
      for (let page = 1; page <= (sinceTs === null ? 1 : ORDER_FILLS_MAX_PAGES); page++) {
        const { rows, hasNext } = await this.fillsPage(page, 100);
        let oldest = Infinity;
        for (const t of rows) {
          oldest = Math.min(oldest, Number(BigInt(t.time ?? 0) / 1_000_000n));
          if (String(t.client_order_id ?? '') !== String(cloid) || Number(t.market_id) !== m.marketId) continue;
          qty += Number(t.size);
          trades++;
        }
        if (!hasNext || rows.length === 0 || oldest < sinceTs) break;
      }
      return { qty: roundSize(m, qty, 'nearest'), trades };
    },

    // The venue refuses the permit for /v1/account/leverage today (403 "permit signature mismatch"): report, do not throw.
    async setLeverage(asset, leverage, cross = true) {
      const m = meta(asset);
      void cross; // RISEx account leverage is cross-margin only
      const plain = Math.trunc(leverage);
      let applied = true;
      try {
        await call(() => client.setLeverage(m.marketId, plain));
      } catch (e) {
        if (!(e instanceof VenueError && e.code === 403 && /permit signature mismatch/i.test(e.message))) throw e;
        applied = false;
      }
      const row = ((await portfolio()).positions ?? []).find((p) => Number(p.market_id) === m.marketId);
      const lev = Number(row?.leverage);
      return { applied, current: lev > 0 ? lev : null };
    },

    async cancelAll(asset) {
      const m = meta(asset);
      await call(() => client.cancelAll(m.marketId));
      return { ok: true };
    },
  };
}

// client_order_id is a uint64 sent as a decimal string and hashed as BigInt: accept digit strings or bigint only.
function parseClientId(clientId) {
  if (clientId == null) return '0';
  let v;
  if (typeof clientId === 'bigint') v = clientId;
  else if (typeof clientId === 'string' && /^\d+$/.test(clientId)) v = BigInt(clientId);
  else throw new Error('invalid clientId: decimal digit string or bigint');
  if (v < 0n || v > UINT64_MAX) throw new Error('invalid clientId: must fit uint64');
  return v.toString();
}

// Direction is the sign of size (live rows carry side 0 even for shorts). Guard: side 1 with a positive size is a short.
function signedSize(p) {
  const n = Number(p.size);
  return Number(p.side) === 1 && n > 0 ? -n : n;
}

// Absent / empty / non-numeric -> null (never 0).
function finiteOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Absent / "0" / non-numeric -> null: a liquidation price of 0 must not read as "safe".
function positiveOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
