import { readFile, writeFile, rename } from 'node:fs/promises';

const RETENTION_MS = 7 * 24 * 3_600_000;

export const TIMEFRAMES = { '8h': 8 * 3_600_000, '24h': 24 * 3_600_000, '7d': RETENTION_MS };

/** Snapshot: { t, apr: { [exchange]: { [symbol]: number } } } */
export function createHistory(filePath) {
  let snapshots = [];

  async function load() {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8'));
      snapshots = Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[history] could not read ${filePath}: ${err.message}`);
      snapshots = [];
    }
  }

  async function persist() {
    const tmp = `${filePath}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshots));
    await rename(tmp, filePath);
  }

  async function record(t, aprByExchange) {
    const cutoff = t - RETENTION_MS;
    snapshots = [...snapshots.filter((s) => s.t >= cutoff), { t, apr: aprByExchange }];
    await persist();
  }

  function lastRecordedAt() {
    return snapshots.at(-1)?.t ?? 0;
  }

  /** Average APR per symbol/exchange over the window, merged with the live sample. */
  function average(windowMs, now, liveSnapshot) {
    const window = [...snapshots.filter((s) => s.t >= now - windowMs), liveSnapshot];
    const sums = new Map();
    for (const snap of window) {
      for (const [exchange, bySymbol] of Object.entries(snap.apr)) {
        for (const [symbol, apr] of Object.entries(bySymbol)) {
          const key = `${symbol}\u0000${exchange}`;
          const acc = sums.get(key) ?? { sum: 0, n: 0 };
          sums.set(key, { sum: acc.sum + apr, n: acc.n + 1 });
        }
      }
    }
    const result = new Map();
    for (const [key, { sum, n }] of sums) {
      const [symbol, exchange] = key.split('\u0000');
      result.set(symbol, { ...(result.get(symbol) ?? {}), [exchange]: sum / n });
    }
    const coverageMs = window.length > 1 ? now - window[0].t : 0;
    return { aprBySymbol: result, samples: window.length, coverageMs };
  }

  return { load, record, average, lastRecordedAt };
}
