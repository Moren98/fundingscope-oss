import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openStore } from '../../server/engine/store.js';

// Valida la consulta Node embebida en scripts/coste-volumen-vps.sh contra una base temporal creada con el propio store.
const script = readFileSync(new URL('../../scripts/coste-volumen-vps.sh', import.meta.url), 'utf8');
const body = script.split("<<'NODE'\n")[1].split('\nNODE\n')[0];
const DAY = 86400e3;

test('coste-volumen-vps: volumen por fills de venue (con respaldo al ejecutor), resultado, coste en pb y deslizamientos', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fs-coste-'));
  const path = join(dir, 'engine.db');
  try {
    const store = openStore(path);
    const now = Date.now();
    const cycle = (o) => store.insertCycle({
      asset: 'XAU', mode: 'real', targetPct: 0, direction: 'buyRisex', entryTs: now - 1000, exitTs: now, entrySpread: 0.10, exitSpread: 0.05,
      capturedPp: 0, feesPct: 0.01, durationS: 10, reason: 'banda', ...o,
    });
    for (const id of ['op1', 'op2', 'op3']) store.createOp({ id, kind: 'open', owner: 'spread:XAU', asset: 'XAU', plan: {}, ts: now });
    // op1: dos fills de venue (200 USD); op2: sin fills de venue, respaldo en los del ejecutor (100 + 101 USD); op3: ayer
    store.insertVenueFill({ venue: 'risex', venueId: 'a', asset: 'XAU', ts: now, side: 'buy', qty: 1, px: 100, fee: 0 });
    store.insertVenueFill({ venue: 'txflow', venueId: 'b', asset: 'XAU', ts: now, side: 'sell', qty: 1, px: 100, fee: 0 });
    for (const f of store.venueFills('risex', 0).concat(store.venueFills('txflow', 0))) store.linkVenueFill(f.id, 'op1', 'cloid');
    store.recordFill({ opId: 'op2', venue: 'risex', asset: 'XAU', owner: 'spread:XAU', qty: -1, px: 100, fee: 0, ts: now });
    store.recordFill({ opId: 'op2', venue: 'txflow', asset: 'XAU', owner: 'spread:XAU', qty: 1, px: 101, fee: 0, ts: now });
    store.recordFill({ opId: 'op3', venue: 'risex', asset: 'XAU', owner: 'spread:XAU', qty: 2, px: 50, fee: 0, ts: now - DAY });
    cycle({ opIds: ['op1', 'op2'], realPnlUsd: -0.1, pnlUsd: -0.5, realEntrySpread: 0.08, realExitSpread: 0.03 });
    cycle({ opIds: ['op3'], exitTs: now - DAY, reason: 'tope_perdida', pnlUsd: -0.2, realPnlUsd: null });
    cycle({ opIds: ['op1'], mode: 'paper', pnlUsd: -9 }); // no es real
    cycle({ opIds: ['op1'], exitTs: now - 30 * DAY, pnlUsd: -9 }); // fuera del periodo
    store.close();

    const run = spawnSync(process.execPath, ['--no-warnings', '-'], { input: body, encoding: 'utf8', env: { ...process.env, FS_ENGINE_DB: path, FS_COSTE_DIAS: '7' } });
    assert.equal(run.status, 0, run.stderr);
    const rows = run.stdout.trim().split('\n').slice(1).map((l) => l.split(' | '));
    const today = new Date(now).toISOString().slice(0, 10);
    const yesterday = new Date(now - DAY).toISOString().slice(0, 10);
    const byDay = Object.fromEntries(rows.map((r) => [r[1], r]));
    assert.equal(rows.length, 3);
    // hoy: volumen 200 + 201 = 401; resultado -0,1; coste = 0,1 / 401 × 1e4 = 2,49 pb; deslizamiento (0,10-0,08)×100 = 2 y (0,05-0,03)×100 = 2
    assert.deepEqual(byDay[today].slice(2), ['1', 'banda=1', '401.00', '-0.1000', '2.49', '2.00', '2.00']);
    // ayer: sin resultado real se usa el estimado (-0,2) sobre 100 USD = 20 pb; sin deslizamiento medible
    assert.deepEqual(byDay[yesterday].slice(2), ['1', 'tope_perdida=1', '100.00', '-0.2000', '20.00', '—', '—']);
    assert.deepEqual(byDay.TOTAL.slice(2, 7), ['2', 'banda=1,tope_perdida=1', '501.00', '-0.3000', '5.99']);
    assert.ok(rows.every((r) => r[0] === 'XAU'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
