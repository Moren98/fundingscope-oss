import { getFundingExplorer, store } from '../api.js';
import { html, raw, fmtPct, fmtInterval, timeAgo } from '../lib/format.js';
import { VENUES, venueBadge, tokenAvatar } from '../lib/exchanges.js';
import { openStrategyModal } from './strategy-modal.js';
import { filterRows } from './explorer-filters.js';

const PAGE_SIZE = 20;
const LIVE_REFRESH_MS = 30_000;
const TIMEFRAMES = [
  { id: 'live', label: 'Live' },
  { id: '8h', label: '8h' },
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
];

const defaultFilters = () => ({ venues: Object.keys(VENUES), minApr: 0, minVenues: 2, dexOnly: false });

export function mountExplorer(root) {
  const params = new URLSearchParams(location.search);
  let state = {
    timeframe: TIMEFRAMES.some((t) => t.id === params.get('tf')) ? params.get('tf') : store.get('tf', 'live'),
    tokens: (params.get('tokens') ?? '').split(',').filter(Boolean),
    filters: { ...defaultFilters(), ...store.get('filters', {}) },
    showRates: store.get('showRates', false),
    sortDir: 'desc',
    page: 1,
    data: null,
    error: null,
    loading: true,
  };
  let timer = null;

  const setState = (patch) => {
    state = { ...state, ...patch };
    renderBody();
  };

  root.innerHTML = shellTemplate();
  const $ = (sel) => root.querySelector(sel);

  async function load() {
    clearTimeout(timer);
    try {
      const data = await getFundingExplorer(state.timeframe);
      setState({ data, error: null, loading: false });
      setFeedStatus(data);
    } catch (err) {
      setState({ error: err.message, loading: false });
      setFeedStatus(null);
    }
    timer = setTimeout(load, LIVE_REFRESH_MS);
  }

  function syncUrl() {
    const q = new URLSearchParams();
    if (state.timeframe !== 'live') q.set('tf', state.timeframe);
    if (state.tokens.length) q.set('tokens', state.tokens.join(','));
    const qs = q.toString();
    history.replaceState({}, '', `/funding-explorer${qs ? `?${qs}` : ''}`);
  }

  function renderBody() {
    renderTimeframes();
    renderChips();
    renderFilterPanel();
    const tableEl = $('#fe-table');
    if (state.loading) return (tableEl.innerHTML = skeleton());
    if (state.error) {
      tableEl.innerHTML = html`<div class="empty error">Could not load funding data: ${state.error}. <button class="btn ghost" data-retry>Retry</button></div>`;
      return;
    }
    const venues = state.data.exchanges.filter((e) => state.filters.venues.includes(e.id) && (!state.filters.dexOnly || e.kind === 'DEX'));
    const rows = filterRows(state.data.items, { ...state.filters, tokens: state.tokens, venueIds: venues.map((v) => v.id) });
    const sorted = state.sortDir === 'asc' ? [...rows].reverse() : rows;
    const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
    const page = Math.min(state.page, pages);
    const pageRows = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    tableEl.innerHTML = tableTemplate(pageRows, venues, (page - 1) * PAGE_SIZE, state) + pagerTemplate(page, pages, sorted.length);
    $('#fe-meta').innerHTML = metaTemplate(state.data);
    tableEl._rows = pageRows;
  }

  function renderTimeframes() {
    $('#fe-tf').innerHTML = TIMEFRAMES.map((t) =>
      html`<button class="seg ${t.id === state.timeframe ? 'on' : ''}" data-tf="${t.id}" aria-pressed="${t.id === state.timeframe}">${t.label}</button>`).join('');
  }

  function renderChips() {
    $('#fe-chips').innerHTML = state.tokens.map((t) =>
      html`<button class="chip" data-remove-token="${t}" aria-label="Remove ${t}">${t} ×</button>`).join('');
  }

  function renderFilterPanel() {
    const f = state.filters;
    $('#fe-filter-panel').innerHTML = html`
      <fieldset><legend>Exchanges</legend>
        ${raw(Object.entries(VENUES).map(([id, v]) => html`
          <label class="check"><input type="checkbox" data-venue="${id}" ${raw(f.venues.includes(id) ? 'checked' : '')}> ${raw(venueBadge(id))} ${v.name}</label>`).join(''))}
      </fieldset>
      <label class="field">Min strategy APR (%)<input type="number" min="0" step="1" data-filter="minApr" value="${f.minApr}"></label>
      <label class="field">Min exchanges listed<input type="number" min="1" max="6" step="1" data-filter="minVenues" value="${f.minVenues}"></label>
      <label class="check"><input type="checkbox" data-filter="dexOnly" ${raw(f.dexOnly ? 'checked' : '')}> DEXs only</label>
      <button class="btn ghost" data-reset-filters>Reset filters</button>`;
  }

  const updateFilters = (patch) => {
    const filters = { ...state.filters, ...patch };
    store.set('filters', filters);
    setState({ filters, page: 1 });
  };

  function onClick(e) {
    const t = e.target.closest('button, [data-row]');
    if (!t) return;
    if (t.dataset.tf) {
      store.set('tf', t.dataset.tf);
      state = { ...state, timeframe: t.dataset.tf, loading: true, page: 1 };
      syncUrl();
      renderBody();
      return load();
    }
    if (t.dataset.removeToken) {
      setState({ tokens: state.tokens.filter((x) => x !== t.dataset.removeToken), page: 1 });
      return syncUrl();
    }
    if (t.dataset.page) return setState({ page: Number(t.dataset.page) });
    if (t.dataset.sort) return setState({ sortDir: state.sortDir === 'desc' ? 'asc' : 'desc', page: 1 });
    if (t.dataset.retry != null) return load();
    if (t.dataset.resetFilters != null) return updateFilters(defaultFilters());
    if (t.id === 'fe-filters-btn') return togglePanel('#fe-filter-panel', t);
    if (t.id === 'fe-info-btn') {
      store.set('showRates', !state.showRates);
      return setState({ showRates: !state.showRates });
    }
    if (t.dataset.execute != null || t.dataset.row != null) {
      const row = $('#fe-table')._rows?.find((r) => r.symbol === (t.dataset.execute || t.dataset.row));
      if (row?.bestStrategy) openStrategyModal(row, state.data.timeframe);
    }
  }

  function togglePanel(sel, btn) {
    const panel = $(sel);
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  }

  function onChange(e) {
    const el = e.target;
    if (el.dataset.venue) {
      const venues = el.checked
        ? [...state.filters.venues, el.dataset.venue]
        : state.filters.venues.filter((v) => v !== el.dataset.venue);
      return updateFilters({ venues });
    }
    if (el.dataset.filter === 'dexOnly') return updateFilters({ dexOnly: el.checked });
    if (el.dataset.filter) {
      const n = Number(el.value);
      if (Number.isFinite(n) && n >= 0) updateFilters({ [el.dataset.filter]: n });
    }
  }

  function addToken(value) {
    const sym = value.trim().toUpperCase();
    if (!sym || state.tokens.includes(sym)) return;
    setState({ tokens: [...state.tokens, sym], page: 1 });
    syncUrl();
  }

  const search = $('#fe-search');
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      addToken(search.value);
      search.value = '';
    } else if (e.key === 'Backspace' && !search.value && state.tokens.length) {
      setState({ tokens: state.tokens.slice(0, -1) });
      syncUrl();
    }
  });
  search.addEventListener('change', () => {
    if (state.data?.items.some((r) => r.symbol === search.value.trim().toUpperCase())) {
      addToken(search.value);
      search.value = '';
    }
  });
  search.addEventListener('focus', () => {
    $('#fe-symbols').innerHTML = (state.data?.items ?? []).map((r) => html`<option value="${r.symbol}"></option>`).join('');
  });

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  renderBody();
  load();

  return () => clearTimeout(timer);
}

function setFeedStatus(data) {
  const el = document.getElementById('live-status');
  if (!el) return;
  const down = data ? data.exchanges.filter((e) => !e.ok).map((e) => e.name) : ['API'];
  el.classList.toggle('degraded', down.length > 0);
  el.title = down.length ? `Unavailable: ${down.join(', ')}` : 'All exchange feeds healthy';
}

function shellTemplate() {
  return html`
  <section class="page explorer">
    <div class="toolbar card">
      <button class="btn ghost" id="fe-info-btn" title="Toggle raw funding rate / interval">More info ↓</button>
      <div class="popover-wrap">
        <button class="btn ghost" id="fe-filters-btn" aria-expanded="false" aria-controls="fe-filter-panel">Filters ⛉</button>
        <div class="popover" id="fe-filter-panel" hidden></div>
      </div>
      <div class="segmented" id="fe-tf" role="group" aria-label="Timeframe"></div>
      <div class="search">
        <div id="fe-chips" class="chips"></div>
        <input id="fe-search" list="fe-symbols" placeholder="Search and select tokens…" autocomplete="off" aria-label="Search tokens">
        <datalist id="fe-symbols"></datalist>
      </div>
    </div>
    <div class="callout">
      <span class="callout-icon" aria-hidden="true">∿</span>
      <p><strong>Cross exchange:</strong> the most attractive cross-exchange funding arbitrage opportunities, updated in real time.
      Long where funding is lowest, short where it is highest, and collect the spread with no price exposure. Click a row to plan the trade.</p>
    </div>
    <div id="fe-meta" class="meta-line"></div>
    <div id="fe-table" class="table-card"></div>
  </section>`;
}

function metaTemplate(data) {
  const coverage = data.timeframe === 'live'
    ? 'current predicted funding'
    : `average of ${data.samples} samples over ${data.coverageHours}h`;
  return html`<span>${data.items.length} markets · ${coverage} · updated ${timeAgo(data.updatedAt)}</span>`;
}

function tableTemplate(rows, venues, offset, state) {
  if (!rows.length) return '<div class="empty">No markets match these filters.</div>';
  const head = html`
    <thead><tr>
      <th class="num">#</th><th>Token</th>
      <th><button class="th-sort" data-sort="apr" aria-label="Sort by APR">APR ${state.sortDir === 'desc' ? '↓' : '↑'}</button></th>
      <th>Best strategy</th>
      ${raw(venues.map((v) => html`<th class="venue-col">${raw(venueBadge(v.id))} ${v.name}${raw(v.ok ? '' : ' <span class="warn" title="Feed unavailable, showing last data">!</span>')}</th>`).join(''))}
      <th></th>
    </tr></thead>`;
  const body = rows.map((row, i) => rowTemplate(row, venues, offset + i + 1, state.showRates)).join('');
  return `<div class="table-scroll"><table class="fe">${head}<tbody>${body}</tbody></table></div>`;
}

function rowTemplate(row, venues, rank, showRates) {
  const s = row.bestStrategy;
  const byVenue = new Map(row.exchanges.map((e) => [e.exchange, e]));
  const cells = venues.map((v) => {
    const e = byVenue.get(v.id);
    if (!e) return '<td class="mono dim">—</td>';
    const isLeg = s && (s.long.exchange === v.id || s.short.exchange === v.id);
    const cls = e.apr > 0 ? 'pos' : e.apr < 0 ? 'neg' : 'dim';
    const sub = showRates && e.fundingRate != null
      ? html`<small>${(e.fundingRate * 100).toFixed(4)}% / ${fmtInterval(e.fundingIntervalMs)}</small>` : '';
    return html`<td class="mono ${cls} ${isLeg ? 'is-leg' : ''}">${fmtPct(e.apr, true)}${raw(sub)}</td>`;
  }).join('');
  const strategy = s
    ? html`<span class="strategy"><span class="up" title="Long">↑</span>${raw(venueBadge(s.long.exchange))}<span class="slash">/</span><span class="down" title="Short">↓</span>${raw(venueBadge(s.short.exchange))}</span>`
    : '<span class="dim">single venue</span>';
  return html`
    <tr data-row="${row.symbol}" tabindex="0">
      <td class="num dim">${rank}</td>
      <td><span class="token-cell">${raw(tokenAvatar(row.symbol))}<strong>${row.symbol}</strong></span></td>
      <td class="apr mono">${s ? fmtPct(s.apr) : '—'}</td>
      <td>${raw(strategy)}</td>
      ${raw(cells)}
      <td>${raw(s ? html`<button class="btn small" data-execute="${row.symbol}">Execute</button>` : '')}</td>
    </tr>`;
}

function pagerTemplate(page, pages, total) {
  return html`
    <nav class="pager" aria-label="Pagination">
      <button class="btn ghost small" data-page="${page - 1}" ${raw(page <= 1 ? 'disabled' : '')}>← Prev</button>
      <span>Page ${page} / ${pages} · ${total} opportunities</span>
      <button class="btn ghost small" data-page="${page + 1}" ${raw(page >= pages ? 'disabled' : '')}>Next →</button>
    </nav>`;
}

function skeleton() {
  return `<div class="skeleton">${'<div class="sk-row"></div>'.repeat(8)}</div>`;
}
