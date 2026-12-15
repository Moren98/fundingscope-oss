import { DatabaseSync } from 'node:sqlite';

const FINISHED = ['done', 'failed', 'unwound'];
const DUST = 1e-12;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ops (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  asset TEXT NOT NULL,
  plan TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  step TEXT,
  detail TEXT,
  created_ts INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ops_recent ON ops (created_ts DESC);
CREATE INDEX IF NOT EXISTS ops_asset_recent ON ops (asset, created_ts DESC);
CREATE TABLE IF NOT EXISTS fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT,
  venue TEXT NOT NULL,
  asset TEXT NOT NULL,
  owner TEXT NOT NULL,
  qty REAL NOT NULL,
  px REAL NOT NULL,
  fee REAL NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS fills_pos ON fills (venue, asset, owner);
CREATE TABLE IF NOT EXISTS baselines (
  venue TEXT NOT NULL,
  asset TEXT NOT NULL,
  qty REAL NOT NULL,
  PRIMARY KEY (venue, asset)
);
CREATE TABLE IF NOT EXISTS spreads (
  asset TEXT NOT NULL,
  ts INTEGER NOT NULL,
  buy_risex_pct REAL,
  sell_risex_pct REAL,
  risex_bid REAL,
  risex_ask REAL,
  txflow_bid REAL,
  txflow_ask REAL
);
CREATE INDEX IF NOT EXISTS spreads_asset_ts ON spreads (asset, ts);
-- Serie de funding por activo y venue (la escribe el escáner): tipo por intervalo (fracción), intervalo, APR % y próximo cobro (ms)
CREATE TABLE IF NOT EXISTS funding_rates (
  asset TEXT NOT NULL,
  venue TEXT NOT NULL,
  ts INTEGER NOT NULL,
  rate REAL NOT NULL,
  interval_ms INTEGER NOT NULL,
  apr REAL NOT NULL,
  next_ts INTEGER,
  PRIMARY KEY (asset, venue, ts)
);
-- Posiciones de carry de funding ya cerradas (reales y del paper): una fila por posición (una rotación = una fila nueva)
CREATE TABLE IF NOT EXISTS carry_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset TEXT NOT NULL,
  mode TEXT NOT NULL,
  variant TEXT NOT NULL,
  direction TEXT NOT NULL,
  entry_ts INTEGER NOT NULL,
  exit_ts INTEGER NOT NULL,
  size REAL,
  notional_usd REAL,
  hours REAL,
  funding_real_usd REAL,
  funding_est_usd REAL,
  fees_usd REAL,
  price_pnl_usd REAL,
  net_usd REAL,
  volume_usd REAL,
  reason TEXT,
  rotations INTEGER NOT NULL DEFAULT 0,
  fees_source TEXT,
  op_ids TEXT
);
CREATE INDEX IF NOT EXISTS carry_cycles_exit ON carry_cycles (mode, exit_ts);
-- Libros de todos los pares comunes, por turnos (explorador): solo para decidir cuáles merecen el colector rápido
CREATE TABLE IF NOT EXISTS scout_books (
  asset TEXT NOT NULL,
  ts INTEGER NOT NULL,
  risex_bid REAL NOT NULL,
  risex_ask REAL NOT NULL,
  txflow_bid REAL NOT NULL,
  txflow_ask REAL NOT NULL,
  risex_bid_sz REAL,
  risex_ask_sz REAL,
  txflow_bid_sz REAL,
  txflow_ask_sz REAL,
  PRIMARY KEY (asset, ts)
);
-- Libros de pares candidatos, sin operar: precio y coste de llenar el tamaño de referencia (null = el libro no llegaba)
CREATE TABLE IF NOT EXISTS record_books (
  asset TEXT NOT NULL,
  ts INTEGER NOT NULL,
  risex_bid REAL NOT NULL,
  risex_ask REAL NOT NULL,
  txflow_bid REAL NOT NULL,
  txflow_ask REAL NOT NULL,
  risex_buy_bps REAL,
  risex_sell_bps REAL,
  txflow_buy_bps REAL,
  txflow_sell_bps REAL,
  PRIMARY KEY (asset, ts)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS paused (asset TEXT PRIMARY KEY, reason TEXT);
-- Fills y pagos de funding REALES de los venues (sondeo de solo lectura). venue_id es el id único del venue: dedupe.
-- qty/px/fee en unidades del venue (fee en USD); ts en ms; side 'buy'|'sell'; liquidity 'maker'|'taker'|null.
-- op_id / link: a qué op del ejecutor pertenece ('cloid' = por id de cliente, 'window' = por ventana de tiempo).
CREATE TABLE IF NOT EXISTS venue_fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  venue TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  ts INTEGER NOT NULL,
  side TEXT NOT NULL,
  qty REAL NOT NULL,
  px REAL NOT NULL,
  fee REAL NOT NULL,
  liquidity TEXT,
  order_id TEXT,
  cloid TEXT,
  op_id TEXT,
  link TEXT,
  raw TEXT NOT NULL,
  seen_ts INTEGER NOT NULL,
  UNIQUE (venue, venue_id)
);
CREATE INDEX IF NOT EXISTS venue_fills_ts ON venue_fills (venue, ts);
CREATE INDEX IF NOT EXISTS venue_fills_op ON venue_fills (op_id);
-- amount: USD recibido (+) o pagado (-) por la cuenta. Un pago aún sin liquidar (settled = 0) se actualiza al liquidarse.
CREATE TABLE IF NOT EXISTS venue_funding (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  venue TEXT NOT NULL,
  venue_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  ts INTEGER NOT NULL,
  amount REAL NOT NULL,
  rate REAL,
  position_size REAL,
  settled INTEGER NOT NULL DEFAULT 1,
  raw TEXT NOT NULL,
  seen_ts INTEGER NOT NULL,
  UNIQUE (venue, venue_id)
);
CREATE INDEX IF NOT EXISTS venue_funding_ts ON venue_funding (venue, ts);
-- Órdenes que el ejecutor ENVÍA (se graba antes de enviar): enlaza los fills del venue con su op por cloid o ventana.
CREATE TABLE IF NOT EXISTS op_orders (
  venue TEXT NOT NULL,
  cloid TEXT NOT NULL,
  op_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  side TEXT NOT NULL,
  size REAL NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (venue, cloid)
);
CREATE INDEX IF NOT EXISTS op_orders_window ON op_orders (venue, asset, side, ts);
CREATE INDEX IF NOT EXISTS op_orders_op ON op_orders (op_id, ts);
CREATE TABLE IF NOT EXISTS spread_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset TEXT NOT NULL,
  mode TEXT NOT NULL,
  target_pct REAL NOT NULL,
  direction TEXT NOT NULL,
  entry_ts INTEGER NOT NULL,
  exit_ts INTEGER NOT NULL,
  entry_spread REAL NOT NULL,
  exit_spread REAL,
  captured_pp REAL,
  fees_pct REAL NOT NULL,
  recovered_pct REAL,
  duration_s REAL NOT NULL,
  reason TEXT NOT NULL,
  size REAL,
  pnl_usd REAL,
  real_entry_spread REAL,
  real_exit_spread REAL,
  real_captured_pp REAL,
  real_fees_usd REAL,
  real_fees_pct REAL,
  real_recovered_pct REAL,
  real_pnl_usd REAL,
  real_source TEXT,
  op_ids TEXT,
  rule TEXT
);
CREATE INDEX IF NOT EXISTS spread_cycles_asset ON spread_cycles (asset, mode, exit_ts);
`;

// Una base en memoria (o temporal sin nombre) es privada de su conexión: una segunda conexión vería OTRA base
const isPrivateDb = (path) => typeof path !== 'string' || path === '' || path === ':memory:' || path.startsWith('file::memory:') || path.includes('mode=memory');

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA cache_size=-32000'); // ~32 MB de caché para las lecturas del histórico (por defecto ~2 MB)
  db.exec(SCHEMA);
  // bases creadas antes de las cifras reales por fills: se añaden las columnas que falten
  const have = new Set(db.prepare('PRAGMA table_info(spread_cycles)').all().map(c => c.name));
  for (const col of ['real_entry_spread', 'real_exit_spread', 'real_captured_pp', 'real_fees_usd', 'real_fees_pct', 'real_recovered_pct', 'real_pnl_usd']) {
    if (!have.has(col)) db.exec(`ALTER TABLE spread_cycles ADD COLUMN ${col} REAL`);
  }
  for (const col of ['real_source', 'op_ids', 'rule']) {
    if (!have.has(col)) db.exec(`ALTER TABLE spread_cycles ADD COLUMN ${col} TEXT`);
  }

  // órdenes grabadas antes del enlace estricto: reduce_only y estado ('rejected' si el venue dijo que no)
  const haveOrders = new Set(db.prepare('PRAGMA table_info(op_orders)').all().map(c => c.name));
  if (!haveOrders.has('reduce_only')) db.exec('ALTER TABLE op_orders ADD COLUMN reduce_only INTEGER');
  if (!haveOrders.has('status')) db.exec('ALTER TABLE op_orders ADD COLUMN status TEXT');
  // tiempos internos del envío (ms desde el inicio de place(); nulos en las órdenes antiguas): ver setOrderTimings
  for (const col of ['queue_ms', 'sign_ms', 'permit_ms', 'post_ms', 'nonce_pre', 'retries', 'done_ts']) {
    if (!haveOrders.has(col)) db.exec(`ALTER TABLE op_orders ADD COLUMN ${col} INTEGER`);
  }

  // El histórico de spreads (6 filas/s) va por su propia conexión con synchronous=NORMAL: en WAL solo pierde, ante un corte del
  // sistema, las últimas filas de spread, y no fuerza un fsync por fila. La conexión principal (operaciones, fills, órdenes) sigue
  // en FULL: de ella depende la recuperación. Con una base privada (:memory:) se usa la misma conexión.
  const spreadDb = isPrivateDb(path) ? db : new DatabaseSync(path);
  if (spreadDb !== db) {
    spreadDb.exec('PRAGMA busy_timeout=5000');
    spreadDb.exec('PRAGMA synchronous=NORMAL');
  }

  const q = sql => db.prepare(sql);
  const stmts = {
    insertOp: q('INSERT INTO ops (id, kind, owner, asset, plan, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updateOp: q('UPDATE ops SET status = ?, step = COALESCE(?, step), detail = COALESCE(?, detail), updated_ts = ? WHERE id = ?'),
    openOps: q(`SELECT * FROM ops WHERE status NOT IN (${FINISHED.map(() => '?').join(',')}) ORDER BY created_ts, rowid`),
    recentOps: q('SELECT id, kind, owner, asset, status, step, created_ts, updated_ts FROM ops ORDER BY created_ts DESC, rowid DESC LIMIT ?'),
    recentOpsAsset: q('SELECT id, kind, owner, asset, status, step, created_ts, updated_ts FROM ops WHERE asset = ? ORDER BY created_ts DESC, rowid DESC LIMIT ?'),
    ordersOfOp: q('SELECT venue, side, size, ts, reduce_only, status FROM op_orders WHERE op_id = ? ORDER BY ts, rowid'),
    lastOp: q('SELECT * FROM ops WHERE asset = ? AND owner = ? ORDER BY created_ts DESC, rowid DESC LIMIT 1'),
    insertFill: q('INSERT INTO fills (op_id, venue, asset, owner, qty, px, fee, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    qtyOwner: q('SELECT COALESCE(SUM(qty), 0) AS q FROM fills WHERE venue = ? AND asset = ? AND owner = ?'),
    qtyPrefix: q('SELECT COALESCE(SUM(qty), 0) AS q FROM fills WHERE venue = ? AND asset = ? AND substr(owner, 1, ?) = ?'),
    qtyAll: q('SELECT COALESCE(SUM(qty), 0) AS q FROM fills WHERE venue = ? AND asset = ?'),
    fillSeq: q('SELECT COALESCE(MAX(id), 0) AS id FROM fills WHERE asset = ?'),
    fillsSince: q('SELECT COUNT(*) AS n FROM fills WHERE asset = ? AND id > ? AND (op_id IS NULL OR op_id <> ?)'),
    owners: q('SELECT owner FROM fills WHERE asset = ? GROUP BY owner, venue HAVING ABS(SUM(qty)) > ?'),
    fillAssets: q('SELECT DISTINCT asset FROM fills ORDER BY asset'),
    setBaseline: q('INSERT INTO baselines (venue, asset, qty) VALUES (?, ?, ?) ON CONFLICT(venue, asset) DO UPDATE SET qty = excluded.qty'),
    baseline: q('SELECT qty FROM baselines WHERE venue = ? AND asset = ?'),
    clearBaseline: q('DELETE FROM baselines WHERE venue = ? AND asset = ?'),
    insertSpread: spreadDb.prepare('INSERT INTO spreads (asset, ts, buy_risex_pct, sell_risex_pct, risex_bid, risex_ask, txflow_bid, txflow_ask) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    spreadsSince: q('SELECT * FROM spreads WHERE asset = ? AND ts >= ? ORDER BY ts'),
    // solo lo que usan la vista de 24 h y el centro de las bandas: leer y convertir 8 columnas por fila tenía el bucle de
    // eventos parado ~0,2 s por par cada 30 s (medido con un día de filas); con 3 columnas ya con su nombre, ~4 veces menos
    spreadSeriesSince: q('SELECT ts, buy_risex_pct AS buyRisexPct, sell_risex_pct AS sellRisexPct FROM spreads WHERE asset = ? AND ts >= ? ORDER BY ts'),
    midGapsSince: q('SELECT ts, (risex_bid + risex_ask - txflow_bid - txflow_ask) / 2.0 AS gap FROM spreads WHERE asset = ? AND ts >= ? ORDER BY ts'),
    // solo las filas posteriores a `ts` (exclusivo): el refresco incremental de la vista de 24 h
    spreadSeriesAfter: q('SELECT ts, buy_risex_pct AS buyRisexPct, sell_risex_pct AS sellRisexPct FROM spreads WHERE asset = ? AND ts > ? ORDER BY ts'),
    midGapsAfter: q('SELECT ts, (risex_bid + risex_ask - txflow_bid - txflow_ask) / 2.0 AS gap FROM spreads WHERE asset = ? AND ts > ? ORDER BY ts'),
    lastSpread: q('SELECT * FROM spreads WHERE asset = ? ORDER BY ts DESC LIMIT 1'),
    pruneSpreads: spreadDb.prepare('DELETE FROM spreads WHERE ts < ?'),
    firstOpTs: q('SELECT MIN(created_ts) AS t FROM ops'),
    botFillsSince: q('SELECT venue, asset, side, qty, px, fee, ts FROM venue_fills WHERE op_id IS NOT NULL AND ts >= ? ORDER BY ts'),
    accountFillsSince: q('SELECT venue, asset, side, qty, px, fee, ts, op_id IS NOT NULL AS bot FROM venue_fills WHERE ts >= ? ORDER BY ts, id'),
    assetFundingByVenue: q('SELECT venue, COALESCE(SUM(amount), 0) AS usd FROM venue_funding WHERE asset = ? AND ts >= ? GROUP BY venue'),
    insertScout: q('INSERT OR REPLACE INTO scout_books (asset, ts, risex_bid, risex_ask, txflow_bid, txflow_ask, risex_bid_sz, risex_ask_sz, txflow_bid_sz, txflow_ask_sz) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    scoutSince: q('SELECT * FROM scout_books WHERE ts >= ? ORDER BY ts, asset'),
    pruneScout: q('DELETE FROM scout_books WHERE ts < ?'),
    insertRecord: q('INSERT OR REPLACE INTO record_books (asset, ts, risex_bid, risex_ask, txflow_bid, txflow_ask, risex_buy_bps, risex_sell_bps, txflow_buy_bps, txflow_sell_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    recordSince: q('SELECT * FROM record_books WHERE ts >= ? ORDER BY ts, asset'),
    pruneRecord: q('DELETE FROM record_books WHERE ts < ?'),
    insertFundingRate: q('INSERT OR REPLACE INTO funding_rates (asset, venue, ts, rate, interval_ms, apr, next_ts) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    lastFundingRate: q('SELECT * FROM funding_rates WHERE asset = ? AND venue = ? ORDER BY ts DESC LIMIT 1'),
    fundingRatesSince: q('SELECT * FROM funding_rates WHERE asset = ? AND venue = ? AND ts >= ? ORDER BY ts'),
    fundingAvg: q('SELECT AVG(apr) AS apr, COUNT(*) AS n FROM funding_rates WHERE asset = ? AND venue = ? AND ts >= ?'),
    pruneFundingRates: q('DELETE FROM funding_rates WHERE ts < ?'),
    venueFundingRows: q('SELECT * FROM venue_funding WHERE venue = ? AND asset = ? AND ts > ? AND ts <= ? ORDER BY ts'),
    insertCarry: q('INSERT INTO carry_cycles (asset, mode, variant, direction, entry_ts, exit_ts, size, notional_usd, hours, funding_real_usd, funding_est_usd, fees_usd, price_pnl_usd, net_usd, volume_usd, reason, rotations, fees_source, op_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    carryCycles: q('SELECT * FROM carry_cycles WHERE asset = ? AND mode = ? ORDER BY exit_ts DESC, id DESC LIMIT ?'),
    carryCyclesVariant: q('SELECT * FROM carry_cycles WHERE asset = ? AND mode = ? AND variant = ? ORDER BY exit_ts DESC, id DESC LIMIT ?'),
    carryRecent: q("SELECT * FROM carry_cycles WHERE mode = 'real' AND exit_ts >= ? ORDER BY exit_ts"),
    insertVenueFill: q('INSERT OR IGNORE INTO venue_fills (venue, venue_id, asset, ts, side, qty, px, fee, liquidity, order_id, cloid, raw, seen_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    hasVenueFill: q('SELECT 1 AS x FROM venue_fills WHERE venue = ? AND venue_id = ?'),
    venueFillsBetween: q('SELECT * FROM venue_fills WHERE venue = ? AND ts >= ? AND ts < ? ORDER BY ts, id'),
    unlinkedFills: q('SELECT * FROM venue_fills WHERE op_id IS NULL AND link IS NULL AND ts >= ? ORDER BY ts, id'),
    linkFill: q('UPDATE venue_fills SET op_id = ?, link = ?, cloid = COALESCE(cloid, ?) WHERE id = ?'),
    markFillChecked: q("UPDATE venue_fills SET link = 'none' WHERE id = ? AND op_id IS NULL"),
    fillsOfOps: q('SELECT * FROM venue_fills WHERE op_id = ? ORDER BY ts, id'),
    execFillsOfOp: q('SELECT * FROM fills WHERE op_id = ? ORDER BY id'),
    fillStats: q('SELECT COALESCE(SUM(qty * px), 0) AS vol, COALESCE(SUM(fee), 0) AS fees, COUNT(*) AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts FROM venue_fills WHERE venue = ? AND ts >= ?'),
    upsertFunding: q('INSERT INTO venue_funding (venue, venue_id, asset, ts, amount, rate, position_size, settled, raw, seen_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(venue, venue_id) DO UPDATE SET amount = excluded.amount, rate = excluded.rate, position_size = excluded.position_size, settled = excluded.settled, raw = excluded.raw WHERE venue_funding.amount IS NOT excluded.amount OR venue_funding.settled IS NOT excluded.settled'),
    getFunding: q('SELECT amount, settled FROM venue_funding WHERE venue = ? AND venue_id = ?'),
    fundingStats: q('SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n, MIN(ts) AS first_ts FROM venue_funding WHERE venue = ? AND ts >= ?'),
    setOrderTimings: q('UPDATE op_orders SET queue_ms = ?, sign_ms = ?, permit_ms = ?, post_ms = ?, nonce_pre = ?, retries = ?, done_ts = ? WHERE venue = ? AND cloid = ?'),
    recordOrder: q('INSERT OR IGNORE INTO op_orders (venue, cloid, op_id, asset, side, size, ts, reduce_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    rejectOrder: q("UPDATE op_orders SET status = 'rejected' WHERE venue = ? AND cloid = ?"),
    ordersNear: q("SELECT * FROM op_orders WHERE venue = ? AND asset = ? AND side = ? AND ts <= ? AND ts >= ? AND status IS NOT 'rejected' AND (? IS NULL OR reduce_only IS NULL OR reduce_only = ?) ORDER BY ts DESC, rowid DESC LIMIT 10"),
    ordersSince: q('SELECT * FROM op_orders WHERE venue = ? AND ts >= ? ORDER BY ts, rowid'),
    linkedQty: q('SELECT COALESCE(SUM(qty), 0) AS q FROM venue_fills WHERE venue = ? AND cloid = ? AND op_id IS NOT NULL'),
    orderByCloid: q('SELECT * FROM op_orders WHERE venue = ? AND cloid = ?'),
    orderNear: q('SELECT * FROM op_orders WHERE venue = ? AND asset = ? AND side = ? AND ts <= ? AND ts >= ? ORDER BY ts DESC LIMIT 1'),
    setCycleReal: q('UPDATE spread_cycles SET real_entry_spread = ?, real_exit_spread = ?, real_captured_pp = ?, real_fees_usd = ?, real_fees_pct = ?, real_recovered_pct = ?, real_pnl_usd = ?, real_source = ? WHERE id = ?'),
    cyclesRecent: q("SELECT * FROM spread_cycles WHERE mode = 'real' AND exit_ts >= ? ORDER BY exit_ts"),
    insertCycle: q('INSERT INTO spread_cycles (asset, mode, target_pct, direction, entry_ts, exit_ts, entry_spread, exit_spread, captured_pp, fees_pct, recovered_pct, duration_s, reason, size, pnl_usd, real_entry_spread, real_exit_spread, real_captured_pp, real_fees_usd, real_fees_pct, real_recovered_pct, real_pnl_usd, real_source, op_ids, rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    fillsAfter: q('SELECT * FROM fills WHERE asset = ? AND owner = ? AND id > ? ORDER BY id'),
    cycles: q('SELECT * FROM spread_cycles WHERE asset = ? AND mode = ? ORDER BY exit_ts DESC, id DESC LIMIT ?'),
    // sin las filas del paper de bandas (rule 'bands-sym' / 'bands-fund'): los resúmenes de percentil no deben perder filas por culpa de ellas
    cyclesNoBands: q("SELECT * FROM spread_cycles WHERE asset = ? AND mode = ? AND COALESCE(rule, 'pctl') NOT LIKE 'bands-%' ORDER BY exit_ts DESC, id DESC LIMIT ?"),
    bandPaperStats: q("SELECT rule, target_pct AS half, COUNT(*) AS n, SUM(captured_pp) AS captured, SUM(fees_pct) AS fees, MIN(entry_ts) AS first_ts, MAX(exit_ts) AS last_ts FROM spread_cycles WHERE asset = ? AND mode = 'paper' AND rule LIKE 'bands-%' GROUP BY rule, target_pct"),
    getSetting: q('SELECT value FROM settings WHERE key = ?'),
    setSetting: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    pruneKeys: q('DELETE FROM idempotency WHERE ts < ?'),
    insertKey: q('INSERT OR IGNORE INTO idempotency (key, ts) VALUES (?, ?)'),
    pausedAll: q('SELECT asset, reason FROM paused'),
    pausedOne: q('SELECT 1 AS yes FROM paused WHERE asset = ?'),
    pause: q('INSERT INTO paused (asset, reason) VALUES (?, ?) ON CONFLICT(asset) DO UPDATE SET reason = excluded.reason'),
    unpause: q('DELETE FROM paused WHERE asset = ?'),
  };

  const opRow = r => ({
    id: r.id, kind: r.kind, owner: r.owner, asset: r.asset, plan: JSON.parse(r.plan),
    status: r.status, step: r.step, detail: r.detail, createdTs: r.created_ts, updatedTs: r.updated_ts,
  });
  const spreadRow = r => ({
    asset: r.asset, ts: r.ts, buyRisexPct: r.buy_risex_pct, sellRisexPct: r.sell_risex_pct,
    risexBid: r.risex_bid, risexAsk: r.risex_ask, txflowBid: r.txflow_bid, txflowAsk: r.txflow_ask,
  });

  const fundingRow = r => ({ asset: r.asset, venue: r.venue, ts: r.ts, rate: r.rate, intervalMs: r.interval_ms, apr: r.apr, nextTs: r.next_ts });

  const carryRow = r => ({
    id: Number(r.id), asset: r.asset, mode: r.mode, variant: r.variant, direction: r.direction, entryTs: r.entry_ts, exitTs: r.exit_ts,
    size: r.size, notionalUsd: r.notional_usd, hours: r.hours, fundingRealUsd: r.funding_real_usd, fundingEstUsd: r.funding_est_usd,
    feesUsd: r.fees_usd, pricePnlUsd: r.price_pnl_usd, netUsd: r.net_usd, volumeUsd: r.volume_usd, reason: r.reason, rotations: Number(r.rotations),
    feesSource: r.fees_source, opIds: r.op_ids ? JSON.parse(r.op_ids) : null,
  });

  const cycleRow = r => ({
    id: Number(r.id), asset: r.asset, mode: r.mode, targetPct: r.target_pct, direction: r.direction,
    entryTs: r.entry_ts, exitTs: r.exit_ts, entrySpread: r.entry_spread, exitSpread: r.exit_spread,
    capturedPp: r.captured_pp, feesPct: r.fees_pct, recoveredPct: r.recovered_pct, durationS: r.duration_s,
    reason: r.reason, size: r.size, pnlUsd: r.pnl_usd,
    realEntrySpread: r.real_entry_spread, realExitSpread: r.real_exit_spread, realCapturedPp: r.real_captured_pp,
    realFeesUsd: r.real_fees_usd, realFeesPct: r.real_fees_pct, realRecoveredPct: r.real_recovered_pct, realPnlUsd: r.real_pnl_usd,
    realSource: r.real_source, opIds: r.op_ids ? JSON.parse(r.op_ids) : null, rule: r.rule ?? 'pctl',
  });

  const vfRow = r => ({
    id: Number(r.id), venue: r.venue, venueId: r.venue_id, asset: r.asset, ts: r.ts, side: r.side, qty: r.qty, px: r.px,
    fee: r.fee, liquidity: r.liquidity, orderId: r.order_id, cloid: r.cloid, opId: r.op_id, link: r.link, raw: r.raw,
  });

  return {
    createOp({ id, kind, owner, asset, plan, ts = Date.now() }) {
      stmts.insertOp.run(id, kind, owner, asset, JSON.stringify(plan ?? {}), ts, ts);
    },
    updateOp(id, { status, step, detail }) {
      stmts.updateOp.run(status, step ?? null, detail ?? null, Date.now(), id);
    },
    openOps: () => stmts.openOps.all(...FINISHED).map(opRow),
    recentOps: (limit, asset = null) => (asset ? stmts.recentOpsAsset.all(asset, limit) : stmts.recentOps.all(limit)).map((r) => ({
      id: r.id, kind: r.kind, owner: r.owner, asset: r.asset, status: r.status, step: r.step, createdTs: r.created_ts, updatedTs: r.updated_ts,
    })),
    ordersOfOp: (opId) => stmts.ordersOfOp.all(opId).map((r) => ({
      venue: r.venue, side: r.side, size: r.size, ts: r.ts, reduceOnly: r.reduce_only === 1, status: r.status ?? 'sent',
    })),
    // The owner's most recent op on this asset (any status), or null.
    lastOp: (asset, owner) => { const r = stmts.lastOp.get(asset, owner); return r ? opRow(r) : null; },

    recordFill({ opId, venue, asset, owner, qty, px, fee, ts }) {
      stmts.insertFill.run(opId ?? null, venue, asset, owner, qty, px, fee, ts);
    },
    // Highest fill id recorded for an asset (0 if none): a watermark for "what happened after this point".
    fillSeq: asset => Number(stmts.fillSeq.get(asset).id),
    // Fills on this asset recorded after the watermark by anything other than opId.
    fillsSince: (asset, seq, opId) => Number(stmts.fillsSince.get(asset, seq, opId ?? '').n),
    // Runs fn inside one SQLite transaction (all writes or none). Not reentrant.
    transaction(fn) {
      db.exec('BEGIN');
      try {
        const r = fn();
        db.exec('COMMIT');
        return r;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    // owner ending in '*' sums every owner with that prefix; no owner sums all attributed fills.
    ownedQty(venue, asset, owner) {
      if (owner === undefined || owner === null) return stmts.qtyAll.get(venue, asset).q;
      if (owner.endsWith('*')) {
        const prefix = owner.slice(0, -1);
        return stmts.qtyPrefix.get(venue, asset, prefix.length, prefix).q;
      }
      return stmts.qtyOwner.get(venue, asset, owner).q;
    },
    // Owners whose net qty is non-zero on at least one venue for this asset.
    owners: asset => [...new Set(stmts.owners.all(asset, DUST).map(r => r.owner))],
    // Every asset that has ever had an attributed fill (callers filter with owners()).
    fillAssets: () => stmts.fillAssets.all().map(r => r.asset),

    setBaseline: (venue, asset, qty) => void stmts.setBaseline.run(venue, asset, qty),
    baseline: (venue, asset) => stmts.baseline.get(venue, asset)?.qty ?? null,
    clearBaseline: (venue, asset) => void stmts.clearBaseline.run(venue, asset),

    insertSpread: s => void stmts.insertSpread.run(
      s.asset, s.ts, s.buyRisexPct, s.sellRisexPct, s.risexBid, s.risexAsk, s.txflowBid, s.txflowAsk,
    ),
    // varias filas en una sola transacción (una por tick del colector): todas o ninguna
    insertSpreads(rows) {
      if (!rows.length) return;
      spreadDb.exec('BEGIN');
      try {
        for (const s of rows) {
          stmts.insertSpread.run(s.asset, s.ts, s.buyRisexPct, s.sellRisexPct, s.risexBid, s.risexAsk, s.txflowBid, s.txflowAsk);
        }
        spreadDb.exec('COMMIT');
      } catch (e) {
        try { spreadDb.exec('ROLLBACK'); } catch { /* sin transacción abierta */ }
        throw e;
      }
    },
    spreadsSince: (asset, ts) => stmts.spreadsSince.all(asset, ts).map(spreadRow),
    // { ts, buyRisexPct, sellRisexPct } por fila, en orden de tiempo
    spreadSeriesSince: (asset, ts) => stmts.spreadSeriesSince.all(asset, ts),
    // { ts, buyRisexPct, sellRisexPct } con ts > el dado (exclusivo), en orden de tiempo
    spreadSeriesAfter: (asset, ts) => stmts.spreadSeriesAfter.all(asset, ts),
    // { ts, gap }: diferencia de precios medios RISEx − TxFlow en USD, en orden de tiempo
    midGapsSince: (asset, ts) => stmts.midGapsSince.all(asset, ts),
    midGapsAfter: (asset, ts) => stmts.midGapsAfter.all(asset, ts),

    // Most recent spread row of the asset, or null.
    lastSpread: asset => { const r = stmts.lastSpread.get(asset); return r ? spreadRow(r) : null; },
    pruneSpreads: ts => void stmts.pruneSpreads.run(ts),
    firstOpTs: () => stmts.firstOpTs.get().t ?? null,
    botFillsSince: ts => stmts.botFillsSince.all(ts),
    // todos los fills de la cuenta (bot = 1 si están enlazados a una operación del motor), en orden
    accountFillsSince: ts => stmts.accountFillsSince.all(ts).map((f) => ({ ...f, bot: Boolean(f.bot) })),
    assetFundingByVenue: (asset, ts) => stmts.assetFundingByVenue.all(asset, ts),
    insertScout: b => void stmts.insertScout.run(b.asset, b.ts, b.risexBid, b.risexAsk, b.txflowBid, b.txflowAsk, b.risexBidSz ?? null, b.risexAskSz ?? null, b.txflowBidSz ?? null, b.txflowAskSz ?? null),
    scoutSince: ts => stmts.scoutSince.all(ts).map((r) => ({
      asset: r.asset, ts: r.ts, risexBid: r.risex_bid, risexAsk: r.risex_ask, txflowBid: r.txflow_bid, txflowAsk: r.txflow_ask,
      risexBidSz: r.risex_bid_sz, risexAskSz: r.risex_ask_sz, txflowBidSz: r.txflow_bid_sz, txflowAskSz: r.txflow_ask_sz,
    })),
    pruneScout: ts => void stmts.pruneScout.run(ts),
    insertRecord: b => void stmts.insertRecord.run(b.asset, b.ts, b.risexBid, b.risexAsk, b.txflowBid, b.txflowAsk, b.risexBuyBps, b.risexSellBps, b.txflowBuyBps, b.txflowSellBps),
    recordSince: ts => stmts.recordSince.all(ts).map((r) => ({
      asset: r.asset, ts: r.ts, risexBid: r.risex_bid, risexAsk: r.risex_ask, txflowBid: r.txflow_bid, txflowAsk: r.txflow_ask,
      risexBuyBps: r.risex_buy_bps, risexSellBps: r.risex_sell_bps, txflowBuyBps: r.txflow_buy_bps, txflowSellBps: r.txflow_sell_bps,
    })),
    pruneRecord: ts => void stmts.pruneRecord.run(ts),
    insertFundingRate: f => void stmts.insertFundingRate.run(f.asset, f.venue, f.ts, f.rate, f.intervalMs, f.apr, f.nextTs ?? null),
    lastFundingRate: (asset, venue) => { const r = stmts.lastFundingRate.get(asset, venue); return r ? fundingRow(r) : null; },
    fundingRatesSince: (asset, venue, ts) => stmts.fundingRatesSince.all(asset, venue, ts).map(fundingRow),
    // media simple del APR % de las muestras desde `ts`; apr = NaN si no hay ninguna
    fundingAvg: (asset, venue, ts) => { const r = stmts.fundingAvg.get(asset, venue, ts); const n = Number(r.n); return { apr: n > 0 ? r.apr : NaN, n }; },
    pruneFundingRates: ts => void stmts.pruneFundingRates.run(ts),
    // pagos de funding del venue para un activo en (from, to]: amount = USD recibido (+) / pagado (-); positionSize = tamaño de la foto
    venueFundingRows: (venue, asset, from, to = Infinity) => stmts.venueFundingRows.all(venue, asset, from, to).map(r => ({ ts: r.ts, amount: r.amount, rate: r.rate, positionSize: r.position_size, settled: Boolean(r.settled) })),
    insertCarryCycle: c => void stmts.insertCarry.run(c.asset, c.mode, c.variant ?? 'real', c.direction, c.entryTs, c.exitTs, c.size ?? null, c.notionalUsd ?? null, c.hours ?? null,
      c.fundingRealUsd ?? null, c.fundingEstUsd ?? null, c.feesUsd ?? null, c.pricePnlUsd ?? null, c.netUsd ?? null, c.volumeUsd ?? null, c.reason ?? null, c.rotations ?? 0, c.feesSource ?? null, c.opIds ? JSON.stringify(c.opIds) : null),
    carryCycles: (asset, mode, limit = 50, variant = null) => (variant ? stmts.carryCyclesVariant.all(asset, mode, variant, limit) : stmts.carryCycles.all(asset, mode, limit)).map(carryRow),
    recentRealCarry: sinceTs => stmts.carryRecent.all(sinceTs).map(carryRow),

    // ---- real venue fills / funding (read-only polling) ----
    // Inserts a normalized fill; false when (venue, venueId) was already stored (dedupe).
    insertVenueFill(f) {
      const r = stmts.insertVenueFill.run(f.venue, String(f.venueId), f.asset, f.ts, f.side, f.qty, f.px, f.fee, f.liquidity ?? null,
        f.orderId ?? null, f.cloid ?? null, JSON.stringify(f.raw ?? null), Date.now());
      return Number(r.changes) === 1;
    },
    hasVenueFill: (venue, venueId) => stmts.hasVenueFill.get(venue, String(venueId)) !== undefined,
    venueFills: (venue, fromTs, toTs = Number.MAX_SAFE_INTEGER) => stmts.venueFillsBetween.all(venue, fromTs, toTs).map(vfRow),
    // Fills not yet linked to an op (and not already judged "none"), newest window only.
    unlinkedVenueFills: sinceTs => stmts.unlinkedFills.all(sinceTs).map(vfRow),
    linkVenueFill: (id, opId, link, cloid = null) => void stmts.linkFill.run(opId, link, cloid === null ? null : String(cloid), id),
    markVenueFillUnlinked: id => void stmts.markFillChecked.run(id),
    venueFillsOfOp: opId => stmts.fillsOfOps.all(opId).map(vfRow),
    // The executor's own recorded fills of an op (estimates: best touch when sent, theoretical taker fee).
    executorFillsOfOp: opId => stmts.execFillsOfOp.all(opId).map(r => ({ id: Number(r.id), opId: r.op_id, venue: r.venue, asset: r.asset, owner: r.owner, qty: r.qty, px: r.px, fee: r.fee, ts: r.ts })),
    // { volume, fees, count, firstTs, lastTs } of the account's fills on a venue since ts (volume = sum of qty*px, USD).
    venueFillStats(venue, sinceTs) {
      const r = stmts.fillStats.get(venue, sinceTs);
      return { volume: r.vol, fees: r.fees, count: Number(r.n), firstTs: r.first_ts ?? null, lastTs: r.last_ts ?? null };
    },
    // Funding payment (amount: USD received +, paid -). Returns 'new' | 'updated' | 'same'.
    upsertVenueFunding(f) {
      const before = stmts.getFunding.get(f.venue, String(f.venueId));
      stmts.upsertFunding.run(f.venue, String(f.venueId), f.asset, f.ts, f.amount, f.rate ?? null, f.positionSize ?? null,
        f.settled === false ? 0 : 1, JSON.stringify(f.raw ?? null), Date.now());
      if (!before) return 'new';
      return before.amount !== f.amount || Boolean(before.settled) !== (f.settled !== false) ? 'updated' : 'same';
    },
    venueFundingStats(venue, sinceTs) {
      const r = stmts.fundingStats.get(venue, sinceTs);
      return { amount: r.amount, count: Number(r.n), firstTs: r.first_ts ?? null };
    },
    // Orders the executor sent (recorded BEFORE sending) so real fills can be tied to their op.
    recordOrder: o => void stmts.recordOrder.run(o.venue, String(o.cloid), o.opId, o.asset, o.side, o.size, o.ts, o.reduceOnly === undefined || o.reduceOnly === null ? null : (o.reduceOnly ? 1 : 0)),
    // Tiempos del envío de una orden ya grabada (ms desde el inicio de place(), `done` = ts cuando place() volvió). Solo mide: quien lo
    // llame debe envolverlo en try/catch para que un fallo aquí no afecte a la orden.
    setOrderTimings: (venue, cloid, t, doneTs) => void stmts.setOrderTimings.run(
      t.queueMs ?? null, t.signMs ?? null, t.permitMs ?? null, t.postMs ?? null, t.noncePre ?? null, t.retries ?? null, doneTs ?? null, venue, String(cloid),
    ),
    markOrderRejected: (venue, cloid) => void stmts.rejectOrder.run(venue, String(cloid)),
    ordersSince: (venue, ts) => stmts.ordersSince.all(venue, ts),
    // candidatas para un fill de TxFlow (sin cloid): no rechazadas, con el mismo reduceOnly si se conoce; la más reciente primero
    ordersNear: (venue, asset, side, ts, windowMs, reduceOnly = null) => { const ro = reduceOnly === null || reduceOnly === undefined ? null : (reduceOnly ? 1 : 0); return stmts.ordersNear.all(venue, asset, side, ts, ts - windowMs, ro, ro); },
    linkedQty: (venue, cloid) => Number(stmts.linkedQty.get(venue, String(cloid)).q),
    orderByCloid: (venue, cloid) => stmts.orderByCloid.get(venue, String(cloid)) ?? null,
    // The latest order of that venue/asset/side sent within windowMs before ts, or null.
    orderNear: (venue, asset, side, ts, windowMs) => stmts.orderNear.get(venue, asset, side, ts, ts - windowMs) ?? null,
    setCycleReal: (id, r, source) => void stmts.setCycleReal.run(r.entrySpread, r.exitSpread, r.capturedPp, r.feesUsd, r.feesPct, r.recoveredPct, r.pnlUsd, source, id),
    recentRealCycles: sinceTs => stmts.cyclesRecent.all(sinceTs).map(cycleRow),

    // Closed spread-arbitrage cycles (real or paper), newest first.
    insertCycle: c => void stmts.insertCycle.run(
      c.asset, c.mode, c.targetPct, c.direction, c.entryTs, c.exitTs, c.entrySpread, c.exitSpread ?? null,
      c.capturedPp ?? null, c.feesPct, c.recoveredPct ?? null, c.durationS, c.reason, c.size ?? null, c.pnlUsd ?? null,
      c.realEntrySpread ?? null, c.realExitSpread ?? null, c.realCapturedPp ?? null, c.realFeesUsd ?? null,
      c.realFeesPct ?? null, c.realRecoveredPct ?? null, c.realPnlUsd ?? null,
      c.realSource ?? null, c.opIds ? JSON.stringify(c.opIds) : null, c.rule ?? 'pctl',
    ),
    // Fills of an owner on an asset recorded after the fill watermark (store.fillSeq at that moment), oldest first.
    fillsAfter: (asset, owner, seq) => stmts.fillsAfter.all(asset, owner, seq).map(r => ({
      id: Number(r.id), opId: r.op_id, venue: r.venue, asset: r.asset, owner: r.owner, qty: r.qty, px: r.px, fee: r.fee, ts: r.ts,
    })),
    cycles: (asset, mode, limit = 50) => stmts.cycles.all(asset, mode, limit).map(cycleRow),
    cyclesNoBands: (asset, mode, limit = 50) => stmts.cyclesNoBands.all(asset, mode, limit).map(cycleRow),
    // por regla de bandas y semiancho: nº de ciclos, suma de capturado y de comisiones (pp), primera entrada y última salida
    bandPaperStats: asset => stmts.bandPaperStats.all(asset).map(r => ({ rule: r.rule, half: r.half, n: Number(r.n), captured: r.captured, fees: r.fees, firstTs: r.first_ts, lastTs: r.last_ts })),

    getSetting(key, fallback) {
      const r = stmts.getSetting.get(key);
      return r ? JSON.parse(r.value) : fallback;
    },
    setSetting: (key, value) => void stmts.setSetting.run(key, JSON.stringify(value)),
    seenIdempotencyKey: (key, ts = Date.now()) => Number(stmts.insertKey.run(key, ts).changes) === 0,
    pruneIdempotency: ts => void stmts.pruneKeys.run(ts),

    pausedAssets: () => new Set(stmts.pausedAll.all().map(r => r.asset)),
    isPaused: asset => Boolean(stmts.pausedOne.get(asset)),
    // asset -> reason, for the operator's view
    pauseReasons: () => new Map(stmts.pausedAll.all().map(r => [r.asset, r.reason])),
    setPaused(asset, reason) {
      if (reason == null) stmts.unpause.run(asset);
      else stmts.pause.run(asset, String(reason));
    },
    // Para pruebas: lo que de verdad quedó configurado en cada conexión.
    pragmas() {
      const read = (d) => Object.fromEntries(['synchronous', 'busy_timeout', 'cache_size'].map((k) => [k, Object.values(d.prepare(`PRAGMA ${k}`).get())[0]]));
      return { main: read(db), spreads: read(spreadDb) };
    },
    close() {
      try {
        if (spreadDb !== db) spreadDb.close();
      } finally {
        db.close();
      }
    },
  };
}
