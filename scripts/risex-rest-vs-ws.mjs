// SOLO LECTURA: compara el libro REST de RISEx con su WebSocket durante 3 min (¿REST sirve libros atrasados?).
//   ssh root@<tu-vps> "docker exec -i fundingscope-engine-1 node --no-warnings --input-type=module -" < scripts/risex-rest-vs-ws.mjs
const base = process.env.FS_RISEX_REST || 'https://api.rise.trade';
const MARKETS = { 17: 'XAU', 4: 'SOL' };
const books = {}; const hist = {}; // id -> {bids: Map, asks: Map}; id -> [{t, bid, ask}]
const best = (id) => { const b = books[id]; if (!b) return null; const bid = Math.max(...b.bids.keys()); const ask = Math.min(...b.asks.keys()); return { bid, ask }; };
const apply = (id, side, levels) => { for (const l of levels) { const p = Number(l.price); if (Number(l.quantity) === 0) books[id][side].delete(p); else books[id][side].set(p, Number(l.quantity)); } };
const note = (id) => { const b = best(id); if (!b) return; const h = (hist[id] ??= []); const last = h.at(-1); if (!last || last.bid !== b.bid || last.ask !== b.ask) h.push({ t: Date.now(), ...b }); };
const ws = new WebSocket('wss://ws.rise.trade/ws');
let updates = 0;
ws.onopen = () => ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'orderbook', market_ids: Object.keys(MARKETS).map(Number) } }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data); if (m.channel !== 'orderbook') return; const id = Number(m.market_id ?? m.data?.market_id);
  if (m.type === 'snapshot') { books[id] = { bids: new Map(), asks: new Map() }; apply(id, 'bids', m.data.bids); apply(id, 'asks', m.data.asks); }
  else if (m.type === 'update' && books[id]) { updates++; apply(id, 'bids', m.data.bids ?? []); apply(id, 'asks', m.data.asks ?? []); }
  note(id);
};
const stats = {};
const poll = async (id) => {
  const t0 = Date.now();
  const j = await (await fetch(`${base}/v1/orderbook?market_id=${id}&limit=5`)).json();
  const d = j.data ?? j; const t1 = Date.now();
  const rb = Number(d.bids[0].price), ra = Number(d.asks[0].price);
  const s = (stats[MARKETS[id]] ??= { n: 0, same: 0, stale: 0, staleMs: [], unknown: 0, gapBps: [] });
  s.n++;
  const cur = best(id); if (!cur) return;
  if (cur.bid === rb && cur.ask === ra) { s.same++; return; }
  // ¿coincide con un estado anterior del WebSocket?
  const h = hist[id] ?? []; let found = null;
  for (let i = h.length - 2; i >= 0; i--) if (h[i].bid === rb && h[i].ask === ra) { found = h[i + 1].t; break; }
  const mid = (cur.bid + cur.ask) / 2; s.gapBps.push(Math.abs((rb + ra) / 2 - mid) / mid * 1e4);
  if (found) { s.stale++; s.staleMs.push(t0 - found); } else s.unknown++;
};
const start = Date.now();
while (Date.now() - start < 180000) {
  await Promise.all(Object.keys(MARKETS).map((id) => poll(Number(id)).catch(() => {})));
  await new Promise((r) => setTimeout(r, 300));
}
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : null; };
for (const [k, s] of Object.entries(stats)) console.log(`${k}: REST ${s.n} lecturas | igual al WS ${s.same} | atrasado (un estado anterior del WS) ${s.stale}, retraso med ${q(s.staleMs, .5)} ms p90 ${q(s.staleMs, .9)} max ${q(s.staleMs, 1)} | distinto y nunca visto ${s.unknown} | diferencia de medio med ${q(s.gapBps, .5)?.toFixed(2)} pb p90 ${q(s.gapBps, .9)?.toFixed(2)} max ${q(s.gapBps, 1)?.toFixed(2)}`);
console.log('updates WS', updates, '| cambios de mejor precio XAU', hist[17]?.length, 'SOL', hist[4]?.length);
process.exit(0);
