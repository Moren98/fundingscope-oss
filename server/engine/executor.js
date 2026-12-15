// Pair executor (spec §5.2): every open or close of a pair goes through here; nobody else sends orders.
// The rule: a leg never stays unhedged. Leg A (RISEx) is sent first, its fill is MEASURED by position delta
// (venue `place` only says "accepted"), leg B (TxFlow) mirrors exactly what A filled, escalating slippage;
// if B still cannot cover, the uncovered part of A is undone and an alert goes out. Closing always wins over caps.
// Orden de las patas: por defecto RISEx es A. Con `first: 'txflow'` la pata A es TxFlow (la que se mueve y se ejecuta en décimas de
// segundo; RISEx tarda ~2 s pero su precio aguanta). Con `limitPx` la pata A lleva precio límite: si el precio ya se fue, el IOC no
// se ejecuta y no queda nada que cubrir ni que pagar. Un cierre con límite hace un solo intento y devuelve 'incomplete' sin alertar.
//
// Every step is persisted (store.updateOp with the whole op state as JSON in `detail`) BEFORE it is executed.
// The order in flight is persisted as `pending`; its measured fill, the fill row and the cleared `pending` are
// written in one SQLite transaction. Recovery (resume() at startup, and in-process before any new op on an asset
// that still has an open op) measures only that pending order, refuses to absorb fills other ops recorded on the
// asset since the op's snapshot, then re-bases the snapshot to "now" before continuing.
//
// Known limitations (by design for phase 0-1):
//  - "Measured fill" = positions() delta vs the op's snapshot. Activity on the same account and asset that the
//    executor does not record (web, perp-bot) during an order's fill window is attributed to that order.
//  - Recorded fill prices are an estimate (best touch when the order was sent); fees use the taker rate.
//  - placeLeg is IOC only (phase 0-1): a resting order's later fills would never be attributed.
//  - Only a definite venue rejection ('rejected') skips the fill window; a timeout, network error, 5xx, maintenance
//    or local error after the order may have gone out gets the full window, so a late fill is still measured.
//
// Mercado bloqueado en TxFlow: TxFlow puede rechazar durante minutos TODA orden de un activo con «instrument <n> is not allowed»
// (XAU, 2026-11-23 07:08-07:13 UTC: la maker de RISEx se siguió llenando y dejó hasta 4 XAU sin cubrir). Al ver ese rechazo el
// activo queda bloqueado en TxFlow: no sale ninguna op que empiece por RISEx (maker, apertura con RISEx primero, pata manual que
// abre en RISEx); un cierre que empezaría por RISEx empieza por TxFlow (si TxFlow dice que no, RISEx no se toca y el par sigue
// cubierto). También los cierres urgentes (vigilante, tope de pérdida): cerrar solo RISEx dejaría TxFlow al aire, así que mientras
// dure el bloqueo quedan 'incomplete' con su aviso. Lo que una op en curso ya ejecutó se sigue cubriendo o deshaciendo como siempre.
// El bloqueo se levanta cuando TxFlow acepta una orden de ese activo que NO es solo reducir (TxFlow podría dejar cerrar y no abrir)
// o a los txflowBlockMs (FS_TXFLOW_BLOCK_MS) del último rechazo. Vive en memoria: un reinicio lo olvida (el primer rechazo lo vuelve
// a poner). Las estrategias no cuentan este rechazo como fallo de apertura (no se paran solas por él).

import { createHash, randomUUID } from 'node:crypto';
import { roundSize } from './assets.js';
import { VenueError } from './venues/errors.js';
import { createMaker, MAKER_DEFAULTS } from './maker.js';

export const FILL_TIMEOUT_MS = 4000;
export const TXFLOW_BLOCK_MS = 600_000; // los huecos vistos en XAU duraron 4-8 min
// visto en real: «instrument 51 is not allowed»; se aceptan variantes sin número o sin «is»
const TXFLOW_MARKET_BLOCKED_RE = /\binstrument\b(?:\s+\d+)?\s+(?:is\s+)?not\s+allowed\b/i;
const REPORT_LOG_DEDUPE_MS = 10_000; // el mismo error de un venue (p. ej. cada sondeo de la maker con RISEx caído) una vez cada 10 s
// TxFlow rechazó la orden porque el mercado entero está bloqueado (no por la orden: precio, margen, tamaño...)
export const isTxflowMarketBlocked = (e) => e instanceof VenueError && e.venue === 'txflow' && TXFLOW_MARKET_BLOCKED_RE.test(e.message ?? '');
// the executor's reads (book before its order, position that measures it) jump the venue's read queue (txflow.js paced)
const URGENT = Object.freeze({ urgent: true });
export const POLL_MS = 400;
// TxFlow puede aceptar una IOC (el POST responde en <1 s) y EJECUTARLA un minuto después (14-nov-2026: 57-83 s en un movimiento
// fuerte). Hasta conocer su estado final el ejecutor no da la orden por terminada ni envía otra en ese activo.
export const TXFLOW_SETTLE_MS = 120_000;
const TXFLOW_POLL_MS = 1000; // cada vuelta de la espera mira el WebSocket
const TXFLOW_REST_EVERY_MS = 2500; // y REST (historicalOrders) como mucho con esta cadencia
const TXFLOW_PENDING_ALERT_MS = 10_000;
const TXFLOW_TERMINAL = new Set(['filled', 'canceled', 'cancelled', 'rejected', 'partialcanceled']);
// Estado final de una orden de TxFlow (WS u REST) -> { filled | null } si es terminal; null si no lo es o no hay dato.
const txflowFinal = (r) => {
  if (!r || !TXFLOW_TERMINAL.has(String(r.status ?? '').toLowerCase())) return null;
  return { filled: Number.isFinite(r.filled) ? r.filled : null };
};
export const ESCALATION_BPS = [30, 100, 300]; // reduce-only / hedge / close ladder (spec §7)
export const FLATTEN_EXTRA_RETRIES = 3; // extra tries at the last rung after the ladder, per call
export const FLATTEN_BACKOFF_MS = 2000; // doubled on each extra try
const READ_RETRIES = 10;
const READ_BACKOFF_MS = 1000;
// Effective rates MEASURED on the real venues on 2026-11-03 (RISEx 3 / 1 bp; TxFlow 4.275 / 1.425 bp, i.e. the listed 4.5 / 1.5 less 5 %)
const TAKER_FEE_BPS = { risex: 3, txflow: 4.275 };
const MAKER_FEE_BPS = { risex: 1, txflow: 1.425 };
const VENUES = ['risex', 'txflow'];
const OPPOSITE = { buy: 'sell', sell: 'buy' };
const clean = (x) => Number(x.toFixed(10));

export class ExecutorRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ExecutorRefused';
    this.code = code;
  }
}

// Deterministic client id per op / leg / attempt, valid for each venue:
// RISEx needs a uint64 decimal string; TxFlow a string <= 64 bytes not starting with 0x.
export function clientIdFor(venue, opId, tag) {
  const h = createHash('sha256').update(`${opId}:${venue}:${tag}`).digest();
  if (venue === 'risex') {
    const v = h.readBigUInt64BE(0) & ((1n << 63n) - 1n);
    return (v === 0n ? 1n : v).toString();
  }
  if (venue === 'txflow') return `fs${h.toString('hex').slice(0, 40)}`;
  throw new Error(`unknown venue ${venue}`);
}

// beforeOpen(asset): optional hook awaited before any order that OPENS exposure (openPair, non-reduce placeLeg);
// never on reduce / close / flatten / recovery. Its failure is logged as an alert by the hook and never blocks the op.
export function createExecutor({ venues, store, registry, limits, alert, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, beforeOpen = null, maker = {}, log = () => {}, shadowTimers = { setTimeout }, shadowDelayMs = 3000, txflowSettleMs = TXFLOW_SETTLE_MS, clearAlert = () => {}, txflowWsFills = false, txflowBlockMs = TXFLOW_BLOCK_MS }) {
  const metaOf = (asset, venue) => {
    const m = registry.get(asset);
    if (!m) throw new ExecutorRefused('unknown_asset', `activo desconocido: ${asset}`);
    if (!m[venue]) throw new ExecutorRefused('unknown_venue', `venue desconocido: ${venue}`);
    return m[venue];
  };
  const stepOf = (asset, venue) => {
    const m = metaOf(asset, venue);
    return m.step ?? 10 ** -m.szDecimals;
  };
  // fills are recorded under this exact owner; a 'bot:*' prefix is a query form, never an owner
  const checkOwner = (owner) => {
    if (typeof owner !== 'string' || !owner || owner.endsWith('*')) throw new ExecutorRefused('bad_owner', `owner inválido: ${owner}`);
  };
  const openLadder = () => [limits.maxSlippageBps, ...ESCALATION_BPS.filter((b) => b > limits.maxSlippageBps)];
  const tell = (st, msg) => alert('leg_unhedged', st.asset, `${st.asset} (${st.owner}): ${msg}`);
  // Who takes care of what is left: the watchdog only flattens bot:* owners (spec §5.4); 'manual' is never auto-closed.
  const whoFixes = (st) => (st.owner.startsWith('bot:') ? 'el vigilante debe aplanarlo' : 'requiere acción manual: ciérralo desde la mini app');
  const sentOrders = new Map(); // asset -> orders handed to a venue (tells guarded() whether anything went out)
  const runHook = async (asset) => {
    if (!beforeOpen) return;
    try { await beforeOpen(asset); } catch { /* the hook alerts on its own; it never blocks an open */ }
  };

  // ---- one op in flight per asset ----
  const queues = new Map();
  function enqueue(asset, fn) {
    let q = queues.get(asset);
    if (!q) queues.set(asset, (q = { tail: Promise.resolve(), n: 0 }));
    q.n++;
    const run = q.tail.then(fn);
    q.tail = run.then(() => {}, () => {}).then(() => {
      q.n--;
      if (q.n === 0 && queues.get(asset) === q) queues.delete(asset);
    });
    return run;
  }

  // ---- persistence ----
  const persist = (st, status, step) => store.updateOp(st.opId, { status, step, detail: JSON.stringify(st) });
  function begin(kind, asset, owner, plan) {
    const opId = randomUUID();
    store.createOp({ id: opId, kind, owner, asset, plan });
    const st = {
      opId, kind, asset, owner, plan, before: null, fillSeq: 0, rec: { risex: 0, txflow: 0 },
      attempts: { risex: 0, txflow: 0 }, px: {}, phase: 'start', pending: null, aRung: -1,
    };
    persist(st, 'running', 'start');
    return st;
  }
  // Una línea JSON por operación terminada: lo único que queda en el log para reconstruir qué hizo el motor sin abrir la base.
  function logOp(st, opStatus, result, extra) {
    try {
      log(`[op] ${JSON.stringify({
        opId: st.opId, kind: st.kind, asset: st.asset, owner: st.owner, mode: st.plan?.mode ?? null, status: opStatus, result,
        step: extra.noFill ? 'no_fill' : result, filled: { risex: st.rec?.risex ?? 0, txflow: st.rec?.txflow ?? 0 },
        ...(extra.note ? { note: extra.note } : {}), ...(extra.unhedged ? { unhedged: extra.unhedged } : {}),
      })}`);
    } catch { /* el log nunca puede romper una operación */ }
  }
  // La op no se cierra sin que acaben las verificaciones por REST de los fills que dio el WebSocket de TxFlow (st.verifs, fuera del
  // detalle persistido). Es el ÚNICO punto donde termina una op: todos los caminos pasan por aquí y esperan antes de escribir el estado final.
  async function finish(st, opStatus, result, extra = {}) {
    if (st.verifs?.length) await drainVerifs(st);
    st.phase = 'end';
    Object.assign(st, extra);
    // «no_fill»: la orden se envió pero nada se ejecutó y no queda exposición. Sigue siendo status 'failed' (compatible con el
    // resto del motor y con update.sh), pero el paso queda distinguible para no contarlo como un fallo real.
    persist(st, opStatus, extra.noFill ? 'no_fill' : result);
    logOp(st, opStatus, result, extra);
    return { opId: st.opId, status: result, filled: { risex: st.rec.risex, txflow: st.rec.txflow }, ...extra };
  }

  // ---- venue helpers ----
  function reportError(e, venue, asset) {
    const kind = e instanceof VenueError ? e.kind : 'local';
    // el texto del venue queda en el log (las alertas se agrupan 10 min y solo llegan a Telegram); el mismo, una vez cada 10 s
    const line = `[venue] ${venue} ${asset} (${kind}): ${e?.message ?? e}`;
    if (!(now() - (loggedErrors.get(line) ?? -Infinity) < REPORT_LOG_DEDUPE_MS)) {
      loggedErrors.set(line, now());
      if (loggedErrors.size > 200) loggedErrors.delete(loggedErrors.keys().next().value); // acotado
      try { log(line); } catch { /* el log nunca rompe */ }
    }
    if (isTxflowMarketBlocked(e)) blockTxflow(asset, e.message);
    else if (kind === 'maintenance') alert('maintenance', venue, `${venue} en mantenimiento: ${e.message}`);
    else alert('venue_error', `${venue}:${asset}`, `${venue} ${asset}: ${e.message}`);
    return kind;
  }

  const loggedErrors = new Map(); // línea de log -> ts de la última vez que se escribió

  // ---- mercado bloqueado en TxFlow (ver cabecera) ----
  const txflowBlocks = new Map(); // asset -> { since, until, message }
  function blockTxflow(asset, message) {
    const prev = txflowBlocked(asset);
    txflowBlocks.set(asset, { since: prev?.since ?? now(), until: now() + txflowBlockMs, message });
    if (prev) return;
    const min = Math.round(txflowBlockMs / 60_000);
    try { log(`[op] TxFlow bloquea ${asset} («${message}»): no sale nada que empiece por RISEx en ${asset} hasta que TxFlow acepte una orden o pasen ${min} min`); } catch { /* el log nunca rompe */ }
    alert('txflow_blocked', asset, `${asset}: TxFlow no deja operar este mercado («${message}»). Sin maker en RISEx ni aperturas por RISEx en ${asset} hasta que TxFlow acepte una orden o pasen ${min} min; lo ya ejecutado se sigue cubriendo.`);
  }
  function unblockTxflow(asset, why) {
    if (!txflowBlocks.delete(asset)) return;
    try { log(`[op] ${why}: se levanta el bloqueo de ${asset}`); } catch { /* el log nunca rompe */ }
    clearAlert('txflow_blocked', asset);
  }
  function txflowBlocked(asset) {
    const b = txflowBlocks.get(asset);
    if (!b) return null;
    if (now() < b.until) return b;
    unblockTxflow(asset, `el bloqueo de TxFlow en ${asset} caduca (${Math.round(txflowBlockMs / 60_000)} min sin nuevos rechazos)`);
    return null;
  }
  const refuseIfTxflowBlocked = (asset, what) => {
    const b = txflowBlocked(asset);
    if (b) throw new ExecutorRefused('txflow_blocked', `${asset}: TxFlow tiene el mercado bloqueado («${b.message}»); no se ${what}`);
  };

  async function readPos(venue, asset) {
    for (let i = 0; ; i++) {
      try {
        return (await venues[venue].positions(URGENT)).get(asset) ?? 0;
      } catch (e) {
        if (i >= READ_RETRIES) throw e;
        await sleep(READ_BACKOFF_MS);
      }
    }
  }

  async function readRestPos(venue, asset) {
    return (await venues[venue].positions({ ...URGENT, rest: true })).get(asset) ?? 0;
  }

  async function snapshot(st, list) {
    const before = { risex: null, txflow: null };
    // en paralelo: cada milisegundo antes de enviar es precio que se escapa
    const reads = await Promise.allSettled(list.map((v) => readPos(v, st.asset)));
    for (const [i, v] of list.entries()) {
      if (reads[i].status === 'rejected') {
        reportError(reads[i].reason, v, st.asset);
        return false;
      }
      before[v] = reads[i].value;
    }
    if (st.expectedBefore) {
      const stale = list.filter((v) => st.expectedBefore[v] != null && Math.abs(before[v] - st.expectedBefore[v]) >= stepOf(st.asset, v) / 2);
      if (stale.length) {
        store.setPaused(st.asset, 'position_mismatch');
        alert('external_change', st.asset, `${st.asset}: lectura inconsistente tras un cierre en ${stale.join(', ')}. Activo en pausa; no se abre otra operación.`);
        return false;
      }
    }
    st.before = before;
    st.fillSeq = store.fillSeq(st.asset);
    return true;
  }

  // ---- fills de TxFlow detectados por WebSocket (FS_TXFLOW_WS_FILLS=1): la cobertura sale ya, REST verifica en paralelo ----
  const wsKey = (r) => (r ? `${r.status}|${r.sz}|${r.statusTimestamp}|${r.at}` : 'none');
  // Estado final de la orden por WS, esperando mensajes (sin sondear) hasta FILL_TIMEOUT_MS. null = no hay estado final fiable
  // (vencido, stream caído o dato absurdo): el que llama sigue por el camino de siempre (REST + settleTxflow).
  async function waitTxflowFinal(clientId, size, step) {
    const v = venues.txflow;
    const deadline = now() + FILL_TIMEOUT_MS;
    for (;;) {
      let rec = null;
      let fin = null;
      try { rec = v.orderSeen(clientId); fin = txflowFinal(rec); } catch { return null; }
      if (fin) return fin.filled != null && fin.filled >= -step / 2 && fin.filled <= size + step / 2 ? { filled: Math.max(0, fin.filled) } : null;
      const left = deadline - now();
      if (left <= 0) return null;
      let after = null;
      try { after = await v.waitForOrder(clientId, left); } catch { return null; }
      // volvió sin novedad antes de tiempo (stream caído o aviso sin cambios): REST decide
      if (wsKey(after) === wsKey(rec)) return null;
    }
  }

  // Las verificaciones pendientes de la op (nunca rechazan). venue: solo las de ese venue; sin venue, todas.
  async function drainVerifs(st, venue) {
    const mine = (st.verifs ?? []).filter((x) => !venue || x.venue === venue);
    if (mine.length) await Promise.all(mine.map((x) => x.promise));
  }

  // REST verifica lo que dijo el WebSocket: la posición de TxFlow (delta vs st.before) debe llegar a `cum` dentro de la ventana
  // normal de medida. Si no, REST es la verdad de la cuenta: se corrige st.rec, alerta roja y activo en pausa. No retrasa nada:
  // corre en paralelo y la op solo la espera al terminar (finish) o antes de otra orden en TxFlow (drive / runLeg).
  function verifyTxflowWs(st, { cum, inc, side, size, clientId, sentTs, restP = null }) {
    const venue = 'txflow';
    if (!st.verifs) Object.defineProperty(st, 'verifs', { value: [], enumerable: false, writable: true });
    const entry = { venue, promise: null };
    const step = stepOf(st.asset, venue);
    const short = `${clientId.slice(0, 10)}…`;
    entry.promise = (async () => {
      let rest = null;
      try {
        // la medida de REST que corría en paralelo con el WS: si ya cuadra, no hace falta leer más
        if (restP) {
          const r = await restP;
          if (!r.e && Math.abs(r.m.cum - cum) < step / 2) {
            try { log(`[txflow-ws] fill por WS ${st.asset} ${side} ${size}: lleno=${Math.abs(inc)}; REST lo verificó a los ${now() - sentTs} ms`); } catch { /* el log nunca rompe */ }
            return;
          }
        }
        const deadline = now() + FILL_TIMEOUT_MS;
        for (;;) {
          try { rest = clean(((await venues[venue].positions(URGENT)).get(st.asset) ?? 0) - st.before[venue]); } catch { rest = null; }
          if (rest !== null && Math.abs(rest - cum) < step / 2) {
            try { log(`[txflow-ws] fill por WS ${st.asset} ${side} ${size}: lleno=${Math.abs(inc)}; REST lo verificó a los ${now() - sentTs} ms`); } catch { /* el log nunca rompe */ }
            return;
          }
          if (now() >= deadline) break;
          if (venues[venue].waitForPositionChange) await venues[venue].waitForPositionChange(POLL_MS);
          else await sleep(POLL_MS);
        }
        if (rest === null) rest = clean((await readPos(venue, st.asset)) - st.before[venue]); // última lectura (con reintentos)
        if (Math.abs(rest - cum) < step / 2) return;
        record(st, venue, rest); // REST es la verdad de la cuenta
        store.setPaused(st.asset, 'position_mismatch');
        try { log(`[op] TxFlow WS no cuadra con REST en ${st.asset} (orden ${short}, ${side} ${size}): WS ${cum}, REST ${rest}; se corrige a REST y el activo queda en pausa`); } catch { /* el log nunca rompe */ }
        alert('txflow_ws_mismatch', st.asset, `${st.asset} (${st.owner}): el WebSocket de TxFlow dio ${cum} para la orden ${short} (${side} ${size}) y REST midió ${rest}. Se corrige a REST; activo en pausa: revisa las posiciones antes de reanudar.`);
      } catch (e) {
        // sin poder leer REST no hay verificación: no se corrige nada, pero tampoco se da por buena
        try { store.setPaused(st.asset, 'position_mismatch'); } catch { /* ya hay alerta */ }
        try { log(`[op] TxFlow WS sin verificar en ${st.asset} (orden ${short}): REST no responde (${e?.message ?? e})`); } catch { /* el log nunca rompe */ }
        alert('txflow_ws_mismatch', st.asset, `${st.asset} (${st.owner}): el fill de TxFlow (${cum}, orden ${short}) vino del WebSocket y no se pudo verificar por REST (${e?.message ?? e}). Activo en pausa: revisa la posición en TxFlow antes de reanudar.`);
      }
    })().finally(() => { st.verifs = st.verifs.filter((x) => x !== entry); });
    st.verifs.push(entry);
  }

  // Polls positions() until the cumulative delta (vs st.before) reaches goalCum, stops moving, or the window ends.
  // quick = the venue said no: one read is enough. Throws only if positions stay unreadable.
  async function measure(st, venue, goalCum, quick) {
    const step = stepOf(st.asset, venue);
    const start = st.rec[venue];
    const direction = Math.sign(goalCum - start);
    const deadline = now() + (quick ? 0 : FILL_TIMEOUT_MS);
    let last = null;
    let lastChangeAt = now();
    const settle = async (cum) => {
      // A quiet private stream can still expose the pre-order snapshot. Its zero/partial delta is not
      // evidence that an IOC did not execute; require a fresh REST portfolio read before recording it.
      if (venue === 'risex' && Math.abs(goalCum - cum) >= step / 2) {
        const fresh = clean((await readRestPos(venue, st.asset)) - st.before[venue]);
        if ((fresh - start) * direction < -step / 2 || Math.abs(fresh - start) > Math.abs(goalCum - start) + step / 2) {
          throw new Error(`RISEx ${st.asset}: la lectura REST (${fresh}) no cuadra con el objetivo ${goalCum}; fill incierto`);
        }
        return { cum: fresh, usedRest: true };
      }
      return { cum, usedRest: false };
    };
    for (;;) {
      let cum = null;
      try {
        cum = clean(((await venues[venue].positions(URGENT)).get(st.asset) ?? 0) - st.before[venue]);
      } catch { /* retried below */ }
      if (cum !== null) {
        // A delayed portfolio snapshot can move backwards after an earlier order. It is not a fill of this order.
        if ((cum - start) * direction < -step / 2) {
          if (now() >= deadline) throw new Error(`${venue} ${st.asset}: la posición cambió en sentido contrario a la orden; lectura o fill incierto`);
          await sleep(POLL_MS);
          continue;
        }
        if (Math.abs(goalCum - cum) < step / 2) return { cum, usedRest: false };
        // Stream events may wake us several times within one poll interval. A partial fill still needs a quiet interval.
        if (last !== null && Math.abs(cum - start) >= step / 2 && Math.abs(cum - last) < step / 2 && now() - lastChangeAt >= POLL_MS) return await settle(cum);
        if (now() >= deadline) return await settle(cum);
        if (last === null || Math.abs(cum - last) >= step / 2) lastChangeAt = now();
        last = cum;
      } else if (now() >= deadline) {
        return await settle(clean((await readPos(venue, st.asset)) - st.before[venue]));
      }
      if (venues[venue].waitForPositionChange) await venues[venue].waitForPositionChange(POLL_MS);
      else await sleep(POLL_MS);
    }
  }

  // Fill row + new `rec` + cleared `pending`: one transaction, so a crash cannot record an increment twice.
  // `alsoInTx` (opcional): escritura accesoria que viaja en la misma transacción (sin otro fsync); nunca debe hacerla fallar.
  function record(st, venue, cum, alsoInTx) {
    const inc = clean(cum - st.rec[venue]);
    const next = { ...st, rec: { ...st.rec, [venue]: clean(cum) }, pending: null };
    store.transaction(() => {
      if (Math.abs(inc) >= 1e-10) {
        const px = st.px[venue] ?? 0;
        store.recordFill({
          opId: st.opId, venue, asset: st.asset, owner: st.owner, qty: inc, px,
          fee: Math.abs(inc) * px * (st.feeKind?.[venue] === 'maker' ? MAKER_FEE_BPS : TAKER_FEE_BPS)[venue] / 1e4, ts: now(),
        });
      }
      store.updateOp(st.opId, { status: 'running', detail: JSON.stringify(next) });
      alsoInTx?.();
    });
    Object.assign(st, next);
  }

  // RiseX trade history identifies the exact client order. A portfolio delta alone can belong to an earlier IOC.
  async function confirmRisex(st, clientId, sentTs, inc, { rest = false } = {}) {
    if (!venues.risex.orderFills || !clientId) return;
    const step = stepOf(st.asset, 'risex');
    const deadline = now() + 6000;
    for (;;) {
      const { qty } = await venues.risex.orderFills(st.asset, clientId, sentTs - 1000, { rest });
      if (Math.abs(Math.abs(inc) - qty) < step / 2) return;
      if (now() >= deadline) throw new Error(`RISEx ${st.asset}: posición cambió ${inc}, pero la orden ${clientId} confirma ${qty}; fill incierto`);
      await sleep(POLL_MS);
    }
  }

  // Does this trade only reduce the account position on that venue (so reduce-only is valid)?
  // An owner's exposure can differ from the account's net; then the undo goes out without reduce-only (still cap-exempt).
  const reduces = (st, venue, side, size) => {
    const pos = st.before[venue] + st.rec[venue];
    return side === 'sell' ? pos >= size - 1e-9 : -pos >= size - 1e-9;
  };

  // Sombra del WebSocket privado de TxFlow: UNA línea de log que compara lo que midió REST con lo que dijo el WebSocket. No
  // espera ni decide nada: si aún no hay estado terminal programa UNA comprobación diferida (unref, no retiene el proceso).
  // Todo va dentro de try/catch: nada de esto puede afectar a la operación.
  function shadowTxflow(st, { side, size, sentTs, clientId, incAbs, restMs }) {
    try {
      const seen = venues.txflow?.orderSeen;
      if (typeof seen !== 'function') return;
      const write = () => {
        try {
          const rec = venues.txflow.orderSeen(clientId);
          const filled = rec && Number.isFinite(rec.filled) ? rec.filled : null;
          const verdict = filled === null ? 'sin dato' : (Math.abs(filled - incAbs) < stepOf(st.asset, 'txflow') / 2 ? 'coincide' : 'DIFIERE');
          const rel = (t) => (Number.isFinite(t) ? t - sentTs : '?');
          log(`[txflow-ws] sombra ${st.asset} ${side} ${size}: REST midió ${incAbs} a los ${restMs} ms; WS: estado=${rec?.status ?? 'sin dato'} lleno=${filled ?? '?'} visto a los ${rel(rec?.firstAt)} ms, terminal a los ${rel(rec?.terminalAt)} ms; ${verdict}`);
        } catch { /* medir no puede afectar a la orden */ }
      };
      const first = seen(clientId);
      if (first?.terminalAt != null) { write(); return; }
      const t = shadowTimers.setTimeout(write, shadowDelayMs);
      t?.unref?.();
    } catch { /* medir no puede afectar a la orden */ }
  }

  // Estado final de una orden de TxFlow cuyo fill no está completo. Primero el WebSocket (sin coste), luego REST (historicalOrders).
  // Si ninguno lo da terminal ESPERA (con el `sleep` del ejecutor) hasta txflowSettleMs: la op sigue en curso y, al estar el activo
  // ocupado por ella, no sale ninguna otra orden de ese activo. Devuelve { filled } (null = terminal sin cantidad), { unknown: true }
  // si pasó la espera, o null si el venue no puede dar estado (dobles antiguos: se comporta como siempre).
  async function settleTxflow(st, { clientId, side, size }) {
    const v = venues.txflow;
    const hasWs = typeof v?.orderSeen === 'function';
    const hasRest = typeof v?.orderByCloid === 'function';
    if (!hasWs && !hasRest) return null;
    const short = `${clientId.slice(0, 10)}…`;
    const startedAt = now();
    let lastRest = hasWs ? startedAt : -Infinity; // con WS, REST solo de respaldo: la primera consulta a los 2,5 s
    let waiting = false;
    let alerted = false;
    for (;;) {
      let fin = null;
      if (hasWs) {
        try { fin = txflowFinal(v.orderSeen(clientId)); } catch { /* el WS no puede romper la operación */ }
      }
      if (!fin && hasRest && now() - lastRest >= TXFLOW_REST_EVERY_MS) {
        lastRest = now();
        try { fin = txflowFinal(await v.orderByCloid(st.asset, clientId, URGENT)); } catch { /* sin dato: se sigue esperando */ }
      }
      if (fin) {
        if (alerted) clearAlert('txflow_order_pending', st.asset);
        return fin;
      }
      const elapsed = now() - startedAt;
      if (!waiting) {
        waiting = true;
        try { log(`[op] TxFlow aún no confirma la orden ${short} de ${st.asset} (${side} ${size}): se espera a su estado final sin enviar nada más en ${st.asset}`); } catch { /* el log nunca rompe */ }
      }
      if (elapsed >= txflowSettleMs) {
        if (alerted) clearAlert('txflow_order_pending', st.asset);
        store.setPaused(st.asset, 'txflow_order_unknown');
        alert('txflow_order_unknown', st.asset, `${st.asset} (${st.owner}): TxFlow no dio el estado final de la orden ${short} (${side} ${size}) en ${Math.round(txflowSettleMs / 1000)} s; puede ejecutarse más tarde. Activo en pausa: revisa la posición en TxFlow antes de reanudar.`);
        return { unknown: true };
      }
      if (!alerted && elapsed >= TXFLOW_PENDING_ALERT_MS) {
        alerted = true;
        alert('txflow_order_pending', st.asset, `${st.asset}: TxFlow lleva ${Math.round(elapsed / 1000)} s sin confirmar la orden ${short} (${side} ${size}); no sale nada más en ${st.asset} hasta saber su estado.`);
      }
      await sleep(TXFLOW_POLL_MS);
    }
  }

  // One order + measurement. The order is persisted as `pending` before it is sent.
  async function runLeg(st, { venue, side, size, bps, limitPx, tif = 'Ioc', reduceOnly, tag, stepName }) {
    // otra orden en el mismo venue no sale con el fill anterior sin verificar: st.rec puede corregirse
    if (st.verifs?.length) await drainVerifs(st, venue);
    let px;
    if (limitPx != null) {
      // the caller's limit is the price: no book read before the order (TxFlow first: ~0,5 s less between the signal and the
      // order). The executor's fill price is then the limit, the worst accepted; the venue's fills give the real one.
      px = limitPx;
      st.px[venue] = limitPx;
    } else {
      let book;
      try {
        book = await venues[venue].book(st.asset, URGENT);
      } catch (e) {
        return { error: reportError(e, venue, st.asset) };
      }
      const mid = (book.bid + book.ask) / 2;
      st.px[venue] = side === 'buy' ? book.ask : book.bid;
      px = side === 'buy' ? mid * (1 + bps / 1e4) : mid * (1 - bps / 1e4);
    }
    st.attempts[venue] += 1;
    const clientId = clientIdFor(venue, st.opId, `${tag}${st.attempts[venue]}`);
    const sentTs = now();
    // Opening needs exact attribution before the next leg; a close continues reducing both legs even if
    // trade-history is temporarily unavailable (its orders are reduce-only).
    const confirm = venue === 'risex' && ((st.plan.mode === 'open' && tag !== 'u') || (st.kind === 'leg' && !reduceOnly));
    st.pending = { venue, side, size, clientId, sentTs, confirm };
    persist(st, 'running', stepName);
    // Recorded BEFORE sending, so the venue's real fills can be tied to this op by cloid / time window (venue_fills).
    // If it cannot be written nothing has gone out yet: the error surfaces as "before any order" (guarded()).
    store.recordOrder({ venue, cloid: clientId, opId: st.opId, asset: st.asset, side, size, ts: sentTs, reduceOnly: Boolean(reduceOnly) });
    let error = null;
    sentOrders.set(st.asset, (sentOrders.get(st.asset) ?? 0) + 1);
    let timings = null; // tiempos internos del envío (venue.place): solo se miden, no cambian nada
    let doneTs = null;
    try {
      const placing = venues[venue].place({ asset: st.asset, side, size, limitPx: px, tif, reduceOnly, clientId });
      // TxFlow (pata A) -> RISEx (pata B): se adelanta la lectura del nonce de RISEx mientras TxFlow firma, envía y llena. Sin esperarla
      // y sin que su fallo cambie nada: va DESPUÉS de lanzar la orden para no retrasarla.
      if (venue === 'txflow' && tag === 'a' && st.plan?.legB?.venue === 'risex') {
        try { venues.risex.prepareOrder?.(); } catch { /* solo es una optimización */ }
      }
      const res = await placing;
      timings = res?.timings ?? null;
      // TxFlow aceptó una orden que ABRE en este activo (aunque la IOC no se llene): el mercado ya no está bloqueado. Una solo
      // reducir aceptada no basta: TxFlow podría dejar cerrar y no abrir, y la siguiente maker volvería a quedarse sin cubrir.
      if (venue === 'txflow' && !reduceOnly) unblockTxflow(st.asset, `TxFlow vuelve a aceptar órdenes de ${st.asset}`);
      if (venue === 'txflow' && res?.pending) {
        try { log(`[op] TxFlow aceptó la orden ${clientId.slice(0, 10)}… de ${st.asset} sin confirmar su ejecución (pending)`); } catch { /* el log nunca rompe */ }
      }
    } catch (e) {
      timings = e?.timings ?? null;
      error = reportError(e, venue, st.asset);
      if (error === 'rejected') store.markOrderRejected(venue, clientId); // el venue dijo que no: esa orden no puede reclamar fills
    }
    doneTs = now();
    // se guarda con el registro del fill (misma transacción: sin otro fsync entre la orden y su cobertura); si no se llega, al salir
    const saveTimings = () => {
      try { store.setOrderTimings?.(venue, clientId, timings ?? {}, doneTs); } catch { /* medir no puede afectar a la orden */ }
    };
    let saved = false;
    try {
      const goal = st.rec[venue] + (side === 'buy' ? size : -size);
      // only a definite venue "no" is final; anything else (timeout, network, 5xx, maintenance, local) may still have
      // landed, so it gets the full window
      // TxFlow con FS_TXFLOW_WS_FILLS: el estado final del WebSocket DETECTA el fill (sin esperar a REST); REST lo verifica en paralelo
      // WS y REST a la vez y manda el primero que dé un resultado: con el WS mudo (reconexión, mensaje perdido) la cobertura no espera
      // sus 4 s; si el WS gana, la misma medida de REST sirve de verificación.
      const v = venues[venue];
      let wsFin = null;
      let restP = null;
      let cum;
      let usedRest;
      if (txflowWsFills && venue === 'txflow' && error === null && typeof v.orderSeen === 'function' && typeof v.waitForOrder === 'function') {
        restP = measure(st, venue, goal, false).then((m) => ({ m }), (e) => ({ e }));
        const wsP = waitTxflowFinal(clientId, size, stepOf(st.asset, venue)).then((w) => ({ w }), () => ({ w: null }));
        const first = await Promise.race([restP, wsP]);
        if ('w' in first && first.w) wsFin = first.w;
        else {
          const r = 'w' in first ? await restP : first; // el WS se rindió: decide REST
          if (r.e) throw r.e;
          ({ cum, usedRest } = r.m);
          restP = null;
        }
      }
      if (wsFin) {
        cum = clean(st.rec[venue] + (side === 'buy' ? 1 : -1) * wsFin.filled);
        usedRest = false;
      } else if (cum === undefined) {
        ({ cum, usedRest } = await measure(st, venue, goal, error === 'rejected'));
      }
      // TxFlow: una IOC puede ejecutarse mucho después de aceptada. Si lo medido no es el tamaño completo, no se da la orden por
      // terminada sin su estado final (WS, luego REST). Con el fill completo (la IOC ya está acabada) no se consulta nada.
      if (!wsFin && venue === 'txflow' && error !== 'rejected' && !(Math.abs(cum - st.rec[venue]) >= size - stepOf(st.asset, venue) / 2)) {
        const fin = await settleTxflow(st, { clientId, side, size });
        if (fin && !fin.unknown && fin.filled != null && fin.filled - Math.abs(cum - st.rec[venue]) >= stepOf(st.asset, venue) / 2) {
          // la lectura de posición iba atrasada: se vuelve a medir con el objetivo de lo que el venue confirma
          const sign = side === 'buy' ? 1 : -1;
          ({ cum, usedRest } = await measure(st, venue, clean(st.rec[venue] + sign * fin.filled), false));
        }
      }
      const inc = cum - st.rec[venue];
      const needsFreshEvidence = venue === 'risex' && Math.abs(goal - cum) >= stepOf(st.asset, venue) / 2;
      if (confirm) await confirmRisex(st, clientId, sentTs, inc, { rest: needsFreshEvidence || usedRest });
      const restMs = now() - sentTs;
      record(st, venue, cum, saveTimings);
      saved = true;
      // la medida de REST busca el tamaño completo: solo sirve de verificación si el WS dio el fill completo (con menos esperaría sus 4 s;
      // el bucle propio de la verificación acaba en cuanto REST cuadra, también con 0)
      if (wsFin) verifyTxflowWs(st, { cum, inc, side, size, clientId, sentTs, restP: wsFin.filled >= size - stepOf(st.asset, venue) / 2 ? restP : null });
      else if (venue === 'txflow') shadowTxflow(st, { side, size, sentTs, clientId, incAbs: Math.abs(inc), restMs });
    } finally {
      if (!saved) saveTimings();
    }
    return { error };
  }

  // IOCs on `venue` until remaining() < half a step: the ladder, then `extra` tries at the last rung with backoff.
  async function drive(st, { venue, side, remaining, ladder, extra = 0, tag, stepName, reduceOnly, stopOnMaintenance = false, onLadderExhausted }) {
    const step = stepOf(st.asset, venue);
    const meta = metaOf(st.asset, venue);
    const tries = [...ladder, ...Array(extra).fill(ladder.at(-1))];
    for (let i = 0; i < tries.length; i++) {
      if (st.verifs?.length) await drainVerifs(st, venue); // un fill de TxFlow por WS aún sin verificar puede corregir lo que falta
      const left = remaining();
      if (left < step / 2) return true;
      const size = roundSize(meta, left, 'nearest');
      if (!(size > 0)) break; // never send a zero-size order
      if (i === ladder.length) onLadderExhausted?.(left);
      if (i >= ladder.length) await sleep(FLATTEN_BACKOFF_MS * 2 ** (i - ladder.length));
      const ro = reduceOnly ?? reduces(st, venue, side, size);
      const { error } = await runLeg(st, { venue, side, size, bps: tries[i], reduceOnly: ro, tag, stepName });
      if (error === 'maintenance' && stopOnMaintenance) break;
    }
    return remaining() < step / 2;
  }

  // ---- caps (only for orders that OPEN exposure) ----
  async function checkOpenCaps(asset, venue, size, owner = null) {
    if (store.pausedAssets().has(asset)) throw new ExecutorRefused('paused', `${asset} está en pausa: no se abren posiciones`);
    let book;
    try {
      book = await venues[venue].book(asset, URGENT);
    } catch (e) {
      reportError(e, venue, asset);
      throw new ExecutorRefused('no_book', `${venue} ${asset}: sin libro (${e.message})`);
    }
    const notional = size * (book.bid + book.ask) / 2;
    if (notional > limits.maxLegNotionalUsd) {
      throw new ExecutorRefused('notional_cap', `${asset}: nocional ${notional.toFixed(2)} USD supera el tope de ${limits.maxLegNotionalUsd} USD por pata`);
    }
    await checkTotalCap(asset, notional, owner);
    return notional;
  }

  // Admisión global de aperturas: el tope total se comprueba de una en una (mutex) y cada apertura admitida RESERVA su nocional
  // hasta que termina, para que dos activos que abren a la vez no vean ambos "hueco libre" antes de llenar la primera pata.
  // Devuelve la función que libera la reserva (siempre en finally).
  let admissionTail = Promise.resolve();
  const reservations = new Set(); // { asset, notional } de las aperturas bot:* en vuelo
  function admit(asset, venue, size, owner) {
    const run = admissionTail.then(async () => {
      const notional = await checkOpenCaps(asset, venue, size, owner);
      if (!(limits.maxTotalNotionalUsd > 0) || !owner.startsWith('bot:')) return () => {};
      const r = { asset, notional };
      reservations.add(r);
      return () => { reservations.delete(r); };
    });
    admissionTail = run.then(() => {}, () => {});
    return run;
  }

  // RISEx can briefly serve a pre-close position after the close was measured. Before reopening the same owner's
  // asset, require its fresh account position to agree with the last close's measured final position.
  async function verifyRecentClose(asset, owner) {
    const op = store.lastOp?.(asset, owner);
    if (!op || !['close', 'flatten'].includes(op.kind) || Date.now() - op.updatedTs > 60_000) return null;
    let previous;
    try { previous = JSON.parse(op.detail ?? 'null'); } catch { return null; }
    if (!previous?.before || !previous?.rec) return null;
    const expected = Object.fromEntries(VENUES.filter((v) => previous.before[v] != null)
      .map((v) => [v, clean(previous.before[v] + previous.rec[v])]));
    let consecutive = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const mismatches = [];
      for (const venue of VENUES) {
        if (expected[venue] == null) continue;
        const actual = await readPos(venue, asset);
        if (Math.abs(actual - expected[venue]) >= stepOf(asset, venue) / 2) mismatches.push(`${venue}: esperado ${expected[venue]}, leído ${actual}`);
      }
      consecutive = mismatches.length ? 0 : consecutive + 1;
      if (consecutive >= 2) return expected;
      if (attempt < 4) { await sleep(1000); continue; }
      store.setPaused(asset, 'position_mismatch');
      alert('external_change', asset, `${asset}: posición tras el cierre anterior no confirmada (${mismatches.join('; ')}). Activo en pausa; no se abre otra operación.`);
      throw new ExecutorRefused('position_mismatch', `${asset}: la posición del venue no coincide con el último cierre`);
    }
    return expected;
  }

  // Tope global (FS_BOT_MAX_TOTAL_NOTIONAL_USD): la suma del nocional de TODAS las posiciones bot:* (todos los activos, todas las
  // estrategias) más esta apertura. Un par cuenta una vez (la pata más grande de cada activo). Solo aperturas de bot:*; cerrar nunca.
  async function checkTotalCap(asset, addNotional, owner) {
    const cap = limits.maxTotalNotionalUsd;
    if (!(cap > 0) || typeof owner !== 'string' || !owner.startsWith('bot:')) return;
    let held = 0;
    const reservedBy = new Map();
    for (const r of reservations) reservedBy.set(r.asset, (reservedBy.get(r.asset) ?? 0) + r.notional);
    for (const a of new Set([...store.fillAssets(), ...reservedBy.keys()])) {
      const qty = Math.max(...VENUES.map((v) => Math.abs(store.ownedQty(v, a, 'bot:*'))));
      let heldHere = 0;
      if (qty > 1e-12) {
        try {
          const b = await venues.risex.book(a);
          heldHere = qty * (b.bid + b.ask) / 2;
        } catch (e) {
          reportError(e, 'risex', a);
          throw new ExecutorRefused('no_book', `risex ${a}: sin libro para calcular el nocional total (${e.message})`);
        }
      }
      held += Math.max(heldHere, reservedBy.get(a) ?? 0); // un par en vuelo cuenta una vez: lo reservado o lo ya llenado, lo mayor
    }
    if (held + addNotional > cap + 1e-9) {
      throw new ExecutorRefused('total_notional_cap', `${asset}: el nocional del bot (${held.toFixed(2)} USD) más esta apertura (${addNotional.toFixed(2)} USD) supera el tope global de ${cap} USD (FS_BOT_MAX_TOTAL_NOTIONAL_USD)`);
    }
  }

  // ---- pairs ----
  function pairView(st) {
    const { legA, legB, mode } = st.plan;
    const A = legA.venue;
    const B = legB.venue;
    const stepA = stepOf(st.asset, A);
    const stepB = stepOf(st.asset, B);
    const metaB = metaOf(st.asset, B);
    const aDone = () => Math.abs(st.plan.sizeA - Math.abs(st.rec[A])) < stepA / 2;
    const goalB = () => {
      // A maker op covers WHOLE TxFlow steps only (the residual of A, < 1 step, is undone): its mirror rounds down
      const makerPhase = st.plan.maker?.phase === 'maker';
      const mirror = roundSize(metaB, Math.abs(st.rec[A]), makerPhase ? 'down' : 'nearest');
      if (mode === 'open') return mirror;
      return aDone() ? st.plan.targetB : Math.min(mirror, st.plan.targetB);
    };
    return { legA, legB, mode, A, B, stepA, stepB, aDone, goalB, uncoveredB: () => goalB() - Math.abs(st.rec[B]) };
  }

  // B over-covered (on resume, or a late fill of an earlier rung): give the excess back, closing wins.
  async function fixExcessB(st) {
    const v = pairView(st);
    if (-v.uncoveredB() < v.stepB / 2) return true;
    if (v.mode === 'close') {
      // A late B fill during a close must be matched by closing A, never by reopening B.
      tell(st, `${v.B} cerró ${(-v.uncoveredB()).toFixed(6)} de más; se cierra también en ${v.A}`);
      const caughtUp = await drive(st, {
        venue: v.A, side: v.legA.side,
        remaining: () => Math.max(0, Math.min(-v.uncoveredB(), st.plan.sizeA - Math.abs(st.rec[v.A]))),
        ladder: ESCALATION_BPS, extra: FLATTEN_EXTRA_RETRIES,
        tag: 'x', stepName: 'excess_b_sent', reduceOnly: true,
      });
      return caughtUp && -v.uncoveredB() < v.stepB / 2;
    }
    tell(st, `${v.B} tiene ${(-v.uncoveredB()).toFixed(6)} de más; se reduce`);
    return drive(st, {
      venue: v.B, side: OPPOSITE[v.legB.side], remaining: () => -v.uncoveredB(), ladder: ESCALATION_BPS,
      extra: FLATTEN_EXTRA_RETRIES, tag: 'x', stepName: 'excess_b_sent',
    });
  }

  async function openSequence(st) {
    const v = pairView(st);
    if (!(await snapshot(st, VENUES))) return finish(st, 'failed', 'failed', { note: 'sin posiciones iniciales: nada enviado' });
    persist(st, 'running', 'leg_a');
    await runLeg(st, { venue: v.A, side: v.legA.side, size: st.plan.sizeA, bps: st.plan.bpsA, limitPx: st.plan.limitA, reduceOnly: false, tag: 'a', stepName: 'leg_a_sent' });
    if (Math.abs(st.rec[v.A]) < v.stepA / 2) return finish(st, 'failed', 'failed', { note: 'la pata A no se ejecutó: nada que cubrir', noFill: true });
    persist(st, 'running', 'leg_a_filled');
    return hedgeOpen(st);
  }

  async function hedgeOpen(st) {
    const v = pairView(st);
    if (!(await fixExcessB(st))) return finish(st, 'failed', 'failed', { unhedged: { venue: v.B, qty: -v.uncoveredB() } });
    if (st.phase !== 'unwind') {
      st.phase = 'hedge';
      const ok = await drive(st, {
        venue: v.B, side: v.legB.side, remaining: v.uncoveredB, ladder: openLadder(),
        tag: 'b', stepName: 'leg_b_sent', reduceOnly: false, stopOnMaintenance: true,
      });
      // a late fill of an earlier rung can over-cover B: give the excess back before declaring the pair hedged
      if (ok) {
        if (!(await fixExcessB(st))) return finish(st, 'failed', 'failed', { unhedged: { venue: v.B, qty: -v.uncoveredB() } });
        return finish(st, 'done', 'hedged');
      }
    }
    return unwindOpen(st, v);
  }

  // Undo the part of A that B did not cover (reduce-only taker when valid, ladder, then retries). Shared with the maker op.
  async function unwindOpen(st, v) {
    const excessA = () => Math.abs(st.rec[v.A]) - Math.abs(st.rec[v.B]);
    if (st.phase !== 'unwind') tell(st, `${v.B} no cubrió ${excessA().toFixed(6)} de ${v.A}; se deshace en ${v.A}`);
    st.phase = 'unwind';
    persist(st, 'running', 'unwind');
    const ok = await drive(st, {
      venue: v.A, side: OPPOSITE[v.legA.side], remaining: excessA, ladder: ESCALATION_BPS, extra: FLATTEN_EXTRA_RETRIES,
      tag: 'u', stepName: 'unwind_sent', onLadderExhausted: (left) => tell(st, `no se pudo deshacer ${left.toFixed(6)} en ${v.A}; reintentando`),
    });
    if (ok) return finish(st, 'unwound', 'unwound');
    const left = excessA();
    tell(st, `queda descubierto ${left.toFixed(6)} en ${v.A}; ${whoFixes(st)}`);
    return finish(st, 'failed', 'failed', { unhedged: { venue: v.A, qty: left } });
  }

  // Close: A walks the ladder 30 -> 100 -> 300; every increment of A is mirrored on B before the next rung.
  // If B cannot follow, A is NOT re-opened (closing wins): B keeps being closed, then alert + failed.
  async function closeLoop(st) {
    const v = pairView(st);
    for (;;) {
      if (!(await fixExcessB(st))) return finish(st, 'failed', 'failed', { unhedged: { venue: v.B, qty: -v.uncoveredB() } });
      if (v.uncoveredB() >= v.stepB / 2 && !(await closeB(st))) {
        const left = v.uncoveredB();
        tell(st, `queda descubierto ${left.toFixed(6)} en ${v.B}; ${whoFixes(st)}`);
        return finish(st, 'failed', 'failed', { unhedged: { venue: v.B, qty: left } });
      }
      if (st.verifs?.length) await drainVerifs(st, v.A); // lo que falta de A se calcula con lo verificado
      const remA = clean(st.plan.sizeA - Math.abs(st.rec[v.A]));
      if (v.aDone()) return finish(st, 'done', 'hedged');
      const rung = st.aRung + 1;
      if (st.plan.limitA != null && rung >= 1) {
        // cierre sin prisa: el límite no se alcanzó; quien lo pidió reintenta cuando el precio vuelva
        return finish(st, 'done', 'incomplete', { remaining: { [v.A]: remA, [v.B]: clean(st.plan.targetB - Math.abs(st.rec[v.B])) } });
      }
      if (rung >= ESCALATION_BPS.length) {
        const remaining = { [v.A]: remA, [v.B]: clean(st.plan.targetB - Math.abs(st.rec[v.B])) };
        alert('close_incomplete', `${v.A}:${st.asset}`, `${st.asset} (${st.owner}): cierre incompleto; quedan ${remA} en ${v.A} y ${remaining[v.B]} en ${v.B} (el par sigue cubierto)`);
        return finish(st, 'done', 'incomplete', { remaining });
      }
      st.aRung = rung;
      st.phase = 'leg_a';
      persist(st, 'running', 'leg_a');
      const size = roundSize(metaOf(st.asset, v.A), remA, 'nearest');
      await runLeg(st, { venue: v.A, side: v.legA.side, size, bps: ESCALATION_BPS[rung], limitPx: rung === 0 ? st.plan.limitA : undefined, reduceOnly: true, tag: 'a', stepName: 'leg_a_sent' });
      persist(st, 'running', 'leg_a_filled');
    }
  }

  async function closeB(st) {
    const v = pairView(st);
    if (st.phase !== 'close_b') {
      st.phase = 'hedge';
      const ok = await drive(st, { venue: v.B, side: v.legB.side, remaining: v.uncoveredB, ladder: ESCALATION_BPS, tag: 'b', stepName: 'leg_b_sent', reduceOnly: true });
      if (ok) return true;
      tell(st, `${v.A} cerró y ${v.B} no: faltan ${v.uncoveredB().toFixed(6)} por cerrar en ${v.B}`);
    }
    st.phase = 'close_b';
    persist(st, 'running', 'close_b');
    return drive(st, {
      venue: v.B, side: v.legB.side, remaining: v.uncoveredB, ladder: [ESCALATION_BPS.at(-1)], extra: FLATTEN_EXTRA_RETRIES,
      tag: 'c', stepName: 'close_b_sent', reduceOnly: true,
    });
  }

  // Single-venue reduce: flatten() and closePair when the owner only holds one venue.
  async function flattenSequence(st, reason) {
    const { venue, side, target } = st.plan;
    if (!st.before && !(await snapshot(st, [venue]))) return { ok: false };
    persist(st, 'running', 'flatten');
    const ok = await drive(st, {
      venue, side, remaining: () => target - Math.abs(st.rec[venue]), ladder: ESCALATION_BPS, extra: FLATTEN_EXTRA_RETRIES,
      tag: 'f', stepName: 'flatten_sent', reduceOnly: true,
      onLadderExhausted: (left) => tell(st, `no se pudo aplanar ${left.toFixed(6)} en ${venue} (${reason}); reintentando`),
    });
    if (!ok) tell(st, `quedan ${(target - Math.abs(st.rec[venue])).toFixed(6)} sin aplanar en ${venue} (${reason})`);
    return { ok };
  }

  function flattenPlan(asset, venue, qty, mode = 'nearest') {
    const target = roundSize(metaOf(asset, venue), Math.abs(qty), mode);
    return { venue, side: qty > 0 ? 'sell' : 'buy', target };
  }

  // ---- recovery ----
  const contaminate = async (st, why) => {
    tell(st, `no se puede retomar la operación ${st.opId}: ${why}. Activo en pausa; revisar a mano`);
    store.setPaused(st.asset, 'op_contaminated');
    await finish(st, 'failed', 'failed', { note: why });
  };

  // The order in flight when the process died is measured once, and only if nothing else was recorded on the asset meanwhile.
  // Shared with the maker op: false = contaminated (the op is closed as failed and the asset paused).
  async function measurePending(st) {
    if (!st.pending) return true;
    const { venue, side, size, clientId, sentTs, confirm } = st.pending;
    if (store.fillsSince(st.asset, st.fillSeq ?? 0, st.opId) > 0) {
      await contaminate(st, `otras operaciones registraron fills en ${st.asset} después de su orden en ${venue}`);
      return false;
    }
    let cum = clean((await readPos(venue, st.asset)) - st.before[venue]);
    let inc = clean(cum - st.rec[venue]);
    const initialAlong = side === 'buy' ? inc : -inc;
    let usedRest = false;
    if (venue === 'risex' && initialAlong < size - stepOf(st.asset, venue) / 2) {
      // Recovery must not clear a pending RISEx order from an old private-stream snapshot.
      cum = clean((await readRestPos(venue, st.asset)) - st.before[venue]);
      inc = clean(cum - st.rec[venue]);
      usedRest = true;
    }
    const along = side === 'buy' ? inc : -inc;
    const half = stepOf(st.asset, venue) / 2;
    if (along < -half || along > size + half) {
      await contaminate(st, `el cambio de posición en ${venue} (${inc}) no cuadra con su orden (${side} ${size})`);
      return false;
    }
    if (confirm && clientId) await confirmRisex(st, clientId, sentTs ?? now(), inc, {
      rest: venue === 'risex' && (usedRest || along < size - half),
    });
    record(st, venue, cum);
    return true;
  }

  async function resumeOp(op) {
    let st = null;
    try {
      st = JSON.parse(op.detail ?? 'null');
    } catch { /* unreadable detail */ }
    if (!st?.before) {
      // the snapshot is persisted before any order is sent: nothing went out
      store.updateOp(op.id, { status: 'failed', step: 'failed', detail: JSON.stringify({ ...(st ?? {}), note: 'reinicio antes de enviar nada' }) });
      return;
    }
    // A maker op in its maker phase: first cancel its resting order by id (confirmed), then measure and cover / undo
    if (st.plan?.maker?.phase === 'maker') return void (await makerOps.resume(op, st));
    if (!(await measurePending(st))) return;
    // Re-base: from now on deltas are measured against the current positions.
    for (const v of VENUES) {
      if (st.before[v] != null) {
        const current = v === 'risex' ? await readRestPos(v, st.asset) : await readPos(v, st.asset);
        st.before[v] = clean(current - st.rec[v]);
      }
    }
    st.fillSeq = store.fillSeq(st.asset);
    persist(st, 'running');

    if (op.kind === 'leg') return void (await finish(st, 'done', 'done'));
    if (op.kind === 'flatten' || st.plan.mode === 'single') {
      const { ok } = await flattenSequence(st, 'reanudación');
      return void (await finish(st, ok ? 'done' : 'failed', ok ? 'done' : 'failed'));
    }
    if (st.plan.mode === 'close') return void (await closeLoop(st));
    const v = pairView(st);
    if (Math.abs(st.rec[v.A]) < v.stepA / 2 && Math.abs(st.rec[v.B]) < v.stepB / 2) {
      const r = st.phase === 'unwind' ? 'unwound' : 'failed';
      return void (await finish(st, r, r));
    }
    await hedgeOpen(st);
  }

  // Finish every open op on this asset before anything new runs on it. If that is impossible the asset is paused
  // ('op_stuck') and the new op is refused: its basis (positions vs attribution) would be wrong.
  async function recoverOpen(asset) {
    for (const op of store.openOps().filter((o) => o.asset === asset)) {
      try {
        await resumeOp(op);
      } catch (e) {
        store.setPaused(asset, 'op_stuck');
        alert('leg_unhedged', asset, `${asset}: la operación ${op.id} sigue abierta y no se pudo retomar (${e.message}); activo en pausa, nada nuevo se ejecuta en ${asset}`);
        throw new ExecutorRefused('op_stuck', `${asset}: operación ${op.id} pendiente de recuperar`);
      }
    }
  }

  const guarded = (asset, fn) => enqueue(asset, async () => {
    await recoverOpen(asset);
    const sent0 = sentOrders.get(asset) ?? 0;
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ExecutorRefused) throw e;
      // Red only if an order went out: a false "unhedged" before anything was sent would bury the real ones.
      if ((sentOrders.get(asset) ?? 0) === sent0) {
        alert('executor_error', asset, `${asset}: error antes de enviar ninguna orden (${e.message}); no se ha tocado ninguna posición`);
      } else {
        alert('leg_unhedged', asset, `${asset}: estado desconocido tras un error (${e.message}); se intenta recuperar la operación`);
      }
      try {
        await recoverOpen(asset); // in-process retry; on failure the asset is paused and the op stays open
      } catch { /* already alerted */ }
      throw e;
    }
  });

  // Size an opening pair: both legs equal, rounded to the coarser venue's step first, >= RISEx's minimum.
  function planOpenSize(asset, size) {
    const coarse = stepOf(asset, 'txflow') >= stepOf(asset, 'risex') ? 'txflow' : 'risex';
    const sizeA = roundSize(metaOf(asset, 'risex'), roundSize(metaOf(asset, coarse), size, 'down'), 'down');
    if (!(sizeA > 0)) throw new ExecutorRefused('bad_size', `tamaño ${size} por debajo del step de ${coarse}`);
    const minA = metaOf(asset, 'risex').minSize;
    if (minA > 0 && sizeA < minA - 1e-12) {
      throw new ExecutorRefused('bad_size', `tamaño ${size} → ${sizeA} (paso de ${coarse}) por debajo del mínimo de RISEx ${minA}`);
    }
    return sizeA;
  }

  // Un cierre se dimensiona con la contabilidad del dueño. Si la cuenta no tiene esa posición (un fill que llegó tarde a una op ya
  // cerrada, un cierre a mano en la web), las reduce_only las rechaza el venue una y otra vez (XAU, 24/25-nov-2026: ~1.330 cierres
  // al día durante 15 h). Antes de enviar nada: en cada venue, lo que queda para este dueño (posición leída menos la línea base y
  // menos lo de los demás dueños) debe tener su signo y al menos su tamaño. Si no, tras releer por REST, el activo queda en pausa,
  // aviso rojo y 'position_mismatch' sin ninguna orden. Sin línea base (cuenta aún sin conciliar) no se comprueba.
  async function verifyCloseBasis(asset, owner, owned) {
    const check = async (read) => {
      const missing = [];
      const seen = [];
      for (const v of VENUES) {
        const q = owned[v];
        const step = stepOf(asset, v);
        if (Math.abs(q) < step / 2) continue;
        const baseline = store.baseline(v, asset);
        if (baseline == null) continue;
        const actual = await read(v, asset);
        seen.push(`${v} ${actual} (el bot cuenta ${q})`);
        const left = clean(actual - baseline - (store.ownedQty(v, asset) - q));
        if (Math.sign(left) !== Math.sign(q) || Math.abs(left) < Math.abs(q) - step / 2) missing.push(v);
      }
      return { missing, seen };
    };
    // una lectura que falla no bloquea un cierre (cerrar siempre gana): se sigue como antes y la op mide sus posiciones
    const safe = async (read) => {
      try { return await check(read); } catch (e) {
        try { log(`[op] ${asset}: no se pudo comprobar la posición antes de cerrar (${e?.message ?? e}); se cierra igualmente`); } catch { /* el log nunca rompe */ }
        return null;
      }
    };
    let r = await safe(readPos);
    for (let attempt = 0; r?.missing.length && attempt < 3; attempt++) {
      await sleep(1000);
      r = await safe(readRestPos);
    }
    if (!r?.missing.length) return;
    store.setPaused(asset, 'position_mismatch');
    alert('external_change', `close:${asset}`, `${asset} (${owner}): no se cierra; la cuenta no tiene lo que el bot cuenta en ${r.missing.join(' y ')}. Posiciones: ${r.seen.join('; ')}. Si alguna pata sigue abierta está SIN CUBRIR: ciérrala a mano. Activo en pausa: corrige la contabilidad antes de reanudar.`);
    throw new ExecutorRefused('position_mismatch', `${asset}: la posición del venue no contiene lo que ${owner} quiere cerrar (${r.seen.join('; ')})`);
  }

  // Close every position of an owner on an asset. useMaker: try a RISEx post-only leg first (maker.js), falling back to taker.
  const checkFirst = (first) => {
    if (!VENUES.includes(first)) throw new ExecutorRefused('bad_first', `first inválido: ${first}`);
  };

  async function closeImpl({ asset, owner, fraction, useMaker, shouldContinue, first = 'risex', limitPx, keepRest = false }) {
    if (!(fraction > 0 && fraction <= 1)) throw new ExecutorRefused('bad_fraction', `fracción inválida: ${fraction}`);
    checkOwner(owner);
    checkFirst(first);
    const mR = metaOf(asset, 'risex');
    const mT = metaOf(asset, 'txflow');
    return guarded(asset, async () => {
        // TxFlow con el mercado bloqueado: cerrar RISEx primero dejaría TxFlow al aire; se empieza por TxFlow (si dice que no,
        // RISEx no se toca y el par sigue cubierto). La maker no se pone.
        let lead = first;
        if (txflowBlocked(asset)) {
          if (useMaker) refuseIfTxflowBlocked(asset, 'pone la maker de RISEx para cerrar');
          if (lead === 'risex') {
            if (limitPx != null) refuseIfTxflowBlocked(asset, 'cierra con límite empezando por RISEx');
            lead = 'txflow';
            try { log(`[op] ${asset}: TxFlow tiene el mercado bloqueado; el cierre de ${owner} empieza por TxFlow`); } catch { /* el log nunca rompe */ }
          }
        }
        const qR = store.ownedQty('risex', asset, owner);
        const qT = store.ownedQty('txflow', asset, owner);
        const mode = fraction === 1 ? 'nearest' : 'down';
        const sizeR = roundSize(mR, Math.abs(qR) * fraction, mode);
        const sizeT = roundSize(mT, Math.abs(qT) * fraction, mode);
        const [sizeA, targetB] = lead === 'txflow' ? [sizeT, sizeR] : [sizeR, sizeT];
        if (!(sizeA > 0) && !(targetB > 0)) throw new ExecutorRefused('nothing_to_close', `${owner} no tiene posición en ${asset}`);
        await verifyCloseBasis(asset, owner, { risex: qR, txflow: qT });
        if (!(sizeA > 0) || !(targetB > 0)) {
          // the owner holds only one venue (e.g. after an unwind): close just that one
          const venue = sizeR > 0 ? 'risex' : 'txflow';
          const q = venue === 'risex' ? qR : qT;
          const st = begin('close', asset, owner, { mode: 'single', ...flattenPlan(asset, venue, q * fraction, mode) });
          const { ok } = await flattenSequence(st, 'cierre');
          return finish(st, ok ? 'done' : 'failed', ok ? 'hedged' : 'failed', ok ? {} : { unhedged: { venue, qty: st.plan.target - Math.abs(st.rec[venue]) } });
        }
        const legR = { venue: 'risex', side: qR > 0 ? 'sell' : 'buy' };
        const legT = { venue: 'txflow', side: qT > 0 ? 'sell' : 'buy' };
        const [legA, legB] = lead === 'txflow' ? [legT, legR] : [legR, legT];
        const useMakerNow = useMaker && fraction === 1;
        const st = begin('close', asset, owner, { mode: 'close', fraction, sizeA, targetB, legA, legB, ...(limitPx != null ? { limitA: limitPx } : {}), ...(useMakerNow ? { maker: { phase: 'maker' }, ...(keepRest ? { keepRest: true } : {}) } : {}) });
        if (useMakerNow) return makerOps.run(st, shouldContinue ?? (() => true));
        if (!(await snapshot(st, VENUES))) return finish(st, 'failed', 'failed', { note: 'sin posiciones iniciales: nada enviado' });
        return closeLoop(st);
    });
  }

  const mk = { ...MAKER_DEFAULTS, ...maker };
  let stopping = false;
  const makerGate = () => {
    if (!mk.enabled) throw new ExecutorRefused('maker_disabled', 'la pata maker está desactivada (FS_MAKER_ENABLED=0)');
    if (stopping) throw new ExecutorRefused('stopping', 'el motor se está parando: no se abren operaciones maker nuevas');
  };
  const makerOps = createMaker({
    venues, store, alert, sleep, now, cfg: mk,
    x: {
      metaOf, stepOf, persist, record, finish, snapshot, drive, readPos, reportError, tell, pairView, unwindOpen, closeLoop, fixExcessB,
      openLadder, ESCALATION_BPS, OPPOSITE, clientIdFor, contaminate, measurePending, isStopping: () => stopping,
    },
  });

  return {
    async openPair({ asset, size, longVenue, owner, idempotencyKey, first = 'risex', limitPx }) {
      if (!(size > 0) || !Number.isFinite(size)) throw new ExecutorRefused('bad_size', `tamaño inválido: ${size}`);
      if (longVenue !== 'risex' && longVenue !== 'txflow') throw new ExecutorRefused('bad_venue', `longVenue inválido: ${longVenue}`);
      checkOwner(owner);
      checkFirst(first);
      // Round to the coarser venue's step first so both legs can be equal (live: 0.0025 → RISEx 0.0025 vs TxFlow 0.003).
      const sizeA = planOpenSize(asset, size);
      return guarded(asset, async () => {
        // con TxFlow primero no hace falta: si TxFlow dice que no, RISEx no se toca (y si acepta, el bloqueo se levanta)
        if (first === 'risex') refuseIfTxflowBlocked(asset, 'abre empezando por RISEx');
        const expectedBefore = await verifyRecentClose(asset, owner);
        const release = await admit(asset, 'risex', sizeA, owner);
        try {
          await runHook(asset);
          if (idempotencyKey != null && store.seenIdempotencyKey(idempotencyKey)) {
            throw new ExecutorRefused('duplicate', `orden repetida (${idempotencyKey})`);
          }
          const legA = { venue: first, side: longVenue === first ? 'buy' : 'sell' };
          const legB = { venue: first === 'risex' ? 'txflow' : 'risex', side: OPPOSITE[legA.side] };
          const st = begin('pair', asset, owner, { mode: 'open', size, sizeA, bpsA: limits.maxSlippageBps, legA, legB, ...(limitPx != null ? { limitA: limitPx } : {}) });
          st.expectedBefore = expectedBefore;
          return await openSequence(st);
        } finally {
          release();
        }
      });
    },

    // status: 'hedged' (closed as asked), 'incomplete' (ladder exhausted, pair still covered; `remaining` says how
    // much), 'failed' (B could not follow A; `unhedged` says what is left).
    async closePair({ asset, owner, fraction = 1, first, limitPx }) {
      return closeImpl({ asset, owner, fraction, useMaker: false, first, limitPx });
    },

    // Opening with a RISEx post-only maker leg covered at taker on TxFlow (see maker.js). shouldContinue(): the entry
    // condition still holds (the op stops placing orders when it does not).
    async openPairMaker({ asset, size, longVenue, owner, idempotencyKey, shouldContinue = () => true }) {
      makerGate();
      if (!(size > 0) || !Number.isFinite(size)) throw new ExecutorRefused('bad_size', `tamaño inválido: ${size}`);
      if (longVenue !== 'risex' && longVenue !== 'txflow') throw new ExecutorRefused('bad_venue', `longVenue inválido: ${longVenue}`);
      checkOwner(owner);
      const sizeA = planOpenSize(asset, size);
      return guarded(asset, async () => {
        refuseIfTxflowBlocked(asset, 'pone la maker de RISEx');
        const expectedBefore = await verifyRecentClose(asset, owner);
        const release = await admit(asset, 'risex', sizeA, owner);
        try {
          await runHook(asset);
          if (idempotencyKey != null && store.seenIdempotencyKey(idempotencyKey)) {
            throw new ExecutorRefused('duplicate', `orden repetida (${idempotencyKey})`);
          }
          const legA = { venue: 'risex', side: longVenue === 'risex' ? 'buy' : 'sell' };
          const legB = { venue: 'txflow', side: OPPOSITE[legA.side] };
          const st = begin('pair', asset, owner, { mode: 'open', size, sizeA, bpsA: limits.maxSlippageBps, legA, legB, maker: { phase: 'maker' } });
          st.expectedBefore = expectedBefore;
          return await makerOps.run(st, shouldContinue);
        } finally {
          release();
        }
      });
    },

    // Closing with a maker leg first; whatever it does not close is closed at taker (closing always wins over any cap).
    // keepRest: what the maker does not close stays open and covered ('incomplete'), for a caller that only wants to close at
    // a price (the bands: the rest waits for the next band instead of closing at market).
    async closePairMaker({ asset, owner, shouldContinue = () => true, keepRest = false }) {
      makerGate();
      return closeImpl({ asset, owner, fraction: 1, useMaker: true, shouldContinue, keepRest });
    },

    async placeLeg({ asset, venue, side, size, tif = 'Ioc', limitPx, reduceOnly = false, owner }) {
      if (side !== 'buy' && side !== 'sell') throw new ExecutorRefused('bad_side', `lado inválido: ${side}`);
      if (tif !== 'Ioc') throw new ExecutorRefused('bad_tif', `solo IOC en esta fase (recibido ${tif})`);
      checkOwner(owner);
      const sz = roundSize(metaOf(asset, venue), size, 'down');
      if (!(sz > 0)) throw new ExecutorRefused('bad_size', `tamaño ${size} por debajo del step de ${venue}`);
      return guarded(asset, async () => {
        // una pata que abre en RISEx no tendría cobertura posible mientras TxFlow tiene el mercado bloqueado
        if (venue === 'risex' && !reduceOnly) refuseIfTxflowBlocked(asset, 'abre una pata en RISEx');
        let release = () => {};
        let expectedBefore = null;
        if (!reduceOnly) {
          expectedBefore = await verifyRecentClose(asset, owner);
          release = await admit(asset, venue, sz, owner);
          await runHook(asset);
        }
        try {
          const st = begin('leg', asset, owner, { venue, side, size: sz, tif, limitPx: limitPx ?? null, reduceOnly });
          st.expectedBefore = expectedBefore;
          if (!(await snapshot(st, [venue]))) return { opId: st.opId, filled: 0, status: (await finish(st, 'failed', 'failed')).status };
          const { error } = await runLeg(st, { venue, side, size: sz, bps: limits.maxSlippageBps, limitPx, tif, reduceOnly: Boolean(reduceOnly), tag: 'l', stepName: 'leg_sent' });
          const filled = st.rec[venue];
          const ok = !(error && Math.abs(filled) < stepOf(asset, venue) / 2);
          await finish(st, ok ? 'done' : 'failed', ok ? 'done' : 'failed');
          return { opId: st.opId, filled, status: ok ? 'done' : 'failed' };
        } finally {
          release();
        }
      });
    },

    // qty: signed exposure to remove (positive = long, sold). Never capped. Bounded per call: if it cannot
    // flatten it alerts and returns flat:false so the watchdog calls again.
    async flatten({ asset, venue, qty, owner, reason = '' }) {
      if (!Number.isFinite(qty) || qty === 0) throw new ExecutorRefused('bad_size', `cantidad inválida: ${qty}`);
      checkOwner(owner);
      metaOf(asset, venue);
      return guarded(asset, async () => {
        if (reason === 'watchdog') {
          const held = store.ownedQty(venue, asset, owner);
          if (Math.sign(held) !== Math.sign(qty) || Math.abs(qty) > Math.abs(held) + stepOf(asset, venue) / 2) {
            throw new ExecutorRefused('stale_flatten', `${asset}: el tamaño atribuido a ${owner} cambió antes de aplanar`);
          }
          for (const v of VENUES) {
            const baseline = store.baseline(v, asset);
            if (baseline == null) throw new ExecutorRefused('position_mismatch', `${asset}: falta la línea base de ${v}`);
            const actual = await readPos(v, asset);
            const expected = clean(store.ownedQty(v, asset) + baseline);
            if (Math.abs(actual - expected) >= stepOf(asset, v) / 2) {
              store.setPaused(asset, 'position_mismatch');
              alert('external_change', `watchdog:${v}:${asset}`, `${asset}: ${v} indica ${actual}, pero la contabilidad suma ${expected}. No se aplana automáticamente.`);
              throw new ExecutorRefused('position_mismatch', `${asset}: posición de ${v} no conciliada antes de aplanar`);
            }
          }
        }
        const st = begin('flatten', asset, owner, { reason, ...flattenPlan(asset, venue, qty) });
        const { ok } = await flattenSequence(st, reason);
        await finish(st, ok ? 'done' : 'failed', ok ? 'done' : 'failed');
        return { opId: st.opId, filled: st.rec[venue], flat: ok };
      });
    },

    // Call at startup before anything else: finishes or closes every op a crash left open.
    // An op that cannot be recovered leaves its asset paused ('op_stuck') with an alert.
    async resume() {
      const assets = [...new Set(store.openOps().map((op) => op.asset))];
      await Promise.all(assets.map((a) => enqueue(a, () => recoverOpen(a)).catch(() => {})));
    },

    // Retries the in-queue recovery of this asset's open ops (the watchdog calls it every tick). Refusals were
    // already alerted by recoverOpen, so they are swallowed here.
    async recover(asset) {
      await enqueue(asset, () => recoverOpen(asset)).catch((e) => {
        if (!(e instanceof ExecutorRefused)) throw e;
      });
    },

    // Engine shutdown: maker ops wind down within seconds (cancel + confirm + cover / undo) and no new one starts.
    requestStop() {
      stopping = true;
    },

    busy: (asset) => (queues.get(asset)?.n ?? 0) > 0,

    // { since, until, message } mientras TxFlow tiene bloqueado el mercado de ese activo; null si no
    txflowBlocked: (asset) => txflowBlocked(asset),
  };
}
