// SOLO LECTURA: captura ambos libros por evento, sin claves ni órdenes.
// node scripts/capture-ws-books.mjs --assets BNB,ZEC,HYPE,SPY,QQQ,MU,BTC,ETH --seconds 172800 --out data/ws-books.jsonl
import { createWriteStream, existsSync } from 'node:fs';
import { finished } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { loadRegistry, withTimeout } from '../server/engine/main.js';
import { createRisexBookStream } from '../server/engine/venues/risex-stream.js';
import { createTxflowBookStream } from '../server/engine/venues/txflow-stream.js';
import { fillCostBps } from '../server/engine/recorder.js';

export function captureRow(asset, changedVenue, books, usd, ts = Date.now(), depth = 20) {
  const { risex: r, txflow: x } = books;
  const pack = (b) => {
    const mid = (b.bid + b.ask) / 2;
    return { bid: b.bid, ask: b.ask, receivedAt: b.receivedAt ?? b.ts, time: b.time ?? null, block: b.block ?? null, generation: b.generation ?? null,
      levels: { bids: (b.levels?.bids ?? []).slice(0, depth), asks: (b.levels?.asks ?? []).slice(0, depth) },
      buyBps: fillCostBps(b.levels?.asks, mid, usd, 'buy'), sellBps: fillCostBps(b.levels?.bids, mid, usd, 'sell') };
  };
  const mid = (r.bid + r.ask + x.bid + x.ask) / 4;
  return { type: 'book', asset, ts, changedVenue, usd, risex: pack(r), txflow: pack(x),
    buyRisexPct: (x.bid - r.ask) / mid * 100, sellRisexPct: (r.bid - x.ask) / mid * 100 };
}

export async function main(args = process.argv.slice(2)) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!['--assets', '--seconds', '--out', '--usd', '--depth', '--stop-file'].includes(args[i]) || !args[i + 1] || options.has(args[i])) throw new Error('Opciones: --assets LISTA --seconds N --out ARCHIVO --usd N --depth N --stop-file ARCHIVO');
    options.set(args[i], args[i + 1]);
  }
  const assets = [...new Set((options.get('--assets') ?? 'BNB,ZEC,HYPE,SPY,QQQ,MU,BTC,ETH').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean))];
  const seconds = Number(options.get('--seconds') ?? 172800), usd = Number(options.get('--usd') ?? 8000);
  const depth = Number(options.get('--depth') ?? 20);
  if (!Number.isInteger(depth) || depth < 1 || depth > 1000) throw new Error('--depth debe ser un entero entre 1 y 1000');
  if (!assets.length || !Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(usd) || usd <= 0 || !options.get('--out')) throw new Error('Se necesitan activos, duración y tamaño positivos, y --out');
  const registry = await loadRegistry(withTimeout(fetch, 10_000));
  for (const a of assets) if (!registry.get(a)) throw new Error(`Activo no disponible en ambos venues: ${a}`);
  const output = createWriteStream(options.get('--out'), { flags: 'wx', highWaterMark: 1024 * 1024 });
  // Attach immediately so an early file-open failure is always handled.
  const completion = finished(output);
  completion.catch(() => {});
  let blocked = false, dropped = 0, rows = 0, gaps = 0, stopped = false, failed = null;
  const inGap = new Set();
  const write = (row) => {
    if (blocked) { dropped++; return; }
    blocked = !output.write(`${JSON.stringify(row)}\n`);
  };
  output.on('drain', () => { blocked = false; });
  const ids = new Map(assets.map((a) => [registry.get(a).risex.marketId, a]));
  const indices = new Map(assets.map((a) => [registry.get(a).txflow.index, a]));
  const log = (msg) => console.error(msg);
  let rise, tx;
  const record = (asset, venue) => {
    if (stopped || !asset) return;
    const m = registry.get(asset);
    const risex = rise.book(m.risex.marketId), txflow = tx.book(m.txflow.index);
    if (!risex || !txflow) {
      if (!inGap.has(asset)) { write({ type: 'gap', asset, ts: Date.now() }); gaps++; inGap.add(asset); }
      return;
    }
    inGap.delete(asset);
    write({ ...captureRow(asset, venue, { risex, txflow }, usd, Date.now(), depth), seq: ++rows });
  };
  rise = createRisexBookStream({ onBook: (id) => record(ids.get(id), 'risex'), log });
  tx = createTxflowBookStream({ onBook: (id) => record(indices.get(id), 'txflow'), log });
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const stop = () => { if (!stopped) { stopped = true; rise.stop(); tx.stop(); finish(); } };
  output.on('error', (e) => { failed = e; stop(); });
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  write({ type: 'meta', version: 2, startedAt: Date.now(), assets, usd, depth, sources: ['risex-ws-checksum', 'txflow-ws'], sample: 'every accepted book event with both books ready' });
  for (const a of assets) { rise.book(registry.get(a).risex.marketId); tx.book(registry.get(a).txflow.index); }
  const timer = setTimeout(stop, Math.min(seconds * 1000, 2 ** 31 - 1));
  const stopTimer = options.has('--stop-file') ? setInterval(() => { if (existsSync(options.get('--stop-file'))) stop(); }, 500) : null;
  await done;
  clearTimeout(timer);
  if (stopTimer) clearInterval(stopTimer);
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  const summary = { type: 'end', endedAt: Date.now(), rows, gaps, dropped, risex: rise.stats(), txflow: tx.stats() };
  // end() queues the summary behind accepted writes even if the output is under backpressure.
  if (!failed) output.end(`${JSON.stringify(summary)}\n`);
  await completion;
  console.error(JSON.stringify(summary));
  if (dropped || !rows) process.exitCode = 1;
  if (failed) throw failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
