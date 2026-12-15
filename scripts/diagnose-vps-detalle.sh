#!/usr/bin/env bash
# Segundo informe de SOLO LECTURA: detalle de operaciones reales, deslizamiento, funding y posición abierta. No cambia nada.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\diagnose-vps-detalle.sh > diag2.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  echo "===== LOG COMPLETO DEL CONTENEDOR"
  docker logs "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' | grep -v -E 'getUpdates|ExperimentalWarning|trace-warnings' | cut -c1-900
  echo "===== BASE"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 19) : t);
const scrub = (s) => s.replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/[0-9a-fA-F]{32,}/g, '…');
const fmt = (v) => (typeof v === 'string' ? scrub(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(5) : v);
function show(title, sql, ...args) {
  console.log(`\n--- ${title}`);
  try {
    const rows = db.prepare(sql).all(...args);
    if (!rows.length) return console.log('(vacio)');
    console.log(Object.keys(rows[0]).join(' | '));
    for (const r of rows.slice(0, 120)) console.log(Object.entries(r).map(([k, v]) => (/(^|_)ts$|^desde$|^hasta$/.test(k) ? iso(v) : fmt(v))).join(' | '));
    if (rows.length > 120) console.log(`... ${rows.length - 120} filas mas`);
  } catch (e) { console.log('ERROR', e.message); }
}
for (const p of ['journal_mode', 'synchronous', 'wal_autocheckpoint', 'page_size', 'freelist_count']) { try { console.log(p, JSON.stringify(db.prepare(`PRAGMA ${p}`).get())); } catch {} }
show('muestras de spreads por minuto (ultima hora)', "SELECT asset, count(*)/60.0 por_min FROM spreads WHERE ts > ? GROUP BY 1", Date.now() - 36e5);
show('muestras de funding (XAU, SPY) ultimas 6 h', "SELECT asset, venue, count(*) n FROM funding_rates WHERE ts > ? AND asset IN ('XAU','SPY') GROUP BY 1,2", Date.now() - 216e5);
show('estado completo', "SELECT key, value FROM settings WHERE key IN ('spread:XAU','carry:SPY','alerts_state','boost_state')");
show('aperturas fallidas', "SELECT created_ts, substr(detail,1,1100) detalle FROM ops WHERE status='failed' ORDER BY created_ts DESC LIMIT 3");
show('un plan real reciente', "SELECT created_ts, kind, owner, substr(plan,1,700) plan FROM ops WHERE owner LIKE 'bot:%' AND status='done' ORDER BY created_ts DESC LIMIT 2");
show('ciclos reales de spread', "SELECT id, target_pct, rule, direction, entry_ts, exit_ts, size, entry_spread, real_entry_spread, exit_spread, real_exit_spread, captured_pp, real_captured_pp, fees_pct, real_fees_pct, real_fees_usd, real_pnl_usd, reason FROM spread_cycles WHERE mode<>'paper' ORDER BY entry_ts");
show('ciclos reales de carry', "SELECT id, asset, direction, entry_ts, exit_ts, size, notional_usd, hours, funding_real_usd, funding_est_usd, fees_usd, price_pnl_usd, net_usd, reason, rotations, fees_source FROM carry_cycles WHERE mode='real' ORDER BY entry_ts");
show('deslizamiento por op y venue (precio del libro justo antes de crear la op)', `
  SELECT o.created_ts, o.owner, o.kind, f.venue, f.side, round(sum(f.qty),4) qty, round(sum(f.qty*f.px)/sum(f.qty),3) vwap, count(*) n_fills, group_concat(DISTINCT f.liquidity) liq,
    round(sum(f.fee),3) fee, min(f.ts)-o.created_ts ms_hasta_fill,
    (SELECT risex_bid||'/'||risex_ask||' tx '||txflow_bid||'/'||txflow_ask FROM spreads s WHERE s.asset=o.asset AND s.ts<=o.created_ts ORDER BY s.ts DESC LIMIT 1) libro
  FROM ops o JOIN venue_fills f ON f.op_id=o.id WHERE o.created_ts > ? GROUP BY o.id, f.venue, f.side ORDER BY o.created_ts, f.venue`, Date.now() - 5 * 864e5);
show('funding RISEx XAU/SPY', "SELECT asset, ts, amount, rate, position_size, settled, seen_ts FROM venue_funding WHERE venue='risex' AND asset IN ('XAU','SPY') ORDER BY asset, ts");
show('funding TxFlow XAU/SPY desde el 3-nov por dia', "SELECT asset, date(ts/1000,'unixepoch') dia, count(*) n, round(sum(amount),4) usd, round(avg(position_size),4) tam FROM venue_funding WHERE venue='txflow' AND asset IN ('XAU','SPY') AND ts > ? GROUP BY 1,2 ORDER BY 1,2", Date.UTC(2026, 10, 3));
show('funding TxFlow XAU ultimas 22 h', "SELECT ts, amount, rate, position_size FROM venue_funding WHERE venue='txflow' AND asset='XAU' AND ts > ? ORDER BY ts", Date.now() - 792e5);
show('diferencia de funding por activo (RISEx - TxFlow, muestras alineadas a 10 min)', `
  SELECT a.asset, count(*) n, round(avg(a.apr-b.apr),1) dif_media, round(avg(abs(a.apr-b.apr)),1) dif_abs,
    round(sum(CASE WHEN a.apr-b.apr>=5 THEN 1.0 ELSE 0 END)*100/count(*),0) pct_r_mayor, round(sum(CASE WHEN b.apr-a.apr>=5 THEN 1.0 ELSE 0 END)*100/count(*),0) pct_t_mayor
  FROM funding_rates a JOIN funding_rates b ON a.asset=b.asset AND a.ts/600000=b.ts/600000 AND a.venue='risex' AND b.venue='txflow'
  WHERE a.ts > ? GROUP BY 1 ORDER BY abs(avg(a.apr-b.apr)) DESC LIMIT 25`, Date.now() - 36 * 36e5);
show('spread por hora del dia UTC, XAU, 3 ultimos dias', "SELECT strftime('%H',ts/1000,'unixepoch') hora, count(*) n, round(avg(sell_risex_pct),3) sell, round(avg(buy_risex_pct),3) buy, round(avg(sell_risex_pct+buy_risex_pct),3) suma FROM spreads WHERE asset='XAU' AND ts > ? GROUP BY 1", Date.now() - 3 * 864e5);
db.close();
NODE
  echo "===== FIN"
}
main </dev/null
