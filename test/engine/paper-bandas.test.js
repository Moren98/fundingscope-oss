import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openStore } from '../../server/engine/store.js';

// Valida la consulta Node embebida en scripts/paper-bandas-vps.sh contra una base temporal creada con el propio store.
const script = readFileSync(new URL('../../scripts/paper-bandas-vps.sh', import.meta.url), 'utf8');
const body = script.split("<<'NODE'\n")[1].split('\nNODE\n')[0];
const DAY = 86400e3;

test('paper-bandas-vps: tabla por activo, modo y semiancho solo con ciclos paper de bandas', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-pbandas-'));
  const path = join(dir, 'engine.db');
  try {
    const store = openStore(path);
    const now = Date.now();
    const cycle = (o) => store.insertCycle({
      asset: 'XAU', mode: 'paper', rule: 'bands-sym', targetPct: 6, direction: 'buyRisex', entryTs: now - DAY, exitTs: now - DAY + 1000,
      entrySpread: 0.1, exitSpread: 0.1, capturedPp: 0.25, feesPct: 0.1, recoveredPct: 250, durationS: 1, reason: 'banda', size: null, ...o,
    });
    cycle({ entryTs: now - 2 * DAY, exitTs: now - 2 * DAY + 1000 });
    cycle({ capturedPp: 0.15 });
    cycle({ rule: 'bands-fund', targetPct: 10, capturedPp: 0.30 });
    cycle({ rule: 'pctl', targetPct: 50 }); // percentil: no cuenta
    cycle({ mode: 'real', rule: 'bands' }); // real: no cuenta
    store.close();
    const run = spawnSync(process.execPath, ['--no-warnings', '-'], { input: body, encoding: 'utf8', env: { ...process.env, FS_ENGINE_DB: path } });
    assert.equal(run.status, 0, run.stderr);
    const rows = run.stdout.trim().split('\n').slice(1).map((l) => l.split(' | '));
    assert.equal(rows.length, 2);
    const sym = rows.find((r) => r[1] === 'sym');
    const fund = rows.find((r) => r[1] === 'fund');
    assert.equal(sym[0], 'XAU');
    assert.equal(sym[2], '6');
    assert.equal(sym[3], '2');
    assert.equal(sym[4], `${new Date(now - 2 * DAY).toISOString().slice(0, 19)}Z`);
    assert.equal(sym[5], `${new Date(now - DAY + 1000).toISOString().slice(0, 19)}Z`);
    assert.ok(Math.abs(Number(sym[7]) - 1) < 0.01, sym[7]); // 2 ciclos en ~2 días
    assert.equal(sym[8], '10.00'); // (0,20 - 0,10) pp = 10 pb
    assert.ok(Math.abs(Number(sym[9]) - 10) < 0.2);
    assert.ok(Math.abs(Number(sym[10]) - 4) < 0.1);
    assert.equal(fund[2], '10');
    assert.equal(fund[8], '20.00');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
