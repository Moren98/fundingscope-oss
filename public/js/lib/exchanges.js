import { html } from './format.js';

// Visual identity per venue: neutral monogram badges (no third-party logos).
export const VENUES = {
  hyperliquid: { name: 'Hyperliquid', short: 'HL', color: '#50d2c1', trade: (s) => `https://app.hyperliquid.xyz/trade/${s}` },
  backpack: { name: 'Backpack', short: 'BP', color: '#e33e3f', trade: (s) => `https://backpack.exchange/trade/${s}_USD_PERP` },
  pacifica: { name: 'Pacifica', short: 'PA', color: '#4fb3ff', trade: (s) => `https://app.pacifica.fi/trade/${s}` },
  lighter: { name: 'Lighter', short: 'LI', color: '#c9c9d6', trade: (s) => `https://app.lighter.xyz/trade/${s}` },
  binance: { name: 'Binance', short: 'BN', color: '#f0b90b', trade: (s) => `https://www.binance.com/en/futures/${s}USDT` },
  bybit: { name: 'Bybit', short: 'BY', color: '#f7a600', trade: (s) => `https://www.bybit.com/trade/usdt/${s}USDT` },
  txflow: { name: 'TxFlow', short: 'TX', color: '#7be35a', trade: (s) => `https://app.txflow.com/trade/${s}-USDC` },
  risex: { name: 'RiseX', short: 'RX', color: '#2ee6a6', trade: (s) => `https://rise.trade/trade/${s}` },
};

export const venue = (id) => VENUES[id] ?? { name: id, short: id.slice(0, 2).toUpperCase(), color: '#8892a6', trade: () => '#' };

export function venueBadge(id, size = 'sm') {
  const v = venue(id);
  return html`<span class="venue-badge ${size}" style="--vc:${v.color}" title="${v.name}">${v.short}</span>`;
}

export function tokenAvatar(symbol) {
  let hash = 0;
  for (const ch of symbol) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return html`<span class="token-avatar" style="--h:${hash}">${symbol.slice(0, 1)}</span>`;
}

