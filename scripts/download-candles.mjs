// SOLO LECTURA: baja velas de 1 minuto de RISEx y TxFlow de los activos que están en los dos, con las APIs públicas, sin claves.
//   node scripts/download-candles.mjs [días=90] [ACTIVO,ACTIVO...]
// Deja capture/candles/<ACTIVO>.csv.gz con una fila por minuto: ts,rc,rv,tc,tv,tn (cierre y volumen en base de cada venue; tn = trades de TxFlow).
// Una columna vacía = ese venue no operó en ese minuto. Son precios de TRADES, no de libro: la horquilla hay que sacarla de otro lado.
//   RISEx  GET /v1/trading-view-data?market_id&from&to  (from/to en ns; solo da 1m aunque se pida otra resolución; corta a 10.001 filas)
//   TxFlow POST /info {type:'candleSnapshot',req:{coin,interval,startTime,endTime}}
import { mkdirSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const DAY = 864e5;
const CHUNK = 2 * DAY; // 2.880 velas: por debajo del tope de RISEx y de lo que TxFlow devuelve (con 3 días da vacío)
const WORKERS = 4;
const OUT = 'capture/candles';
const days = Number(process.argv[2] ?? 90);
const only = process.argv[3]?.split(',');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(fn) {
  for (let i = 0; ; i += 1) {
    try { return await fn(); } catch (e) {
      if (i >= 4) throw e;
      await sleep(1000 * 2 ** i);
    }
  }
}
async function txflow(body) {
  return retry(async () => {
    const r = await fetch('https://api.txflow.com/info', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': '2026-08-16' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`txflow ${r.status}`);
    const j = await r.json();
    if (!j.success) throw new Error(`txflow ${j.message}`);
    return j.data;
  });
}
async function risex(path) {
  return retry(async () => {
    const r = await fetch(`https://api.rise.trade${path}`);
    if (!r.ok) throw new Error(`risex ${r.status}`);
    return (await r.json()).data;
  });
}
const ns = (ms) => `${BigInt(Math.floor(ms)) * 1000000n}`;

const rows = (await risex('/v1/markets')).markets ?? [];
const meta = await txflow({ type: 'perpMeta' });
const txNames = new Set((meta.universe ?? meta).map((u) => u.baseCurrency));
const assets = rows
  .map((m) => ({ id: m.market_id, asset: (m.config?.name ?? '').split('/')[0], name: m.config?.name ?? '' }))
  .filter((m) => !m.name.includes('deprecated') && txNames.has(m.asset) && (!only || only.includes(m.asset)));
console.log(`${assets.length} activos: ${assets.map((a) => a.asset).join(' ')}`);

const end = Math.floor(Date.now() / 60e3) * 60e3;
const start = end - days * DAY;
mkdirSync(OUT, { recursive: true });

async function one({ id, asset }) {
  const byMin = new Map();
  const at = (t) => byMin.get(t) ?? byMin.set(t, {}).get(t);
  for (let a = start; a < end; a += CHUNK) {
    const b = Math.min(a + CHUNK, end);
    const [r, t] = await Promise.all([
      risex(`/v1/trading-view-data?market_id=${id}&from=${ns(a)}&to=${ns(b)}`),
      txflow({ type: 'candleSnapshot', req: { coin: asset, interval: '1m', startTime: a, endTime: b } }),
    ]);
    for (const c of r.data ?? []) {
      const m = at(Math.round(Number(c.time) / 1e6));
      m.rc = c.close; m.rv = c.volume;
    }
    for (const c of t ?? []) {
      const m = at(c.t);
      m.tc = c.c; m.tv = c.v; m.tn = c.n;
    }
  }
  const lines = ['ts,rc,rv,tc,tv,tn'];
  for (const t of [...byMin.keys()].sort((x, y) => x - y)) {
    const m = byMin.get(t);
    lines.push(`${t},${m.rc ?? ''},${m.rv ?? ''},${m.tc ?? ''},${m.tv ?? ''},${m.tn ?? ''}`);
  }
  writeFileSync(`${OUT}/${asset}.csv.gz`, gzipSync(lines.join('\n')));
  console.log(asset, lines.length - 1, 'minutos');
}

const queue = [...assets];
await Promise.all(Array.from({ length: WORKERS }, async () => {
  for (let a = queue.shift(); a; a = queue.shift()) {
    try { await one(a); } catch (e) { console.log(a.asset, 'ERROR', e.message); }
  }
}));
console.log('fin');
