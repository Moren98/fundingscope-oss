// Reset the shared spread/carry daily loss counter without changing cycle history or configured caps.
// Run in the engine container: node scripts/reset-daily-cost.js /data/engine.db
import { DatabaseSync } from 'node:sqlite';

const path = process.argv[2];
if (!path) throw new Error('Uso: node scripts/reset-daily-cost.js <ruta-engine.db>');
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout=5000');
const ts = Date.now();
const day = Math.floor(ts / 86_400_000) * 86_400_000;
db.exec('BEGIN IMMEDIATE');
try {
  const spread = db.prepare("SELECT COALESCE(SUM(COALESCE(real_pnl_usd,pnl_usd,0)),0) net FROM spread_cycles WHERE mode='real' AND exit_ts>=?").get(day).net;
  const carry = db.prepare("SELECT COALESCE(SUM(COALESCE(net_usd,0)),0) net FROM carry_cycles WHERE mode='real' AND exit_ts>=?").get(day).net;
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('dailyCostResetTs', JSON.stringify(ts));
  db.exec('COMMIT');
  console.log(JSON.stringify({ resetAtUtc: new Date(ts).toISOString(), previousDailyNetUsd: spread + carry, newDailyCostUsd: 0 }));
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
} finally {
  db.close();
}
