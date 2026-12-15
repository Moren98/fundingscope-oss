#!/usr/bin/env bash
# SOLO LECTURA: de dónde sale la diferencia entre lo estimado y lo real en los últimos ciclos de spread.
# No cambia nada ni imprime la cuenta. Desde la carpeta fundingscope, en cmd:
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\ciclos-vps.sh > diag-ciclos.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  echo "===== LOG del spread (últimas 24 h)"
  docker logs --since 24h "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' \
    | grep -E '\[spread\]' | tail -60 | cut -c1-300
  echo "===== BASE"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 19).replace('T', ' ') : t);
const isoMs = (t) => (t ? new Date(Number(t)).toISOString().slice(11, 23) : t);
const scrub = (s) => String(s ?? '').replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/[0-9a-fA-F]{32,}/g, '…');
const fmt = (k, v) => (/_ts$|^ts$/.test(k) ? iso(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(4) : v);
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
const since = Date.now() - 48 * 3600e3;
// pp = puntos porcentuales del nocional; 0,01 pp = 1 pb
show('ciclos reales de las últimas 48 h: estimado vs real (pp)', `
  SELECT id, asset, rule, direction, entry_ts, exit_ts, round(duration_s/60.0, 1) AS min, size, reason,
         entry_spread AS est_in, real_entry_spread AS real_in, exit_spread AS est_out, real_exit_spread AS real_out,
         captured_pp AS est_cap, real_captured_pp AS real_cap, round((captured_pp - real_captured_pp) * 100, 1) AS desliz_pb,
         real_fees_pct AS fees_pct, pnl_usd AS est_usd, real_pnl_usd AS real_usd, real_source AS fuente
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? ORDER BY exit_ts`, since);
show('resumen por par (48 h)', `
  SELECT asset, count(*) n, round(avg((captured_pp - real_captured_pp) * 100), 2) AS desliz_medio_pb,
         round(avg((entry_spread - real_entry_spread) * 100), 2) AS desliz_entrada_pb,
         round(avg((exit_spread - real_exit_spread) * 100), 2) AS desliz_salida_pb,
         round(sum(real_pnl_usd), 2) AS real_usd, round(sum(size), 2) AS tamano_total
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? AND real_captured_pp IS NOT NULL GROUP BY asset`, since);

// detalle de los 4 últimos ciclos con más de 3 pb de deslizamiento
const worst = db.prepare(`SELECT * FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? AND (captured_pp - real_captured_pp) * 100 > 3
  ORDER BY exit_ts DESC LIMIT 4`).all(since);
for (const c of worst) {
  console.log(`\n=========== CICLO ${c.id} ${c.asset} ${c.direction} — entrada ${iso(c.entry_ts)}, salida ${iso(c.exit_ts)}`);
  let ops = [];
  try { ops = JSON.parse(c.op_ids || '[]'); } catch { /* sin ops */ }
  for (const id of ops) {
    const op = db.prepare('SELECT kind, status, step, plan, detail, created_ts, updated_ts FROM ops WHERE id = ?').get(id);
    if (!op) continue;
    console.log(`\n  op ${id.slice(0, 8)} ${op.kind} ${op.status}/${op.step} ${isoMs(op.created_ts)} → ${isoMs(op.updated_ts)}`);
    console.log('  plan:', scrub(op.plan).slice(0, 400));
    console.log('  detalle:', scrub(op.detail).slice(0, 400));
    const vf = db.prepare('SELECT ts, venue, side, qty, px, fee, liquidity FROM venue_fills WHERE op_id = ? ORDER BY ts').all(id);
    for (const f of vf) console.log(`    venue  ${isoMs(f.ts)} ${f.venue.padEnd(6)} ${f.side.padEnd(4)} ${f.qty} @ ${f.px} fee ${(+f.fee).toFixed(4)} ${f.liquidity ?? ''}`);
    const ef = db.prepare('SELECT ts, venue, qty, px, fee FROM fills WHERE op_id = ? ORDER BY ts').all(id);
    for (const f of ef) console.log(`    motor  ${isoMs(f.ts)} ${f.venue.padEnd(6)} ${f.qty > 0 ? 'buy ' : 'sell'} ${Math.abs(f.qty)} @ ${f.px}`);
    // el libro alrededor de la op: diferencia de medios RISEx − TxFlow en pb y horquillas
    const book = db.prepare(`SELECT ts, risex_bid rb, risex_ask ra, txflow_bid tb, txflow_ask ta, buy_risex_pct buy, sell_risex_pct sell
      FROM spreads WHERE asset = ? AND ts BETWEEN ? AND ? ORDER BY ts`).all(c.asset, op.created_ts - 15000, op.updated_ts + 25000);
    console.log(`    libro (${book.length} filas): hora | RISEx bid/ask | TxFlow bid/ask | gap medios pb | buyRisex pp | sellRisex pp`);
    const step = Math.max(1, Math.ceil(book.length / 25));
    book.forEach((b, i) => {
      if (i % step && i !== book.length - 1) return;
      const mid = (b.rb + b.ra + b.tb + b.ta) / 4;
      const gap = ((b.rb + b.ra) / 2 - (b.tb + b.ta) / 2) / mid * 1e4;
      console.log(`      ${isoMs(b.ts)} | ${b.rb}/${b.ra} | ${b.tb}/${b.ta} | ${gap.toFixed(1)} | ${(+b.buy).toFixed(4)} | ${(+b.sell).toFixed(4)}`);
    });
  }
}
db.close();
NODE
}
main </dev/null
