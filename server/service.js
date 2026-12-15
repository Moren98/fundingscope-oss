import { EXCHANGES } from './exchanges/index.js';
import { indexBySymbol, buildRows, sortRows } from './aggregator.js';
import { TIMEFRAMES } from './history.js';

const REFRESH_MS = 30_000;
const SNAPSHOT_EVERY_MS = 15 * 60_000;

export function createFundingService(history, logger = console) {
  let state = { updatedAt: null, quotes: new Map(), status: {} };
  const venueCache = new Map(); // id -> { rows, at } last successful fetch, for throttled/stale reuse

  async function refresh() {
    const now0 = Date.now();
    // Venues with a refreshMs are polled on their own slower cadence; between polls we reuse last-good rows.
    const due = EXCHANGES.map((ex) => {
      const cached = venueCache.get(ex.id);
      const fresh = ex.refreshMs && cached && now0 - cached.at < ex.refreshMs;
      return fresh ? Promise.resolve(cached.rows) : ex.fetch();
    });
    const results = await Promise.allSettled(due);
    const ratesByExchange = {};
    const status = {};
    results.forEach((result, i) => {
      const { id } = EXCHANGES[i];
      if (result.status === 'fulfilled') {
        ratesByExchange[id] = result.value;
        venueCache.set(id, { rows: result.value, at: Date.now() });
        status[id] = { ok: true, markets: result.value.length };
      } else {
        logger.error(`[funding] ${id} failed: ${result.reason?.message ?? result.reason}`);
        const previous = state.status[id];
        status[id] = { ok: false, error: 'Exchange temporarily unavailable', stale: Boolean(previous?.ok) };
      }
    });
    const quotes = mergeWithStale(indexBySymbol(ratesByExchange), state.quotes, status);
    const now = Date.now();
    state = { updatedAt: new Date(now).toISOString(), quotes, status };
    if (now - history.lastRecordedAt() >= SNAPSHOT_EVERY_MS) {
      await history.record(now, liveSnapshot(quotes).apr).catch((err) =>
        logger.error(`[history] write failed: ${err.message}`));
    }
  }

  function start() {
    const tick = () => refresh().catch((err) => logger.error(`[funding] refresh failed: ${err.message}`));
    const ready = tick();
    setInterval(tick, REFRESH_MS).unref();
    return ready;
  }

  function query({ timeframe = 'live', sortBy = 'apr', sortOrder = 'desc' }) {
    const now = Date.now();
    const live = liveSnapshot(state.quotes);
    const windowMs = TIMEFRAMES[timeframe];
    const { aprBySymbol, samples, coverageMs } = windowMs
      ? history.average(windowMs, now, { t: now, apr: live.apr })
      : { aprBySymbol: live.bySymbol, samples: 1, coverageMs: 0 };
    const rows = sortRows(buildRows(aprBySymbol, state.quotes), sortBy, sortOrder);
    return {
      timeframe: windowMs ? timeframe : 'live',
      updatedAt: state.updatedAt,
      samples,
      coverageHours: Math.round((coverageMs / 3_600_000) * 10) / 10,
      exchanges: EXCHANGES.map(({ id, name, kind }) => ({ id, name, kind, ...state.status[id] })),
      items: rows,
    };
  }

  return { start, query, refresh };
}

// Keep the last good quotes of a venue that failed this round so one outage doesn't blank its column.
function mergeWithStale(fresh, previous, status) {
  const merged = new Map([...fresh].map(([s, q]) => [s, new Map(q)]));
  for (const [symbol, quotes] of previous) {
    for (const [exchange, quote] of quotes) {
      if (status[exchange]?.ok) continue;
      const target = merged.get(symbol) ?? new Map();
      if (!target.has(exchange)) target.set(exchange, quote);
      merged.set(symbol, target);
    }
  }
  return merged;
}

function liveSnapshot(quotes) {
  const apr = {};
  const bySymbol = new Map();
  for (const [symbol, byExchange] of quotes) {
    const row = {};
    for (const [exchange, q] of byExchange) {
      row[exchange] = q.apr;
      apr[exchange] = { ...(apr[exchange] ?? {}), [symbol]: Math.round(q.apr * 100) / 100 };
    }
    bySymbol.set(symbol, row);
  }
  return { apr, bySymbol };
}
