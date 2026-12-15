#!/usr/bin/env bash
# SOLO LECTURA: qué pasó desde la noche del 8 al 9 de noviembre (ciclos, operaciones, avisos) y por qué el PnL total
# del farmeo se mueve sin operaciones. No cambia nada ni imprime la cuenta. Desde la carpeta fundingscope, en cmd:
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\noche-vps.sh > diag-noche.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  echo "===== CONTENEDOR"
  docker inspect -f '{{.State.StartedAt}}' "$C"
  echo "===== LOG (avisos y ejecutor desde que arrancó el contenedor)"
  docker logs "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' \
    | grep -iE 'alert|aviso|watchdog|aplan|descubiert|mismatch|inconsistente|contamin|externo|external|pausa|tope|incierto|\[spread\]|\[engine\]' \
    | tail -80 | cut -c1-320
  echo "===== BASE Y VENUES"
  docker exec -i -w /app "$C" node --no-warnings --input-type=module - <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { RISEX_REST, TXFLOW_REST, TXFLOW_API_VERSION } from '/app/server/execution/config.js';
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 19).replace('T', ' ') : t);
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
const SINCE = Date.parse('2026-11-08T18:00:00Z');

show('activos en pausa', 'SELECT asset, reason FROM paused');
show('ajustes', "SELECT key, substr(value, 1, 260) v FROM settings WHERE key LIKE 'spread:%' OR key LIKE 'carry:%' OR key = 'dailyCostResetTs'");

show('ciclos reales desde el 8-nov 18:00 UTC', `
  SELECT id, asset, direction, entry_ts, exit_ts, round(duration_s/60.0, 1) AS min, size, reason,
         round(captured_pp*100, 1) AS est_cap_pb, round(real_captured_pp*100, 1) AS real_cap_pb,
         round((captured_pp - real_captured_pp) * 100, 1) AS desliz_pb, round(real_fees_pct*100, 1) AS fees_pb,
         round(pnl_usd, 2) AS est_usd, round(real_pnl_usd, 2) AS real_usd, real_source AS fuente
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? ORDER BY exit_ts`, SINCE);
show('ciclos reales por activo y tramo horario (UTC)', `
  SELECT asset, CASE WHEN exit_ts < ? THEN '1 antes 23:30' WHEN exit_ts < ? THEN '2 noche 23:30-08:00' ELSE '3 desde 08:00' END AS tramo,
         count(*) n, round(sum(real_pnl_usd), 2) real_usd, round(sum(pnl_usd), 2) est_usd,
         round(avg((captured_pp - real_captured_pp) * 100), 1) desliz_medio_pb, round(sum(size), 2) tamano
    FROM spread_cycles WHERE mode = 'real' AND exit_ts > ? GROUP BY asset, tramo ORDER BY asset, tramo`,
  Date.parse('2026-11-08T23:30:00Z'), Date.parse('2026-11-09T08:00:00Z'), SINCE);

console.log('\n--- operaciones desde el 8-nov 22:00 UTC');
const ops = db.prepare('SELECT id, kind, owner, asset, status, step, detail, created_ts, updated_ts FROM ops WHERE created_ts > ? ORDER BY created_ts')
  .all(Date.parse('2026-11-08T22:00:00Z'));
for (const o of ops) {
  let d = {};
  try { d = JSON.parse(o.detail || '{}'); } catch { /* */ }
  const extra = { rec: d.rec, before: d.before, note: d.note, remaining: d.remaining, unhedged: d.unhedged, reason: d.plan?.reason, size: d.plan?.sizeA ?? d.plan?.size, att: d.attempts };
  console.log(`${iso(o.created_ts)} +${((o.updated_ts - o.created_ts) / 1000).toFixed(1)}s ${o.asset} ${o.kind} ${o.owner} ${o.status}/${o.step} ${scrub(JSON.stringify(extra)).slice(0, 300)}`);
}

// ---- PnL total del farmeo: cómo lo calcula la mini app (fills del venue atribuidos al bot, desde la primera op)
const first = db.prepare('SELECT min(created_ts) t FROM ops').get().t;
console.log(`\n--- PnL total: fills del venue atribuidos al bot desde ${iso(first)}`);
const fills = db.prepare('SELECT venue, asset, side, qty, px, fee, ts, seen_ts FROM venue_fills WHERE op_id IS NOT NULL AND ts >= ? ORDER BY ts').all(first);
const legs = new Map();
let fees = 0;
for (const f of fills) {
  const k = `${f.venue}|${f.asset}`;
  const l = legs.get(k) ?? { qty: 0, cash: 0, lastPx: f.px, n: 0 };
  const s = f.side === 'buy' ? f.qty : -f.qty;
  l.qty += s; l.cash -= s * f.px; l.lastPx = f.px; l.n += 1; fees += f.fee;
  legs.set(k, l);
}
const lastBook = (asset) => db.prepare('SELECT * FROM spreads WHERE asset = ? ORDER BY ts DESC LIMIT 1').get(asset);
let price = 0;
console.log('pata | fills | qty neta (debería ser 0 sin ciclos) | marca | valor USD');
for (const [k, l] of legs) {
  const [venue, asset] = k.split('|');
  const b = lastBook(asset);
  const mark = b ? (venue === 'risex' ? (b.risex_bid + b.risex_ask) / 2 : (b.txflow_bid + b.txflow_ask) / 2) : l.lastPx;
  const value = l.cash + l.qty * mark;
  price += value;
  console.log(`${k} | ${l.n} | ${+l.qty.toFixed(6)} | ${mark?.toFixed?.(3)} | ${value.toFixed(2)}`);
}
const funding = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM venue_funding WHERE ts >= ?').get(first).s;
console.log(`precio ${price.toFixed(2)} − comisiones ${fees.toFixed(2)} + funding ${funding.toFixed(2)} = TOTAL ${(price - fees + funding).toFixed(2)} USD`);

show('fills del venue SIN atribuir al bot desde la primera op (no cuentan en el PnL)', `
  SELECT venue, asset, count(*) n, round(sum(CASE WHEN side='buy' THEN qty ELSE -qty END), 6) qty_neta, min(ts) desde_ts, max(ts) hasta_ts
    FROM venue_fills WHERE op_id IS NULL AND ts >= ? GROUP BY venue, asset`, first);
show('fills guardados HOY con fecha de antes (rellenados tarde: mueven el PnL)', `
  SELECT venue, asset, count(*) n, round(sum(CASE WHEN side='buy' THEN qty ELSE -qty END), 6) qty_neta, min(ts) fill_desde_ts, max(ts) fill_hasta_ts, min(seen_ts) guardado_desde_ts, max(seen_ts) guardado_hasta_ts,
         sum(op_id IS NOT NULL) atribuidos
    FROM venue_fills WHERE seen_ts >= ? AND ts < seen_ts - 600000 GROUP BY venue, asset`, Date.parse('2026-11-09T00:00:00Z'));
show('funding de hoy por venue y activo', `SELECT venue, asset, count(*) n, round(sum(amount), 4) usd, max(ts) ultimo_ts FROM venue_funding WHERE ts >= ? GROUP BY venue, asset`, Date.parse('2026-11-09T00:00:00Z'));
show('contabilidad del ejecutor por venue y activo (bot)', `
  SELECT venue, asset, round(sum(qty), 6) qty_neta, count(*) n, max(ts) ultimo_ts FROM fills WHERE owner LIKE 'bot:%' GROUP BY venue, asset HAVING abs(sum(qty)) > 1e-9 OR max(ts) > ?`, SINCE);
show('líneas base', 'SELECT * FROM baselines');
db.close();

// posiciones reales ahora mismo (solo tamaños)
try {
  const r = await fetch(`${TXFLOW_REST}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION }, body: JSON.stringify({ type: 'clearinghouseState', user: process.env.FS_TXFLOW_ACCOUNT }), signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  const pos = (j.data?.assetPositions ?? []).map((p) => p.position ?? p).filter((p) => Number(p.szi) !== 0).map((p) => `${p.coin}:${p.szi}`);
  console.log('\n--- posiciones TxFlow ahora:', pos.join(', ') || '(ninguna)');
} catch (e) { console.log('TxFlow posiciones ERROR', e.message); }
try {
  const r = await fetch(`${RISEX_REST}/v1/portfolio/details?account=${process.env.FS_RISEX_ACCOUNT}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  const pos = (j.data?.positions ?? j.positions ?? []).filter((p) => Number(p.size ?? p.position_size) !== 0).map((p) => `mercado ${p.market_id}:${p.size ?? p.position_size}`);
  console.log('--- posiciones RISEx ahora:', pos.join(', ') || '(ninguna)');
} catch (e) { console.log('RISEx posiciones ERROR', e.message); }
NODE
}
main </dev/null
