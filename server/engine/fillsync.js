// Sondeo de SOLO LECTURA de los fills y pagos de funding reales de los venues (venue_fills / venue_funding).
//  - TxFlow: /info userFills pagina por offset/limit (máx. 2000 por página); se lee hasta encontrar un fill ya guardado.
//    Si se agota el máximo de páginas sin alcanzarlo, alerta `fills_gap`.
//  - RISEx: trade-history paginado (más reciente primero): se pagina hasta encontrar una página con algo ya guardado.
//    funding-payments cada fundingMs; un pago no liquidado se actualiza al liquidarse (upsert). TxFlow no tiene endpoint
//    de funding conocido (403): no se guarda.
// Enlace con las ops del ejecutor (op_orders, grabado ANTES de cada envío): RISEx por client_order_id == cloid;
// TxFlow no devuelve cloid en los fills: por ventana (misma activo y lado, la última orden enviada <= ts del fill dentro
// de WINDOW_MS). Limitación aceptada: una operación manual en la web del mismo activo y lado dentro de la ventana se
// atribuiría a la op del bot. Alerta `fee_deviation` si la comisión real de un fill enlazado difiere de la teórica en más
// de feeAlertBps. tick() nunca lanza y no se solapa consigo mismo.

import { VenueError } from './venues/errors.js';
import { redact } from './alerts.js';
import { normalizeTxflowFill, normalizeRisexTrade, normalizeRisexFunding, normalizeTxflowFunding } from './venue-records.js';

const WINDOW_MS = 60_000;
const SKEW_MS = 1000; // holgura por el desfase entre el reloj del VPS y el del venue (la orden se graba ANTES de enviarla)
const LINK_LOOKBACK_MS = 3 * 24 * 3600 * 1000;
const TX_PAGE = 300;
const MAX_PAGES = 50;
const PAGE_SIZE = 100;
const VENUE_LABEL = { risex: 'RISEx', txflow: 'TxFlow' };

export function createFillSync({
  venues, store, registry, alert = () => {}, clearAlert = () => {}, executor = null, onSynced = null,
  fees = { risexTakerBps: 3, txflowTakerBps: 4.275, risexMakerBps: 1, txflowMakerBps: 1.425 },
  feeAlertBps = 0.5, pollMs = 30_000, fastMs = 5_000, fundingMs = 300_000, txMaxPages = MAX_PAGES, now = Date.now, log = () => {},
}) {
  const safe = (fn) => { try { fn(); } catch { /* la fontanería de alertas no rompe el sondeo */ } };
  const expectedBps = (venue, liquidity) => fees[`${venue}${(liquidity ?? 'taker') === 'maker' ? 'Maker' : 'Taker'}Bps`];
  const state = { lastFills: -Infinity, lastFunding: -Infinity, parseAlerted: new Set(), gapAlerted: false };
  let inflight = null;

  const working = () => store.openOps().length > 0 || (executor ? registry.common().some((a) => executor.busy(a)) : false);

  function fail(venue, what, e) {
    if (e instanceof VenueError && e.kind === 'maintenance') return;
    safe(() => alert('venue_error', `${venue}:${what}`, `Sondeo de ${what} de ${VENUE_LABEL[venue] ?? venue}: ${redact(e?.message ?? e)}`));
  }
  function parseFailed(venue, e) {
    if (state.parseAlerted.has(venue)) return;
    state.parseAlerted.add(venue);
    safe(() => alert('fills_parse', venue, `Fills de ${VENUE_LABEL[venue] ?? venue}: una fila no se pudo interpretar (${redact(e.message)}); se omite. Puede haber cambiado la API.`));
  }

  // Inserta las filas normalizadas; devuelve cuántas eran nuevas.
  function ingest(venue, rows, normalize) {
    let fresh = 0;
    let known = 0;
    for (const raw of rows) {
      let f;
      try { f = normalize(raw, registry); } catch (e) { parseFailed(venue, e); continue; }
      if (store.insertVenueFill(f)) fresh++; else known++;
    }
    return { fresh, known };
  }

  async function syncTxflowFills() {
    const v = venues.txflow;
    if (!v?.fillsPage) return;
    let complete = false;
    let freshTotal = 0;
    for (let p = 0; p < txMaxPages; p++) {
      const page = await v.fillsPage(p * TX_PAGE, TX_PAGE);
      const { fresh, known } = ingest('txflow', page.rows, normalizeTxflowFill);
      freshTotal += fresh;
      if (known > 0 || !page.hasMore || page.rows.length === 0) { complete = true; break; }
    }
    if (!complete && freshTotal > 0) {
      if (!state.gapAlerted) {
        state.gapAlerted = true;
        safe(() => alert('fills_gap', 'txflow', `TxFlow: ${txMaxPages} páginas de fills sin llegar a uno conocido; pueden faltar fills antiguos. Revisa el volumen del día.`));
      }
    }
  }

  async function syncRisexFills() {
    const v = venues.risex;
    if (!v?.fillsPage) return;
    for (let p = 1; p <= MAX_PAGES; p++) {
      const page = await v.fillsPage(p, PAGE_SIZE);
      const { known } = ingest('risex', page.rows, normalizeRisexTrade);
      // más reciente primero: una página con algo ya guardado implica que lo posterior ya está
      if (known > 0 || !page.hasNext || page.rows.length === 0) break;
    }
  }

  async function syncRisexFunding() {
    const v = venues.risex;
    if (!v?.fundingPage) return;
    for (let p = 1; p <= MAX_PAGES; p++) {
      const page = await v.fundingPage(p, PAGE_SIZE);
      let changed = 0;
      for (const raw of page.rows) {
        let f;
        try { f = normalizeRisexFunding(raw, registry); } catch (e) { parseFailed('risex', e); continue; }
        if (store.upsertVenueFunding(f) !== 'same') changed++;
      }
      if (changed === 0 || !page.hasNext || page.rows.length === 0) break;
    }
  }

  // Funding de TxFlow (userFundings). Si el venue no lo ofrece (403 «not allowed»), no es un fallo: se sigue ESTIMANDO y se reintenta cada hora.
  const TX_FUNDING_RETRY_MS = 3600_000;
  async function syncTxflowFunding() {
    const v = venues.txflow;
    if (!v?.fundingPage) return;
    if (state.txFundingOffUntil && now() < state.txFundingOffUntil) return;
    for (let p = 0; p < MAX_PAGES; p++) {
      let page;
      try {
        page = await v.fundingPage(p * PAGE_SIZE, PAGE_SIZE);
      } catch (e) {
        if (e instanceof VenueError && (e.code === 403 || e.code === 10000 || e.kind === 'rejected')) {
          state.txFundingOffUntil = now() + TX_FUNDING_RETRY_MS;
          log('[fillsync] TxFlow userFundings no disponible: el funding de TxFlow se estima');
          return;
        }
        throw e;
      }
      state.txFundingOffUntil = 0;
      let changed = 0;
      for (const raw of page.rows) {
        let f;
        try { f = normalizeTxflowFunding(raw, registry); } catch (e) { parseFailed('txflow', e); continue; }
        if (store.upsertVenueFunding(f) !== 'same') changed++;
      }
      if (changed === 0 || !page.hasMore || page.rows.length === 0) break;
    }
  }

  // ---- enlace con las ops del ejecutor y alerta de comisión ----
  function link() {
    const linked = [];
    for (const f of store.unlinkedVenueFills(now() - LINK_LOOKBACK_MS)) {
      let order = null;
      let how = null;
      if (f.venue === 'risex') {
        if (f.cloid) { order = store.orderByCloid('risex', f.cloid); how = 'cloid'; }
      } else {
        // sin cloid en userFills: la orden más reciente de la ventana que no fuera rechazada, con el mismo reduceOnly (si el fill lo
        // trae) y con cantidad pendiente: una orden no puede reclamar más de lo que envió (+ medio step)
        let raw = f.raw;
        if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
        const ro = typeof raw?.reduceOnly === 'boolean' ? raw.reduceOnly : null;
        const tm = registry.get?.(f.asset)?.txflow;
        const half = (tm ? (tm.step ?? 10 ** -tm.szDecimals) : 0) / 2;
        for (const cand of store.ordersNear(f.venue, f.asset, f.side, f.ts + SKEW_MS, WINDOW_MS + SKEW_MS, ro)) {
          if (store.linkedQty(f.venue, cand.cloid) + f.qty <= cand.size + half + 1e-9) { order = cand; break; }
        }
        how = 'window';
      }
      if (!order) { store.markVenueFillUnlinked(f.id); continue; } // web / perp-bot / otra cosa: no es del motor
      store.linkVenueFill(f.id, order.op_id, how, order.cloid);
      linked.push(f);
    }
    for (const f of linked) {
      const bps = f.fee / (f.qty * f.px) * 1e4;
      const want = expectedBps(f.venue, f.liquidity);
      const key = `${f.venue}:${f.liquidity ?? 'taker'}`;
      if (Number.isFinite(want) && Math.abs(bps - want) > feeAlertBps) {
        safe(() => alert('fee_deviation', key, `Comisión real de ${VENUE_LABEL[f.venue]} (${f.liquidity ?? 'taker'}) ${bps.toFixed(3)} pb frente a ${want} pb teóricos en ${f.asset}: difiere más de ${feeAlertBps} pb. Revisa el nivel de comisiones (FS_${f.venue.toUpperCase()}_${(f.liquidity ?? 'taker').toUpperCase()}_BPS).`));
      } else {
        safe(() => clearAlert('fee_deviation', key));
      }
    }
    return linked.length;
  }

  async function runPass(force) {
    const t = now();
    const wantFills = force || t - state.lastFills >= (working() ? fastMs : pollMs);
    const wantFunding = force || t - state.lastFunding >= fundingMs;
    if (!wantFills && !wantFunding) return;
    if (wantFills) {
      state.lastFills = t;
      for (const [venue, fn] of [['txflow', syncTxflowFills], ['risex', syncRisexFills]]) {
        try { await fn(); } catch (e) { fail(venue, 'fills', e); }
      }
      try { link(); } catch (e) { log(`[fillsync] enlace: ${e?.message ?? e}`); }
    }
    if (wantFunding) {
      state.lastFunding = t;
      try { await syncRisexFunding(); } catch (e) { fail('risex', 'funding', e); }
      try { await syncTxflowFunding(); } catch (e) { fail('txflow', 'funding', e); }
    }
    try { await onSynced?.(); } catch (e) { log(`[fillsync] onSynced: ${e?.message ?? e}`); }
  }

  const run = (force) => {
    if (!inflight) inflight = runPass(force).catch((e) => log(`[fillsync] ${e?.message ?? e}`)).finally(() => { inflight = null; });
    return inflight;
  };

  return {
    /** Llamado con frecuencia (p. ej. cada 2 s): decide por su cuenta si toca sondear. */
    tick: () => run(false),
    /** Sondeo inmediato (p. ej. antes de dar un ciclo por cerrado); espera a uno ya en curso. */
    async syncNow() {
      if (inflight) await inflight;
      return run(true);
    },
  };
}
