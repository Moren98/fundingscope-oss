import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHistory } from '../server/history.js';

const H = 3_600_000;

test('average merges stored snapshots in window with live sample', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-hist-'));
  try {
    const history = createHistory(join(dir, 'h.json'));
    await history.load();
    const now = 100 * H;
    await history.record(now - 30 * H, { hl: { BTC: 1000 } }); // outside 24h window
    await history.record(now - 2 * H, { hl: { BTC: 10 } });
    const { aprBySymbol, samples, coverageMs } = history.average(24 * H, now, { t: now, apr: { hl: { BTC: 20 } } });
    assert.equal(aprBySymbol.get('BTC').hl, 15);
    assert.equal(samples, 2);
    assert.equal(coverageMs, 2 * H);

    const reloaded = createHistory(join(dir, 'h.json'));
    await reloaded.load();
    assert.equal(reloaded.lastRecordedAt(), now - 2 * H);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
