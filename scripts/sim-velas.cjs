// Local: regla de bandas sobre velas de 1 m (capture/candles, ver download-candles.mjs). No toca nada real.
//   node scripts/sim-velas.cjs [ACTIVO,ACTIVO...]
// El cierre de TxFlow es un trade: rebota entre bid y ask y con él salen el triple de señales falsas. Con la mediana de la diferencia de los últimos
// 3 minutos, número de pares y margen se parecen a los del libro real en XAU y SPY (scripts/calibra-sim-velas.cjs); solo hay 4 días para comprobarlo.
// MARGEN = lo capturado menos comisiones, en pb de precio por par ejecutado, ANTES de cruzar el libro: las velas no traen horquilla.
// COSTE = (CROSS − margen) / 2, en pb del volumen, con CROSS supuesto igual para todos: es una criba, la horquilla real de cada activo sale del explorador.
// La anchura y la ventana se eligen en la primera mitad de los datos y se miden en la segunda, que no se ha usado para elegir.
const fs = require('node:fs');
const zlib = require('node:zlib');

const FEE_PAIR_BPS = 7.275;
const CROSS_BPS = 1; // XAU 0,31 y SPY 0,88 de horquilla mediana capturada, más algo de profundidad
const NOTIONAL = 8000; // USD por pata, lo que son hoy 2 XAU
const GRID_H = [6, 7, 8, 10, 12, 15, 20];
const GRID_W = [3, 12];
const DAY = 864e5;
const dir = 'capture/candles';
const only = process.argv[2]?.split(',');
const med3 = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

function load(asset) {
  const c = [];
  for (const l of zlib.gunzipSync(fs.readFileSync(`${dir}/${asset}.csv.gz`)).toString().trim().split('\n').slice(1)) {
    const [ts, rc, , tc] = l.split(',');
    if (!rc || !tc) continue; // no filtrar por trades de TxFlow: quitar los minutos quietos cambia la serie y deja de cuadrar con el libro
    c.push({ ts: Number(ts), gap: (Number(rc) - Number(tc)) / Number(rc) * 1e4 });
  }
  const rows = [];
  for (let i = 2; i < c.length; i++) {
    if (c[i].ts - c[i - 2].ts > 10 * 60e3) continue; // hueco de datos
    rows.push({ ts: c[i].ts, gap: med3(c[i].gap, c[i - 1].gap, c[i - 2].gap) });
  }
  return rows;
}

// mediana de las W horas anteriores, sin mirar al futuro, recalculada cada 15 minutos sobre una muestra de 1 de cada 3
function centers(rows, W) {
  const out = new Float64Array(rows.length).fill(NaN);
  let lo = 0, last = NaN, bucket = -1;
  for (let i = 0; i < rows.length; i++) {
    const b = Math.floor(rows[i].ts / 9e5);
    if (b !== bucket) {
      bucket = b;
      while (rows[lo].ts < rows[i].ts - W * 36e5) lo++;
      last = NaN;
      if (i - lo >= W * 20) {
        const s = [];
        for (let k = lo; k < i; k += 3) s.push(rows[k].gap);
        s.sort((x, y) => x - y);
        last = s[s.length >> 1];
      }
    }
    out[i] = last;
  }
  return out;
}

function run(rows, c, h, from, to) {
  let pos = 0, entry = 0, gross = 0, pairs = 0;
  for (let i = from; i < to; i++) {
    if (!Number.isFinite(c[i])) continue;
    const d = rows[i].gap - c[i];
    const want = d > h ? -1 : d < -h ? 1 : 0; // diferencia alta: vender RISEx y comprar TxFlow
    if (!want || want === pos) continue;
    if (pos) { gross += pos * (rows[i].gap - entry); pairs += 1; }
    pos = want; entry = rows[i].gap; pairs += 1;
  }
  const days = to > from ? (rows[to - 1].ts - rows[from].ts) / DAY : 0;
  return { pairs, days, margin: pairs ? gross / pairs - FEE_PAIR_BPS : null, volDay: days ? pairs * 2 * NOTIONAL / days : 0 };
}
const costOf = (m) => (CROSS_BPS - m) / 2;
const usdDay = (r) => r.volDay * -costOf(r.margin) / 1e4;

const assets = fs.readdirSync(dir).filter((f) => f.endsWith('.csv.gz')).map((f) => f.slice(0, -7)).filter((a) => !only || only.includes(a));
const out = [];
for (const asset of assets) {
  const rows = load(asset);
  const span = rows.length ? (rows.at(-1).ts - rows[0].ts) / DAY : 0;
  if (span < 30 || rows.length < 10000) { out.push({ asset, skip: `${rows.length} minutos en ${span.toFixed(0)} días` }); continue; }
  const half = rows.length >> 1;
  const cs = Object.fromEntries(GRID_W.map((W) => [W, centers(rows, W)]));
  // la regla con más volumen entre las que en la primera mitad pagan comisiones y cruce
  let best = null;
  for (const W of GRID_W) for (const h of GRID_H) {
    const a = run(rows, cs[W], h, 0, half);
    if (a.pairs < 20 || a.margin < CROSS_BPS) continue;
    if (!best || a.volDay > best.a.volDay) best = { W, h, a };
  }
  if (!best) { out.push({ asset, skip: 'ninguna regla paga sus costes en la primera mitad' }); continue; }
  const b = run(rows, cs[best.W], best.h, half, rows.length);
  out.push({ asset, span, W: best.W, h: best.h, a: best.a, b });
}
const f = (x, n = 2) => (x == null ? '—' : x.toFixed(n));
const k = (x) => `${Math.round(x / 1e3)}k`;
console.log('activo   días  W   h | 1ª mitad: margen vol/día | 2ª mitad: pares margen vol/día coste pb  $/día');
for (const r of out.filter((x) => !x.skip).sort((p, q) => usdDay(q.b) - usdDay(p.b))) {
  console.log(`${r.asset.padEnd(8)} ${r.span.toFixed(0).padStart(3)} ${String(r.W).padStart(3)} ${String(r.h).padStart(3)} | ${f(r.a.margin).padStart(14)} ${k(r.a.volDay).padStart(7)} | ${String(r.b.pairs).padStart(13)} ${f(r.b.margin).padStart(6)} ${k(r.b.volDay).padStart(7)} ${f(costOf(r.b.margin)).padStart(8)} ${f(usdDay(r.b), 1).padStart(6)}`);
}
for (const r of out.filter((x) => x.skip)) console.log(r.asset.padEnd(8), r.skip);

// XAU con una regla de ejemplo (±10 pb, mediana de 6 h), por tramos de 30 días: ¿un backtest corto es representativo?
if (assets.includes('XAU')) {
  const rows = load('XAU');
  const c = centers(rows, 6);
  console.log('\nXAU ±10 pb / 6 h por tramos');
  console.log('tramo        pares margen  vol/día coste pb  $/día');
  const t0 = rows[0].ts;
  for (let t = t0; t < rows.at(-1).ts; t += 30 * DAY) {
    const from = rows.findIndex((r) => r.ts >= t);
    let to = rows.findIndex((r) => r.ts >= t + 30 * DAY);
    if (to < 0) to = rows.length;
    const r = run(rows, c, 10, from, to);
    console.log(`${new Date(t).toISOString().slice(0, 10)} ${String(r.pairs).padStart(7)} ${f(r.margin).padStart(6)} ${k(r.volDay).padStart(8)} ${f(costOf(r.margin)).padStart(8)} ${f(usdDay(r), 1).padStart(6)}`);
  }
  for (const h of GRID_H) {
    const r = run(rows, c, h, 0, rows.length);
    console.log(`h ${String(h).padStart(2)}: pares ${String(r.pairs).padStart(5)} margen ${f(r.margin).padStart(6)} vol/día ${k(r.volDay).padStart(6)} coste ${f(costOf(r.margin)).padStart(6)} pb  $/día ${f(usdDay(r), 1)}`);
  }
}
