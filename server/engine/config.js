// Configuración del motor desde el entorno (cargado con --env-file=.env). Falla rápido con un mensaje claro;
// ningún mensaje de error contiene el valor de una clave privada (walletFromKey solo dice "no es 0x + 64 hex").
import { walletFromKey } from '../execution/txflow-signing.js';
import { MAKER_DEFAULTS } from './maker.js';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const RISEX_MAX_LEVERAGE = 25; // el menor máximo de los dos venues (TxFlow XAU admite 60)
const DEFAULT_LEVERAGE = 10;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const str = (env, name) => {
  const v = env[name];
  return v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim();
};
const positive = (env, name, fallback) => {
  const v = str(env, name);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || !(n > 0)) throw new ConfigError(`${name} debe ser un número mayor que 0`);
  return n;
};

// max: el tope efectivo (FS_MAX_LEVERAGE si está puesto; si no, el máximo del venue).
// >= 0 (0 is valid: no retries / no reprices)
// número >= 0 (admite decimales)
const nonNegativeNum = (env, name, fallback) => {
  const v = str(env, name);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ConfigError(`${name} debe ser un número mayor o igual que 0`);
  return n;
};
// lista de números separada por comas; definida pero vacía = lista vacía (apaga la función)
const numberList = (env, name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === null) return fallback;
  const parts = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  const out = parts.map(Number);
  if (out.some((n) => !Number.isFinite(n))) throw new ConfigError(`${name} debe ser una lista de números separada por comas`);
  return out;
};
const nonNegative = (env, name, fallback) => {
  const v = str(env, name);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError(`${name} debe ser un entero mayor o igual que 0`);
  return n;
};
export const BUSY_ALERT_MS = 15_000;

/** Valida la parte `maker` de la configuración (opcional: sin ella la pata maker está desactivada). */
export function checkMakerConfig(m) {
  const need = (cond, msg) => { if (!cond) throw new ConfigError(msg); };
  need(m.pollMs >= 200, 'FS_MAKER_POLL_MS no puede ser menor que 200 ms (respeta los límites de peticiones de los venues)');
  for (const [k, v] of Object.entries({ lifeMs: m.lifeMs, coverBudgetMs: m.coverBudgetMs, cancelWaitMs: m.cancelWaitMs, placeGraceMs: m.placeGraceMs, stuckMs: m.stuckMs ?? 1 })) {
    need(Number.isFinite(v) && v > 0, `maker.${k} debe ser mayor que 0`);
  }
  need(m.adverseBps === undefined || (Number.isFinite(m.adverseBps) && m.adverseBps >= 0), 'FS_MAKER_ADVERSE_BPS debe ser un número >= 0 (0 = apagado)');
  need(Number.isInteger(m.cancelTries) && m.cancelTries >= 1, 'FS_MAKER_CANCEL_TRIES debe ser un entero >= 1');
  need(m.improveTicks === undefined || (Number.isInteger(m.improveTicks) && m.improveTicks >= 0), 'FS_MAKER_IMPROVE_TICKS debe ser un entero >= 0 (0 = unirse al mejor precio)');
  need(Number.isInteger(m.rejectRetries) && m.rejectRetries >= 0 && Number.isInteger(m.maxReprices) && m.maxReprices >= 0, 'FS_MAKER_REJECT_RETRIES y FS_MAKER_MAX_REPRICES deben ser enteros >= 0');
  return m;
}

export function checkLeverage(n, name = 'FS_LEVERAGE', max = RISEX_MAX_LEVERAGE) {
  if (!Number.isInteger(n) || n < 1 || n > RISEX_MAX_LEVERAGE) {
    throw new ConfigError(`${name} debe ser un entero entre 1 y ${RISEX_MAX_LEVERAGE}`);
  }
  if (n > max) throw new ConfigError(`${name}=${n} supera FS_MAX_LEVERAGE=${max}: baja el apalancamiento o sube el tope`);
  return n;
}

function checkKey(name, value) {
  if (value == null || String(value).trim() === '') throw new ConfigError(`falta ${name} en .env`);
  try {
    walletFromKey(value);
  } catch (e) {
    throw new ConfigError(`${name} inválida: ${e.message}`); // el mensaje de walletFromKey no incluye la clave
  }
}
function checkAccount(name, value) {
  if (value == null || !ADDRESS_RE.test(String(value))) throw new ConfigError(`${name} falta o no es una dirección 0x de 40 hex`);
}

/** Valida una configuración ya construida (loadConfig, o un objeto montado a mano en tests). */
export function validateConfig(c) {
  checkAccount('FS_TXFLOW_ACCOUNT', c.txflow?.account);
  checkKey('FS_TXFLOW_AGENT_KEY', c.txflow?.agentKey);
  checkAccount('FS_RISEX_ACCOUNT', c.risex?.account);
  checkKey('FS_RISEX_SIGNER_KEY', c.risex?.signerKey);
  if (c.devNoAuth && c.nodeEnv === 'production') throw new ConfigError('FS_ENGINE_DEV_NOAUTH=1 no se permite con NODE_ENV=production');
  // Sin autenticación solo en una máquina local aislada: nunca junto a un bot de Telegram real ni escuchando fuera de loopback.
  if (c.devNoAuth && c.telegram) throw new ConfigError('FS_ENGINE_DEV_NOAUTH=1 no se permite con FS_TG_BOT_TOKEN puesto');
  if (c.devNoAuth && !LOOPBACK.has(String(c.host ?? '127.0.0.1').toLowerCase())) {
    throw new ConfigError('FS_ENGINE_DEV_NOAUTH=1 solo se permite escuchando en loopback (FS_ENGINE_HOST=127.0.0.1, ::1 o localhost)');
  }
  if (!c.telegram && !c.devNoAuth) {
    throw new ConfigError('falta FS_TG_BOT_TOKEN (sin Telegram solo se arranca con FS_ENGINE_DEV_NOAUTH=1 y fuera de producción)');
  }
  if (c.telegram && !(c.telegram.chatIds?.length > 0)) throw new ConfigError('FS_TG_CHAT_IDS vacío: hace falta al menos un id de chat');
  // En producción la mini app es el único panel de control: sin URL https el botón de /start no funcionaría.
  if (c.telegram && c.nodeEnv === 'production' && !/^https:\/\/\S+$/.test(c.telegram.webAppUrl ?? '')) {
    throw new ConfigError('FS_TG_WEBAPP_URL es obligatoria en producción y debe empezar por https://');
  }
  checkLeverage(c.maxLeverage ?? RISEX_MAX_LEVERAGE, 'FS_MAX_LEVERAGE');
  checkLeverage(c.leverage, 'FS_LEVERAGE', c.maxLeverage ?? RISEX_MAX_LEVERAGE);
  if (!(c.maxLegNotionalUsd > 0) || !(c.maxSlippageBps > 0)) throw new ConfigError('FS_MAX_LEG_NOTIONAL_USD y FS_MAX_SLIPPAGE_BPS deben ser mayores que 0');
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new ConfigError('FS_ENGINE_PORT inválido');
  if (c.spread) checkSpreadConfig(c.spread);
  if (c.carry) checkCarryConfig(c.carry);
  if (c.maker) checkMakerConfig(c.maker);
  return c;
}

// Estrategia de arbitraje de spread (spec §5.6). Valores por defecto de partida: ajústalos a tu capital y a tus datos.
export const SPREAD_DEFAULTS = {
  size: 0.01, // XAU por pata (~40 $ de nocional; cabe en el tope de prueba de 50 $). Súbelo a mano cuando el paper convenza
  targetPct: 100, // % de las comisiones de ida y vuelta a recuperar antes de cerrar
  percentile: 90, // entra cuando el spread supera este percentil de las últimas 24 h
  minHours: 6, // horas mínimas de datos para operar
  maxCycleHours: 12, // alerta (y cierre opcional) con un ciclo abierto más tiempo
  closeOnMaxHours: false,
  maxDailyCostUsd: 0, // tope diario de coste neto de ciclos reales (USD, día UTC); 0 = sin tope. Solo frena aperturas
  evFilter: false, // filtro de valor esperado: entrada + percentil Q del spread de salida >= objetivo × comisiones
  evPercentile: 75, // Q del filtro de valor esperado
  useMaker: false, // abrir y cerrar al objetivo con la pata maker de RISEx (requiere FS_MAKER_ENABLED=1)
  maxLossPct: 1, // % del nocional: cierra si el ciclo pierde más (spread + comisiones teóricas)
  maxAdverseFundingApr: 30, // no abre si el funding neto a nuestro cargo supera este APR % (anualizado)
  slippageAlertBps: 5, // avisa si lo capturado de verdad queda más de X pb por debajo de lo estimado al decidir
  rule: 'percentile', // 'percentile' (entrada por percentil, cierre al objetivo) o 'bands' (bandas adaptables con vuelta, ver spread-arb.js)
  bandWindowH: 12, // bandas: horas de la mediana móvil de la diferencia de precios
  bandHalfBps: 6.1, // bandas: distancia desde la mediana a cada banda, en pb del precio (2,5 USD con el oro a 4075)
  bandMaxWidthBps: 3.7, // bandas: no opera si la suma de las dos horquillas supera esto (fines de semana, libro vacío)
  bandTolBps: 1.5, // bandas: lo que puede empeorar el precio de TxFlow desde la señal; más allá la orden no se ejecuta
  bandPersistS: 2, // bandas: segundos que la señal debe cumplirse sin interrupción antes de abrir o cerrar por banda (0 = al instante)
  bandMaxCostBps: 5, // bandas: coste esperado máximo de un ciclo (entrada + salida en la banda contraria − comisiones), en pb del
  //                    nocional; 0 = solo ciclos que esperan cubrir comisiones (con ±6,1 pb casi nunca: el farmeo se para)
  bandFundingBias: false, // bandas: sesgo de funding (solo entra en la dirección que cobra funding; ver spread-arb.js). Apagado = simétrico como siempre
  bandFundingMinApr: 3, // bandas: una dirección está «financiada» si cobra al menos este APR % de funding neto
  bandUnfundedHalfBps: 0, // bandas: distancia a la banda para ENTRAR en la dirección sin funding (pb); 0 = nunca entra en ella
  lossConfirmS: 90, // tope de pérdida: segundos seguidos que debe mantenerse la pérdida (con muestras válidas) antes de cerrar; 0 = sin confirmación
  lossMaxWidthBps: 10, // tope de pérdida: una fila con la suma de horquillas por encima de esto (pb del precio) no vale como muestra
  lossTolBps: 10, // tope de pérdida: tolerancia de precio del límite de TxFlow con el que se cierra
  lossLimitS: 300, // tope de pérdida: segundos que el cierre usa límite antes de caer a un cierre sin límite (cerrar siempre gana)
  volPauseWidthBps: 20, // pausa por volatilidad: la suma de horquillas supera esto (pb)
  volPauseMoveBps: 30, // pausa por volatilidad: el precio medio se movió más de esto (pb) en <= 5 s
  volPauseS: 120, // pausa por volatilidad: segundos sin abrir/completar/cerrar por banda tras la última señal
};
// Estrategia de carry de funding (delta-neutral RISEx <-> TxFlow). Una instancia por activo; arranca PARADA.
export const CARRY_DEFAULTS = {
  size: 0.01, // XAU por pata
  minApr: 5, // carry medio de 24 h mínimo (APR %) para abrir
  expectedHoldH: 72, // horas de tenencia esperada para valorar si el carry paga las comisiones
  feeSafety: 1.2, // el carry esperado + el spread de entrada deben superar comisiones × este factor
  maxEntryCostBps: 3, // no abre si el spread de entrada es peor que -X pb
  minSamples: 12, // muestras de funding mínimas en 24 h para decidir (con 5 min entre muestras ≈ 1 h)
  flipH: 6, // ventana (h) del giro del carry
  flipApr: 2, // cierra si la media de flipH horas va en contra en más de X APR %
  flipTakerApr: 10, // si va en contra en más de X APR %, el cierre es urgente y a taker
  rotate: false, // al quedar «cubierto», cerrar y reabrir en la misma dirección
  maxPriceLossPct: 0.5, // % del nocional: PnL de precio a mercado por debajo de -X % cierra a taker
  maxHoldD: 14, // días: alerta (y cierre opcional)
  closeOnMaxHold: false,
  useMaker: false, // salidas no urgentes con la pata maker (requiere FS_MAKER_ENABLED=1)
  maxDailyCostUsd: 0, // tope diario de coste neto del par: suma el spread y el carry de ese activo (USD, día UTC); 0 = sin tope
};
// Tarifas EFECTIVAS medidas en los venues reales el 2026-11-03 (RISEx 3 / 1 pb; TxFlow 4,275 / 1,425 pb: las listadas 4,5 / 1,5 menos un 5 %).
export const DEFAULT_FEES_BPS = { risexTakerBps: 3, txflowTakerBps: 4.275, risexMakerBps: 1, txflowMakerBps: 1.425 };
// Sondeo de fills y funding reales de los venues (solo lectura) y alerta si la comisión real difiere de la teórica.
export const DEFAULT_FILLS = { feeAlertBps: 0.5, pollMs: 30_000, fastMs: 5_000, fundingMs: 300_000 };
export const DEFAULT_PAPER_TARGETS = [25, 50, 75, 100, 150];
export const DEFAULT_BAND_PAPER_HALVES = [6, 8, 10, 12, 15]; // paper de bandas: semianchos (pb) de las instancias virtuales
export const DEFAULT_BAND_PAPER_LATENCY_MS = 3000; // paper de bandas: espera entre la señal y el precio de la pata de RISEx

/** Valida la parte `carry` de la configuración. */
export function checkCarryConfig(c) {
  const need = (cond, msg) => { if (!cond) throw new ConfigError(msg); };
  const d = c.defaults;
  need(Array.isArray(c.assets), 'FS_CARRY_ASSETS debe ser una lista');
  need(d.size > 0 && Number.isFinite(d.size), 'FS_CARRY_SIZE debe ser mayor que 0');
  need(d.minApr >= 0 && d.minApr <= 1e6, 'FS_CARRY_MIN_APR debe estar entre 0 y 1000000');
  need(d.expectedHoldH > 0 && d.expectedHoldH <= 24 * 90, 'FS_CARRY_EXPECTED_HOLD_H debe estar entre 0 y 2160');
  need(d.feeSafety >= 1 && d.feeSafety <= 100, 'FS_CARRY_FEE_SAFETY debe estar entre 1 y 100');
  need(d.maxEntryCostBps >= 0 && d.maxEntryCostBps <= 1000, 'FS_CARRY_MAX_ENTRY_COST_BPS debe estar entre 0 y 1000');
  need(d.flipH > 0 && d.flipH <= 24, 'FS_CARRY_FLIP_H debe estar entre 0 y 24');
  need(d.flipApr >= 0 && d.flipTakerApr >= d.flipApr, 'FS_CARRY_FLIP_APR >= 0 y FS_CARRY_FLIP_TAKER_APR >= FS_CARRY_FLIP_APR');
  need(d.maxPriceLossPct > 0 && d.maxPriceLossPct <= 50, 'FS_CARRY_MAX_PRICE_LOSS_PCT debe estar entre 0 y 50');
  need(d.maxHoldD > 0 && d.maxHoldD <= 365, 'FS_CARRY_MAX_HOLD_D debe estar entre 0 y 365');
  need(Number.isFinite(d.maxDailyCostUsd) && d.maxDailyCostUsd >= 0, 'FS_CARRY_MAX_DAILY_COST_USD debe ser >= 0');
  return c;
}

/** Valida la parte `spread` de la configuración (opcional: sin ella se usan los valores por defecto). */
export function checkSpreadConfig(sp) {
  const need = (cond, msg) => { if (!cond) throw new ConfigError(msg); };
  const d = sp.defaults;
  need(Array.isArray(sp.assets), 'FS_SPREAD_ASSETS debe ser una lista');
  need(d.size > 0 && Number.isFinite(d.size), 'FS_SPREAD_SIZE debe ser mayor que 0');
  need(d.targetPct > 0 && d.targetPct <= 1000, 'FS_SPREAD_TARGET_PCT debe estar entre 0 y 1000');
  need(d.percentile >= 50 && d.percentile < 100, 'FS_SPREAD_PERCENTILE debe estar entre 50 y 100');
  need(d.minHours > 0 && d.minHours <= 24, 'FS_SPREAD_MIN_HOURS debe estar entre 0 y 24');
  need(d.maxCycleHours > 0 && d.maxCycleHours <= 720, 'FS_SPREAD_MAX_CYCLE_HOURS debe estar entre 0 y 720');
  need(d.maxLossPct > 0 && d.maxLossPct <= 50, 'FS_SPREAD_MAX_LOSS_PCT debe estar entre 0 y 50');
  need(d.maxAdverseFundingApr >= 0 && d.maxAdverseFundingApr <= 1e6, 'FS_SPREAD_MAX_ADVERSE_FUNDING debe estar entre 0 y 1000000 (APR %)');
  need(Number.isFinite(d.maxDailyCostUsd) && d.maxDailyCostUsd >= 0, 'FS_SPREAD_MAX_DAILY_COST_USD debe ser >= 0 (0 = sin tope)');
  need(d.evPercentile > 0 && d.evPercentile < 100, 'FS_SPREAD_EV_PERCENTILE debe estar entre 0 y 100');
  need(['percentile', 'bands'].includes(d.rule), 'FS_SPREAD_RULE debe ser percentile o bands');
  need(d.bandWindowH <= 24, 'FS_SPREAD_BAND_WINDOW_H no puede pasar de 24 h');
  need(d.bandPersistS >= 0 && d.bandPersistS <= 60, 'FS_SPREAD_BAND_PERSIST_S debe estar entre 0 y 60');
  need(!(d.bandMaxCostBps > 100), 'FS_SPREAD_BAND_MAX_COST_BPS no puede pasar de 100 pb');
  need(d.slippageAlertBps >= 0 && d.slippageAlertBps <= 10000, 'FS_SPREAD_SLIPPAGE_ALERT_BPS debe estar entre 0 y 10000');
  need(d.lossConfirmS >= 0 && d.lossConfirmS <= 3600, 'FS_SPREAD_LOSS_CONFIRM_S debe estar entre 0 y 3600');
  need(d.lossMaxWidthBps > 0 && d.lossMaxWidthBps <= 1000, 'FS_SPREAD_LOSS_MAX_WIDTH_BPS debe estar entre 0 y 1000');
  need(d.lossTolBps > 0 && d.lossTolBps <= 1000, 'FS_SPREAD_LOSS_TOL_BPS debe estar entre 0 y 1000');
  need(d.lossLimitS >= 0 && d.lossLimitS <= 86400, 'FS_SPREAD_LOSS_LIMIT_S debe estar entre 0 y 86400');
  need(d.volPauseWidthBps > 0 && d.volPauseWidthBps <= 10000, 'FS_SPREAD_VOL_PAUSE_WIDTH_BPS debe estar entre 0 y 10000');
  need(d.volPauseMoveBps > 0 && d.volPauseMoveBps <= 10000, 'FS_SPREAD_VOL_PAUSE_MOVE_BPS debe estar entre 0 y 10000');
  need(d.volPauseS >= 0 && d.volPauseS <= 3600, 'FS_SPREAD_VOL_PAUSE_S debe estar entre 0 y 3600');
  need(Object.values(sp.fees).every((x) => x >= 0), 'las comisiones no pueden ser negativas');
  need(sp.paperTargets.length > 0 && sp.paperTargets.every((t) => t > 0), 'FS_SPREAD_PAPER_TARGETS: objetivos mayores que 0');
  need(typeof d.bandFundingBias === 'boolean', 'FS_SPREAD_BAND_FUNDING_BIAS debe ser 0 o 1');
  need(d.bandFundingMinApr >= 0 && d.bandFundingMinApr <= 1000, 'FS_SPREAD_BAND_FUNDING_MIN_APR debe estar entre 0 y 1000');
  need(d.bandUnfundedHalfBps >= 0 && d.bandUnfundedHalfBps <= 1000, 'FS_SPREAD_BAND_UNFUNDED_HALF_BPS debe estar entre 0 y 1000');
  if (sp.bandPaperHalves !== undefined) need(Array.isArray(sp.bandPaperHalves) && sp.bandPaperHalves.every((h) => Number.isFinite(h) && h > 0 && h <= 1000), 'FS_SPREAD_BAND_PAPER_HALVES: lista de números entre 0 y 1000 (vacía = apagado)');
  if (sp.bandPaperLatencyMs !== undefined) need(Number.isFinite(sp.bandPaperLatencyMs) && sp.bandPaperLatencyMs >= 0 && sp.bandPaperLatencyMs <= 600000, 'FS_SPREAD_BAND_PAPER_LATENCY_MS debe estar entre 0 y 600000');
  return sp;
}

export function loadConfig(env = process.env) {
  const token = str(env, 'FS_TG_BOT_TOKEN');
  const idsRaw = str(env, 'FS_TG_CHAT_IDS');
  const chatIds = idsRaw === null ? [] : idsRaw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const n = Number(s);
    if (!/^-?\d+$/.test(s) || !Number.isSafeInteger(n)) throw new ConfigError(`FS_TG_CHAT_IDS: "${s.slice(0, 20)}" no es un id numérico`);
    return n;
  });
  const portRaw = str(env, 'FS_ENGINE_PORT');
  const port = portRaw === null ? 5180 : Number(portRaw);
  // FS_MAX_LEVERAGE (si está puesto) es el tope del apalancamiento del entorno y del guardado desde la mini app.
  const maxRaw = str(env, 'FS_MAX_LEVERAGE');
  const maxLeverage = maxRaw === null ? RISEX_MAX_LEVERAGE : checkLeverage(Number(maxRaw), 'FS_MAX_LEVERAGE');
  const levRaw = str(env, 'FS_LEVERAGE');
  // sin FS_LEVERAGE, el defecto (10x) también respeta el tope
  const leverage = levRaw === null ? Math.min(DEFAULT_LEVERAGE, maxLeverage) : checkLeverage(Number(levRaw), 'FS_LEVERAGE', maxLeverage);
  if (env.FS_TXFLOW_WS_FILLS === '1' && env.FS_TXFLOW_PRIVATE_WS !== '1') throw new ConfigError('FS_TXFLOW_WS_FILLS=1 exige FS_TXFLOW_PRIVATE_WS=1 (el fill se detecta por el WebSocket privado de TxFlow)');
  const assets = (str(env, 'FS_ENGINE_ASSETS') ?? 'XAU').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

  const config = {
    txflow: { account: str(env, 'FS_TXFLOW_ACCOUNT'), agentKey: str(env, 'FS_TXFLOW_AGENT_KEY') },
    risex: { account: str(env, 'FS_RISEX_ACCOUNT'), signerKey: str(env, 'FS_RISEX_SIGNER_KEY') },
    dbPath: str(env, 'FS_ENGINE_DB') ?? 'data/engine.db',
    port,
    host: str(env, 'FS_ENGINE_HOST') ?? '127.0.0.1',
    telegram: token ? { token, chatIds, webAppUrl: str(env, 'FS_TG_WEBAPP_URL') } : null,
    leverage,
    maxLeverage,
    maxLegNotionalUsd: positive(env, 'FS_MAX_LEG_NOTIONAL_USD', 50),
    maxTotalNotionalUsd: nonNegative(env, 'FS_BOT_MAX_TOTAL_NOTIONAL_USD', 0),
    // techo del tope por pata que se puede guardar desde la mini app (y que se aplica a un ajuste guardado al arrancar)
    maxLegNotionalCeilingUsd: positive(env, 'FS_MAX_LEG_NOTIONAL_CEILING_USD', 50_000),
    maxSlippageBps: positive(env, 'FS_MAX_SLIPPAGE_BPS', 30),
    assets,
    venueTimeoutMs: positive(env, 'FS_VENUE_TIMEOUT_MS', 10000),
    txflowMinGapMs: positive(env, 'FS_TXFLOW_MIN_GAP_MS', 250),
    // TxFlow rechaza un mercado entero («instrument <n> is not allowed»): nada que empiece por RISEx en ese activo hasta que TxFlow
    // acepte una orden suya o pase este tiempo desde el último rechazo (ver executor.js)
    txflowBlockMs: positive(env, 'FS_TXFLOW_BLOCK_MS', 600_000),
    txflowBookStream: env.FS_TXFLOW_WS !== '0', // libros de TxFlow por WebSocket (REST si cae); FS_TXFLOW_WS=0 lo apaga
    risexBookStream: env.FS_RISEX_WS !== '0', // libros de RISEx por WebSocket (REST si cae o si el checksum falla); FS_RISEX_WS=0 lo apaga
    txflowPrivateStream: env.FS_TXFLOW_PRIVATE_WS === '1', // canales privados de TxFlow, solo en sombra (no decide nada). Apagado por defecto: FS_TXFLOW_PRIVATE_WS=1 lo enciende
    txflowWsFills: env.FS_TXFLOW_WS_FILLS === '1', // el WebSocket privado de TxFlow DETECTA el fill (la cobertura sale sin esperar a REST; REST verifica). Apagado por defecto; exige FS_TXFLOW_PRIVATE_WS=1
    risexPrivateStream: env.FS_RISEX_PRIVATE_WS === '1', // posiciones/fills privados; REST durante cortes y recuperación. Apagado por defecto (aún sin órdenes reales): FS_RISEX_PRIVATE_WS=1 lo enciende
    bookEvents: env.FS_BOOK_EVENTS === '1', // evalúa spreads al cambiar cualquiera de los libros WS; sondeo de respaldo. Apagado por defecto (aún sin órdenes reales): FS_BOOK_EVENTS=1 lo enciende
    devNoAuth: str(env, 'FS_ENGINE_DEV_NOAUTH') === '1',
    nodeEnv: str(env, 'NODE_ENV'),
    // Pata maker en RISEx (post-only) cubierta a taker en TxFlow: desactivada por defecto (FS_MAKER_ENABLED=0).
    maker: {
      enabled: str(env, 'FS_MAKER_ENABLED') === '1',
      lifeMs: positive(env, 'FS_MAKER_LIFE_MS', MAKER_DEFAULTS.lifeMs),
      pollMs: positive(env, 'FS_MAKER_POLL_MS', MAKER_DEFAULTS.pollMs),
      coverBudgetMs: positive(env, 'FS_MAKER_COVER_BUDGET_MS', MAKER_DEFAULTS.coverBudgetMs),
      rejectRetries: nonNegative(env, 'FS_MAKER_REJECT_RETRIES', MAKER_DEFAULTS.rejectRetries),
      maxReprices: nonNegative(env, 'FS_MAKER_MAX_REPRICES', MAKER_DEFAULTS.maxReprices),
      cancelWaitMs: positive(env, 'FS_MAKER_CANCEL_WAIT_MS', MAKER_DEFAULTS.cancelWaitMs),
      cancelTries: positive(env, 'FS_MAKER_CANCEL_TRIES', MAKER_DEFAULTS.cancelTries),
      improveTicks: nonNegative(env, 'FS_MAKER_IMPROVE_TICKS', MAKER_DEFAULTS.improveTicks),
      placeGraceMs: MAKER_DEFAULTS.placeGraceMs,
      stuckMs: positive(env, 'FS_MAKER_STUCK_MS', MAKER_DEFAULTS.stuckMs),
      adverseBps: nonNegative(env, 'FS_MAKER_ADVERSE_BPS', MAKER_DEFAULTS.adverseBps),
      adverseStaleMs: MAKER_DEFAULTS.adverseStaleMs,
    },
    fundingScanMs: positive(env, 'FS_FUNDING_SCAN_MS', 5 * 60_000),
    scoutMs: nonNegative(env, 'FS_SCOUT_MS', 3000), // explorador de pares: una lectura de libro cada tanto; 0 = apagado
    // grabación de libros de pares candidatos, sin operar: una lectura cada ms, por turnos; FS_RECORD_MS=0 la apaga
    record: {
      ms: nonNegative(env, 'FS_RECORD_MS', 2000),
      usd: positive(env, 'FS_RECORD_USD', 8000),
      assets: (str(env, 'FS_RECORD_ASSETS') ?? 'SOL,XRP,NEAR,ENA').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    },
    // Universo del carry (solo lectura): lee el funding de TODOS los activos comunes (más espaciado que el de los activos seguidos)
    // y vigila el boost de puntos de RISEx. FS_UNIVERSE=0 / FS_BOOST_WATCH=0 los apagan.
    universe: {
      enabled: str(env, 'FS_UNIVERSE') !== '0',
      scanMs: positive(env, 'FS_UNIVERSE_SCAN_MS', 15 * 60_000),
      gapMs: nonNegative(env, 'FS_UNIVERSE_GAP_MS', 1000),
      boostWatch: str(env, 'FS_BOOST_WATCH') !== '0',
      boostMs: positive(env, 'FS_BOOST_WATCH_MS', 5 * 60_000),
    },
    busyAlertMs: positive(env, 'FS_BUSY_ALERT_MS', BUSY_ALERT_MS),
    fills: {
      feeAlertBps: positive(env, 'FS_FEE_ALERT_BPS', DEFAULT_FILLS.feeAlertBps),
      pollMs: positive(env, 'FS_FILLS_POLL_MS', DEFAULT_FILLS.pollMs),
      fastMs: positive(env, 'FS_FILLS_FAST_MS', DEFAULT_FILLS.fastMs),
      fundingMs: positive(env, 'FS_FUNDING_POLL_MS', DEFAULT_FILLS.fundingMs),
    },
    carry: {
      assets: (str(env, 'FS_CARRY_ASSETS') ?? 'XAU').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
      defaults: {
        size: positive(env, 'FS_CARRY_SIZE', CARRY_DEFAULTS.size),
        minApr: nonNegative(env, 'FS_CARRY_MIN_APR', CARRY_DEFAULTS.minApr),
        expectedHoldH: positive(env, 'FS_CARRY_EXPECTED_HOLD_H', CARRY_DEFAULTS.expectedHoldH),
        feeSafety: positive(env, 'FS_CARRY_FEE_SAFETY', CARRY_DEFAULTS.feeSafety),
        maxEntryCostBps: nonNegative(env, 'FS_CARRY_MAX_ENTRY_COST_BPS', CARRY_DEFAULTS.maxEntryCostBps),
        flipH: positive(env, 'FS_CARRY_FLIP_H', CARRY_DEFAULTS.flipH),
        flipApr: nonNegative(env, 'FS_CARRY_FLIP_APR', CARRY_DEFAULTS.flipApr),
        flipTakerApr: nonNegative(env, 'FS_CARRY_FLIP_TAKER_APR', CARRY_DEFAULTS.flipTakerApr),
        rotate: str(env, 'FS_CARRY_ROTATE') === '1',
        maxPriceLossPct: positive(env, 'FS_CARRY_MAX_PRICE_LOSS_PCT', CARRY_DEFAULTS.maxPriceLossPct),
        maxHoldD: positive(env, 'FS_CARRY_MAX_HOLD_D', CARRY_DEFAULTS.maxHoldD),
        closeOnMaxHold: str(env, 'FS_CARRY_CLOSE_ON_MAX_HOLD') === '1',
        useMaker: str(env, 'FS_CARRY_USE_MAKER') === '1',
        maxDailyCostUsd: nonNegative(env, 'FS_CARRY_MAX_DAILY_COST_USD', CARRY_DEFAULTS.maxDailyCostUsd),
      },
    },
    spread: {
      assets: (str(env, 'FS_SPREAD_ASSETS') ?? 'XAU').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
      defaults: {
        size: positive(env, 'FS_SPREAD_SIZE', SPREAD_DEFAULTS.size),
        targetPct: positive(env, 'FS_SPREAD_TARGET_PCT', SPREAD_DEFAULTS.targetPct),
        percentile: positive(env, 'FS_SPREAD_PERCENTILE', SPREAD_DEFAULTS.percentile),
        minHours: positive(env, 'FS_SPREAD_MIN_HOURS', SPREAD_DEFAULTS.minHours),
        maxCycleHours: positive(env, 'FS_SPREAD_MAX_CYCLE_HOURS', SPREAD_DEFAULTS.maxCycleHours),
        closeOnMaxHours: str(env, 'FS_SPREAD_CLOSE_ON_MAX_HOURS') === '1',
        useMaker: str(env, 'FS_SPREAD_USE_MAKER') === '1',
        maxDailyCostUsd: nonNegative(env, 'FS_SPREAD_MAX_DAILY_COST_USD', SPREAD_DEFAULTS.maxDailyCostUsd),
        evFilter: str(env, 'FS_SPREAD_EV_FILTER') === '1',
        evPercentile: positive(env, 'FS_SPREAD_EV_PERCENTILE', SPREAD_DEFAULTS.evPercentile),
        maxLossPct: positive(env, 'FS_SPREAD_MAX_LOSS_PCT', SPREAD_DEFAULTS.maxLossPct),
        maxAdverseFundingApr: positive(env, 'FS_SPREAD_MAX_ADVERSE_FUNDING', SPREAD_DEFAULTS.maxAdverseFundingApr),
        slippageAlertBps: positive(env, 'FS_SPREAD_SLIPPAGE_ALERT_BPS', SPREAD_DEFAULTS.slippageAlertBps),
        rule: str(env, 'FS_SPREAD_RULE') ?? SPREAD_DEFAULTS.rule,
        bandWindowH: positive(env, 'FS_SPREAD_BAND_WINDOW_H', SPREAD_DEFAULTS.bandWindowH),
        bandHalfBps: positive(env, 'FS_SPREAD_BAND_HALF_BPS', SPREAD_DEFAULTS.bandHalfBps),
        bandMaxWidthBps: positive(env, 'FS_SPREAD_BAND_MAX_WIDTH_BPS', SPREAD_DEFAULTS.bandMaxWidthBps),
        bandTolBps: positive(env, 'FS_SPREAD_BAND_TOL_BPS', SPREAD_DEFAULTS.bandTolBps),
        bandPersistS: nonNegativeNum(env, 'FS_SPREAD_BAND_PERSIST_S', SPREAD_DEFAULTS.bandPersistS),
        bandMaxCostBps: nonNegative(env, 'FS_SPREAD_BAND_MAX_COST_BPS', SPREAD_DEFAULTS.bandMaxCostBps),
        bandFundingBias: str(env, 'FS_SPREAD_BAND_FUNDING_BIAS') === '1',
        bandFundingMinApr: nonNegativeNum(env, 'FS_SPREAD_BAND_FUNDING_MIN_APR', SPREAD_DEFAULTS.bandFundingMinApr),
        bandUnfundedHalfBps: nonNegativeNum(env, 'FS_SPREAD_BAND_UNFUNDED_HALF_BPS', SPREAD_DEFAULTS.bandUnfundedHalfBps),
        lossConfirmS: nonNegative(env, 'FS_SPREAD_LOSS_CONFIRM_S', SPREAD_DEFAULTS.lossConfirmS),
        lossMaxWidthBps: positive(env, 'FS_SPREAD_LOSS_MAX_WIDTH_BPS', SPREAD_DEFAULTS.lossMaxWidthBps),
        lossTolBps: positive(env, 'FS_SPREAD_LOSS_TOL_BPS', SPREAD_DEFAULTS.lossTolBps),
        lossLimitS: nonNegative(env, 'FS_SPREAD_LOSS_LIMIT_S', SPREAD_DEFAULTS.lossLimitS),
        volPauseWidthBps: positive(env, 'FS_SPREAD_VOL_PAUSE_WIDTH_BPS', SPREAD_DEFAULTS.volPauseWidthBps),
        volPauseMoveBps: positive(env, 'FS_SPREAD_VOL_PAUSE_MOVE_BPS', SPREAD_DEFAULTS.volPauseMoveBps),
        volPauseS: nonNegative(env, 'FS_SPREAD_VOL_PAUSE_S', SPREAD_DEFAULTS.volPauseS),
      },
      fees: {
        risexTakerBps: positive(env, 'FS_RISEX_TAKER_BPS', DEFAULT_FEES_BPS.risexTakerBps),
        txflowTakerBps: positive(env, 'FS_TXFLOW_TAKER_BPS', DEFAULT_FEES_BPS.txflowTakerBps),
        risexMakerBps: positive(env, 'FS_RISEX_MAKER_BPS', DEFAULT_FEES_BPS.risexMakerBps),
        txflowMakerBps: positive(env, 'FS_TXFLOW_MAKER_BPS', DEFAULT_FEES_BPS.txflowMakerBps),
      },
      bandPaperHalves: numberList(env, 'FS_SPREAD_BAND_PAPER_HALVES', DEFAULT_BAND_PAPER_HALVES),
      bandPaperLatencyMs: nonNegativeNum(env, 'FS_SPREAD_BAND_PAPER_LATENCY_MS', DEFAULT_BAND_PAPER_LATENCY_MS),
      paperTargets: (str(env, 'FS_SPREAD_PAPER_TARGETS') ?? DEFAULT_PAPER_TARGETS.join(',')).split(',').map((s) => Number(s.trim())).filter((n) => n !== 0),
    },
  };
  // Las claves no se enumeran: JSON.stringify / console.log de la config nunca las muestran.
  hideKey(config.txflow, 'agentKey');
  hideKey(config.risex, 'signerKey');
  if (config.telegram) hideKey(config.telegram, 'token');
  return validateConfig(config);
}

function hideKey(obj, k) {
  Object.defineProperty(obj, k, { value: obj[k], enumerable: false, writable: false, configurable: true });
}
