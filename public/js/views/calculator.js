import { getFundingExplorer, store } from '../api.js';
import { html, raw, fmtUsd, fmtInt } from '../lib/format.js';
import { median, valuePerPoint } from '../lib/math.js';
import { mountEarningsCalculator } from './earnings-calculator.js';

// Speculative default tokenomics per points programme; every number is user-editable.
const PROGRAMS = [
  { id: 'variational', name: 'Variational', fdv: 1_000_000_000, airdropPct: 32, totalPoints: 11_250_000, color: '#5b8cff' },
  { id: 'risex', name: 'RiseX', fdv: 500_000_000, airdropPct: 25, totalPoints: 12_000_000, color: '#2ee6a6' },
  { id: 'txflow', name: 'TxFlow', fdv: 500_000_000, airdropPct: 25, totalPoints: 30_000_000, color: '#7be35a' },
  { id: 'arcus', name: 'Arcus', fdv: 500_000_000, airdropPct: 10, totalPoints: 13_000_000, color: '#f3d9b1' },
  { id: 'pacifica', name: 'Pacifica', fdv: 500_000_000, airdropPct: 25, totalPoints: 530_100_000, color: '#4fb3ff' },
  { id: 'nado', name: 'Nado', fdv: 500_000_000, airdropPct: 5, totalPoints: 20_000_000, color: '#9b6bff' },
  { id: 'n1', name: 'N1', fdv: 75_000_000, airdropPct: 25, totalPoints: 12_500_000, color: '#d9dde7' },
  { id: 'extended', name: 'Extended', fdv: 250_000_000, airdropPct: 30, totalPoints: 70_000_000, color: '#19c37d' },
  { id: 'propr', name: 'Propr', fdv: 50_000_000, airdropPct: 20, totalPoints: 50_000_000, color: '#e0e0e0' },
  { id: 'perpl', name: 'Perpl', fdv: 75_000_000, airdropPct: 25, totalPoints: 1_000_000, color: '#7d6bff' },
];

const FIELDS = [
  { key: 'fdv', label: 'FDV (USD)', step: 1_000_000 },
  { key: 'airdropPct', label: 'Airdrop (% of supply)', step: 1 },
  { key: 'totalPoints', label: 'Total points issued', step: 100_000 },
];

const loadPrograms = () => {
  const saved = store.get('airdrops', {});
  return PROGRAMS.map((p) => ({ ...p, ...(saved[p.id] ?? {}) }));
};

const pool = (p) => p.fdv * (p.airdropPct / 100);
const vpp = (p) => valuePerPoint(pool(p), p.totalPoints);

export function mountCalculator(root) {
  const focusId = location.pathname.split('/')[2] ?? null;
  let programs = loadPrograms();
  const visible = () => (focusId ? programs.filter((p) => p.id === focusId) : programs);

  root.innerHTML = html`
    <nav class="subnav" aria-label="Calculator platforms">
      <a href="/calculator" data-link class="${focusId ? '' : 'on'}">All calculators</a>
      ${raw(programs.map((p) => html`<a href="/calculator/${p.id}" data-link class="${p.id === focusId ? 'on' : ''}"><i style="background:${p.color}"></i>${p.name}</a>`).join(''))}
    </nav>
    <section class="page calc-page">
      <header class="calc-hero">
        <span class="eyebrow">FundingScope · Calculators</span>
        <h1>${focusId ? `${visible()[0]?.name ?? 'Unknown'} airdrop calculator` : `${programs.length} airdrop calculators, one dashboard`}</h1>
        <p>Each card values a points programme from its tokenomics: value per point = FDV × airdrop % ÷ total points. Enter your points to see your estimated airdrop. All assumptions are editable and saved in this browser.</p>
      </header>
      <div class="airdrops ${focusId ? 'single' : ''}" id="ad-grid"></div>
      <h2 class="calc-sub">Funding carry calculator</h2>
      <div id="calc-earnings" class="calc-earnings"></div>
    </section>`;

  const grid = root.querySelector('#ad-grid');
  const maxVpp = () => Math.max(...programs.map(vpp), 1);

  function render() {
    const items = visible();
    const top = programs.reduce((a, b) => (vpp(b) > vpp(a) ? b : a), programs[0]);
    grid.innerHTML = items.length
      ? items.map((p) => cardTemplate(p, p.id === top.id, maxVpp(), Boolean(focusId))).join('')
      : '<p class="empty">Unknown calculator.</p>';
  }

  function updateResults(id) {
    const p = programs.find((x) => x.id === id);
    const card = grid.querySelector(`[data-program="${id}"]`);
    card.querySelector('.vpp').textContent = fmtUsd(vpp(p));
    card.querySelector('.ad-meta').textContent = metaText(p);
    card.querySelector('.ad-yours').textContent = fmtUsd((p.points ?? 0) * vpp(p));
    card.querySelector('.bar i').style.width = `${(vpp(p) / maxVpp()) * 100}%`;
  }

  grid.addEventListener('input', (e) => {
    const card = e.target.closest('[data-program]');
    const n = Number(e.target.value);
    if (!card || !Number.isFinite(n) || n < 0) return;
    const id = card.dataset.program;
    programs = programs.map((p) => (p.id === id ? { ...p, [e.target.dataset.key]: n } : p));
    const saved = Object.fromEntries(programs.map(({ id: pid, fdv, airdropPct, totalPoints, points }) =>
      [pid, { fdv, airdropPct, totalPoints, points }]));
    store.set('airdrops', saved);
    updateResults(id);
  });

  grid.addEventListener('click', (e) => {
    const reset = e.target.closest('[data-reset]');
    if (!reset) return;
    const defaults = PROGRAMS.find((p) => p.id === reset.dataset.reset);
    programs = programs.map((p) => (p.id === defaults.id ? { ...defaults, points: p.points } : p));
    store.set('airdrops', { ...store.get('airdrops', {}), [defaults.id]: { points: programs.find((p) => p.id === defaults.id).points } });
    render();
  });

  render();
  const calc = mountEarningsCalculator(root.querySelector('#calc-earnings'));
  let cancelled = false;
  getFundingExplorer('live')
    .then((d) => !cancelled && calc.setReferenceApr(median(d.items.filter((r) => r.bestStrategy).map((r) => r.bestStrategy.apr))))
    .catch(() => !cancelled && calc.setReferenceApr(null));
  return () => {
    cancelled = true;
  };
}

function metaText(p) {
  return `airdrop pool ${fmtUsd(pool(p))} · ${fmtInt(p.totalPoints)} pts · ${p.airdropPct}% airdrop`;
}

function cardTemplate(p, isTop, max, expanded) {
  return html`
    <article class="ad-card" data-program="${p.id}" style="--pc:${p.color}">
      <header><span class="ad-dot"></span><a href="/calculator/${p.id}" data-link><strong>${p.name}</strong></a>
        ${raw(isTop ? '<span class="tag">Top rate</span>' : '')}</header>
      <span class="label">Value per point</span>
      <strong class="vpp">${fmtUsd(vpp(p))}</strong>
      <span class="bar"><i style="width:${(vpp(p) / max) * 100}%"></i></span>
      <span class="ad-meta">${metaText(p)}</span>
      <label class="ad-points"><span>Your ${p.name} points</span>
        <input type="number" min="0" step="1" data-key="points" placeholder="0" value="${p.points ?? ''}"></label>
      <div class="ad-foot"><span>Your estimated airdrop</span><strong class="ad-yours">${fmtUsd((p.points ?? 0) * vpp(p))}</strong></div>
      <details class="ad-assume" ${raw(expanded ? 'open' : '')}><summary>Assumptions</summary>
        ${raw(FIELDS.map((f) => html`<label class="field">${f.label}<input type="number" min="0" step="${f.step}" data-key="${f.key}" value="${p[f.key]}"></label>`).join(''))}
        <button class="btn ghost small" data-reset="${p.id}">Reset defaults</button>
      </details>
    </article>`;
}
