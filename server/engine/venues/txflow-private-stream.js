// Canales privados de TxFlow por WebSocket (wss://rpc.txflow.com/ws: orderUpdates y positionUpdates), SOLO EN SOMBRA.
// Sirve para comprobar con órdenes reales cuándo y cuánto ejecutó cada orden según el WebSocket, frente a la lectura de
// posiciones por REST que hace hoy el ejecutor. Nada de lo que guarda cambia una decisión del motor.
//  - Sin autenticación: los canales privados llevan la dirección de la CUENTA (no la del agente) en `user`.
//  - El tipo de la suscripción va también en el nivel superior o el servidor la descarta en silencio; /ws no la confirma,
//    así que tras reconectar se vuelve a suscribir.
//  - Ping cada 10 s (sin tráfico propio el servidor corta a los ~16 s); tras un cierre, reconexión con espera creciente (1-30 s).
//  - Parser TOLERANTE: no se conoce el envoltorio exacto de orderUpdates, así que se buscan en cada mensaje (profundidad
//    acotada) los objetos con `cloid` (cadena). `status` y `statusTimestamp` se leen del propio objeto o, si no están, de su
//    contenedor inmediato (caso `{ order: {…}, status, statusTimestamp }`).
//  - Memoria acotada: como mucho MAX_ORDERS cloids y MAX_AGE_MS.
const DEFAULT_URL = 'wss://rpc.txflow.com/ws';
const CHANNELS = ['orderUpdates', 'positionUpdates'];
const TERMINAL = new Set(['Filled', 'PartialCanceled', 'Canceled', 'Rejected']);
const MAX_DEPTH = 6;
const MAX_ORDERS = 2000;
const MAX_AGE_MS = 30 * 60_000;
const SAMPLES_PER_CHANNEL = 8;
const MAX_SAMPLE_CHANNELS = 10;
const SAMPLE_CHARS = 1500;

// nunca llega al log una dirección ni una clave: 0x + 6 o más hex
export const maskHex = (s) => String(s).replace(/0x[0-9a-fA-F]{6,}/g, '0x…');

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return null;
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function createTxflowPrivateStream({
  account, url = DEFAULT_URL, WebSocketImpl = globalThis.WebSocket, now = Date.now, log = () => {},
  pingMs = 10_000, maxBackoffMs = 30_000, maxOrders = MAX_ORDERS, maxAgeMs = MAX_AGE_MS,
  timers = { setTimeout, clearTimeout, setInterval, clearInterval },
} = {}) {
  const orders = new Map(); // cloid -> registro (el orden de inserción es el de firstAt)
  const waiters = new Map(); // cloid -> Set de funciones que despiertan a quien espera ese cloid (waitForOrder)
  const sampled = new Map(); // canal -> muestras ya logueadas (desde el arranque del proceso, no por conexión)
  let ws = null;
  let open = false;
  let started = false;
  let stopped = false;
  let backoff = 1000;
  let pinger = null;
  let reconnectTimer = null;
  let loggedConnect = false;
  let lastAlive = 0; // último mensaje del servidor (PONG incluido): sin ninguno en 3 pings la conexión se da por muerta
  const stats = { connects: 0, messages: 0, orderEvents: 0, unparsed: 0, lastError: null };

  const send = (obj) => { try { ws?.send(JSON.stringify(obj)); } catch { /* el cierre lo gestiona onclose */ } };
  const subscribe = () => {
    for (const type of CHANNELS) send({ method: 'subscribe', type, subscription: { type, user: account } });
  };

  function prune() {
    const t = now();
    for (const [cloid, r] of orders) {
      if (orders.size > maxOrders || t - r.firstAt > maxAgeMs) orders.delete(cloid);
      else break; // el resto es más reciente
    }
  }

  function ingest(o, parent) {
    const t = now();
    const status = typeof o.status === 'string' ? o.status : (typeof parent?.status === 'string' ? parent.status : null);
    const statusTimestamp = num(o.statusTimestamp) ?? num(parent?.statusTimestamp);
    const prev = orders.get(o.cloid);
    stats.orderEvents += 1;
    // un mensaje atrasado (statusTimestamp anterior al ya guardado) no pisa el último estado
    if (prev && statusTimestamp !== null && prev.statusTimestamp !== null && statusTimestamp < prev.statusTimestamp) return;
    const origSz = num(o.origSz) ?? prev?.origSz ?? null;
    const sz = num(o.sz);
    const rec = {
      firstAt: prev?.firstAt ?? t,
      status,
      origSz,
      sz,
      avgFillPrice: num(o.avgFillPrice) ?? prev?.avgFillPrice ?? null,
      statusTimestamp,
      at: t,
      terminalAt: prev?.terminalAt ?? null,
      filled: origSz !== null && sz !== null ? origSz - sz : null,
    };
    if (rec.terminalAt === null && TERMINAL.has(status)) rec.terminalAt = t;
    if (prev) orders.set(o.cloid, rec); // conserva su posición (la de firstAt)
    else { orders.set(o.cloid, rec); prune(); }
  }

  // despierta a quien espera ese cloid (o a todos, sin cloid: conexión caída o parada)
  function wake(cloid) {
    if (cloid === undefined) { for (const set of [...waiters.values()]) for (const fn of [...set]) fn(); return; }
    const set = waiters.get(cloid);
    if (set) for (const fn of [...set]) fn();
  }

  function walk(v, depth, parent) {
    if (depth > MAX_DEPTH || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1, parent); return; }
    if (typeof v.cloid === 'string') { ingest(v, parent); wake(v.cloid); return; }
    for (const k of Object.keys(v)) walk(v[k], depth + 1, v);
  }

  function sample(raw, m) {
    const channel = typeof m?.channel === 'string' ? m.channel : (typeof m?.type === 'string' ? m.type : 'desconocido');
    if (!sampled.has(channel) && sampled.size >= MAX_SAMPLE_CHANNELS) return;
    const n = sampled.get(channel) ?? 0;
    if (n >= SAMPLES_PER_CHANNEL) return;
    sampled.set(channel, n + 1);
    log(`[txflow-private-ws] muestra ${maskHex(channel)}: ${maskHex(raw).slice(0, SAMPLE_CHARS)}`);
  }

  function onMessage(data) {
    try {
      const raw = typeof data === 'string' ? data : String(data);
      let m;
      try { m = JSON.parse(raw); } catch { stats.unparsed += 1; return; }
      if (m === null || typeof m !== 'object') { stats.unparsed += 1; return; }
      lastAlive = now();
      if (isObj(m) && String(m.method ?? '').toUpperCase() === 'PONG') return; // ni cuenta ni se loguea
      stats.messages += 1;
      sample(raw, m);
      walk(m, 0, null);
    } catch (e) {
      stats.unparsed += 1;
      stats.lastError = String(e?.message ?? e);
    }
  }

  function cleanup() {
    open = false;
    if (pinger) timers.clearInterval(pinger);
    pinger = null;
    wake(); // quien espera un estado no se queda esperando a una conexión muerta: cae a REST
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
      if (!loggedConnect) { loggedConnect = true; log('[txflow-private-ws] conectado; orderUpdates y positionUpdates'); }
      subscribe();
      lastAlive = now();
      pinger = timers.setInterval(() => {
        if (ws !== sock) return;
        // conexión medio abierta (sin cierre y sin PONG): en sombra pasaría por «sin dato» sin que nadie lo vea; se tira y se reconecta
        if (now() - lastAlive > pingMs * 3 + 1000) { try { sock.close(); } catch { /* */ } drop(sock); return; }
        send({ method: 'ping' });
      }, pingMs);
      pinger.unref?.();
    };
    sock.onmessage = (ev) => { if (ws === sock) onMessage(ev?.data); };
    sock.onerror = (ev) => { stats.lastError = maskHex(ev?.message ?? 'error'); };
    sock.onclose = () => { if (ws === sock) drop(sock); };
  }

  function drop(sock) {
    if (ws !== sock) return;
    const wasOpen = open;
    ws = null;
    cleanup();
    if (wasOpen) log('[txflow-private-ws] conexión caída; se reconecta');
    scheduleReconnect();
  }

  return {
    start() {
      if (started) return;
      started = true;
      connect();
    },
    stop() {
      stopped = true;
      if (reconnectTimer) timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const sock = ws;
      ws = null;
      cleanup();
      try { sock?.close(); } catch { /* */ }
    },
    stats: () => ({ ...stats, open, orders: orders.size, samples: Object.fromEntries(sampled) }),
    /** Copia de lo guardado para ese cloid, o null. */
    orderSeen(cloid) {
      const r = orders.get(cloid);
      if (!r || now() - r.firstAt > maxAgeMs) return null;
      return { ...r };
    },
    /**
     * Espera, SIN sondear, al siguiente mensaje de ese cloid. Se resuelve con lo guardado (orderSeen) en cuanto llega uno, o con
     * lo que haya (posiblemente null) al vencer `ms`. Con el stream caído se resuelve ya: el que llama decide si cae a REST.
     */
    waitForOrder(cloid, ms) {
      return new Promise((resolve) => {
        if (!open || !(ms > 0)) { resolve(this.orderSeen(cloid)); return; }
        let timer = null;
        const done = () => {
          if (timer) timers.clearTimeout(timer);
          const set = waiters.get(cloid);
          if (set) { set.delete(done); if (set.size === 0) waiters.delete(cloid); }
          resolve(this.orderSeen(cloid));
        };
        if (!waiters.has(cloid)) waiters.set(cloid, new Set());
        waiters.get(cloid).add(done);
        timer = timers.setTimeout(done, ms);
        timer.unref?.();
      });
    },
  };
}
