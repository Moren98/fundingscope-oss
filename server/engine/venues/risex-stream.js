// Libros de RISEx por WebSocket (wss://ws.rise.trade/ws, canal orderbook). Medido desde el VPS (2026-11-09): el REST
// GET /v1/orderbook a veces devuelve un libro VIEJO (el 3 % de las lecturas de SOL, de hasta 30 s) y eso crea señales de
// spread fantasma. El libro del WebSocket va ordenado por (block_number, log_index) y cada update lleva un CRC32 del libro
// completo, así que no puede ir hacia atrás sin que se note.
//  - Un snapshot por mercado al suscribir (puede llegar ANTES del ack {"type":"subscribed"}: no se descarta nada) y después
//    updates con solo los niveles que cambian; cantidad "0" = borrar el nivel. Un snapshot siempre reemplaza el libro.
//  - Un update con (block_number, log_index) no mayor que el último aplicado se ignora.
//  - Checksum (docs de RISEx, canal orderbook): sobre el libro COMPLETO tras aplicar el update; bids descendentes y asks
//    ascendentes, intercalados por índice (bid[0], ask[0], bid[1], ask[1]...; si un lado es más corto se saltan sus huecos),
//    de cada nivel precio y cantidad como entero x10^18 (sin coma decimal), unidos con ':'; CRC32-IEEE de los bytes ASCII.
//    Si no coincide: se descarta el libro de ese mercado (book() da null y quien llama lee por REST), se registra una vez
//    y se resincroniza (unsubscribe + subscribe para recibir un snapshot nuevo).
//  - A diferencia de TxFlow no hay fotos periódicas: un libro quieto sin updates sigue siendo VÁLIDO. Vale si el socket está
//    abierto, hay snapshot, no hay fallo de checksum y llegó ALGÚN mensaje (update, pong...) hace menos de maxSilenceMs.
//    Ping JSON cada 20 s (el servidor corta a los 60 s sin tráfico entrante); sin tráfico en maxSilenceMs se reconecta.
//  - Autocuración: un mercado pedido que lleva más de marketStuckMs sin libro usable con el socket abierto (y tráfico de otros mercados,
//    por eso maxSilenceMs no salta) se diagnostica en el log y fuerza la reconexión completa, como mucho una vez por marketStuckMs.
const DEFAULT_URL = 'wss://ws.rise.trade/ws';
const WEI_DECIMALS = 18;

// ---- CRC32-IEEE (polinomio 0xEDB88320), sin dependencias ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(str) {
  let c = 0xffffffff;
  for (let i = 0; i < str.length; i++) c = CRC_TABLE[(c ^ str.charCodeAt(i)) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Decimal en texto -> entero x10^18 en texto, con BigInt (sin floats; trunca más allá de 18 decimales como int(Decimal*1e18)). */
export function toWei(value) {
  const s = String(value).trim();
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === '' && !m[3])) throw new Error(`decimal inválido: ${s}`);
  const frac = (m[3] ?? '').slice(0, WEI_DECIMALS).padEnd(WEI_DECIMALS, '0');
  const n = BigInt(`${m[2] || '0'}${frac}`);
  return `${m[1] === '-' && n !== 0n ? '-' : ''}${n}`;
}

/** Checksum de un libro ya ordenado: bids y asks como [{ pw, qw }] (precio y cantidad en wei, texto). */
export function bookChecksum(bids, asks) {
  const parts = [];
  const n = Math.max(bids.length, asks.length);
  for (let i = 0; i < n; i++) {
    if (i < bids.length) parts.push(bids[i].pw, bids[i].qw);
    if (i < asks.length) parts.push(asks[i].pw, asks[i].qw);
  }
  return crc32(parts.join(':'));
}

const cmpBig = (a, b) => { const x = BigInt(a); const y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; };

export function createRisexBookStream({
  url = DEFAULT_URL, WebSocketImpl = globalThis.WebSocket, now = Date.now, log = () => {},
  pingMs = 20_000, maxSilenceMs = 45_000, maxBackoffMs = 30_000, resyncMinMs = 2000, marketStuckMs = 30_000,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  onBook = () => {},
} = {}) {
  // marketId -> { bids: Map(pw -> nivel), asks: Map, last: [block, log] | null, view: null | { bids, asks } }
  const books = new Map();
  const wanted = new Set(); // ids de mercado suscritos
  const resyncing = new Set(); // mercados con fallo de checksum esperando snapshot nuevo
  let ws = null;
  let open = false;
  let stopped = false;
  let backoff = 1000;
  let lastMsg = 0;
  let lastResync = -Infinity;
  let pinger = null;
  let reconnectTimer = null;
  let resyncTimer = null;
  const noBookSince = new Map(); // mercado pedido -> instante desde el que no tiene libro usable (se reinicia al abrir el socket y al pedirlo)
  const lastMarketMsg = new Map(); // mercado -> último mensaje de orderbook recibido de ese mercado (diagnóstico)
  let lastStuckReconnect = -Infinity;
  let stuckStreak = 0; // reconexiones forzadas seguidas sin que todos los mercados recuperen su snapshot
  const stats = { connects: 0, snapshots: 0, updates: 0, stale: 0, checksumFails: 0, bad: 0, stuckReconnects: 0, lastError: null };
  const markNoBook = (id) => { if (!noBookSince.has(id)) noBookSince.set(id, now()); };

  const send = (obj) => { try { ws?.send(JSON.stringify(obj)); } catch { /* el cierre lo gestiona onclose */ } };
  // Siempre la lista completa: si el servidor FUSIONA da snapshot solo de los nuevos, si REEMPLAZA el filtro no se pierde ninguno
  const subscribe = () => { if (wanted.size) send({ method: 'subscribe', params: { channel: 'orderbook', market_ids: [...wanted] } }); };

  const parseLevels = (rows) => {
    const out = [];
    for (const l of Array.isArray(rows) ? rows : []) {
      out.push({ pw: toWei(l.price), qw: toWei(l.quantity), px: Number(l.price), sz: Number(l.quantity) });
    }
    return out;
  };
  const sorted = (map, desc) => [...map.values()].sort((a, b) => (desc ? -1 : 1) * cmpBig(a.pw, b.pw));
  const viewOf = (st) => (st.view ??= { bids: sorted(st.bids, true), asks: sorted(st.asks, false) });
  const posBlock = (m) => {
    const b = Number(m?.block_number);
    const l = Number(m?.log_index);
    return m?.block_number != null && m?.log_index != null && Number.isFinite(b) && Number.isFinite(l) ? [b, l] : null;
  };

  function resync(id) {
    books.delete(id);
    resyncing.add(id);
    markNoBook(id);
    if (resyncTimer || !open) return; // sin socket, la reconexión ya vuelve a suscribir y trae snapshots nuevos
    const go = () => {
      resyncTimer = null;
      lastResync = now();
      // La resuscripci?n afecta al canal entero: ning?n libro anterior sigue siendo v?lido.
      for (const market of wanted) { resyncing.add(market); markNoBook(market); }
      books.clear();
      send({ method: 'unsubscribe', params: { channel: 'orderbook' } });
      subscribe();
    };
    const wait = resyncMinMs - (now() - lastResync);
    if (wait <= 0) go();
    else { resyncTimer = timers.setTimeout(go, wait); resyncTimer.unref?.(); }
  }

  function onSnapshot(m) {
    const d = m.data ?? {};
    const id = Number(m.market_id ?? d.market_id);
    if (!wanted.has(id)) return;
    const pos = posBlock(m) ?? posBlock(d);
    const prev = books.get(id)?.last;
    if (!pos) { stats.bad += 1; resync(id); return; }
    if (prev && (pos[0] < prev[0] || (pos[0] === prev[0] && pos[1] < prev[1]))) { stats.stale += 1; return; }
    const st = { bids: new Map(), asks: new Map(), last: pos, view: null, receivedAt: now(), generation: stats.snapshots + 1 };
    for (const l of parseLevels(d.bids)) if (BigInt(l.qw) > 0n) st.bids.set(l.pw, l);
    for (const l of parseLevels(d.asks)) if (BigInt(l.qw) > 0n) st.asks.set(l.pw, l);
    books.set(id, st);
    resyncing.delete(id);
    stats.snapshots += 1;
  }

  function onUpdate(m) {
    const d = m.data ?? {};
    const id = Number(m.market_id ?? d.market_id);
    const st = books.get(id);
    if (!st) return; // sin snapshot (o en resincronización): el update no sirve
    const pos = posBlock(m);
    if (!pos) { stats.bad += 1; resync(id); return; }
    if (st.last && (pos[0] < st.last[0] || (pos[0] === st.last[0] && pos[1] <= st.last[1]))) { stats.stale += 1; return; }
    if (!Number.isInteger(m.checksum) || m.checksum < 0 || m.checksum > 0xffffffff) {
      stats.bad += 1;
      resync(id);
      return;
    }
    for (const [map, rows] of [[st.bids, parseLevels(d.bids)], [st.asks, parseLevels(d.asks)]]) {
      for (const l of rows) {
        if (BigInt(l.qw) > 0n) map.set(l.pw, l);
        else map.delete(l.pw);
      }
    }
    st.last = pos;
    st.receivedAt = now();
    st.view = null;
    stats.updates += 1;
    if (m.checksum !== undefined && m.checksum !== null) {
      const v = viewOf(st);
      if (bookChecksum(v.bids, v.asks) !== Number(m.checksum)) {
        stats.checksumFails += 1;
        if (stats.checksumFails === 1) log(`[risex-ws] checksum distinto en el mercado ${id}; se descarta el libro y se resincroniza`);
        resync(id);
      }
    }
  }

  function onMessage(raw) {
    lastMsg = now();
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { stats.bad += 1; return; }
    if (m?.channel !== 'orderbook') return; // pong, ack, errores: solo cuentan como tráfico
    const mid = Number(m.market_id ?? m.data?.market_id);
    if (Number.isFinite(mid)) lastMarketMsg.set(mid, lastMsg);
    const before = stats.snapshots + stats.updates;
    try {
      if (m.type === 'snapshot' || m.method === 'snapshot') onSnapshot(m);
      else if (m.type === 'update') onUpdate(m);
    } catch { // un mensaje raro no tumba nada: ese mercado se resincroniza
      stats.bad += 1;
      const id = Number(m.market_id ?? m.data?.market_id);
      if (wanted.has(id)) resync(id);
    }
    const id = Number(m.market_id ?? m.data?.market_id);
    if (stats.snapshots + stats.updates > before && usable(id)) {
      noBookSince.delete(id);
      try { onBook(id); } catch { /* consumers cannot invalidate a valid book */ }
    }
  }

  function cleanup() {
    open = false;
    if (pinger) timers.clearInterval(pinger);
    pinger = null;
    if (resyncTimer) timers.clearTimeout(resyncTimer);
    resyncTimer = null;
    books.clear(); // un libro de antes de un corte no vale: hasta el snapshot nuevo, REST
    resyncing.clear();
    lastMarketMsg.clear();
    for (const id of wanted) markNoBook(id);
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const wait = backoff;
    backoff = Math.min(maxBackoffMs, backoff * 2);
    reconnectTimer = timers.setTimeout(() => { reconnectTimer = null; connect(); }, wait);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (stopped || ws || !WebSocketImpl) return;
    let sock;
    try {
      sock = new WebSocketImpl(url);
    } catch (e) {
      stats.lastError = String(e?.message ?? e);
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      open = true;
      stats.connects += 1;
      backoff = 1000;
      lastMsg = now();
      for (const id of wanted) noBookSince.set(id, lastMsg); // margen completo de marketStuckMs desde la apertura
      log(`[risex-ws] conectado; libros de ${[...wanted].join(', ') || '—'}`);
      subscribe();
      pinger = timers.setInterval(() => {
        if (ws !== sock) return;
        if (now() - lastMsg > maxSilenceMs) { // conectado pero mudo (ni pong): se fuerza la reconexión
          log('[risex-ws] sin tráfico; se reconecta');
          try { sock.close(); } catch { /* */ }
          drop(sock);
          return;
        }
        if (checkStuck(sock)) return;
        send({ method: 'ping' });
      }, Math.min(pingMs, maxSilenceMs / 2));
      pinger.unref?.();
    };
    sock.onmessage = (ev) => { if (ws === sock) onMessage(ev?.data); };
    sock.onerror = (ev) => { stats.lastError = String(ev?.message ?? 'error'); };
    sock.onclose = () => { if (ws === sock) drop(sock); };
  }

  // Mercado pedido sin libro usable más de marketStuckMs con el socket abierto: diagnóstico y reconexión completa (misma vía que «sin tráfico»).
  function checkStuck(sock) {
    const t = now();
    let stuck = null;
    for (const id of wanted) {
      if (usable(id)) { noBookSince.delete(id); continue; }
      markNoBook(id);
      // Solo cuenta el mercado SIN snapshot (o en resincronización). Uno con libro pero no usable (un lado vacío o cruzado: mercado
      // cerrado en fin de semana) no se arregla reconectando, y reconectar cada 30 s dejaría a los demás pares sin libro a ratos.
      if (stuck === null && !books.has(id) && t - noBookSince.get(id) > marketStuckMs) stuck = id;
    }
    if (stuck === null) { stuckStreak = 0; return false; }
    // si reconectar no lo cura, se espacia: 30 s, 1 min, 2 min... hasta 16 min entre intentos
    if (t - lastStuckReconnect < marketStuckMs * 2 ** Math.min(stuckStreak, 5)) return false;
    stuckStreak += 1;
    lastStuckReconnect = t;
    stats.stuckReconnects += 1;
    const lm = lastMarketMsg.get(stuck);
    log(`[risex-ws] mercado ${stuck} sin libro usable desde hace ${Math.round((t - noBookSince.get(stuck)) / 1000)} s con el socket abierto; se reconecta (resyncing=${resyncing.has(stuck)}, libro=${books.has(stuck)}, último mensaje del mercado hace ${lm == null ? 'nunca' : `${Math.round((t - lm) / 1000)} s`}, stats=${JSON.stringify(statsNow())})`);
    try { sock.close(); } catch { /* */ }
    drop(sock);
    return true;
  }

  function drop(sock) {
    if (ws !== sock) return;
    ws = null;
    cleanup();
    scheduleReconnect();
  }

  function usable(id) {
    const st = books.get(id);
    if (!open || !st || resyncing.has(id) || now() - lastMsg > maxSilenceMs) return null;
    const { bids, asks } = viewOf(st);
    if (!bids.length || !asks.length) return null;
    const b = bids[0];
    const a = asks[0];
    if (!(b.px > 0) || !(a.px > b.px) || !(b.sz > 0) || !(a.sz > 0)) return null;
    for (const l of bids) if (!Number.isFinite(l.px) || !Number.isFinite(l.sz) || !(l.px > 0) || !(l.sz > 0)) return null;
    for (const l of asks) if (!Number.isFinite(l.px) || !Number.isFinite(l.sz) || !(l.px > 0) || !(l.sz > 0)) return null;
    const side = (rows) => rows.map((l) => ({ px: l.px, sz: l.sz }));
    return { bid: b.px, ask: a.px, bidSz: b.sz, askSz: a.sz, levels: { bids: side(bids), asks: side(asks) }, ts: now(), receivedAt: st.receivedAt, generation: st.generation, block: st.last ? { number: st.last[0], log: st.last[1] } : null };
  }

  function statsNow() {
    const ready = [...wanted].filter((i) => usable(i));
    const noBook = {}; // mercado -> instante (ms epoch) desde el que no hay libro usable
    for (const id of wanted) if (!ready.includes(id)) noBook[id] = noBookSince.get(id) ?? now();
    return { ...stats, open, markets: [...wanted], ready, noBookSince: noBook };
  }

  return {
    /** Libro actual de ese mercado de RISEx si el stream es de fiar, o null (entonces se lee por REST). */
    book(marketId) {
      const id = Number(marketId);
      if (!wanted.has(id)) {
        wanted.add(id);
        noBookSince.set(id, now()); // el margen cuenta desde que se pidió
        if (open) subscribe();
        else connect();
      }
      return usable(id);
    },
    stats: statsNow,
    stop() {
      stopped = true;
      if (reconnectTimer) timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const sock = ws;
      ws = null;
      cleanup();
      try { sock?.close(); } catch { /* */ }
    },
  };
}
