// Estrategia de arbitraje de spread RISEx ↔ TxFlow (spec §5.6), una instancia por activo (el oro primero).
//
// Convención de spreads (la del colector, en % del precio medio; positivo = a nuestro favor):
//   buyRisexPct  = (txflowBid - risexAsk) / mid   comprar en RISEx y vender en TxFlow (entrada "buyRisex")
//   sellRisexPct = (risexBid - txflowAsk) / mid   vender en RISEx y comprar en TxFlow (entrada "sellRisex")
// Un ciclo abierto en dirección D entró al spread de D y se cierra con el spread del lado contrario, así que el
// PnL capturado por unidad (en % del precio medio) ≈ spread de entrada + spread de cierre del lado contrario.
// Se cierra cuando capturado >= objetivo% × comisiones de ida y vuelta (2·(taker RISEx + taker TxFlow), de la config).
//
// Entrada: el spread de la dirección supera el percentil P de su serie de las últimas 24 h (con >= minHours de datos
// y el colector fresco). Tras cerrar un ciclo se espera la dirección contraria. Un ciclo abierto como máximo por instancia.
//
// Todas las órdenes pasan por el ejecutor (openPair / closePair) con el owner 'bot:spread-<ACTIVO>'. Parar = closePair
// de ese owner. El estado de la instancia (activa, configuración, ciclo, lado esperado) se guarda en settings
// ('spread:<ACTIVO>') ANTES de enviar órdenes, y resume() lo reconcilia con ownedQty tras la reconciliación de arranque.
// Paper trading: una instancia virtual por objetivo (25/50/75/100/150 %) sigue el spread en vivo con las mismas reglas
// (percentil, horas mínimas, tope de pérdida, horas máximas) sin enviar órdenes y registra sus ciclos.
// Pata maker (opcional, cfg.useMaker y FS_MAKER_ENABLED=1): abrir y cerrar AL OBJETIVO con openPairMaker / closePairMaker del
// ejecutor (RISEx post-only + cobertura taker en TxFlow). El tope de pérdida, el máximo de horas y «Parar» cierran SIEMPRE a taker
// (urgencia). La op maker dura hasta ~1 min y bloquea el tick de la instancia mientras tanto; el paper sigue a taker.
// Guarda de funding (§5.6): no abre en una dirección si su funding neto anualizado (APR %, positivo = lo pagamos) supera
// maxAdverseFundingApr. Largo RISEx / corto TxFlow paga funding_RISEx y cobra funding_TxFlow (y al revés). El funding se lee
// por los adaptadores de venue (`funding(asset)`, solo lectura, caché de 60 s); si no se puede leer, no se abre.
// Cada ciclo real guarda DOS cifras: la estimada (spread del libro al decidir) y la real. La real sale de los fills REALES
// de los venues (venue_fills: px medio y comisión que cobra el venue) enlazados a las ops del ciclo (opIds, de las filas
// del ejecutor posteriores a la marca fillSeq: aperturas, deshacer y cierres). Si los fills del venue aún no están todos
// (el sondeo va con retraso) o no hay sondeo, se usan los del ejecutor (px = mejor precio al enviar, comisión taker
// teórica) y real_source = 'executor'; refreshReal() las corrige cuando llegan. Los cierres nunca se bloquean por los
// topes: cerrar siempre gana.
//
// Regla de bandas (cfg.rule = 'bands'), pensada para hacer volumen al menor coste. Parámetros elegidos con scripts/sim-bandas.cjs sobre la
// serie real. Diferencia = medio RISEx − medio TxFlow; centro = su mediana de las últimas bandWindowH horas. Bajo centro − bandHalfBps:
// largo RISEx / corto TxFlow; sobre centro + bandHalfBps: al revés. Distancias en pb del precio: valen para cualquier activo. Al tocar la banda contraria cierra y reabre al revés en el mismo tick
// (la vuelta dobla el volumen de cada movimiento). No opera con el libro ancho (bandMaxWidthBps). Unas bandas fijas en USD se quedan
// fuera de sitio cuando el nivel se mueve: del 3 al 7 de noviembre de 2026 la media bajó de 8 a 4 USD.
// Ejecución: TxFlow primero con límite a bandTolBps de la señal (el precio que se escapa es el de TxFlow; si ya se fue, no se ejecuta,
// no cuesta nada y no cuenta como fallo). Una apertura o un cierre 'banda' sin ejecutar se reintenta en la siguiente señal. El límite
// puede llenar solo una parte (TxFlow es fino: 0,456 de 2 XAU el 2026-11-07): mientras la señal siga en ese lado, el ciclo se completa. El tope de
// pérdida y «Parar» cierran sin límite. Ignora targetPct, el filtro de valor esperado y la pata maker.
//
// Tope de pérdida robusto (medido el 2026-11-10 13:30 UTC: una noticia dejó el libro de RISEx 145 pb de ancho unos segundos, UNA fila
// dio -1,28 % y el ciclo se cerró a mercado sin límite; 30 s después el libro era normal y la pérdida real fue de 5,55 USD, no de 19,14).
// El tope solo cuenta muestras VÁLIDAS (dato fresco, libro de ancho <= lossMaxWidthBps, sin pausa por volatilidad), exige que la pérdida
// se mantenga lossConfirmS segundos seguidos y cierra con límite de TxFlow (lossTolBps) durante lossLimitS; después, sin límite: cerrar
// siempre gana. «Parar», max_horas y apertura_incompleta cierran sin límite como siempre.
// Paper de bandas (siempre activo, sin órdenes, aunque la regla real sea otra o la estrategia esté parada): por cada semiancho de
// bandPaperHalves y por modo ('sym' = simétrico con vuelta, 'fund' = sesgado por funding) una instancia virtual sigue las filas en vivo con
// las mismas guardas que la regla real (fila para el tamaño, centro, libro estrecho, datos frescos, sin pausa por volatilidad, libro de RISEx
// por WebSocket), sin filtro de coste ni margen ni tope diario, y 30 s de descanso tras entrar. Ejecución realista: la pata de TxFlow se valora
// con la fila de la señal y la de RISEx con la primera fila posterior con ts >= señal + bandPaperLatencyMs (los dos a taker). Los ciclos se
// guardan en spread_cycles (mode 'paper', rule 'bands-sym' | 'bands-fund', targetPct = semiancho) y el estado en 'spread-paper-bands:<ACTIVO>'.
// Sesgo de funding (cfg.bandFundingBias, apagado por defecto): con UNA dirección «financiada» (su coste neto <= -bandFundingMinApr APR %,
// con la media de 24 h guardada y, si no hay serie, la lectura instantánea) solo se entra en ella con bandHalfBps; entrar en la contraria exige
// bandUnfundedHalfBps (0 = nunca). Al tocar la banda contraria SIEMPRE se cierra por banda; la vuelta solo si cumple la condición de entrada.
// Pausa por volatilidad (volPause*): con el libro muy ancho, o el precio medio saltando más de volPauseMoveBps en <= 5 s, no se abre,
// no se completa ni se cierra/gira por banda durante volPauseS segundos, y las muestras de ese rato no valen para el tope. «Parar»,
// max_horas y los reintentos de un cierre ya en curso siguen funcionando.

import { randomUUID } from 'node:crypto';
import { roundSize } from '../assets.js';
import { ExecutorRefused } from '../executor.js';
import { todaysNetUsd } from './daily.js';
import { createSeriesWindow } from './series-window.js';
import { CARRY_DEFAULTS, DEFAULT_BAND_PAPER_HALVES, DEFAULT_BAND_PAPER_LATENCY_MS, DEFAULT_FEES_BPS, DEFAULT_PAPER_TARGETS, SPREAD_DEFAULTS } from '../config.js';

export const OWNER_PREFIX = 'bot:spread-';
export const ownerOf = (asset) => `${OWNER_PREFIX}${asset}`;

const HOUR_MS = 3600 * 1000;
const WINDOW_MS = 24 * HOUR_MS;
const VIEW_REFRESH_MS = 30_000;
const DAY_MS = 86_400_000;
const FRESH_ROW_MS = 10_000; // el último spread grabado no puede ser más viejo
const MIN_SAMPLES_PER_HOUR = 360; // cobertura mínima (1 muestra cada 10 s de media): un colector con huecos no vale
const OPEN_COOLDOWN_MS = 60_000;
const CLOSE_RETRY_MS = 15_000;
// el ejecutor no cierra porque la cuenta no tiene lo que el bot cuenta (activo en pausa, aviso rojo): reintentar cada 15 s no
// arregla nada; se vuelve a mirar cada tanto por si el operador ya corrigió la contabilidad
const MISMATCH_RETRY_MS = 5 * 60_000;
const REST_BOOK_ALERT_MS = 5 * 60_000; // filas frescas pero con el libro de RISEx por REST este tiempo seguido: aviso al operador
const STALE_GRACE_MS = 30_000; // datos sin frescura este tiempo seguido antes de avisar (el arranque no cuenta)
const MAX_OPEN_FAILURES = 3;
const MARGIN_SAFETY = 1.5; // margen libre exigido = margen inicial teórico × 1,5
const ACCOUNT_CACHE_MS = 10_000;
const HIST_BINS = 40;
const SPARK_POINTS = 120;
const SPARK_MS = 2 * HOUR_MS;
const EPS = 1e-9;
const YEAR_MS = 365 * 24 * HOUR_MS;
const FUNDING_TTL_MS = 60_000;
const FUNDING_RETRY_MS = 15_000;
const BAND_REFRESH_MS = 300_000; // el centro de las bandas se recalcula cada 5 min
const BAND_COOL_MS = 30_000; // tras abrir: el mismo descanso que en la simulación
const BAND_MISS_MS = 5_000; // tras una orden sin ejecutar
const BAND_PERSIST_GAP_MS = 3_000; // persistencia de la señal de banda: un hueco mayor entre dos comprobaciones reinicia el contador
const BAND_FUND_REFRESH_MS = 300_000; // el funding de las bandas (media de 24 h) se relee cada 5 min
const BP_STALE_MS = 30_000; // paper de bandas: pasado este tiempo desde el vencimiento, la pata pendiente se valora con la siguiente fila fresca
const BP_MAX_GAP_MS = 60_000; // paper de bandas: un hueco mayor entre ticks no cuenta como tiempo observado
const BP_PERSIST_MS = 60_000;
const BP_MODES = ['sym', 'fund'];

export const DIRECTIONS = ['buyRisex', 'sellRisex'];
const OPPOSITE = { buyRisex: 'sellRisex', sellRisex: 'buyRisex' };
const KEY_OF = { buyRisex: 'buyRisexPct', sellRisex: 'sellRisexPct' };
const SERIES_OF = { buyRisex: 'buy', sellRisex: 'sell' };

export class SpreadError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.name = 'SpreadError';
    this.code = code;
    this.status = status;
  }
}

// ---------- funciones puras ----------

/** Percentil p (0-100) de una serie ORDENADA, con interpolación lineal. NaN si está vacía. */
export function percentile(sorted, p) {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const idx = Math.min(Math.max(p, 0), 100) / 100 * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Comisiones de ida y vuelta en % del nocional de una pata, según el modo del ciclo:
 *  - 'taker' (por defecto): 2·(taker RISEx + taker TxFlow);
 *  - 'maker': 2·(maker RISEx + taker TxFlow): la pata de RISEx va post-only y TxFlow siempre cubre a taker.
 */
export const roundTripFeesPct = (fees = DEFAULT_FEES_BPS, mode = 'taker') => {
  const f = { ...DEFAULT_FEES_BPS, ...fees };
  return 2 * ((mode === 'maker' ? f.risexMakerBps : f.risexTakerBps) + f.txflowTakerBps) / 100;
};
/** Modo de comisiones de un ciclo: maker solo si la estrategia lo pide Y el motor lo tiene activado (FS_MAKER_ENABLED). */
export const feeModeOf = (cfg, makerOn) => (cfg.useMaker && makerOn ? 'maker' : 'taker');

/** Spread con el que se cierra un ciclo de esa dirección (el del lado contrario), de una fila del colector. */
export const closeSpreadOf = (direction, row) => row[KEY_OF[OPPOSITE[direction]]];

/** PnL capturado por unidad, en % del precio medio: spread de entrada + spread de cierre del lado contrario. */
export const capturedPp = (direction, entrySpread, row) => entrySpread + closeSpreadOf(direction, row);

/**
 * Cifras reales de un ciclo a partir de sus fills (qty firmada, px, fee en USD). Entrada = fills que abren exposición
 * (compra en RISEx / venta en TxFlow para 'buyRisex'; al revés para 'sellRisex'), salida = los que la reducen.
 * Spreads con los precios medios ponderados por venue y lado; pnlUsd = flujo de caja − comisiones (solo si el ciclo
 * quedó plano en ambos venues: lo que quede por debajo de `dust` en cada venue se valora a su precio medio de salida).
 * null si falta alguna de las cuatro patas (p. ej. ciclo sin cierre).
 */
export function realFromFills(direction, fills, dust = 1e-9) {
  const longRx = direction === 'buyRisex';
  const g = () => ({ q: 0, v: 0 });
  const acc = { risex: { in: g(), out: g() }, txflow: { in: g(), out: g() } };
  const net = { risex: 0, txflow: 0 };
  let fees = 0;
  let cash = 0;
  for (const f of fills) {
    if (!acc[f.venue]) continue;
    const entry = f.venue === 'risex' ? (f.qty > 0) === longRx : (f.qty > 0) !== longRx;
    const slot = acc[f.venue][entry ? 'in' : 'out'];
    slot.q += Math.abs(f.qty);
    slot.v += Math.abs(f.qty) * f.px;
    net[f.venue] += f.qty;
    fees += f.fee;
    cash -= f.qty * f.px;
  }
  const avg = (x) => (x.q > 1e-12 ? x.v / x.q : null);
  const rxIn = avg(acc.risex.in); const txIn = avg(acc.txflow.in);
  const rxOut = avg(acc.risex.out); const txOut = avg(acc.txflow.out);
  if ([rxIn, txIn, rxOut, txOut].some((x) => x == null || !(x > 0))) return null;
  const mid = (rxIn + txIn + rxOut + txOut) / 4;
  const entrySpread = (longRx ? txIn - rxIn : rxIn - txIn) / mid * 100;
  const exitSpread = (longRx ? rxOut - txOut : txOut - rxOut) / mid * 100;
  const size = acc.risex.in.q;
  const feesPct = fees / (size * mid) * 100;
  const captured = entrySpread + exitSpread;
  const flat = Math.abs(net.risex) < dust && Math.abs(net.txflow) < dust;
  const rest = net.risex * rxOut + net.txflow * txOut; // el polvo que queda (o que vino de otro ciclo), al precio de salida
  return {
    entrySpread: clean(entrySpread), exitSpread: clean(exitSpread), capturedPp: clean(captured),
    feesUsd: clean(fees), feesPct: clean(feesPct), recoveredPct: feesPct > 0 ? clean(captured / feesPct * 100) : null,
    pnlUsd: flat ? clean(cash - fees + rest) : null,
  };
}

/** APR % de un funding { rate (fracción por intervalo), intervalMs }. */
/** Bandas: diferencia de precios medios RISEx − TxFlow en USD. */
export const midGapUsd = (r) => (r.risexBid + r.risexAsk) / 2 - (r.txflowBid + r.txflowAsk) / 2;
/** Bandas: coste de cruzar los dos libros en USD (suma de las horquillas). */
export const bookWidthUsd = (r) => r.risexAsk - r.risexBid + r.txflowAsk - r.txflowBid;
/** Bandas: mediana de la diferencia de precios de esas filas; NaN sin filas. */
export const BAND_MIN_COVERAGE = 0.5; // fracción de la ventana de la mediana que tiene que estar recogida para operar con bandas
const medianOf = (values) => {
  const s = Float64Array.from(values).sort();
  return s.length ? s[s.length >> 1] : NaN;
};
export function bandCenter(rows) {
  const s = Float64Array.from(rows, midGapUsd).sort();
  return s.length ? s[s.length >> 1] : NaN;
}
/** Bandas: precio medio de los dos libros, para pasar puntos básicos a USD. */
const bookMid = (r) => (r.risexBid + r.risexAsk + r.txflowBid + r.txflowAsk) / 4;
const bpsToUsd = (bps, r) => bps * bookMid(r) / 1e4;
/** Bandas: ¿el libro es demasiado ancho para operar? A taker cuenta la suma de los dos libros (se cruzan los dos). Con la pata de RISEx
 *  maker su horquilla no se paga: cada libro por separado debe caber en bandMaxWidthBps (el de RISEx sigue acotado porque un libro
 *  ancho da un medio poco fiable). XAG (tick de TxFlow = 2 pb) no pasaba la suma casi nunca: 1 intento en 3 días con 121 señales. */
export const bookTooWide = (row, { bandMaxWidthBps }, { maker = false } = {}) => (maker
  ? Math.max(row.risexAsk - row.risexBid, row.txflowAsk - row.txflowBid) > bpsToUsd(bandMaxWidthBps, row)
  : bookWidthUsd(row) > bpsToUsd(bandMaxWidthBps, row));
/** Bandas: dirección que pide la fila ('buyRisex' | 'sellRisex') o null. */
export function bandSignal(row, center, cfg, opts = {}) {
  if (!Number.isFinite(center) || bookTooWide(row, cfg, opts)) return null;
  const gap = midGapUsd(row);
  const half = bpsToUsd(cfg.bandHalfBps, row);
  if (gap <= center - half) return 'buyRisex';
  if (gap >= center + half) return 'sellRisex';
  return null;
}
/**
 * Bandas: dirección de ENTRADA que pide la fila. Sin sesgo (bias null) es bandSignal. Con sesgo { funded, unfundedHalfBps }: la dirección
 * financiada entra con cfg.bandHalfBps y la otra con unfundedHalfBps (0 = nunca entra en ella).
 */
export function bandEntrySignal(row, center, cfg, bias = null, opts = {}) {
  if (!Number.isFinite(center) || bookTooWide(row, cfg, opts)) return null;
  const gap = midGapUsd(row);
  const halfBps = (dir) => (!bias || dir === bias.funded ? cfg.bandHalfBps : bias.unfundedHalfBps);
  const allowed = (dir) => !bias || dir === bias.funded || bias.unfundedHalfBps > 0;
  if (allowed('buyRisex') && gap <= center - bpsToUsd(halfBps('buyRisex'), row)) return 'buyRisex';
  if (allowed('sellRisex') && gap >= center + bpsToUsd(halfBps('sellRisex'), row)) return 'sellRisex';
  return null;
}
/** Peor precio aceptable en TxFlow al entrar en esa dirección (al cerrar un ciclo, la dirección contraria). Con una fila
 *  de sizedRow parte del peor nivel que hace falta para el tamaño, no del precio medio. */
export const firstLegLimit = (direction, row, tolBps) => (direction === 'buyRisex'
  ? (row.txflowBidWorst ?? row.txflowBid) - bpsToUsd(tolBps, row)
  : (row.txflowAskWorst ?? row.txflowAsk) + bpsToUsd(tolBps, row));

// Recorre un lado del libro (mejor primero) para `size`: precio medio, peor nivel usado y si no llegó (lo que falta se valora
// al último nivel visto, a la baja en lo optimista). null si el lado no tiene niveles.
function walk(levels, size) {
  if (!Array.isArray(levels) || !levels.length) return null;
  let left = size;
  let cost = 0;
  let worst = levels[0].px;
  for (const { px, sz } of levels) {
    if (!(px > 0) || !(sz > 0)) continue;
    const take = Math.min(left, sz);
    cost += take * px;
    left -= take;
    worst = px;
    if (left <= 1e-12) break;
  }
  if (left > 1e-12) cost += left * worst;
  return { avg: cost / size, worst, short: left > 1e-12 };
}
/**
 * Bandas: la fila del colector con los precios que de verdad paga una orden de `size` (precio medio recorriendo los niveles)
 * en vez del mejor nivel. En XAU los primeros niveles de TxFlow suelen ser polvo (0,001-0,007, medido 2026-11-09) y la señal
 * saltaba con precios en los que no cabía la orden: cierres partidos y aperturas en 7 trozos. Sin profundidad del mismo tick,
 * la fila tal cual. txflowBidWorst / txflowAskWorst = el peor nivel necesario (para el límite de la orden).
 */
export function sizedRow(row, depth, size) {
  if (!row || !depth || depth.ts !== row.ts || !(size > 0)) return row;
  const rb = walk(depth.risex?.bids, size);
  const ra = walk(depth.risex?.asks, size);
  const tb = walk(depth.txflow?.bids, size);
  const ta = walk(depth.txflow?.asks, size);
  if (!rb || !ra || !tb || !ta) return row;
  const out = {
    ...row, risexBid: rb.avg, risexAsk: ra.avg, txflowBid: tb.avg, txflowAsk: ta.avg,
    txflowBidWorst: tb.worst, txflowAskWorst: ta.worst, depthShort: [rb, ra, tb, ta].some((x) => x.short), sizedFor: size,
  };
  const mid = bookMid(out);
  out.buyRisexPct = (out.txflowBid - out.risexAsk) / mid * 100;
  out.sellRisexPct = (out.risexBid - out.txflowAsk) / mid * 100;
  return out;
}
/** Bandas: lo que enseña la mini app. */
export function bandInfo(row, center, cfg) {
  const half = row ? bpsToUsd(cfg.bandHalfBps, row) : NaN;
  return { center, low: center - half, high: center + half, gap: row ? midGapUsd(row) : null, widthBps: row ? bookWidthUsd(row) / bookMid(row) * 1e4 : null };
}

// Expected round trip in bps of notional: entry at the current executable spread, exit at the opposite band with today's
// width, minus the four taker fees. Negative = expected cost. The TxFlow tolerance is a worst case, not an expectation,
// so it is not subtracted; the strategy opens while this is >= -bandMaxCostBps.
// maker: la pata de RISEx no cruza su libro (orden en reposo), así que entra y sale a su precio medio (sin contar lo que gana dentro
// de la horquilla); solo se cruza TxFlow. A taker se cobraba la horquilla de RISEx dos veces a una orden que no la paga.
export function bandExpectedNetBps(direction, row, center, cfg, roundTripFeesPct, { maker = false } = {}) {
  if (!row || !Number.isFinite(center)) return null;
  const mid = bookMid(row);
  if (!(mid > 0)) return null;
  const centerBps = center / mid * 1e4;
  const widthBps = (maker ? row.txflowAsk - row.txflowBid : bookWidthUsd(row)) / mid * 1e4;
  const risexMid = (row.risexBid + row.risexAsk) / 2;
  const rBuy = maker ? risexMid : row.risexAsk, rSell = maker ? risexMid : row.risexBid;
  const entryBps = (direction === 'buyRisex' ? row.txflowBid - rBuy : rSell - row.txflowAsk) / mid * 1e4;
  const exitBps = (direction === 'buyRisex' ? centerBps : -centerBps) + cfg.bandHalfBps - widthBps / 2;
  return entryBps + exitBps - roundTripFeesPct * 100;
}

/**
 * Spread de entrada (pp) de un ciclo con los precios medios de los fills que ABRIERON exposición (los de cierre parcial no
 * cuentan); fills { venue, qty firmada, px }. null si falta uno de los dos venues.
 */
export function entrySpreadFromFills(direction, fills) {
  const longRx = direction === 'buyRisex';
  const acc = { risex: { q: 0, v: 0 }, txflow: { q: 0, v: 0 } };
  for (const f of fills) {
    if (!acc[f.venue] || !(f.px > 0)) continue;
    const opens = f.venue === 'risex' ? (f.qty > 0) === longRx : (f.qty > 0) !== longRx;
    if (!opens) continue;
    const a = acc[f.venue];
    acc[f.venue] = { q: a.q + Math.abs(f.qty), v: a.v + Math.abs(f.qty) * f.px };
  }
  if (!(acc.risex.q > 1e-12) || !(acc.txflow.q > 1e-12)) return null;
  const rx = acc.risex.v / acc.risex.q;
  const tx = acc.txflow.v / acc.txflow.q;
  return (longRx ? tx - rx : rx - tx) / ((rx + tx) / 2) * 100;
}

/**
 * Neto en pb del nocional de cerrar AHORA a taker un ciclo de esa dirección: spread de entrada (pp) + spread de cierre
 * cruzando los dos libros de la fila − comisiones de ida y vuelta del ciclo (pp) − tolerancia de TxFlow (pb, el peor caso del
 * límite). Los precios salen de bid/ask de la fila (con sizedRow, los del tamaño del ciclo).
 */
export function takerCloseNetBps(direction, entrySpreadPct, row, feesPct, tolBps) {
  const mid = bookMid(row);
  const closePct = (direction === 'buyRisex' ? row.risexBid - row.txflowAsk : row.txflowBid - row.risexAsk) / mid * 100;
  return (entrySpreadPct + closePct - feesPct) * 100 - tolBps;
}

export const fundingApr = (f) => f.rate / f.intervalMs * YEAR_MS * 100;
/** Coste anualizado (APR %, positivo = lo pagamos) del par en esa dirección: largo paga, corto cobra. */
export const netFundingApr = (direction, risex, txflow) => (direction === 'buyRisex' ? fundingApr(risex) - fundingApr(txflow) : fundingApr(txflow) - fundingApr(risex));

const midOf = (row) => (row.risexBid + row.risexAsk + row.txflowBid + row.txflowAsk) / 4;
const clean = (x) => Number(x.toFixed(10));
const num = (x) => (Number.isFinite(x) ? x : null);

/** Vista de las últimas 24 h de un activo: series ordenadas para los percentiles, histograma y mini serie. */
export function buildView(rows, now) {
  const n = rows.length;
  const ts = new Float64Array(n);
  const buy = new Float64Array(n);
  const sell = new Float64Array(n);
  rows.forEach((r, i) => { ts[i] = r.ts; buy[i] = r.buyRisexPct; sell[i] = r.sellRisexPct; });
  return viewFromSeries({ n, ts, buy, sell, sortedBuy: Float64Array.from(buy).sort(), sortedSell: Float64Array.from(sell).sort() }, now);
}

/** La vista de una ventana en memoria (series-window.js): idéntica a buildView sobre las mismas filas. */
export function viewFromWindow(win, now) {
  const s = win.snapshot();
  return viewFromSeries({ n: s.n, ts: s.ts, buy: s.cols[0], sell: s.cols[1], sortedBuy: s.sorted[0], sortedSell: s.sorted[1] }, now);
}

/** La vista a partir de las series ya ordenadas (la misma para la reconstrucción completa y para la ventana incremental). */
function viewFromSeries({ n, ts, buy, sell, sortedBuy, sortedSell }, now) {
  const sorted = { buy: sortedBuy, sell: sortedSell };
  const spanMs = n > 1 ? ts[n - 1] - ts[0] : 0;
  const histogram = (name) => {
    const s = sorted[name];
    if (!s.length) return null;
    const lo = percentile(s, 0.5);
    const hi = percentile(s, 99.5);
    const width = hi > lo ? (hi - lo) / HIST_BINS : 1;
    const counts = new Array(HIST_BINS).fill(0);
    for (const v of s) counts[Math.min(HIST_BINS - 1, Math.max(0, Math.floor((v - lo) / width)))] += 1;
    return { lo: clean(lo), hi: clean(lo + width * HIST_BINS), counts };
  };
  return {
    at: now, n, spanMs,
    threshold: (name, p) => percentile(sorted[name], p),
    /** datos suficientes: cobertura temporal y densidad de muestras */
    enough: (minHours) => spanMs >= minHours * HOUR_MS && n >= minHours * MIN_SAMPLES_PER_HOUR,
    histogram,
    spark() {
      const from = now - SPARK_MS;
      let i0 = 0;
      while (i0 < n && ts[i0] < from) i0++;
      const m = n - i0;
      const stride = Math.max(1, Math.ceil(m / SPARK_POINTS));
      const out = [];
      for (let i = i0; i < n; i += stride) out.push({ ts: ts[i], buy: clean(buy[i]), sell: clean(sell[i]) });
      return out;
    },
  };
}

/**
 * Spread de entrada con la pata de RISEx a precio MAKER (la orden post-only se une a su lado del libro): comprar en RISEx al
 * BID / vender en RISEx al ASK; TxFlow sigue a taker (vende al bid / compra al ask). Mejora el spread taker en medio spread de RISEx.
 */
export function makerEntrySpread(direction, row) {
  const mid = midOf(row);
  return direction === 'buyRisex' ? (row.txflowBid - row.risexBid) / mid * 100 : (row.risexAsk - row.txflowAsk) / mid * 100;
}

/**
 * Filtro de valor esperado: entra en la dirección D solo si  spread_entrada(D) + percentil Q del spread de SALIDA de las últimas
 * 24 h  >=  objetivo% × comisiones efectivas del ciclo. `maker`: el spread de entrada usa el precio maker de RISEx (no el taker).
 * El spread de salida de una entrada buyRisex es la serie sellRisex (y al revés).
 */
export function evCheck(view, last, direction, { feesPct, maker, targetPct, percentile }) {
  const entry = maker ? makerEntrySpread(direction, last) : last[KEY_OF[direction]];
  const exitP = view.threshold(SERIES_OF[OPPOSITE[direction]], percentile);
  const expected = entry + exitP;
  const required = targetPct * feesPct / 100;
  return { entry, exitP, expected, required, ok: Number.isFinite(expected) && expected >= required - EPS };
}

/** Mejor entrada posible ahora (la de mayor margen sobre su umbral), o null. nextSide limita la dirección. */
export function decideEntry(view, last, cfg, nextSide, accept = null, ev = null) {
  const found = [];
  for (const dir of DIRECTIONS) {
    if (nextSide && nextSide !== dir) continue;
    if (accept && !accept(dir)) continue;
    const thr = view.threshold(SERIES_OF[dir], cfg.percentile);
    const v = last[KEY_OF[dir]];
    if (!(Number.isFinite(v) && Number.isFinite(thr) && v >= thr)) continue; // la zona de percentil siempre es condición
    if (ev && !evCheck(view, last, dir, ev).ok) continue; // y, con el filtro, también el valor esperado
    found.push({ direction: dir, spread: v, threshold: thr, excess: v - thr });
  }
  found.sort((a, b) => b.excess - a.excess);
  return found[0] ?? null;
}

/** Suma de las dos horquillas en pb del precio medio de los cuatro precios (NaN si la fila no trae precios). */
export const bookWidthBps = (row) => bookWidthUsd(row) / bookMid(row) * 1e4;
/** ¿El ciclo está por debajo del tope de pérdida con esta fila? (spread capturado − comisiones <= −maxLossPct) */
export const lossBreached = (cycle, last, cfg, feesPct) => capturedPp(cycle.direction, cycle.entrySpread, last) - feesPct <= -cfg.maxLossPct + EPS;

/**
 * Evalúa un ciclo abierto (real o virtual) contra la última fila. Devuelve la razón de cierre o null.
 * lossOk: quien llama decide si el tope de pérdida puede disparar (muestra válida y pérdida confirmada); por defecto sí.
 */
export function exitReason({ cycle, last, cfg, targetPct, feesPct, now, hasData, lossOk = true }) {
  if (hasData) {
    const cap = capturedPp(cycle.direction, cycle.entrySpread, last);
    if (cap >= targetPct * feesPct / 100 - EPS) return 'objetivo';
    if (lossOk && lossBreached(cycle, last, cfg, feesPct)) return 'tope_perdida';
  }
  if (cfg.closeOnMaxHours && now - cycle.entryTs >= cfg.maxCycleHours * HOUR_MS) return 'max_horas';
  return null;
}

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

/** Valida y normaliza un cambio parcial de configuración (sin comprobar el mercado). */
export function checkCfgPatch(patch) {
  const out = {};
  if (patch.size !== undefined) out.size = inRange(patch.size, 'size', 0, 1e9);
  if (patch.targetPct !== undefined) out.targetPct = inRange(patch.targetPct, 'targetPct', 0, 1000);
  if (patch.percentile !== undefined) out.percentile = inRange(patch.percentile, 'percentile', 50, 99.9, { loOpen: false });
  if (patch.minHours !== undefined) out.minHours = inRange(patch.minHours, 'minHours', 0, 24);
  if (patch.maxCycleHours !== undefined) out.maxCycleHours = inRange(patch.maxCycleHours, 'maxCycleHours', 0, 720);
  if (patch.maxLossPct !== undefined) out.maxLossPct = inRange(patch.maxLossPct, 'maxLossPct', 0, 50);
  if (patch.maxAdverseFundingApr !== undefined) out.maxAdverseFundingApr = inRange(patch.maxAdverseFundingApr, 'maxAdverseFundingApr', 0, 1e6);
  if (patch.slippageAlertBps !== undefined) out.slippageAlertBps = inRange(patch.slippageAlertBps, 'slippageAlertBps', 0, 10000);
  if (patch.maxDailyCostUsd !== undefined) out.maxDailyCostUsd = inRange(patch.maxDailyCostUsd, 'maxDailyCostUsd', 0, 1e9);
  if (patch.evPercentile !== undefined) out.evPercentile = inRange(patch.evPercentile, 'evPercentile', 0, 99.9);
  if (patch.evFilter !== undefined) {
    if (typeof patch.evFilter !== 'boolean') throw new SpreadError('bad_evFilter', 'evFilter debe ser true o false');
    out.evFilter = patch.evFilter;
  }
  if (patch.useMaker !== undefined) {
    if (typeof patch.useMaker !== 'boolean') throw new SpreadError('bad_useMaker', 'useMaker debe ser true o false');
    out.useMaker = patch.useMaker;
  }
  if (patch.rule !== undefined) {
    if (patch.rule !== 'percentile' && patch.rule !== 'bands') throw new SpreadError('bad_rule', 'rule debe ser percentile o bands');
    out.rule = patch.rule;
  }
  if (patch.bandWindowH !== undefined) out.bandWindowH = inRange(patch.bandWindowH, 'bandWindowH', 0, 24);
  if (patch.bandHalfBps !== undefined) out.bandHalfBps = inRange(patch.bandHalfBps, 'bandHalfBps', 0, 1000);
  if (patch.bandMaxWidthBps !== undefined) out.bandMaxWidthBps = inRange(patch.bandMaxWidthBps, 'bandMaxWidthBps', 0, 1000);
  if (patch.bandTolBps !== undefined) out.bandTolBps = inRange(patch.bandTolBps, 'bandTolBps', 0, 1000);
  if (patch.bandPersistS !== undefined) out.bandPersistS = inRange(patch.bandPersistS, 'bandPersistS', 0, 60, { loOpen: false });
  if (patch.bandMaxCostBps !== undefined) out.bandMaxCostBps = inRange(patch.bandMaxCostBps, 'bandMaxCostBps', 0, 100, { loOpen: false });
  if (patch.bandFundingBias !== undefined) {
    if (typeof patch.bandFundingBias !== 'boolean') throw new SpreadError('bad_bandFundingBias', 'bandFundingBias debe ser true o false');
    out.bandFundingBias = patch.bandFundingBias;
  }
  if (patch.bandFundingMinApr !== undefined) out.bandFundingMinApr = inRange(patch.bandFundingMinApr, 'bandFundingMinApr', 0, 1000, { loOpen: false });
  if (patch.bandUnfundedHalfBps !== undefined) out.bandUnfundedHalfBps = inRange(patch.bandUnfundedHalfBps, 'bandUnfundedHalfBps', 0, 1000, { loOpen: false });
  if (patch.lossConfirmS !== undefined) out.lossConfirmS = inRange(patch.lossConfirmS, 'lossConfirmS', 0, 3600, { loOpen: false });
  if (patch.lossMaxWidthBps !== undefined) out.lossMaxWidthBps = inRange(patch.lossMaxWidthBps, 'lossMaxWidthBps', 0, 1000);
  if (patch.lossTolBps !== undefined) out.lossTolBps = inRange(patch.lossTolBps, 'lossTolBps', 0, 1000);
  if (patch.lossLimitS !== undefined) out.lossLimitS = inRange(patch.lossLimitS, 'lossLimitS', 0, 86400, { loOpen: false });
  if (patch.volPauseWidthBps !== undefined) out.volPauseWidthBps = inRange(patch.volPauseWidthBps, 'volPauseWidthBps', 0, 10000);
  if (patch.volPauseMoveBps !== undefined) out.volPauseMoveBps = inRange(patch.volPauseMoveBps, 'volPauseMoveBps', 0, 10000);
  if (patch.volPauseS !== undefined) out.volPauseS = inRange(patch.volPauseS, 'volPauseS', 0, 3600, { loOpen: false });
  if (patch.closeOnMaxHours !== undefined) {
    if (typeof patch.closeOnMaxHours !== 'boolean') throw new SpreadError('bad_closeOnMaxHours', 'closeOnMaxHours debe ser true o false');
    out.closeOnMaxHours = patch.closeOnMaxHours;
  }
  return out;
}

/**
 * deps: { store, executor, venues, registry, collector ({ fresh(asset) }), alert, clearAlert, limits ({ maxLegNotionalUsd }),
 *         getLeverage, isMaintenance, config ({ assets, defaults, fees, paperTargets }), now, log, viewRefreshMs }
 * Devuelve { tick, resume, status, cycles, paperTable, start, stop, configure, validate, onCloseAll, assets, has }.
 */
export function createSpreadArb({
  store, executor, venues, registry, collector, alert = () => {}, clearAlert = () => {}, limits = {}, otherActive = () => false,
  getLeverage = () => 10, isMaintenance = () => false, config = {}, now = Date.now, log = () => {}, fillSync = null, makerEnabled = () => false,
  requireRisexWs = () => false,
  viewRefreshMs = VIEW_REFRESH_MS, openCooldownMs = OPEN_COOLDOWN_MS, closeRetryMs = CLOSE_RETRY_MS, staleGraceMs = STALE_GRACE_MS,
  restBookAlertMs = REST_BOOK_ALERT_MS,
}) {
  const assetList = (config.assets ?? ['XAU']).filter((a) => {
    if (registry.get(a)) return true;
    log(`[spread] ${a} no existe en ambos venues; se ignora`);
    return false;
  });
  const defaults = { ...SPREAD_DEFAULTS, ...(config.defaults ?? {}) };
  const fees = { ...DEFAULT_FEES_BPS, ...(config.fees ?? {}) };
  const feesFor = (mode) => roundTripFeesPct(fees, mode);
  const paperFeesPct = feesFor('taker'); // el paper sigue a taker (no envía órdenes)
  const paperTargets = config.paperTargets ?? DEFAULT_PAPER_TARGETS;
  const safe = (fn) => { try { fn(); } catch { /* la fontanería de alertas no rompe el bucle */ } };
  const raise = (kind, key, text) => safe(() => alert(kind, key, text));

  // Cifras reales de un ciclo con los fills de las ops dadas: del venue si cubren lo que registró el ejecutor en CADA
  // venue (hasta medio paso), si no las del propio ejecutor. { real, source } o null si no hay cuatro patas.
  function computeReal(direction, opIds) {
    const exec = opIds.flatMap((id) => store.executorFillsOfOp(id));
    const venue = opIds.flatMap((id) => store.venueFillsOfOp(id)).map((f) => ({ venue: f.venue, qty: f.side === 'buy' ? f.qty : -f.qty, px: f.px, fee: f.fee }));
    const gross = (rows, v) => rows.filter((r) => r.venue === v).reduce((a, r) => a + Math.abs(r.qty), 0);
    const complete = venue.length > 0 && ['risex', 'txflow'].every((v) => {
      const asset = exec[0]?.asset;
      return asset && gross(venue, v) >= gross(exec, v) - stepOf(asset, v) / 2 + 1e-12;
    });
    const dust = dustOf(exec[0]?.asset);
    if (complete) {
      const real = realFromFills(direction, venue, dust);
      if (real) return { real, source: 'venue' };
    }
    const real = realFromFills(direction, exec, dust);
    return real ? { real, source: 'executor' } : null;
  }

  // ---- validación de tamaño ----
  const stepOf = (asset, venue) => {
    const m = registry.get(asset)[venue];
    return m.step ?? 10 ** -m.szDecimals;
  };
  // Polvo: lo que queda en una pata por debajo de lo operable (el mínimo de RISEx o 1,5 pasos del venue más grueso). Los venues tienen
  // pasos distintos (XAU: RISEx 0,0001, TxFlow 0,001) y un cierre puede dejar RISEx −0,0001 / TxFlow +0,001 que ninguna orden cierra.
  // Contarlo como posición dejaba el ciclo abierto para siempre (XAU, 25-nov → 3-dic-2026: sin registrar, sin vuelta, completando a
  // taker en la misma dirección y repitiendo cierres de polvo). Sin el mercado en el registro, el umbral de siempre.
  function dustOf(asset) {
    const m = asset ? registry.get(asset) : null;
    if (!m) return 1e-9;
    return Math.max(m.risex.minSize > 0 ? m.risex.minSize : 0, 1.5 * Math.max(stepOf(asset, 'risex'), stepOf(asset, 'txflow')));
  }
  /** Tamaño real que usará el ejecutor (redondeo al paso más grueso, ambos venues) o SpreadError. */
  function planSize(asset, size) {
    const m = registry.get(asset);
    const coarse = stepOf(asset, 'txflow') >= stepOf(asset, 'risex') ? 'txflow' : 'risex';
    const sizeA = roundSize(m.risex, roundSize(m[coarse], size, 'down'), 'down');
    if (!(sizeA > 0)) throw new SpreadError('bad_size', `tamaño ${size} por debajo del paso de ${coarse}`);
    if (m.risex.minSize > 0 && sizeA < m.risex.minSize - 1e-12) {
      throw new SpreadError('bad_size', `tamaño ${size} → ${sizeA} por debajo del mínimo de RISEx ${m.risex.minSize}`);
    }
    return sizeA;
  }
  function checkNotional(asset, sizeA, mid) {
    const cap = limits.maxLegNotionalUsd;
    if (cap > 0 && mid > 0 && sizeA * mid > cap) {
      throw new SpreadError('notional_cap', `${asset}: nocional ${(sizeA * mid).toFixed(2)} USD supera el tope de ${cap} USD por pata (FS_MAX_LEG_NOTIONAL_USD)`);
    }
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
    for (const v of ['risex', 'txflow']) {
      const free = await freeMargin(v);
      if (!(free >= need)) throw new SpreadError('no_margin', `margen libre insuficiente en ${v}: ${free.toFixed(2)} USD < ${need.toFixed(2)} USD necesarios`, 409);
    }
  }

  // ---- vista de mercado (compartida por la instancia real y el paper) ----
  const views = new Map();
  // Cada activo guarda su ventana de 24 h en memoria: el refresco pide solo las filas nuevas (antes releía y reordenaba 24 h cada 30 s,
  // ~0,2 s del bucle de eventos por par). La vista que sale es idéntica a buildView sobre la consulta completa.
  const loadAfterOf = (read, readAfter) => (ts) => (readAfter ? readAfter(ts) : read(ts + 1));
  function viewOf(asset) {
    const t = now();
    const hit = views.get(asset);
    if (hit && t - hit.at < viewRefreshMs) return hit.view;
    const win = hit?.win ?? createSeriesWindow({ windowMs: WINDOW_MS, columns: ['buyRisexPct', 'sellRisexPct'] });
    win.refresh(t, (from) => store.spreadSeriesSince(asset, from),
      loadAfterOf((from) => store.spreadSeriesSince(asset, from), store.spreadSeriesAfter && ((ts) => store.spreadSeriesAfter(asset, ts))));
    const view = viewFromWindow(win, t);
    views.set(asset, { at: t, view, win });
    return view;
  }
  function lastRow(asset) {
    const row = collector.latest?.(asset) ?? store.lastSpread(asset);
    if (!row || now() - row.ts > FRESH_ROW_MS) return { row, fresh: false };
    return { row, fresh: Boolean(collector.fresh(asset)) };
  }

  // ---- instancias ----
  const instances = new Map();
  const ticking = new Map(); // asset -> tick en curso
  for (const asset of assetList) instances.set(asset, createInstance(asset));
  const get = (asset) => {
    const inst = instances.get(asset);
    if (!inst) throw new SpreadError('bad_asset', `${asset} no tiene estrategia de spread`, 404);
    return inst;
  };

  function createInstance(asset) {
    const lock = createLock();
    const owner = ownerOf(asset);
    const key = `spread:${asset}`;
    const saved = store.getSetting(key, null) ?? {};
    const st = {
      enabled: Boolean(saved.enabled),
      cfg: { ...defaults, ...(saved.cfg ?? {}) },
      cycle: saved.cycle ?? null,
      nextSide: saved.nextSide ?? null,
    };
    const save = () => store.setSetting(key, st);
    const flags = { dailyAlertedDay: null, evBlocked: false, fundingBlocked: false, fundingAlerted: false, staleSince: null, staleAlerted: false, longAlerted: false, blocked: null, failures: 0, cooldownUntil: 0, lastMessage: null, lossSince: null, volPauseUntil: 0, prevFresh: null, restSince: null, restAlerted: false, bandSince: null };
    // plano = en cada venue, como mucho polvo (dustOf): un ciclo que solo deja polvo está cerrado y el polvo no bloquea abrir
    const isFlat = () => {
      const dust = dustOf(asset);
      return Math.abs(store.ownedQty('risex', asset, owner)) < dust && Math.abs(store.ownedQty('txflow', asset, owner)) < dust;
    };

    // ajustes del tope de pérdida y de la pausa: los ajustes guardados antes de existir la clave usan el defecto
    const cfgOf = (k) => st.cfg[k] ?? defaults[k];
    // ¿una fila vale como muestra para el tope de pérdida? (por su ancho de libro; sin precios, NaN, no se descarta)
    const narrowEnough = (row) => !(bookWidthBps(row) > cfgOf('lossMaxWidthBps'));

    // ---- bandas ----
    const bandsOn = () => st.cfg.rule === 'bands';
    const band = { at: -Infinity, center: NaN, win: null, winMs: 0 };
    function centerNow(t) {
      if (t - band.at >= BAND_REFRESH_MS) {
        const W = st.cfg.bandWindowH * HOUR_MS;
        // ventana en memoria (como la vista de 24 h): cada 5 min solo se piden las filas nuevas; si cambia la ventana configurada, se rehace
        if (!band.win || band.winMs !== W) { band.win = createSeriesWindow({ windowMs: W, columns: ['gap'] }); band.winMs = W; }
        band.win.refresh(t, (from) => store.midGapsSince(asset, from),
          (ts) => (store.midGapsAfter ? store.midGapsAfter(asset, ts) : store.midGapsSince(asset, ts + 1)));
        // hace falta historia de al menos la mitad de la ventana: si no, la "mediana" sería la de unos minutos y cualquier
        // movimiento parecería una banda (pasa al añadir un par nuevo, o tras días sin colector)
        const n = band.win.n;
        band.center = n && band.win.firstTs() <= t - W * BAND_MIN_COVERAGE ? band.win.sortedCol(0)[n >> 1] : NaN;
        band.at = t;
      }
      return band.center;
    }
    // con la pata maker de RISEx (bandas + useMaker + FS_MAKER_ENABLED) los filtros de ancho y de coste no cobran la horquilla de RISEx
    const makerLeg = () => bandsOn() && feeModeOf(st.cfg, makerEnabled()) === 'maker';
    const wantBand = (row, t) => bandSignal(row, centerNow(t), st.cfg, { maker: makerLeg() });
    // Persistencia de la señal de banda (apertura y cierre por banda de la estrategia real; no el tope de pérdida ni otros cierres):
    // la señal (`key`, p. ej. 'open:buyRisex') debe verse sin interrupción bandPersistS segundos antes de enviar la orden. Se reinicia con
    // bandReset() (la señal deja de cumplirse, cambia de dirección, datos no frescos, pausa, libro REST...) o si pasan > 3 s entre comprobaciones.
    const bandReset = () => { flags.bandSince = null; };
    function bandPersist(key, t) {
      const need = cfgOf('bandPersistS') * 1000;
      if (!(need > 0)) return true;
      const b = flags.bandSince;
      if (!b || b.key !== key || t - b.seen > BAND_PERSIST_GAP_MS) flags.bandSince = { key, ts: t, seen: t };
      else b.seen = t;
      const held = t - flags.bandSince.ts;
      if (held >= need) return true;
      flags.lastMessage = `señal de banda: esperando ${cfgOf('bandPersistS')} s de persistencia (${(held / 1000).toFixed(1)} s)`;
      return false;
    }

    // ---- funding (guarda de la entrada) ----
    const fund = { at: -Infinity, ok: false, risex: null, txflow: null, error: null };
    async function ensureFunding() {
      const t = now();
      if (t - fund.at < (fund.ok ? FUNDING_TTL_MS : FUNDING_RETRY_MS)) return;
      fund.at = t;
      const [rx, tx] = await Promise.allSettled(['risex', 'txflow'].map((v) => Promise.resolve().then(() => venues[v].funding(asset))));
      if (rx.status === 'fulfilled' && tx.status === 'fulfilled') {
        Object.assign(fund, { ok: true, risex: rx.value, txflow: tx.value, error: null });
      } else {
        const bad = rx.status === 'rejected' ? ['RISEx', rx.reason] : ['TxFlow', tx.reason];
        Object.assign(fund, { ok: false, error: `funding de ${bad[0]} no disponible: ${bad[1]?.message ?? bad[1]}` });
        if (rx.status === 'fulfilled') fund.risex = rx.value;
        if (tx.status === 'fulfilled') fund.txflow = tx.value;
      }
    }
    const costApr = (dir) => (fund.ok ? netFundingApr(dir, fund.risex, fund.txflow) : null);
    // la dirección solo se acepta con el funding leído y su coste neto dentro del límite
    const acceptFunding = (dir) => fund.ok && costApr(dir) <= st.cfg.maxAdverseFundingApr;
    const fundingView = () => ({
      asOf: fund.at === -Infinity ? null : fund.at, ok: fund.ok, error: fund.error,
      risex: fund.risex ? { rate: fund.risex.rate, aprPct: clean(fundingApr(fund.risex)), perHourPct: clean(fund.risex.rate / fund.risex.intervalMs * HOUR_MS * 100) } : null,
      txflow: fund.txflow ? { rate: fund.txflow.rate, aprPct: clean(fundingApr(fund.txflow)), perHourPct: clean(fund.txflow.rate / fund.txflow.intervalMs * HOUR_MS * 100) } : null,
      costAprPct: fund.ok ? { buyRisex: clean(costApr('buyRisex')), sellRisex: clean(costApr('sellRisex')) } : null,
      maxAdverseAprPct: st.cfg.maxAdverseFundingApr,
      blocked: flags.fundingBlocked,
    });

    // ---- funding de las bandas: dirección «financiada» ----
    // Media de 24 h de los dos venues guardada (como el carry; mínimo de muestras del carry); sin serie, la lectura instantánea de ensureFunding().
    // Se refresca como mucho cada 5 min. Sin ninguna de las dos, no hay dirección financiada.
    const bfund = { at: -Infinity, info: { direction: null, apr: null, source: null } };
    function fundedInfo() {
      const t = now();
      if (t - bfund.at < (bfund.info.source ? BAND_FUND_REFRESH_MS : FUNDING_RETRY_MS)) return bfund.info;
      bfund.at = t;
      let cost = null;
      let source = null;
      try {
        const per = ['risex', 'txflow'].map((v) => store.fundingAvg(asset, v, t - WINDOW_MS));
        if (per.every((p) => p && p.n >= CARRY_DEFAULTS.minSamples && Number.isFinite(p.apr))) {
          cost = { buyRisex: per[0].apr - per[1].apr, sellRisex: per[1].apr - per[0].apr };
          source = 'series';
        }
      } catch { /* sin serie: se prueba la lectura instantánea */ }
      if (!cost && fund.ok && fund.risex && fund.txflow) {
        cost = { buyRisex: netFundingApr('buyRisex', fund.risex, fund.txflow), sellRisex: netFundingApr('sellRisex', fund.risex, fund.txflow) };
        source = 'instant';
      }
      if (!cost) { bfund.info = { direction: null, apr: null, source: null }; return bfund.info; }
      const min = cfgOf('bandFundingMinApr');
      const funded = DIRECTIONS.filter((d) => cost[d] <= -min);
      bfund.info = { direction: funded.length === 1 ? funded[0] : null, apr: { buyRisex: clean(cost.buyRisex), sellRisex: clean(cost.sellRisex) }, source };
      return bfund.info;
    }
    const biasOn = () => bandsOn() && st.cfg.bandFundingBias === true;
    // sesgo vigente de la regla real: null si está apagado o ninguna dirección está financiada
    const biasOf = () => {
      if (!biasOn()) return null;
      const direction = fundedInfo().direction;
      return direction ? { funded: direction, unfundedHalfBps: cfgOf('bandUnfundedHalfBps') } : null;
    };
    const entryBand = (row, t) => bandEntrySignal(row, centerNow(t), st.cfg, biasOf(), { maker: makerLeg() });

    // ---- paper ----
    const paperKey = `spread-paper:${asset}`;
    const paperSaved = store.getSetting(paperKey, null) ?? {};
    const paper = { open: paperSaved.open ?? {}, nextSide: paperSaved.nextSide ?? {} };
    const savePaper = () => store.setSetting(paperKey, paper);

    // Dos reglas de entrada en paralelo, siempre: 'pctl' (solo la zona de percentil) y 'ev' (zona + filtro de valor esperado). Las claves de
    // 'pctl' son las de siempre (el objetivo); las de 'ev' llevan sufijo, así el estado guardado antes sigue valiendo.
    const PAPER_RULES = ['pctl', 'ev'];
    const pkey = (target, rule) => (rule === 'ev' ? `${target}:ev` : String(target));
    const evForPaper = (rule, target) => (rule === 'ev' ? { feesPct: paperFeesPct, maker: false, targetPct: target, percentile: st.cfg.evPercentile } : null);

    function paperTick(view, last, fresh, t) {
      let dirty = false;
      for (const rule of PAPER_RULES) {
        for (const target of paperTargets) {
          const k = pkey(target, rule);
          const cycle = paper.open[k];
          if (cycle) {
            const reason = exitReason({ cycle, last, cfg: st.cfg, targetPct: target, feesPct: paperFeesPct, now: t, hasData: fresh, lossOk: narrowEnough(last) });
            if (reason) {
              const exitSpread = fresh ? closeSpreadOf(cycle.direction, last) : null;
              recordCycle({ mode: 'paper', rule, targetPct: target, cycle, exitTs: t, exitSpread, reason, size: null, mid: null });
              delete paper.open[k];
              paper.nextSide[k] = OPPOSITE[cycle.direction];
              dirty = true;
            }
          } else if (fresh && view.enough(st.cfg.minHours)) {
            const dec = decideEntry(view, last, st.cfg, paper.nextSide[k] ?? null, acceptFunding, evForPaper(rule, target));
            if (dec) {
              paper.open[k] = { direction: dec.direction, entryTs: t, entrySpread: dec.spread };
              dirty = true;
            }
          }
        }
      }
      if (dirty) savePaper();
    }

    // ---- paper de bandas ----
    const bpKey = `spread-paper-bands:${asset}`;
    const bpSaved = store.getSetting(bpKey, null) ?? {};
    const bp = { since: bpSaved.since ?? null, lastTs: bpSaved.lastTs ?? null, v: bpSaved.v ?? {} };
    let bpSavedAt = 0;
    const bpHalves = [...new Set((config.bandPaperHalves ?? DEFAULT_BAND_PAPER_HALVES).filter((h) => Number.isFinite(h) && h > 0))];
    const bpLatencyMs = config.bandPaperLatencyMs ?? DEFAULT_BAND_PAPER_LATENCY_MS;
    const bpKeyOf = (mode, half) => `${mode}:${half}`;
    const bpInst = (mode, half) => (bp.v[bpKeyOf(mode, half)] ??= { pos: null, pending: null, cooldownUntil: 0, heldMs: { buyRisex: 0, sellRisex: 0 }, obsMs: 0 });
    // precios de taker: abrir un largo compra en RISEx y vende en TxFlow; cerrar un largo, al revés
    const rxPx = (dir, closing, row) => ((dir === 'buyRisex') !== closing ? row.risexAsk : row.risexBid);
    const txPx = (dir, closing, row) => ((dir === 'buyRisex') !== closing ? row.txflowBid : row.txflowAsk);

    function bandPaperCycle(mode, half, pos, txExitPx, rxExitPx, exitTs) {
      const longRx = pos.direction === 'buyRisex';
      const mid = (pos.rxPx + pos.txPx + rxExitPx + txExitPx) / 4;
      const entrySpread = clean((longRx ? pos.txPx - pos.rxPx : pos.rxPx - pos.txPx) / mid * 100);
      const exitSpread = clean((longRx ? rxExitPx - txExitPx : txExitPx - rxExitPx) / mid * 100);
      const captured = clean(entrySpread + exitSpread);
      store.insertCycle({
        asset, mode: 'paper', rule: `bands-${mode}`, targetPct: half, direction: pos.direction, entryTs: pos.entryTs, exitTs,
        entrySpread, exitSpread, capturedPp: captured, feesPct: paperFeesPct, recoveredPct: clean(captured / paperFeesPct * 100),
        durationS: Math.max(0, (exitTs - pos.entryTs) / 1000), reason: 'banda', size: null,
      });
    }

    function bandPaperTick(t) {
      if (!bpHalves.length) return;
      const { row: raw, fresh } = lastRow(asset);
      if (!raw) return;
      bp.since ??= t;
      const dt = fresh && bp.lastTs != null && t - bp.lastTs <= BP_MAX_GAP_MS ? Math.max(0, t - bp.lastTs) : 0;
      bp.lastTs = t;
      let dirty = false;
      const row = fresh ? sizedRow(raw, collector.depth?.(asset), st.cfg.size) : null;
      const signalsOk = fresh && t >= flags.volPauseUntil && !restBook(raw);
      const center = signalsOk ? centerNow(t) : NaN;
      const funded = signalsOk ? fundedInfo().direction : null;
      // diagnóstico (se guarda con el estado, cada minuto): qué apaga las señales del paper y cuánto se desvía la fila del centro
      try {
        const mid = row ? bookMid(row) : NaN;
        bp.diag = {
          t, fresh: Boolean(fresh), volPaused: t < flags.volPauseUntil, restBook: Boolean(restBook(raw)), risexWs: raw?.risexWs ?? null,
          centerOk: Number.isFinite(center), sized: row?.sizedFor != null, depthShort: Boolean(row?.depthShort),
          devBps: row && Number.isFinite(center) ? clean((midGapUsd(row) - center) / mid * 1e4) : null,
          widthBps: row ? clean(bookWidthUsd(row) / mid * 1e4) : null, maxWidthBps: st.cfg.bandMaxWidthBps ?? null,
        };
      } catch { /* solo informa */ }
      for (const mode of BP_MODES) {
        for (const half of bpHalves) {
          const v = bpInst(mode, half);
          const held = v.pos?.direction ?? v.pending?.close?.pos.direction ?? v.pending?.open?.direction ?? null;
          v.obsMs += dt;
          if (held) v.heldMs[held] += dt;
          if (!fresh) continue;
          if (v.pending) {
            const p = v.pending;
            if (!(row.ts >= p.dueTs || t - p.dueTs > BP_STALE_MS)) continue;
            if (p.close) bandPaperCycle(mode, half, p.close.pos, p.close.txPx, rxPx(p.close.pos.direction, true, row), row.ts);
            if (p.open) v.pos = { direction: p.open.direction, entryTs: p.signalTs, txPx: p.open.txPx, rxPx: rxPx(p.open.direction, false, row) };
            v.pending = null;
            dirty = true;
            continue;
          }
          if (!signalsOk || t < v.cooldownUntil) continue;
          const cfgH = { ...st.cfg, bandHalfBps: half };
          const bias = mode === 'fund' && funded ? { funded, unfundedHalfBps: 0 } : null;
          // el filtro de ancho sigue al par real: con su pata maker de RISEx, cada libro por separado (el precio del paper sigue
          // cruzando los dos libros: el resultado es conservador)
          const sigOpts = { maker: makerLeg() };
          let closing = false;
          let openDir = null;
          if (v.pos) {
            const sig = bandSignal(row, center, cfgH, sigOpts);
            if (sig && sig === OPPOSITE[v.pos.direction]) {
              closing = true;
              if (bandEntrySignal(row, center, cfgH, bias, sigOpts) === sig) openDir = sig;
            }
          } else {
            openDir = bandEntrySignal(row, center, cfgH, bias, sigOpts);
          }
          if (!closing && !openDir) continue;
          v.pending = {
            signalTs: row.ts, dueTs: row.ts + bpLatencyMs,
            close: closing ? { pos: v.pos, txPx: txPx(v.pos.direction, true, row) } : null,
            open: openDir ? { direction: openDir, txPx: txPx(openDir, false, row) } : null,
          };
          if (closing) v.pos = null;
          if (openDir) v.cooldownUntil = t + BAND_COOL_MS;
          dirty = true;
        }
      }
      if (dirty || t - bpSavedAt >= BP_PERSIST_MS) { bpSavedAt = t; store.setSetting(bpKey, bp); }
    }

    // tabla de lectura: por modo y semiancho, con los ciclos guardados y el tiempo observado
    function bandPaperView(t) {
      if (!bpHalves.length) return [];
      const stats = new Map(store.bandPaperStats(asset).map((r) => [`${r.rule}|${r.half}`, r]));
      const out = [];
      for (const mode of BP_MODES) {
        for (const half of bpHalves) {
          const s = stats.get(`bands-${mode}|${half}`);
          const v = bp.v[bpKeyOf(mode, half)];
          const starts = [bp.since, s?.firstTs].filter((x) => Number.isFinite(x));
          const days = starts.length ? Math.max(0, (t - Math.min(...starts)) / DAY_MS) : 0;
          const cycles = s?.n ?? 0;
          const cyclesPerDay = days > 0 ? cycles / days : null;
          const netBpsPerCycle = cycles ? (s.captured - s.fees) / cycles * 100 : null;
          const share = (d) => (v?.obsMs > 0 ? clean(v.heldMs[d] / v.obsMs * 100) : 0);
          const pend = v?.pending?.open;
          out.push({
            mode, halfBps: half, cycles, days: clean(days), cyclesPerDay: num(cyclesPerDay), netBpsPerCycle: num(netBpsPerCycle),
            netBpsPerDay: cyclesPerDay != null && netBpsPerCycle != null ? netBpsPerCycle * cyclesPerDay : null,
            volumeXPerDay: cyclesPerDay != null ? cyclesPerDay * 4 : null,
            heldPct: { buyRisex: share('buyRisex'), sellRisex: share('sellRisex') },
            open: v?.pos ? { direction: v.pos.direction, entryTs: v.pos.entryTs, ageS: (t - v.pos.entryTs) / 1000 }
              : pend ? { direction: pend.direction, entryTs: v.pending.signalTs, ageS: (t - v.pending.signalTs) / 1000, pending: true } : null,
          });
        }
      }
      return out;
    }

    // comisiones del ciclo: las de su modo, fijadas al abrir (los virtuales del paper, a taker)
    const feesOf = (cycle, mode) => (mode === 'paper' ? paperFeesPct : (cycle.feesPct ?? feesFor('taker')));

    function recordCycle({ mode, rule, targetPct, cycle, exitTs, exitSpread, reason, size, mid }) {
      const feesPct = feesOf(cycle, mode === 'real' ? 'real' : 'paper');
      const captured = exitSpread == null ? null : clean(cycle.entrySpread + exitSpread);
      const pnlUsd = captured != null && size && mid ? clean((captured - feesPct) / 100 * size * mid) : null;
      const opIds = mode === 'real' && cycle.fillSeq != null
        ? [...new Set(store.fillsAfter(asset, owner, cycle.fillSeq).map((f) => f.opId).filter(Boolean))] : null;
      const computed = opIds ? computeReal(cycle.direction, opIds) : null;
      const real = computed?.real ?? null;
      store.insertCycle({
        asset, mode, rule: rule ?? cycle.rule ?? 'pctl', targetPct, direction: cycle.direction, entryTs: cycle.entryTs, exitTs,
        entrySpread: cycle.entrySpread, exitSpread, capturedPp: captured, feesPct,
        recoveredPct: captured == null ? null : clean(captured / feesPct * 100),
        durationS: Math.max(0, (exitTs - cycle.entryTs) / 1000), reason, size, pnlUsd,
        realEntrySpread: real?.entrySpread, realExitSpread: real?.exitSpread, realCapturedPp: real?.capturedPp,
        realFeesUsd: real?.feesUsd, realFeesPct: real?.feesPct, realRecoveredPct: real?.recoveredPct, realPnlUsd: real?.pnlUsd,
        realSource: computed?.source ?? null, opIds,
      });
      // la real por debajo de la estimada en más de X pb: aviso (se rearma en cada ciclo)
      if (real && captured != null) {
        const slipBps = (captured - real.capturedPp) * 100;
        safe(() => clearAlert('spread_slippage', asset));
        if (slipBps > st.cfg.slippageAlertBps) {
          raise('spread_slippage', asset, `Ciclo de spread ${asset}: lo capturado de verdad (${real.capturedPp.toFixed(3)} pp) quedó ${slipBps.toFixed(1)} pb por debajo de lo estimado al decidir (${captured.toFixed(3)} pp; aviso a partir de ${st.cfg.slippageAlertBps} pb).${real.pnlUsd != null ? ` Resultado real ≈ ${real.pnlUsd.toFixed(2)} USD.` : ''}`);
        }
      }
      return { real, source: computed?.source ?? null };
    }

    // ---- cierre real ----
    // El cierre pasa siempre por closePair. Si no termina limpio el ciclo queda 'closing' y se reintenta en el tick.
    async function closeCycle(reason, last, fresh) {
      const c = st.cycle;
      const t = now();
      if (c && !c.closing) {
        c.closing = { ts: t, reason, spread: fresh && last ? closeSpreadOf(c.direction, last) : null, mid: fresh && last ? midOf(last) : c.mid, qty: heldSize() };
      }
      if (c) { c.status = 'closing'; save(); }
      const why = c?.closing?.reason ?? reason;
      // tope de pérdida: con límite de TxFlow solo durante lossLimitS y con precio fresco (sin dato fresco no se envía nada: se reintenta);
      // «Parar» del operador (reason 'parada') y pasado ese tiempo, sin límite: cerrar siempre gana
      const lossLimited = Boolean(c && why === 'tope_perdida' && reason !== 'parada' && t - c.closing.ts < cfgOf('lossLimitS') * 1000);
      if (lossLimited && !(fresh && last)) {
        c.retryAt = now() + closeRetryMs;
        save();
        flags.lastMessage = 'tope de pérdida: sin datos frescos para el límite; se reintenta';
        return { status: 'pending', opId: null, filled: { risex: 0, txflow: 0 }, note: 'sin datos frescos' };
      }
      // banda: no hay prisa. Sin precio fresco no se cierra a ciegas (un reintento tras un error, p. ej. del remate a taker, saldría
      // sin límite); «Parar», el tope de pérdida y el resto de motivos siguen cerrando como siempre
      if (c && why === 'banda' && reason !== 'parada' && bandsOn() && !(fresh && last)) {
        c.retryAt = now() + closeRetryMs;
        save();
        flags.lastMessage = 'cierre por banda: sin datos frescos; se reintenta';
        return { status: 'pending', opId: null, filled: { risex: 0, txflow: 0 }, note: 'sin datos frescos' };
      }
      let res;
      try {
        // al objetivo no hay prisa: pata maker primero (cae a taker si no se ejecuta); el resto de motivos, siempre taker
        // con bandas, el cierre por banda también puede ir maker: lo que no se cierre mientras la banda siga queda abierto y cubierto
        const bandMaker = bandsOn() && st.cfg.useMaker && makerEnabled() && why === 'banda' && c && fresh && last;
        const maker = (!bandsOn() && st.cfg.useMaker && makerEnabled() && why === 'objetivo') || bandMaker;
        // bandas: TxFlow primero; con límite solo el cierre sin prisa, y solo si hay precio fresco
        const limited = bandsOn() && why === 'banda' && c && fresh && last;
        const how = lossLimited
          ? { first: 'txflow', limitPx: firstLegLimit(OPPOSITE[c.direction], last, cfgOf('lossTolBps')) }
          : bandsOn() ? { first: 'txflow', ...(limited ? { limitPx: firstLegLimit(OPPOSITE[c.direction], last, st.cfg.bandTolBps) } : {}) } : {};
        res = bandMaker
          ? await executor.closePairMaker({ asset, owner, keepRest: true, shouldContinue: () => st.enabled && bandStill(OPPOSITE[c.direction]) })
          : maker ? await executor.closePairMaker({ asset, owner }) : await executor.closePair({ asset, owner, ...how });
        if (bandMaker && res.status === 'incomplete' && st.enabled && !isFlat()) { // solo polvo: nada que rematar, el ciclo está cerrado
          const fb = takerFallback(c);
          if (fb) {
            // lo que cerró la maker queda anotado con el spread de su decisión; el resto se valora con la fila del remate
            notePartial(c, res);
            c.closing.spread = closeSpreadOf(c.direction, fb.row);
            c.closing.mid = midOf(fb.row);
            c.closing.qty = heldSize();
            save();
            log(`[spread] ${asset}: la maker no cerró el ciclo; se remata a taker (neto estimado del ciclo ${fb.net.toFixed(1)} pb)`);
            res = await executor.closePair({ asset, owner, first: 'txflow', limitPx: firstLegLimit(OPPOSITE[c.direction], fb.row, st.cfg.bandTolBps) });
          }
        }
      } catch (e) {
        if (e instanceof ExecutorRefused && e.code === 'nothing_to_close') {
          if (c) finalize(c.closing.reason);
          return { status: 'hedged', opId: null, filled: { risex: 0, txflow: 0 }, note: 'no había posición' };
        }
        const mismatch = e instanceof ExecutorRefused && e.code === 'position_mismatch';
        if (c) { c.retryAt = now() + (mismatch ? MISMATCH_RETRY_MS : closeRetryMs); save(); }
        flags.lastMessage = mismatch ? `cierre parado: ${e.message} (se reintenta en ${MISMATCH_RETRY_MS / 60_000} min)` : `cierre: ${e.message}`;
        log(`[spread] ${asset}: cierre falló: ${e.message}`);
        throw e;
      }
      if (res.status === 'hedged' || isFlat()) {
        if (c) {
          // los fills reales del venue pueden tardar en llegar: un sondeo inmediato (acotado) antes de dar el ciclo por cerrado
          // con bandas la vuelta no puede esperar: refreshReal() corrige el ciclo cuando lleguen los fills
          if (fillSync && bandsOn()) fillSync.syncNow().catch(() => {});
          else if (fillSync) await Promise.race([fillSync.syncNow().catch(() => {}), new Promise((r) => { setTimeout(r, 8000).unref?.(); })]);
          finalize(c.closing.reason);
        }
      } else if (c && c.closing?.reason === 'banda' && res.status === 'incomplete') {
        // el límite no dio para todo (el precio se fue, o TxFlow no tenía libro dentro del margen): lo cerrado, cerrado, y el
        // resto sigue cubierto (el ejecutor solo devuelve 'incomplete' con el par cubierto) como un ciclo abierto que espera a
        // la banda otra vez. Reintentar sin más lo cerraría al precio de ese momento, ya fuera de banda (en real, 2026-11-08:
        // 0,141 de 2 XAU dentro del margen y el resto 19 s después, 7 pb peor de lo estimado)
        const done = notePartial(c, res);
        delete c.closing;
        c.status = 'open';
        flags.cooldownUntil = now() + BAND_MISS_MS;
        flags.lastMessage = done > EPS ? 'cierre por banda a medias: el resto espera a la banda' : 'cierre por banda sin ejecutar: el precio se fue';
        save();
      } else if (c) {
        c.retryAt = now() + closeRetryMs;
        save();
        flags.lastMessage = `cierre ${res.status}: se reintenta`;
      }
      return res;
    }

    // cierre a medias: suma lo cerrado (en RISEx) a c.partial con el spread de la decisión en curso; devuelve lo cerrado
    function notePartial(c, res) {
      const done = Math.abs(res.filled?.risex ?? 0);
      if (done > EPS) {
        const p = c.partial ?? { qty: 0, sq: 0, known: true };
        c.partial = { qty: p.qty + done, sq: p.sq + done * (c.closing.spread ?? 0), known: p.known && c.closing.spread != null };
      }
      return done;
    }

    // Spread de entrada REAL del ciclo abierto: fills del venue de sus ops si cubren los dos venues, si no los del ejecutor.
    function cycleEntryFromFills(c) {
      if (c.fillSeq == null) return null;
      const exec = store.fillsAfter(asset, owner, c.fillSeq);
      const opIds = [...new Set(exec.map((f) => f.opId).filter(Boolean))];
      const venue = opIds.flatMap((id) => store.venueFillsOfOp(id)).map((f) => ({ venue: f.venue, qty: f.side === 'buy' ? f.qty : -f.qty, px: f.px }));
      return entrySpreadFromFills(c.direction, venue) ?? entrySpreadFromFills(c.direction, exec);
    }

    // Remate a taker de un cierre por banda que la maker no terminó (en real la post-only de RISEx casi nunca se ejecuta a tiempo: ciclos
    // de XAU abiertos 2-4 días, 13-16 nov 2026). Solo si la señal sigue con un libro fresco, el libro es lo bastante estrecho para cruzar
    // los DOS (filtro a taker) y ESTE ciclo cerrado ahora a taker deja >= -bandMaxCostBps: entrada (la peor entre la estimada y la de los
    // fills) + cierre cruzando + comisiones del ciclo con la de RISEx a taker en el cierre + la tolerancia de TxFlow como peor caso.
    // Si no, todo sigue como antes (el resto espera a la maker en la siguiente señal). { row, net } o null.
    function takerFallback(c) {
      const row = freshBandRow(OPPOSITE[c.direction], 'remate a taker', false);
      if (!row) return null;
      if (bookTooWide(row, st.cfg)) { flags.lastMessage = 'remate a taker: libro demasiado ancho para cruzar los dos'; return null; }
      const entry = Math.min(c.entrySpread, cycleEntryFromFills(c) ?? Infinity);
      const extraPct = c.feeMode === 'maker' ? (fees.risexTakerBps - fees.risexMakerBps) / 100 : 0;
      const net = takerCloseNetBps(c.direction, entry, row, feesOf(c, 'real') + extraPct, st.cfg.bandTolBps);
      if (!Number.isFinite(net) || net < -maxCostOf() - EPS) {
        flags.lastMessage = `remate a taker descartado: el ciclo quedaría en ${Number.isFinite(net) ? net.toFixed(1) : '?'} pb (mínimo −${maxCostOf()} pb)`;
        return null;
      }
      return { row, net };
    }

    // salida estimada del ciclo: con cierres a medias, la media de cada tramo por su tamaño (cada uno con el precio al decidirlo)
    function exitEstimate(c, closing) {
      const p = c.partial;
      if (!p || !(p.qty > EPS)) return closing.spread;
      if (!p.known || closing.spread == null) return null;
      const rest = closing.qty ?? Math.max(0, c.size - p.qty);
      return clean((p.sq + rest * closing.spread) / (p.qty + rest));
    }

    function finalize(reason) {
      const c = st.cycle;
      if (!c) return;
      const closing = c.closing ?? { ts: now(), reason, spread: null, mid: c.mid };
      const { real, source } = recordCycle({ mode: 'real', targetPct: st.cfg.targetPct, cycle: c, exitTs: closing.ts, exitSpread: exitEstimate(c, closing), reason, size: c.size, mid: closing.mid ?? c.mid });
      st.cycle = null;
      flags.lossSince = null;
      st.nextSide = reason === 'parada' ? null : OPPOSITE[c.direction];
      save();
      flags.longAlerted = false;
      safe(() => clearAlert('spread_cycle_long', asset));
      if (reason === 'tope_perdida') {
        // la cifra del primer aviso era una estimación del libro; ahora llega la de los fills. Clave propia: el de-dup no la traga
        const est = c.lossEstUsd != null ? ` (estimado ${c.lossEstUsd.toFixed(2)})` : '';
        raise('spread_loss_cap', `${asset}:real`, real?.pnlUsd != null
          ? `Ciclo de spread ${asset} cerrado por tope de pérdida: resultado real ≈ ${real.pnlUsd.toFixed(2)} USD${est}${source === 'venue' ? '' : '; provisional, con los precios del motor: se corrige al llegar los fills de los venues'}.`
          : `Ciclo de spread ${asset} cerrado por tope de pérdida: resultado real aún no disponible (llega con los fills de los venues; mira Ciclos)${est}.`);
      }
    }

    // ---- apertura real ----
    // Libro de RISEx sin confirmar: con la exigencia activa, una fila cuyo libro de RISEx no viene del WebSocket verificado (el REST a veces
    // sirve un libro viejo sin marca de tiempo) no abre ni da bandas. La fila recorrida para el tamaño conserva la marca (sizedRow copia ...row).
    const restBook = (row) => Boolean(requireRisexWs()) && row?.risexWs !== true;
    // Aviso si el libro de RISEx lleva demasiado tiempo llegando solo por REST (sin bandas, ni reales ni de paper). Una vez por episodio;
    // se borra al volver el WebSocket. Solo aplica si hay algo que lo sufra: la estrategia real o el paper de bandas.
    function restBookWatch(row, fresh, t) {
      const active = (st.enabled || st.cycle || bpHalves.length > 0) && fresh && restBook(row);
      if (!active) {
        flags.restSince = null;
        if (flags.restAlerted) {
          flags.restAlerted = false;
          safe(() => clearAlert('spread_rest_book', asset));
        }
        return;
      }
      flags.restSince ??= t;
      if (flags.restAlerted || t - flags.restSince < restBookAlertMs) return;
      flags.restAlerted = true;
      const mins = Math.floor((t - flags.restSince) / 60_000);
      raise('spread_rest_book', asset, `Spread ${asset}: el libro de RISEx lleva ${mins} min sin llegar por WebSocket; no abre ni cierra por banda (el tope de pérdida sigue activo).`);
    }
    function gate(view, last, fresh) {
      if (!st.enabled) return 'parada';
      if (st.cycle) return 'ciclo_abierto';
      if (store.pausedAssets().has(asset)) return 'en_pausa';
      if (isMaintenance()) return 'mantenimiento';
      if (otherActive(asset)) return 'exclusion_carry';
      if (!fresh) return 'datos_no_frescos';
      if (restBook(last)) return 'libro_rest';
      if (now() < flags.volPauseUntil) return 'pausa_volatilidad';
      if (!view.enough(st.cfg.minHours)) return 'datos_insuficientes';
      if (!isFlat()) return 'posicion_sin_ciclo';
      if (executor.busy(asset)) return 'ejecutor_ocupado';
      if (now() < flags.cooldownUntil) return 'espera_tras_fallo';
      if (dailyCap().blocked) return 'tope_diario';
      return null;
    }

    // Tope diario de coste (0 = apagado): coste neto de los ciclos reales cerrados HOY (día UTC, todos los activos), con el PnL real
    // (fills) y, si aún no llegó, el estimado. Solo frena APERTURAS nuevas: cerrar nunca se bloquea. Alerta una vez por día (flanco).
    function dailyCap() {
      const limit = st.cfg.maxDailyCostUsd ?? 0;
      const day = Math.floor(now() / DAY_MS) * DAY_MS;
      if (!(limit > 0)) return { limitUsd: 0, costUsd: 0, blocked: false, day };
      const net = todaysNetUsd(store, now(), asset); // spread + carry de este par: cada par tiene su tope
      const costUsd = clean(Math.max(0, -net));
      const blocked = costUsd >= limit - EPS;
      if (blocked && flags.dailyAlertedDay !== day) {
        flags.dailyAlertedDay = day;
        raise('daily_cost', asset, `Tope diario de coste de ${asset} alcanzado: ${costUsd.toFixed(2)} USD perdidos hoy en ${asset} (límite ${limit} USD). No se abren ciclos nuevos hasta mañana (UTC); los cierres siguen funcionando.`);
      } else if (!blocked && flags.dailyAlertedDay !== null && flags.dailyAlertedDay !== undefined) {
        flags.dailyAlertedDay = null;
        safe(() => clearAlert('daily_cost', asset));
      }
      return { limitUsd: limit, costUsd, blocked, day };
    }

    // regla de valor esperado de la instancia real (null si el filtro está apagado): con la pata maker usa el precio maker y sus comisiones
    const evOfCycle = () => {
      if (!st.cfg.evFilter) return null;
      const mode = feeModeOf(st.cfg, makerEnabled());
      return { feesPct: feesFor(mode), maker: mode === 'maker', targetPct: st.cfg.targetPct, percentile: st.cfg.evPercentile };
    };

    const heldSize = () => Math.abs(store.ownedQty('risex', asset, owner));

    // bandas: el ciclo quedó por debajo del tamaño y la señal sigue en su lado. Mismos controles que una apertura; un fallo no toca el ciclo.
    async function topUp(c, last) {
      const missing = st.cfg.size - heldSize();
      if (!(missing > EPS) || !acceptFunding(c.direction) || dailyCap().blocked || executor.busy(asset) || bookTooWide(last, st.cfg)) return;
      if (!bandCostOk(bandExpectedNetBps(c.direction, last, centerNow(now()), st.cfg, feesFor('taker')))) return; // completar va a taker
      flags.cooldownUntil = now() + BAND_MISS_MS;
      try {
        const mid = midOf(last);
        const sizeA = planSize(asset, missing);
        checkNotional(asset, sizeA, mid);
        await checkMargin(sizeA, mid, asset);
        if (!st.enabled) return; // parada mientras se leía el margen
        const row = freshBandRow(c.direction, 'completar'); // el límite sale con el libro de después de leer el margen
        if (!row) return;
        await executor.openPair({ asset, size: sizeA, longVenue: c.direction === 'buyRisex' ? 'risex' : 'txflow', owner, first: 'txflow', limitPx: firstLegLimit(c.direction, row, st.cfg.bandTolBps) });
      } catch (e) {
        flags.lastMessage = `completar: ${e.message}`;
      }
      c.size = heldSize();
      save();
    }

    // entrada de la regla de percentiles: null si no toca (y deja el motivo en flags)
    function percentileEntry(view, last) {
      const ev = evOfCycle();
      const inZone = decideEntry(view, last, st.cfg, st.nextSide); // solo la zona de percentil
      if (!inZone) { flags.evBlocked = false; clearFundingBlock(); return null; }
      const wanted = ev ? decideEntry(view, last, st.cfg, st.nextSide, null, ev) : inZone;
      flags.evBlocked = !wanted;
      if (!wanted) { flags.lastMessage = 'valor esperado insuficiente: entrada + percentil de salida por debajo del objetivo'; clearFundingBlock(); return null; }
      const dec = decideEntry(view, last, st.cfg, st.nextSide, acceptFunding, ev);
      if (!dec) { fundingBlock(wanted); return null; }
      clearFundingBlock();
      return dec;
    }
    // ¿la banda sigue pidiendo esa dirección con el libro de ahora (fresco y para el tamaño)? Mantiene viva una orden maker.
    function bandStill(direction, entry = false) {
      const cur = lastRow(asset);
      if (!cur.fresh || !cur.row) return false;
      const row = sizedRow(cur.row, collector.depth?.(asset), st.cfg.size);
      return (entry ? entryBand(row, now()) : wantBand(row, now())) === direction;
    }
    // Fila de AHORA para enviar una orden de banda tras una espera (la lectura de margen tarda ~1,5 s): la misma que ve tick() (fila del colector,
    // recorrida al tamaño). Null, con el motivo en flags.lastMessage, si ya no hay que enviar: sin fila fresca, libro de RISEx sin WebSocket,
    // pausa por volatilidad o señal que ya no se cumple en esa dirección (entry: la señal de entrada; si no, la de cierre/vuelta).
    function freshBandRow(direction, what, entry = true) {
      const no = (why) => { bandReset(); flags.lastMessage = `${what} por banda cancelada: ${why}`; return null; };
      const cur = lastRow(asset);
      if (!cur.fresh || !cur.row) return no('sin datos frescos tras leer el margen');
      if (restBook(cur.row)) return no('libro de RISEx sin confirmar por WebSocket');
      if (now() < flags.volPauseUntil) return no('pausa por volatilidad');
      const row = sizedRow(cur.row, collector.depth?.(asset), st.cfg.size);
      const sig = entry ? entryBand(row, now()) : wantBand(row, now());
      if (sig !== direction) return no('la señal ya no se cumple');
      return row;
    }
    // coste esperado del ciclo dentro del presupuesto (bandMaxCostBps; ciclos guardados antes de existir el campo: el defecto)
    const maxCostOf = () => st.cfg.bandMaxCostBps ?? defaults.bandMaxCostBps;
    const bandCostOk = (edgeBps) => Number.isFinite(edgeBps) && edgeBps >= -maxCostOf() - EPS;
    // entrada de la regla de bandas; `forced` = la dirección de la vuelta, que ya no depende de la fila actual
    function bandEntry(last, forced) {
      const bias = biasOf();
      const direction = forced ?? entryBand(last, now());
      if (bias && (forced ? forced !== bias.funded && bandEntrySignal(last, centerNow(now()), st.cfg, bias) !== forced : !direction)) {
        // el sesgo de funding frena la entrada (o la vuelta) en la dirección sin funding a favor
        const wanted = forced ?? wantBand(last, now());
        const name = (d) => (d === 'buyRisex' ? 'comprar RISEx' : 'vender RISEx');
        if (wanted && wanted !== bias.funded) flags.lastMessage = `banda: sesgo de funding, no entra en ${name(wanted)} (la financiada es ${name(bias.funded)})`;
        clearFundingBlock();
        return null;
      }
      if (!direction) { clearFundingBlock(); return null; }
      if (bookTooWide(last, st.cfg, { maker: makerLeg() })) return null;
      const edgeBps = bandExpectedNetBps(direction, last, centerNow(now()), st.cfg, feesFor(feeModeOf(st.cfg, makerEnabled())), { maker: makerLeg() });
      if (!bandCostOk(edgeBps)) {
        flags.lastMessage = `banda: coste estimado del ciclo ${Number.isFinite(edgeBps) ? (-edgeBps).toFixed(1) : '—'} pb, por encima del máximo de ${maxCostOf()} pb`;
        clearFundingBlock();
        return null;
      }
      const dec = { direction, spread: last[KEY_OF[direction]], threshold: band.center };
      if (!acceptFunding(direction)) { fundingBlock(dec); return null; }
      clearFundingBlock();
      return dec;
    }

    async function tryOpen(view, last, forced = null) {
      let dec = bandsOn() ? bandEntry(last, forced) : percentileEntry(view, last);
      if (!dec) return;
      let mid = midOf(last);
      let sizeA;
      try {
        sizeA = planSize(asset, st.cfg.size);
        checkNotional(asset, sizeA, mid);
        await checkMargin(sizeA, mid, asset);
      } catch (e) {
        if (e instanceof SpreadError) return blocked(e.code, e.message);
        // lectura de cuenta fallida: no se abre sin saber el margen; se reintenta al siguiente tick
        flags.lastMessage = `margen: ${e.message}`;
        return;
      }
      // «cerrar todo» o «parar» pueden llegar mientras se leía el margen: no se abre nada después
      if (!st.enabled) return;
      if (bandsOn()) {
        // la lectura de margen tarda ~1,5 s: la decisión y el límite de TxFlow se rehacen con el libro de ahora; sin señal, no se abre nada
        const row = freshBandRow(dec.direction, 'apertura', !forced);
        if (!row) return;
        dec = bandEntry(row, forced);
        if (!dec) return;
        last = row;
        mid = midOf(row);
      }
      const t = now();
      // el ciclo se guarda ANTES de enviar nada: tras un reinicio, resume() sabe qué estaba pasando
      const feeMode = feeModeOf(st.cfg, makerEnabled()); // las comisiones del ciclo se fijan al abrirlo según su modo
      st.cycle = { id: randomUUID(), direction: dec.direction, entryTs: t, entrySpread: dec.spread, threshold: dec.threshold, size: sizeA, mid, status: 'opening', fillSeq: store.fillSeq(asset), feeMode, feesPct: feesFor(feeMode), rule: bandsOn() ? 'bands' : st.cfg.evFilter ? 'ev' : 'pctl' };
      flags.lossSince = null;
      safe(() => clearAlert('spread_loss_cap', asset));
      safe(() => clearAlert('spread_loss_cap', `${asset}:real`));
      save();
      const longVenue = dec.direction === 'buyRisex' ? 'risex' : 'txflow';
      let res = null;
      let err = null;
      try {
        if (bandsOn() && st.cfg.useMaker && makerEnabled()) {
          // bandas con pata maker en RISEx (1 pb en vez de 3): la orden vive mientras la banda siga en ese lado
          res = await executor.openPairMaker({ asset, size: st.cfg.size, longVenue, owner, shouldContinue: () => st.enabled && bandStill(dec.direction, true) });
        } else if (bandsOn()) {
          res = await executor.openPair({ asset, size: st.cfg.size, longVenue, owner, first: 'txflow', limitPx: firstLegLimit(dec.direction, last, st.cfg.bandTolBps) });
        } else if (st.cfg.useMaker && makerEnabled()) {
          // la orden maker solo sigue viva mientras la entrada siga en zona y los datos frescos
          const stillWanted = () => {
            if (!st.enabled) return false;
            const cur = lastRow(asset);
            if (!cur.fresh) return false;
            return decideEntry(viewOf(asset), cur.row, st.cfg, st.nextSide, acceptFunding, evOfCycle())?.direction === dec.direction;
          };
          res = await executor.openPairMaker({ asset, size: st.cfg.size, longVenue, owner, shouldContinue: stillWanted });
        } else {
          res = await executor.openPair({ asset, size: st.cfg.size, longVenue, owner });
        }
      } catch (e) {
        err = e;
      }
      if (isFlat() && bandsOn() && res?.noFill) { // el pico se fue antes de llegar: nada ejecutado, nada que pagar, no es un fallo
        st.cycle = null;
        save();
        flags.cooldownUntil = now() + BAND_MISS_MS;
        flags.lastMessage = 'apertura por banda sin ejecutar: el precio se fue';
        return;
      }
      if (isFlat()) {
        st.cycle = null;
        save();
        // TxFlow con el mercado bloqueado es una espera, no un fallo de la estrategia: no cuenta para pararla
        if (!(err instanceof ExecutorRefused && err.code === 'txflow_blocked')) flags.failures += 1;
        flags.cooldownUntil = now() + openCooldownMs;
        const why = err ? err.message : `apertura ${res?.status}`;
        flags.lastMessage = why;
        if (err instanceof ExecutorRefused) blocked(err.code, err.message);
        else log(`[spread] ${asset}: no se abrió: ${why}`);
        if (flags.failures >= MAX_OPEN_FAILURES) {
          st.enabled = false;
          save();
          raise('spread_blocked', `${asset}:fallos`, `Estrategia de spread ${asset} parada: ${flags.failures} aperturas seguidas sin ejecutarse (${why}). Revísalo y vuelve a arrancarla.`);
        }
        return;
      }
      flags.failures = 0;
      if (bandsOn()) {
        flags.cooldownUntil = now() + BAND_COOL_MS;
        st.cycle.size = heldSize(); // una orden con límite puede llenar solo una parte
      }
      if (flags.blocked) {
        const was = flags.blocked;
        flags.blocked = null;
        safe(() => clearAlert('spread_blocked', `${asset}:${was}`));
      }
      st.cycle.status = 'open';
      save();
      if (res && res.status !== 'hedged') {
        raise('spread_blocked', `${asset}:apertura`, `Estrategia de spread ${asset}: la apertura no quedó cubierta (${res.status}); se cierra el ciclo.`);
        await closeCycle('apertura_incompleta', last, true).catch(() => {});
      }
    }

    // el spread pide entrar pero el funding lo impide: no se abre; aviso una vez por episodio (rearme al desaparecer)
    function fundingBlock(wanted) {
      flags.fundingBlocked = true;
      const msg = fund.ok
        ? `funding en contra en ${wanted.direction === 'buyRisex' ? 'comprar RISEx' : 'vender RISEx'}: ${costApr(wanted.direction).toFixed(1)} % APR a nuestro cargo > límite ${st.cfg.maxAdverseFundingApr} %`
        : (fund.error ?? 'funding no disponible');
      flags.lastMessage = msg;
      if (!flags.fundingAlerted) {
        flags.fundingAlerted = true;
        raise('spread_blocked', `${asset}:funding`, `Estrategia de spread ${asset} no abre: ${msg}.`);
      }
    }
    function clearFundingBlock() {
      flags.fundingBlocked = false;
      if (flags.fundingAlerted) {
        flags.fundingAlerted = false;
        safe(() => clearAlert('spread_blocked', `${asset}:funding`));
      }
    }

    function blocked(code, message) {
      if (flags.blocked !== code) {
        flags.blocked = code;
        raise('spread_blocked', `${asset}:${code}`, `Estrategia de spread ${asset} no abre: ${message}`);
      }
      flags.lastMessage = message;
      flags.cooldownUntil = now() + openCooldownMs;
    }

    // ---- pausa por volatilidad ----
    // Libro muy ancho, o el precio medio de los cuatro precios se movió más de volPauseMoveBps respecto a una fila fresca de referencia (la
    // anterior con sondeo; con eventos, la de hace >= 0,9 s) de hace <= 5 s. Solo en memoria: tras un reinicio no hay pausa hasta la siguiente fila rara.
    function detectVolatility(row, t) {
      const mid = bookMid(row);
      const prev = flags.prevFresh;
      const sameRow = prev != null && row.ts === prev.ts; // la misma fila vista en otro tick: no hay salto que medir
      const dt = prev ? row.ts - prev.ts : NaN;
      const move = prev && !sameRow && dt > 0 && dt <= 5_000 ? Math.abs(mid - prev.mid) / prev.mid * 1e4 : 0;
      // Con eventos del WebSocket llegan varias filas por segundo y entre dos consecutivas casi nunca hay 30 pb: la referencia solo se
      // renueva cuando la fila es >= 900 ms más nueva (con sondeo de 1 s, en cada fila), o si está desordenada o la referencia es vieja (> 5 s).
      if (!prev || (!sameRow && (dt >= 900 || dt < 0 || dt > 5_000))) flags.prevFresh = { ts: row.ts, mid };
      const width = bookWidthBps(row);
      const wide = width > cfgOf('volPauseWidthBps');
      const jump = move > cfgOf('volPauseMoveBps');
      if (!wide && !jump) return;
      const wasPaused = t < flags.volPauseUntil;
      flags.volPauseUntil = Math.max(flags.volPauseUntil, t + cfgOf('volPauseS') * 1000);
      if (!wasPaused && t < flags.volPauseUntil) {
        flags.lastMessage = wide
          ? `pausa por volatilidad: libro de ${width.toFixed(1)} pb de ancho (máximo ${cfgOf('volPauseWidthBps')} pb); sin abrir ni cerrar por banda durante ${cfgOf('volPauseS')} s`
          : `pausa por volatilidad: el precio se movió ${move.toFixed(1)} pb en ${((row.ts - prev.ts) / 1000).toFixed(1)} s (máximo ${cfgOf('volPauseMoveBps')} pb); sin abrir ni cerrar por banda durante ${cfgOf('volPauseS')} s`;
        log(`[spread] ${asset}: ${flags.lastMessage}`);
      }
    }

    // ---- tick ----
    async function realTick(view, rawLast, fresh, t) {
      // bandas: se decide con el precio para el tamaño del ciclo (profundidad del mismo tick del colector), no con el mejor nivel
      const sized = (row) => (bandsOn() ? sizedRow(row, collector.depth?.(asset), st.cfg.size) : row);
      const last = sized(rawLast);
      // datos no frescos: la estrategia no abre; con un ciclo abierto tampoco puede evaluar la salida
      if ((st.enabled || st.cycle) && !fresh) {
        flags.staleSince ??= t;
        if (!flags.staleAlerted && t - flags.staleSince >= staleGraceMs) {
          flags.staleAlerted = true;
          raise('spread_stale', asset, st.cycle
            ? `Estrategia de spread ${asset} parada por datos no frescos: no abre y no puede evaluar la salida del ciclo abierto (siguen valiendo el tope de horas y «Parar»).`
            : `Estrategia de spread ${asset} parada por datos no frescos: no abre hasta que el colector se recupere.`);
        }
      } else if (fresh) {
        flags.staleSince = null;
        if (flags.staleAlerted) {
          flags.staleAlerted = false;
          safe(() => clearAlert('spread_stale', asset));
        }
      }

      // pausa por volatilidad: con la fila cruda del colector (no la recorrida para el tamaño). Se extiende mientras la condición se repita.
      if (fresh && rawLast) detectVolatility(rawLast, t);
      const paused = t < flags.volPauseUntil;
      const noBands = paused || restBook(rawLast); // sin completar ni cerrar por banda: pausa por volatilidad o libro de RISEx sin confirmar (el tope de pérdida solo mira `paused`)

      const c = st.cycle;
      if (c) {
        if (c.status === 'opening') return; // lo resuelve resume() o tryOpen
        if (c.status === 'closing') {
          if (t >= (c.retryAt ?? 0)) await closeCycle(c.closing.reason, last, fresh).catch(() => {});
          return;
        }
        if (isFlat() && !executor.busy(asset)) { // cerrado por fuera (cerrar todo): se registra y se sigue
          c.closing = { ts: t, reason: 'cierre_externo', spread: fresh ? closeSpreadOf(c.direction, last) : null, mid: c.mid };
          finalize('cierre_externo');
          return;
        }
        const age = t - c.entryTs;
        if (age >= st.cfg.maxCycleHours * HOUR_MS && !flags.longAlerted) {
          flags.longAlerted = true;
          raise('spread_cycle_long', asset, bandsOn()
            ? `Ciclo de spread ${asset} abierto desde hace ${(age / HOUR_MS).toFixed(1)} h (aviso a partir de ${st.cfg.maxCycleHours} h): sigue cubierto, esperando la banda contraria${st.cfg.closeOnMaxHours ? '; se cierra por el máximo de horas' : ''}.`
            : `Ciclo de spread ${asset} abierto desde hace ${(age / HOUR_MS).toFixed(1)} h (límite ${st.cfg.maxCycleHours} h) sin llegar al objetivo${st.cfg.closeOnMaxHours ? '; se cierra' : ''}.`);
        }
        const cycleFees = feesOf(c, 'real');
        // tope de pérdida: solo cuentan las muestras válidas; la pérdida tiene que mantenerse lossConfirmS segundos seguidos
        // el ancho se mira en la fila cruda (libro roto o no); la recorrida para el tamaño es más ancha en libros finos y dejaría el tope sin muestras
        const valid = fresh && !paused && narrowEnough(rawLast);
        let lossHeldS = null;
        if (valid) {
          if (lossBreached(c, last, st.cfg, cycleFees)) flags.lossSince ??= t;
          else flags.lossSince = null;
          if (flags.lossSince != null && t - flags.lossSince >= cfgOf('lossConfirmS') * 1000) lossHeldS = Math.round((t - flags.lossSince) / 1000);
        }
        const reason = exitReason({ cycle: c, last, cfg: st.cfg, targetPct: bandsOn() ? Infinity : st.cfg.targetPct, feesPct: cycleFees, now: t, hasData: fresh, lossOk: lossHeldS != null });
        if (reason) {
          if (reason === 'tope_perdida') {
            const estUsd = (capturedPp(c.direction, c.entrySpread, last) - cycleFees) / 100 * c.size * midOf(last);
            c.lossEstUsd = clean(estUsd); // para el aviso con la cifra real al cerrar (finalize); se guarda con el ciclo en closeCycle
            raise('spread_loss_cap', asset, `Ciclo de spread ${asset}: tope de pérdida (${st.cfg.maxLossPct} %) mantenido ${lossHeldS} s; se cierra con límite. Estimado ≈ ${estUsd.toFixed(2)} USD (el resultado real llega al cerrar).`);
          }
          await closeCycle(reason, last, fresh).catch(() => {});
        } else {
          const bandOk = bandsOn() && fresh && st.enabled && !noBands && t >= flags.cooldownUntil;
          if (bandOk && entryBand(last, t) === c.direction) {
            bandReset();
            await topUp(c, last);
          } else if (bandOk && wantBand(last, t) === OPPOSITE[c.direction]) {
            const back = OPPOSITE[c.direction];
            // el cierre por banda espera a que la señal se sostenga bandPersistS segundos (RISEx se mueve ~1 s antes que TxFlow)
            if (!bandPersist(`close:${back}`, t)) return;
            bandReset();
            await closeCycle('banda', last, fresh).catch(() => {});
            if (!st.cycle) { // cerrado del todo: la vuelta, con el precio de ahora (el cierre tarda unos segundos)
              const cur = lastRow(asset);
              const curRow = sized(cur.row);
              if (cur.fresh && gate(view, curRow, true) === null) await tryOpen(view, curRow, back);
            }
          } else bandReset();
        }
        return;
      }
      if (gate(view, last, fresh) !== null) { bandReset(); return; }
      if (bandsOn()) {
        // apertura por banda: la señal de entrada debe sostenerse bandPersistS segundos
        const dir = entryBand(last, t);
        if (dir) {
          if (!bandPersist(`open:${dir}`, t)) return;
          bandReset();
        } else bandReset(); // sin señal: tryOpen solo deja el motivo (sesgo de funding) en el mensaje
      }
      await tryOpen(view, last);
    }

    async function tick() {
      try { await ensureFunding(); } catch (e) { log(`[spread] ${asset} funding: ${e?.message ?? e}`); }
      const t = now();
      const { row, fresh } = lastRow(asset);
      const view = viewOf(asset);
      if (row) {
        // paper: siempre activo y sin órdenes; solo depende de los datos
        try { paperTick(view, row, fresh, t); } catch (e) { log(`[spread] ${asset} paper: ${e.message}`); }
      }
      await lock(async () => {
        const current = lastRow(asset); // A queued tick must re-read prices and connection health after acquiring the lock.
        try { await realTick(view, current.row, current.fresh, now()); } catch (e) { log(`[spread] ${asset}: ${e?.message ?? e}${e?.stack ? ` | ${String(e.stack).split('\n').slice(1, 4).map((l) => l.trim()).join(' <- ')}` : ''}`); }
      });
      try { const cur = lastRow(asset); restBookWatch(cur.row, cur.fresh, now()); } catch (e) { log(`[spread] ${asset} aviso libro REST: ${e.message}`); }
      // paper de bandas: después del tick real (ve la pausa por volatilidad ya actualizada) y sin tocar nada del real
      try { bandPaperTick(now()); } catch (e) { log(`[spread] ${asset} paper de bandas: ${e.message}`); }
    }

    // ---- reconciliación al arrancar (tras executor.resume() y reconcile) ----
    async function resume() {
      await lock(async () => {
        const c = st.cycle;
        const flat = isFlat();
        if (c && flat) {
          if (c.status === 'opening') { st.cycle = null; save(); } // la apertura no llegó a ejecutarse
          // cerrado (o solo polvo) sin llegar a registrarse: se registra, como en el tick (cierre_externo)
          else finalize(c.closing?.reason ?? 'cierre_externo');
        } else if (c && !flat) {
          if (c.status === 'opening') { c.status = 'open'; save(); }
          log(`[spread] ${asset}: retoma el ciclo ${c.direction} abierto a las ${new Date(c.entryTs).toISOString()}`);
        } else if (!c && !flat) {
          st.enabled = false;
          save();
          raise('spread_orphan', asset, `Hay posición de ${owner} en ${asset} sin ciclo registrado; la estrategia queda parada. Ciérrala con «Parar» (cierra por el ejecutor).`);
        }
      });
    }

    // ---- acciones del operador ----
    async function validate(patch = {}) {
      const cfg = { ...st.cfg, ...checkCfgPatch(patch) };
      if (patch.useMaker === true && !makerEnabled()) throw new SpreadError('maker_disabled', 'la pata maker está desactivada en el motor (FS_MAKER_ENABLED=0)', 409);
      const sizeA = planSize(asset, cfg.size);
      const row = store.lastSpread(asset);
      if (row) checkNotional(asset, sizeA, midOf(row));
      return { cfg, sizeA };
    }
    async function start() {
      return lock(async () => {
        await validate();
        if (otherActive(asset)) throw new SpreadError('exclusive', `${asset}: la estrategia de carry está activa (o tiene posición) en este activo; páralas antes de arrancar el spread`, 409);
        st.enabled = true;
        st.nextSide = st.cycle ? st.nextSide : null;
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
        if (!st.cycle && isFlat()) return { enabled: false, status: 'hedged', filled: { risex: 0, txflow: 0 }, note: 'sin posición' };
        const { row, fresh } = lastRow(asset);
        const res = await closeCycle('parada', row, fresh);
        return { enabled: false, ...res };
      });
    }
    async function configure(patch) {
      return lock(async () => {
        const { cfg } = await validate(patch);
        st.cfg = cfg;
        bfund.at = -Infinity;
        save();
        return { cfg };
      });
    }
    function onCloseAll() {
      if (st.enabled) { st.enabled = false; save(); }
    }

    // ---- lectura ----
    function summary(rule = 'pctl') {
      const rows = store.cyclesNoBands(asset, 'paper', 5000); // sin las filas del paper de bandas
      const t = now();
      return paperTargets.map((target) => {
        const mine = rows.filter((r) => r.targetPct === target && (r.rule ?? 'pctl') === rule);
        const closed = mine.filter((r) => r.capturedPp != null);
        const sum = (f) => closed.reduce((s, r) => s + f(r), 0);
        const open = paper.open[pkey(target, rule)] ?? null;
        return {
          targetPct: target, rule,
          cycles: mine.length,
          wins: closed.filter((r) => r.capturedPp - r.feesPct > 0).length,
          avgCapturedPp: closed.length ? clean(sum((r) => r.capturedPp) / closed.length) : null,
          avgRecoveredPct: closed.length ? clean(sum((r) => r.recoveredPct) / closed.length) : null,
          avgDurationS: mine.length ? clean(mine.reduce((s, r) => s + r.durationS, 0) / mine.length) : null,
          netPp: clean(sum((r) => r.capturedPp - r.feesPct)),
          open: open ? { ...open, ageS: (t - open.entryTs) / 1000 } : null,
        };
      });
    }
    // Qué diría el filtro de valor esperado ahora mismo en cada dirección (para la pantalla Oro), esté activo o no
    function evView(row, view) {
      const mode = feeModeOf(st.cfg, makerEnabled());
      const opt = { feesPct: feesFor(mode), maker: mode === 'maker', targetPct: st.cfg.targetPct, percentile: st.cfg.evPercentile };
      const one = (dir) => {
        if (!row) return null;
        const c = evCheck(view, row, dir, opt);
        return { entry: num(clean(c.entry)), exitP: num(c.exitP), expected: num(c.expected), ok: c.ok };
      };
      return { enabled: st.cfg.evFilter, percentile: st.cfg.evPercentile, mode, feesPct: clean(opt.feesPct), required: clean(opt.targetPct * opt.feesPct / 100), buy: one('buyRisex'), sell: one('sellRisex') };
    }
    function realSummary() {
      const rows = store.cycles(asset, 'real', 500);
      const withReal = rows.filter((r) => r.realCapturedPp != null);
      const sum = (list, f) => list.reduce((a, r) => a + f(r), 0);
      const pnl = withReal.filter((r) => r.realPnlUsd != null);
      return {
        cycles: rows.length,
        withReal: withReal.length,
        realPnlUsd: pnl.length ? clean(sum(pnl, (r) => r.realPnlUsd)) : null,
        estPnlUsd: clean(sum(rows.filter((r) => r.pnlUsd != null), (r) => r.pnlUsd)),
        avgRealCapturedPp: withReal.length ? clean(sum(withReal, (r) => r.realCapturedPp) / withReal.length) : null,
        avgRealRecoveredPct: withReal.length ? clean(sum(withReal.filter((r) => r.realRecoveredPct != null), (r) => r.realRecoveredPct) / Math.max(1, withReal.filter((r) => r.realRecoveredPct != null).length)) : null,
        avgSlippageBps: withReal.length ? clean(sum(withReal.filter((r) => r.capturedPp != null), (r) => (r.capturedPp - r.realCapturedPp) * 100) / Math.max(1, withReal.filter((r) => r.capturedPp != null).length)) : null,
      };
    }
    function status() {
      const t = now();
      const { row, fresh } = lastRow(asset);
      const view = viewOf(asset);
      const c = st.cycle;
      const mid = row ? midOf(row) : null;
      let cycle = null;
      const mode = c ? (c.feeMode ?? 'taker') : feeModeOf(st.cfg, makerEnabled());
      const feesPct = c ? feesOf(c, 'real') : feesFor(mode);
      if (c) {
        const cap = row && fresh ? capturedPp(c.direction, c.entrySpread, row) : null;
        cycle = {
          id: c.id, direction: c.direction, status: c.status, entryTs: c.entryTs, entrySpread: c.entrySpread, size: c.size, feeMode: mode, feesPct: clean(feesPct),
          ageS: (t - c.entryTs) / 1000, capturedPp: cap == null ? null : clean(cap),
          targetCapturedPp: clean(st.cfg.targetPct * feesPct / 100),
          pnlPct: cap == null ? null : clean(cap - feesPct),
          closeSpread: row && fresh ? clean(closeSpreadOf(c.direction, row)) : null,
          closing: c.closing ? { reason: c.closing.reason } : null,
        };
      }
      const bandView = bandsOn() ? {
        ...bandInfo(row, centerNow(t), st.cfg),
        expectedNetBps: row ? {
          buyRisex: num(bandExpectedNetBps('buyRisex', row, band.center, st.cfg, feesFor('taker'))),
          sellRisex: num(bandExpectedNetBps('sellRisex', row, band.center, st.cfg, feesFor('taker'))),
        } : null,
        bias: biasOn(), fundedDirection: fundedInfo().direction, fundingAprUsed: fundedInfo().apr, fundingSource: fundedInfo().source,
      } : null;
      return {
        band: bandView, asset, owner, enabled: st.enabled, cfg: st.cfg, feesPct: clean(feesPct), feeMode: mode, paperFeesPct: clean(paperFeesPct), fees,
        makerAvailable: Boolean(makerEnabled()),
        why: gate(view, row, fresh) ?? (st.enabled ? (flags.evBlocked ? 'ev_insuficiente' : flags.fundingBlocked ? 'funding_en_contra' : 'vigilando') : 'parada'),
        funding: fundingView(),
        message: flags.lastMessage, nextSide: st.nextSide,
        data: { fresh, n: view.n, hours: clean(view.spanMs / HOUR_MS), enough: view.enough(st.cfg.minHours), asOf: row?.ts ?? null },
        last: row ? { ts: row.ts, buyRisexPct: num(row.buyRisexPct), sellRisexPct: num(row.sellRisexPct), mid: clean(midOf(row)) } : null,
        zones: {
          percentile: st.cfg.percentile,
          buy: num(view.threshold('buy', st.cfg.percentile)),
          sell: num(view.threshold('sell', st.cfg.percentile)),
          histogram: { buy: view.histogram('buy'), sell: view.histogram('sell') },
        },
        spark: view.spark(),
        cycle,
        cycles: store.cycles(asset, 'real', 20),
        realSummary: realSummary(),
        paper: summary('pctl'),
        paperEv: summary('ev'),
        bandPaper: bandPaperView(t),
        ev: evView(row, view),
        dailyCost: dailyCap(),
        limits: { maxLegNotionalUsd: limits.maxLegNotionalUsd ?? null, leverage: getLeverage(), notionalUsd: mid ? clean(st.cfg.size * mid) : null },
      };
    }

    const active = () => st.enabled || Boolean(st.cycle) || !isFlat();
    return { asset, tick, resume, status, start, stop, configure, validate, onCloseAll, summary, active };
  }

  // Corrige las cifras reales de ciclos recientes que se calcularon con los fills del ejecutor cuando ya hay fills del venue.
  function refreshReal() {
    let n = 0;
    for (const c of store.recentRealCycles(now() - 24 * HOUR_MS)) {
      if (c.realSource === 'venue' || !c.opIds?.length) continue;
      const r = computeReal(c.direction, c.opIds);
      if (r?.source === 'venue') { store.setCycleReal(c.id, r.real, 'venue'); n++; }
    }
    return n;
  }

  return {
    refreshReal,
    active: (asset) => (instances.has(asset) ? get(asset).active() : false),
    assets: () => [...instances.keys()],
    has: (asset) => instances.has(asset),
    // un tick por activo a la vez: si uno está ejecutando una operación (segundos), los demás siguen decidiendo con cada fila nueva
    tick: async (asset) => {
      const selected = asset == null ? [...instances.entries()] : instances.has(asset) ? [[asset, get(asset)]] : [];
      await Promise.all(selected.map(([a, i]) => {
        if (!ticking.has(a)) ticking.set(a, Promise.resolve().then(() => i.tick()).finally(() => ticking.delete(a)));
        return ticking.get(a);
      }));
    },
    resume: async () => { for (const i of instances.values()) await i.resume(); },
    status: (asset) => get(asset).status(),
    cycles: (asset, mode = 'real', limit = 50) => {
      get(asset);
      if (mode !== 'real' && mode !== 'paper') throw new SpreadError('bad_mode', 'mode debe ser real o paper');
      return store.cycles(asset, mode, Math.min(Math.max(1, limit | 0), 500));
    },
    paperTable: (asset, rule = 'pctl') => get(asset).summary(rule),
    validate: (asset, patch) => get(asset).validate(patch),
    start: (asset) => get(asset).start(),
    stop: (asset) => get(asset).stop(),
    configure: (asset, patch) => get(asset).configure(patch),
    onCloseAll: () => instances.forEach((i) => i.onCloseAll()),
  };
}
