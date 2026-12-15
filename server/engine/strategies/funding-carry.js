// Estrategia de carry de funding delta-neutral RISEx <-> TxFlow, una instancia por activo (XAU por defecto), owner 'bot:carry-<ACTIVO>'.
//
// Idea: mantener un par en la dirección que COBRA funding neto (corto en el venue con el tipo más alto, largo en el más bajo) para que el
// funding pague las comisiones; opcionalmente rotar el par (cerrar y reabrir) cada vez que el carry acumulado ya las ha cubierto.
//
// Convención: tipo positivo = los largos pagan a los cortos. Dirección 'buyRisex' = largo RISEx / corto TxFlow: paga el tipo de RISEx y cobra el
// de TxFlow, carry (APR %) = APR_TxFlow − APR_RISEx; 'sellRisex' es lo contrario. Nunca se decide con el valor instantáneo solo: media de 24 h
// (se muestran también la de 7 d y la actual) y el actual debe ir en el mismo sentido.
//
// Entrada (tick de 1 min): carry medio 24 h >= minApr, carry actual > 0, carry esperado durante expectedHoldH + spread de entrada >=
// comisiones de ida y vuelta × feeSafety, y spread de entrada no peor que -maxEntryCostBps. Mismas guardas que el spread: datos frescos,
// activo sin pausa / mantenimiento / operación en curso, tamaño válido, tope de nocional, margen con colchón, tope diario de coste del par,
// exclusión mutua con la estrategia de spread del mismo activo.
//
// Mantener: funding REAL (RISEx, venue_funding) y ESTIMADO (TxFlow: sin endpoint de pagos; tipo × tamaño × mark en cada cobro) por separado,
// comisiones de los fills, PnL de precio a mercado y neto. «Cubierto» = funding acumulado + spread de cierre actual >= comisiones de ida y vuelta.
//
// Salir: giro del carry (media de flipH horas en contra más de flipApr; urgente y taker si pasa de flipTakerApr), tope de pérdida de precio
// (urgente, taker, alerta), rotación (cubierto + rotate), duración máxima. Salvo urgencias (pérdida, giro fuerte, Parar) las salidas esperan a
// justo DESPUÉS del cobro de funding de ambos venues (ventana [afterFundingS, 15 min] tras la hora de cobro) para no perder un pago.
// Parar = closePair del owner. Todo pasa por openPair/closePair (u openPairMaker/closePairMaker en salidas no urgentes con useMaker).
//
// El estado se guarda en settings ('carry:<ACTIVO>') ANTES de enviar órdenes; resume() lo reconcilia con ownedQty (posición sin estado → parada).
// Paper: variantes virtuales siempre activas sobre la misma serie real de funding y spreads, con comisiones taker, sin enviar órdenes.

import { randomUUID } from 'node:crypto';
import { roundSize } from '../assets.js';
import { ExecutorRefused } from '../executor.js';
import { CARRY_DEFAULTS, DEFAULT_FEES_BPS } from '../config.js';
import { SpreadError, DIRECTIONS, roundTripFeesPct, feeModeOf, makerEntrySpread } from './spread-arb.js';
import { todaysNetUsd, utcDay } from './daily.js';

export const CARRY_OWNER_PREFIX = 'bot:carry-';
export const carryOwnerOf = (asset) => `${CARRY_OWNER_PREFIX}${asset}`;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const YEAR_H = 8760;
const FRESH_ROW_MS = 10_000;
const FUNDING_UNREADABLE_MS = 15 * 60_000;
const AFTER_FUNDING_S = 15; // el cierre espera a :00:15
const WINDOW_LEN_MS = 15 * 60_000; // y puede ejecutarse hasta 15 min después del cobro
const OPEN_COOLDOWN_MS = 60_000;
const CLOSE_RETRY_MS = 15_000;
// el ejecutor no cierra porque la cuenta no tiene lo que el bot cuenta (activo en pausa, aviso rojo): se vuelve a mirar cada tanto
const MISMATCH_RETRY_MS = 5 * 60_000;
const MAX_OPEN_FAILURES = 3;
const MARGIN_SAFETY = 1.5;
const ACCOUNT_CACHE_MS = 10_000;
const MISMATCH_FRACTION = 0.2; // RISEx: pago real vs estimado
const MISMATCH_MIN_USD = 0.0002; // por debajo de esto la diferencia es redondeo
const EPS = 1e-9;
const VENUES = ['risex', 'txflow'];
const OPPOSITE = { buyRisex: 'sellRisex', sellRisex: 'buyRisex' };
const SPREAD_KEY = { buyRisex: 'buyRisexPct', sellRisex: 'sellRisexPct' };
export const PAPER_VARIANTS = [
  { name: 'sin_rotacion', label: 'Sin rotación', rotate: false, aprMult: 1 },
  { name: 'rotacion', label: 'Con rotación', rotate: true, aprMult: 1 },
  { name: 'rotacion_apr_alto', label: 'Rotación y APR alto (×3)', rotate: true, aprMult: 3 },
];

const clean = (x) => Number(x.toFixed(10));
const num = (x) => (Number.isFinite(x) ? x : null);
const midOf = (row) => (row.risexBid + row.risexAsk + row.txflowBid + row.txflowAsk) / 4;

// ---------- puro ----------

/** Carry neto (APR %) de la dirección: lo que cobra el corto menos lo que paga el largo. */
export const carryOf = (direction, risexApr, txflowApr) => (direction === 'buyRisex' ? txflowApr - risexApr : risexApr - txflowApr);

/** Lado de la posición en cada venue: +1 largo, -1 corto. */
export const sideIn = (direction, venue) => ((venue === 'risex') === (direction === 'buyRisex') ? 1 : -1);

/** Rejilla de cobros de un venue: instantes nextTs + m·intervalo. Devuelve el último <= t. */
export const lastBoundary = (nextTs, intervalMs, t) => nextTs + Math.floor((t - nextTs) / intervalMs) * intervalMs;

/** Cobros (rejilla) en (from, to]. */
export function boundariesIn(nextTs, intervalMs, from, to) {
  const out = [];
  if (!(intervalMs > 0) || !Number.isFinite(nextTs)) return out;
  let b = nextTs + (Math.floor((from - nextTs) / intervalMs) + 1) * intervalMs;
  for (; b <= to && out.length < 5000; b += intervalMs) out.push(b);
  return out;
}

/** Medias de funding por venue (actual, 24 h, 7 d) y carry por dirección. */
export function carryStats(store, asset, t, { flipH = 6 } = {}) {
  const per = {};
  for (const v of VENUES) {
    const last = store.lastFundingRate(asset, v);
    per[v] = {
      last,
      cur: last ? last.apr : NaN,
      h24: store.fundingAvg(asset, v, t - DAY_MS),
      d7: store.fundingAvg(asset, v, t - 7 * DAY_MS),
      flip: store.fundingAvg(asset, v, t - flipH * HOUR_MS),
    };
  }
  const carry = (pick) => Object.fromEntries(DIRECTIONS.map((d) => [d, carryOf(d, pick(per.risex), pick(per.txflow))]));
  return {
    per,
    cur: carry((p) => p.cur),
    h24: carry((p) => p.h24.apr),
    d7: carry((p) => p.d7.apr),
    flip: carry((p) => p.flip.apr),
    samples24: Math.min(per.risex.h24.n, per.txflow.h24.n),
    flipSamples: Math.min(per.risex.flip.n, per.txflow.flip.n),
  };
}

/**
 * Decisión de entrada. Evalúa las dos direcciones y devuelve { direction, evals } con la mejor que cumple todo, o direction null.
 * ctx: { feesPct, maker, row (último spread), onlyDirection (rotación) }.
 */
export function entryDecision(stats, cfg, { feesPct, maker, row, onlyDirection = null }) {
  const evals = {};
  let best = null;
  for (const dir of DIRECTIONS) {
    const c24 = stats.h24[dir];
    const cur = stats.cur[dir];
    const entry = row ? (maker ? makerEntrySpread(dir, row) : row[SPREAD_KEY[dir]]) : NaN;
    const expected = c24 * cfg.expectedHoldH / YEAR_H + entry; // % del nocional
    const need = feesPct * cfg.feeSafety;
    let why = null;
    if (!Number.isFinite(c24) || stats.samples24 < cfg.minSamples) why = 'datos_insuficientes';
    else if (onlyDirection && dir !== onlyDirection) why = 'otra_direccion';
    else if (c24 < cfg.minApr) why = 'carry_bajo';
    else if (!(cur > 0)) why = 'carry_actual_en_contra';
    else if (!Number.isFinite(entry)) why = 'sin_spread';
    else if (entry < -cfg.maxEntryCostBps / 100) why = 'spread_entrada_malo';
    else if (expected < need - EPS) why = 'carry_insuficiente';
    evals[dir] = { c24: num(c24), cur: num(cur), d7: num(stats.d7[dir]), entry: num(entry), expected: num(expected), need: num(need), ok: why === null, why };
    if (why === null && (!best || c24 > evals[best].c24)) best = dir;
  }
  return { direction: best, evals };
}

/** ¿Estamos dentro de la ventana «justo después del cobro» de ambos venues? (rejillas de los venues; si no hay, hora en punto). */
export function inFundingWindow(grids, t, afterMs = AFTER_FUNDING_S * 1000, lenMs = WINDOW_LEN_MS) {
  return VENUES.every((v) => {
    const g = grids[v];
    const interval = g?.intervalMs > 0 ? g.intervalMs : HOUR_MS;
    const b = g?.nextTs ? lastBoundary(g.nextTs, interval, t) : Math.floor(t / interval) * interval;
    return t - b >= afterMs && t - b <= lenMs;
  });
}

/**
 * ¿Existe alguna ventana «justo después del cobro» común a ambos venues? Con rejillas desfasadas más de lenMs - afterMs las dos
 * ventanas nunca se solapan, `inFundingWindow` no se cumple jamás y las salidas no urgentes no se ejecutarían nunca.
 * Sin rejilla de algún venue no se puede saber: se da por buena (sin falsa alarma).
 */
export function commonWindowExists(grids, afterMs = AFTER_FUNDING_S * 1000, lenMs = WINDOW_LEN_MS) {
  const [a, b] = VENUES.map((v) => grids[v]);
  if (!(a?.nextTs > 0) || !(b?.nextTs > 0) || !(a.intervalMs > 0) || !(b.intervalMs > 0)) return true;
  const span = Math.max(a.intervalMs, b.intervalMs);
  const ref = Math.max(a.nextTs, b.nextTs);
  const from = ref - 2 * span;
  const to = ref + span;
  const bs = boundariesIn(b.nextTs, b.intervalMs, from, to);
  return boundariesIn(a.nextTs, a.intervalMs, from, to).some((x) => bs.some((y) => Math.abs(x - y) <= lenMs - afterMs));
}

/** Valoración de una posición (real o virtual) con los datos de ahora. pos: { direction, size, entryPx, acc, feesUsd, feesPct } */
export function valuePosition(pos, row, { fundingRealUsd = null, fundingRealTxUsd = null } = {}) {
  const sgn = pos.direction === 'buyRisex' ? 1 : -1;
  const mid = row ? midOf(row) : pos.entryMid;
  const notional = pos.size * mid;
  let pricePnl = 0;
  if (row && pos.entryPx) {
    const rxMid = (row.risexBid + row.risexAsk) / 2;
    const txMid = (row.txflowBid + row.txflowAsk) / 2;
    pricePnl = pos.size * sgn * ((rxMid - pos.entryPx.risex) - (txMid - pos.entryPx.txflow));
  }
  const estRx = pos.acc?.est?.risex ?? 0;
  const estTx = pos.acc?.est?.txflow ?? 0;
  // por venue: el pago REAL si el venue lo da (RISEx: funding-payments; TxFlow: userFundings), si no el ESTIMADO (tipo × tamaño × mark)
  const fundingUsd = (fundingRealUsd ?? estRx) + (fundingRealTxUsd ?? estTx);
  const realTotal = fundingRealUsd == null && fundingRealTxUsd == null ? null : (fundingRealUsd ?? 0) + (fundingRealTxUsd ?? 0);
  const estOnly = (fundingRealUsd == null ? estRx : 0) + (fundingRealTxUsd == null ? estTx : 0);
  const closeSpreadPct = row ? row[SPREAD_KEY[OPPOSITE[pos.direction]]] : NaN;
  const feesRoundTripUsd = (pos.feesPct / 100) * notional;
  const coveredUsd = fundingUsd + (Number.isFinite(closeSpreadPct) ? (closeSpreadPct / 100) * notional : 0);
  const feesUsd = pos.feesUsd ?? 0;
  return {
    mid, notional, pricePnl, fundingRealUsd: realTotal, fundingEstUsd: estOnly, fundingUsd,
    closeSpreadPct: num(closeSpreadPct), feesRoundTripUsd, feesUsd,
    netUsd: fundingUsd - feesUsd + pricePnl,
    coveredPct: feesRoundTripUsd > 0 ? (coveredUsd / feesRoundTripUsd) * 100 : null,
    covered: Number.isFinite(closeSpreadPct) && feesRoundTripUsd > 0 && coveredUsd >= feesRoundTripUsd - EPS,
  };
}

/**
 * Decisión de salida. Devuelve { reason, urgent } o null.
 * ctx: { stats, val, cfg (con rotate), ageMs, fresh }
 */
export function exitDecision(pos, { stats, val, cfg, ageMs, fresh }) {
  const dir = pos.direction;
  if (fresh && val.notional > 0 && val.pricePnl <= -(cfg.maxPriceLossPct / 100) * val.notional) {
    return { reason: 'tope_perdida_precio', urgent: true };
  }
  const flip = stats.flipSamples >= 1 ? stats.flip[dir] : NaN;
  if (Number.isFinite(flip) && flip < -cfg.flipApr) {
    return { reason: 'giro_carry', urgent: flip <= -cfg.flipTakerApr };
  }
  if (ageMs >= cfg.maxHoldD * DAY_MS && cfg.closeOnMaxHold) return { reason: 'max_dias', urgent: false };
  if (cfg.rotate && fresh && val.covered) return { reason: 'rotacion', urgent: false };
  return null;
}

// ---------- estimación del funding de una posición ----------

/**
 * Suma, de forma incremental y sin repetir, el pago de funding ESTIMADO de cada cobro ya ocurrido de cada venue desde la entrada:
 * lo recibido (+) / pagado (-) = -lado × tipo × tamaño × mark. Usa el último tipo medido <= instante del cobro y el spread guardado más
 * cercano para el mark. Actualiza pos.acc ({ last, est, count, missing }) y lo devuelve.
 */
export function accrueEstimates(store, asset, pos, t, graceMs = AFTER_FUNDING_S * 1000) {
  pos.acc ??= { last: { risex: pos.entryTs, txflow: pos.entryTs }, est: { risex: 0, txflow: 0 }, count: { risex: 0, txflow: 0 }, missing: 0 };
  for (const v of VENUES) {
    const row = store.lastFundingRate(asset, v);
    if (!row?.nextTs) continue;
    const from = Math.max(pos.acc.last[v] ?? pos.entryTs, pos.entryTs);
    for (const b of boundariesIn(row.nextTs, row.intervalMs, from, t - graceMs)) {
      const rates = store.fundingRatesSince(asset, v, b - 3 * row.intervalMs).filter((r) => r.ts <= b);
      const rate = rates.at(-1);
      const near = store.spreadsSince(asset, b - 60_000)[0] ?? store.lastSpread(asset);
      if (!rate || !near) { pos.acc.missing += 1; pos.acc.last[v] = b; continue; }
      const mark = v === 'txflow' ? (near.txflowBid + near.txflowAsk) / 2 : (near.risexBid + near.risexAsk) / 2;
      pos.acc.est[v] += -sideIn(pos.direction, v) * rate.rate * pos.size * mark;
      pos.acc.count[v] += 1;
      pos.acc.last[v] = b;
    }
  }
  return pos.acc;
}

/** Pagos REALES de un venue desde la entrada (USD recibido +), prorrateados por nuestra parte de la foto del venue. */
export function realFunding(store, asset, pos, t, venue = 'risex') {
  const rows = store.venueFundingRows(venue, asset, pos.entryTs, t);
  if (!rows.length) return { usd: null, count: 0, lastTs: null };
  let usd = 0;
  for (const r of rows) {
    const snapshot = Math.abs(r.positionSize ?? 0); // el tamaño de la foto es con signo (corto < 0): la parte usa el valor absoluto
    const share = snapshot > 0 ? Math.min(1, pos.size / snapshot) : 1;
    usd += r.amount * share;
  }
  return { usd, count: rows.length, lastTs: rows.at(-1).ts };
}
export const realRisexFunding = (store, asset, pos, t) => realFunding(store, asset, pos, t, 'risex');

function createLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

const finite = (v, name) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new SpreadError(`bad_${name}`, `${name} debe ser un número finito`);
  return v;
};
const inRange = (v, name, lo, hi, { loOpen = true } = {}) => {
  finite(v, name);
  if ((loOpen ? v <= lo : v < lo) || v > hi) throw new SpreadError(`bad_${name}`, `${name} debe estar entre ${lo} y ${hi}`);
  return v;
};
const bool = (v, name) => {
  if (typeof v !== 'boolean') throw new SpreadError(`bad_${name}`, `${name} debe ser true o false`);
  return v;
};

/** Valida y normaliza un cambio parcial de configuración. */
export function checkCarryPatch(patch) {
  const out = {};
  const num_ = { size: [0, 1e9, true], minApr: [0, 1e6, false], expectedHoldH: [0, 2160, true], feeSafety: [1, 100, false], maxEntryCostBps: [0, 1000, false],
    flipH: [0, 24, true], flipApr: [0, 1e6, false], flipTakerApr: [0, 1e6, false], maxPriceLossPct: [0, 50, true], maxHoldD: [0, 365, true], maxDailyCostUsd: [0, 1e9, false] };
  for (const [k, [lo, hi, loOpen]] of Object.entries(num_)) if (patch[k] !== undefined) out[k] = inRange(patch[k], k, lo, hi, { loOpen });
  for (const k of ['rotate', 'closeOnMaxHold', 'useMaker']) if (patch[k] !== undefined) out[k] = bool(patch[k], k);
  const known = new Set([...Object.keys(num_), 'rotate', 'closeOnMaxHold', 'useMaker', 'asset']);
  for (const k of Object.keys(patch)) if (!known.has(k)) throw new SpreadError('bad_field', `campo desconocido: ${k}`);
  return out;
}

/**
 * deps: { store, executor, venues, registry, collector ({ fresh(asset) }), fundingScanner ({ lastOk(asset, venue) }), alert, clearAlert, limits,
 *         getLeverage, isMaintenance, config ({ assets, defaults, fees }), otherActive (asset) => bool, makerEnabled, fillSync, now, log }
 */
export function createFundingCarry({
  store, executor, venues, registry, collector, fundingScanner = null, alert = () => {}, clearAlert = () => {}, limits = {},
  getLeverage = () => 10, isMaintenance = () => false, config = {}, otherActive = () => false, makerEnabled = () => false, fillSync = null,
  now = Date.now, log = () => {}, openCooldownMs = OPEN_COOLDOWN_MS, closeRetryMs = CLOSE_RETRY_MS,
}) {
  const assetList = (config.assets ?? ['XAU']).filter((a) => {
    if (registry.get(a)) return true;
    log(`[carry] ${a} no existe en ambos venues; se ignora`);
    return false;
  });
  const defaults = { ...CARRY_DEFAULTS, ...(config.defaults ?? {}) };
  const fees = { ...DEFAULT_FEES_BPS, ...(config.fees ?? {}) };
  const feesFor = (mode) => roundTripFeesPct(fees, mode);
  const variants = config.paperVariants ?? PAPER_VARIANTS;
  const safe = (fn) => { try { fn(); } catch { /* la fontanería de alertas no rompe el bucle */ } };
  const raise = (kind, key, text) => safe(() => alert(kind, key, text));
  const createdAt = now();

  const stepOf = (asset, venue) => {
    const m = registry.get(asset)[venue];
    return m.step ?? 10 ** -m.szDecimals;
  };
  function planSize(asset, size) {
    const m = registry.get(asset);
    const coarse = stepOf(asset, 'txflow') >= stepOf(asset, 'risex') ? 'txflow' : 'risex';
    const sizeA = roundSize(m.risex, roundSize(m[coarse], size, 'down'), 'down');
    if (!(sizeA > 0)) throw new SpreadError('bad_size', `tamaño ${size} por debajo del paso de ${coarse}`);
    if (m.risex.minSize > 0 && sizeA < m.risex.minSize - 1e-12) throw new SpreadError('bad_size', `tamaño ${size} → ${sizeA} por debajo del mínimo de RISEx ${m.risex.minSize}`);
    return sizeA;
  }
  function checkNotional(asset, sizeA, mid) {
    const cap = limits.maxLegNotionalUsd;
    if (cap > 0 && mid > 0 && sizeA * mid > cap) throw new SpreadError('notional_cap', `${asset}: nocional ${(sizeA * mid).toFixed(2)} USD supera el tope de ${cap} USD por pata (FS_MAX_LEG_NOTIONAL_USD)`);
  }
  const accountCache = new Map();
  async function freeMargin(venue) {
    const hit = accountCache.get(venue);
    if (hit && now() - hit.at < ACCOUNT_CACHE_MS) return hit.free;
    const acc = await venues[venue].account();
    const free = acc.accountValue - (acc.maintenanceUsed ?? 0);
    accountCache.set(venue, { at: now(), free });
    return free;
  }
  async function checkMargin(sizeA, mid, asset) {
    const need = sizeA * mid / Math.max(1, getLeverage(asset)) * MARGIN_SAFETY;
    for (const v of VENUES) {
      const free = await freeMargin(v);
      if (!(free >= need)) throw new SpreadError('no_margin', `margen libre insuficiente en ${v}: ${free.toFixed(2)} USD < ${need.toFixed(2)} USD necesarios`, 409);
    }
  }

  function lastRow(asset) {
    const row = store.lastSpread(asset);
    if (!row || now() - row.ts > FRESH_ROW_MS) return { row, fresh: false };
    return { row, fresh: Boolean(collector.fresh(asset)) };
  }
  const gridsOf = (asset) => Object.fromEntries(VENUES.map((v) => { const r = store.lastFundingRate(asset, v); return [v, r ? { nextTs: r.nextTs, intervalMs: r.intervalMs } : null]; }));

  // Comisiones y volumen de unas ops: fills del venue si cubren lo que registró el ejecutor en cada venue, si no los del ejecutor.
  function feesOfOps(asset, opIds) {
    const exec = opIds.flatMap((id) => store.executorFillsOfOp(id));
    const venueF = opIds.flatMap((id) => store.venueFillsOfOp(id));
    const gross = (rows, v) => rows.filter((r) => r.venue === v).reduce((a, r) => a + Math.abs(r.qty), 0);
    const complete = venueF.length > 0 && VENUES.every((v) => gross(venueF, v) >= gross(exec, v) - stepOf(asset, v) / 2 + 1e-12);
    const rows = complete ? venueF : exec;
    return { feesUsd: rows.reduce((a, r) => a + r.fee, 0), volumeUsd: rows.reduce((a, r) => a + Math.abs(r.qty) * r.px, 0), source: complete ? 'venue' : 'executor', exec };
  }
  const vwap = (rows, venue) => {
    const mine = rows.filter((r) => r.venue === venue);
    const q = mine.reduce((a, r) => a + Math.abs(r.qty), 0);
    return q > 0 ? mine.reduce((a, r) => a + Math.abs(r.qty) * r.px, 0) / q : null;
  };

  // ---- instancias ----
  const instances = new Map();
  for (const asset of assetList) instances.set(asset, createInstance(asset));
  const get = (asset) => {
    const inst = instances.get(asset);
    if (!inst) throw new SpreadError('bad_asset', `${asset} no tiene estrategia de carry`, 404);
    return inst;
  };

  function createInstance(asset) {
    const lock = createLock();
    const owner = carryOwnerOf(asset);
    const key = `carry:${asset}`;
    const saved = store.getSetting(key, null) ?? {};
    const st = {
      enabled: Boolean(saved.enabled),
      cfg: { ...defaults, ...(saved.cfg ?? {}) },
      pos: saved.pos ?? null,
      rotateDir: saved.rotateDir ?? null,
      rotations: saved.rotations ?? 0,
    };
    const save = () => store.setSetting(key, st);
    const flags = {
      failures: 0, cooldownUntil: 0, lastMessage: null, blocked: null, flipAlerted: false, lossAlerted: false, holdAlerted: false,
      unreadableAlerted: false, mismatch_risex: false, mismatch_txflow: false, windowAlerted: false, dailyAlertedDay: null, why: null, entry: null, lastStats: null,
    };
    const owned = () => Math.abs(store.ownedQty('risex', asset, owner)) + Math.abs(store.ownedQty('txflow', asset, owner));
    const isFlat = () => owned() < 1e-9;
    const active = () => st.enabled || Boolean(st.pos) || !isFlat();

    // ---- paper ----
    const paperKey = `carry-paper:${asset}`;
    const paper = store.getSetting(paperKey, null) ?? { v: {} };
    for (const v of variants) paper.v[v.name] ??= { pos: null, rotateDir: null, rotations: 0 };
    const savePaper = () => store.setSetting(paperKey, paper);

    // ---- funding legible ----
    function fundingReadable(t) {
      if (!fundingScanner) return true;
      const ages = VENUES.map((v) => t - (fundingScanner.lastOk(asset, v) ?? createdAt));
      const bad = ages.some((a) => a > FUNDING_UNREADABLE_MS);
      if (bad && !flags.unreadableAlerted) {
        flags.unreadableAlerted = true;
        raise('carry_funding_unreadable', asset, `Carry ${asset}: sin funding legible de ${VENUES.filter((v, i) => ages[i] > FUNDING_UNREADABLE_MS).join(' y ')} desde hace más de ${FUNDING_UNREADABLE_MS / 60_000} min; no abre posiciones nuevas.`);
      } else if (!bad && flags.unreadableAlerted) {
        flags.unreadableAlerted = false;
        safe(() => clearAlert('carry_funding_unreadable', asset));
      }
      return !bad;
    }

    // ---- tope diario de coste (del par: suma el spread y el carry de este activo) ----
    function dailyCap() {
      const limit = st.cfg.maxDailyCostUsd ?? 0;
      const t = now();
      const day = utcDay(t);
      if (!(limit > 0)) return { limitUsd: 0, costUsd: 0, blocked: false, day };
      const costUsd = clean(Math.max(0, -todaysNetUsd(store, t, asset)));
      const blocked = costUsd >= limit - EPS;
      if (blocked && flags.dailyAlertedDay !== day) {
        flags.dailyAlertedDay = day;
        raise('daily_cost', `carry:${asset}`, `Tope diario de coste de ${asset} alcanzado (carry): ${costUsd.toFixed(2)} USD perdidos hoy en ${asset} (límite ${limit} USD). No se abren posiciones nuevas hasta mañana (UTC); los cierres siguen funcionando.`);
      } else if (!blocked && flags.dailyAlertedDay != null) {
        flags.dailyAlertedDay = null;
        safe(() => clearAlert('daily_cost', `carry:${asset}`));
      }
      return { limitUsd: limit, costUsd, blocked, day };
    }

    // ---- paso a registro histórico ----
    function recordReal(pos, closing, reason) {
      const opIds = [...new Set(store.fillsAfter(asset, owner, pos.fillSeq ?? 0).map((f) => f.opId).filter(Boolean))];
      const f = feesOfOps(asset, opIds);
      const realRx = realFunding(store, asset, pos, closing.ts, 'risex').usd;
      const realTx = realFunding(store, asset, pos, closing.ts, 'txflow').usd;
      const acc = accrueEstimates(store, asset, pos, closing.ts);
      const exitRow = closing.row;
      const exitPx = { risex: vwap(f.exec.filter((r) => !(pos.opIds ?? []).includes(r.opId)), 'risex'), txflow: vwap(f.exec.filter((r) => !(pos.opIds ?? []).includes(r.opId)), 'txflow') };
      const sgn = pos.direction === 'buyRisex' ? 1 : -1;
      let pricePnl = 0;
      if (pos.entryPx && exitPx.risex && exitPx.txflow) pricePnl = pos.size * sgn * ((exitPx.risex - pos.entryPx.risex) - (exitPx.txflow - pos.entryPx.txflow));
      else if (pos.entryPx && exitRow) pricePnl = valuePosition(pos, exitRow).pricePnl;
      const fundingEst = (realRx == null ? acc.est.risex : 0) + (realTx == null ? acc.est.txflow : 0);
      const fundingTotal = (realRx ?? acc.est.risex) + (realTx ?? acc.est.txflow);
      const realUsd = realRx == null && realTx == null ? null : (realRx ?? 0) + (realTx ?? 0);
      const netUsd = fundingTotal - f.feesUsd + pricePnl;
      store.insertCarryCycle({
        asset, mode: 'real', variant: 'real', direction: pos.direction, entryTs: pos.entryTs, exitTs: closing.ts, size: pos.size,
        notionalUsd: pos.size * (pos.entryMid ?? 0), hours: (closing.ts - pos.entryTs) / HOUR_MS, fundingRealUsd: realUsd, fundingEstUsd: fundingEst,
        feesUsd: f.feesUsd, pricePnlUsd: pricePnl, netUsd, volumeUsd: f.volumeUsd, reason, rotations: pos.rotations ?? 0, feesSource: f.source, opIds,
      });
    }

    // ---- cierre real ----
    async function closeCycle(reason, { urgent }, row) {
      const pos = st.pos;
      const t = now();
      if (pos && !pos.closing) pos.closing = { ts: t, reason, urgent: Boolean(urgent), row: row ? { ...row } : null };
      if (pos) { pos.status = 'closing'; save(); }
      let res;
      try {
        const maker = !urgent && st.cfg.useMaker && makerEnabled();
        res = maker ? await executor.closePairMaker({ asset, owner }) : await executor.closePair({ asset, owner });
      } catch (e) {
        if (e instanceof ExecutorRefused && e.code === 'nothing_to_close') {
          if (pos) finalize(pos.closing.reason);
          return { status: 'hedged', opId: null, filled: { risex: 0, txflow: 0 }, note: 'no había posición' };
        }
        const mismatch = e instanceof ExecutorRefused && e.code === 'position_mismatch';
        if (pos) { pos.retryAt = now() + (mismatch ? MISMATCH_RETRY_MS : closeRetryMs); save(); }
        flags.lastMessage = mismatch ? `cierre parado: ${e.message} (se reintenta en ${MISMATCH_RETRY_MS / 60_000} min)` : `cierre: ${e.message}`;
        log(`[carry] ${asset}: cierre falló: ${e.message}`);
        throw e;
      }
      if (!res) {
        // el ejecutor no devolvió resultado (no debería): no se da el cierre por hecho, se reintenta y queda a la vista
        if (pos) { pos.retryAt = now() + closeRetryMs; save(); }
        flags.lastMessage = 'cierre sin resultado del ejecutor: se reintenta';
        log(`[carry] ${asset}: cierre sin resultado del ejecutor; se reintenta`);
        return { status: 'unknown', opId: null, filled: { risex: 0, txflow: 0 } };
      }
      if (res.status === 'hedged' || isFlat()) {
        if (pos) {
          if (fillSync) await Promise.race([fillSync.syncNow().catch(() => {}), new Promise((r) => { setTimeout(r, 8000).unref?.(); })]);
          finalize(pos.closing.reason);
        }
      } else if (pos) {
        pos.retryAt = now() + closeRetryMs;
        save();
        flags.lastMessage = `cierre ${res.status}: se reintenta`;
      }
      return res;
    }

    function finalize(reason) {
      const pos = st.pos;
      if (!pos) return;
      const closing = pos.closing ?? { ts: now(), reason, urgent: false, row: null };
      recordReal(pos, closing, reason);
      const rotating = reason === 'rotacion';
      st.rotateDir = rotating ? pos.direction : null;
      st.rotations = rotating ? (pos.rotations ?? 0) + 1 : 0;
      st.pos = null;
      save();
      flags.flipAlerted = flags.lossAlerted = flags.holdAlerted = flags.mismatch_risex = flags.mismatch_txflow = false;
      for (const k of ['carry_flip', 'carry_price_loss', 'carry_max_hold']) safe(() => clearAlert(k, asset));
      for (const v of VENUES) safe(() => clearAlert('carry_estimate_mismatch', `${asset}:${v}`));
    }

    // ---- apertura ----
    function gate(fresh, stats) {
      if (!st.enabled) return 'parada';
      if (st.pos) return 'posicion_abierta';
      if (store.pausedAssets().has(asset)) return 'en_pausa';
      if (isMaintenance()) return 'mantenimiento';
      if (otherActive(asset)) return 'exclusion_spread';
      if (!fresh) return 'datos_no_frescos';
      if (!fundingReadable(now())) return 'funding_ilegible';
      if (stats.samples24 < st.cfg.minSamples) return 'datos_insuficientes';
      if (!isFlat()) return 'posicion_sin_estado';
      if (executor.busy(asset)) return 'ejecutor_ocupado';
      if (now() < flags.cooldownUntil) return 'espera_tras_fallo';
      if (dailyCap().blocked) return 'tope_diario';
      return null;
    }

    function blocked(code, message) {
      if (flags.blocked !== code) {
        flags.blocked = code;
        raise('carry_blocked', `${asset}:${code}`, `Carry ${asset} no abre: ${message}`);
      }
      flags.lastMessage = message;
      flags.cooldownUntil = now() + openCooldownMs;
    }

    async function tryOpen(stats, row) {
      const mode = feeModeOf(st.cfg, makerEnabled());
      const feesPct = feesFor(mode);
      // rotación: solo la misma dirección; la entrada es siempre taker salvo useMaker (el precio maker mejora el spread de entrada)
      const dec = entryDecision(stats, st.cfg, { feesPct, maker: mode === 'maker', row, onlyDirection: st.rotateDir });
      flags.entry = dec.evals;
      if (!dec.direction) { flags.lastMessage = null; return; }
      const t = now();
      const mid = midOf(row);
      let sizeA;
      try {
        sizeA = planSize(asset, st.cfg.size);
        checkNotional(asset, sizeA, mid);
        await checkMargin(sizeA, mid, asset);
      } catch (e) {
        if (e instanceof SpreadError) return blocked(e.code, e.message);
        flags.lastMessage = `margen: ${e.message}`;
        return;
      }
      // «cerrar todo» o «parar» pueden llegar mientras se leía el margen: no se abre nada después
      if (!st.enabled) return;
      st.pos = {
        id: randomUUID(), direction: dec.direction, size: sizeA, entryTs: t, entryMid: mid, status: 'opening', fillSeq: store.fillSeq(asset),
        feeMode: mode, feesPct, rotations: st.rotations ?? 0, entryApr: dec.evals[dec.direction].c24, entryPx: null, feesUsd: 0, opIds: [],
        acc: { last: { risex: t, txflow: t }, est: { risex: 0, txflow: 0 }, count: { risex: 0, txflow: 0 }, missing: 0 },
      };
      save();
      const longVenue = dec.direction === 'buyRisex' ? 'risex' : 'txflow';
      let res = null;
      let err = null;
      try {
        res = await executor.openPair({ asset, size: st.cfg.size, longVenue, owner });
      } catch (e) {
        err = e;
      }
      if (isFlat()) {
        st.pos = null;
        save();
        // TxFlow con el mercado bloqueado es una espera, no un fallo del carry: no cuenta para pararlo
        if (!(err instanceof ExecutorRefused && err.code === 'txflow_blocked')) flags.failures += 1;
        flags.cooldownUntil = now() + openCooldownMs;
        const why = err ? err.message : `apertura ${res?.status}`;
        flags.lastMessage = why;
        if (err instanceof ExecutorRefused) blocked(err.code, err.message);
        else log(`[carry] ${asset}: no se abrió: ${why}`);
        if (flags.failures >= MAX_OPEN_FAILURES) {
          st.enabled = false;
          save();
          raise('carry_blocked', `${asset}:fallos`, `Carry ${asset} parado: ${flags.failures} aperturas seguidas sin ejecutarse (${why}). Revísalo y vuelve a arrancarlo.`);
        }
        return;
      }
      flags.failures = 0;
      if (flags.blocked) { const was = flags.blocked; flags.blocked = null; safe(() => clearAlert('carry_blocked', `${asset}:${was}`)); }
      st.rotateDir = null;
      afterOpen();
      if (err || (res && res.status !== 'hedged')) {
        // un error del ejecutor con la posición no plana es una apertura incompleta: se trata igual que un estado no cubierto
        const what = err ? `el ejecutor falló (${err.message})` : `la apertura no quedó cubierta (${res.status})`;
        raise('carry_blocked', `${asset}:apertura`, `Carry ${asset}: ${what}; se cierra la posición.`);
        await closeCycle('apertura_incompleta', { urgent: true }, row).catch(() => {});
      }
    }

    // tras abrir: ops, comisiones y precios de entrada reales
    function afterOpen() {
      const pos = st.pos;
      pos.status = 'open';
      pos.opIds = [...new Set(store.fillsAfter(asset, owner, pos.fillSeq ?? 0).map((f) => f.opId).filter(Boolean))];
      const f = feesOfOps(asset, pos.opIds);
      pos.feesUsd = f.feesUsd;
      const rx = vwap(f.exec, 'risex');
      const tx = vwap(f.exec, 'txflow');
      if (rx && tx) pos.entryPx = { risex: rx, txflow: tx };
      save();
    }

    // ---- mantener / salir ----
    async function manage(stats, row, fresh, t) {
      const pos = st.pos;
      if (pos.status === 'opening') return; // lo resuelve resume() o tryOpen
      if (pos.status === 'closing') {
        if (t >= (pos.retryAt ?? 0)) await closeCycle(pos.closing.reason, { urgent: pos.closing.urgent }, row).catch(() => {});
        return;
      }
      if (isFlat() && !executor.busy(asset)) { // cerrado por fuera (cerrar todo / vigilante)
        pos.closing = { ts: t, reason: 'cierre_externo', urgent: false, row };
        finalize('cierre_externo');
        return;
      }
      // refresco de feesUsd si los fills reales llegaron tarde
      if (pos.opIds?.length) pos.feesUsd = feesOfOps(asset, pos.opIds).feesUsd;
      accrueEstimates(store, asset, pos, t);
      const real = realFunding(store, asset, pos, t, 'risex');
      const realTx = realFunding(store, asset, pos, t, 'txflow');
      const val = valuePosition(pos, fresh ? row : null, { fundingRealUsd: real.usd, fundingRealTxUsd: realTx.usd });
      checkMismatch(pos, real, 'risex');
      checkMismatch(pos, realTx, 'txflow');
      const ageMs = t - pos.entryTs;
      const flipAvg = stats.flipSamples >= 1 ? stats.flip[pos.direction] : NaN;
      // alertas con rearme por flanco
      edge('flipAlerted', 'carry_flip', Number.isFinite(flipAvg) && flipAvg < -st.cfg.flipApr,
        `Carry ${asset}: el carry de la posición (${pos.direction === 'buyRisex' ? 'largo RISEx' : 'corto RISEx'}) va EN CONTRA: media de ${st.cfg.flipH} h ${flipAvg?.toFixed?.(1)} % APR (límite -${st.cfg.flipApr} %).`);
      edge('holdAlerted', 'carry_max_hold', ageMs >= st.cfg.maxHoldD * DAY_MS,
        `Carry ${asset}: posición abierta desde hace ${(ageMs / DAY_MS).toFixed(1)} días (límite ${st.cfg.maxHoldD})${st.cfg.closeOnMaxHold ? '; se cierra tras el próximo cobro' : ''}.`);
      const d = exitDecision(pos, { stats, val, cfg: st.cfg, ageMs, fresh });
      if (!d) return;
      if (d.reason === 'tope_perdida_precio') {
        edge('lossAlerted', 'carry_price_loss', true, `Carry ${asset} cerrado por el tope de pérdida de precio (${st.cfg.maxPriceLossPct} %): PnL de precio ≈ ${val.pricePnl.toFixed(2)} USD.`);
      }
      // salvo urgencias, las salidas esperan a justo después del cobro de funding de ambos venues
      if (!d.urgent && !inFundingWindow(gridsOf(asset), t)) { flags.lastMessage = `${d.reason}: espera al próximo cobro de funding`; return; }
      await closeCycle(d.reason, d, row).catch(() => {});
    }

    function edge(flag, kind, on, text, key = asset) {
      if (on && !flags[flag]) { flags[flag] = true; raise(kind, key, text); } else if (!on && flags[flag]) { flags[flag] = false; safe(() => clearAlert(kind, key)); }
    }

    // El pago real de un venue y el estimado con la fórmula (tipo × tamaño × mark) deben coincidir; si no, la fórmula no sirve (y con ella
    // la estimación de un venue sin endpoint de pagos). Se compara solo cuando hay tantos pagos reales como cobros estimados.
    function checkMismatch(pos, real, venue) {
      const flag = `mismatch_${venue}`;
      const label = venue === 'risex' ? 'RISEx' : 'TxFlow';
      const n = pos.acc?.count?.[venue] ?? 0;
      if (!(real.count > 0) || real.count !== n) { edge(flag, 'carry_estimate_mismatch', false, '', `${asset}:${venue}`); return; }
      const est = pos.acc.est[venue];
      const diff = Math.abs(real.usd - est);
      const bad = diff > MISMATCH_MIN_USD && diff > MISMATCH_FRACTION * Math.max(Math.abs(est), Math.abs(real.usd));
      edge(flag, 'carry_estimate_mismatch', bad,
        `Carry ${asset}: en ${label} el funding REAL (${real.usd.toFixed(4)} USD) y el ESTIMADO con la fórmula tipo × tamaño × mark (${est.toFixed(4)} USD) difieren más de un ${MISMATCH_FRACTION * 100} %: la fórmula de estimación no es fiable${venue === 'risex' ? ' (TxFlow, que no tiene endpoint de pagos, usa la misma)' : ''}.`, `${asset}:${venue}`);
    }

    // ---- paper ----
    function paperTick(stats, row, fresh, t) {
      let dirty = false;
      for (const v of variants) {
        const state = paper.v[v.name];
        const cfg = { ...st.cfg, rotate: v.rotate, minApr: st.cfg.minApr * v.aprMult };
        if (state.pos) {
          const pos = state.pos;
          accrueEstimates(store, asset, pos, t);
          dirty = true;
          const val = valuePosition(pos, fresh ? row : null, {});
          const d = exitDecision(pos, { stats, val, cfg, ageMs: t - pos.entryTs, fresh });
          if (d && fresh && (d.urgent || inFundingWindow(gridsOf(asset), t))) {
            const sgn = pos.direction === 'buyRisex' ? 1 : -1;
            // salida a los lados del libro: vender RISEx al bid / comprar TxFlow al ask (y al revés)
            const exitPx = pos.direction === 'buyRisex' ? { risex: row.risexBid, txflow: row.txflowAsk } : { risex: row.risexAsk, txflow: row.txflowBid };
            const pricePnl = pos.size * sgn * ((exitPx.risex - pos.entryPx.risex) - (exitPx.txflow - pos.entryPx.txflow));
            const fundingUsd = pos.acc.est.risex + pos.acc.est.txflow;
            const feesUsd = (pos.feesPct / 100) * pos.size * midOf(row) * 1; // ida y vuelta
            store.insertCarryCycle({
              asset, mode: 'paper', variant: v.name, direction: pos.direction, entryTs: pos.entryTs, exitTs: t, size: pos.size, notionalUsd: pos.size * pos.entryMid,
              hours: (t - pos.entryTs) / HOUR_MS, fundingRealUsd: null, fundingEstUsd: fundingUsd, feesUsd, pricePnlUsd: pricePnl, netUsd: fundingUsd - feesUsd + pricePnl,
              volumeUsd: pos.size * (pos.entryPx.risex + pos.entryPx.txflow + exitPx.risex + exitPx.txflow), reason: d.reason, rotations: pos.rotations ?? 0, feesSource: 'taker',
            });
            state.rotateDir = d.reason === 'rotacion' ? pos.direction : null;
            state.rotations = d.reason === 'rotacion' ? (pos.rotations ?? 0) + 1 : 0;
            state.pos = null;
          }
        }
        if (!state.pos && fresh && stats.samples24 >= cfg.minSamples) {
          const feesPct = feesFor('taker');
          const dec = entryDecision(stats, cfg, { feesPct, maker: false, row, onlyDirection: state.rotateDir });
          if (dec.direction) {
            const dir = dec.direction;
            const entryPx = dir === 'buyRisex' ? { risex: row.risexAsk, txflow: row.txflowBid } : { risex: row.risexBid, txflow: row.txflowAsk };
            state.pos = {
              direction: dir, size: st.cfg.size, entryTs: t, entryMid: midOf(row), entryPx, feesPct, rotations: state.rotations ?? 0,
              acc: { last: { risex: t, txflow: t }, est: { risex: 0, txflow: 0 }, count: { risex: 0, txflow: 0 }, missing: 0 }, feesUsd: 0,
            };
            state.rotateDir = null;
            dirty = true;
          }
        }
      }
      if (dirty) savePaper();
    }

    // ---- tick ----
    async function tick() {
      const t = now();
      const { row, fresh } = lastRow(asset);
      const stats = carryStats(store, asset, t, { flipH: st.cfg.flipH });
      flags.lastStats = stats;
      // rejillas de cobro desfasadas: sin ventana común las salidas no urgentes no se ejecutarían nunca
      edge('windowAlerted', 'carry_window_empty', (st.enabled || Boolean(st.pos)) && !commonWindowExists(gridsOf(asset)),
        `Carry ${asset}: los cobros de funding de RISEx y TxFlow están desfasados más de ${(WINDOW_LEN_MS - AFTER_FUNDING_S * 1000) / 60_000} min; no hay ventana común tras ambos cobros y las salidas no urgentes no se ejecutarán. Revísalo (usa Parar si hace falta).`);
      if (row) {
        try { paperTick(stats, row, fresh, t); } catch (e) { log(`[carry] ${asset} paper: ${e.message}`); }
      }
      await lock(async () => {
        try {
          if (st.pos) { await manage(stats, row, fresh, t); flags.why = st.pos?.status === 'closing' ? 'cerrando' : st.pos ? 'posicion_abierta' : 'plano'; return; }
          const why = gate(fresh, stats);
          flags.why = why;
          if (why === null) await tryOpen(stats, row);
        } catch (e) { log(`[carry] ${asset}: ${e?.message ?? e}${e?.stack ? ` | ${String(e.stack).split('\n').slice(1, 4).map((l) => l.trim()).join(' <- ')}` : ''}`); }
      });
    }

    // ---- reconciliación al arrancar ----
    async function resume() {
      await lock(async () => {
        const pos = st.pos;
        const flat = isFlat();
        if (pos && flat) {
          if (pos.status === 'closing') finalize(pos.closing.reason);
          else { st.pos = null; save(); }
        } else if (pos && !flat) {
          if (pos.status === 'opening') afterOpen();
          log(`[carry] ${asset}: retoma la posición ${pos.direction} abierta a las ${new Date(pos.entryTs).toISOString()}`);
        } else if (!pos && !flat) {
          st.enabled = false;
          save();
          raise('carry_orphan', asset, `Hay posición de ${owner} en ${asset} sin estado de carry registrado; el carry queda parado. Ciérrala con «Parar» (cierra por el ejecutor).`);
        }
      });
    }

    // ---- acciones del operador ----
    async function validate(patch = {}) {
      const cfg = { ...st.cfg, ...checkCarryPatch(patch) };
      if (patch.useMaker === true && !makerEnabled()) throw new SpreadError('maker_disabled', 'la pata maker está desactivada en el motor (FS_MAKER_ENABLED=0)', 409);
      const m = registry.get(asset);
      if (!m) throw new SpreadError('bad_asset', `${asset} no existe en ambos venues`, 404);
      const sizeA = planSize(asset, cfg.size);
      const { row } = lastRow(asset);
      if (row) checkNotional(asset, sizeA, midOf(row));
      return { cfg, sizeA };
    }
    async function start() {
      return lock(async () => {
        await validate();
        if (otherActive(asset)) throw new SpreadError('exclusive', `${asset}: la estrategia de spread está activa (o tiene posición) en este activo; páralas antes de arrancar el carry`, 409);
        st.enabled = true;
        flags.failures = 0;
        flags.cooldownUntil = 0;
        flags.blocked = null;
        save();
        return { enabled: true };
      });
    }
    async function stop() {
      return lock(async () => {
        st.enabled = false;
        save();
        if (!st.pos && isFlat()) return { enabled: false, status: 'hedged', filled: { risex: 0, txflow: 0 }, note: 'sin posición' };
        const { row } = lastRow(asset);
        const res = await closeCycle('parada', { urgent: true }, row);
        return { enabled: false, ...res };
      });
    }
    async function configure(patch) {
      return lock(async () => {
        const { cfg } = await validate(patch);
        st.cfg = cfg;
        save();
        return { cfg };
      });
    }
    function onCloseAll() {
      if (st.enabled) { st.enabled = false; save(); }
    }

    // ---- lectura ----
    function paperSummary() {
      const rows = store.carryCycles(asset, 'paper', 5000);
      const t = now();
      return variants.map((v) => {
        const mine = rows.filter((r) => r.variant === v.name);
        const sum = (f) => mine.reduce((a, r) => a + (f(r) ?? 0), 0);
        const open = paper.v[v.name]?.pos ?? null;
        return {
          variant: v.name, label: v.label, rotate: v.rotate, minApr: st.cfg.minApr * v.aprMult,
          positions: mine.length, hours: clean(sum((r) => r.hours)), fundingUsd: clean(sum((r) => r.fundingEstUsd)), feesUsd: clean(sum((r) => r.feesUsd)),
          pricePnlUsd: clean(sum((r) => r.pricePnlUsd)), netUsd: clean(sum((r) => r.netUsd)), volumeUsd: clean(sum((r) => r.volumeUsd)),
          open: open ? { direction: open.direction, hours: clean((t - open.entryTs) / HOUR_MS), fundingUsd: clean(open.acc.est.risex + open.acc.est.txflow), rotations: open.rotations ?? 0 } : null,
          last: mine[0] ? { reason: mine[0].reason, hours: mine[0].hours, netUsd: mine[0].netUsd } : null,
        };
      });
    }

    function status() {
      const t = now();
      const { row, fresh } = lastRow(asset);
      const stats = flags.lastStats ?? carryStats(store, asset, t, { flipH: st.cfg.flipH });
      const grids = gridsOf(asset);
      const next = Object.fromEntries(VENUES.map((v) => [v, grids[v]?.nextTs ? lastBoundary(grids[v].nextTs, grids[v].intervalMs, t) + grids[v].intervalMs : null]));
      const pos = st.pos;
      let position = null;
      if (pos) {
        const real = realFunding(store, asset, pos, t, 'risex');
        const realTx = realFunding(store, asset, pos, t, 'txflow');
        const val = valuePosition(pos, fresh ? row : null, { fundingRealUsd: real.usd, fundingRealTxUsd: realTx.usd });
        position = {
          id: pos.id, direction: pos.direction, size: pos.size, status: pos.status, hours: clean((t - pos.entryTs) / HOUR_MS), entryTs: pos.entryTs,
          feeMode: pos.feeMode, feesPct: pos.feesPct, rotations: pos.rotations ?? 0, entryApr: num(pos.entryApr),
          fundingRealUsd: num(clean(val.fundingRealUsd ?? 0)), fundingRealCount: real.count + realTx.count, fundingRealAvailable: val.fundingRealUsd != null,
          fundingRealRisexUsd: real.usd == null ? null : num(clean(real.usd)), fundingRealRisexAvailable: real.usd != null,
          fundingRealTxflowUsd: realTx.usd == null ? null : num(clean(realTx.usd)), fundingRealTxflowAvailable: realTx.usd != null,
          fundingEstUsd: num(clean(val.fundingEstUsd)), fundingEstTxflowUsd: num(clean(pos.acc?.est?.txflow ?? 0)), fundingEstRisexUsd: num(clean(pos.acc?.est?.risex ?? 0)),
          estimatedCharges: pos.acc?.count ?? null, missingEstimates: pos.acc?.missing ?? 0,
          feesUsd: num(clean(val.feesUsd)), pricePnlUsd: num(clean(val.pricePnl)), netUsd: num(clean(val.netUsd)), coveredPct: num(val.coveredPct), covered: val.covered,
          closeSpreadPct: val.closeSpreadPct, closing: pos.closing ? { reason: pos.closing.reason, urgent: pos.closing.urgent } : null,
        };
      }
      const h = store.carryCycles(asset, 'real', 500);
      return {
        asset, enabled: st.enabled, cfg: { ...st.cfg }, fees: { ...fees }, feesPct: feesFor(feeModeOf(st.cfg, makerEnabled())), feeMode: feeModeOf(st.cfg, makerEnabled()),
        makerAvailable: makerEnabled(), why: !st.enabled && !pos ? 'parada' : (flags.why ?? 'vigilando'), message: flags.lastMessage, blocked: flags.blocked,
        exclusion: otherActive(asset) ? 'spread' : null, fresh,
        funding: {
          samples24: stats.samples24, nextRisex: next.risex, nextTxflow: next.txflow, windowOpen: inFundingWindow(grids, t),
          risexApr: num(stats.per.risex.cur), txflowApr: num(stats.per.txflow.cur),
          directions: Object.fromEntries(DIRECTIONS.map((d) => [d, { cur: num(stats.cur[d]), h24: num(stats.h24[d]), d7: num(stats.d7[d]), flip: num(stats.flip[d]) }])),
          unreadable: flags.unreadableAlerted,
        },
        entry: flags.entry, position, rotateDir: st.rotateDir, dailyCost: dailyCap(),
        history: h.slice(0, 20),
        totals: {
          positions: h.length, hours: clean(h.reduce((a, r) => a + (r.hours ?? 0), 0)), fundingRealUsd: clean(h.reduce((a, r) => a + (r.fundingRealUsd ?? 0), 0)),
          fundingEstUsd: clean(h.reduce((a, r) => a + (r.fundingEstUsd ?? 0), 0)), feesUsd: clean(h.reduce((a, r) => a + (r.feesUsd ?? 0), 0)),
          pricePnlUsd: clean(h.reduce((a, r) => a + (r.pricePnlUsd ?? 0), 0)), netUsd: clean(h.reduce((a, r) => a + (r.netUsd ?? 0), 0)),
          volumeUsd: clean(h.reduce((a, r) => a + (r.volumeUsd ?? 0), 0)), rotations: h.filter((r) => r.reason === 'rotacion').length,
        },
        paper: paperSummary(),
        limits: { maxLegNotionalUsd: limits.maxLegNotionalUsd ?? null, leverage: getLeverage() },
      };
    }

    return { asset, tick, resume, status, start, stop, configure, validate, onCloseAll, active, summary: paperSummary };
  }

  return {
    assets: () => [...instances.keys()],
    has: (asset) => instances.has(asset),
    tick: async () => { await Promise.all([...instances.values()].map((i) => i.tick())); },
    resume: async () => { for (const i of instances.values()) await i.resume(); },
    status: (asset) => get(asset).status(),
    active: (asset) => (instances.has(asset) ? get(asset).active() : false),
    cycles: (asset, mode = 'real', limit = 50) => {
      get(asset);
      if (mode !== 'real' && mode !== 'paper') throw new SpreadError('bad_mode', 'mode debe ser real o paper');
      return store.carryCycles(asset, mode, Math.min(Math.max(1, limit | 0), 500));
    },
    paperTable: (asset) => get(asset).summary(),
    validate: (asset, patch) => get(asset).validate(patch),
    start: (asset) => get(asset).start(),
    stop: (asset) => get(asset).stop(),
    configure: (asset, patch) => get(asset).configure(patch),
    onCloseAll: () => instances.forEach((i) => i.onCloseAll()),
  };
}
