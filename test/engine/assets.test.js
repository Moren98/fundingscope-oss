import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRegistry, ASSET_ALIASES, roundSize, roundPx, formatTxflowNumber } from '../../server/engine/assets.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const risexMarkets = load('risex-markets.json').data.markets;
const txflowUniverse = load('txflow-perpmeta.json').data.universe;
const reg = buildRegistry({ risexMarkets, txflowUniverse });

test('XAU maps to risex 17 and txflow 51', () => {
  const a = reg.get('XAU');
  assert.equal(a.asset, 'XAU');
  assert.deepEqual(a.risex, { marketId: 17, step: 0.0001, tick: 0.01, minSize: 0.0025, maxLev: 25 });
  assert.deepEqual(a.txflow, { index: 51, szDecimals: 3, tick: 0.01, maxLev: 60 });
});

test('XAUT is not common (RISEx lacks it)', () => {
  assert.equal(reg.get('XAUT'), null);
  assert.ok(!reg.common().includes('XAUT'));
  assert.ok(reg.common().includes('XAU'));
});

test('CL resolves to txflow WTI', () => {
  assert.deepEqual(ASSET_ALIASES.CL, { txflow: 'WTI' });
  // The live TxFlow list names it CL; add a WTI entry to exercise the alias.
  const cl = txflowUniverse.find((u) => u.baseCurrency === 'CL');
  const wti = { ...cl, baseCurrency: 'WTI', name: 'WTI-USDC', index: 900 };
  const r = buildRegistry({ risexMarkets, txflowUniverse: [...txflowUniverse, wti] });
  assert.equal(r.get('CL').txflow.index, 900);
  assert.ok(r.common().includes('CL'));
});

test('CL falls back to its own name when TxFlow has no alias entry', () => {
  assert.equal(reg.get('CL').txflow.index, 53);
});

test('delisted or inactive markets are not common', () => {
  const tx = txflowUniverse.map((u) => (u.baseCurrency === 'BTC' ? { ...u, delisted: true } : u));
  const rx = risexMarkets.map((m) => (m.base_asset_symbol === 'BZ/USDC' ? { ...m, active: false } : m));
  const r = buildRegistry({ risexMarkets: rx, txflowUniverse: tx });
  assert.ok(!r.common().includes('BTC'));
  assert.ok(!r.common().includes('BZ'));
  assert.equal(r.get('BTC'), null);
});

test('roundSize floors 0.02999 to 0.0299 on risex step and 0.029 on txflow szDecimals', () => {
  const a = reg.get('XAU');
  assert.equal(roundSize(a.risex, 0.02999, 'down'), 0.0299);
  assert.equal(roundSize(a.txflow, 0.02999, 'down'), 0.029);
  assert.equal(roundSize(a.risex, 0.3, 'down'), 0.3);
  assert.equal(roundSize(a.txflow, 0.02999, 'nearest'), 0.03);
  assert.equal(roundSize(a.risex, 0.02996, 'nearest'), 0.03);
});

test('roundPx buy rounds up and sell rounds down to the tick', () => {
  const a = reg.get('XAU');
  assert.equal(roundPx(a.risex, 4048.873, 'buy'), 4048.88);
  assert.equal(roundPx(a.risex, 4048.873, 'sell'), 4048.87);
  assert.equal(roundPx(a.txflow, 4048.873, 'buy'), 4048.88);
  assert.equal(roundPx(a.risex, 4048.87, 'buy'), 4048.87);
});

test('formatTxflowNumber never uses exponent notation', () => {
  assert.equal(formatTxflowNumber(1e-7, 8), '0.00000010');
  assert.equal(formatTxflowNumber(1e21, 2), '1000000000000000000000.00');
  assert.equal(formatTxflowNumber(4048.5, 2), '4048.50');
  assert.equal(formatTxflowNumber(3, 0), '3');
});

test('rounding works on non power-of-ten grids (0.5, 0.25, 0.05, 5e-7)', () => {
  for (const [t, px, buy, sell] of [[0.5, 100.3, 100.5, 100], [0.25, 100.3, 100.5, 100.25], [0.05, 100.12, 100.15, 100.1], [5e-7, 0.0000012, 0.0000015, 0.000001]]) {
    const m = { tick: t, step: t };
    assert.equal(roundPx(m, px, 'buy'), buy);
    assert.equal(roundPx(m, px, 'sell'), sell);
    assert.equal(roundSize(m, px, 'down'), sell);
    assert.equal(roundPx(m, buy, 'buy'), buy); // already on grid
    assert.equal(roundPx(m, buy, 'sell'), buy);
    assert.equal(roundSize(m, buy, 'down'), buy);
    assert.equal(roundSize(m, buy, 'nearest'), buy);
  }
  assert.equal(roundSize({ step: 0.5 }, 2.5, 'down'), 2.5);
});

test('malformed markets are skipped', () => {
  const rx = { market_id: '99', base_asset_symbol: 'ZZZ/USDC', config: { step_size: '0', step_price: '0.1', min_order_size: '1', max_leverage: '5' } };
  const rx2 = { market_id: '98', base_asset_symbol: 'YYY/USDC', config: { step_price: '0.1' } };
  const tx = { baseCurrency: 'ZZZ', index: 5, szDecimals: 3, priceTick: '0.1', maxLeverage: 5 };
  const tx2 = { baseCurrency: 'YYY', index: 6, priceTick: '0.1', maxLeverage: 5 };
  const tx3 = { baseCurrency: 'XAU', index: 51, szDecimals: -1, priceTick: '0.01', maxLeverage: 5 };
  const r = buildRegistry({ risexMarkets: [...risexMarkets, rx, rx2], txflowUniverse: [...txflowUniverse.filter((u) => u.baseCurrency !== 'XAU'), tx, tx2, tx3] });
  for (const a of ['ZZZ', 'YYY', 'XAU']) { assert.equal(r.get(a), null); assert.ok(!r.common().includes(a)); }
  assert.ok(r.common().includes('BTC'));
});

test('invalid inputs throw', () => {
  const m = { step: 0.1, tick: 0.1 };
  assert.throws(() => roundPx(m, 1, 'long'));
  assert.throws(() => roundPx(m, 1));
  assert.throws(() => roundPx(m, NaN, 'buy'));
  assert.throws(() => roundSize(m, Infinity, 'down'));
  assert.throws(() => roundSize(m, undefined, 'down'));
  assert.throws(() => formatTxflowNumber(NaN, 2));
  assert.throws(() => formatTxflowNumber(1, NaN));
});
