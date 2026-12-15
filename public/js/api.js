export async function getFundingExplorer(timeframe = 'live') {
  const res = await fetch(`/api/v1/funding-explorer?timeframe=${encodeURIComponent(timeframe)}`);
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    throw new Error(body?.error ?? `Request failed (${res.status})`);
  }
  return body.data;
}

export const store = {
  get(key, fallback) {
    try {
      const value = localStorage.getItem(`fscope:${key}`);
      return value == null ? fallback : JSON.parse(value);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`fscope:${key}`, JSON.stringify(value));
    } catch {
      // Storage may be blocked (private mode); preferences just won't persist.
    }
  },
};
