#!/usr/bin/env node
// Prueba de humo de la pata maker de RISEx contra el venue REAL: coloca UNA orden post-only mínima muy por debajo del mercado,
// la lee en las órdenes abiertas, la cancela por id y confirma que ya no está. Usa los mismos métodos que el motor
// (RiseXClient.cancelOrder; formas verificadas el 2026-11-03), así que sirve para comprobar el venue tras un cambio de API.
//
//   docker exec fundingscope-engine-1 node scripts/capture-maker.js                 (solo lectura: órdenes abiertas del mercado)
//   docker exec fundingscope-engine-1 node scripts/capture-maker.js --confirm        (ESCRIBE: ver abajo)
//        [--asset XAU] [--offset-pct 8] [--allow-cancel-all]
//
// Con --confirm (cuenta y clave de sesión del propio motor, leídas del entorno del contenedor y nunca impresas):
//   1) comprueba que no hay otras órdenes abiertas en el mercado (si las hay, se para);
//   2) coloca una compra post-only GTC del tamaño mínimo (0,0025 XAU, ~10 $) --offset-pct % (8 por defecto) POR DEBAJO del mejor
//      bid: no puede ejecutarse (un post-only se rechaza si cruza);
//   3) la lee en GET /v1/orders/open, la cancela por id y relee para confirmar que ya no existe.
// Si la cancelación por id falla, la orden se queda en reposo: lo dice en voz alta con su client_order_id (cancélala a mano en la
// web de RISEx). --allow-cancel-all añade el cancel-all del mercado como último recurso; como el paso 1 garantiza que no había otras
// órdenes, no cancela nada ajeno. Escribe las respuestas en /tmp/capture-maker/*.json y las muestra (listas recortadas a 3).

import { mkdirSync, writeFileSync } from 'node:fs';
import { RiseXClient } from '../server/execution/risex-client.js';
import { RISEX_REST } from '../server/execution/config.js';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (!process.argv[i].startsWith('--')) continue;
  const next = process.argv[i + 1];
  if (next !== undefined && !next.startsWith('--')) { args[process.argv[i].slice(2)] = next; i++; } else args[process.argv[i].slice(2)] = true;
}
const asset = String(args.asset ?? 'XAU').toUpperCase();
const offsetPct = Number(args['offset-pct'] ?? 8);
const OUT = '/tmp/capture-maker';
const account = process.env.FS_RISEX_ACCOUNT;
const signerKey = process.env.FS_RISEX_SIGNER_KEY;
if (!/^0x[0-9a-fA-F]{40}$/.test(account ?? '') || !signerKey) {
  console.error('Faltan FS_RISEX_ACCOUNT / FS_RISEX_SIGNER_KEY en el entorno (ejecútalo dentro del contenedor del motor).');
  process.exit(2);
}
if (!(offsetPct >= 3)) { console.error('--offset-pct debe ser >= 3 (la orden tiene que quedar lejos del mercado).'); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const client = new RiseXClient({ account, signerKey, rest: RISEX_REST });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cut = (v) => (Array.isArray(v) ? v.slice(0, 3).map(cut) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)])) : v);
let n = 0;
const show = (name, data) => {
  writeFileSync(`${OUT}/${String(++n).padStart(2, '0')}-${name}.json`, JSON.stringify(data, null, 2));
  console.log(`\n--- ${name} ---\n${JSON.stringify(cut(data), null, 1)}`);
};
const errOf = (e) => ({ status: e.status ?? null, error: String(e.message).slice(0, 400), body: e.body ?? null });

const markets = (await client.get('/v1/markets')).markets ?? [];
const m = markets.find((x) => String(x.base_asset_symbol ?? '').split('/')[0] === asset && x.active !== false);
if (!m) { console.error(`No hay mercado activo para ${asset}`); process.exit(2); }
const marketId = Number(m.market_id);
// GET /v1/orders/open: market_id es obligatorio; su `total_orders` es poco fiable y no se usa
const openOrders = async () => (await client.get(`/v1/orders/open?account=${account}&market_id=${marketId}`)).orders ?? [];

const before = await openOrders();
show('open-orders-before', { market_id: marketId, orders: before });
if (!args.confirm) process.exit(0);
if (before.length > 0) { console.error('\nYa hay órdenes abiertas en este mercado: no se hace nada (cancélalas o espera).'); process.exit(1); }

const step = Number(m.config.step_size);
const tick = Number(m.config.step_price);
const minSize = Number(m.config.min_order_size);
const bid = Number((await client.get(`/v1/orderbook?market_id=${marketId}`)).bids?.[0]?.price);
if (!(bid > 0)) { console.error('Sin libro de compra'); process.exit(2); }
const cloid = String(BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000)));
const body = {
  market_id: marketId, side: 0, order_type: 1, price_ticks: Math.floor(bid * (1 - offsetPct / 100) / tick), size_steps: Math.ceil(minSize / step - 1e-9),
  time_in_force: 0, post_only: true, reduce_only: false, stp_mode: 2, ttl_units: 0, client_order_id: cloid, builder_id: 0,
};
console.log(`Orden post-only: comprar ${(body.size_steps * step).toFixed(4)} ${asset} a ${(body.price_ticks * tick).toFixed(2)} (mejor bid ${bid}), client_order_id ${cloid}`);
let placed;
try { placed = { ok: true, reply: await client.placeOrder(body) }; } catch (e) { placed = { ok: false, ...errOf(e) }; }
show('place-postonly', { request: body, response: placed });
if (!placed.ok) process.exit(1);

await sleep(1500);
const mine = (await openOrders()).find((o) => o.client_order_id === cloid);
show('open-orders-after-place', { found: Boolean(mine), order: mine ?? null });
if (!mine) { console.error('\nLa orden no aparece abierta tras colocarla (¿se ejecutó o se rechazó?). Revisa la web de RISEx.'); process.exit(1); }

try {
  show('cancel-by-id', { ok: true, reply: await client.cancelOrder(marketId, mine.order_id, mine.resting_order_id) });
} catch (e) {
  show('cancel-by-id', { ok: false, ...errOf(e) });
}
await sleep(2500);
let remaining = (await openOrders()).some((o) => o.client_order_id === cloid);
if (remaining && args['allow-cancel-all']) {
  try { show('cancel-all', { ok: true, reply: await client.cancelAll(marketId) }); } catch (e) { show('cancel-all', { ok: false, ...errOf(e) }); }
  await sleep(2500);
  remaining = (await openOrders()).some((o) => o.client_order_id === cloid);
}
console.log(remaining
  ? `\n!!! LA ORDEN SIGUE EN REPOSO (client_order_id ${cloid}): cancélala a mano en la web de RISEx (compra de ${(body.size_steps * step).toFixed(4)} ${asset} muy por debajo del mercado). No puede ejecutarse, pero no la dejes.`
  : '\nLIMPIO: la orden ya no aparece en las órdenes abiertas.');
process.exit(remaining ? 1 : 0);
