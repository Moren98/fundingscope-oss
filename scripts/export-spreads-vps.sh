#!/usr/bin/env bash
# SOLO LECTURA: vuelca la serie de spreads de un activo (FS_ASSET, por defecto XAU) (precios públicos de los libros, sin datos de la cuenta) en CSV comprimido por stdout.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\export-spreads-vps.sh > capture\spreads-xau.csv.gz"
main() {
  docker exec -i -e ASSET="${FS_ASSET:-XAU}" "${FS_CONTAINER:-fundingscope-engine-1}" nice -n 19 node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const zlib = require('node:zlib');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const out = ['ts,rb,ra,tb,ta'];
for (const r of db.prepare("SELECT ts, risex_bid a, risex_ask b, txflow_bid c, txflow_ask d FROM spreads WHERE asset=? ORDER BY ts").iterate(process.env.ASSET)) out.push(`${r.ts},${r.a},${r.b},${r.c},${r.d}`);
db.close();
process.stdout.write(zlib.gzipSync(out.join('\n')));
NODE
}
main </dev/null
