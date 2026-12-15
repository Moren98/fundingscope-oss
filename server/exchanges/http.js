const DEFAULT_TIMEOUT_MS = 15000;

export const HOUR_MS = 3_600_000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Run `fn` over `items` with at most `limit` concurrent calls (TxFlow needs one request per market).
export async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function toNumber(value) {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

// Collapse quoted/scaled tickers (kPEPE, 1000PEPE, PEPE_USDC_PERP) to a base symbol.
export function normalizeSymbol(raw) {
  return String(raw)
    .toUpperCase()
    .replace(/\/USDC?$|_USDC?_PERP$|USDT$|USDC$|-USDC?$|-PERP$|-USD$/, '')
    .replace(/^1000+(?=[A-Z])/, '')
    .replace(/^K(?=[A-Z]{3,}$)/, (m, offset, s) => (KILO_PREFIXED.has(s) ? '' : m));
}

const KILO_PREFIXED = new Set(['KPEPE', 'KSHIB', 'KBONK', 'KFLOKI', 'KLUNC', 'KDOGS', 'KNEIRO']);
