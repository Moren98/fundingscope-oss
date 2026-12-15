#!/usr/bin/env bash
# SOLO LECTURA: vuelca lo grabado en record_books (precios públicos de los libros, sin datos de la cuenta) en CSV comprimido por stdout.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\export-record-vps.sh > capture\record-books.csv.gz"
main() {
  docker exec -i "${FS_CONTAINER:-fundingscope-engine-1}" nice -n 19 node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const zlib = require('node:zlib');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const out = ['asset,ts,rb,ra,tb,ta,rbuy,rsell,tbuy,tsell'];
const n = (x) => (x == null ? '' : +x.toFixed(3));
for (const r of db.prepare('SELECT * FROM record_books ORDER BY asset, ts').iterate()) {
  out.push(`${r.asset},${r.ts},${r.risex_bid},${r.risex_ask},${r.txflow_bid},${r.txflow_ask},${n(r.risex_buy_bps)},${n(r.risex_sell_bps)},${n(r.txflow_buy_bps)},${n(r.txflow_sell_bps)}`);
}
db.close();
process.stdout.write(zlib.gzipSync(out.join('\n')));
NODE
}
main </dev/null
