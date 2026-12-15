// Status and cooperative stop; never kills arbitrary PIDs.
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
if (args[0] !== '--dir' || !args[1] || args.length > 3 || (args[2] && args[2] !== '--stop')) {
  console.error('Uso: node scripts/ws-session-status.mjs --dir DIRECTORIO [--stop]'); process.exitCode = 1;
} else {
  try {
    const dir = resolve(args[1]);
    const status = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));
    let processPresent = false;
    try { process.kill(status.pid, 0); processPresent = true; } catch { /* not present */ }
    const terminal = ['finished', 'failed'].includes(status.state);
    if (args[2] === '--stop' && !terminal) await writeFile(join(dir, 'STOP'), 'requested\n');
    console.log(JSON.stringify({ ...status, processPresent, stale: !terminal && (!processPresent || Date.now() - status.updatedAt > 30_000), stopRequested: args[2] === '--stop' && !terminal }, null, 2));
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
