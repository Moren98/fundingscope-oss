// Asset registry: common asset name (RISEx naming) -> per-venue market metadata, plus rounding helpers.

export const ASSET_ALIASES = { CL: { txflow: 'WTI' }, BZ: { txflow: 'BRENT' } };

const EPS = 1e-9; // 0.3 / 0.1 = 2.999…; same epsilon as risex toSteps / txflow floorToDecimals

// Decimal places implied by a step/tick like 0.0001 (also tolerates 5e-7).
const decimalsOfStep = (step) => {
  for (let d = 0; d <= 12; d++) if (Math.round(step * 10 ** d) / 10 ** d === step) return d;
  return 12;
};
const assertFinite = (x, name) => {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError(`${name} must be a finite number, got ${x}`);
};
const clean = (n, step) => Number(n.toFixed(decimalsOfStep(step)));

function stepOf(meta) {
  if (meta.step != null) return meta.step;
  if (meta.szDecimals != null) return 10 ** -meta.szDecimals;
  throw new Error('venue meta has neither step nor szDecimals');
}

export function roundSize(meta, qty, mode = 'down') {
  assertFinite(qty, 'qty');
  if (mode !== 'down' && mode !== 'nearest') throw new Error(`invalid rounding mode: ${mode}`);
  const step = stepOf(meta);
  const n = qty / step;
  const steps = mode === 'nearest' ? Math.round(n + EPS) : Math.floor(n + EPS);
  return clean(steps * step, step);
}

export function roundPx(meta, px, side) {
  assertFinite(px, 'px');
  if (side !== 'buy' && side !== 'sell') throw new Error(`invalid side: ${side}`);
  const tick = meta.tick;
  const n = px / tick;
  const ticks = side === 'buy' ? Math.ceil(n - EPS) : Math.floor(n + EPS);
  return clean(ticks * tick, tick);
}

export function formatTxflowNumber(x, decimals) {
  assertFinite(x, 'x');
  assertFinite(decimals, 'decimals');
  const s = Number(x).toFixed(decimals); // toFixed switches to exponent only at >= 1e21
  if (!/e/i.test(s)) return s;
  const [m, e] = Number(x).toString().split(/e/i);
  const [i, f = ''] = m.replace('-', '').split('.');
  const exp = Number(e);
  const digits = i + f;
  const pos = i.length + exp;
  const body = pos >= digits.length ? digits + '0'.repeat(pos - digits.length) : digits.slice(0, pos) + '.' + digits.slice(pos);
  return (x < 0 ? '-' : '') + body + (decimals > 0 ? '.' + '0'.repeat(decimals) : '');
}

export function buildRegistry({ risexMarkets = [], txflowUniverse = [] }) {
  const rx = new Map();
  for (const m of risexMarkets) {
    if (m.active === false) continue;
    const asset = String(m.base_asset_symbol ?? m.config?.name ?? '').split('/')[0];
    const c = m.config ?? {};
    if (!asset) continue;
    const marketId = Number(m.market_id);
    const step = Number(c.step_size);
    const tick = Number(c.step_price);
    if (!Number.isFinite(marketId) || !(step > 0) || !Number.isFinite(step) || !(tick > 0) || !Number.isFinite(tick)) continue;
    rx.set(asset, {
      marketId: Number(m.market_id),
      step: Number(c.step_size),
      tick: Number(c.step_price),
      minSize: Number(c.min_order_size),
      maxLev: Number(c.max_leverage),
    });
  }
  const tx = new Map();
  for (const u of txflowUniverse) {
    if (u.delisted) continue;
    const tick = Number(u.priceTick);
    const sz = Number(u.szDecimals);
    if (u.index == null || !Number.isFinite(Number(u.index)) || !(tick > 0) || !Number.isFinite(tick)) continue;
    if (u.szDecimals == null || !Number.isInteger(sz) || sz < 0) continue;
    tx.set(u.baseCurrency, {
      index: Number(u.index),
      szDecimals: Number(u.szDecimals),
      tick: Number(u.priceTick),
      maxLev: Number(u.maxLeverage),
    });
  }
  const txFor = (asset) => tx.get(ASSET_ALIASES[asset]?.txflow) ?? tx.get(asset) ?? null;
  return {
    get(asset) {
      const risex = rx.get(asset);
      const txflow = txFor(asset);
      return risex && txflow ? { asset, risex, txflow } : null;
    },
    common() {
      return [...rx.keys()].filter((a) => txFor(a));
    },
  };
}
