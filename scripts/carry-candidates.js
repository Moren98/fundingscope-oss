// Ranking de carry de funding de TODOS los activos comunes a RISEx y TxFlow (solo lectura, sin claves, no abre nada).
//   node scripts/carry-candidates.js [--json] [--db ruta/engine.db] [--min-apr 5] [--hold-h 72]
// Con --db usa también las lecturas guardadas por el motor (promedio 24 h de TxFlow); sin ella, TxFlow sale «parcial»
// porque no publica histórico: solo se conoce su funding actual.
import { DatabaseSync } from 'node:sqlite';
import { Wallet } from 'ethers';
import { existsSync } from 'node:fs';
import { loadRegistry } from '../server/engine/main.js';
import { createRisexVenue } from '../server/engine/venues/risex.js';
import { createTxflowVenue } from '../server/engine/venues/txflow.js';
import { analyzeUniverse } from '../server/engine/carry-universe.js';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

const registry = await loadRegistry(fetch);
// Solo lecturas públicas: los clientes piden cuenta y clave para construirse, se les da una desechable (nunca las reales).
const throwaway = Wallet.createRandom();
const venues = {
  risex: createRisexVenue({ account: throwaway.address, signerKey: throwaway.privateKey, registry, fetchImpl: fetch }),
  txflow: createTxflowVenue({ account: throwaway.address, agentKey: throwaway.privateKey, registry, fetchImpl: fetch, minGapMs: 250 }),
};
const dbPath = val('--db');
const db = dbPath && existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : null;
const stmt = db?.prepare('SELECT ts, apr FROM funding_rates WHERE asset = ? AND venue = ? AND ts >= ? ORDER BY ts');
const live = new Map(); // `${asset}|${venue}` -> filas de esta ejecución

const assets = registry.common();
// lectura actual de ambos venues (se suma a lo guardado)
for (const a of assets) {
  for (const v of ['risex', 'txflow']) {
    try {
      const f = await venues[v].funding(a);
      const apr = f.rate * (365 * 24 * 3600 * 1000 / f.intervalMs) * 100;
      live.set(`${a}|${v}`, [{ ts: Date.now(), apr }]);
    } catch (e) { console.error(`# ${v} ${a}: ${e.message}`); }
  }
}
const readRows = (a, v, since) => [...(stmt ? stmt.all(a, v, since) : []), ...(live.get(`${a}|${v}`) ?? [])].sort((x, y) => x.ts - y.ts);
const boosts = await venues.risex.boosts().catch(() => []);
const rows = await analyzeUniverse({
  venues, assets, readRows, boosts, log: (m) => console.error(m),
  opts: { minApr: Number(val('--min-apr', 5)), expectedHoldH: Number(val('--hold-h', 72)) },
});
if (flag('--json')) { console.log(JSON.stringify({ boosts, rows }, null, 1)); process.exit(0); }
console.log(`Activos comunes: ${assets.length} · boosts activos de RISEx: ${boosts.length ? boosts.map((b) => `${b.asset} +${b.pct}%`).join(', ') : 'ninguno'}\n`);
console.table(rows.map((r) => ({
  activo: r.asset, veredicto: r.verdict, dir: r.direction?.replace('Risex', ''), apr24h: r.avgApr, ahora: r.curApr, equilibrio: r.breakevenApr,
  usdDia10k: r.usdPerDayPer10k, horasTx: r.coverageH, boost: r.boost ? `+${r.boost.pct}%` : '', nota: r.reason,
})));
