// Universo del carry: ranking de TODOS los activos comunes a RISEx y TxFlow por funding (solo lectura, no abre nada) y
// vigilante del boost de puntos de RISEx.
//
// Convención: el APR de funding es % anual del nocional, positivo = los largos pagan a los cortos (como en fundingscan.js).
//   dirección «sellRisex» = corto en RISEx + largo en TxFlow: cobra  aprRisex - aprTxflow.
//   dirección «buyRisex»  = largo en RISEx + corto en TxFlow: cobra  aprTxflow - aprRisex.
// Ambas patas pueden cobrar y pagar a la vez, lo que cuenta es la diferencia (delta-neutral).
//
// Fuentes del promedio de 24 h:
//  - RISEx publica su histórico horario (/funding-rate-history): el promedio sale ya, sin esperar.
//  - TxFlow NO tiene histórico público (fundingHistory da «not allowed»): el promedio sale de las lecturas que guarda el
//    escáner en `funding_rates`. Hasta tener `minCoverageH` horas de muestras, el activo sale marcado «parcial» y nunca como candidato.
//
// Veredicto:
//  - 'candidato': promedio 24 h >= max(minApr, APR de equilibrio), el actual en el mismo sentido y >= minApr/2, y cobertura completa.
//  - 'vigilar'  : promedio 24 h >= minApr pero no cubre comisiones, o el actual flojea, o la cobertura es parcial.
//  - 'no'       : el resto.
// APR de equilibrio = comisiones de ida y vuelta (%) × feeSafety × 8760 / horas esperadas de mantenimiento (el carry
// tiene que pagar las comisiones con margen dentro de ese plazo).

const HOUR_MS = 3600 * 1000;
const YEAR_H = 8760;
const SETTING = 'boost_state';

export const UNIVERSE_DEFAULTS = {
  minApr: 5, // APR neto mínimo del promedio 24 h
  expectedHoldH: 72,
  feeSafety: 1.2,
  minCoverageH: 20, // horas de muestras para fiarse de un promedio
  feesRoundTripPct: 0.1455, // taker en ambos venues, ida y vuelta (2 × (3 + 4,275) pb)
};

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null);
const aprOf = (rate, intervalMs) => (intervalMs > 0 && Number.isFinite(rate) ? rate * (YEAR_H * HOUR_MS / intervalMs) * 100 : NaN);

/** Resume una serie [{ts, apr}] ordenada: promedio, último, horas cubiertas, muestras. */
export function summarize(series, now, windowH = 24) {
  const since = now - windowH * HOUR_MS;
  const rows = series.filter((r) => r.ts >= since && Number.isFinite(r.apr)).sort((a, b) => a.ts - b.ts);
  if (!rows.length) return { n: 0, avg: NaN, last: NaN, coverageH: 0 };
  return {
    n: rows.length,
    avg: mean(rows.map((r) => r.apr)),
    last: rows[rows.length - 1].apr,
    coverageH: (rows[rows.length - 1].ts - rows[0].ts) / HOUR_MS,
  };
}

/** Evaluación pura de un activo a partir de los resúmenes de cada venue. */
export function evaluateAsset(asset, risex, txflow, opts = {}) {
  const o = { ...UNIVERSE_DEFAULTS, ...opts };
  const breakevenApr = (o.feesRoundTripPct * o.feeSafety * YEAR_H) / o.expectedHoldH;
  const dirs = [
    { direction: 'sellRisex', avg: risex.avg - txflow.avg, cur: risex.last - txflow.last },
    { direction: 'buyRisex', avg: txflow.avg - risex.avg, cur: txflow.last - risex.last },
  ].filter((d) => Number.isFinite(d.avg) || Number.isFinite(d.cur));
  if (!dirs.length) return { asset, verdict: 'no', reason: 'sin datos de funding', breakevenApr: round(breakevenApr) };
  // mejor dirección: la de mayor promedio (si falta, por el actual)
  dirs.sort((a, b) => (Number.isFinite(b.avg) ? b.avg : b.cur) - (Number.isFinite(a.avg) ? a.avg : a.cur));
  const d = dirs[0];
  const coverageH = Math.min(risex.coverageH ?? 0, txflow.coverageH ?? 0);
  const partial = !(coverageH >= o.minCoverageH) || !Number.isFinite(d.avg);
  const avg = Number.isFinite(d.avg) ? d.avg : NaN;
  const sameSign = Number.isFinite(d.cur) && d.cur >= o.minApr / 2;
  let verdict = 'no';
  let reason = 'promedio 24 h por debajo del mínimo';
  if (Number.isFinite(avg) && avg >= o.minApr) {
    if (partial) { verdict = 'vigilar'; reason = `cobertura parcial (${round(coverageH, 1)} h de ${o.minCoverageH} h)`; }
    else if (avg < breakevenApr) { verdict = 'vigilar'; reason = `no cubre comisiones (equilibrio ${round(breakevenApr, 1)} %)`; }
    else if (!sameSign) { verdict = 'vigilar'; reason = 'el funding actual flojea o va en contra'; }
    else { verdict = 'candidato'; reason = 'promedio 24 h y actual por encima del equilibrio'; }
  } else if (!Number.isFinite(avg) && Number.isFinite(d.cur) && d.cur >= o.minApr) {
    verdict = 'vigilar';
    reason = 'solo hay lectura actual (sin promedio 24 h)';
  }
  const expectedUsdPer10k = Number.isFinite(avg) ? (avg / 100) * 10000 * (24 / YEAR_H) : null; // USD/día por 10k de nocional por pata
  return {
    asset, verdict, reason, direction: d.direction,
    avgApr: round(avg), curApr: round(d.cur), breakevenApr: round(breakevenApr),
    usdPerDayPer10k: round(expectedUsdPer10k),
    coverageH: round(coverageH, 1),
    risex: { avg: round(risex.avg), cur: round(risex.last), n: risex.n },
    txflow: { avg: round(txflow.avg), cur: round(txflow.last), n: txflow.n },
  };
}

const ORDER = { candidato: 0, vigilar: 1, no: 2 };

/**
 * Analiza el universo. `readRows(asset, venue, sinceTs)` devuelve [{ts, apr}] guardadas (store.fundingRatesSince).
 * RISEx completa lo que falte con su histórico (una llamada por activo, solo si la cobertura guardada es corta).
 */
export async function analyzeUniverse({ venues, assets, readRows, now = Date.now, opts = {}, log = () => {}, boosts = [], gapMs = 0 }) {
  const t = now();
  const since = t - 24 * HOUR_MS;
  const boostOf = new Map(boosts.map((b) => [b.asset, b]));
  const out = [];
  for (const asset of assets) {
    try {
      let rxRows = readRows(asset, 'risex', since).map((r) => ({ ts: r.ts, apr: r.apr }));
      const covered = rxRows.length ? (rxRows[rxRows.length - 1].ts - rxRows[0].ts) / HOUR_MS : 0;
      if (covered < (opts.minCoverageH ?? UNIVERSE_DEFAULTS.minCoverageH) && venues.risex.fundingHistory) {
        try {
          const hist = await venues.risex.fundingHistory(asset);
          const fromHist = hist.map((h) => ({ ts: h.ts, apr: aprOf(h.rate, h.intervalMs) }));
          rxRows = [...fromHist, ...rxRows];
        } catch (e) { log(`[universo] histórico RISEx ${asset}: ${e?.message ?? e}`); }
      }
      const txRows = readRows(asset, 'txflow', since).map((r) => ({ ts: r.ts, apr: r.apr }));
      const ev = evaluateAsset(asset, summarize(rxRows, t), summarize(txRows, t), opts);
      const b = boostOf.get(asset);
      if (b) ev.boost = { pct: b.pct, endsAt: b.endsAt, active: b.active };
      out.push(ev);
    } catch (e) {
      log(`[universo] ${asset}: ${e?.message ?? e}`);
    }
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
  }
  return out.sort((a, b) => (ORDER[a.verdict] - ORDER[b.verdict]) || ((b.avgApr ?? -1e9) - (a.avgApr ?? -1e9)));
}

const fmtDate = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function boostMessage(b, ev) {
  const win = b.endsAt ? `hasta ${fmtDate(b.endsAt)}` : 'sin fecha de fin';
  const start = b.active ? '' : ` (empieza ${fmtDate(b.startsAt)})`;
  const carry = ev && Number.isFinite(ev.avgApr)
    ? `Carry ${ev.asset}: promedio 24 h ${ev.avgApr} % APR, actual ${ev.curApr} % (${ev.verdict}).`
    : `Carry ${b.asset}: sin datos de funding todavía.`;
  return `RISEx: boost de puntos +${b.pct} % en ${b.asset}, ${win}${start}. ${carry}`;
}

/**
 * Vigilante del boost de puntos de RISEx. Un aviso por (activo, boost, fin); si el porcentaje o el fin cambian, avisa de nuevo.
 * El estado persiste en settings para no repetir el aviso tras un reinicio. tick() nunca lanza.
 */
export function createBoostWatcher({ venues, store, alert, evaluate = async () => null, now = Date.now, log = () => {} }) {
  const load = () => { try { return store.getSetting(SETTING, {}) ?? {}; } catch { return {}; } };
  const save = (s) => { try { store.setSetting(SETTING, s); } catch (e) { log(`[boost] no se pudo guardar el estado: ${e?.message ?? e}`); } };
  async function tick() {
    try {
      const list = await venues.risex.boosts();
      const state = load();
      const next = {};
      for (const b of list) {
        const sig = `${b.pct}|${b.endsAt ?? 0}`;
        next[b.asset] = sig;
        if (state[b.asset] === sig) continue;
        let ev = null;
        try { ev = await evaluate(b.asset); } catch { /* el aviso sale igualmente, sin datos de carry */ }
        await alert('risex_boost', `${b.asset}:${sig}`, boostMessage(b, ev));
      }
      save(next); // los boosts terminados desaparecen del estado
      return list;
    } catch (e) {
      log(`[boost] ${e?.message ?? e}`);
      return [];
    }
  }
  return { tick };
}

/** Texto para Telegram (/candidatos): candidatos y vigilar, más los boosts activos. */
export function candidatesText(rows, max = 12) {
  const pick = (v) => rows.filter((r) => r.verdict === v);
  const line = (r) => `${r.asset} ${r.direction === 'sellRisex' ? 'corto RISEx' : 'largo RISEx'}: 24 h ${r.avgApr ?? '?'} % · ahora ${r.curApr ?? '?'} % · equilibrio ${r.breakevenApr} %${r.boost ? ` · boost +${r.boost.pct} %` : ''}`;
  const parts = [];
  const c = pick('candidato');
  parts.push(c.length ? `Candidatos (${c.length}):\n${c.slice(0, max).map(line).join('\n')}` : 'Candidatos: ninguno ahora mismo.');
  const w = pick('vigilar').slice(0, max);
  if (w.length) parts.push(`A vigilar:\n${w.map((r) => `${line(r)} (${r.reason})`).join('\n')}`);
  const b = rows.filter((r) => r.boost);
  if (b.length) parts.push(`Boost de puntos en RISEx: ${b.map((r) => `${r.asset} +${r.boost.pct} %`).join(', ')}`);
  parts.push('APR anual del nocional por pata. Solo informativo: no abre nada.');
  return parts.join('\n\n');
}
