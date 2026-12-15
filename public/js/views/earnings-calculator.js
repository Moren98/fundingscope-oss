import { html, fmtUsd, fmtPct } from '../lib/format.js';
import { deltaNeutralEarnings } from '../lib/math.js';
import { store } from '../api.js';

const DAYS_PER_MONTH = 365 / 12;

/** Reusable capital × months × APR projector. Returns a handle to inject the live reference APR. */
export function mountEarningsCalculator(el, { compact = false } = {}) {
  let state = {
    capital: store.get('calcCapital', 10_000),
    months: store.get('calcMonths', 3),
    apr: store.get('calcApr', null),
    referenceApr: null,
  };

  el.innerHTML = html`
    <div class="calc-card">
      <div class="calc-head"><span class="f-icon">∑</span><div><strong>Earnings calculator</strong><p>Delta-neutral carry, capital split across both legs.</p></div></div>
      <label class="range">Capital <output id="ec-capital-out"></output>
        <input type="range" id="ec-capital" min="1000" max="100000" step="500" value="${state.capital}">
        <span class="range-scale"><span>$1k</span><span>$100k</span></span></label>
      <label class="range">Period <output id="ec-months-out"></output>
        <input type="range" id="ec-months" min="1" max="12" step="1" value="${state.months}">
        <span class="range-scale"><span>1 month</span><span>12 months</span></span></label>
      <label class="field inline">Spread APR (%)
        <input type="number" id="ec-apr" min="0" step="0.5" placeholder="live median"></label>
      <div class="calc-result"><span>Estimated earnings</span><strong id="ec-result">—</strong><small id="ec-basis"></small></div>
      ${compact ? '<a class="btn primary" href="/funding-explorer" data-link>Find opportunities</a>' : ''}
      <p class="fineprint">Estimates assume a constant spread and exclude fees and slippage. Past funding does not guarantee future funding.</p>
    </div>`;

  const $ = (s) => el.querySelector(s);
  if (state.apr != null) $('#ec-apr').value = state.apr;

  function render() {
    const apr = state.apr ?? state.referenceApr;
    $('#ec-capital-out').textContent = fmtUsd(state.capital);
    $('#ec-months-out').textContent = `${state.months} month${state.months > 1 ? 's' : ''}`;
    $('#ec-result').textContent = apr == null ? '—' : fmtUsd(deltaNeutralEarnings(state.capital, apr, state.months * DAYS_PER_MONTH));
    $('#ec-basis').textContent = apr == null
      ? 'Loading live spreads…'
      : `at ${fmtPct(apr)} APR ${state.apr == null ? '(live median)' : '(custom)'}`;
  }

  el.addEventListener('input', (e) => {
    const n = Number(e.target.value);
    if (e.target.id === 'ec-capital') state = { ...state, capital: n };
    if (e.target.id === 'ec-months') state = { ...state, months: n };
    if (e.target.id === 'ec-apr') state = { ...state, apr: e.target.value === '' || !(n >= 0) ? null : n };
    store.set('calcCapital', state.capital);
    store.set('calcMonths', state.months);
    store.set('calcApr', state.apr);
    render();
  });

  render();
  return {
    setReferenceApr(apr) {
      state = { ...state, referenceApr: apr };
      render();
    },
  };
}
