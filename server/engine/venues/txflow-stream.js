// Libros de TxFlow por WebSocket (wss://rpc.txflow.com/ws, canal l2Book). La documentación de TxFlow recomienda el
// stream en vez de sondear /info, y medido desde el VPS (2026-11-09) llega un libro completo cada ~0,45 s por activo
// (p90 0,9 s) frente a uno cada 1-2 s por REST, sin gastar la cola de 4 peticiones/s que comparten órdenes y lecturas.
//  - book(index) devuelve el último libro recibido si tiene como mucho maxAgeMs (hora de RECEPCIÓN local); si no, null y
//    quien llama lee por REST. Así un stream caído o callado nunca da un precio viejo: solo vuelve el sondeo de antes.
//  - Suscribe cada activo la primera vez que se pide. Cada push es una foto completa ([bids, asks], mejor primero).
//  - Ping cada 10 s (sin tráfico propio el servidor corta a los ~16 s); sin pushes en silenceMs se reconecta; tras un
//    cierre, reconexión con espera creciente (hasta 30 s).
const DEFAULT_URL = 'wss://rpc.txflow.com/ws';

export function createTxflowBookStream({
  url = DEFAULT_URL, WebSocketImpl = globalThis.WebSocket, now = Date.now, log = () => {},
  maxAgeMs = 2000, pingMs = 10_000, silenceMs = 8000, maxBackoffMs = 30_000,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  onBook = () => {},
} = {}) {
  const books = new Map(); // index (number) -> { bid, ask, bidSz, askSz, levels, ts, time }
  const wanted = new Set(); // índices suscritos
  let ws = null;
  let open = false;
  let stopped = false;
  let backoff = 1000;
  let lastMsg = 0;
  let pinger = null;
  let reconnectTimer = null;
  const stats = { connects: 0, pushes: 0, bad: 0, stale: 0, lastError: null };

  const send = (obj) => { try { ws?.send(JSON.stringify(obj)); } catch { /* el cierre lo gestiona onclose */ } };
  const subscribe = (index) => send({ method: 'subscribe', type: 'l2Book', subscription: { type: 'l2Book', coin: String(index) } });
  const side = (rows) => (Array.isArray(rows) ? rows.map((l) => ({ px: Number(l.px), sz: Number(l.sz) })) : []);

  function onMessage(raw) {
    lastMsg = now();
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : String(raw)); } catch { stats.bad += 1; return; }
    if (m?.channel !== 'l2Book' || !m.data) return;
    const d = m.data;
    const index = Number(d.id);
    const [bids, asks] = Array.isArray(d.levels) ? d.levels : [];
    const b = side(bids);
    const a = side(asks);
    // solo un libro sano: los dos lados, precios positivos y sin cruzar
    if (!wanted.has(index) || !b.length || !a.length || !(b[0].px > 0) || !(a[0].px > b[0].px) || !(b[0].sz > 0) || !(a[0].sz > 0)) { stats.bad += 1; return; }
    const previous = books.get(index);
    if (previous?.time && Number(d.time) > 0 && Number(d.time) < previous.time) { stats.stale++; return; }
    stats.pushes += 1;
    books.set(index, { bid: b[0].px, ask: a[0].px, bidSz: b[0].sz, askSz: a[0].sz, levels: { bids: b, asks: a }, ts: now(), time: Number(d.time) || null, generation: stats.connects });
    try { onBook(index); } catch { /* consumers cannot invalidate a valid book */ }
  }

  function cleanup() {
    open = false;
    if (pinger) timers.clearInterval(pinger);
    pinger = null;
    books.clear(); // un libro de antes de un corte no vale: hasta el primer push nuevo, REST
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
      log(`[txflow-ws] conectado; libros de ${[...wanted].join(', ') || '—'}`);
      for (const i of wanted) subscribe(i);
      pinger = timers.setInterval(() => {
        if (ws !== sock) return;
        if (now() - lastMsg > silenceMs) { // conectado pero callado: se fuerza la reconexión
          log('[txflow-ws] sin datos; se reconecta');
          try { sock.close(); } catch { /* */ }
          drop(sock);
          return;
        }
        send({ method: 'ping' });
      }, Math.min(pingMs, silenceMs / 2));
      pinger.unref?.();
    };
    sock.onmessage = (ev) => { if (ws === sock) onMessage(ev?.data); };
    sock.onerror = (ev) => { stats.lastError = String(ev?.message ?? 'error'); };
    sock.onclose = () => { if (ws === sock) drop(sock); };
  }

  function drop(sock) {
    if (ws !== sock) return;
    ws = null;
    cleanup();
    scheduleReconnect();
  }

  return {
    /** Último libro de ese índice de TxFlow si es reciente, o null (entonces se lee por REST). */
    book(index) {
      const i = Number(index);
      if (!wanted.has(i)) {
        wanted.add(i);
        if (open) subscribe(i);
        else connect();
      }
      const b = books.get(i);
      return b && now() - b.ts <= maxAgeMs ? b : null;
    },
    stats: () => ({ ...stats, open, assets: [...wanted], fresh: [...books.entries()].filter(([, b]) => now() - b.ts <= maxAgeMs).map(([i]) => i) }),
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
