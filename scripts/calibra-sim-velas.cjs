// Local: en los días con libro real capturado, ¿cuánto se desvía el margen de las bandas medido con velas del medido con libro?
//   node scripts/calibra-sim-velas.cjs
// Series de la misma diferencia entre venues, en los mismos minutos: libro (la verdad), vela cruda y mediana de la diferencia de los últimos 3 y 5 minutos.
const fs = require('node:fs');
const zlib = require('node:zlib');

const FEE = 7.275;
const read = (f) => zlib.gunzipSync(fs.readFileSync(f)).toString().trim().split('\n').slice(1);
const medLast = (a, i, n) => { const s = a.slice(Math.max(0, i - n + 1), i + 1).sort((x, y) => x - y); return s[s.length >> 1]; };

function series(bookFile, asset) {
  const book = new Map();
  for (const l of read(bookFile)) {
    const [ts, rb, ra, tb, ta] = l.split(',').map(Number);
    book.set(Math.floor(ts / 60e3) * 60e3, { r: (rb + ra) / 2, t: (tb + ta) / 2, w: (ra - rb + ta - tb) / 2 });
  }
  const c = read(`capture/candles/${asset}.csv.gz`).map((l) => l.split(',')).filter((x) => x[1] && x[3]).map((x) => ({ ts: Number(x[0]), r: Number(x[1]), t: Number(x[3]) }));
  const raw = c.map((x) => (x.r - x.t) / x.r * 1e4);
  const rows = [];
  for (let i = 4; i < c.length; i++) {
    const b = book.get(c[i].ts);
    if (!b) continue;
    const mid = (b.r + b.t) / 2;
    rows.push({
      ts: c[i].ts, widthBps: b.w / mid * 1e4,
      libro: (b.r - b.t) / mid * 1e4,
      cruda: (c[i].r - c[i].t) / mid * 1e4,
      med3: medLast(raw, i, 3),
      med5: medLast(raw, i, 5),
    });
  }
  return rows;
}

function run(rows, key, W, h, lag) {
  let pos = 0, entry = 0, gross = 0, pairs = 0;
  const win = [];
  let lo = 0;
  for (let i = 0; i < rows.length - lag; i++) {
    while (rows[lo].ts < rows[i].ts - W * 36e5) lo++;
    if (rows[i].ts - rows[0].ts < 6 * 36e5) continue;
    const s = [];
    for (let k = lo; k < i; k += 3) s.push(rows[k][key]);
    s.sort((a, b) => a - b);
    const d = rows[i][key] - s[s.length >> 1];
    const want = d > h ? -1 : d < -h ? 1 : 0;
    if (!want || want === pos) continue;
    const x = rows[i + lag][key];
    if (pos) { gross += pos * (x - entry); pairs += 1; }
    pos = want; entry = x; pairs += 1;
  }
  return { pairs, margin: pairs ? gross / pairs - FEE : null };
}

for (const [asset, file, W, hs] of [['XAU', 'capture/spreads-xau.csv.gz', 12, [6.1, 8, 10, 12]], ['SPY', 'capture/spreads-spy.csv.gz', 3, [7, 10, 14]]]) {
  const rows = series(file, asset);
  const w = rows.map((r) => r.widthBps).sort((a, b) => a - b);
  const sd = (k) => { const d = rows.map((r) => r[k] - r.libro); const m = d.reduce((a, b) => a + b) / d.length; return Math.sqrt(d.reduce((a, b) => a + (b - m) ** 2, 0) / d.length); };
  console.log(`\n${asset}: ${rows.length} minutos · cruzar el libro cuesta p50 ${w[w.length >> 1].toFixed(2)} pb por par · ruido frente al libro: cruda ${sd('cruda').toFixed(2)} pb, med3 ${sd('med3').toFixed(2)} pb, med5 ${sd('med5').toFixed(2)} pb`);
  console.log('  h     serie   pares lag0  margen lag0 | pares lag1  margen lag1');
  for (const h of hs) for (const key of ['libro', 'cruda', 'med3', 'med5']) {
    const a = run(rows, key, W, h, 0), b = run(rows, key, W, h, 1);
    const f = (x) => (x == null ? '—' : x.toFixed(2));
    console.log(`  ${String(h).padEnd(5)} ${key.padEnd(6)} ${String(a.pairs).padStart(7)} ${f(a.margin).padStart(12)} | ${String(b.pairs).padStart(7)} ${f(b.margin).padStart(12)}`);
  }
}
