// API de la mini app de Telegram (spec §5.9) + estáticos de public/tg/.
// Toda ruta /api/* exige initData válido en la cabecera x-telegram-init-data (salvo modo dev, nunca en producción).
// Idempotencia: la API consume la clave (store.seenIdempotencyKey, prefijo 'api:') ANTES de ejecutar y nunca la pasa
// al ejecutor, para que no se consuma dos veces. Una validación fallida (422) no consume la clave.
// Errores: ExecutorRefused -> 409 / 422 / 423, VenueError -> 502, resto -> 500 genérico (detalle solo en el log).

import { redact } from './alerts.js';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { verifyInitData } from './telegram.js';
import { attribute, ledgerGaps, rebaseline as defaultRebaseline } from './attribution.js';
import { ExecutorRefused } from './executor.js';
import { VenueError } from './venues/errors.js';
import { SpreadError } from './strategies/spread-arb.js';
import { farmingSummary, pnlSummary, venueRisk } from './farming.js';
import { ACCOUNT_MARGIN_WARN, LIQ_THRESHOLDS } from './watchdog.js';

const MAX_BODY = 16 * 1024;
const VENUES = ['risex', 'txflow'];
const SIDES = new Set(['buy', 'sell']);
const TIFS = new Set(['Ioc']); // fase 0-1: solo IOC (una orden en reposo llenaría fuera de la medición)
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const DEV_USER = { userId: 0, dev: true };
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
// Lo que la página necesita de verdad: sus propios archivos, el SDK de Telegram y las fuentes de Google.
// Sin frame-ancestors: Telegram Web/Desktop incrusta la mini app en su propio marco.
const CSP = [
  "default-src 'self'", "script-src 'self' https://telegram.org", "style-src 'self' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com', "img-src 'self' data:", "connect-src 'self'", "object-src 'none'",
  "base-uri 'none'", "form-action 'self'",
].join('; ');
const STATUS_OF_REFUSAL = { duplicate: 409, paused: 423, position_mismatch: 423, op_stuck: 423, no_book: 502, maker_disabled: 409, txflow_blocked: 423 };

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const invalid = (code, message) => new HttpError(422, code, message);

function send(res, status, body) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readJson(req) {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' || Number(req.headers['content-length']) > MAX_BODY) req.resume(); // no se lee: se drena
  if (type !== 'application/json') return Promise.reject(new HttpError(415, 'bad_content_type', 'El cuerpo debe ser JSON'));
  if (Number(req.headers['content-length']) > MAX_BODY) return Promise.reject(new HttpError(413, 'too_large', 'Cuerpo demasiado grande'));
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new HttpError(413, 'too_large', 'Cuerpo demasiado grande'));
        req.resume(); // drena el resto sin guardarlo
        return;
      }
      if (!done) chunks.push(c);
    });
    req.on('error', fail);
    req.on('end', () => {
      if (done) return;
      done = true;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reject(new HttpError(400, 'bad_json', 'JSON inválido'));
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return reject(new HttpError(400, 'bad_json', 'Se esperaba un objeto JSON'));
      resolveBody(body);
    });
  });
}

// ---- validación ----
function only(body, allowed) {
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw invalid('unknown_field', `Campo no admitido: ${k}`);
}
function positive(body, k, { optional = false } = {}) {
  const v = body[k];
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || !(v > 0)) throw invalid(`bad_${k}`, `${k} debe ser un número finito mayor que 0`);
  return v;
}
function oneOf(body, k, set) {
  if (!set.has(body[k])) throw invalid(`bad_${k}`, `${k} inválido: ${String(body[k]).slice(0, 40)}`);
  return body[k];
}
function idemKey(body, { optional = false } = {}) {
  const v = body.idempotencyKey;
  if (v === undefined && optional) return undefined;
  if (typeof v !== 'string' || !KEY_RE.test(v)) throw invalid('bad_idempotencyKey', 'idempotencyKey inválida o ausente');
  return v;
}

// Modo dev sin initData: escuchar en loopback no basta, porque una web con DNS rebinding hace que el navegador del operador
// hable con 127.0.0.1 como si fuera su propio origen. Solo se acepta una petición cuyo Host (y Origin, si lo trae) sea loopback.
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
function isLocalRequest(req) {
  let host;
  try {
    host = new URL(`http://${req.headers.host ?? ''}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!LOOPBACK_NAMES.has(host)) return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      if (!LOOPBACK_NAMES.has(new URL(origin).hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return req.headers['sec-fetch-site'] !== 'cross-site';
}

const STATE_ACCOUNT_MAX_AGE_MS = 3000; // la foto de cuenta que ya tomó el vigilante vale para pintar el estado

export function createApi({
  executor, store, venues, registry, botToken, allowedUserIds, maxAgeSec = 3600, now = Date.now, maxLeverage = 25,
  devNoAuth = false, env = process.env, publicDir, defaults = { leverage: 10, maxLegNotionalUsd: null },
  log = console.error, rebaseline = defaultRebaseline, spread = null, carry = null, makerEnabled = false, candidates = null, reminders = null,
  maxLegNotionalCeilingUsd = Infinity,
}) {
  if (devNoAuth && env?.NODE_ENV === 'production') throw new Error('FS_ENGINE_DEV_NOAUTH no se permite con NODE_ENV=production');
  if (!devNoAuth && !botToken) throw new Error('createApi: falta botToken');
  const root = publicDir ? resolve(publicDir) : null;

  const assetOk = (body) => {
    const a = body.asset;
    if (typeof a !== 'string' || !registry.get(a)) throw invalid('bad_asset', `Activo desconocido: ${String(a).slice(0, 20)}`);
    return a;
  };
  // Consume la clave justo antes de ejecutar; si ya se vio, no se ejecuta nada.
  const consume = (k) => {
    if (k !== undefined && store.seenIdempotencyKey(`api:${k}`)) throw new HttpError(409, 'duplicada', 'Orden repetida: ya se recibió esta misma petición');
  };
  const settings = () => ({ ...defaults, ...store.getSetting('settings', {}) });

  function authenticate(req) {
    const header = req.headers['x-telegram-init-data'];
    if (header === undefined || header === '') return devNoAuth && isLocalRequest(req) ? DEV_USER : null;
    if (typeof header !== 'string') return null;
    return verifyInitData(header, botToken, { allowedUserIds, maxAgeSec, now });
  }

  // ---- lecturas ----
  // precio medio de cada venue en la última fila del colector; null si ese activo no se recoge
  const markOf = (venue, asset) => {
    const r = store.lastSpread(asset);
    if (!r) return null;
    return venue === 'risex' ? (r.risexBid + r.risexAsk) / 2 : (r.txflowBid + r.txflowAsk) / 2;
  };
  const PNL_CACHE_MS = 15_000; // la mini app sondea el estado cada pocos segundos; el PnL recorre todos los fills del motor
  let pnlCache = { at: -Infinity, value: null };
  function pnl() {
    const t = now();
    if (t - pnlCache.at >= PNL_CACHE_MS) pnlCache = { at: t, value: pnlSummary({ store, mark: markOf }) };
    return pnlCache.value;
  }
  function reminderChange(fn) {
    return async (body) => {
      only(body, ['id']);
      if (!reminders || !fn(String(body.id))) throw new HttpError(404, 'unknown_reminder', 'Recordatorio desconocido');
      return { reminders: reminders.list() };
    };
  }

  // promociones de puntos de RISEx: activas y programadas (la lista de mercados del venue va cacheada)
  async function boostList() {
    try {
      return (await venues.risex.boosts?.()) ?? [];
    } catch (e) {
      log(`[api] boosts: ${e?.message ?? e}`);
      return [];
    }
  }

  async function state() {
    const names = Object.keys(venues);
    const accounts = await Promise.allSettled(names.map((n) => venues[n].account({ maxAgeMs: STATE_ACCOUNT_MAX_AGE_MS })));
    const venueOut = {};
    const actual = {};
    accounts.forEach((r, i) => {
      const n = names[i];
      if (r.status === 'fulfilled') {
        const { accountValue, maintenanceUsed, positions } = r.value;
        const risk = venueRisk({ account: r.value, fallbackMark: (asset) => markOf(n, asset), liqWarnPct: LIQ_THRESHOLDS.warnPct, marginWarnPct: ACCOUNT_MARGIN_WARN * 100 });
        venueOut[n] = { ok: true, accountValue, maintenanceUsed, risk };
        actual[n] = new Map(positions.map((p) => [p.asset, p.qty]));
      } else {
        log(`[api] ${n}.account: ${r.reason?.message ?? r.reason}`);
        venueOut[n] = { ok: false, accountValue: null, maintenanceUsed: null, risk: null, error: `${n} no responde` };
      }
    });
    const common = new Set(registry.common());
    const reasons = store.pauseReasons();
    const ops = store.openOps();
    const shown = new Set([...reasons.keys(), ...ops.map((o) => o.asset)]);
    for (const a of common) {
      if (store.owners(a).length) shown.add(a);
      for (const n of names) if (actual[n]?.get(a)) shown.add(a);
    }
    const assets = [...shown].sort().map((asset) => {
      const row = { asset };
      let imbalance = 0;
      let imbalanceManual = 0;
      for (const n of names) {
        if (actual[n]) {
          const { bot, manual, external } = attribute({ actual: actual[n], store, venue: n, asset });
          row[n] = { actual: actual[n].get(asset) ?? 0, bot, manual, external };
        } else {
          row[n] = { actual: null, bot: store.ownedQty(n, asset, 'bot:*'), manual: store.ownedQty(n, asset, 'manual'), external: null };
        }
        imbalance += row[n].bot;
        imbalanceManual += row[n].manual;
      }
      row.imbalance = Number(imbalance.toFixed(10));
      row.imbalanceManual = Number(imbalanceManual.toFixed(10));
      row.paused = reasons.has(asset) ? { reason: reasons.get(asset) } : null;
      return row;
    });
    return {
      dev: devNoAuth,
      pnl: pnl(),
      reminders: reminders?.list() ?? [],
      boosts: await boostList(),
      venues: venueOut,
      assets,
      ops: ops.map(({ id, kind, owner, asset, status, step, createdTs, updatedTs }) => ({
        id, kind, owner, asset, status, step, createdTs, updatedTs, stuck: !executor.busy(asset),
      })),
      settings: settings(),
      maxLeverage,
      maker: { enabled: Boolean(makerEnabled) }, // la pata maker de RISEx (FS_MAKER_ENABLED)
    };
  }

  async function assetsList() {
    const list = registry.common();
    const names = Object.keys(venues);
    const marks = await Promise.all(list.map((asset) => Promise.allSettled(names.map((n) => venues[n].book(asset)))));
    return list.map((asset, i) => {
      const row = { asset };
      marks[i].forEach((r, j) => {
        row[names[j]] = { mark: r.status === 'fulfilled' ? (r.value.bid + r.value.ask) / 2 : null };
      });
      return row;
    });
  }

  // ---- acciones ----
  async function manualPair(body) {
    only(body, ['asset', 'size', 'longVenue', 'idempotencyKey']);
    const asset = assetOk(body);
    const size = positive(body, 'size');
    const longVenue = oneOf(body, 'longVenue', new Set(VENUES));
    const k = idemKey(body);
    consume(k);
    return { result: await executor.openPair({ asset, size, longVenue, owner: 'manual' }) };
  }

  // Con la pata maker de RISEx (post-only) cubierta a taker en TxFlow. Puede tardar hasta ~1 min (vida de la orden +
  // cancelación confirmada): la petición no vuelve hasta que la operación termina. Con FS_MAKER_ENABLED=0 -> 409.
  async function manualPairMaker(body) {
    only(body, ['asset', 'size', 'longVenue', 'idempotencyKey']);
    const asset = assetOk(body);
    const size = positive(body, 'size');
    const longVenue = oneOf(body, 'longVenue', new Set(VENUES));
    const k = idemKey(body);
    if (!makerEnabled) throw new HttpError(409, 'maker_disabled', 'La pata maker está desactivada en el motor (FS_MAKER_ENABLED=0)');
    consume(k);
    return { result: await executor.openPairMaker({ asset, size, longVenue, owner: 'manual' }) };
  }

  async function manualCloseMaker(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = assetOk(body);
    const k = idemKey(body);
    if (!makerEnabled) throw new HttpError(409, 'maker_disabled', 'La pata maker está desactivada en el motor (FS_MAKER_ENABLED=0)');
    consume(k);
    return { result: await executor.closePairMaker({ asset, owner: 'manual' }) };
  }

  async function manualLeg(body) {
    only(body, ['asset', 'venue', 'side', 'size', 'tif', 'limitPx', 'reduceOnly', 'idempotencyKey']);
    const asset = assetOk(body);
    const venue = oneOf(body, 'venue', new Set(VENUES));
    const side = oneOf(body, 'side', SIDES);
    const size = positive(body, 'size');
    const tif = body.tif === undefined ? 'Ioc' : oneOf(body, 'tif', TIFS);
    const limitPx = positive(body, 'limitPx', { optional: true }); // precio tope del IOC (opcional)
    if (body.reduceOnly !== undefined && typeof body.reduceOnly !== 'boolean') throw invalid('bad_reduceOnly', 'reduceOnly debe ser true o false');
    const reduceOnly = body.reduceOnly ?? false;
    const k = idemKey(body);
    consume(k);
    return { result: await executor.placeLeg({ asset, venue, side, size, tif, limitPx, reduceOnly, owner: 'manual' }) };
  }

  async function manualClose(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = assetOk(body);
    const k = idemKey(body);
    consume(k);
    return { result: await executor.closePair({ asset, owner: 'manual' }) };
  }

  // Cierra todo lo del bot: cada owner 'bot:*' de cada activo con fills del bot en el store (no solo los del registro
  // actual) por closePair; activos en paralelo, owners en serie, un fallo no detiene al resto. Nunca toca 'manual' ni lo externo.
  async function closeAll(body) {
    only(body, ['idempotencyKey']);
    const k = idemKey(body);
    consume(k);
    spread?.onCloseAll(); // «cerrar todo» deja las estrategias paradas: no deben reabrir lo que se acaba de cerrar
    carry?.onCloseAll();
    const work = store.fillAssets()
      .map((asset) => ({ asset, owners: store.owners(asset).filter((o) => o.startsWith('bot:')) }))
      .filter((w) => w.owners.length);
    const perAsset = await Promise.all(work.map(async ({ asset, owners }) => {
      const out = [];
      for (const owner of owners) {
        try {
          const r = await executor.closePair({ asset, owner });
          out.push({ asset, owner, status: r.status, ...(r.remaining ? { remaining: r.remaining } : {}), ...(r.unhedged ? { unhedged: r.unhedged } : {}) });
        } catch (e) {
          const { body: err } = mapError(e);
          out.push({ asset, owner, status: 'error', error: err.error, message: err.message });
        }
      }
      return out;
    }));
    return { results: perAsset.flat() };
  }

  async function saveSettings(body) {
    only(body, ['leverage', 'maxLegNotionalUsd']);
    const next = { ...store.getSetting('settings', {}) };
    if (body.leverage !== undefined) {
      const l = body.leverage;
      if (typeof l !== 'number' || !Number.isInteger(l) || l < 1 || l > maxLeverage) throw invalid('bad_leverage', `El apalancamiento debe ser un entero entre 1 y ${maxLeverage}`);
      next.leverage = l;
    }
    if (body.maxLegNotionalUsd !== undefined) {
      const cap = positive(body, 'maxLegNotionalUsd');
      if (cap > maxLegNotionalCeilingUsd) {
        throw invalid('bad_maxLegNotionalUsd', `El tope por pata no puede pasar de ${maxLegNotionalCeilingUsd} USD (FS_MAX_LEG_NOTIONAL_CEILING_USD)`);
      }
      next.maxLegNotionalUsd = cap;
    }
    store.setSetting('settings', next);
    return { settings: settings() };
  }

  async function unpause(body) {
    only(body, ['asset']);
    const asset = assetOk(body);
    const working = () => store.openOps().some((o) => o.asset === asset) || executor.busy(asset);
    if (working()) {
      throw new HttpError(409, 'op_open', `${asset} tiene una operación abierta: termínala o fuérzala a fallida antes de reanudar`);
    }
    const gaps = await ledgerGaps({ venues, store, registry, asset });
    if (gaps.length) {
      throw new HttpError(409, 'ledger_mismatch', `${asset}: la contabilidad del bot no cuadra con la cuenta (${gaps.join('; ')}); corrígela antes de reanudar o los cierres mandarán órdenes que el venue rechaza`);
    }
    await rebaseline({ venues, store, asset }); // si falla, el activo sigue en pausa
    // Mientras se leían las posiciones pudo empezar algo en el activo (las fills en vuelo falsearían la referencia):
    // se mantiene la pausa y el operador vuelve a intentarlo.
    if (working()) {
      throw new HttpError(409, 'op_open', `${asset}: empezó una operación mientras se tomaba la referencia; sigue en pausa, vuelve a intentarlo`);
    }
    store.setPaused(asset, null);
    return { asset, paused: false };
  }

  async function forceFail(body, user) {
    only(body, ['opId', 'idempotencyKey']);
    if (typeof body.opId !== 'string' || !body.opId) throw invalid('bad_opId', 'opId inválido');
    const k = idemKey(body);
    const op = store.openOps().find((o) => o.id === body.opId);
    if (!op) throw new HttpError(404, 'op_not_found', 'No hay ninguna operación abierta con ese id');
    if (executor.busy(op.asset)) throw new HttpError(409, 'op_busy', `La operación ${op.id} se está ejecutando ahora; espera a que termine`);
    consume(k);
    let prev = {};
    try { prev = JSON.parse(op.detail ?? '{}') ?? {}; } catch { /* detalle ilegible */ }
    store.updateOp(op.id, {
      status: 'failed', step: 'failed',
      detail: JSON.stringify({ ...prev, note: 'marcada como fallida por el operador', forcedBy: user.userId, forcedTs: now() }),
    });
    if (!store.pausedAssets().has(op.asset)) store.setPaused(op.asset, 'op_forced_failed');
    return { opId: op.id, status: 'failed', asset: op.asset, paused: true };
  }

  // ---- estrategia de arbitraje de spread (fase 2) ----
  const spreadOn = () => {
    if (!spread) throw new HttpError(404, 'no_spread', 'La estrategia de spread no está activa en este motor');
    return spread;
  };
  const spreadAsset = (raw) => {
    const sp = spreadOn();
    const asset = raw ?? sp.assets()[0];
    if (typeof asset !== 'string' || !sp.has(asset)) throw invalid('bad_asset', `Activo sin estrategia de spread: ${String(asset).slice(0, 20)}`);
    return asset;
  };
  const SPREAD_CFG_KEYS = ['size', 'targetPct', 'percentile', 'minHours', 'maxCycleHours', 'maxLossPct', 'closeOnMaxHours', 'slippageAlertBps', 'maxAdverseFundingApr', 'useMaker', 'evFilter', 'evPercentile', 'maxDailyCostUsd',
    'rule', 'bandWindowH', 'bandHalfBps', 'bandMaxWidthBps', 'bandTolBps', 'bandPersistS', 'bandMaxCostBps', 'bandFundingBias', 'bandFundingMinApr', 'bandUnfundedHalfBps'];

  async function spreadState(_body, _user, query) {
    const asset = spreadAsset(query.get('asset') ?? undefined);
    return { assets: spread.assets(), spread: spread.status(asset) };
  }
  async function spreadCycles(_body, _user, query) {
    const asset = spreadAsset(query.get('asset') ?? undefined);
    const mode = query.get('mode') ?? 'real';
    if (mode !== 'real' && mode !== 'paper') throw invalid('bad_mode', 'mode debe ser real o paper');
    const limit = query.has('limit') ? Number(query.get('limit')) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('bad_limit', 'limit debe ser un entero entre 1 y 500');
    return { asset, mode, cycles: spread.cycles(asset, mode, limit) };
  }
  async function spreadPaper(_body, _user, query) {
    const asset = spreadAsset(query.get('asset') ?? undefined);
    return { asset, feesPct: spread.status(asset).paperFeesPct, paper: spread.paperTable(asset), paperEv: spread.paperTable(asset, 'ev') };
  }
  async function operationHistory(_body, _user, query) {
    const asset = query.get('asset');
    if (asset && !registry.common().includes(asset)) throw invalid('bad_asset', 'Activo desconocido');
    const limit = query.has('limit') ? Number(query.get('limit')) : 15;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw invalid('bad_limit', 'limit debe ser un entero entre 1 y 50');
    const operations = store.recentOps(limit, asset).map((op) => ({
      ...op,
      orders: store.ordersOfOp(op.id),
      executorFills: store.executorFillsOfOp(op.id).map((f) => ({ venue: f.venue, side: f.qty > 0 ? 'buy' : 'sell', qty: Math.abs(f.qty), px: f.px, fee: f.fee, ts: f.ts })),
      venueFills: store.venueFillsOfOp(op.id).map((f) => ({ venue: f.venue, side: f.side, qty: f.qty, px: f.px, fee: f.fee, ts: f.ts, link: f.link })),
    }));
    return { operations };
  }
  async function spreadStart(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = spreadAsset(body.asset);
    const k = idemKey(body);
    await spread.validate(asset); // tamaño, pasos y tope de nocional: un 422 no consume la clave
    consume(k);
    return { result: await spread.start(asset), spread: spread.status(asset) };
  }
  // Parar = cerrar: el ciclo abierto se cierra por el ejecutor (closePair de su owner). Pide confirmación en la app.
  async function spreadStop(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = spreadAsset(body.asset);
    const k = idemKey(body);
    consume(k);
    const result = await spread.stop(asset);
    return { result, spread: spread.status(asset) };
  }
  async function spreadConfig(body) {
    only(body, ['asset', 'idempotencyKey', ...SPREAD_CFG_KEYS]);
    const asset = spreadAsset(body.asset);
    const k = idemKey(body, { optional: true });
    const patch = Object.fromEntries(SPREAD_CFG_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
    if (Object.keys(patch).length === 0) throw invalid('empty_patch', 'No hay ningún ajuste que cambiar');
    await spread.validate(asset, patch);
    consume(k);
    const { cfg } = await spread.configure(asset, patch);
    return { cfg, spread: spread.status(asset) };
  }

  // ---- estrategia de carry de funding ----
  const carryOn = () => {
    if (!carry) throw new HttpError(404, 'no_carry', 'La estrategia de carry no está activa en este motor');
    return carry;
  };
  const carryAsset = (raw) => {
    const c = carryOn();
    const asset = raw ?? c.assets()[0];
    if (typeof asset !== 'string' || !c.has(asset)) throw invalid('bad_asset', `Activo sin estrategia de carry: ${String(asset).slice(0, 20)}`);
    return asset;
  };
  const CARRY_CFG_KEYS = ['size', 'minApr', 'expectedHoldH', 'feeSafety', 'maxEntryCostBps', 'flipH', 'flipApr', 'flipTakerApr', 'rotate', 'maxPriceLossPct', 'maxHoldD', 'closeOnMaxHold', 'useMaker', 'maxDailyCostUsd'];
  async function carryState(_body, _user, query) {
    const asset = carryAsset(query.get('asset') ?? undefined);
    return { assets: carry.assets(), carry: carry.status(asset) };
  }
  async function carryCycles(_body, _user, query) {
    const asset = carryAsset(query.get('asset') ?? undefined);
    const mode = query.get('mode') ?? 'real';
    if (mode !== 'real' && mode !== 'paper') throw invalid('bad_mode', 'mode debe ser real o paper');
    const limit = query.has('limit') ? Number(query.get('limit')) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw invalid('bad_limit', 'limit debe ser un entero entre 1 y 500');
    return { asset, mode, cycles: carry.cycles(asset, mode, limit) };
  }
  async function carryPaper(_body, _user, query) {
    const asset = carryAsset(query.get('asset') ?? undefined);
    return { asset, paper: carry.paperTable(asset) };
  }
  async function carryStart(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = carryAsset(body.asset);
    const k = idemKey(body);
    await carry.validate(asset); // tamaño, pasos y tope de nocional: un 422 no consume la clave
    consume(k);
    return { result: await carry.start(asset), carry: carry.status(asset) };
  }
  // Parar = cerrar: la posición abierta se cierra por el ejecutor (closePair de su owner). Pide confirmación en la app.
  async function carryStop(body) {
    only(body, ['asset', 'idempotencyKey']);
    const asset = carryAsset(body.asset);
    const k = idemKey(body);
    consume(k);
    const result = await carry.stop(asset);
    return { result, carry: carry.status(asset) };
  }
  async function carryConfig(body) {
    only(body, ['asset', 'idempotencyKey', ...CARRY_CFG_KEYS]);
    const asset = carryAsset(body.asset);
    const k = idemKey(body, { optional: true });
    const patch = Object.fromEntries(CARRY_CFG_KEYS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
    if (Object.keys(patch).length === 0) throw invalid('empty_patch', 'No hay ningún ajuste que cambiar');
    await carry.validate(asset, patch);
    consume(k);
    const { cfg } = await carry.configure(asset, patch);
    return { cfg, carry: carry.status(asset) };
  }

  // Resumen de farmeo con los fills y el funding reales (solo lectura).
  async function farming() {
    return { farming: farmingSummary({ store, now: now() }) };
  }

  const ROUTES = {
    'GET /api/farming': farming,
    'GET /api/carry': carryState,
    'GET /api/carry/candidates': async () => ({ candidates: candidates ? await candidates() : [], at: now() }),
    'GET /api/carry/cycles': carryCycles,
    'GET /api/carry/paper': carryPaper,
    'POST /api/carry/start': carryStart,
    'POST /api/carry/stop': carryStop,
    'POST /api/carry/config': carryConfig,
    'GET /api/spread': spreadState,
    'GET /api/spread/cycles': spreadCycles,
    'GET /api/spread/paper': spreadPaper,
    'GET /api/operations': operationHistory,
    'POST /api/spread/start': spreadStart,
    'POST /api/spread/stop': spreadStop,
    'POST /api/spread/config': spreadConfig,
    'GET /api/state': () => state(),
    'GET /api/assets': async () => ({ assets: await assetsList() }),
    'POST /api/manual/pair': manualPair,
    'POST /api/manual/pair-maker': manualPairMaker,
    'POST /api/manual/close-maker': manualCloseMaker,
    'POST /api/manual/leg': manualLeg,
    'POST /api/manual/close': manualClose,
    'POST /api/close-all': closeAll,
    'POST /api/settings': saveSettings,
    'POST /api/unpause': unpause,
    'POST /api/reminders/done': reminderChange((id) => reminders.done(id)),
    'POST /api/reminders/snooze': reminderChange((id) => reminders.snooze(id)),
    'POST /api/op/force-fail': forceFail,
  };
  const PATHS = new Set(Object.keys(ROUTES).map((r) => r.split(' ')[1]));

  function mapError(e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.code, message: e.message } };
    if (e instanceof ExecutorRefused) {
      return { status: STATUS_OF_REFUSAL[e.code] ?? 422, body: { error: e.code, message: e.message } };
    }
    if (e instanceof SpreadError) return { status: e.status, body: { error: e.code, message: e.message } };
    if (e instanceof VenueError) return { status: 502, body: { error: 'venue', venue: e.venue, kind: e.kind, message: e.message } };
    return { status: 500, body: { error: 'internal', message: 'Error interno' } };
  }

  async function serveStatic(req, res, pathname) {
    if (!root) return send(res, 404, { error: 'not_found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
    let rel;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return send(res, 400, { error: 'bad_path' });
    }
    if (rel.includes('\0')) return send(res, 400, { error: 'bad_path' });
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = resolve(root, `.${rel.replace(/\\/g, '/')}`);
    if (!file.startsWith(root + sep)) return send(res, 403, { error: 'forbidden' });
    let data;
    try {
      data = await readFile(file);
    } catch {
      return send(res, 404, { error: 'not_found' });
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': CSP,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  return async function handler(req, res) {
    let pathname = '/';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      if (!pathname.startsWith('/api/')) return await serveStatic(req, res, pathname);
      const user = authenticate(req);
      if (!user) return send(res, 401, { error: 'unauthorized', message: 'Ábrelo desde Telegram' });
      const route = ROUTES[`${req.method} ${pathname}`];
      if (!route) return send(res, PATHS.has(pathname) ? 405 : 404, { error: PATHS.has(pathname) ? 'method' : 'not_found' });
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      const out = await route(body, user, url.searchParams);
      return send(res, 200, { ok: true, ...out });
    } catch (e) {
      const { status, body } = mapError(e);
      if (status >= 500) log(redact(`[api] ${req.method} ${pathname}: ${status === 500 ? (e?.stack ?? e) : e.message}`));
      return send(res, status, body);
    }
  };
}
