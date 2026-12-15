// Resumen de farmeo (spec §5.8, versión mínima): volumen, comisiones, funding, coste neto, coste por 10 k$ y progreso al
// VIP 1 de TxFlow, a partir de los fills y pagos de funding REALES de los venues (venue_fills / venue_funding).
//  - "hoy" = desde las 00:00 UTC; "7 d" y "14 d" = ventanas móviles.
//  - volumen = suma de qty × px de TODOS los fills de la cuenta (también web y otros bots: cuentan para los puntos).
//  - coste neto = comisiones - funding cobrado (el funding pagado suma coste). No incluye el PnL de spread (va en Oro).
//  - coste por 10 k$ = coste neto / volumen × 10 000.
//  - COSTE REAL = comisiones − funding − PnL de precio de los ciclos de spread (con los fills reales): el PnL de precio de un ciclo es
//    su PnL real + sus comisiones reales (el PnL real ya las descuenta). Solo cuentan ciclos reales cerrados en la ventana y con
//    cifras reales (`cycles.withoutReal` dice cuántos no); una pérdida de precio SUBE el coste real y una ganancia lo baja.
//  - funding: solo RISEx (TxFlow no tiene endpoint de funding conocido: se informa como no disponible). El carry añade `carry`: su volumen y su
//    funding REAL (RISEx) y ESTIMADO (TxFlow) por separado, comisiones, PnL de precio y neto de las posiciones reales cerradas.
//  - VIP 1 de TxFlow: >= 5 M$ de volumen en 14 días (spec §3). El histórico guardado empieza cuando empezó el sondeo (TxFlow
//    solo da los últimos 300 fills): `partial` indica que la ventana aún no está completa y la cifra es un mínimo.
const DAY = 24 * 3600 * 1000;
export const VIP1_VOLUME_USD = 5_000_000;
export const VIP_DAYS = 14;
const VENUES = ['risex', 'txflow'];
const FUNDING_VENUES = new Set(['risex']); // TxFlow se suma en cuanto hay pagos reales guardados (userFundings)

const utcMidnight = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
const costPer10k = (cost, volume) => (volume > 0 ? cost / volume * 1e4 : null);

/**
 * PnL total del farmeo desde la primera operación del motor, sin mirar los saldos: un depósito o una retirada no lo falsean.
 * Precio = caja de los fills REALES enlazados a operaciones del motor + posición abierta a mercado (mark(venue, asset), o el último fill
 * si no hay: markEstimated). Funding = pagos reales de los activos que ha operado el motor. Lo que se haga en la web u otro bot no cuenta,
 * SALVO un cierre manual de lo que el bot dejó abierto: un fill sin operación que reduce una pata del bot con posición cuenta hasta dejarla
 * plana (`manual`). Sin esto, un resto cerrado a mano en la web (2026-11-09: 2 XAU y 20 SOL en RISEx) seguía «abierto» en la cuenta del
 * bot y el PnL subía y bajaba con el precio sin ninguna operación.
 * `venues` reparte lo mismo por venue: en un par cubierto el precio de una pata compensa el de la otra, así que solo la suma mide el resultado.
 */
export function pnlSummary({ store, mark }) {
  const sinceTs = store.firstOpTs();
  const legs = new Map(); // venue|asset -> { qty, cash, lastPx, venue, asset }
  const venues = {};
  const slot = (v) => (venues[v] ??= { totalUsd: 0, priceUsd: 0, feesUsd: 0, fundingUsd: 0, volumeUsd: 0 });
  let feesUsd = 0;
  let volumeUsd = 0;
  const manual = { fills: 0, qtyClosed: 0, volumeUsd: 0 };
  for (const raw of sinceTs == null ? [] : store.accountFillsSince(sinceTs)) {
    const k = `${raw.venue}|${raw.asset}`;
    let f = raw;
    if (!raw.bot) {
      // solo la parte que cierra el resto del bot en esa pata; el resto del fill es ajeno
      const leg = legs.get(k);
      const dir = raw.side === 'buy' ? 1 : -1;
      if (!leg || !(Math.abs(leg.qty) >= 1e-9) || Math.sign(leg.qty) === dir) continue;
      const qty = Math.min(raw.qty, Math.abs(leg.qty));
      f = { ...raw, qty, fee: raw.qty > 0 ? raw.fee * qty / raw.qty : 0 };
      manual.fills += 1;
      manual.qtyClosed += qty;
      manual.volumeUsd += qty * raw.px;
    }
    const leg = legs.get(k) ?? legs.set(k, { qty: 0, cash: 0, lastPx: f.px, venue: f.venue, asset: f.asset }).get(k);
    const signed = f.side === 'buy' ? f.qty : -f.qty;
    leg.qty += signed;
    leg.cash -= signed * f.px;
    leg.lastPx = f.px;
    feesUsd += f.fee;
    volumeUsd += f.qty * f.px;
    slot(f.venue).feesUsd += f.fee;
    slot(f.venue).volumeUsd += f.qty * f.px;
  }
  let priceUsd = 0;
  let openLegs = 0;
  let markEstimated = false;
  for (const leg of legs.values()) {
    let value = leg.cash;
    if (Math.abs(leg.qty) >= 1e-9) {
      openLegs += 1;
      const m = mark(leg.venue, leg.asset);
      if (m == null) markEstimated = true;
      value += leg.qty * (m ?? leg.lastPx);
    }
    priceUsd += value;
    slot(leg.venue).priceUsd += value;
  }
  let fundingUsd = 0;
  for (const asset of new Set([...legs.values()].map((l) => l.asset))) {
    for (const { venue, usd } of store.assetFundingByVenue(asset, sinceTs)) {
      fundingUsd += usd;
      slot(venue).fundingUsd += usd;
    }
  }
  for (const v of Object.values(venues)) v.totalUsd = v.priceUsd - v.feesUsd + v.fundingUsd;
  const totalUsd = priceUsd - feesUsd + fundingUsd;
  return { sinceTs, totalUsd, priceUsd, feesUsd, fundingUsd, volumeUsd, costBps: volumeUsd > 0 ? -totalUsd / volumeUsd * 1e4 : null, openLegs, markEstimated, venues, manual };
}

/**
 * Riesgo de una cuenta AHORA, con todas sus posiciones (también las manuales): PnL abierto, distancia a liquidación y margen usado.
 * Usa el precio de marca del venue, el mismo que liquida; si no lo da, fallbackMark(asset). Lo que no se puede calcular va a null, nunca a 0:
 * un cero se leería como «sin riesgo». `alarm` usa los umbrales de aviso del vigilante.
 */
export function venueRisk({ account, fallbackMark = () => null, liqWarnPct, marginWarnPct }) {
  const positions = account.positions.map((p) => {
    const px = p.markPx > 0 ? p.markPx : fallbackMark(p.asset);
    return {
      asset: p.asset, qty: p.qty, entryPx: p.entryPx, markPx: px, liquidationPx: p.liquidationPx,
      unrealizedUsd: px != null && p.entryPx != null ? p.qty * (px - p.entryPx) : null,
      liqDistPct: px != null && p.liquidationPx != null ? Math.abs(px - p.liquidationPx) / px * 100 : null,
    };
  });
  const known = positions.filter((p) => p.unrealizedUsd != null);
  const dists = positions.map((p) => p.liqDistPct).filter((d) => d != null);
  const minLiqDistPct = dists.length ? Math.min(...dists) : null;
  const marginPct = account.accountValue > 0 ? account.maintenanceUsed / account.accountValue * 100 : null;
  return {
    positions,
    unrealizedUsd: known.length ? known.reduce((a, p) => a + p.unrealizedUsd, 0) : null,
    unrealizedPartial: known.length < positions.length,
    minLiqDistPct,
    marginPct,
    alarm: (minLiqDistPct != null && minLiqDistPct < liqWarnPct) || (positions.length > 0 && (marginPct == null || marginPct >= marginWarnPct)),
  };
}

export function farmingSummary({ store, now = Date.now() }) {
  const windows = { today: utcMidnight(now), d7: now - 7 * DAY };
  const venues = {};
  let firstTs = null;
  for (const v of VENUES) {
    const out = { fundingAvailable: FUNDING_VENUES.has(v) || store.venueFundingStats(v, 0).count > 0 };
    for (const [name, since] of Object.entries(windows)) {
      const f = store.venueFillStats(v, since);
      const fund = out.fundingAvailable ? store.venueFundingStats(v, since).amount : null;
      const net = f.fees - (fund ?? 0);
      out[name] = { volume: f.volume, fees: f.fees, fills: f.count, funding: fund, netCost: net, costPer10k: costPer10k(net, f.volume) };
    }
    const all = store.venueFillStats(v, 0);
    out.firstFillTs = all.firstTs;
    out.lastFillTs = all.lastTs;
    if (all.firstTs != null && (firstTs == null || all.firstTs < firstTs)) firstTs = all.firstTs;
    venues[v] = out;
  }
  const total = {};
  const cycles = store.recentRealCycles(windows.d7); // cycles closed in the last 7 days (superset of today)
  for (const name of Object.keys(windows)) {
    const volume = VENUES.reduce((a, v) => a + venues[v][name].volume, 0);
    const fees = VENUES.reduce((a, v) => a + venues[v][name].fees, 0);
    const funding = VENUES.reduce((a, v) => a + (venues[v][name].funding ?? 0), 0);
    const inWindow = cycles.filter((c) => c.exitTs >= windows[name]);
    const priced = inWindow.filter((c) => c.realPnlUsd != null && c.realFeesUsd != null);
    const pricePnl = priced.reduce((a, c) => a + (c.realPnlUsd + c.realFeesUsd), 0);
    const realCost = fees - funding - pricePnl;
    total[name] = {
      volume, fees, funding, netCost: fees - funding, costPer10k: costPer10k(fees - funding, volume),
      pricePnl, realCost, realCostPer10k: costPer10k(realCost, volume), cycles: { withReal: priced.length, withoutReal: inWindow.length - priced.length },
    };
  }
  // carry de funding: posiciones REALES cerradas en la ventana. Volumen y funding real de RISEx ya están en los totales de arriba (vienen de los
  // venues); aquí se separa el funding REAL del ESTIMADO (TxFlow no tiene endpoint de pagos) y se da el neto de la estrategia.
  const carryRows = store.recentRealCarry(windows.d7);
  const carry = { estimatedNote: true };
  for (const name of Object.keys(windows)) {
    const rows = carryRows.filter((r) => r.exitTs >= windows[name]);
    const sum = (f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
    carry[name] = {
      positions: rows.length, rotations: rows.filter((r) => r.reason === 'rotacion').length, hours: sum((r) => r.hours), volumeUsd: sum((r) => r.volumeUsd),
      fundingRealUsd: sum((r) => r.fundingRealUsd), fundingEstUsd: sum((r) => r.fundingEstUsd), feesUsd: sum((r) => r.feesUsd),
      pricePnlUsd: sum((r) => r.pricePnlUsd), netUsd: sum((r) => r.netUsd),
    };
  }
  const vip = store.venueFillStats('txflow', now - VIP_DAYS * DAY);
  const since = venues.txflow.firstFillTs;
  return {
    asOf: now, venues, total, carry,
    vip: {
      venue: 'txflow', tier: 'VIP 1', targetUsd: VIP1_VOLUME_USD, days: VIP_DAYS, volume14d: vip.volume,
      progress: Math.min(1, vip.volume / VIP1_VOLUME_USD), remaining: Math.max(0, VIP1_VOLUME_USD - vip.volume),
      // los datos empiezan cuando empezó el sondeo: con menos de 14 días de historial la cifra es un mínimo
      partial: since == null || since > now - VIP_DAYS * DAY, dataSince: since,
    },
    dataSince: firstTs,
  };
}
