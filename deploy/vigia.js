// Vigía (SOLO LECTURA de la base del motor). Lo lanza deploy/vigia.sh dentro del contenedor:
//   docker exec -i -e VIGIA_STATE='{...}' fundingscope-engine-1 node - < deploy/vigia.js
// Escribe en stdout una línea por mensaje para Telegram («MSG <json>») y al final el estado nuevo («STATE <json>»).
// Qué vigila (todos los activos con estrategia de spread o carry real):
//   - ciclo real cerrado: resumen y acumulado desde VIGIA_FROM
//   - posible bucle: muchas ops o muchas órdenes rechazadas de un activo desde la última pasada
//   - contabilidad de un dueño bot con patas descuadradas, o con posición y sin ciclo abierto
//   - activo que entra en pausa; ops abiertas que no terminan
// Un mismo aviso no se repite antes de REPEAT_MS.
const { DatabaseSync } = require('node:sqlite');

const REPEAT_MS = 6 * 3600e3;
const LOOP_OPS = 8; // ops de un activo en una pasada (~10 min) que ya huelen a bucle
const LOOP_REJECTS = 5;
const STUCK_MS = 10 * 60e3;
const FROM = Date.parse(process.env.VIGIA_FROM || '2026-11-25T08:06:22Z');

const db = new DatabaseSync(process.env.FS_ENGINE_DB || '/data/engine.db', { readOnly: true });
const all = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);
const now = Date.now();
let prev = {};
try { prev = JSON.parse(process.env.VIGIA_STATE || '{}'); } catch { prev = {}; }
const since = Number(prev.since) > 0 ? Number(prev.since) : now - 10 * 60e3;
const sent = { ...(prev.sent ?? {}) };
const out = [];
const say = (key, text) => {
  if (key && now - (sent[key] ?? 0) < REPEAT_MS) return;
  if (key) sent[key] = now;
  out.push(text);
};
const usd = (v) => (v == null ? '¿?' : `${v >= 0 ? '+' : ''}${v.toFixed(2)} USD`);
const cost = (v) => (v == null ? '¿?' : `${Math.abs(v).toFixed(2)} USD`);
const hours = (ms) => `${(ms / 3600e3).toFixed(1)} h`;

// ---- estrategias reales: settings spread:<ASSET> / carry:<ASSET> ----
const strategies = all("SELECT key, value FROM settings WHERE key LIKE 'spread:%' OR key LIKE 'carry:%'")
  .filter((r) => !/paper/.test(r.key))
  .map((r) => {
    const [kind, asset] = r.key.split(':');
    let st = {};
    try { st = JSON.parse(r.value); } catch { /* estado ilegible: se trata como vacío */ }
    return { kind, asset, owner: `bot:${kind}-${asset}`, st };
  });

// ---- ciclos reales cerrados ----
// por id, no por exit_ts: un ciclo se guarda al terminar de cerrar, con la hora en que EMPEZÓ a cerrarse
const maxId = (t) => Number(one(`SELECT COALESCE(MAX(id), 0) id FROM ${t}`).id);
const spreadFrom = Number.isFinite(prev.spreadId) ? prev.spreadId : maxId('spread_cycles');
const carryFrom = Number.isFinite(prev.carryId) ? prev.carryId : maxId('carry_cycles');
for (const c of all("SELECT asset, entry_ts, exit_ts, reason, direction, real_pnl_usd, pnl_usd, real_fees_usd FROM spread_cycles WHERE mode='real' AND id > ? ORDER BY id", spreadFrom)) {
  const acc = one("SELECT count(*) n, sum(real_pnl_usd) real, sum(real_fees_usd) fees, sum(real_pnl_usd > 0) wins FROM spread_cycles WHERE mode='real' AND asset=? AND exit_ts > ?", c.asset, FROM);
  say(null, [
    `Ciclo ${c.asset} cerrado (${c.reason}${c.direction ? `, ${c.direction}` : ''}, ${hours(c.exit_ts - c.entry_ts)}): real ${usd(c.real_pnl_usd)}, estimado ${usd(c.pnl_usd)}, comisiones ${cost(c.real_fees_usd)}.`,
    `Desde ${new Date(FROM).toISOString().slice(0, 16)}Z en ${c.asset}: ${acc.n} ciclos, ${acc.wins ?? 0} ganadores, real ${usd(acc.real ?? 0)} (comisiones ${cost(acc.fees ?? 0)}).`,
  ].join('\n'));
}

for (const c of all("SELECT asset, entry_ts, exit_ts, reason, direction, net_usd, funding_real_usd, fees_usd FROM carry_cycles WHERE mode='real' AND id > ? ORDER BY id", carryFrom)) {
  say(null, `Ciclo de carry ${c.asset} cerrado (${c.reason}, ${hours(c.exit_ts - c.entry_ts)}): neto ${usd(c.net_usd)}, funding ${usd(c.funding_real_usd)}, comisiones ${cost(c.fees_usd)}.`);
}

// ---- posible bucle ----
for (const r of all("SELECT asset, count(*) n, group_concat(DISTINCT kind || '/' || step) kinds FROM ops WHERE created_ts > ? GROUP BY asset HAVING count(*) >= ?", since, LOOP_OPS)) {
  say(`loop-ops:${r.asset}`, `Posible bucle en ${r.asset}: ${r.n} operaciones desde ${new Date(since).toISOString().slice(11, 16)}Z (${r.kinds}). Revisa el motor.`);
}
for (const r of all("SELECT asset, venue, count(*) n FROM op_orders WHERE ts > ? AND status='rejected' GROUP BY asset, venue HAVING count(*) >= ?", since, LOOP_REJECTS)) {
  say(`loop-rej:${r.asset}:${r.venue}`, `${r.asset}: ${r.n} órdenes rechazadas por ${r.venue} desde ${new Date(since).toISOString().slice(11, 16)}Z. Revisa el log del motor.`);
}

// ---- contabilidad de los dueños bot ----
const busy = new Set(all("SELECT DISTINCT asset FROM ops WHERE status NOT IN ('done','failed','unwound')").map((r) => r.asset));
for (const { kind, asset, owner, st } of strategies) {
  const q = Object.fromEntries(all('SELECT venue, sum(qty) q FROM fills WHERE asset=? AND owner=? GROUP BY venue', asset, owner).map((r) => [r.venue, r.q ?? 0]));
  const rx = q.risex ?? 0;
  const tx = q.txflow ?? 0;
  const size = Number(st.cfg?.size) || Math.max(Math.abs(rx), Math.abs(tx));
  // polvo de redondeo (cada venue tiene su paso; XAU deja RISEx 0,0001 / TxFlow 0,001): no es posición ni descuadre
  const dust = Math.max(0.01 * size, 1e-9);
  const held = Math.abs(rx) > dust || Math.abs(tx) > dust;
  const cycle = kind === 'spread' ? st.cycle : st.pos;
  if (busy.has(asset)) continue; // con una op en curso las patas pueden ir descuadradas un momento
  if (held && Math.abs(rx + tx) > Math.max(0.05 * size, 1e-6)) {
    say(`ledger-imb:${owner}`, `${owner}: patas descuadradas en la contabilidad (RISEx ${+rx.toFixed(6)}, TxFlow ${+tx.toFixed(6)}). Puede haber una pata sin cubrir.`);
  }
  if (held && !cycle) {
    say(`ledger-orphan:${owner}`, `${owner}: la contabilidad tiene posición (RISEx ${+rx.toFixed(6)}, TxFlow ${+tx.toFixed(6)}) pero la estrategia no tiene ciclo abierto.`);
  }
}

// ---- pausas nuevas ----
const paused = Object.fromEntries(all('SELECT asset, reason FROM paused').map((r) => [r.asset, r.reason]));
for (const [asset, reason] of Object.entries(paused)) {
  if ((prev.paused ?? {})[asset] !== reason) say(null, `${asset} ha entrado en pausa (${reason}). No abre nada hasta que lo reanudes.`);
}

// ---- ops que no terminan ----
for (const r of all("SELECT id, asset, kind, step, created_ts FROM ops WHERE status NOT IN ('done','failed','unwound') AND created_ts < ?", now - STUCK_MS)) {
  say(`stuck:${r.id}`, `${r.asset}: la operación ${r.kind} ${String(r.id).slice(0, 8)} sigue abierta desde hace ${hours(now - r.created_ts)} (paso ${r.step}).`);
}

for (const k of Object.keys(sent)) if (now - sent[k] > 2 * REPEAT_MS) delete sent[k];
for (const m of out) console.log(`MSG ${JSON.stringify(m)}`);
console.log(`STATE ${JSON.stringify({ since: now, sent, paused, spreadId: maxId('spread_cycles'), carryId: maxId('carry_cycles') })}`);
