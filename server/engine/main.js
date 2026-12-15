// Arranque del motor (spec §5, §5.11): un único proceso 24/7 que cablea store, registro de activos, venues,
// ejecutor, atribución, vigilante, colector, alertas, Telegram y la API de la mini app.
// Orden: store -> registro -> venues -> executor.resume() (recuperar primero) -> apalancamiento -> reconcile -> alerta engine_started
// -> colector, vigilante, Telegram, HTTP. Parar (SIGTERM/SIGINT) detiene bucles y HTTP, espera las operaciones en
// vuelo (máx. 30 s; si quedan, log + alerta 🟠: se retoman al arrancar) y cierra el store. Parar NUNCA cierra
// posiciones: cerrar es siempre una acción explícita. El apalancamiento se fija al arrancar en los activos en uso y
// seguidos, y de forma perezosa (ensureLeverage, vía executor.beforeOpen) en la primera apertura de cualquier otro.

import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { openStore } from './store.js';
import { buildRegistry } from './assets.js';
import { createTxflowVenue } from './venues/txflow.js';
import { createRisexVenue } from './venues/risex.js';
import { createExecutor } from './executor.js';
import { reconcile } from './attribution.js';
import { createWatchdog } from './watchdog.js';
import { createCollector } from './collector.js';
import { createTxflowBookStream } from './venues/txflow-stream.js';
import { createTxflowPrivateStream } from './venues/txflow-private-stream.js';
import { createRisexBookStream } from './venues/risex-stream.js';
import { createRisexPrivateStream } from './venues/risex-private-stream.js';
import { createBookEvents } from './book-events.js';
import { createAlerts, redact } from './alerts.js';
import { createTelegram } from './telegram.js';
import { createApi } from './api.js';
import { createSpreadArb } from './strategies/spread-arb.js';
import { createFundingCarry } from './strategies/funding-carry.js';
import { createFillSync } from './fillsync.js';
import { createFundingScanner } from './fundingscan.js';
import { createScout } from './scout.js';
import { createRecorder } from './recorder.js';
import { createReminders } from './reminders.js';
import { analyzeUniverse, createBoostWatcher, candidatesText } from './carry-universe.js';
import { loadConfig, validateConfig, checkLeverage, RISEX_MAX_LEVERAGE, DEFAULT_FEES_BPS } from './config.js';
import { RISEX_REST, TXFLOW_REST, TXFLOW_API_VERSION } from '../execution/config.js';

const PUBLIC_DIR = fileURLToPath(new URL('../../public/tg/', import.meta.url));
const STOP_WAIT_MS = 30_000;
const WATCHDOG_MS = 3000;
const MAINTENANCE_HOLD_MS = 5 * 60_000;
const FILLS_TICK_MS = 2000; // fillSync decide por su cuenta si toca sondear (pollMs / fastMs)
const REMINDERS_MS = 60_000;
const COLLECTOR_MS = 1000;
const CARRY_TICK_MS = 60_000; // el carry decide cada minuto (el funding cambia por horas)
const VENUE_LABEL = { risex: 'RISEx', txflow: 'TxFlow' };
const fmt = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : String(x));
const clean = (x) => Number(x.toFixed(10));

/** fetch con tiempo máximo: AbortSignal.timeout(ms) combinado con la señal del llamante, si la hay. */
export function withTimeout(fetchImpl, ms) {
  return (url, init = {}) => {
    const timeout = AbortSignal.timeout(ms);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(url, { ...init, signal });
  };
}

async function readJson(res, what) {
  const json = await res.json().catch(() => null);
  if (!res.ok || json == null || json.success === false) throw new Error(`${what}: HTTP ${res.status} ${json?.message ?? ''}`.trim());
  return json.data ?? json;
}

export async function loadRegistry(fetchImpl) {
  const [rx, tx] = await Promise.all([
    fetchImpl(`${RISEX_REST}/v1/markets`, { method: 'GET' }).then((r) => readJson(r, 'RISEx /v1/markets')),
    fetchImpl(`${TXFLOW_REST}/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_API_VERSION },
      body: JSON.stringify({ type: 'perpMeta' }),
    }).then((r) => readJson(r, 'TxFlow perpMeta')),
  ]);
  if (!Array.isArray(rx?.markets) || !Array.isArray(tx?.universe)) throw new Error('registro de activos: respuesta sin markets / universe');
  return buildRegistry({ risexMarkets: rx.markets, txflowUniverse: tx.universe });
}

// Activos "en uso": algún dueño con posición, o una operación abierta.
const assetsInUse = (store) => [...new Set([
  ...store.fillAssets().filter((a) => store.owners(a).length > 0),
  ...store.openOps().map((o) => o.asset),
])];

/** Resumen corto para /estado: venues (OK y valor de cuenta) y desequilibrio del bot por activo en uso. */
export async function estadoText({ venues, store }) {
  const names = Object.keys(venues);
  const accs = await Promise.allSettled(names.map((n) => venues[n].account()));
  const lines = names.map((n, i) => {
    const r = accs[i];
    const label = VENUE_LABEL[n] ?? n;
    return r.status === 'fulfilled'
      ? `${label}: OK, valor ${fmt(r.value.accountValue)} USD`
      : `${label}: error (${redact(r.reason?.message ?? r.reason).slice(0, 120)})`;
  });
  const used = assetsInUse(store);
  const paused = store.pausedAssets();
  if (used.length === 0) lines.push('Sin posiciones del motor.');
  for (const a of used) {
    const imb = clean(names.reduce((s, v) => s + store.ownedQty(v, a, 'bot:*'), 0));
    lines.push(`${a}: desequilibrio del bot ${imb}${paused.has(a) ? ' (en pausa)' : ''}`);
  }
  return lines.join('\n');
}

// Bucle propio sobre tick(): así stop() puede esperar a que termine el tick en curso.
// period = true: intervalMs es el periodo (se descuenta lo que tardó el tick); si no, la pausa tras cada tick
function runLoop(tick, intervalMs, { period = false } = {}) {
  let stopped = false;
  let timer = null;
  let wake = null;
  const done = (async () => {
    while (!stopped) {
      const started = Date.now();
      try { await tick(); } catch { /* tick() no rechaza; última guarda */ }
      if (stopped) break;
      const wait = period ? Math.max(0, intervalMs - (Date.now() - started)) : intervalMs;
      await new Promise((r) => {
        wake = r;
        timer = setTimeout(r, wait);
      });
    }
  })();
  return {
    done,
    stop() {
      stopped = true;
      clearTimeout(timer);
      wake?.();
    },
  };
}

const withDeadline = (p, ms) => {
  let t;
  return Promise.race([p, new Promise((r) => { t = setTimeout(r, ms); })]).finally(() => clearTimeout(t));
};

/**
 * Arranca el motor. deps (para tests): { fetchImpl (venues y registro), telegramFetchImpl, log, stopWaitMs, watchdogMs }.
 * deps.signal (AbortSignal): parada pedida durante el arranque. Devuelve { stop(), port, store }.
 */
export class StartAborted extends Error {
  constructor() {
    super('arranque interrumpido por una señal de parada');
    this.name = 'StartAborted';
  }
}

export async function startEngine(config, deps = {}) {
  validateConfig(config);
  const log = deps.log ?? ((...a) => console.error(...a));
  const venueFetch = withTimeout(deps.fetchImpl ?? globalThis.fetch, config.venueTimeoutMs ?? 10000);
  // Señal de parada durante el arranque: se respeta entre pasos, nunca a mitad de uno.
  const checkpoint = () => { if (deps.signal?.aborted) throw new StartAborted(); };
  checkpoint();

  if (config.dbPath !== ':memory:') mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });
  const store = openStore(config.dbPath);
  const cleanup = [];
  let alerts = null;
  let executor = null;
  let registry = null;
  let stopped = false; // stop() terminó (store cerrado)
  const anyBusy = () => Boolean(executor && registry?.common().some((a) => executor.busy(a)));
  // Para bucles, Telegram y HTTP, y espera (máx. 30 s) a las operaciones en vuelo. No toca posiciones.
  async function drain() {
    executor?.requestStop?.(); // una orden maker viva no puede quedarse en el venue con el motor parado
    let gaveUp = false;
    const wait = (async () => {
      await Promise.all(cleanup.map((fn) => fn().catch((e) => log(`[engine] al parar: ${e.message}`))));
      while (!gaveUp && anyBusy()) await new Promise((r) => setTimeout(r, 100));
    })();
    const waitMs = deps.stopWaitMs ?? STOP_WAIT_MS;
    await withDeadline(wait, waitMs);
    gaveUp = true;
    if (anyBusy()) {
      const busyAssets = registry.common().filter((a) => executor.busy(a)).join(', ');
      const text = `Parada con operaciones en vuelo tras ${Math.round(waitMs / 1000)} s (${busyAssets}); se retomarán con resume() al próximo arranque. Revisa las posiciones.`;
      log(`[engine] ${text}`);
      if (alerts) {
        try { await alerts.alert('engine_stop', 'inflight', text); } catch { /* alerts.alert no lanza; última guarda */ }
      }
    }
  }

  try {
    // ---- ajustes: los guardados desde la mini app mandan sobre el entorno ----
    const saved = store.getSetting('settings', {}) ?? {};
    let leverage = config.leverage;
    let maxLegNotionalUsd = config.maxLegNotionalUsd;
    try {
      if (saved.leverage !== undefined) leverage = checkLeverage(saved.leverage, 'settings.leverage', config.maxLeverage ?? RISEX_MAX_LEVERAGE);
    } catch (e) { log(`[engine] ajuste guardado ignorado: ${e.message}`); }
    if (saved.maxLegNotionalUsd !== undefined) {
      if (Number.isFinite(saved.maxLegNotionalUsd) && saved.maxLegNotionalUsd > 0) maxLegNotionalUsd = saved.maxLegNotionalUsd;
      else log('[engine] ajuste guardado ignorado: maxLegNotionalUsd inválido');
    }
    const ceiling = config.maxLegNotionalCeilingUsd ?? Infinity;
    if (maxLegNotionalUsd > ceiling) {
      log(`[engine] el tope por pata guardado (${maxLegNotionalUsd} USD) pasa del techo FS_MAX_LEG_NOTIONAL_CEILING_USD: se usa ${ceiling} USD`);
      maxLegNotionalUsd = ceiling;
    }
    if (!(config.maxTotalNotionalUsd > 0)) log('[engine] AVISO: FS_BOT_MAX_TOTAL_NOTIONAL_USD=0, el bot no tiene tope de exposición total');
    const limits = { maxLegNotionalUsd, maxSlippageBps: config.maxSlippageBps, maxTotalNotionalUsd: config.maxTotalNotionalUsd ?? 0 };
    const effective = `apalancamiento ${leverage}x, tope por pata ${maxLegNotionalUsd} USD, deslizamiento máx. ${limits.maxSlippageBps} pb`;
    log(`[engine] en vigor: ${effective} (un cambio de ajustes se aplica al reiniciar)`);

    // ---- alertas y Telegram ----
    const tg = config.telegram
      ? createTelegram({
        token: config.telegram.token, chatIds: config.telegram.chatIds, webAppUrl: config.telegram.webAppUrl,
        fetchImpl: deps.telegramFetchImpl ?? globalThis.fetch, log,
      })
      : null;
    const send = tg ? tg.send : async (text) => log(`[alerta] ${text}`);
    alerts = createAlerts({ send, store, log });
    // sig (4.º argumento) se reenvía: agrupa los avisos rojos cuyo texto lleva cifras vivas (liquidación)
    // un aviso de mantenimiento marca el momento: la estrategia de spread no abre en los 5 min siguientes
    let lastMaintenanceTs = -Infinity;
    const alert = (kind, key, text, sig) => {
      if (kind === 'maintenance') lastMaintenanceTs = Date.now();
      return alerts.alert(kind, key, text, sig);
    };

    // ---- registro y venues ----
    checkpoint();
    registry = await loadRegistry(venueFetch);
    let bookEvents = null;
    const marketAssets = new Map(registry.common().map((a) => [registry.get(a).risex.marketId, a]));
    const indexAssets = new Map(registry.common().map((a) => [registry.get(a).txflow.index, a]));
    // libros de TxFlow por WebSocket: el colector y los exploradores dejan de gastar la cola REST (las lecturas del ejecutor siguen por REST)
    const bookStream = config.txflowBookStream && !deps.fetchImpl ? createTxflowBookStream({ log, onBook: (id) => bookEvents?.notify(indexAssets.get(id)) }) : null;
    if (bookStream) cleanup.push(async () => bookStream.stop());
    const risexBookStream = config.risexBookStream && !deps.fetchImpl ? createRisexBookStream({ log, onBook: (id) => bookEvents?.notify(marketAssets.get(id)) }) : null;
    if (risexBookStream) cleanup.push(async () => risexBookStream.stop());
    const risexPrivateStream = config.risexPrivateStream && !deps.fetchImpl ? createRisexPrivateStream({
      account: config.risex.account, signerKey: config.risex.signerKey, fetchImpl: venueFetch, log,
    }) : null;
    if (risexPrivateStream) {
      cleanup.push(async () => risexPrivateStream.stop());
      risexPrivateStream.start();
    }
    // canales privados de TxFlow: solo en sombra, para comparar con la lectura REST del ejecutor
    const txflowPrivateStream = config.txflowPrivateStream && !deps.fetchImpl ? createTxflowPrivateStream({ account: config.txflow.account, log }) : null;
    if (txflowPrivateStream) {
      cleanup.push(async () => txflowPrivateStream.stop());
      txflowPrivateStream.start();
    }
    const venues = {
      risex: createRisexVenue({ account: config.risex.account, signerKey: config.risex.signerKey, registry, fetchImpl: venueFetch, bookStream: risexBookStream, privateStream: risexPrivateStream }),
      txflow: createTxflowVenue({ account: config.txflow.account, agentKey: config.txflow.agentKey, registry, fetchImpl: venueFetch, minGapMs: config.txflowMinGapMs ?? 0, bookStream, privateStream: txflowPrivateStream }),
    };
    const followed = config.assets.filter((a) => {
      if (registry.get(a)) return true;
      log(`[engine] FS_ENGINE_ASSETS: ${a} no existe en ambos venues; se ignora`);
      return false;
    });

    // ---- apalancamiento: nunca aborta el arranque ni bloquea una apertura ----
    // Un activo queda "configurado" en este proceso cuando ambos venues respondieron (RISEx applied:false incluido:
    // hoy rechaza el permiso, se avisa una vez). Si un venue falla, se reintenta en la próxima apertura.
    const levDone = new Set();
    // el apalancamiento elegido, recortado al máximo de cada venue para ese par (RISEx: SOL 20x, XRP 10x; TxFlow: 20-60x)
    const levFor = (asset, venue) => {
      const max = registry.get(asset)?.[venue]?.maxLev;
      return max > 0 ? Math.min(leverage, Math.trunc(max)) : leverage;
    };
    const levOf = (asset) => (asset ? Math.min(levFor(asset, 'risex'), levFor(asset, 'txflow')) : leverage);
    async function setLeverageOn(asset, notes = null) {
      if (levDone.has(asset)) return;
      let ok = true;
      // en la apertura perezosa (notes = null) la orden sale igualmente: el aviso lo dice
      const tail = notes ? '' : '; la apertura sigue adelante con el apalancamiento actual del venue';
      try {
        const r = await venues.risex.setLeverage(asset, levFor(asset, 'risex'), true);
        // RISEx rechaza el permiso de la firma, pero si el par ya está en ese apalancamiento no hay nada que avisar
        if (!r.applied && r.current !== levFor(asset, 'risex')) {
          const msg = `RISEx no aplicó el apalancamiento ${levFor(asset, 'risex')}x en ${asset} (actual ${r.current ?? 'desconocido'}x)${tail}`;
          if (notes) notes.push(msg); else await alert('venue_error', `risex:leverage:${asset}`, msg);
        }
      } catch (e) {
        ok = false;
        await alert('venue_error', `risex:leverage:${asset}`, `RISEx ${asset}: no se pudo fijar el apalancamiento ${levFor(asset, 'risex')}x: ${e.message}${tail}`);
      }
      try {
        await venues.txflow.setLeverage(asset, levFor(asset, 'txflow'), true);
      } catch (e) {
        ok = false;
        await alert('venue_error', `txflow:leverage:${asset}`, `TxFlow ${asset}: no se pudo fijar el apalancamiento ${levFor(asset, 'txflow')}x: ${e.message}${tail}`);
      }
      if (ok) levDone.add(asset);
    }
    // Hook del executor antes de cualquier orden que ABRA exposición (nunca en reducir / cerrar / aplanar).
    const ensureLeverage = async (asset) => {
      try { await setLeverageOn(asset); } catch (e) { log(`[engine] apalancamiento ${asset}: ${e?.message ?? e}`); }
    };

    // ---- recuperación primero, luego apalancamiento y reconciliación, antes de servir nada ----
    checkpoint();
    executor = createExecutor({ venues, store, registry, limits, alert, clearAlert: (kind, key) => alerts?.clear(kind, key), beforeOpen: ensureLeverage, maker: config.maker ?? {}, log, txflowWsFills: Boolean(config.txflowWsFills && txflowPrivateStream), ...(config.txflowBlockMs ? { txflowBlockMs: config.txflowBlockMs } : {}) });
    const openBefore = store.openOps().length;
    await executor.resume();
    const openAfter = store.openOps().length;

    const notes = [];
    const levAssets = [...new Set([...assetsInUse(store), ...followed])].filter((a) => registry.get(a));
    for (const asset of levAssets) {
      checkpoint();
      await setLeverageOn(asset, notes);
    }

    checkpoint();
    const changes = await reconcile({ venues, store, assets: registry, alert, busy: (a) => executor.busy(a) });
    const paused = [...store.pauseReasons()].map(([a, why]) => `${a} (${why})`);

    // ---- bucles, Telegram y HTTP ----
    checkpoint();
    // sondeo de solo lectura de los fills y el funding reales de los venues (venue_fills / venue_funding)
    const fillSync = createFillSync({
      venues, store, registry, alert, clearAlert: alerts.clear, executor, log,
      fees: { ...DEFAULT_FEES_BPS, ...(config.spread?.fees ?? {}) }, ...(config.fills ?? {}),
      onSynced: () => spread.refreshReal(),
    });
    // estrategia de arbitraje de spread (fase 2): se retoma tras la reconciliación; sus activos también se recogen
    const spread = createSpreadArb({
      store, executor, venues, registry, alert, clearAlert: alerts.clear, limits, log,
      fillSync, requireRisexWs: () => Boolean(risexBookStream), makerEnabled: () => Boolean(config.maker?.enabled), getLeverage: levOf, isMaintenance: () => Date.now() - lastMaintenanceTs < MAINTENANCE_HOLD_MS,
      config: config.spread ?? {}, otherActive: (a) => carry.active(a),
      collector: { fresh: (a) => collector.fresh(a), latest: (a) => collector.latest(a), depth: (a) => collector.depth(a) },
    });
    // estrategia de carry de funding: exclusión mutua con el spread en el mismo activo; se retoma tras la reconciliación
    const carry = createFundingCarry({
      store, executor, venues, registry, alert, clearAlert: alerts.clear, limits, log, fillSync,
      fundingScanner: { lastOk: (a, v) => fundingScanner.lastOk(a, v) }, makerEnabled: () => Boolean(config.maker?.enabled), getLeverage: levOf,
      isMaintenance: () => Date.now() - lastMaintenanceTs < MAINTENANCE_HOLD_MS, config: { ...(config.carry ?? {}), fees: config.spread?.fees },
      otherActive: (a) => spread.active(a), collector: { fresh: (a) => collector.fresh(a) },
    });
    const collected = [...new Set([...followed, ...spread.assets(), ...carry.assets()])];
    const liveBooks = config.bookEvents && bookStream && risexBookStream ? (asset) => {
      const m = registry.get(asset);
      if (!m) return null;
      const risex = risexBookStream.book(m.risex.marketId);
      const txflow = bookStream.book(m.txflow.index);
      return risex && txflow ? { risex, txflow } : null;
    } : null;
    const collector = createCollector({
      venues, store, alert, clearAlert: alerts.clear, assets: () => collected, paused: (asset) => store.isPaused(asset), intervalMs: COLLECTOR_MS,
      liveBooks,
    });
    await spread.resume();
    await carry.resume();
    if (liveBooks) {
      bookEvents = createBookEvents({ update: (a) => collector.update(a), evaluate: (a) => spread.tick(a), log });
      cleanup.push(() => bookEvents.stop());
    }
    // serie de funding de ambos venues (solo lectura): alimenta el carry y su paper
    const fundingScanner = createFundingScanner({ venues, store, assets: () => collected, log });
    // ---- universo del carry: ranking de todos los activos comunes + aviso del boost de puntos de RISEx (solo lectura) ----
    const uni = config.universe ?? { enabled: false, boostWatch: false };
    const universeScanner = uni.enabled
      ? createFundingScanner({ venues, store, assets: () => registry.common().filter((a) => !collected.includes(a)), log, gapMs: uni.gapMs })
      : null;
    let candCache = null; // { at, rows }
    async function candidates({ fresh = false } = {}) {
      if (!fresh && candCache && Date.now() - candCache.at < 10 * 60_000) return candCache.rows;
      let boosts = [];
      try { boosts = await venues.risex.boosts(); } catch { /* sin boosts */ }
      const d = config.carry?.defaults ?? {};
      const rows = await analyzeUniverse({
        venues, assets: registry.common(), readRows: (a, v, s) => store.fundingRatesSince(a, v, s), boosts, log,
        opts: { ...(d.minApr != null ? { minApr: d.minApr } : {}), ...(d.expectedHoldH ? { expectedHoldH: d.expectedHoldH } : {}), ...(d.feeSafety ? { feeSafety: d.feeSafety } : {}) },
      });
      candCache = { at: Date.now(), rows };
      return rows;
    }
    const boostWatcher = uni.boostWatch
      ? createBoostWatcher({ venues, store, alert, log, evaluate: async (asset) => (await candidates()).find((r) => r.asset === asset) ?? null })
      : null;
    // explorador: los pares que el colector no sigue, sin molestar a una orden en vuelo
    const scout = config.scoutMs > 0
      ? createScout({ venues, store, log, assets: () => registry.common().filter((a) => !collected.includes(a)), busy: () => collected.some((a) => executor.busy(a)) })
      : null;
    // grabación de pares candidatos: tampoco lee con una orden en vuelo
    const recorder = config.record?.ms > 0
      ? createRecorder({
        venues, store, log, sizeUsd: config.record.usd, busy: () => collected.some((a) => executor.busy(a)),
        assets: () => config.record.assets.filter((a) => registry.common().includes(a)),
      })
      : null;
    const reminders = createReminders({ store, alert, log });
    const watchdogMs = deps.watchdogMs ?? WATCHDOG_MS;
    const watchdog = createWatchdog({ venues, store, executor, registry, alert, intervalMs: watchdogMs, ...(config.busyAlertMs ? { busyAlertMs: config.busyAlertMs } : {}) });
    // la estrategia decide en cuanto llega una fila nueva (sin esperar a su propio bucle); el bucle propio queda de respaldo
    const kickSpread = () => { spread.tick().catch(() => {}); };
    const loops = [runLoop(async () => { await collector.tick(); kickSpread(); }, COLLECTOR_MS, { period: true }), runLoop(() => watchdog.tick(), watchdogMs), runLoop(() => spread.tick(), COLLECTOR_MS), runLoop(() => carry.tick(), CARRY_TICK_MS), runLoop(() => fillSync.tick(), FILLS_TICK_MS), runLoop(() => fundingScanner.tick(), config.fundingScanMs ?? 300_000),
      ...(universeScanner ? [runLoop(() => universeScanner.tick(), uni.scanMs)] : []),
      ...(scout ? [runLoop(() => scout.step(), config.scoutMs)] : []),
      ...(recorder ? [runLoop(() => recorder.step(), config.record.ms)] : []),
      runLoop(() => reminders.tick(), REMINDERS_MS),
      ...(boostWatcher ? [runLoop(() => boostWatcher.tick(), uni.boostMs)] : [])];
    cleanup.push(async () => {
      // los escáneres cortan su pasada en curso: la del universo dura cerca de un minuto y retenía la parada hasta agotar el plazo
      fundingScanner.stop();
      universeScanner?.stop();
      loops.forEach((l) => l.stop());
      await Promise.all(loops.map((l) => l.done));
    });

    if (tg) {
      if (config.telegram.webAppUrl) {
        try { await tg.setMenuButton(); } catch (e) { log(`[engine] setMenuButton: ${e.message}`); }
      } else {
        log('[engine] FS_TG_WEBAPP_URL vacío: sin botón de menú de la mini app');
      }
      const poll = tg.pollCommands({ estado: () => estadoText({ venues, store }), candidatos: async () => candidatesText(await candidates({ fresh: true })) });
      const polled = poll.done.catch((e) => log(`[engine] sondeo de Telegram: ${e?.message ?? e}`));
      cleanup.push(async () => {
        poll.stop();
        await polled;
      });
    }

    const handler = createApi({
      executor, store, venues, registry, spread, carry, candidates, reminders, makerEnabled: Boolean(config.maker?.enabled),
      botToken: config.telegram?.token,
      allowedUserIds: new Set(config.telegram?.chatIds ?? []),
      devNoAuth: config.devNoAuth,
      env: { NODE_ENV: config.nodeEnv ?? undefined },
      publicDir: PUBLIC_DIR,
      defaults: { leverage, maxLegNotionalUsd }, maxLegNotionalCeilingUsd: config.maxLegNotionalCeilingUsd ?? Infinity,
      maxLeverage: config.maxLeverage ?? RISEX_MAX_LEVERAGE,
      log,
    });
    const server = createServer(handler);
    checkpoint();
    await new Promise((res, rej) => {
      server.once('error', rej);
      server.listen(config.port, config.host, () => { server.off('error', rej); res(); });
    });
    cleanup.unshift(() => new Promise((res) => {
      server.close(() => res());
      server.closeAllConnections?.();
    }));
    const { port } = server.address();
    log(`[engine] escuchando en http://${config.host}:${port}`);
    checkpoint();

    // ---- solo con el servidor escuchando se anuncia el arranque ----
    const summary = [
      `Motor arrancado. En vigor: ${effective}.`,
      openBefore === 0 ? 'Sin operaciones pendientes.' : `Operaciones pendientes: ${openBefore}, recuperadas ${openBefore - openAfter}${openAfter ? `, siguen abiertas ${openAfter}` : ''}.`,
      changes.length === 0 ? 'Reconciliación: sin cambios externos.' : `Reconciliación: ${changes.length} cambio(s) externo(s) (${changes.map((c) => `${c.asset} en ${c.venue}`).join(', ')}).`,
      paused.length ? `En pausa: ${paused.join(', ')}.` : null,
      ...notes,
    ].filter(Boolean).join('\n');
    alerts.clear('engine_started', 'start');
    await alert('engine_started', 'start', summary);

    let stopping = null;
    const stop = () => {
      if (stopping) return stopping;
      stopping = (async () => {
        log('[engine] parando (las posiciones se quedan como están)');
        await drain();
        store.close();
        stopped = true;
        log('[engine] parado');
      })();
      return stopping;
    };
    // Una parada pedida mientras se enviaba engine_started (ya sin checkpoints): parada normal, no se ignora.
    if (deps.signal?.aborted) {
      log('[engine] parada pedida al terminar el arranque');
      await stop();
      throw new StartAborted();
    }
    return { stop, port, store };
  } catch (e) {
    if (stopped) throw e; // ya parado en orden por stop(): no se repite la limpieza
    const aborted = e instanceof StartAborted;
    log(aborted ? '[engine] arranque interrumpido: parando en orden' : `[engine] el arranque falló: ${redact(e?.message ?? e)}`);
    await drain();
    if (alerts && !aborted) {
      try {
        await alerts.alert('engine_error', 'start', `El motor no arrancó: ${e?.message ?? e}. Las posiciones no se han tocado.`);
      } catch { /* alerts.alert no lanza; última guarda */ }
    }
    try { store.close(); } catch { /* ya cerrado */ }
    throw e;
  }
}

// ---- ejecución directa: npm run engine ----
// Las señales se atienden desde antes del arranque: durante el arranque interrumpen entre pasos; después, stop().
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ctl = new AbortController();
  let engine = null;
  let stopping = false;
  const onSignal = (sig) => {
    if (stopping) {
      console.error(`[engine] ${sig} recibido: ya se está parando`);
      return;
    }
    stopping = true;
    console.error(`[engine] ${sig} recibido: parando`);
    if (engine) engine.stop().then(() => process.exit(0), () => process.exit(1));
    else ctl.abort();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    engine = await startEngine(loadConfig(process.env), { signal: ctl.signal });
  } catch (e) {
    if (e instanceof StartAborted) process.exit(0);
    console.error(`[engine] no arranca: ${redact(e?.message ?? e)}`);
    process.exit(1);
  }
}
