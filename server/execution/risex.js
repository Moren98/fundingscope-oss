// Pure RiseX order construction. No signing and no network here — given a market config and a leg
// intent, it returns the exact `/v1/orders/place` body that would be submitted, plus any rail breaches.

export const SIDE = { long: 0, short: 1 }; // 0 = Buy, 1 = Sell (per RiseX placeOrder spec)
const UINT24_MAX = 16_777_215;

// The epsilon keeps exact multiples whole (0.3 / 0.1 = 2.9999…) so a leg is never one step short of its mirror.
export const toSteps = (value, step) => Math.floor(value / step + 1e-9);
export const roundToTick = (price, tick) => Math.round(price / tick) * tick;
// steps × increment, rounded to the increment's decimals so 76 × 0.1 prints 7.6, not 7.6000000000000005.
const fromSteps = (n, inc) => Number((n * inc).toFixed(Math.max(0, -Math.floor(Math.log10(inc)))));

/** Delta-neutral sizing: half the capital per leg, scaled by leverage. */
export function sizeLeg({ capital, leverage, price }) {
  const notional = (capital / 2) * leverage;
  return { notional, baseSize: price > 0 ? notional / price : 0 };
}

/**
 * @param {{ market, side, baseSize, markPrice, slippageBps, builderId?, deadlineSec }} p
 * @returns {{ endpoint, body, effectiveBaseSize, limitPrice, warnings }}
 */
export function buildRiseXOrder({ market, side, baseSize, markPrice, slippageBps, builderId = 0, deadlineSec }) {
  const cfg = market.config;
  const step = Number(cfg.step_size);
  const tick = Number(cfg.step_price);
  const minSize = Number(cfg.min_order_size);

  const sizeSteps = toSteps(baseSize, step);
  const effectiveBaseSize = fromSteps(sizeSteps, step);
  // IOC limit priced across the book by the slippage cap: buy a touch above mark, sell a touch below.
  const slip = slippageBps / 10_000;
  const bounded = side === SIDE.long ? markPrice * (1 + slip) : markPrice * (1 - slip);
  const priceTicks = Math.round(roundToTick(bounded, tick) / tick);

  const warnings = [];
  if (effectiveBaseSize < minSize) warnings.push(`size ${effectiveBaseSize} below market min_order_size ${minSize}`);
  if (sizeSteps <= 0) warnings.push('size rounds down to zero steps — increase capital or leverage');
  if (priceTicks > UINT24_MAX || priceTicks <= 0) warnings.push(`price_ticks ${priceTicks} out of uint24 range`);
  if (Number(cfg.max_leverage) && effectiveBaseSize * markPrice > Number(cfg.open_interest_limit) * markPrice) {
    warnings.push('notional exceeds market open_interest_limit');
  }

  const body = {
    market_id: Number(market.market_id),
    side,
    size_steps: sizeSteps,
    price_ticks: priceTicks,
    order_type: 1, // limit
    time_in_force: 3, // IOC: take available liquidity, cancel the rest
    reduce_only: false,
    post_only: false,
    stp_mode: 2, // ExpireBoth
    client_order_id: '0',
    builder_id: builderId,
    ttl_units: 0,
    permit: {
      account: '<FS_RISEX_ACCOUNT>',
      signer: '<derived from FS_RISEX_SIGNER_KEY>',
      nonce_anchor: '<GET /v1/nonce-state/{account}>',
      nonce_bitmap_index: 0,
      deadline: deadlineSec,
      signature: 'DRY-RUN — not signed',
    },
  };
  return { endpoint: 'POST ' + '/v1/orders/place', body, effectiveBaseSize, limitPrice: fromSteps(priceTicks, tick), warnings };
}
