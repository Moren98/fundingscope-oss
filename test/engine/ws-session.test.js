import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopReason, readCaptureFooter } from '../../scripts/capture-ws-session.mjs';

test('capture stops at its time/disk budget, free-space floor or cooperative stop request', () => {
  const state = { now: 1, deadline: 10, bytes: 50, maxBytes: 100, freeBytes: 1000, minFreeBytes: 100, stopRequested: false };
  assert.equal(stopReason(state), null);
  assert.equal(stopReason({ ...state, now: 10 }), 'duration');
  assert.equal(stopReason({ ...state, bytes: 100 }), 'disk_budget');
  assert.equal(stopReason({ ...state, freeBytes: 99 }), 'low_disk');
  assert.equal(stopReason({ ...state, stopRequested: true }), 'requested');
});

test('supervisor requires a closed nonempty capture without dropped writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-ws-session-'));
  const file = join(dir, 'capture.jsonl');
  try {
    const footer = { type: 'end', rows: 12, dropped: 0 };
    await writeFile(file, `${' '.repeat(100000)}\n${JSON.stringify(footer)}\n`);
    assert.deepEqual(await readCaptureFooter(file), footer);
    for (const row of [{ type: 'book' }, { type: 'end', rows: 1, dropped: 1 }, { type: 'end', rows: 0, dropped: 0 }]) {
      await writeFile(file, `${JSON.stringify(row)}\n`);
      await assert.rejects(readCaptureFooter(file));
    }
    await writeFile(file, '{"type":'); await assert.rejects(readCaptureFooter(file));
  } finally { await rm(dir, { recursive: true }); }
});
