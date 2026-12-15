#!/usr/bin/env bash
# Informe de SOLO LECTURA de cómo va el motor en el VPS: no cambia nada, no reinicia nada, no envía órdenes.
# No imprime claves, tokens, direcciones ni las columnas `raw`. La base se abre con readOnly.
# Sin copiarlo al VPS, desde el PC (Windows, en la carpeta del repo):
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\diagnose-vps.sh > diag.log 2>&1"
# Variables opcionales: FS_CONTAINER, FS_REPO, FS_LOG_SINCE (por defecto 168h).
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}" REPO="${FS_REPO:-/opt/fundingscope}" SINCE="${FS_LOG_SINCE:-168h}"
  # quita lo que pueda identificar la cuenta o ser secreto, y agrupa por forma del mensaje
  local SCRUB='s/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g'

  echo "===== HOST"; date -u; uptime; free -m; df -h / | tail -1
  echo "===== CONTENEDOR"
  docker inspect "$C" --format 'estado={{.State.Status}} inicio={{.State.StartedAt}} reinicios={{.RestartCount}} oom={{.State.OOMKilled}} salida={{.State.ExitCode}} imagen={{.Image}}'
  docker stats --no-stream --format 'cpu={{.CPUPerc}} mem={{.MemUsage}} red={{.NetIO}} disco={{.BlockIO}} pids={{.PIDs}}' "$C"
  echo "===== VERSION"
  git -C "$REPO" log -1 --format='%h %ci %s' 2>&1 | head -1
  git -C "$REPO" rev-parse --abbrev-ref HEAD 2>&1
  git -C "$REPO" status --short --untracked-files=no 2>&1 | head
  echo "===== CONFIG NO SECRETA (.env)"
  grep -E '^FS_' "$REPO/.env" 2>/dev/null | grep -viE 'key|token|secret|account|chat|passw|domain|webapp|url' | sort
  echo "===== LOG: primeras y ultimas lineas ($SINCE)"
  docker logs --since "$SINCE" "$C" 2>&1 | sed -E "$SCRUB" | cut -c1-200 > /tmp/.fs-diag-log
  wc -l < /tmp/.fs-diag-log; head -5 /tmp/.fs-diag-log; echo ...; tail -15 /tmp/.fs-diag-log
  echo "===== LOG: mensajes por forma (top 50)"
  sed -E 's/^[0-9TZ:.-]+ //; s/[0-9]+([.,][0-9]+)?/N/g' /tmp/.fs-diag-log | cut -c1-140 | sort | uniq -c | sort -rn | head -50
  rm -f /tmp/.fs-diag-log
  echo "===== BASE DE DATOS"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = process.env.FS_ENGINE_DB || '/data/engine.db';
for (const f of [path, path + '-wal']) { try { console.log(f, (fs.statSync(f).size / 1048576).toFixed(1) + ' MB'); } catch {} }
const db = new DatabaseSync(path, { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 16) : t);
const scrub = (s) => s.replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/[0-9a-fA-F]{32,}/g, '…');
const fmt = (v) => (typeof v === 'string' ? scrub(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(4) : v);
function show(title, sql, ...args) {
  console.log(`\n--- ${title}`);
  try {
    const rows = db.prepare(sql).all(...args);
    if (!rows.length) return console.log('(vacio)');
    console.log(Object.keys(rows[0]).join(' | '));
    for (const r of rows.slice(0, 60)) {
      console.log(Object.entries(r).map(([k, v]) => (/(^|_)ts$|^desde$|^hasta$/.test(k) ? iso(v) : fmt(v))).join(' | '));
    }
    if (rows.length > 60) console.log(`... ${rows.length - 60} filas mas`);
  } catch (e) { console.log('ERROR', e.message); }
}
const DAY = "date(%s/1000,'unixepoch')";
const day = (c) => DAY.replace('%s', c);

for (const [t, c] of [['ops', 'created_ts'], ['fills', 'ts'], ['spreads', 'ts'], ['funding_rates', 'ts'], ['venue_fills', 'ts'], ['venue_funding', 'ts'], ['op_orders', 'ts'], ['spread_cycles', 'exit_ts'], ['carry_cycles', 'exit_ts']]) {
  show(`tabla ${t}`, `SELECT count(*) n, min(${c}) desde, max(${c}) hasta FROM ${t}`);
}
show('ops por tipo y estado', 'SELECT kind, owner, status, step, count(*) n, min(created_ts) desde, max(updated_ts) hasta FROM ops GROUP BY 1,2,3,4 ORDER BY hasta DESC');
show('ops abiertas', "SELECT id, kind, owner, asset, status, step, created_ts, updated_ts FROM ops WHERE status NOT IN ('done','failed','unwound')");
show('ops por dia', `SELECT ${day('created_ts')} dia, kind, status, count(*) n FROM ops GROUP BY 1,2,3 ORDER BY 1 DESC`);
show('ops fallidas (ultimas)', "SELECT id, kind, owner, asset, step, created_ts, substr(detail,1,240) detalle FROM ops WHERE status IN ('failed','unwound') ORDER BY created_ts DESC LIMIT 15");
show('posicion del bot segun fills', 'SELECT venue, asset, owner, round(sum(qty),8) qty, round(sum(fee),4) fees, count(*) n FROM fills GROUP BY 1,2,3 HAVING abs(sum(qty))>1e-9');
show('activos en pausa', 'SELECT asset, reason FROM paused');
show('claves de settings', 'SELECT key, length(value) bytes FROM settings ORDER BY key');
show('ajustes guardados', "SELECT value FROM settings WHERE key='settings'");
show('estado de estrategias', "SELECT key, substr(value,1,400) value FROM settings WHERE key LIKE '%spread%' OR key LIKE '%carry%'");

show('cobertura del colector por dia', `SELECT asset, ${day('ts')} dia, count(*) n, round(avg(sell_risex_pct),4) sell, round(avg(buy_risex_pct),4) buy, round(max(sell_risex_pct),4) max_sell, round(max(buy_risex_pct),4) max_buy FROM spreads GROUP BY 1,2 ORDER BY 2 DESC, 1 LIMIT 40`);
show('huecos del colector > 5 min', `SELECT asset, prev desde, ts hasta, round((ts-prev)/60000.0,1) min FROM (SELECT asset, ts, lag(ts) OVER (PARTITION BY asset ORDER BY ts) prev FROM spreads) WHERE ts-prev > 300000 ORDER BY ts DESC LIMIT 25`);
show('funding por activo y venue', 'SELECT asset, venue, count(*) n, round(avg(apr),2) apr_medio, round(min(apr),2) apr_min, round(max(apr),2) apr_max, max(ts) hasta FROM funding_rates GROUP BY 1,2 ORDER BY 1,2');
show('carry potencial por activo (diferencia media de APR)', `SELECT a.asset, count(*) n, round(avg(a.apr-b.apr),2) dif_media, round(avg(abs(a.apr-b.apr)),2) dif_abs, round(sum(CASE WHEN abs(a.apr-b.apr)>=5 THEN 1.0 ELSE 0 END)*100/count(*),1) pct_sobre_5
  FROM funding_rates a JOIN funding_rates b ON a.asset=b.asset AND a.ts/600000=b.ts/600000 AND a.venue='risex' AND b.venue='txflow' GROUP BY 1 ORDER BY dif_abs DESC LIMIT 30`);
show('huecos del escaner de funding > 15 min', `SELECT venue, asset, prev desde, ts hasta, round((ts-prev)/60000.0,1) min FROM (SELECT venue, asset, ts, lag(ts) OVER (PARTITION BY venue, asset ORDER BY ts) prev FROM funding_rates) WHERE ts-prev > 900000 ORDER BY ts DESC LIMIT 15`);

show('ciclos de spread', `SELECT asset, mode, target_pct, rule, reason, count(*) n, round(avg(duration_s)/60,1) min_medio, round(avg(captured_pp),4) capt, round(avg(recovered_pct),4) recup, round(sum(pnl_usd),4) pnl, round(sum(real_pnl_usd),4) pnl_real, round(sum(real_fees_usd),4) fees_real, max(exit_ts) hasta FROM spread_cycles GROUP BY 1,2,3,4,5 ORDER BY 2,1,3`);
show('real frente a estimado (spread)', "SELECT id, asset, real_source, round(entry_spread,4) ent, round(real_entry_spread,4) ent_real, round(exit_spread,4) sal, round(real_exit_spread,4) sal_real, round(pnl_usd,4) pnl, round(real_pnl_usd,4) pnl_real, exit_ts FROM spread_cycles WHERE mode<>'paper' ORDER BY exit_ts DESC LIMIT 20");
show('ciclos de carry', 'SELECT asset, mode, variant, reason, count(*) n, round(avg(hours),1) horas, round(sum(funding_real_usd),4) f_real, round(sum(funding_est_usd),4) f_est, round(sum(fees_usd),4) fees, round(sum(price_pnl_usd),4) precio, round(sum(net_usd),4) neto, round(sum(volume_usd),2) volumen, sum(rotations) rot FROM carry_cycles GROUP BY 1,2,3,4 ORDER BY 2,1,3');

show('fills reales por venue', `SELECT venue, liquidity, count(*) n, round(sum(qty*px),2) volumen, round(sum(fee),4) fees, round(sum(fee)*10000/nullif(sum(qty*px),0),3) pb, min(ts) desde, max(ts) hasta FROM venue_fills GROUP BY 1,2`);
show('fills reales por dia', `SELECT ${day('ts')} dia, venue, asset, count(*) n, round(sum(qty*px),2) volumen, round(sum(fee),4) fees FROM venue_fills WHERE ts > ? GROUP BY 1,2,3 ORDER BY 1 DESC LIMIT 40`, Date.now() - 14 * 864e5);
show('enlace de fills con ops', "SELECT venue, coalesce(link,'sin enlace') link, count(*) n, round(sum(qty*px),2) volumen FROM venue_fills GROUP BY 1,2");
show('funding real por venue y activo', 'SELECT venue, asset, count(*) n, round(sum(amount),4) usd, sum(settled=0) sin_liquidar, min(ts) desde, max(ts) hasta FROM venue_funding GROUP BY 1,2');
show('latencia de indexacion de fills (s)', 'SELECT venue, count(*) n, round(avg(seen_ts-ts)/1000.0,1) media, round(max(seen_ts-ts)/1000.0,1) maxima FROM venue_fills WHERE ts > ? GROUP BY 1', Date.now() - 7 * 864e5);
db.close();
NODE
  echo; echo "===== FIN"
}
main </dev/null
