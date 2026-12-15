import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryEarnings, deltaNeutralEarnings, valuePerPoint, median, entrySpreadPct } from '../public/js/lib/math.js';
import { filterRows, strategyFor } from '../public/js/views/explorer-filters.js';
import { html, raw, fmtPct } from '../public/js/lib/format.js';

test('carryEarnings is simple interest on notional', () => {
  assert.equal(carryEarnings(10_000, 36.5, 1), 10);
  assert.equal(carryEarnings(0, 50, 30), 0);
  assert.equal(carryEarnings(1000, NaN, 30), 0);
});

test('deltaNeutralEarnings splits capital across two legs and applies leverage', () => {
  assert.equal(deltaNeutralEarnings(20_000, 36.5, 1), 10);
  assert.equal(deltaNeutralEarnings(20_000, 36.5, 1, 3), 30);
});

test('valuePerPoint divides pool by points and guards zero', () => {
  assert.equal(Math.round(valuePerPoint(320_000_000, 11_250_000) * 100) / 100, 28.44);
  assert.equal(valuePerPoint(1000, 0), 0);
});

test('median handles odd, even and empty inputs', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), 0);
});

test('entrySpreadPct is positive when the short leg is richer', () => {
  assert.equal(entrySpreadPct(100, 101), 1);
  assert.equal(entrySpreadPct(null, 101), null);
});

const ITEMS = [
  { symbol: 'BTC', exchanges: [{ exchange: 'a', apr: 5 }, { exchange: 'b', apr: 15 }, { exchange: 'c', apr: -40 }] },
  { symbol: 'ETH', exchanges: [{ exchange: 'a', apr: 10 }, { exchange: 'b', apr: 12 }] },
  { symbol: 'SOL', exchanges: [{ exchange: 'a', apr: 10 }] },
];

test('filterRows recomputes the strategy when a venue is excluded', () => {
  const all = filterRows(ITEMS, { venueIds: ['a', 'b', 'c'], minVenues: 2 });
  assert.equal(all[0].bestStrategy.apr, 55);
  const withoutC = filterRows(ITEMS, { venueIds: ['a', 'b'], minVenues: 2 });
  assert.deepEqual(withoutC.map((r) => [r.symbol, r.bestStrategy.apr]), [['BTC', 10], ['ETH', 2]]);
});

test('filterRows applies token search, min APR and min venues', () => {
  assert.deepEqual(filterRows(ITEMS, { venueIds: ['a', 'b', 'c'], tokens: ['ET'] }).map((r) => r.symbol), ['ETH']);
  assert.deepEqual(filterRows(ITEMS, { venueIds: ['a', 'b', 'c'], minApr: 20, minVenues: 2 }).map((r) => r.symbol), ['BTC']);
  assert.equal(filterRows(ITEMS, { venueIds: ['a'], minVenues: 1 }).length, 3);
});

test('strategyFor returns null with a single venue', () => {
  assert.equal(strategyFor([{ exchange: 'a', apr: 1 }]), null);
});

test('html escapes interpolations unless raw', () => {
  assert.equal(html`<b>${'<x>'}</b>`, '<b>&lt;x&gt;</b>');
  assert.equal(html`<b>${raw('<i>')}</b>`, '<b><i></b>');
  assert.equal(fmtPct(1.234, true), '+1.23%');
  assert.equal(fmtPct(null), '—');
});
