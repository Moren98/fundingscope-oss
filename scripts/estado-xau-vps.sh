#!/usr/bin/env bash
# SOLO LECTURA: qué ha hecho la estrategia de XAU en las últimas horas (operaciones, fills, ciclo abierto). No cambia nada.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\estado-xau-vps.sh > diag-xau.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  echo "===== LOG"
  docker logs --since 48h "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' | grep -E '\[op\]|\[spread\]|\[scout\]|en vigor|escuchando|apalancamiento' | tail -40 | cut -c1-420
  echo "===== BASE"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 19) : t);
const scrub = (s) => s.replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/[0-9a-fA-F]{32,}/g, '…');
const show = (title, sql, ...a) => {
  console.log(`\n--- ${title}`);
  try {
    const rows = db.prepare(sql).all(...a);
    if (!rows.length) return console.log('(vacio)');
    console.log(Object.keys(rows[0]).join(' | '));
    for (const r of rows) console.log(Object.entries(r).map(([k, v]) => (/_ts$|^ts$/.test(k) ? iso(v) : typeof v === 'string' ? scrub(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(5) : v)).join(' | '));
  } catch (e) { console.log('ERROR', e.message); }
};
const since = Date.UTC(2026, 10, 7, 16);
show('ops de XAU', "SELECT created_ts, kind, owner, status, step, substr(plan,1,190) plan FROM ops WHERE asset='XAU' AND created_ts > ? ORDER BY created_ts", since);
show('qty ejecutada por op y venue', "SELECT o.created_ts, o.kind, f.venue, round(sum(CASE WHEN f.qty>0 THEN f.qty ELSE f.qty END),4) qty, count(*) n FROM ops o JOIN fills f ON f.op_id=o.id WHERE o.asset='XAU' AND o.created_ts > ? GROUP BY o.id, f.venue ORDER BY o.created_ts", since);
show('fills reales', "SELECT ts, venue, side, qty, px, fee, liquidity, link FROM venue_fills WHERE asset='XAU' AND ts > ? ORDER BY ts", since);
show('posicion del bot', "SELECT venue, owner, round(sum(qty),6) qty FROM fills WHERE asset='XAU' GROUP BY 1,2 HAVING abs(sum(qty))>1e-9");
show('ciclos', "SELECT entry_ts, exit_ts, direction, size, rule, reason, round(real_pnl_usd,3) pnl, round(real_fees_usd,3) fees FROM spread_cycles WHERE mode<>'paper' AND exit_ts > ? ORDER BY exit_ts", since);
show('estado', "SELECT value FROM settings WHERE key='spread:XAU'");
show('libro de las ultimas filas', "SELECT ts, risex_bid, risex_ask, txflow_bid, txflow_ask FROM spreads WHERE asset='XAU' ORDER BY ts DESC LIMIT 3");
show('explorador', 'SELECT count(*) n, count(DISTINCT asset) activos, min(ts) desde_ts, max(ts) hasta_ts FROM scout_books');
show('grabacion', 'SELECT asset, count(*) n, min(ts) desde_ts, max(ts) hasta_ts, round(avg(risex_buy_bps + txflow_sell_bps), 2) cruce_compra_rx, round(avg(risex_sell_bps + txflow_buy_bps), 2) cruce_venta_rx, sum(risex_buy_bps IS NULL OR txflow_sell_bps IS NULL) cortos FROM record_books GROUP BY asset');
db.close();
NODE
}
main </dev/null
