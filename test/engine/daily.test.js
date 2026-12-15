import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { dailyCostSince, todaysNetUsd, utcDay, DAY_MS } from '../../server/engine/strategies/daily.js';

test('manual daily-loss reset preserves history and counts only later spread and carry closes', () => {
  const store = openStore(':memory:');
  const now = Date.UTC(2026, 10, 9, 12);
  const cycle = (exitTs, pnlUsd) => store.insertCycle({
    asset: 'XAU', mode: 'real', targetPct: 100, direction: 'buyRisex', entryTs: exitTs - 1000, exitTs,
    entrySpread: 0, feesPct: 0, durationS: 1, reason: 'objetivo', realPnlUsd: pnlUsd,
  });
  const carry = (exitTs, netUsd) => store.insertCarryCycle({ asset: 'SPY', mode: 'real', direction: 'buyRisex', entryTs: exitTs - 1000, exitTs, netUsd });
  cycle(now - 10_000, -12);
  carry(now - 5000, -4);
  assert.equal(todaysNetUsd(store, now), -16);
  store.setSetting('dailyCostResetTs', now);
  assert.equal(dailyCostSince(store, now), now + 1);
  assert.equal(todaysNetUsd(store, now), 0);
  cycle(now, -3); // a close with the same timestamp is considered before the reset
  cycle(now + 1, -2);
  carry(now + 2, -1);
  assert.equal(todaysNetUsd(store, now + 2), -3);
  assert.equal(store.recentRealCycles(utcDay(now)).length, 3, 'historical cycles are retained');
  assert.equal(todaysNetUsd(store, utcDay(now) + DAY_MS + 1000), 0, 'the next UTC day starts normally');
  store.close();
});

test('daily loss per pair: with an asset, only that asset counts (spread and carry of that asset)', () => {
  const store = openStore(':memory:');
  const now = Date.UTC(2026, 10, 9, 12);
  const cycle = (asset, pnl) => store.insertCycle({ asset, mode: 'real', targetPct: 100, direction: 'buyRisex', entryTs: now - 2000, exitTs: now - 1000, entrySpread: 0, feesPct: 0, durationS: 1, reason: 'banda', realPnlUsd: pnl });
  cycle('XAU', -20);
  cycle('SOL', -3);
  store.insertCarryCycle({ asset: 'XAU', mode: 'real', direction: 'buyRisex', entryTs: now - 2000, exitTs: now - 500, netUsd: -1 });
  assert.equal(todaysNetUsd(store, now, 'SOL'), -3, 'XAU losses do not stop SOL');
  assert.equal(todaysNetUsd(store, now, 'XAU'), -21);
  assert.equal(todaysNetUsd(store, now, 'XRP'), 0);
  assert.equal(todaysNetUsd(store, now), -24, 'without an asset: the whole account (unchanged)');
  store.close();
});
