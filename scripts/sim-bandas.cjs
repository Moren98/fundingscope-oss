#!/usr/bin/env node
// Simulación local de reglas de spread sobre capture/spreads-xau.csv.gz (ver scripts/export-spreads-vps.sh). No toca nada real.
// Ejecución modelada como la del ejecutor con first:'txflow': TxFlow IOC con límite a L1 de la señal; si el precio se fue más de `tol`
// USD no se ejecuta y no cuesta nada; RISEx cubre a L2 al precio del libro. Cada par paga comisiones taker y `hair` USD por profundidad.
const fs = require('node:fs');
const zlib = require('node:zlib');

const FEE_PAIR_BPS = 7.275;
const lines = zlib.gunzipSync(fs.readFileSync(process.argv[2] ?? 'capture/spreads-xau.csv.gz')).toString().trim().split('\n').slice(1);
const R = lines.map((l) => { const [ts, rb, ra, tb, ta] = l.split(',').map(Number); return { ts, rb, ra, tb, ta, d: (rb + ra) / 2 - (tb + ta) / 2, w: ra - rb + ta - tb, mid: (rb + ra + tb + ta) / 4 }; });
const iso = (t) => new Date(t).toISOString().slice(0, 16);

const centers = new Map();
function centerOf(W) { // mediana móvil de la diferencia, recalculada cada 5 min con la ventana W horas ANTERIOR (sin mirar al futuro)
  if (centers.has(W)) return centers.get(W);
  const out = new Float64Array(R.length).fill(NaN);
  let lo = 0, last = NaN, lastBucket = -1;
  for (let i = 0; i < R.length; i++) {
    const b = Math.floor(R[i].ts / 300000);
    if (b !== lastBucket) {
      lastBucket = b;
      while (R[lo].ts < R[i].ts - W * 36e5) lo++;
      if (R[i].ts - R[0].ts >= Math.min(W, 6) * 36e5) {
        const s = Float64Array.from({ length: i - lo }, (_, k) => R[lo + k].d).sort();
        last = s[s.length >> 1];
      }
    }
    out[i] = last;
  }
  centers.set(W, out);
  return out;
}
const at = (i, lag, end) => { let j = i; const t = R[i].ts + lag; while (j < end - 1 && R[j].ts < t) j++; return j; };

/** o: { W centro adaptable en horas (0 = bandas fijas lowF/highF), h media anchura, C confirmación ms, tol, cool, maxW, L1, L2, hair, from, to } */
function run(o) {
  const { W = 12, h = 3, C = 10000, tol = 1, cool = 30000, maxW = 1e9, L1 = 1000, L2 = 3000, hair = 0.3, from = 0, to = Infinity, lowF, highF } = o;
  const c = W ? centerOf(W) : null;
  let i0 = R.findIndex((r) => r.ts >= from); if (i0 < 0) return null;
  let end = R.findIndex((r) => r.ts >= to); if (end < 0) end = R.length;
  const res = { pairs: 0, vol: 0, fees: 0, cash: 0, miss: 0, attempts: 0, byDay: {} };
  let pos = 0, sinceK = 0, since = 0, next = 0, heldFrom = null;
  const pair = (r, p, into, n) => {
    const cash = (into > 0 ? p - r.ra : r.rb - p) - hair;
    const fee = r.mid * FEE_PAIR_BPS / 1e4;
    res.cash += cash * n; res.fees += fee * n; res.pairs += n; res.vol += 2 * r.mid * n;
    const k = iso(r.ts).slice(0, 10); const d = (res.byDay[k] ??= { vol: 0, net: 0 }); d.vol += 2 * r.mid * n; d.net += (cash - fee) * n;
  };
  for (let i = i0; i < end; i++) {
    const r = R[i];
    const ctr = W ? c[i] : 0;
    if (W && Number.isNaN(ctr)) continue;
    const low = W ? ctr - h : lowF, high = W ? ctr + h : highF;
    const kind = r.d <= low ? 1 : r.d >= high ? -1 : 0;
    if (kind !== sinceK) { sinceK = kind; since = r.ts; }
    if (!kind || kind === pos || r.ts < next || r.ts - since < C || r.w > maxW) continue;
    res.attempts += 1;
    const j1 = at(i, L1, end), j2 = at(i, L2, end);
    const p = kind > 0 ? R[j1].tb : R[j1].ta;
    const ok = kind > 0 ? p >= r.tb - tol : p <= r.ta + tol;
    if (!ok) { res.miss += 1; next = r.ts + 5000; continue; }
    pair(R[j2], p, kind, pos ? 2 : 1);
    pos = kind; next = R[j2].ts + cool; i = j2;
  }
  if (pos) { const x = R[end - 1]; pair(x, pos > 0 ? x.ta : x.tb, -pos, 1); }
  res.net = res.cash - res.fees; res.cost = res.vol ? -res.net / res.vol * 1e4 : NaN;
  return res;
}
module.exports = { R, run, iso };

if (require.main === module) {
  const t0 = R[0].ts, t1 = R.at(-1).ts, mid = Date.UTC(2026, 10, 5, 12);
  console.log('muestras', R.length, iso(t0), '->', iso(t1), 'dias', ((t1 - t0) / 864e5).toFixed(2));
  const grid = [];
  for (const W of [3, 6, 12, 24]) for (const h of [1.5, 2, 2.5, 3, 3.5, 4, 5]) for (const C of [0, 5000, 10000, 20000, 40000]) for (const tol of [0.3, 0.6, 1, 2]) for (const maxW of [1e9, 1.5]) grid.push({ W, h, C, tol, maxW });
  const line = (o, a, b) => `W${o.W} h${o.h} C${o.C / 1000} tol${o.tol} maxW${o.maxW > 100 ? '-' : o.maxW} | A vol ${(a.vol / 1e3).toFixed(0)}k coste ${a.cost.toFixed(2)} | B vol ${(b.vol / 1e3).toFixed(0)}k coste ${b.cost.toFixed(2)}`;
  const rows = grid.map((o) => ({ o, a: run({ ...o, to: mid }), b: run({ ...o, from: mid }) })).filter((x) => x.a.vol && x.b.vol);
  // robustez: se ordena por el PEOR de los dos tramos, no por la media
  for (const cap of [0, 0.5, 1, 1.5, 2]) {
    const ok = rows.filter((x) => Math.max(x.a.cost, x.b.cost) <= cap).sort((m, n) => Math.min(n.a.vol, n.b.vol) - Math.min(m.a.vol, m.b.vol)).slice(0, 4);
    console.log(`\n--- coste <= ${cap} pb en AMBOS tramos: ${ok.length ? '' : 'ninguna'}`);
    ok.forEach((x) => console.log(line(x.o, x.a, x.b)));
  }
  console.log('\n--- referencia con el mismo modelo: bandas fijas del articulo');
  for (const [lowF, highF] of [[4.5, 7.5], [3, 9]]) { const a = run({ W: 0, lowF, highF, C: 0, to: mid }), b = run({ W: 0, lowF, highF, C: 0, from: mid }); console.log(line({ W: 0, h: `${lowF}/${highF}`, C: 0, tol: 1, maxW: 1e9 }, a, b)); }
}
