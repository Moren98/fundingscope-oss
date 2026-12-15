#!/usr/bin/env bash
# SOLO LECTURA: resultado del paper de bandas (ciclos virtuales 'bands-sym' y 'bands-fund' de spread_cycles), por activo, modo y semiancho.
# Por grupo: nº de ciclos, primer y último ciclo (UTC), días observados (desde la primera entrada hasta ahora), ciclos por día, neto en pb por
# ciclo (capturado − comisiones) y por día, volumen en veces el nocional por día (ciclos/día × 4) y el neto por ciclo si la pata de RISEx
# fuera maker (comisiones de 10,55 pb en vez de 14,55; mismo precio: es una aproximación, la maker no siempre se ejecuta). No cambia nada. Desde la carpeta
# fundingscope, en cmd:
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\paper-bandas-vps.sh > paper-bandas.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  echo "===== PAPER DE BANDAS (ciclos virtuales, ejecución con latencia)"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const now = Date.now();
const iso = (t) => `${new Date(Number(t)).toISOString().slice(0, 19)}Z`;
const rows = db.prepare(`SELECT asset, rule, target_pct AS half, COUNT(*) AS n, SUM(captured_pp) AS captured, SUM(fees_pct) AS fees,
    MIN(entry_ts) AS first_ts, MAX(exit_ts) AS last_ts
  FROM spread_cycles WHERE mode = 'paper' AND rule LIKE 'bands-%' GROUP BY asset, rule, target_pct ORDER BY asset, rule, target_pct`).all();
const MAKER_SAVING_BPS = 4; // RISEx maker 1 pb en vez de 3, en la entrada y en la salida
const cols = ['activo', 'modo', 'semiancho_pb', 'ciclos', 'primero', 'ultimo', 'dias', 'ciclos_dia', 'neto_pb_ciclo', 'neto_pb_dia', 'volumen_x_dia', 'neto_pb_ciclo_maker'];
console.log(cols.join(' | '));
if (!rows.length) console.log('(sin ciclos de paper de bandas)');
for (const r of rows) {
  const n = Number(r.n);
  const days = (now - Number(r.first_ts)) / 86400e3;
  const perDay = days > 0 ? n / days : null;
  const netCycle = (Number(r.captured) - Number(r.fees)) / n * 100;
  console.log([
    r.asset, String(r.rule).replace('bands-', ''), r.half, n, iso(r.first_ts), iso(r.last_ts),
    days > 0 ? days.toFixed(2) : '—', perDay == null ? '—' : perDay.toFixed(2), netCycle.toFixed(2),
    perDay == null ? '—' : (netCycle * perDay).toFixed(2), perDay == null ? '—' : (perDay * 4).toFixed(2), (netCycle + MAKER_SAVING_BPS).toFixed(2),
  ].join(' | '));
}
db.close();
NODE
}
main </dev/null
