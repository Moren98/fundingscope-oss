#!/usr/bin/env bash
# SOLO LECTURA: ¿responde bien TxFlow y da abasto el colector desde que hay tres pares? No cambia nada ni imprime la cuenta.
#   cmd /c "ssh root@<tu-vps> bash -s < scripts\txflow-salud-vps.sh > diag-txflow.log 2>&1"
main() {
  local C="${FS_CONTAINER:-fundingscope-engine-1}"
  date -u
  echo "===== LOG (errores de venue, últimas 12 h)"
  docker logs --since 12h "$C" 2>&1 | sed -E 's/0x[0-9a-fA-F]{6,}/0x…/g; s/[0-9a-fA-F]{32,}/…/g' \
    | grep -iE 'txflow|timeout|internal server|429|unreachable|\[engine\]|\[spread\]' | tail -40 | cut -c1-300
  echo "===== PRUEBA DIRECTA DE TXFLOW DESDE EL CONTENEDOR"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const base = process.env.FS_TXFLOW_REST || 'https://api.txflow.com';
const ver = process.env.FS_TXFLOW_API_VERSION || '2026-08-16';
const user = process.env.FS_TXFLOW_ACCOUNT;
async function probe(name, body) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const t = Date.now();
    try {
      const r = await fetch(`${base}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': ver }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => null);
      out.push(`${r.status}${j?.success === false ? ':' + String(j.message).slice(0, 40) : ''} ${Date.now() - t}ms`);
    } catch (e) { out.push(`ERR ${String(e.message).slice(0, 40)} ${Date.now() - t}ms`); }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.log(name.padEnd(20), out.join(' | '));
}
await probe('l2Book XAU', { type: 'l2Book', coin: '51' });
await probe('clearinghouseState', { type: 'clearinghouseState', user });
await probe('userFills', { type: 'userFills', user });
await probe('userFunding', { type: 'userFunding', user, startTime: Date.now() - 864e5 });
NODE
  echo "===== BASE"
  docker exec -i "$C" node --no-warnings - <<'NODE'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 19) : t);
const show = (title, sql, ...a) => {
  console.log(`\n--- ${title}`);
  try {
    const rows = db.prepare(sql).all(...a);
    if (!rows.length) return console.log('(vacio)');
    console.log(Object.keys(rows[0]).join(' | '));
    for (const r of rows) console.log(Object.entries(r).map(([k, v]) => (/_ts$|^ts$/.test(k) ? iso(v) : typeof v === 'number' && !Number.isInteger(v) ? +v.toFixed(3) : v)).join(' | '));
  } catch (e) { console.log('ERROR', e.message); }
};
const h = Date.now() - 3 * 3600e3;
show('filas del colector por par y media hora (lo normal: unas 1.800 por par)', "SELECT asset, (ts/1800000)*1800000 AS desde_ts, count(*) n FROM spreads WHERE ts > ? GROUP BY asset, ts/1800000 ORDER BY desde_ts, asset", h);
show('último fill guardado por venue', 'SELECT venue, max(ts) ultimo_ts, count(*) n FROM venue_fills GROUP BY venue');
show('ops de las últimas 3 h', "SELECT created_ts, asset, kind, status, step FROM ops WHERE created_ts > ? ORDER BY created_ts", h);
show('estrategias', "SELECT key, substr(value, 1, 160) v FROM settings WHERE key LIKE 'spread:%'");
db.close();
NODE
}
main </dev/null
