// Local: ¿la diferencia entre venues calculada con velas de 1 m se parece a la del libro real capturado?
//   node scripts/calibra-velas.cjs capture/spreads-xau.csv.gz capture/candles/XAU.csv.gz
const fs = require('node:fs');
const zlib = require('node:zlib');

const read = (f) => zlib.gunzipSync(fs.readFileSync(f)).toString().trim().split('\n').slice(1);
const [bookFile, candleFile] = process.argv.slice(2);

// libro: último dato de cada minuto, igual que el cierre de una vela
const book = new Map();
for (const l of read(bookFile)) {
  const [ts, rb, ra, tb, ta] = l.split(',').map(Number);
  book.set(Math.floor(ts / 60e3) * 60e3, { r: (rb + ra) / 2, t: (tb + ta) / 2 });
}
const pairs = [];
for (const l of read(candleFile)) {
  const [ts, rc, rv, tc, tv, tn] = l.split(',');
  const b = book.get(Number(ts));
  if (!b || !rc || !tc) continue;
  pairs.push({ ts: Number(ts), bookGap: b.r - b.t, candleGap: rc - tc, rErr: rc - b.r, tErr: tc - b.t, tn: Number(tn), rv: Number(rv) });
}
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor((s.length - 1) * p)]; };
const line = (lab, a) => console.log(lab.padEnd(26), 'p5', q(a, .05).toFixed(3), 'p50', q(a, .5).toFixed(3), 'p95', q(a, .95).toFixed(3));
function corr(x, y) {
  const mx = x.reduce((a, b) => a + b) / x.length, my = y.reduce((a, b) => a + b) / y.length;
  let n = 0, dx = 0, dy = 0;
  for (let i = 0; i < x.length; i++) { n += (x[i] - mx) * (y[i] - my); dx += (x[i] - mx) ** 2; dy += (y[i] - my) ** 2; }
  return n / Math.sqrt(dx * dy);
}
console.log('minutos comunes', pairs.length);
for (const [lab, set] of [['todos', pairs], ['TxFlow con >=3 trades', pairs.filter((p) => p.tn >= 3)], ['RISEx con volumen', pairs.filter((p) => p.rv > 0)]]) {
  if (set.length < 10) continue;
  console.log(`--- ${lab} (${set.length})`);
  line('gap libro', set.map((p) => p.bookGap));
  line('gap velas', set.map((p) => p.candleGap));
  line('velas - libro', set.map((p) => p.candleGap - p.bookGap));
  line('RISEx vela - mid', set.map((p) => p.rErr));
  line('TxFlow vela - mid', set.map((p) => p.tErr));
  console.log('correlación gap', corr(set.map((p) => p.bookGap), set.map((p) => p.candleGap)).toFixed(3));
}
