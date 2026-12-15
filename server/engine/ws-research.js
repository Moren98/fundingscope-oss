// Offline, bounded-memory research. This module has no venue access or order submission.
const VENUES = ['risex', 'txflow'];
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), m = sorted.length >> 1;
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
};
const mid = (b) => (b.bid + b.ask) / 2;
const crossMid = (r) => (mid(r.risex) + mid(r.txflow)) / 2;
const gap = (r) => mid(r.risex) - mid(r.txflow);

/** Exact common base quantity on the captured levels. Never extrapolate missing liquidity. */
export function sweep(levels, qty, descending) {
  if (!(qty > 0) || !Number.isFinite(qty) || !Array.isArray(levels)) return null;
  let left = qty, value = 0, last = descending ? Infinity : -Infinity;
  for (const l of levels) {
    if (!l || !Number.isFinite(l.px) || !Number.isFinite(l.sz) || l.px <= 0 || l.sz <= 0 || (descending ? l.px >= last : l.px <= last)) return null;
    last = l.px;
    const take = Math.min(left, l.sz);
    value += take * l.px; left -= take;
    if (left <= qty * 1e-10) return value / qty;
  }
  return null;
}

export function createWsResearch({
  halfBps = [3, 6, 9, 12], latenciesMs = [0, 500, 1500], windowMs = 12 * 3600_000,
  warmupMs = 6 * 3600_000, maxGapMs = 2000, jumpBps = 1, returnMs = 120_000,
  toleranceBps = 3, maxWidthBps = 10, feesBps = { risex: 3, txflow: 4.275 },
  validationAfterMs = 24 * 3600_000,
} = {}) {
  for (const n of [...halfBps, windowMs, warmupMs, maxGapMs, jumpBps, returnMs, maxWidthBps, validationAfterMs]) if (!Number.isFinite(n) || n <= 0) throw new Error('Research parameters must be positive');
  for (const n of [...latenciesMs, toleranceBps, ...VENUES.map((v) => feesBps[v])]) if (!Number.isFinite(n) || n < 0) throw new Error('Latency, tolerance and fees must be nonnegative');
  if (!halfBps.length || !latenciesMs.length || warmupMs > windowMs) throw new Error('Invalid research window/grid');
  const states = new Map();
  let meta = null, footer = null, sequence = 0, sequenceGaps = 0, invalid = 0;
  const completed = [];
  let firstTs = null;
  const statsOf = (m) => ({ halfBps: m.halfBps, latencyMs: m.latencyMs,
    closedCycles: m.cycles, attempts: m.attempts, missed: m.missed, insufficientDepth: m.thin,
    censoredCycles: m.censored + Number(Boolean(m.position)), pendingAtEnd: Boolean(m.pending),
    grossUsd: m.grossUsd, feesUsd: m.feesUsd, netClosedUsd: m.grossUsd - m.feesUsd, volumeClosedUsd: m.volumeUsd,
    entryFeesOnCensoredUsd: m.censoredEntryFeesUsd + (m.position?.fee ?? 0) });
  const segmentQuality = () => ({ complete: Boolean(meta && footer),
    footerMatches: Boolean(footer && footer.rows === sequence && Number.isSafeInteger(footer.dropped) && footer.dropped >= 0),
    dropped: footer?.dropped ?? null, rows: sequence, startedAt: meta?.startedAt ?? null, endedAt: footer?.endedAt ?? null });
  const make = () => ({ rows: 0, first: null, last: null, previous: null, gaps: 0, ambiguous: 0,
    movers: { risex: 0, txflow: 0 }, excursion: null, reverts: new Map(), censored: 0,
    history: [], lo: 0, bucket: null, center: null, centerAt: -Infinity, centerReadyObservations: 0, training: null, validationRows: 0,
    models: halfBps.flatMap((half) => latenciesMs.map((latency) => ({ halfBps: half, latencyMs: latency,
      pending: null, position: null, cycles: 0, attempts: 0, missed: 0, thin: 0, censored: 0,
      grossUsd: 0, feesUsd: 0, volumeUsd: 0, censoredEntryFeesUsd: 0 }))) });
  const state = (asset) => { if (!states.has(asset)) states.set(asset, make()); return states.get(asset); };
  function breakSegment(s) {
    s.previous = null; s.gaps++;
    if (s.excursion) { s.censored++; s.excursion = null; }
    for (const m of s.models) {
      if (m.position) { m.censored++; m.censoredEntryFeesUsd += m.position.fee; }
      m.pending = null; m.position = null;
    }
  }
  function quotes(r) {
    return VENUES.every((v) => Number.isFinite(r[v]?.bid) && Number.isFinite(r[v]?.ask) && r[v].bid > 0 && r[v].ask > r[v].bid);
  }
  const prices = (r, direction, qty, close) => {
    const buyRise = (direction === 1) !== close;
    const rpx = sweep(r.risex.levels?.[buyRise ? 'asks' : 'bids'], qty, !buyRise);
    const xpx = sweep(r.txflow.levels?.[buyRise ? 'bids' : 'asks'], qty, buyRise);
    return rpx == null || xpx == null ? null : { rpx, xpx, buyRise };
  };
  const fee = (p, qty) => qty * (p.rpx * feesBps.risex + p.xpx * feesBps.txflow) / 1e4;
  function simulate(s, r) {
    if (s.center == null) return;
    s.centerReadyObservations++;
    const deviation = (gap(r) - s.center) / crossMid(r) * 1e4;
    const width = (r.risex.ask - r.risex.bid + r.txflow.ask - r.txflow.bid) / crossMid(r) * 1e4;
    for (const m of s.models) {
      const signal = width <= maxWidthBps ? deviation <= -m.halfBps ? 1 : deviation >= m.halfBps ? -1 : 0 : 0;
      if (!m.pending) {
        if (!signal || (m.position && signal === m.position.direction)) continue;
        const close = Boolean(m.position), direction = m.position?.direction ?? signal;
        const qty = m.position?.qty ?? r.usd / crossMid(r);
        const p = prices(r, direction, qty, close);
        if (!p) { m.thin++; continue; }
        m.attempts++;
        m.pending = { due: r.ts + m.latencyMs, direction, qty, close, signal, prices: p };
      }
      const pending = m.pending;
      if (r.ts < pending.due) continue;
      m.pending = null;
      // No synthetic fills between events, across gaps, after the capture, or after a signal disappears.
      if (r.ts - pending.due > maxGapMs || signal !== pending.signal) { m.missed++; continue; }
      const p = prices(r, pending.direction, pending.qty, pending.close);
      if (!p) { m.thin++; continue; }
      const worseR = (p.rpx / pending.prices.rpx - 1) * (p.buyRise ? 1 : -1) * 1e4;
      const worseX = (p.xpx / pending.prices.xpx - 1) * (p.buyRise ? -1 : 1) * 1e4;
      if (worseR > toleranceBps || worseX > toleranceBps) { m.missed++; continue; }
      const cost = fee(p, pending.qty);
      if (!pending.close) m.position = { direction: pending.direction, qty: pending.qty, prices: p, fee: cost };
      else {
        const entry = m.position, q = entry.qty;
        m.grossUsd += entry.direction * q * ((p.rpx - entry.prices.rpx) - (p.xpx - entry.prices.xpx));
        m.feesUsd += entry.fee + cost;
        m.volumeUsd += q * (p.rpx + p.xpx + entry.prices.rpx + entry.prices.xpx);
        m.cycles++; m.position = null;
      }
    }
  }
  function observe(s, r) {
    const prev = s.previous;
    if (prev) {
      if (r.ts < prev.ts || r.ts - prev.ts > maxGapMs || VENUES.some((v) => r[v].generation !== prev[v].generation)) { breakSegment(s); return observe(s, r); }
      const dr = mid(r.risex) - mid(prev.risex), dx = mid(r.txflow) - mid(prev.txflow);
      const jump = dr - dx;
      if (Math.abs(jump) / crossMid(r) * 1e4 >= jumpBps) {
        const venue = dr !== 0 && dx === 0 ? 'risex' : dx !== 0 && dr === 0 ? 'txflow' : null;
        if (venue && r.changedVenue === venue) s.movers[venue]++; else s.ambiguous++;
        if (!s.excursion && venue && r.changedVenue === venue) s.excursion = { at: r.ts, target: gap(prev) + jump / 2, sign: Math.sign(jump) };
      }
      if (s.excursion) {
        const e = s.excursion, elapsed = r.ts - e.at;
        if (elapsed > returnMs) { s.censored++; s.excursion = null; }
        else if (elapsed > 0 && (gap(r) - e.target) * e.sign <= 0) {
          const bucket = Math.ceil(elapsed / 100) * 100;
          s.reverts.set(bucket, (s.reverts.get(bucket) ?? 0) + 1); s.excursion = null;
        }
      }
      // One trailing observation per second, exclusively from the past. Busy feeds do not get extra center weight.
      const bucket = Math.floor(prev.ts / 1000);
      if (bucket !== s.bucket) { s.history.push({ ts: prev.ts, value: gap(prev) }); s.bucket = bucket; }
    }
    while (s.lo < s.history.length && s.history[s.lo].ts < r.ts - windowMs) s.lo++;
    if (s.lo > 10_000) { s.history = s.history.slice(s.lo); s.lo = 0; }
    if (r.ts - s.centerAt >= Math.min(60_000, Math.max(1000, windowMs / 100))) {
      const hist = s.history.slice(s.lo);
      s.center = hist.length > 1 && hist.at(-1).ts - hist[0].ts >= warmupMs && hist.length >= warmupMs / 1000 * 0.8
        ? median(hist.map((x) => x.value)) : null;
      s.centerAt = r.ts;
    }
    simulate(s, r);
    s.previous = r;
  }
  function ingest(r) {
    if (r?.type === 'meta') {
      if (![1, 2].includes(r.version) || !Array.isArray(r.assets) || !r.assets.length || r.assets.some((a) => typeof a !== 'string')) throw new Error('Invalid capture metadata');
      if (meta) {
        const previous = segmentQuality();
        if (!previous.complete || !previous.footerMatches) throw new Error('Previous segment is incomplete');
        if (meta.usd !== r.usd || meta.version !== r.version || [...meta.assets].sort().join(',') !== [...r.assets].sort().join(',')) throw new Error('Incompatible capture segments');
        if (Number.isFinite(r.startedAt) && Number.isFinite(footer.endedAt) && r.startedAt < footer.endedAt) throw new Error('Overlapping or unordered capture segments');
        completed.push(previous);
        for (const s of states.values()) breakSegment(s);
        sequence = 0; footer = null;
      }
      meta = r; return;
    }
    if (footer) throw new Error('Data after end marker');
    if (r?.type === 'end') { footer = r; return; }
    if (r?.type === 'gap' && typeof r.asset === 'string') { breakSegment(state(r.asset)); return; }
    if (r?.type !== 'book') throw new Error('Unknown capture row');
    if (!meta || typeof r.asset !== 'string' || !meta.assets?.includes(r.asset) || !Number.isFinite(r.ts) || !Number.isFinite(r.usd) || r.usd <= 0 || r.usd !== meta.usd || !quotes(r) || !Number.isSafeInteger(r.seq) || r.seq <= 0) {
      invalid++; for (const s of states.values()) breakSegment(s); return;
    }
    if (r.seq !== sequence + 1) { sequenceGaps++; for (const s of states.values()) breakSegment(s); }
    sequence = r.seq;
    const s = state(r.asset);
    if (s.last != null && r.ts < s.last) { invalid++; breakSegment(s); return; }
    s.rows++; s.first ??= r.ts; s.last = r.ts;
    firstTs ??= r.ts;
    if (r.ts >= firstTs + validationAfterMs) {
      if (!s.training) {
        // Freeze exploration results BEFORE observing validation prices. History remains strictly trailing.
        s.training = s.models.map(statsOf);
        for (const m of s.models) Object.assign(m, { pending: null, position: null, cycles: 0, attempts: 0, missed: 0, thin: 0, censored: 0, grossUsd: 0, feesUsd: 0, volumeUsd: 0, censoredEntryFeesUsd: 0 });
      }
      s.validationRows++;
    }
    observe(s, r);
  }
  function report() {
    const segments = [...completed, segmentQuality()];
    const complete = segments.every((s) => s.complete);
    const footerMatches = segments.every((s) => s.footerMatches);
    const dropped = segments.some((s) => s.dropped == null) ? null : segments.reduce((n, s) => n + s.dropped, 0);
    const usable = complete && footerMatches && segments.every((s) => s.rows > 0) && dropped === 0 && !sequenceGaps && !invalid;
    const assets = [...states].map(([asset, s]) => {
      const reverted = [...s.reverts.values()].reduce((a, b) => a + b, 0);
      let n = 0, p50 = null;
      for (const [ms, count] of [...s.reverts].sort((a, b) => a[0] - b[0])) { n += count; if (p50 == null && n >= Math.ceil(reverted / 2)) p50 = ms; }
      const attributed = s.movers.risex + s.movers.txflow;
      const hours = s.rows ? (s.last - s.first) / 3600_000 : 0;
      const simulationReady = usable && meta.version >= 2;
      const training = s.training ?? s.models.map(statsOf);
      // Conservative, predeclared eligibility: no censored exposure and at least five closed cycles.
      const selected = simulationReady && s.training ? training.filter((m) => m.closedCycles >= 5 && m.censoredCycles === 0 && !m.pendingAtEnd && m.netClosedUsd > 0)
        .sort((a, b) => b.netClosedUsd - a.netClosedUsd || a.halfBps - b.halfBps || a.latencyMs - b.latencyMs)[0] ?? null : null;
      const validation = simulationReady && s.training ? s.models.map(statsOf) : null;
      return { asset, observations: s.rows, hours, gaps: s.gaps, centerReadyObservations: s.centerReadyObservations,
        sampleStatus: hours < 48 ? 'short_sample' : 'exploratory_48h_or_more',
        observedJumps: { ...s.movers, ambiguous: s.ambiguous, risexShare: attributed ? s.movers.risex / attributed : null },
        halfReversion: { reverted, censored: s.censored + Number(Boolean(s.excursion)), medianMsRoundedUp100: p50 },
        simulationPhase: s.training ? 'validation' : 'exploration',
        simulations: simulationReady ? s.models.map(statsOf) : null,
        trainingSimulations: simulationReady ? training : null, validationSimulations: validation,
        validationObservations: s.validationRows,
        frozenSelection: selected ? { halfBps: selected.halfBps, latencyMs: selected.latencyMs } : null,
        selectedValidation: selected && validation ? validation.find((v) => v.halfBps === selected.halfBps && v.latencyMs === selected.latencyMs) : null };
    });
    return { quality: { complete, footerMatches, dropped, sequenceGaps, invalidRows: invalid, segments, usableForSimulation: Boolean(usable && meta?.version >= 2) },
      method: { windowMs, warmupMs, halfBps, latenciesMs, maxGapMs, jumpBps, returnMs, toleranceBps, maxWidthBps, feesBps,
        center: 'trailing median of past observations sampled at most once per second',
        execution: 'simultaneous taker legs on the first captured event after latency, exact common base quantity, limited to captured depth',
        validationAfterMs, validationAt: firstTs == null ? null : firstTs + validationAfterMs,
        selection: 'exploration only: >=5 closed cycles, no censored exposure or pending order, positive netClosedUsd; highest netClosedUsd, then narrower band/lower latency',
        limitations: ['Observed feed mover is not economic causality.', 'Idealized execution excludes leg risk, maker, funding and points.', 'Unclosed cycles are censored; their entry fees are separate from closed PnL.', 'Validation of a frozen selection is distinct from inspecting the entire validation grid.'] }, assets };
  }
  return { ingest, report };
}
