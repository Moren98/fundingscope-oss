const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export const fmtUsd = (n) => (Math.abs(n) >= 1000 ? usd0 : usd2).format(n || 0);
export const fmtInt = (n) => int.format(n || 0);
export const fmtPct = (n, signed = false) =>
  n == null ? '—' : `${signed && n > 0 ? '+' : ''}${n.toFixed(2)}%`;

export function fmtPrice(n) {
  if (n == null) return '—';
  const digits = n >= 1000 ? 1 : n >= 1 ? 4 : 6;
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export const fmtInterval = (ms) => (ms ? `${ms / 3_600_000}h` : '—');

export function timeAgo(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** Tagged template that escapes interpolations unless wrapped with raw(). */
export function html(strings, ...values) {
  return strings.reduce((out, str, i) => {
    if (i === 0) return str;
    const v = values[i - 1];
    const rendered = Array.isArray(v) ? v.map(unwrap).join('') : unwrap(v);
    return out + rendered + str;
  }, '');
}

const RAW = Symbol('raw');
export const raw = (s) => ({ [RAW]: s });
const unwrap = (v) => (v && typeof v === 'object' && RAW in v ? v[RAW] : esc(v));
