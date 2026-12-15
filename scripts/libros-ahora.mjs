// SOLO LECTURA: lo que cuesta AHORA cruzar el libro de los dos venues con un tamaño dado. APIs públicas, sin claves.
//   node scripts/libros-ahora.mjs [ACTIVO,ACTIVO...] [USD por pata=8000] [muestras=6]
// Cruce = media de los dos sentidos de (coste de comprar + coste de vender en el otro venue) respecto al mid de cada uno, en pb de precio por par.
// Es la cifra que hay que restar al margen de scripts/sim-velas.cjs. Fuera de horario, la de acciones y materias primas no representa nada.
const only = process.argv[2] ? process.argv[2].split(',') : null;
const USD = Number(process.argv[3] ?? 8000);
const SAMPLES = Number(process.argv[4] ?? 6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function txflow(body) {
  const r = await fetch('https://api.txflow.com/info', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': '2026-08-16' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.success) throw new Error(j.message);
  return j.data;
}
const risex = async (p) => (await (await fetch(`https://api.rise.trade${p}`)).json()).data;

// precio medio de llenar usd contra los niveles; null si el libro no llega
function vwap(levels, usd) {
  let left = usd, qty = 0;
  for (const [px, sz] of levels) {
    const take = Math.min(left, px * sz);
    left -= take; qty += take / px;
    if (left <= 1e-9) return usd / qty;
  }
  return null;
}
function sideCost(bids, asks) {
  if (!bids.length || !asks.length) return null;
  const mid = (bids[0][0] + asks[0][0]) / 2;
  const buy = vwap(asks, USD), sell = vwap(bids, USD);
  return { top: (asks[0][0] - bids[0][0]) / 2 / mid * 1e4, buy: buy == null ? null : (buy - mid) / mid * 1e4, sell: sell == null ? null : (mid - sell) / mid * 1e4 };
}
const lv = (a, p, s) => a.map((x) => [Number(x[p]), Number(x[s])]).filter(([px, sz]) => px > 0 && sz > 0);

const meta = await txflow({ type: 'perpMeta' });
const idx = new Map((meta.universe ?? meta).map((u) => [u.baseCurrency, u.index]));
const rows = (await risex('/v1/markets')).markets;
const assets = rows.map((m) => ({ id: m.market_id, asset: m.config.name.split('/')[0], name: m.config.name }))
  .filter((m) => !m.name.includes('deprecated') && idx.has(m.asset) && (!only || only.includes(m.asset)));

const acc = new Map(assets.map((a) => [a.asset, []]));
let shown = false;
for (let s = 0; s < SAMPLES; s += 1) {
  for (const a of assets) {
    try {
      const [rb, tb] = await Promise.all([risex(`/v1/orderbook?market_id=${a.id}`), txflow({ type: 'l2Book', coin: String(idx.get(a.asset)) })]);
      if (!shown) { console.error(JSON.stringify(rb).slice(0, 160), JSON.stringify(tb).slice(0, 160)); shown = true; }
      const R = sideCost(lv(rb.bids, 'price', 'quantity'), lv(rb.asks, 'price', 'quantity'));
      const T = sideCost(lv(tb.levels[0], 'px', 'sz'), lv(tb.levels[1], 'px', 'sz'));
      if (!R || !T) continue;
      const dirs = [R.buy == null || T.sell == null ? null : R.buy + T.sell, R.sell == null || T.buy == null ? null : R.sell + T.buy];
      acc.get(a.asset).push({ top: R.top + T.top, cross: dirs.includes(null) ? null : (dirs[0] + dirs[1]) / 2 });
    } catch (e) { console.error(a.asset, e.message); }
  }
  if (s < SAMPLES - 1) await sleep(10_000);
}
const med = (x) => { const s = x.filter((v) => v != null).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : null; };
const out = [...acc].map(([asset, v]) => ({ asset, n: v.length, top: med(v.map((x) => x.top)), cross: med(v.map((x) => x.cross)), full: v.filter((x) => x.cross != null).length }));
console.log(`activo   L1 pb  cruce ${USD} USD pb  muestras llenas`);
for (const r of out.sort((p, q) => (p.cross ?? 1e9) - (q.cross ?? 1e9))) {
  console.log(`${r.asset.padEnd(8)} ${(r.top?.toFixed(2) ?? '—').padStart(6)} ${(r.cross?.toFixed(2) ?? 'NO LLENA').padStart(10)} ${`${r.full}/${r.n}`.padStart(10)}`);
}
