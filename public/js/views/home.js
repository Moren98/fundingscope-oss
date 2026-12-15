import { getFundingExplorer } from '../api.js';
import { html, raw, fmtPct } from '../lib/format.js';
import { VENUES, venue, venueBadge, tokenAvatar } from '../lib/exchanges.js';
import { median } from '../lib/math.js';
import { mountEarningsCalculator } from './earnings-calculator.js';
import { openStrategyModal } from './strategy-modal.js';

const FEATURES = [
  ['⇄', 'Delta-neutral strategies', 'Pair a long and a short on two venues to collect the funding spread with zero net price exposure.'],
  ['◔', 'Funding rate analytics', 'Live rates from six DEXs and CEXs, annualised to the same APR basis no matter the funding interval.'],
  ['▦', 'Comparative tables', 'Every token side by side across venues, ranked by the best long/short spread you can capture.'],
  ['↺', 'Historical averages', '8h, 24h and 7d averaged APRs filter out one-off spikes that vanish before you can enter.'],
  ['⌕', 'Data explorer', 'Filter by venue, minimum APR and listing depth; search tokens; drill into any pair in one click.'],
  ['＄', 'Earnings projections', 'Size a position and see daily, monthly and yearly carry before you commit capital.'],
];

const FAQ = [
  ['What are funding rates?', 'Periodic payments between longs and shorts on perpetual futures that keep the contract anchored to spot. When funding is positive, shorts get paid; when it is negative, longs get paid.'],
  ['How are arbitrage opportunities detected?', 'For every token listed on two or more venues we annualise each venue’s funding rate (rate × payments per year) and pair the lowest-APR venue (long) with the highest-APR venue (short). The difference is the spread you collect while staying delta-neutral.'],
  ['Do I need to connect a wallet or API keys?', 'No. FundingScope only reads public market data. The Execute dialog sizes the trade and links you to each venue to place both legs yourself.'],
  ['How often is data updated?', 'The server polls every exchange every 30 seconds. Averages for 8h, 24h and 7d are built from snapshots stored every 15 minutes.'],
  ['What are the risks?', 'Funding can flip sign, legs can be liquidated independently, and fees or price gaps between venues eat into returns. Treat the APR as a snapshot, not a promise.'],
];

export function mountHome(root) {
  root.innerHTML = template();
  let cancelled = false;
  const calc = mountEarningsCalculator(root.querySelector('#home-calc'), { compact: true });

  getFundingExplorer('live')
    .then((data) => {
      if (cancelled) return;
      const multi = data.items.filter((r) => r.bestStrategy && r.exchanges.length >= 3);
      calc.setReferenceApr(median(data.items.filter((r) => r.bestStrategy).map((r) => r.bestStrategy.apr)));
      renderOpportunities(root.querySelector('#home-opps'), multi.slice(0, 4), data.timeframe);
    })
    .catch((err) => {
      if (!cancelled) root.querySelector('#home-opps').innerHTML = html`<p class="empty error">Live data unavailable: ${err.message}</p>`;
    });

  return () => {
    cancelled = true;
  };
}

function renderOpportunities(el, rows, timeframe) {
  el.innerHTML = rows.map((r, i) => html`
    <button class="opp" data-symbol="${r.symbol}">
      <span class="opp-rank">#${i + 1}</span>
      <span class="opp-token">${raw(tokenAvatar(r.symbol))}${r.symbol}</span>
      <strong class="opp-apr">${fmtPct(r.bestStrategy.apr)} <small>APR</small></strong>
      <span class="opp-route">${venue(r.bestStrategy.long.exchange).name} → ${venue(r.bestStrategy.short.exchange).name}</span>
    </button>`).join('');
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-symbol]');
    const row = btn && rows.find((r) => r.symbol === btn.dataset.symbol);
    if (row) openStrategyModal(row, timeframe);
  });
}

function template() {
  const venues = Object.keys(VENUES);
  return html`
  <section class="hero">
    <span class="pill-new"><i></i>Live: ${Object.values(VENUES).map((v) => v.name).join(', ')}</span>
    <h1><span class="grad">Funding rate arbitrage</span><br>with <span class="white">delta neutral</span></h1>
    <p class="lede">Compare funding rates and perpetual prices across the best DEXs and CEXs in real time. Detect sustainable arbitrage and trade with the edge that only precise data gives you.</p>
    <div class="cta-row">
      <a class="btn primary lg" href="/funding-explorer" data-link>Explore funding rates</a>
      <a class="btn ghost lg" href="/calculator" data-link>Open calculators</a>
    </div>
  </section>

  <section class="section">
    <span class="eyebrow">Ecosystem</span>
    <h2>Aggregated. Fast. Standardised.</h2>
    <p class="sub">One interface that unifies CEX and DEX funding on a single APR scale.</p>
    <div class="orbit">${raw(venues.map((id, i) => html`<div class="orbit-item" style="--i:${i};--n:${venues.length}">${raw(venueBadge(id, 'lg'))}<span>${venue(id).name}</span></div>`).join(''))}
      <div class="orbit-core"><img src="/favicon.svg" alt="" width="56" height="56"></div>
    </div>
  </section>

  <section class="section">
    <h2>How it works</h2>
    <p class="sub">From signal to position in three steps.</p>
    <ol class="steps">
      <li><span>1</span><h3>Scan the market</h3><p>The explorer ranks every token by the funding spread between its cheapest and richest venue.</p></li>
      <li><span>2</span><h3>Pick a pair</h3><p>Filter by venue, timeframe and APR. Averaged views help you skip spikes that won’t last.</p></li>
      <li><span>3</span><h3>Execute both legs</h3><p>Size the trade, check the price gap, then open the long and the short on each venue.</p></li>
    </ol>
  </section>

  <section class="section">
    <h2>What you get</h2>
    <p class="sub">Professional tooling for funding arbitrage traders.</p>
    <div class="features">${raw(FEATURES.map(([icon, title, text]) => html`<article class="feature"><span class="f-icon">${icon}</span><h3>${title}</h3><p>${text}</p></article>`).join(''))}</div>
  </section>

  <section class="section split">
    <div>
      <h2>Calculate your earnings</h2>
      <p class="sub">Projection based on the median live spread across all multi-venue markets.</p>
    </div>
    <div id="home-calc"></div>
  </section>

  <section class="section">
    <h2>Live opportunities</h2>
    <p class="sub">Top spreads on tokens listed on three or more venues.</p>
    <div class="opps" id="home-opps"><div class="skeleton">${raw('<div class="sk-row"></div>'.repeat(2))}</div></div>
  </section>

  <section class="section faq">
    <h2>Frequently asked questions</h2>
    ${raw(FAQ.map(([q, a]) => html`<details><summary>${q}</summary><p>${a}</p></details>`).join(''))}
  </section>`;
}

