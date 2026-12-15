#!/usr/bin/env bash
# SOLO LECTURA: datos para decidir cómo escalar el farmeo (capital, pares candidatos, qué venue se desvía, carry de funding,
# boosts de RISEx). No cambia nada ni imprime direcciones.
#   ssh root@<tu-vps> bash -s < scripts/explora-vps.sh > diag-explora.log 2>&1
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  docker exec -i -w /app "$C" node --no-warnings --input-type=module - <<'NODE'
import { DatabaseSync } from 'node:sqlite';
import { RISEX_REST, TXFLOW_REST, TXFLOW_API_VERSION } from '/app/server/execution/config.js';
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '—');

// ---------- A. capital y boosts ----------
console.log('===== A. CAPITAL');
try {
  const r = await fetch(`${TXFLOW_REST}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION }, body: JSON.stringify({ type: 'clearinghouseState', user: process.env.FS_TXFLOW_ACCOUNT }), signal: AbortSignal.timeout(15000) });
  const d = (await r.json()).data;
  const pos = (d.assetPositions ?? []).map((p) => p.position ?? p).filter((p) => Number(p.szi) !== 0);
  console.log(`TxFlow: valor ${Number(d.marginSummary?.accountValue).toFixed(0)} USD, mantenimiento ${Number(d.crossMaintenanceMarginUsed).toFixed(0)}, nocional ${pos.reduce((a, p) => a + Math.abs(Number(p.positionValue ?? 0)), 0).toFixed(0)} | ${pos.map((p) => `${p.coin}:${p.szi}`).join(', ')}`);
} catch (e) { console.log('TxFlow ERROR', e.message); }
try {
  const r = await fetch(`${RISEX_REST}/v1/portfolio/details?account=${process.env.FS_RISEX_ACCOUNT}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json(); const d = j.data ?? j;
  const s = d.summary ?? d;
  console.log(`RISEx: valor ${Number(s.total_account_value).toFixed(0)} USD, mantenimiento ${Number(s.total_maintenance_margin).toFixed(0)} | ${(d.positions ?? []).filter((p) => Number(p.size) !== 0).map((p) => `m${p.market_id}:${p.size}`).join(', ')}`);
} catch (e) { console.log('RISEx ERROR', e.message); }
try {
  const r = await fetch(`${RISEX_REST}/v1/markets`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json(); const ms = (j.data ?? j).markets ?? [];
  const b = ms.filter((m) => Number(m.boost_pct) > 0).map((m) => `${String(m.base_asset_symbol ?? m.config?.name).split('/')[0]} +${m.boost_pct}% hasta ${m.boost_ends_at && Number(m.boost_ends_at) > 0 ? new Date(Number(m.boost_ends_at) / 1e6).toISOString().slice(0, 16) : '—'}`);
  console.log(`RISEx boosts activos: ${b.join(' | ') || '(ninguno)'} · mercados RISEx: ${ms.length}`);
} catch (e) { console.log('RISEx markets ERROR', e.message); }

// ---------- B. pares candidatos (explorador, una muestra cada ~4 min por par) ----------
// gap = diferencia de medios RISEx − TxFlow en pb; ancho = suma de las dos horquillas en pb; dev = gap − mediana del par.
// Ciclos/día con bandas ±H: veces que la desviación pasa de un lado de la banda al otro (cada paso = cerrar y abrir al revés).
function bandStats(rows, H) {
  if (rows.length < 50) return null;
  const gaps = rows.map((r) => r.gap);
  const center = med(gaps);
  let side = 0; let flips = 0;
  for (const g of gaps) {
    const d = g - center;
    if (d >= H && side !== 1) { if (side !== 0) flips += 1; side = 1; } else if (d <= -H && side !== -1) { if (side !== 0) flips += 1; side = -1; }
  }
  const days = (rows.at(-1).ts - rows[0].ts) / 864e5;
  return { perDay: flips / days, inBand: rows.filter((r) => Math.abs(r.gap - center) >= H).length / rows.length };
}
const toRow = (r) => {
  const mid = (r.risex_bid + r.risex_ask + r.txflow_bid + r.txflow_ask) / 4;
  return { ts: r.ts, mid, gap: ((r.risex_bid + r.risex_ask) / 2 - (r.txflow_bid + r.txflow_ask) / 2) / mid * 1e4, width: ((r.risex_ask - r.risex_bid) + (r.txflow_ask - r.txflow_bid)) / mid * 1e4,
    topUsd: Math.min(r.risex_bid_sz ?? Infinity, r.risex_ask_sz ?? Infinity, r.txflow_bid_sz ?? Infinity, r.txflow_ask_sz ?? Infinity) * mid };
};
const HS = [4, 6, 8, 12];
const FEES = 14.55; const FEES_MAKER = 10.55;
// calibración: XAU/SOL/XRP con todas sus filas frente a una cada ~224 s (lo que ve el explorador)
console.log('\n===== B0. CALIBRACIÓN (ciclos/día con todas las filas vs una cada 224 s; ±6 pb)');
for (const a of ['XAU', 'SOL', 'XRP']) {
  const all = db.prepare('SELECT * FROM spreads WHERE asset = ? AND ts > ? ORDER BY ts').all(a, Date.now() - 2 * 864e5).map(toRow);
  const sub = []; let last = -Infinity;
  for (const r of all) if (r.ts - last >= 224e3) { sub.push(r); last = r.ts; }
  const full = bandStats(all, 6); const coarse = bandStats(sub, 6);
  console.log(`${a}: todas ${f1(full?.perDay)} /día · submuestreo ${f1(coarse?.perDay)} /día`);
}
console.log('\n===== B. PARES (48 h del explorador; coste por ciclo = comisiones + ancho − 2H; volumen por ciclo = 4 × nocional)');
console.log('activo | n | ancho med pb | gap med pb | |dev| p50/p90 pb | top USD med | ciclos/día ±4/±6/±8/±12 | coste/ciclo ±6 taker/maker pb');
const assets = db.prepare('SELECT DISTINCT asset FROM scout_books').all().map((r) => r.asset);
const out = [];
for (const a of assets) {
  const rows = db.prepare('SELECT * FROM scout_books WHERE asset = ? AND ts > ? ORDER BY ts').all(a, Date.now() - 2 * 864e5).map(toRow).filter((r) => Number.isFinite(r.gap) && r.width >= 0);
  if (rows.length < 100) continue;
  const c = med(rows.map((r) => r.gap));
  const dev = rows.map((r) => Math.abs(r.gap - c));
  const w = med(rows.map((r) => r.width));
  const st = HS.map((H) => bandStats(rows, H));
  out.push({ a, n: rows.length, w, c, d50: med(dev), d90: q(dev, 0.9), top: med(rows.map((r) => r.topUsd).filter(Number.isFinite)), st, cost6: FEES + w - 12, cost6m: FEES_MAKER + w - 12 });
}
out.sort((x, y) => (y.st[1]?.perDay ?? 0) - (x.st[1]?.perDay ?? 0));
for (const r of out) console.log(`${r.a.padEnd(8)}| ${r.n} | ${f1(r.w)} | ${f1(r.c)} | ${f1(r.d50)}/${f1(r.d90)} | ${Number.isFinite(r.top) ? r.top.toFixed(0) : '—'} | ${r.st.map((s) => f1(s?.perDay)).join(' / ')} | ${f1(r.cost6)} / ${f1(r.cost6m)}`);

// ---------- C. ¿qué venue se desvía? ----------
// En cada entrada en banda (±6 pb sobre la mediana móvil de 12 h), cuánto del salto del gap en los 60 s previos vino de cada
// venue, y en la vuelta (hasta volver al centro, máx. 30 min), cuál volvió. El que se desvía y vuelve es donde una orden
// maker recoge el flujo; el otro es la referencia.
console.log('\n===== C. QUIÉN SE DESVÍA (XAU, SOL, XRP; 3 días)');
for (const a of ['XAU', 'SOL', 'XRP']) {
  const rows = db.prepare('SELECT ts, risex_bid rb, risex_ask ra, txflow_bid tb, txflow_ask ta FROM spreads WHERE asset = ? AND ts > ? ORDER BY ts').all(a, Date.now() - 3 * 864e5)
    .map((r) => ({ ts: r.ts, rx: (r.rb + r.ra) / 2, tx: (r.tb + r.ta) / 2 }));
  if (rows.length < 1000) { console.log(a, 'pocas filas'); continue; }
  const W = 12 * 3600e3; const gapOf = (r) => (r.rx - r.tx) / r.tx * 1e4;
  // mediana móvil aproximada: mediana de cada hora previa (12 h)
  const hourly = new Map();
  for (const r of rows) { const h = Math.floor(r.ts / 3600e3); (hourly.get(h) ?? hourly.set(h, []).get(h)).push(gapOf(r)); }
  const hmed = new Map([...hourly].map(([h, g]) => [h, med(g)]));
  const centerAt = (ts) => { const h = Math.floor(ts / 3600e3); const xs = []; for (let k = h - 12; k < h; k++) if (hmed.has(k)) xs.push(hmed.get(k)); return xs.length >= 6 ? med(xs) : NaN; };
  let idx = 0; const ev = [];
  let inBand = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]; const c = centerAt(r.ts); if (!Number.isFinite(c)) continue;
    const d = gapOf(r) - c;
    if (!inBand && Math.abs(d) >= 6) {
      inBand = true;
      while (idx < i && rows[idx].ts < r.ts - 60e3) idx++;
      const p = rows[idx];
      const drx = (r.rx - p.rx) / p.tx * 1e4; const dtx = (r.tx - p.tx) / p.tx * 1e4;
      // vuelta
      let j = i; while (j < rows.length && rows[j].ts < r.ts + 1800e3 && Math.abs(gapOf(rows[j]) - c) > 1.5) j++;
      const back = j < rows.length && rows[j].ts < r.ts + 1800e3 ? rows[j] : null;
      ev.push({ drx, dtx, brx: back ? (back.rx - r.rx) / r.tx * 1e4 : null, btx: back ? (back.tx - r.tx) / r.tx * 1e4 : null, secs: back ? (back.ts - r.ts) / 1000 : null });
    } else if (inBand && Math.abs(d) < 3) inBand = false;
  }
  const share = (xs, ys) => { const sx = xs.reduce((s, x) => s + Math.abs(x), 0); const sy = ys.reduce((s, y) => s + Math.abs(y), 0); return sx + sy > 0 ? sx / (sx + sy) * 100 : NaN; };
  const done = ev.filter((e) => e.brx != null);
  console.log(`${a}: ${ev.length} entradas en banda | en la ida, parte del salto de RISEx ${f1(share(ev.map((e) => e.drx), ev.map((e) => e.dtx)))} % | en la vuelta (${done.length}), parte de RISEx ${f1(share(done.map((e) => e.brx), done.map((e) => e.btx)))} % | vuelta mediana ${f1(med(done.map((e) => e.secs)))} s`);
}

// ---------- D. carry de funding (7 d): diferencial RISEx − TxFlow por activo ----------
console.log('\n===== D. FUNDING 7 d (APR % medio por venue; carry = lo que cobra la mejor dirección del par cubierto)');
const fr = db.prepare('SELECT asset, venue, avg(apr) apr, count(*) n FROM funding_rates WHERE ts > ? GROUP BY asset, venue').all(Date.now() - 7 * 864e5);
const by = new Map();
for (const r of fr) (by.get(r.asset) ?? by.set(r.asset, {}).get(r.asset))[r.venue] = r;
const carry = [];
for (const [a, v] of by) if (v.risex && v.txflow) carry.push({ a, rx: v.risex.apr, tx: v.txflow.apr, carry: Math.abs(v.risex.apr - v.txflow.apr), dir: v.risex.apr > v.txflow.apr ? 'corto RISEx/largo TxFlow' : 'largo RISEx/corto TxFlow', n: Math.min(v.risex.n, v.txflow.n) });
carry.sort((x, y) => y.carry - x.carry);
for (const r of carry.slice(0, 20)) console.log(`${r.a.padEnd(8)} RISEx ${f1(r.rx)} | TxFlow ${f1(r.tx)} | carry ${f1(r.carry)} % APR (${r.dir}) | muestras ${r.n}`);
// estabilidad del signo: por día
console.log('\n--- estabilidad diaria del diferencial (top 8): APR por día, RISEx − TxFlow');
for (const r of carry.slice(0, 8)) {
  const days = db.prepare(`SELECT date(ts/1000,'unixepoch') d, venue, avg(apr) apr FROM funding_rates WHERE asset = ? AND ts > ? GROUP BY d, venue ORDER BY d`).all(r.a, Date.now() - 7 * 864e5);
  const m = new Map(); for (const x of days) (m.get(x.d) ?? m.set(x.d, {}).get(x.d))[x.venue] = x.apr;
  console.log(r.a.padEnd(8), [...m].map(([d, v]) => (v.risex != null && v.txflow != null ? f1(v.risex - v.txflow) : '—')).join(' '));
}

// ---------- E. profundidad: coste de llenar 8.000 USD (grabación) ----------
console.log('\n===== E. COSTE DE CRUZAR 8.000 USD (grabación, pb por pata: compra/venta en cada venue)');
for (const r of db.prepare('SELECT asset, count(*) n, avg(risex_buy_bps) rb, avg(risex_sell_bps) rs, avg(txflow_buy_bps) tb, avg(txflow_sell_bps) ts_ FROM record_books WHERE ts > ? GROUP BY asset').all(Date.now() - 2 * 864e5)) {
  console.log(`${r.asset}: RISEx ${f1(r.rb)}/${f1(r.rs)} · TxFlow ${f1(r.tb)}/${f1(r.ts_)} (n ${r.n})`);
}
db.close();
NODE
}
main </dev/null
