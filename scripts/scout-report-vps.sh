#!/usr/bin/env bash
# SOLO LECTURA: ranking de pares con lo que ha recogido el explorador (scout_books). No cambia nada.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\scout-report-vps.sh > diag-scout.log 2>&1"
# oscila = p90 - p10 de la diferencia entre venues; idas = veces al día que cruza de una banda a la contraria (±6 pb de su mediana móvil);
# horq = suma de horquillas; fondo = USD disponibles en el mejor precio de TxFlow (mediana). Una ida y vuelta paga 14,55 pb de comisiones.
main() {
  docker exec -i "${FS_CONTAINER:-fundingscope-engine-1}" nice -n 19 node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const rows = db.prepare('SELECT asset, ts, risex_bid rb, risex_ask ra, txflow_bid tb, txflow_ask ta, txflow_bid_sz bs, txflow_ask_sz az FROM scout_books ORDER BY asset, ts').all();
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
const by = new Map();
for (const r of rows) (by.get(r.asset) ?? by.set(r.asset, []).get(r.asset)).push(r);
const out = [];
for (const [asset, v] of by) {
  if (v.length < 50) continue;
  const mid = v.map((r) => (r.rb + r.ra + r.tb + r.ta) / 4);
  const gap = v.map((r, i) => ((r.rb + r.ra) / 2 - (r.tb + r.ta) / 2) / mid[i] * 1e4);
  const width = v.map((r, i) => (r.ra - r.rb + r.ta - r.tb) / mid[i] * 1e4);
  const depth = v.map((r, i) => Math.min(r.bs, r.az) * mid[i]);
  let side = 0, cross = 0;
  gap.forEach((g, i) => {
    const c = med(gap.slice(Math.max(0, i - 120), i + 1));
    const k = g <= c - 6 ? 1 : g >= c + 6 ? -1 : 0;
    if (k && k !== side) { if (side) cross += 1; side = k; }
  });
  const days = (v.at(-1).ts - v[0].ts) / 864e5 || 1;
  out.push({ asset, n: v.length, oscila: q(gap, 0.9) - q(gap, 0.1), horq: med(width), idas: cross / days, fondo: med(depth), usable: width.filter((w) => w <= 3.7).length / width.length * 100 });
}
out.sort((a, b) => b.idas - a.idas);
console.log('filas', rows.length, 'activos', by.size, rows.length ? `${new Date(rows[0].ts).toISOString()} ...` : '');
console.log('activo | muestras | oscila pb | horq pb | idas/dia | fondo USD | % tiempo con horq <= 3,7 pb');
for (const r of out) console.log([r.asset, r.n, r.oscila.toFixed(1), r.horq.toFixed(1), r.idas.toFixed(1), r.fondo.toFixed(0), r.usable.toFixed(0)].join(' | '));
db.close();
NODE
}
main </dev/null
