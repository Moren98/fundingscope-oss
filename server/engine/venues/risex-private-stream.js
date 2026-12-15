// Private account state. A disconnected generation is never reused after reconnect.
import { Wallet } from 'ethers';
import { RISEX_REST } from '../../execution/config.js';

export const REGISTER_V2_TYPES = { RegisterV2: [
  { name: 'signer', type: 'address' }, { name: 'message', type: 'string' }, { name: 'nonce', type: 'uint256' },
] };

export async function risexSocketAuth({ account, signerKey, rest = RISEX_REST, fetchImpl = fetch }) {
  const get = async (path) => {
    const res = await fetchImpl(`${rest.replace(/\/$/, '')}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error('RISEx WebSocket authentication request failed');
    const body = await res.json();
    return body.data ?? body;
  };
  const domainRow = await get('/v1/auth/eip712-domain');
  const row = await get(`/v1/auth/nonce?account=${encodeURIComponent(account)}`);
  if (typeof row.nonce !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(row.nonce)) throw new Error('Invalid RISEx authentication nonce');
  const nonce = `0x${row.nonce.replace(/^0x/, '')}`;
  const wallet = new Wallet(signerKey);
  const message = 'sign in with RISEx';
  const domain = { name: domainRow.name, version: domainRow.version, chainId: BigInt(domainRow.chain_id), verifyingContract: domainRow.verifying_contract };
  const signature = await wallet.signTypedData(domain, REGISTER_V2_TYPES, { signer: wallet.address, message, nonce });
  return { method: 'auth_v2', params: { account, signer: wallet.address, message, nonce, signature } };
}

export function createRisexPrivateStream({
  account, signerKey, rest = RISEX_REST, fetchImpl = fetch,
  url = 'wss://ws.rise.trade/ws', WebSocketImpl = globalThis.WebSocket,
  now = Date.now, log = () => {}, authenticate = risexSocketAuth,
  silenceMs = 45_000, pingMs = 20_000, handshakeMs = 15_000, maxBackoffMs = 30_000,
  retentionMs = 10 * 60_000, maxFills = 10_000,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
} = {}) {
  let socket = null, stopped = false, retry = null, pulse = null, backoff = 1000;
  let authenticated = false, snapshot = false, lastMsg = 0, fillsSince = null, openedAt = 0;
  const positions = new Map(), ordering = new Map(), fills = new Map();
  const waiters = new Set();
  const wake = () => { for (const done of [...waiters]) done(); };
  const counters = { connects: 0, snapshots: 0, updates: 0, fills: 0, duplicates: 0, stale: 0, errors: 0 };
  const healthy = () => socket && authenticated && now() - lastMsg <= silenceMs;
  const clearState = () => {
    authenticated = false; snapshot = false; fillsSince = null;
    positions.clear(); ordering.clear(); fills.clear();
    wake();
  };
  const send = (frame) => socket.send(JSON.stringify(frame));
  function drop(sock) {
    if (socket !== sock) return;
    socket = null;
    clearState();
    if (pulse != null) timers.clearInterval(pulse);
    pulse = null;
    try { sock.close(); } catch { /* already closed */ }
    if (!stopped && retry == null) {
      retry = timers.setTimeout(() => { retry = null; connect(); }, backoff);
      retry.unref?.();
      backoff = Math.min(maxBackoffMs, backoff * 2);
    }
  }
  const fail = (sock) => {
    counters.errors++;
    // Never log authentication frames, server echoes, or exceptions containing credentials.
    log('[risex-private-ws] sesión no disponible; se usa REST y se reconecta');
    drop(sock);
  };
  const positionRow = (p) => {
    if (String(p.account ?? '').toLowerCase() !== account.toLowerCase()) throw new Error('Foreign account');
    const id = Number(p.market_id), qty = Number(p.size);
    if (!Number.isSafeInteger(id) || id <= 0 || p.size == null || p.size === '' || !Number.isFinite(qty)) throw new Error('Invalid position');
    return [id, qty]; // Signed size is authoritative, including zero on a close.
  };
  const position = (m) => {
    if (!Array.isArray(m.data)) throw new Error('Invalid positions payload');
    const rows = m.data.map(positionRow); // validate the entire message before changing state
    if (m.type === 'snapshot') {
      if (snapshot) throw new Error('Unexpected second snapshot');
      positions.clear(); ordering.clear();
      for (const [id, qty] of rows) positions.set(id, qty);
      snapshot = true; counters.snapshots++;
    } else if (m.type === 'update') {
      if (!snapshot) throw new Error('Update before snapshot');
      const block = Number(m.block_number), index = Number(m.log_index);
      if (m.block_number == null || m.log_index == null || !Number.isSafeInteger(block) || block < 0 || !Number.isSafeInteger(index) || index < 0) throw new Error('Invalid ordering');
      for (const [id, qty] of rows) {
        const prev = ordering.get(id);
        if (prev && (block < prev[0] || (block === prev[0] && index <= prev[1]))) { counters.stale++; continue; }
        positions.set(id, qty); ordering.set(id, [block, index]); counters.updates++;
      }
    }
    wake();
  };
  function prune() {
    const cutoff = now() - retentionMs;
    for (const [key, f] of fills) if (f.receivedAt < cutoff) fills.delete(key);
    if (fillsSince != null) fillsSince = Math.max(fillsSince, cutoff);
    while (fills.size > maxFills) {
      const key = fills.keys().next().value;
      if (fillsSince != null) fillsSince = Math.max(fillsSince, fills.get(key).receivedAt + 1);
      fills.delete(key);
    }
  }
  function fill(m) {
    const f = m.data;
    const market = Number(f?.market_id), size = Number(f?.size), price = Number(f?.price);
    if (!f?.id || !Number.isSafeInteger(market) || market <= 0 || !Number.isFinite(size) || size <= 0 || !Number.isFinite(price) || price <= 0 || !['BUY', 'SELL'].includes(f.side)) throw new Error('Invalid fill');
    const key = `${market}:${f.order_id}:${f.id}`;
    if (fills.has(key)) { counters.duplicates++; return; }
    fills.set(key, { ...f, receivedAt: now() }); counters.fills++;
    prune();
    wake();
  }
  function message(sock, raw) {
    if (socket !== sock) return;
    try {
      const m = JSON.parse(String(raw));
      if (m.status === 'error' || m.type === 'error') throw new Error('Server error');
      lastMsg = now();
      if (m.method === 'auth_v2' || m.method === 'auth') {
        if (m.status !== 'success' || authenticated) throw new Error('Authentication rejected');
        authenticated = true;
        backoff = 1000;
        send({ method: 'subscribe', params: { channel: 'positions' } });
        send({ method: 'subscribe', params: { channel: 'fills' } });
      } else if (authenticated && m.channel === 'positions' && ['snapshot', 'update'].includes(m.type)) position(m);
      else if (authenticated && m.channel === 'fills') {
        if ((m.type === 'subscribed' || m.method === 'subscribe') && ['success', 'ok'].includes(m.status)) fillsSince = now();
        else if (m.type === 'update') fill(m);
      }
      if (m.method === 'ping' || m.type === 'ping') send({ method: 'pong' });
    } catch { fail(sock); }
  }
  function connect() {
    if (stopped || socket || !WebSocketImpl) return;
    let sock;
    try { sock = new WebSocketImpl(url); } catch {
      // Use the same retry path even when construction fails.
      sock = { close() {} }; socket = sock; fail(sock); return;
    }
    socket = sock; openedAt = now(); lastMsg = now();
    pulse = timers.setInterval(() => {
      if (socket !== sock) return;
      if (((!snapshot || fillsSince == null) && now() - openedAt > handshakeMs) || now() - lastMsg > silenceMs) return fail(sock);
      if (authenticated) { try { send({ method: 'ping' }); } catch { fail(sock); } }
    }, Math.min(pingMs, handshakeMs / 2, silenceMs / 2));
    pulse.unref?.();
    sock.onopen = async () => {
      counters.connects++;
      try {
        const frame = await authenticate({ account, signerKey, rest, fetchImpl });
        if (socket === sock && !stopped) send(frame);
      } catch { if (socket === sock) fail(sock); }
    };
    sock.onmessage = (ev) => message(sock, ev.data);
    sock.onclose = () => drop(sock);
    sock.onerror = () => { if (socket === sock) fail(sock); };
  }
  return {
    start: connect,
    waitForChange(ms) {
      if (!healthy()) return new Promise((resolve) => timers.setTimeout(resolve, ms));
      return new Promise((resolve) => {
        const done = () => { timers.clearTimeout(timer); waiters.delete(done); resolve(); };
        const timer = timers.setTimeout(done, ms);
        waiters.add(done);
      });
    },
    positions() { return healthy() && snapshot ? new Map(positions) : null; },
    orderFills(marketId, cloid, sinceTs) {
      prune();
      // A cache with a gap cannot prove absence/completeness. The caller must use REST.
      if (!healthy() || fillsSince == null || sinceTs == null || sinceTs <= fillsSince) return null;
      const rows = [...fills.values()].filter((f) => Number(f.market_id) === Number(marketId) && String(f.client_order_id ?? '') === String(cloid));
      return { qty: rows.reduce((n, f) => n + Number(f.size), 0), trades: rows.length };
    },
    stats: () => ({ ...counters, authenticated: Boolean(healthy()), positionsReady: Boolean(healthy() && snapshot), fillsSince }),
    stop() {
      stopped = true;
      if (retry != null) timers.clearTimeout(retry);
      retry = null;
      if (socket) drop(socket);
      else clearState();
    },
  };
}
