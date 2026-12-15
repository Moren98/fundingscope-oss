// Pata maker en RISEx (post-only) cubierta a taker en TxFlow. Vive DENTRO del ejecutor (executor.js la cablea como
// openPairMaker / closePairMaker): comparte su persistencia, su escalera de deslizamiento y su recuperación. Reglas:
//
//  1. Antes de enviar se persiste la op y la orden (cloid, precio, tamaño) y se graba en op_orders. El tamaño es múltiplo
//     del step de TxFlow (el más grueso) y >= el mínimo de RISEx (solo al abrir; cerrar es reduce-only).
//  2. Mientras la orden vive se mide cada pollMs el delta de posición de RISEx Y los fills de esa orden por client_order_id
//     (trade-history); vale el mayor de los dos en la dirección de la orden (el más retrasado subestima) y si discrepan más de
//     un step durante >5 s se avisa. En cuanto lo descubierto llega a 1 step de TxFlow se cubre a taker en TxFlow con la
//     escalera (30 -> 100 -> 300 pb) a la vez que se cancela la maker: así lo descubierto no sigue creciendo durante la
//     escalera (<= 1 step + lo que llegue hasta confirmar la cancelación). Si la cobertura tarda más de coverBudgetMs, aviso rojo.
//  3. Vida máxima lifeMs (o hasta que shouldContinue() deje de cumplirse). Al terminar: cancelar -> confirmar que ya no
//     existe (GET /v1/orders/open, 2 lecturas sin la orden pasada la gracia de indexación) -> medir hasta que se estabilice
//     (los fills pueden llegar DURANTE la cancelación) -> cubrir lo nuevo. Residuo < 1 step de TxFlow al abrir: se DESHACE en
//     RISEx con reduce-only taker (nunca abre más exposición ni choca con el mínimo de RISEx para órdenes que abren); si el
//     venue rechazara ese polvo, queda dentro de la tolerancia del vigilante y avisa. Resultado: |RISEx + TxFlow| < 1 step.
//  4. Cancelación fallida o de estado desconocido = la orden sigue viva: se reintenta (cancelTries) y, como último recurso,
//     cancel-all del mercado con alerta roja (cancelaría también otras órdenes en reposo en ese mercado). Mientras la cancelación
//     no se confirma la orden se da por VIVA: un guardián sigue midiendo (posición + fills por cloid) y cubriendo a taker en
//     TxFlow cada pollMs, y se reintenta la cancelación, hasta stuckMs (2 min por defecto). Si aun así no se confirma, la op NO
//     se cierra: lanza MakerStuck, el activo queda en pausa (op_stuck, nada nuevo se ejecuta en él) y recover() la reintenta
//     (cada reintento vuelve a medir y cubrir de inmediato).
//  5. Si la cobertura en TxFlow falla tras toda la escalera: se cancela la maker (ya en curso) y se deshace lo no cubierto en
//     RISEx con reduce-only taker (el mismo unwind del par taker). Al cerrar, cerrar siempre gana: lo que la maker no cierre
//     lo cierra el cierre taker (closeLoop) con sus topes exentos.
//  6. resume(): primero cancelar por id (con cancel-all como último recurso) y confirmar, luego medir y cubrir o deshacer.
//  7. Rechazo post-only (cruzaría): se reintenta con el libro nuevo hasta rejectRetries; si no, se abandona. Reprecio =
//     cancelar con confirmación -> medir -> cubrir -> orden nueva, hasta maxReprices.
//  8. TxFlow con el mercado del activo bloqueado («instrument <n> is not allowed», ver executor.js): el ejecutor no deja empezar
//     ninguna op maker en ese activo. Dentro de una op, la cobertura rechazada agota la escalera y la termina (regla 5): no hay
//     reprecio posible con el bloqueo puesto (las ops de un activo van en cola y solo un rechazo de esta op puede ponerlo).
//
// Parada del motor: executor.requestStop() hace que toda op maker termine en segundos (cancelar, confirmar, cubrir o deshacer):
// una orden viva no debe quedarse en el venue con el motor parado.
//
// Limitaciones aceptadas: una operación manual en la web del mismo activo durante la op se atribuiría mal (el delta de
// posición no distingue origen); los sondeos de posiciones / órdenes respetan pollMs (los 429 son 'unavailable': se reintentan
// en el siguiente sondeo).

import { roundSize, roundPx } from './assets.js';

export const MAKER_DEFAULTS = {
  enabled: false, // FS_MAKER_ENABLED=0: interruptor global
  lifeMs: 20_000, // vida máxima de una orden maker
  pollMs: 1000, // intervalo de medición (posiciones + órdenes abiertas)
  coverBudgetMs: 3000, // tiempo máximo con >= 1 step sin cubrir antes del aviso rojo
  rejectRetries: 3, // K: reintentos tras un rechazo post-only
  maxReprices: 2, // órdenes adicionales tras la primera
  cancelWaitMs: 8000, // tope de espera de una pasada de cancelación
  cancelTries: 5, // intentos de cancelar por id antes del cancel-all
  placeGraceMs: 2500, // una orden recién enviada puede tardar en aparecer en las abiertas
  // Una orden que NUNCA salió en las abiertas no prueba nada con su ausencia: puede seguir sin indexar y viva. En real (XAU,
  // 24-nov-2026 13:09) una venta maker de 4 no salió en 2,5 s, se dio por desaparecida con 0 fills y se llenó al segundo siguiente:
  // TxFlow quedó -4 sin cubrir 3,5 h. Su ausencia solo cuenta pasado este margen.
  unseenGraceMs: 10_000,
  settleMinMs: 3000, // tras darla por terminada se mide al menos este tiempo (los fills llegan con retraso) y se confirma por REST
  adverseBps: 1.5, // movimiento adverso del precio de cobertura (TxFlow) desde que se colocó la orden: la cancela y recoloca (0 = apagado)
  // ticks por delante del mejor precio de su lado, sin cruzar (0 = unirse al mejor). En RISEx XAU el mejor nivel lo ocupa un creador
  // de mercado con ~20 XAU: unirse a él deja la orden al final de la cola y casi nunca se ejecuta (4 de 31 órdenes, 13-15 nov 2026).
  improveTicks: 1,
  adverseStaleMs: 10_000, // el último spread grabado no puede ser más viejo para fiarse de él
  stuckMs: 120_000, // con la cancelación sin confirmar: se sigue midiendo y cubriendo este tiempo antes de lanzar MakerStuck
};

const A = 'risex';
const B = 'txflow';
const VENUES = [A, B];
const clean = (n) => Number(n.toFixed(10));
const isFull = (o) => o.size > 0 && o.filled >= o.size * (1 - 1e-9); // una orden llena del todo ya no puede dar más fills
const ORDER_FILLS_MARGIN_MS = 5000; // el reloj del venue puede ir por detrás del nuestro: se lee hasta unos segundos antes de colocar

export class MakerStuck extends Error {
  constructor(message) {
    super(message);
    this.name = 'MakerStuck';
  }
}

export function createMaker({ venues, store, alert, sleep, now, cfg, x }) {
  const c = { ...MAKER_DEFAULTS, ...cfg };

  // ---- vista de una op maker (quién es A / B, objetivos y lo que falta) ----
  function view(st) {
    const { legA, legB, mode } = st.plan;
    const closing = mode === 'close';
    const metaA = x.metaOf(st.asset, A);
    const metaB = x.metaOf(st.asset, B);
    const recA = () => Math.abs(st.rec[A]);
    const recB = () => Math.abs(st.rec[B]);
    // B solo cubre pasos enteros de TxFlow (el residuo de A, < 1 step, se deshace): 'down'
    const goalB = () => {
      const whole = roundSize(metaB, recA(), 'down');
      return closing ? Math.min(whole, st.plan.targetB) : whole;
    };
    return {
      legA, legB, closing, metaA, metaB, stepA: x.stepOf(st.asset, A), stepB: x.stepOf(st.asset, B), sideA: legA.side,
      recA, recB, goalB, uncovered: () => clean(goalB() - recB()), remainingA: () => clean(st.plan.sizeA - recA()),
      minOrder: closing ? 0 : metaA.minSize, ladder: closing ? x.ESCALATION_BPS : x.openLadder(),
    };
  }
  const dirOf = (v) => (v.sideA === 'buy' ? 1 : -1);
  const initMaker = (st) => {
    st.maker ??= { n: 0, rejects: 0, placements: 0, orders: [], unhedgedSince: null, mismatchSince: null, mismatchAlerted: false };
    return st.maker;
  };

  // ---- observación: delta de posición + fills de la orden, cruzados ----
  // Espera hasta `ms`, pero despierta antes si el canal privado de RISEx avisa de un cambio (fill o posición): así la cobertura en TxFlow
  // sale en cuanto la maker se ejecuta y no al siguiente sondeo (RISEx se mueve ~1 s antes que TxFlow: cubrir un segundo tarde es cubrir
  // con TxFlow ya movido). Devuelve true si despertó antes de tiempo. Sin canal privado (o caído) es un sleep(ms) normal y devuelve false.
  async function waitA(ms) {
    const wait = venues[A].waitForPositionChange;
    if (!wait) { await sleep(ms); return false; }
    const t0 = now();
    await wait.call(venues[A], ms);
    return now() - t0 < ms - 5;
  }

  async function fillsCum(st, v, rest = false) {
    let total = 0;
    for (const o of st.maker.orders) {
      if (!o.final) o.filled = (await venues[A].orderFills(st.asset, o.cloid, o.placedTs - ORDER_FILLS_MARGIN_MS, rest ? { rest: true } : undefined)).qty;
      total += o.filled;
    }
    return total * dirOf(v);
  }
  // rest: lee la cuenta y el historial de fills por REST (no el canal privado, que puede ir por detrás o estar caído)
  async function observe(st, v, { rest = false } = {}) {
    let delta = null;
    let fills = null;
    try {
      delta = clean(((await venues[A].positions({ urgent: true, ...(rest ? { rest: true } : {}) })).get(st.asset) ?? 0) - st.before[A]);
    } catch (e) { x.reportError(e, A, st.asset); }
    try { fills = await fillsCum(st, v, rest); } catch (e) { x.reportError(e, A, st.asset); }
    const known = [delta, fills].filter((q) => q !== null);
    if (!known.length) return null;
    // vale el mayor de los dos en valor absoluto: el más retrasado subestima, nunca sobrestima
    const cum = known.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
    const m = st.maker;
    if (delta !== null && fills !== null && Math.abs(delta - fills) >= v.stepA / 2 - 1e-12) {
      m.mismatchSince ??= now();
      if (!m.mismatchAlerted && now() - m.mismatchSince > 5000) {
        m.mismatchAlerted = true;
        alert('maker_measure_mismatch', st.asset, `${st.asset}: la posición de RISEx (${delta}) y los fills de la orden maker (${fills}) no coinciden desde hace más de 5 s; se usa el mayor (${cum})`);
      }
    } else m.mismatchSince = null;
    return { cum, delta, fills };
  }
  // registra el incremento (solo crece en la dirección de la orden)
  function recordA(st, v, obs) {
    if (!obs) return;
    if ((obs.cum - st.rec[A]) * dirOf(v) >= v.stepA / 2 - 1e-12) x.record(st, A, clean(obs.cum));
  }
  // medir hasta que dos lecturas seguidas coincidan (tras cancelar: los fills y la posición pueden llegar con retraso)
  // minUntil: no da la medida por buena antes de ese instante (aunque dos lecturas coincidan); la última lectura va por REST
  async function measureStable(st, v, minUntil = 0) {
    let prev = null;
    const pause = Math.max(250, c.pollMs / 2);
    const tries = 6 + Math.ceil(Math.max(0, minUntil - now()) / pause);
    for (let i = 0; i < tries; i++) {
      const obs = await observe(st, v);
      recordA(st, v, obs);
      const sig = obs ? obs.cum : null;
      if (prev !== null && sig !== null && Math.abs(sig - prev) < v.stepA / 2 && now() >= minUntil) break;
      prev = sig;
      await sleep(pause);
    }
    if (minUntil > 0) recordA(st, v, await observe(st, v, { rest: true }));
  }

  async function openOrdersSafe(st) {
    let open;
    try { open = await venues[A].openOrders(st.asset); } catch (e) { x.reportError(e, A, st.asset); return null; }
    for (const o of st.maker?.orders ?? []) if (!o.seen && open.some((r) => r.cloid === o.cloid)) o.seen = true;
    return open;
  }
  // desde cuándo su ausencia de las abiertas cuenta como «ya no existe»: la vista (o llena del todo: su ausencia está explicada)
  // hace placeGraceMs; la nunca vista, unseenGraceMs
  const explained = (o) => o.seen || isFull(o);
  const goneFrom = (o) => (o.placedTs ?? 0) + (explained(o) ? c.placeGraceMs : Math.max(c.placeGraceMs, c.unseenGraceMs));

  // ---- colocar (persistido ANTES de enviar) ----
  // Precio de la orden maker: el mejor de su lado mejorado improveTicks ticks si la horquilla deja sitio (con horquilla de 1 tick, o
  // sin tick conocido, se une al mejor). Nunca toca el precio contrario: sigue siendo post-only y no cruza.
  function makerPx(st, v, book) {
    const best = v.sideA === 'buy' ? book.bid : book.ask;
    const tick = x.metaOf(st.asset, A)?.tick;
    const want = Number.isInteger(c.improveTicks) ? c.improveTicks : 0;
    if (!(want > 0) || !(tick > 0) || !(book.ask > book.bid)) return best;
    const room = Math.round((book.ask - book.bid) / tick) - 1; // ticks libres dentro de la horquilla
    const n = Math.min(want, room);
    if (!(n > 0)) return best;
    const meta = x.metaOf(st.asset, A);
    const px = v.sideA === 'buy' ? roundPx(meta, book.bid + n * tick, 'sell') : roundPx(meta, book.ask - n * tick, 'buy');
    return v.sideA === 'buy' ? Math.min(px, book.ask - tick) : Math.max(px, book.bid + tick);
  }

  async function placeOrder(st, v, size) {
    const m = st.maker;
    let book;
    try { book = await venues[A].book(st.asset, { urgent: true }); } catch (e) { x.reportError(e, A, st.asset); return 'rejected'; }
    const px = makerPx(st, v, book);
    m.n += 1;
    const cloid = x.clientIdFor(A, st.opId, `m${m.n}`);
    const order = { cloid, side: v.sideA, px, size, placedTs: now(), filled: 0, final: false, baseHedge: hedgePx(st, v) };
    m.orders.push(order);
    st.px[A] = px;
    st.feeKind = { ...(st.feeKind ?? {}), [A]: 'maker' };
    x.persist(st, 'running', 'maker_sent'); // regla 1: antes de enviar
    store.recordOrder({ venue: A, cloid, opId: st.opId, asset: st.asset, side: v.sideA, size, ts: now(), reduceOnly: Boolean(v.closing) });
    try {
      await venues[A].place({ asset: st.asset, side: v.sideA, size, limitPx: px, tif: 'Alo', reduceOnly: v.closing, clientId: cloid });
      m.placements += 1;
      return 'placed';
    } catch (e) {
      const kind = x.reportError(e, A, st.asset);
      if (kind === 'rejected' || kind === 'maintenance') {
        // el venue dijo que no: se confirma que no hay nada en reposo antes de darla por rechazada
        const open = await openOrdersSafe(st);
        if (open?.some((o) => o.cloid === cloid)) { m.placements += 1; return 'placed'; }
        order.final = true;
        store.markOrderRejected(A, cloid);
        x.persist(st, 'running', 'maker_rejected');
        return 'rejected';
      }
      m.placements += 1;
      return 'placed'; // timeout / red / local: puede existir; se vigila y se cancela
    }
  }

  // ---- cobertura en TxFlow (taker, escalera) ----
  // Las coberturas de UNA op se serializan (el guardián y el flujo principal pueden pedirla a la vez): dentro del cerrojo se
  // recalcula lo descubierto, así nunca se cubre dos veces lo mismo.
  const coverTails = new WeakMap();
  function coverNow(st, v) {
    const prev = coverTails.get(st) ?? Promise.resolve();
    const run = prev.then(() => coverLocked(st, v));
    coverTails.set(st, run.catch(() => {}));
    return run;
  }
  async function coverLocked(st, v) {
    if (v.uncovered() < v.stepB / 2) { st.maker.unhedgedSince = null; return true; }
    const m = st.maker;
    m.unhedgedSince ??= now();
    st.phase = 'hedge';
    const ok = await x.drive(st, {
      venue: B, side: v.legB.side, remaining: v.uncovered, ladder: v.ladder, tag: 'b', stepName: 'leg_b_sent',
      reduceOnly: v.closing ? undefined : false, stopOnMaintenance: true,
    });
    if (now() - m.unhedgedSince > c.coverBudgetMs) {
      x.tell(st, `la cobertura en ${B} tardó ${((now() - m.unhedgedSince) / 1000).toFixed(1)} s (presupuesto ${c.coverBudgetMs / 1000} s)`);
    }
    if (ok) m.unhedgedSince = null;
    return ok;
  }

  // ---- cancelar y CONFIRMAR que ya no existe ----
  async function cancelOurs(st) {
    const live = () => st.maker.orders.filter((o) => !o.final);
    if (!live().length) return 'gone';
    const mine = (open) => open.filter((o) => live().some((l) => l.cloid === o.cloid));
    const readyAt = () => Math.max(...live().map(goneFrom));
    let sweptUnseen = false;
    for (let attempt = 0; attempt < c.cancelTries; attempt++) {
      const open = await openOrdersSafe(st);
      if (open) {
        const rest = mine(open);
        if (!rest.length) {
          // ausente: solo cuenta pasada la gracia de indexación desde el envío (más larga si nunca salió en las abiertas)
          const wait = readyAt() - now();
          if (wait > 0) { await sleep(wait); continue; }
          // nunca vista y sin llenar: su ausencia no prueba nada y sin verla no hay id que cancelar. Un cancel-all del mercado (no
          // depende del índice de abiertas) la mata si sigue viva; lo que se llenara antes lo mide settle
          if (!sweptUnseen && live().some((o) => !explained(o))) {
            sweptUnseen = true;
            x.tell(st, `la orden maker de ${A} nunca salió en las abiertas en ${Math.round(c.unseenGraceMs / 1000)} s; se cancelan las órdenes en reposo del mercado por si sigue viva`);
            try { await venues[A].cancelAll(st.asset); } catch (e) { x.reportError(e, A, st.asset); }
            await sleep(Math.min(c.pollMs, 1000));
            continue;
          }
          return 'gone';
        }
        for (const o of rest) {
          try { await venues[A].cancelOrder(st.asset, o); } catch (e) { x.reportError(e, A, st.asset); } // estado desconocido: se relee
        }
      }
      await sleep(Math.min(c.pollMs, 1000));
    }
    // último recurso: cancel-all del mercado (cancela también otras órdenes en reposo ahí) y alerta roja
    alert('maker_cancel_failed', st.asset, `${st.asset}: no se pudo confirmar la cancelación de la orden maker de RISEx tras ${c.cancelTries} intentos; se cancelan TODAS las órdenes en reposo del mercado`);
    try { await venues[A].cancelAll(st.asset); } catch (e) { x.reportError(e, A, st.asset); }
    for (let i = 0; i < 4; i++) {
      await sleep(Math.min(c.pollMs, 1000));
      const open = await openOrdersSafe(st);
      if (open && !mine(open).length && readyAt() <= now()) return 'gone';
    }
    return 'unknown';
  }

  // ---- terminar una orden: cancelar + cubrir a la vez, medir hasta estabilizar, cubrir lo nuevo ----
  // Mientras se intenta cancelar, un guardián mide y cubre cada pollMs: los fills que lleguen durante la cancelación (o durante
  // una cancelación que no se confirma) se cubren sin esperar a que termine el intento. Con la cancelación sin confirmar se
  // reintenta y se sigue protegiendo hasta stuckMs; entonces MakerStuck (la op queda abierta y el activo en pausa).
  async function settle(st, v) {
    const t0 = now();
    let state = 'unknown';
    let coverOk = true;
    while (state !== 'gone') {
      let done = false;
      const guard = (async () => {
        while (!done) {
          await waitA(c.pollMs);
          if (done) break;
          recordA(st, v, await observe(st, v));
          if (v.uncovered() >= v.stepB / 2) await coverNow(st, v);
        }
      })();
      const initial = coverNow(st, v);
      try {
        state = await cancelOurs(st);
      } finally {
        done = true;
      }
      const [g, i] = await Promise.allSettled([guard, initial]);
      if (g.status === 'rejected') throw g.reason;
      if (i.status === 'rejected') throw i.reason;
      coverOk = i.value;
      if (state !== 'gone' && now() - t0 >= c.stuckMs) {
        throw new MakerStuck(`${st.asset}: la orden maker de RISEx sigue viva sin poder cancelarse (tras ${Math.round(c.stuckMs / 1000)} s midiendo y cubriendo)`);
      }
    }
    // una orden nunca vista y sin llenar puede dar fills tarde: ventana mínima (las vistas y canceladas, como siempre: sin
    // ella, para no dejar el libro vacío en cada reprecio)
    const minUntil = st.maker.orders.some((o) => !o.final && !explained(o)) ? now() + c.settleMinMs : 0;
    for (let i = 0; i < 4; i++) {
      await measureStable(st, v, i === 0 ? minUntil : 0); // los fills llegan DURANTE la cancelación (y algo después)
      if (v.uncovered() < v.stepB / 2) { coverOk = true; break; }
      coverOk = await coverNow(st, v);
      if (!coverOk) break;
    }
    for (const o of st.maker.orders) o.final = true;
    x.persist(st, 'running', 'maker_settled');
    return { coverFailed: !coverOk && v.uncovered() >= v.stepB / 2 };
  }

  // ---- movimiento adverso ----
  // Precio al que se cubriría ahora en TxFlow (bid si la cobertura vende, ask si compra), del ÚLTIMO spread ya grabado por el
  // colector: no hace ninguna petición. Si la fila es vieja (o no hay), null: sin dato no se actúa.
  function hedgePx(st, v) {
    const row = store.lastSpread?.(st.asset);
    if (!row || now() - row.ts > c.adverseStaleMs) return null;
    const px = v.legB.side === 'sell' ? row.txflowBid : row.txflowAsk;
    return Number.isFinite(px) && px > 0 ? px : null;
  }
  // true si el precio de cobertura se ha movido >= adverseBps EN CONTRA desde la colocación (vender más barato / comprar más caro)
  function adverseMove(st, v, order) {
    if (!(c.adverseBps > 0) || !(order.baseHedge > 0)) return false;
    const cur = hedgePx(st, v);
    if (cur === null) return false;
    const bps = (v.legB.side === 'sell' ? order.baseHedge - cur : cur - order.baseHedge) / order.baseHedge * 1e4;
    return bps >= c.adverseBps;
  }

  // ---- vigilar una orden viva ----
  async function monitor(st, v, shouldContinue) {
    const m = st.maker;
    const order = m.orders.at(-1);
    let due = c.pollMs; // lo que falta para la siguiente comprobación completa (órdenes abiertas, vida, movimiento adverso)
    for (;;) {
      const t0 = now();
      const early = await waitA(due);
      const obs = await observe(st, v);
      recordA(st, v, obs);
      if (v.uncovered() >= v.stepB / 2) { m.unhedgedSince ??= now(); return 'filled'; }
      // despertó por el canal privado y no hay nada que cubrir: el resto de comprobaciones sigue a su ritmo (no gasta peticiones de más)
      if (early) { due = Math.max(50, due - (now() - t0)); continue; }
      due = c.pollMs;
      const open = await openOrdersSafe(st);
      if (open && !open.some((o) => o.cloid === order.cloid) && now() >= goneFrom(order)) return 'gone';
      if (now() - order.placedTs >= c.lifeMs) return 'life';
      if (adverseMove(st, v, order)) return 'adverse';
      if (x.isStopping() || !shouldContinue()) return 'stop';
    }
  }

  async function loop(st, v, shouldContinue) {
    const m = st.maker;
    for (;;) {
      const left = roundSize(v.metaB, v.remainingA(), 'down');
      if (left < v.stepB / 2 || left < v.minOrder - 1e-12) return { ended: 'complete' };
      if (x.isStopping() || !shouldContinue()) return { ended: 'stop' };
      if (m.placements > c.maxReprices) return { ended: 'reprices' };
      const placed = await placeOrder(st, v, left);
      if (placed === 'rejected') {
        m.rejects += 1;
        if (m.rejects > c.rejectRetries) return { ended: 'rejected' };
        await sleep(c.pollMs);
        continue;
      }
      const reason = await monitor(st, v, shouldContinue);
      const r = await settle(st, v);
      if (r.coverFailed) return { coverFailed: true };
      if (reason === 'stop') return { ended: 'stop' };
    }
  }

  // ---- final de la op ----
  async function finishOpen(st, v, res) {
    if (res.coverFailed) {
      x.tell(st, `la cobertura en ${B} falló tras toda la escalera; se deshace lo ejecutado en ${A}`);
      // from here on the op is taker: a restart must resume the unwind, not re-measure the maker order (whose fills would
      // count the undone quantity again) — unwindOpen persists this before sending anything
      st.plan.maker = { phase: 'taker' };
      return x.unwindOpen(st, x.pairView(st));
    }
    if (v.recA() < v.stepA / 2) return x.finish(st, 'failed', 'failed', { note: 'la pata maker no se ejecutó: nada que cubrir', noFill: true });
    // a late TxFlow fill (202 pending + retry) can leave B above A: give the excess back first, like the taker pair does
    if (!(await x.fixExcessB(st))) return x.finish(st, 'failed', 'failed', { unhedged: { venue: B, qty: -v.uncovered() } });
    const residual = () => clean(v.recA() - v.recB());
    if (residual() >= v.stepA / 2) {
      st.feeKind = {}; // lo que sigue es taker
      st.phase = 'residual';
      st.plan.maker = { phase: 'taker' }; // un reinicio retoma el residuo por la vía taker (ver unwind)
      x.persist(st, 'running', 'residual');
      const ok = await x.drive(st, {
        venue: A, side: x.OPPOSITE[v.sideA], remaining: residual, ladder: x.ESCALATION_BPS, tag: 'r', stepName: 'residual_sent', reduceOnly: true,
      });
      if (!ok) {
        alert('maker_residual', st.asset, `${st.asset}: queda un residuo de ${residual()} en ${A} (< 1 step de ${B}) que no se pudo deshacer; dentro de la tolerancia del vigilante`);
      }
    }
    return x.finish(st, 'done', 'hedged', residual() >= v.stepA / 2 ? { residual: residual() } : {});
  }

  // cerrar: lo que la maker no cierre lo cierra el cierre taker (cerrar siempre gana), salvo con plan.keepRest: entonces el
  // resto queda abierto y cubierto ('incomplete') y quien cerraba decide (las bandas esperan a la siguiente señal)
  async function finishClose(st, v) {
    // an excess of B (late fill) is given back BEFORE the residual is handled: B must never close more than A has
    if (!(await x.fixExcessB(st))) return x.finish(st, 'failed', 'failed', { unhedged: { venue: B, qty: -v.uncovered() } });
    if (st.plan.keepRest) {
      const leftA = clean(st.plan.sizeA - Math.abs(v.recA()));
      if (leftA < v.stepA / 2) return x.finish(st, 'done', 'hedged');
      return x.finish(st, 'done', 'incomplete', { remaining: { [A]: leftA, [B]: clean(st.plan.targetB - Math.abs(st.rec[B])) } });
    }
    st.plan.mode = 'close';
    st.plan.maker = { phase: 'taker' };
    st.feeKind = {};
    x.persist(st, 'running', 'close_taker');
    return x.closeLoop(st);
  }
  const finish = (st, v, res) => (v.closing ? finishClose(st, v) : finishOpen(st, v, res));

  async function run(st, shouldContinue) {
    const v = view(st);
    if (!(await x.snapshot(st, VENUES))) return x.finish(st, 'failed', 'failed', { note: 'sin posiciones iniciales: nada enviado' });
    initMaker(st);
    st.plan.maker = { phase: 'maker' };
    st.feeKind = { [A]: 'maker' };
    x.persist(st, 'running', 'maker_start');
    return finish(st, v, await loop(st, v, shouldContinue));
  }

  // ---- recuperación: cancelar por id y confirmar, medir, cubrir o deshacer, antes de permitir nada más ----
  async function resume(op, st) {
    if (store.fillsSince(st.asset, st.fillSeq ?? 0, st.opId) > 0) {
      return x.contaminate(st, `otras operaciones registraron fills en ${st.asset} después de la orden maker`);
    }
    initMaker(st);
    // a taker hedge that was in flight is measured first (with its side/size bound): otherwise it would be hedged again
    if (!(await x.measurePending(st))) return undefined;
    st.feeKind = { [A]: 'maker' };
    const v = view(st);
    const res = await settle(st, v);
    for (const venue of VENUES) st.before[venue] = clean((await x.readPos(venue, st.asset)) - st.rec[venue]); // re-base
    st.fillSeq = store.fillSeq(st.asset);
    x.persist(st, 'running');
    return finish(st, v, res);
  }

  return { run, resume, view };
}
