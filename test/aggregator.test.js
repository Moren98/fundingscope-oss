import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toApr, bestStrategy, indexBySymbol, buildRows, sortRows } from '../server/aggregator.js';
import { normalizeSymbol, HOUR_MS } from '../server/exchanges/http.js';

test('hourly 0.00125% funding annualises to 10.95% APR', () => {
  assert.equal(Math.round(toApr(0.0000125, HOUR_MS) * 100) / 100, 10.95);
});

test('8h funding annualises with 3 payments per day', () => {
  assert.equal(Math.round(toApr(0.0001, 8 * HOUR_MS) * 100) / 100, 10.95);
});

test('toApr returns null for missing rate or interval', () => {
  assert.equal(toApr(null, HOUR_MS), null);
  assert.equal(toApr(0.001, 0), null);
});

test('best strategy longs the lowest APR and shorts the highest', () => {
  const s = bestStrategy({ pacifica: -211.39, hyperliquid: 10.95, backpack: 2 });
  assert.deepEqual(s, {
    apr: 222.34,
    long: { exchange: 'pacifica', apr: -211.39 },
    short: { exchange: 'hyperliquid', apr: 10.95 },
  });
});

test('best strategy needs at least two venues', () => {
  assert.equal(bestStrategy({ hyperliquid: 10 }), null);
  assert.equal(bestStrategy({}), null);
});

test('indexBySymbol groups venues by symbol and skips invalid rates', () => {
  const index = indexBySymbol({
    hyperliquid: [{ symbol: 'BTC', fundingRate: 0.0000125, intervalMs: HOUR_MS }],
    binance: [
      { symbol: 'BTC', fundingRate: 0.0001, intervalMs: 8 * HOUR_MS },
      { symbol: 'ETH', fundingRate: null, intervalMs: 8 * HOUR_MS },
    ],
  });
  assert.deepEqual([...index.keys()], ['BTC']);
  assert.deepEqual([...index.get('BTC').keys()], ['hyperliquid', 'binance']);
});

test('buildRows + sortRows rank by strategy APR, single-venue rows last', () => {
  const rows = buildRows(new Map([
    ['AAA', { a: 1, b: 5 }],
    ['BBB', { a: -20, b: 30 }],
    ['CCC', { a: 4 }],
  ]));
  assert.deepEqual(sortRows(rows).map((r) => r.symbol), ['BBB', 'AAA', 'CCC']);
  assert.deepEqual(sortRows(rows, 'symbol', 'asc').map((r) => r.symbol), ['AAA', 'BBB', 'CCC']);
});

test('normalizeSymbol strips venue suffixes and 1000x/k prefixes', () => {
  assert.equal(normalizeSymbol('SOL_USDC_PERP'), 'SOL');
  assert.equal(normalizeSymbol('BTCUSDT'), 'BTC');
  assert.equal(normalizeSymbol('1000PEPEUSDT'), 'PEPE');
  assert.equal(normalizeSymbol('kPEPE'), 'PEPE');
  assert.equal(normalizeSymbol('KAITO'), 'KAITO');
});
