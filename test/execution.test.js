import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toSteps, roundToTick, sizeLeg, buildRiseXOrder, SIDE } from '../server/execution/risex.js';

const BTC_MARKET = {
  market_id: '1',
  mark_price: '80000',
  config: { step_size: '0.000001', step_price: '0.1', min_order_size: '0.00015', max_leverage: '25', open_interest_limit: '750' },
};

test('toSteps floors size into integer steps', () => {
  assert.equal(toSteps(0.0012345, 0.000001), 1234);
  assert.equal(toSteps(0.0000005, 0.000001), 0);
});

test('toSteps does not lose a step to float error on exact multiples', () => {
  assert.equal(toSteps(0.3, 0.1), 3);
  assert.equal(toSteps(1.15, 0.05), 23);
  assert.equal(toSteps(0.29999, 0.1), 2);
});

test('buildRiseXOrder reports sizes and prices without float noise', () => {
  const XRP = { market_id: '6', mark_price: '1.309685', config: { step_size: '0.1', step_price: '0.00001', min_order_size: '1', max_leverage: '10' } };
  const o = buildRiseXOrder({ market: XRP, side: SIDE.long, baseSize: 7.636, markPrice: 1.309685, slippageBps: 30, deadlineSec: 0 });
  assert.equal(o.effectiveBaseSize, 7.6);
  assert.equal(o.limitPrice, 1.31361);
});

test('roundToTick snaps price to the nearest tick', () => {
  assert.equal(roundToTick(80000.04, 0.1), 80000);
  assert.equal(roundToTick(80000.06, 0.1), 80000.1);
});

test('sizeLeg splits capital per leg and applies leverage', () => {
  const { notional, baseSize } = sizeLeg({ capital: 1000, leverage: 2, price: 80000 });
  assert.equal(notional, 1000); // (1000/2)*2
  assert.equal(baseSize, 0.0125);
});

test('buildRiseXOrder: long order buys above mark within slippage, maps side 0', () => {
  const o = buildRiseXOrder({ market: BTC_MARKET, side: SIDE.long, baseSize: 0.0125, markPrice: 80000, slippageBps: 30, deadlineSec: 1000 });
  assert.equal(o.body.side, 0);
  assert.equal(o.body.size_steps, 12500);
  assert.equal(o.body.time_in_force, 3); // IOC
  assert.ok(o.limitPrice > 80000 && o.limitPrice <= 80000 * 1.0031, `limit ${o.limitPrice} should be just above mark`);
  assert.equal(o.warnings.length, 0);
});

test('buildRiseXOrder: short sells below mark and maps side 1', () => {
  const o = buildRiseXOrder({ market: BTC_MARKET, side: SIDE.short, baseSize: 0.0125, markPrice: 80000, slippageBps: 30, deadlineSec: 1000 });
  assert.equal(o.body.side, 1);
  assert.ok(o.limitPrice < 80000);
});

test('buildRiseXOrder warns when size is below the market minimum', () => {
  const o = buildRiseXOrder({ market: BTC_MARKET, side: SIDE.long, baseSize: 0.0001, markPrice: 80000, slippageBps: 30, deadlineSec: 1000 });
  assert.ok(o.warnings.some((w) => w.includes('below market min_order_size')));
});

test('buildRiseXOrder never carries a real signature', () => {
  const o = buildRiseXOrder({ market: BTC_MARKET, side: SIDE.long, baseSize: 0.0125, markPrice: 80000, slippageBps: 30, deadlineSec: 1000 });
  assert.match(o.body.permit.signature, /DRY-RUN/);
});

// --- TxFlow ---
import { buildTxflowOrder, floorToDecimals, roundPriceToTick } from '../server/execution/txflow.js';

const TX_MARKET = { index: 5, priceTick: 0.1, szDecimals: 2, maxMarketOrderSize: 100 };

test('floorToDecimals / roundPriceToTick behave', () => {
  assert.equal(floorToDecimals(1.2399, 2), 1.23);
  assert.equal(floorToDecimals(0.29, 2), 0.29); // 0.29 × 100 = 28.999… in floats
  assert.equal(floorToDecimals(1.15, 2), 1.15);
  assert.equal(roundPriceToTick(100.04, 0.1), 100);
});

test('buildTxflowOrder: long uses abbreviated keys, isBuy true, IOC', () => {
  const o = buildTxflowOrder({ market: TX_MARKET, legSide: 'long', baseSize: 1.237, markPrice: 150, slippageBps: 30, nonce: 123 });
  assert.equal(o.order.a, 5);
  assert.equal(o.order.b, true);
  assert.equal(o.order.s, '1.23');
  assert.deepEqual(o.order.t, { limit: { tif: 'Ioc' } });
  assert.equal(o.order.m, 'cross');
  assert.ok(Number(o.order.p) > 150);
  assert.equal(o.envelope.action.type, 'order');
  assert.equal(o.envelope.action.grouping, 'na');
});

test('buildTxflowOrder: short sells below mark, isBuy false', () => {
  const o = buildTxflowOrder({ market: TX_MARKET, legSide: 'short', baseSize: 2, markPrice: 150, slippageBps: 30, nonce: 1 });
  assert.equal(o.order.b, false);
  assert.ok(o.limitPx < 150);
});

test('buildTxflowOrder: order body keys are in the exact node order the signature hashes', () => {
  const o = buildTxflowOrder({ market: TX_MARKET, legSide: 'long', baseSize: 2, markPrice: 150, slippageBps: 30, nonce: 1 });
  assert.deepEqual(Object.keys(o.order), ['a', 'b', 'p', 's', 'r', 't', 'm']);
});

test('buildTxflowOrder: dry-run signature is a stub, never real', () => {
  const o = buildTxflowOrder({ market: TX_MARKET, legSide: 'long', baseSize: 2, markPrice: 150, slippageBps: 30, nonce: 1 });
  assert.match(o.envelope.signature.r, /DRY-RUN/);
});

test('buildTxflowOrder warns when size exceeds max market order size', () => {
  const o = buildTxflowOrder({ market: TX_MARKET, legSide: 'long', baseSize: 500, markPrice: 150, slippageBps: 30, nonce: 1 });
  assert.ok(o.warnings.some((w) => w.includes('maxMarketOrderSize')));
});
