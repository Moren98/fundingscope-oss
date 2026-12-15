// SOLO LECTURA: deslizamiento sobre el mejor precio para 8k/16k/25k USD en los dos venues.
//   ssh root@<tu-vps> "docker exec -i -w /app fundingscope-engine-1 node --no-warnings --input-type=module -" < scripts/profundidad-vps.mjs
import { RISEX_REST, TXFLOW_REST, TXFLOW_API_VERSION } from '/app/server/execution/config.js';
import { readFileSync } from 'node:fs';
const rxm = await (await fetch(`${RISEX_REST}/v1/markets`)).json();
const rmk = new Map(((rxm.data ?? rxm).markets ?? []).map((m) => [String(m.base_asset_symbol ?? m.config?.name).split('/')[0], m.market_id ?? m.id]));
const txm = await (await fetch(`${TXFLOW_REST}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION }, body: JSON.stringify({ type: 'perpMeta' }) })).json();
const uni = (txm.data?.universe ?? txm.universe ?? []);
const tidx = new Map(uni.map((m, i) => [String(m.name).split('-')[0], m.index ?? i]));
const walk = (lv, usd) => { let left = usd, cost = 0, qty = 0; const best = lv[0].px; for (const { px, sz } of lv) { const v = Math.min(left, px * sz); cost += v; qty += v / px; left -= v; if (left <= 1e-9) break; } return left > 1e-9 ? null : Math.abs(cost / qty - best) / best * 1e4; };
const SIZES = [8000, 16000, 25000];
const assets = process.argv[2]?.split(',') ?? ['XAU','SOL','XRP','BTC','ETH','BNB','HYPE','ZEC','SKHYNIX','AERO','SOXL','MU','NVDA','META','EWZ','SPY','QQQ'];
console.log('activo | pb de deslizamiento sobre el mejor precio para', SIZES.join('/'), 'USD | RISEx compra · RISEx venta · TxFlow compra · TxFlow venta | horquillas pb');
for (const a of assets) {
  try {
    const rid = rmk.get(a); const tid = tidx.get(a);
    if (rid == null || tid == null) { console.log(a, 'no está en los dos', rid, tid); continue; }
    const rb = (await (await fetch(`${RISEX_REST}/v1/orderbook?market_id=${rid}&limit=100`)).json()).data;
    const tb = (await (await fetch(`${TXFLOW_REST}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION }, body: JSON.stringify({ type: 'l2Book', coin: String(tid) }) })).json()).data;
    const R = (l) => l.map((x) => ({ px: Number(x.price), sz: Number(x.quantity) }));
    const T = (l) => l.map((x) => ({ px: Number(x.px), sz: Number(x.sz) }));
    const rbids = R(rb.bids), rasks = R(rb.asks), tbids = T(tb.levels[0]), tasks = T(tb.levels[1]);
    const f = (x) => (x == null ? ' >libro' : x.toFixed(1).padStart(6));
    const cells = SIZES.map((s) => [walk(rasks, s), walk(rbids, s), walk(tasks, s), walk(tbids, s)].map(f).join(' ')).join(' | ');
    const mid = (rbids[0].px + rasks[0].px) / 2;
    console.log(`${a.padEnd(8)}| ${cells} | spread RISEx ${((rasks[0].px - rbids[0].px) / mid * 1e4).toFixed(1)} TxFlow ${((tasks[0].px - tbids[0].px) / mid * 1e4).toFixed(1)}`);
  } catch (e) { console.log(a, 'ERROR', e.message); }
  await new Promise((r) => setTimeout(r, 300));
}
