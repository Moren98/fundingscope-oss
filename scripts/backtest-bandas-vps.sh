#!/usr/bin/env bash
# SOLO LECTURA: simula sobre la serie `spreads` del VPS las bandas fijas en USD frente a la regla de percentiles actual. No envía órdenes
# ni escribe en la base. Corre con prioridad baja para no molestar al motor.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\backtest-bandas-vps.sh > diag3.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  echo "===== RELOJ"; timedatectl 2>/dev/null | grep -E 'synchronized|NTP service'; date -u +%T.%N
  echo "===== SIMULACION"
  docker exec -i "$C" nice -n 19 node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => new Date(Number(t)).toISOString().slice(0, 19);
const FEE_PAIR_BPS = 7.275; // RISEx taker 3 + TxFlow taker 4,275, por apertura o cierre de un par (medido en real)
const rows = db.prepare("SELECT ts, risex_bid rb, risex_ask ra, txflow_bid tb, txflow_ask ta, sell_risex_pct sp, buy_risex_pct bp FROM spreads WHERE asset='XAU' AND ts > ? ORDER BY ts").all(Date.UTC(2026, 10, 3));
for (const r of rows) { r.d = (r.rb + r.ra) / 2 - (r.tb + r.ta) / 2; r.mid = (r.rb + r.ra + r.tb + r.ta) / 4; }
console.log('muestras', rows.length, iso(rows[0].ts), '->', iso(rows.at(-1).ts));

const sorted = rows.map((r) => r.d).sort((a, b) => a - b);
const q = (p) => sorted[Math.floor(p / 100 * (sorted.length - 1))].toFixed(2);
console.log('\n--- diferencia de precio medio RISEx-TxFlow en USD (percentiles)');
console.log([1, 5, 10, 25, 50, 75, 90, 95, 99].map((p) => `p${p}=${q(p)}`).join(' '));
const pct = (f) => (rows.filter(f).length * 100 / rows.length).toFixed(1);
console.log(`bajo 2: ${pct((r) => r.d < 2)}% | 2-4,5: ${pct((r) => r.d >= 2 && r.d <= 4.5)}% | 4,5-7,5: ${pct((r) => r.d > 4.5 && r.d < 7.5)}% | 7,5-10: ${pct((r) => r.d >= 7.5 && r.d <= 10)}% | sobre 10: ${pct((r) => r.d > 10)}%`);
console.log('\n--- por dia: media, p10, p90 de la diferencia en USD y coste de cruzar el libro (USD, suma de las dos horquillas)');
const days = new Map();
for (const r of rows) { const k = iso(r.ts).slice(0, 10); (days.get(k) ?? days.set(k, []).get(k)).push(r); }
for (const [k, v] of days) {
  const s = v.map((r) => r.d).sort((a, b) => a - b);
  const w = v.map((r) => r.ra - r.rb + r.ta - r.tb).sort((a, b) => a - b);
  console.log(k, 'n', v.length, 'media', (s.reduce((a, b) => a + b, 0) / s.length).toFixed(2), 'p10', s[Math.floor(s.length * 0.1)].toFixed(2), 'p90', s[Math.floor(s.length * 0.9)].toFixed(2), 'horquilla_mediana', w[Math.floor(w.length / 2)].toFixed(2));
}

// Una «pierna» = abrir o cerrar un par de 1 XAU. pos +1 = largo RISEx / corto TxFlow; -1 = al revés.
function makeBook() {
  return {
    cash: 0, pairs: 0, fees: 0, vol: 0,
    trade(r, into) { // into=+1: compra RISEx y vende TxFlow; into=-1: lo contrario
      this.cash += into > 0 ? r.tb - r.ra : r.rb - r.ta;
      this.pairs += 1; this.fees += r.mid * FEE_PAIR_BPS / 1e4; this.vol += 2 * r.mid;
    },
  };
}
const at = (i, lag) => { // primera muestra con ts >= señal + lag
  let j = i; const t = rows[i].ts + lag;
  while (j < rows.length - 1 && rows[j].ts < t) j++;
  return j;
};
function report(name, b, pos, inMkt) {
  const last = rows.at(-1);
  if (pos) b.trade(last, -pos); // cierre final a mercado para no contar posición abierta como beneficio
  const net = b.cash - b.fees;
  console.log([name.padEnd(46), `pares ${String(b.pairs).padStart(4)}`, `vol ${(b.vol / 1000).toFixed(0).padStart(6)}k`, `bruto ${b.cash.toFixed(1).padStart(8)}`, `comis ${b.fees.toFixed(1).padStart(7)}`, `neto ${net.toFixed(1).padStart(8)}`, `coste ${(-net / b.vol * 1e4).toFixed(2).padStart(6)} pb`, `en mercado ${(inMkt * 100).toFixed(0)}%`].join(' | '));
}
/** Bandas: flip = cierra y reabre al revés en cada banda; sin flip solo se abre largo RISEx en la banda baja y se cierra en la alta. confirm = ms seguidos en banda. */
function bands({ low, high, lag, flip = true, confirm = 0 }) {
  const b = makeBook(); let pos = 0, since = null, sinceKind = 0, held = 0;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (pos) held += r.ts - rows[i - 1].ts;
    const kind = r.d <= low ? 1 : r.d >= high ? -1 : 0;
    if (kind !== sinceKind) { sinceKind = kind; since = r.ts; }
    if (!kind || kind === pos || r.ts - since < confirm) continue;
    if (!flip && kind < 0 && !pos) continue;
    const j = at(i, lag), x = rows[j];
    if (pos) b.trade(x, -pos);
    if (flip || kind > 0) { b.trade(x, kind); pos = kind; } else pos = 0;
    i = j;
  }
  return [b, pos, held / (rows.at(-1).ts - rows[0].ts)];
}
/** Regla actual: percentil P de 24 h sobre el spread ejecutable, filtro de valor esperado P75, objetivo target% de comisiones, 60 s entre ciclos. */
const thrCache = new Map();
function percentiles({ P = 95, target = 130, ev = true, lag }) {
  const fees = 2 * FEE_PAIR_BPS / 100, need = target * fees / 100;
  const b = makeBook(); let cyc = null, next = null, thr = null, thrTs = -Infinity, lo = 0, cool = 0, held = 0;
  const pick = (a, p) => a[Math.min(a.length - 1, Math.floor(p / 100 * (a.length - 1)))];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (cyc) held += r.ts - rows[i - 1].ts;
    if (r.ts - thrTs >= 300000) {
      const key = Math.floor(r.ts / 300000);
      if (thrCache.has(key)) thr = thrCache.get(key);
      else {
        while (rows[lo].ts < r.ts - 864e5) lo++;
        if (r.ts - rows[lo].ts >= 216e5) {
          const w = rows.slice(lo, i); const s = Float64Array.from(w, (x) => x.sp).sort(), u = Float64Array.from(w, (x) => x.bp).sort();
          thr = { sell: pick(s, P), buy: pick(u, P), sellEv: pick(s, 75), buyEv: pick(u, 75) };
          thrCache.set(key, thr);
        }
      }
      thrTs = r.ts;
    }
    if (cyc) {
      if (cyc.entry + (cyc.dir > 0 ? r.sp : r.bp) >= need) { const j = at(i, lag); b.trade(rows[j], -cyc.dir); next = -cyc.dir; cyc = null; cool = rows[j].ts + 60000; i = j; }
      continue;
    }
    if (!thr || r.ts < cool) continue;
    for (const dir of next ? [next] : [1, -1]) {
      const v = dir > 0 ? r.bp : r.sp;
      if (v < (dir > 0 ? thr.buy : thr.sell)) continue;
      if (ev && v + (dir > 0 ? thr.sellEv : thr.buyEv) < need) continue;
      const j = at(i, lag); b.trade(rows[j], dir); cyc = { dir, entry: v }; i = j; break;
    }
  }
  return [b, cyc?.dir ?? 0, held / (rows.at(-1).ts - rows[0].ts)];
}
for (const lag of [0, 3000, 6000]) {
  console.log(`\n--- 1 XAU, ejecucion ${lag / 1000} s despues de la señal (bruto, comisiones y neto en USD)`);
  report('percentiles P95 objetivo 130 con filtro (actual)', ...percentiles({ lag }));
  report('percentiles P95 objetivo 130 sin filtro', ...percentiles({ lag, ev: false }));
  report('bandas 4,5/7,5 con vuelta (Estrategia 1)', ...bands({ low: 4.5, high: 7.5, lag }));
  report('bandas 4,5/7,5 solo largo RISEx (oro de Estrategia 2)', ...bands({ low: 4.5, high: 7.5, lag, flip: false }));
  report('bandas 3/9 solo largo RISEx', ...bands({ low: 3, high: 9, lag, flip: false }));
  for (const [low, high] of [[4, 8], [3.5, 8.5], [3, 9], [2.5, 9.5], [2, 10]]) report(`bandas ${low}/${high} con vuelta`, ...bands({ low, high, lag }));
  for (const [low, high] of [[4.5, 7.5], [3.5, 8.5], [3, 9]]) report(`bandas ${low}/${high} con vuelta, confirma 10 s`, ...bands({ low, high, lag, confirm: 10000 }));
}

console.log('\n--- de donde salen los 3 s: orden enviada y fill, por op real de XAU (precios: libro al enviar y al fill)');
const rowAt = db.prepare("SELECT risex_bid||'/'||risex_ask||' tx '||txflow_bid||'/'||txflow_ask b FROM spreads WHERE asset='XAU' AND ts<=? ORDER BY ts DESC LIMIT 1");
const ops = db.prepare("SELECT o.id, o.created_ts, f.venue, f.side, round(sum(f.qty),4) qty, round(sum(f.qty*f.px)/sum(f.qty),3) vwap, min(f.ts) fill_ts, max(f.liquidity) liq, (SELECT min(ts) FROM op_orders x WHERE x.op_id=o.id AND x.venue=f.venue) sent_ts FROM ops o JOIN venue_fills f ON f.op_id=o.id WHERE o.asset='XAU' AND o.created_ts>? AND f.liquidity='taker' GROUP BY o.id,f.venue,f.side ORDER BY o.created_ts").all(Date.UTC(2026, 10, 4));
console.log('creada | venue | lado | qty | vwap | ms_op_a_envio | ms_envio_a_fill | libro_envio | libro_fill');
for (const o of ops.slice(-36)) console.log([iso(o.created_ts), o.venue, o.side, o.qty, o.vwap, o.sent_ts - o.created_ts, o.fill_ts - o.sent_ts, rowAt.get(o.sent_ts)?.b, rowAt.get(o.fill_ts)?.b].join(' | '));

console.log('\n--- XAG');
for (const r of db.prepare("SELECT asset, venue, count(*) n, round(avg(apr),2) apr, round(min(apr),2) mn, round(max(apr),2) mx FROM funding_rates WHERE asset LIKE 'XA%' GROUP BY 1,2").all()) console.log(Object.values(r).join(' | '));
db.close();
NODE
  echo "===== FIN"
}
main </dev/null
