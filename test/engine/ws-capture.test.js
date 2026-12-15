import test from 'node:test';
import assert from 'node:assert/strict';
import { captureRow } from '../../scripts/capture-ws-books.mjs';

test('WS capture records the mover, receive times, ordering, spread and executable depth costs', () => {
  const row = captureRow('XAU', 'risex', {
    risex: { bid: 99, ask: 101, ts: 1200, receivedAt: 1000, block: { number: 10, log: 2 }, levels: { bids: [{ px: 99, sz: 20 }], asks: [{ px: 101, sz: 20 }] } },
    txflow: { bid: 102, ask: 104, ts: 1100, time: 1090, levels: { bids: [{ px: 102, sz: 20 }], asks: [{ px: 104, sz: 20 }] } },
  }, 1000, 1200);
  assert.equal(row.changedVenue, 'risex');
  assert.equal(row.risex.receivedAt, 1000, 'a quiet RISEx book does not acquire a fictitious reception time');
  assert.deepEqual(row.risex.block, { number: 10, log: 2 });
  assert.equal(row.txflow.time, 1090);
  assert.ok(Math.abs(row.risex.buyBps - 100) < 1e-8);
  assert.ok(Math.abs(row.buyRisexPct - 1 / 101.5 * 100) < 1e-8);
});

test('WS capture preserves insufficient liquidity as null', () => {
  const b = { bid: 99, ask: 101, ts: 1, levels: { bids: [{ px: 99, sz: 1 }], asks: [{ px: 101, sz: 1 }] } };
  const row = captureRow('TEST', 'txflow', { risex: b, txflow: b }, 1000);
  assert.equal(row.risex.buyBps, null);
  assert.equal(row.txflow.sellBps, null);
});
