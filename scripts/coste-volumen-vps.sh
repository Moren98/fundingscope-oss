#!/usr/bin/env bash
# SOLO LECTURA: coste por volumen de los ciclos reales de spread, por activo y por día UTC (y total por activo).
# Por grupo: nº de ciclos y motivos de cierre, volumen operado en USD (|qty| × px de los fills de las ops del ciclo),
# resultado en USD (real, y el estimado si aún no hay real), coste en pb del volumen (= -resultado / volumen × 1e4) y
# deslizamiento medio de entrada y de salida en pb. No cambia nada ni imprime la cuenta. Desde la carpeta fundingscope, en cmd:
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\coste-volumen-vps.sh > coste-volumen.log 2>&1"
# Días a mirar (7 por defecto): cmd /c "ssh root@<tu-vps> ""FS_COSTE_DIAS=14 bash -s"" < scripts\coste-volumen-vps.sh"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  local D="${FS_COSTE_DIAS:-7}"
  case "$D" in ''|*[!0-9]*) echo "FS_COSTE_DIAS debe ser un número entero de días"; return 1;; esac
  date -u
  echo "===== COSTE POR VOLUMEN (ciclos reales cerrados en los últimos $D días)"
  docker exec -i -e FS_COSTE_DIAS="$D" "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const days = Number(process.env.FS_COSTE_DIAS) > 0 ? Number(process.env.FS_COSTE_DIAS) : 7;
const since = Date.now() - days * 86400e3;
const dayOf = (t) => new Date(Number(t)).toISOString().slice(0, 10);
const venueFills = db.prepare('SELECT qty, px FROM venue_fills WHERE op_id = ?');
const execFills = db.prepare('SELECT qty, px FROM fills WHERE op_id = ?');
const usd = (rows) => rows.reduce((s, f) => s + Math.abs(Number(f.qty)) * Number(f.px), 0);
// volumen de una op: fills de los venues; si no hay ninguno, los del ejecutor
const volumeOfOp = (id) => {
  const v = venueFills.all(id);
  return usd(v.length ? v : execFills.all(id));
};
const cycles = db.prepare(`SELECT id, asset, exit_ts, reason, op_ids, pnl_usd, real_pnl_usd,
    entry_spread, real_entry_spread, exit_spread, real_exit_spread
  FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? ORDER BY asset, exit_ts`).all(since);
const groups = new Map(); // `${asset}|${día o TOTAL}` -> acumulado
const add = (key, c, vol, res) => {
  const g = groups.get(key) ?? { n: 0, reasons: {}, vol: 0, res: 0, ein: [], eout: [] };
  g.n += 1;
  g.reasons[c.reason] = (g.reasons[c.reason] ?? 0) + 1;
  g.vol += vol;
  g.res += res;
  if (c.real_entry_spread != null && c.entry_spread != null) g.ein.push((c.entry_spread - c.real_entry_spread) * 100);
  if (c.real_exit_spread != null && c.exit_spread != null) g.eout.push((c.exit_spread - c.real_exit_spread) * 100);
  groups.set(key, g);
};
for (const c of cycles) {
  let ops = [];
  try { ops = [...new Set(JSON.parse(c.op_ids || '[]'))]; } catch { /* sin ops */ }
  const vol = ops.reduce((s, id) => s + volumeOfOp(id), 0);
  const res = Number(c.real_pnl_usd ?? c.pnl_usd ?? 0);
  add(`${c.asset}|${dayOf(c.exit_ts)}`, c, vol, res);
  add(`${c.asset}|TOTAL`, c, vol, res);
}
const avg = (a) => (a.length ? (a.reduce((s, x) => s + x, 0) / a.length).toFixed(2) : '—');
const cols = ['activo', 'dia', 'ciclos', 'motivos', 'volumen_usd', 'resultado_usd', 'coste_pb', 'desliz_entrada_pb', 'desliz_salida_pb'];
console.log(cols.join(' | '));
const keys = [...groups.keys()].sort((a, b) => {
  const [aa, ad] = a.split('|'); const [ba, bd] = b.split('|');
  return aa === ba ? (ad === 'TOTAL') - (bd === 'TOTAL') || ad.localeCompare(bd) : aa.localeCompare(ba);
});
if (!keys.length) console.log('(sin ciclos reales en el periodo)');
for (const k of keys) {
  const [asset, day] = k.split('|');
  const g = groups.get(k);
  const reasons = Object.entries(g.reasons).sort(([a], [b]) => a.localeCompare(b)).map(([r, n]) => `${r}=${n}`).join(',');
  const cost = g.vol > 0 ? (-g.res / g.vol * 1e4).toFixed(2) : '—';
  console.log([asset, day, g.n, reasons, g.vol.toFixed(2), g.res.toFixed(4), cost, avg(g.ein), avg(g.eout)].join(' | '));
}
db.close();
NODE
}
main </dev/null
