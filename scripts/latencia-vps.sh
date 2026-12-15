#!/usr/bin/env bash
# SOLO LECTURA: latencia de cada pata de las órdenes reales, por venue, en los últimos N días. No cambia nada ni imprime la cuenta.
# Por venue: n, p50 y p90 (ms) de: operación creada -> orden enviada, tiempos internos de place() (cola, firma, permiso/nonce, respuesta del POST),
# envío -> respuesta de place(), y envío -> primer fill del venue (venue_fills.ts - op_orders.ts). Además, el desfase entre el primer fill de
# TxFlow y el primero de RISEx de la misma operación (positivo = RISEx después). Se mira la PRIMERA orden de cada (operación, venue), sin las
# rechazadas. Las órdenes anteriores a esta medición no tienen tiempos internos: salen como «sin dato». Desde la carpeta fundingscope, en cmd:
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\latencia-vps.sh > latencia.log 2>&1"
# Días a mirar (4 por defecto): cmd /c "ssh root@<tu-vps> ""FS_LATENCIA_DIAS=7 bash -s"" < scripts\latencia-vps.sh"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  local D="${FS_LATENCIA_DIAS:-4}"
  case "$D" in ''|*[!0-9]*) echo "FS_LATENCIA_DIAS debe ser un número entero de días"; return 1;; esac
  date -u
  echo "===== LATENCIA DE LAS PATAS (órdenes de los últimos $D días)"
  docker exec -i -e FS_LATENCIA_DIAS="$D" "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const days = Number(process.env.FS_LATENCIA_DIAS) > 0 ? Number(process.env.FS_LATENCIA_DIAS) : 4;
const since = Date.now() - days * 86400e3;
const have = new Set(db.prepare('PRAGMA table_info(op_orders)').all().map((c) => c.name));
const col = (c) => (have.has(c) ? `o.${c}` : 'NULL');
// primera orden (no rechazada) de cada (operación, venue) y su primer fill de venue
const rows = db.prepare(`SELECT o.venue AS venue, o.op_id AS op_id, o.ts AS sent_ts, p.created_ts AS created_ts,
    ${col('queue_ms')} AS queue_ms, ${col('sign_ms')} AS sign_ms, ${col('permit_ms')} AS permit_ms, ${col('post_ms')} AS post_ms,
    ${col('nonce_pre')} AS nonce_pre, ${col('retries')} AS retries, ${col('done_ts')} AS done_ts,
    (SELECT MIN(f.ts) FROM venue_fills f WHERE f.op_id = o.op_id AND f.venue = o.venue) AS fill_ts
  FROM op_orders o JOIN ops p ON p.id = o.op_id
  WHERE o.ts >= ? AND o.status IS NOT 'rejected'
    AND o.ts = (SELECT MIN(o2.ts) FROM op_orders o2 WHERE o2.op_id = o.op_id AND o2.venue = o.venue AND o2.status IS NOT 'rejected')
  ORDER BY o.ts`).all(since);
const num = (x) => (x === null || x === undefined ? null : Number(x));
const pct = (sorted, p) => {
  if (!sorted.length) return null;
  const idx = p / 100 * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
};
const cell = (v) => (v === null ? 'sin dato' : String(Math.round(v)));
const line = (venue, name, values) => {
  const s = values.filter((v) => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  console.log([venue, name, s.length, cell(pct(s, 50)), cell(pct(s, 90))].join(' | '));
};
const diff = (a, b) => (a === null || b === null ? null : a - b);
console.log(['venue', 'metrica_ms', 'n', 'p50', 'p90'].join(' | '));
if (!rows.length) console.log('(sin órdenes en el periodo)');
for (const venue of ['txflow', 'risex']) {
  const r = rows.filter((x) => x.venue === venue);
  if (!r.length) continue;
  line(venue, 'op_creada->envio', r.map((x) => diff(num(x.sent_ts), num(x.created_ts))));
  line(venue, 'cola_peticiones', r.map((x) => num(x.queue_ms)));
  line(venue, 'firma_hecha', r.map((x) => num(x.sign_ms)));
  line(venue, 'permiso_nonce_firma', r.map((x) => num(x.permit_ms)));
  line(venue, 'respuesta_post', r.map((x) => num(x.post_ms)));
  line(venue, 'envio->place_vuelve', r.map((x) => diff(num(x.done_ts), num(x.sent_ts))));
  line(venue, 'envio->fill_venue', r.map((x) => diff(num(x.fill_ts), num(x.sent_ts))));
  const withNonce = r.filter((x) => num(x.nonce_pre) !== null);
  if (venue === 'risex') {
    console.log([venue, 'nonce_precargado(%)', withNonce.length, withNonce.length ? Math.round(withNonce.filter((x) => Number(x.nonce_pre) === 1).length / withNonce.length * 100) : 'sin dato', ''].join(' | '));
    const withRetries = r.filter((x) => num(x.retries) !== null);
    console.log([venue, 'con_reintento_nonce', withRetries.length, withRetries.filter((x) => Number(x.retries) > 0).length, ''].join(' | '));
  }
}
// desfase del primer fill de RISEx respecto al primero de TxFlow de la misma operación
const byOp = new Map();
for (const x of rows) { const o = byOp.get(x.op_id) ?? {}; o[x.venue] = num(x.fill_ts); byOp.set(x.op_id, o); }
line('ambos', 'desfase_fill_risex-txflow', [...byOp.values()].map((o) => diff(o.risex ?? null, o.txflow ?? null)));
db.close();
NODE
}
main </dev/null
