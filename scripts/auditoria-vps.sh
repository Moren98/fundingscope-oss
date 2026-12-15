#!/usr/bin/env bash
# SOLO LECTURA: cifras para auditar coste y volumen del farmeo (ciclos, operaciones, latencias, colector). No imprime la cuenta.
#   ssh root@<tu-vps> bash -s < scripts/auditoria-vps.sh > diag-auditoria.log 2>&1
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  docker exec -i -w /app "$C" node --no-warnings --input-type=module - <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 16).replace('T', ' ') : t);
const fmt = (k, v) => (/_ts$|^ts$/.test(k) ? iso(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(3) : v);
const show = (title, sql, ...a) => {
  console.log(`\n--- ${title}`);
  try {
    const rows = db.prepare(sql).all(...a);
    if (!rows.length) { console.log('(vacio)'); return []; }
    console.log(Object.keys(rows[0]).join(' | '));
    for (const r of rows) console.log(Object.entries(r).map(([k, v]) => fmt(k, v)).join(' | '));
    return rows;
  } catch (e) { console.log('ERROR', e.message); return []; }
};
const D7 = Date.now() - 7 * 864e5;
show('tablas: filas', `SELECT 'spreads' t, count(*) n FROM spreads UNION ALL SELECT 'record_books', count(*) FROM record_books UNION ALL SELECT 'scout_books', count(*) FROM scout_books
  UNION ALL SELECT 'funding_rates', count(*) FROM funding_rates UNION ALL SELECT 'venue_fills', count(*) FROM venue_fills UNION ALL SELECT 'ops', count(*) FROM ops UNION ALL SELECT 'op_orders', count(*) FROM op_orders`);
show('spreads: rango por activo', 'SELECT asset, count(*) n, min(ts) desde_ts, max(ts) hasta_ts FROM spreads GROUP BY asset');

// ---- coste por volumen de los ciclos reales (7 d), por activo y regla
show('ciclos reales 7 d por activo y regla: coste y volumen', `
  SELECT asset, rule, count(*) n, round(sum(size * 4 * 1.0), 2) AS uds_cruzadas,
         round(sum(real_pnl_usd), 2) real_usd, round(sum(pnl_usd), 2) est_usd,
         round(avg(real_captured_pp) * 100, 2) cap_real_pb, round(avg(captured_pp) * 100, 2) cap_est_pb,
         round(avg((entry_spread - real_entry_spread) * 100), 2) desliz_in_pb, round(avg((exit_spread - real_exit_spread) * 100), 2) desliz_out_pb,
         round(avg(real_fees_pct) * 100, 2) fees_pb, round(avg(duration_s) / 60, 1) min_medios
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? AND real_captured_pp IS NOT NULL GROUP BY asset, rule`, D7);
show('ciclos reales 7 d por día (UTC)', `
  SELECT date(exit_ts / 1000, 'unixepoch') dia, asset, count(*) n, round(sum(real_pnl_usd), 2) real_usd
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? GROUP BY dia, asset ORDER BY dia, asset`, D7);

// ---- volumen y comisiones reales por venue (7 d) y coste por 10 k
show('fills del venue 7 d', `
  SELECT venue, asset, count(*) n, round(sum(qty * px)) volumen_usd, round(sum(fee), 2) fees_usd,
         round(sum(fee) / sum(qty * px) * 1e4, 3) fee_pb, sum(liquidity = 'maker') maker
    FROM venue_fills WHERE ts > ? GROUP BY venue, asset`, D7);

// ---- latencia entre patas: primer fill de la pata A y primer fill de la pata B por op (fills del ejecutor)
console.log('\n--- latencia de las ops de par (7 d): creación → fill A → fill B (s)');
const ops = db.prepare(`SELECT id, asset, kind, status, step, created_ts, updated_ts FROM ops WHERE created_ts > ? AND kind IN ('pair', 'close') AND status = 'done'`).all(D7);
const lat = {};
for (const o of ops) {
  const f = db.prepare('SELECT venue, ts FROM fills WHERE op_id = ? ORDER BY ts').all(o.id);
  const tx = f.find((x) => x.venue === 'txflow'); const rx = f.find((x) => x.venue === 'risex');
  if (!tx || !rx) continue;
  const [a, b] = tx.ts <= rx.ts ? [tx, rx] : [rx, tx];
  const k = `${o.asset} ${o.kind} ${a.venue}→${b.venue}`;
  (lat[k] ??= []).push({ toA: (a.ts - o.created_ts) / 1000, aToB: (b.ts - a.ts) / 1000, total: (o.updated_ts - o.created_ts) / 1000 });
}
const med = (xs) => { const s = [...xs].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
const p90 = (xs) => { const s = [...xs].sort((p, q) => p - q); return s.length ? s[Math.floor(s.length * 0.9)] : null; };
for (const [k, v] of Object.entries(lat)) {
  console.log(`${k.padEnd(28)} n=${String(v.length).padStart(3)} | hasta A med ${med(v.map((x) => x.toA)).toFixed(2)} p90 ${p90(v.map((x) => x.toA)).toFixed(2)} | A→B med ${med(v.map((x) => x.aToB)).toFixed(2)} p90 ${p90(v.map((x) => x.aToB)).toFixed(2)} | op med ${med(v.map((x) => x.total)).toFixed(2)}`);
}

// ---- resultados de las ops de par (7 d): cuántas aperturas no se ejecutan o quedan a medias
show('ops 7 d por resultado', `SELECT asset, kind, status, step, count(*) n FROM ops WHERE created_ts > ? GROUP BY asset, kind, status, step ORDER BY asset, kind, n DESC`, D7);

// ---- colector: filas por par y hora (últimas 6 h)
show('colector: filas por activo y hora (6 h; 3.600 = una por segundo)', `
  SELECT asset, (ts / 3600000) * 3600000 AS hora_ts, count(*) n FROM spreads WHERE ts > ? GROUP BY asset, ts / 3600000 ORDER BY hora_ts, asset`, Date.now() - 6 * 3600e3);

// ---- forma del libro: horquilla sumada en pb por activo (24 h), y salto del gap entre filas
for (const asset of ['XAU', 'SOL', 'XRP']) {
  const rows = db.prepare('SELECT ts, risex_bid rb, risex_ask ra, txflow_bid tb, txflow_ask ta FROM spreads WHERE asset = ? AND ts > ? ORDER BY ts').all(asset, Date.now() - 864e5);
  if (!rows.length) continue;
  const w = rows.map((r) => ((r.ra - r.rb) + (r.ta - r.tb)) / ((r.rb + r.ra + r.tb + r.ta) / 4) * 1e4);
  const gaps = rows.map((r) => ((r.rb + r.ra) / 2 - (r.tb + r.ta) / 2) / ((r.rb + r.ra + r.tb + r.ta) / 4) * 1e4);
  const dt = rows.slice(1).map((r, i) => (r.ts - rows[i].ts) / 1000);
  const jump = gaps.slice(1).map((g, i) => Math.abs(g - gaps[i]));
  console.log(`\n--- libro ${asset} 24 h: filas ${rows.length}, intervalo med ${med(dt).toFixed(2)} s p90 ${p90(dt).toFixed(2)} s | horquilla sumada med ${med(w).toFixed(2)} pb p90 ${p90(w).toFixed(2)} | |Δgap| entre filas med ${med(jump).toFixed(2)} p90 ${p90(jump).toFixed(2)} pb | gap med ${med(gaps).toFixed(1)} pb`);
}
db.close();
NODE
  echo "===== LOG (últimas 2 h, avisos y spread)"
  docker logs --since 2h "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' | grep -E '\[spread\]|\[engine\]|alert|aviso' | tail -30 | cut -c1-250
}
main </dev/null
