import { html, raw, fmtPct, fmtUsd, fmtPrice, fmtInterval } from '../lib/format.js';
import { venue, venueBadge, tokenAvatar } from '../lib/exchanges.js';
import { deltaNeutralEarnings, entrySpreadPct } from '../lib/math.js';
import { store } from '../api.js';

const HORIZONS = [
  { label: 'Daily', days: 1 },
  { label: 'Weekly', days: 7 },
  { label: 'Monthly', days: 30 },
  { label: 'Yearly', days: 365 },
];

export function openStrategyModal(row, timeframe) {
  const root = document.getElementById('modal-root');
  const previousFocus = document.activeElement;
  const s = row.bestStrategy;
  const legs = new Map(row.exchanges.map((e) => [e.exchange, e]));
  const longLeg = legs.get(s.long.exchange);
  const shortLeg = legs.get(s.short.exchange);
  let inputs = { capital: store.get('modalCapital', 10_000), leverage: store.get('modalLeverage', 1) };

  root.innerHTML = html`
    <div class="modal-backdrop" data-close>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="sm-title">
        <header class="modal-head">
          <h2 id="sm-title">${raw(tokenAvatar(row.symbol))} ${row.symbol} delta-neutral</h2>
          <button class="icon-btn" data-close aria-label="Close">×</button>
        </header>
        <div class="legs">
          ${raw(legTemplate('Long', 'up', s.long, longLeg, row.symbol))}
          ${raw(legTemplate('Short', 'down', s.short, shortLeg, row.symbol))}
        </div>
        <p class="spread-line">Funding spread <strong class="pos">${fmtPct(s.apr)}</strong> APR
          <span class="dim">(${timeframe === 'live' ? 'live' : `${timeframe} avg`})</span>
          ${raw(spreadNote(longLeg, shortLeg))}</p>
        <div class="calc-inputs">
          <label class="field">Capital (USD, split across both legs)<input type="number" min="0" step="100" id="sm-capital" value="${inputs.capital}"></label>
          <label class="field">Leverage per leg<input type="number" min="1" max="20" step="1" id="sm-lev" value="${inputs.leverage}"></label>
        </div>
        <div class="earnings-grid" id="sm-earnings"></div>
        <details class="all-venues"><summary>All venues for ${row.symbol}</summary>${raw(venuesTable(row))}</details>
        <p class="fineprint">Estimates assume funding stays constant and ignore fees, slippage and liquidation risk. Keep both legs sized equally to stay delta-neutral.</p>
      </div>
    </div>`;

  const renderEarnings = () => {
    root.querySelector('#sm-earnings').innerHTML = HORIZONS.map((h) => html`
      <div class="earn"><span>${h.label}</span><strong>${fmtUsd(deltaNeutralEarnings(inputs.capital, s.apr, h.days, inputs.leverage))}</strong></div>`).join('');
  };

  const onInput = (e) => {
    const n = Number(e.target.value);
    if (!Number.isFinite(n) || n < 0) return;
    if (e.target.id === 'sm-capital') inputs = { ...inputs, capital: n };
    if (e.target.id === 'sm-lev') inputs = { ...inputs, leverage: Math.min(20, Math.max(1, n)) };
    store.set('modalCapital', inputs.capital);
    store.set('modalLeverage', inputs.leverage);
    renderEarnings();
  };

  const close = () => {
    root.innerHTML = '';
    document.removeEventListener('keydown', onKey);
    previousFocus?.focus?.();
  };
  const onKey = (e) => e.key === 'Escape' && close();

  root.querySelector('.modal-backdrop').addEventListener('click', (e) => {
    if (e.target.hasAttribute('data-close')) close();
  });
  root.querySelector('.modal').addEventListener('input', onInput);
  document.addEventListener('keydown', onKey);
  renderEarnings();
  root.querySelector('#sm-capital').focus();
}

function legTemplate(side, dir, leg, quote, symbol) {
  const v = venue(leg.exchange);
  return html`
    <div class="leg ${dir}">
      <span class="leg-side">${dir === 'up' ? '↑' : '↓'} ${side}</span>
      <div class="leg-venue">${raw(venueBadge(leg.exchange, 'md'))}<strong>${v.name}</strong></div>
      <dl>
        <dt>Funding APR</dt><dd class="${leg.apr >= 0 ? 'pos' : 'neg'}">${fmtPct(leg.apr, true)}</dd>
        <dt>Rate / interval</dt><dd>${quote?.fundingRate != null ? `${(quote.fundingRate * 100).toFixed(4)}%` : '—'} / ${fmtInterval(quote?.fundingIntervalMs)}</dd>
        <dt>Mark price</dt><dd>${fmtPrice(quote?.markPrice)}</dd>
      </dl>
      <a class="btn ${dir === 'up' ? 'long' : 'short'}" href="${v.trade(symbol)}" target="_blank" rel="noopener noreferrer">Open ${side.toLowerCase()} on ${v.name} ↗</a>
    </div>`;
}

function spreadNote(longLeg, shortLeg) {
  const gap = entrySpreadPct(longLeg?.markPrice, shortLeg?.markPrice);
  if (gap == null) return '';
  const cls = gap >= 0 ? 'pos' : 'neg';
  return html` · price gap <strong class="${cls}">${gap >= 0 ? '+' : ''}${gap.toFixed(3)}%</strong>`;
}

function venuesTable(row) {
  const rows = [...row.exchanges].sort((a, b) => b.apr - a.apr).map((e) => html`
    <tr><td>${raw(venueBadge(e.exchange))} ${venue(e.exchange).name}</td>
    <td class="mono ${e.apr >= 0 ? 'pos' : 'neg'}">${fmtPct(e.apr, true)}</td>
    <td class="mono">${fmtInterval(e.fundingIntervalMs)}</td>
    <td class="mono">${fmtPrice(e.markPrice)}</td></tr>`).join('');
  return `<table class="mini"><thead><tr><th>Venue</th><th>APR</th><th>Interval</th><th>Mark</th></tr></thead><tbody>${rows}</tbody></table>`;
}
