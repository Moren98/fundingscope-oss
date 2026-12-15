// Watchdog (spec §5.4): independent of the executor's own flow, it periodically
//  1. checks the risk of liquidation per venue account (maintenance margin / equity) and per asset in use (distance
//     to the liquidation price, or the account ratio when the venue gives no liquidation price); alerts always and
//     reduces the pair by half (bot AND manual owners) when it can,
//  2. retries recovery of stuck ops (executor.recover) on assets that are not busy,
//  3. reconciles attribution (external changes alert and pause, never close),
//  4. flattens a persistent imbalance of the BOT's exposure between the two venues (past a grace period), and
//     reminds the operator (red, every 5 min) of a MANUAL pair left unhedged. Manual exposure is never flattened.
// It only looks at assets "in use" (an owner holds a position, or an op is open). The reduce and the flatten never
// touch an asset the executor is working on (busy, or with an open op); the liquidation alerts do run there.
// Manual-app and external quantities are excluded from the bot imbalance (spec §5.3/§5.4).
// tick() never throws and never runs twice at once: failures are alerted per asset and the loop moves on.

import { reconcile, reconcileBefore } from './attribution.js';
import { VenueError } from './venues/errors.js';

const VENUES = ['risex', 'txflow'];
const REDUCE_COOLDOWN_MS = 60_000;
export const MANUAL_REMINDER_MS = 5 * 60_000;
// A busy asset (an op in flight, e.g. a maker leg that lives for seconds) is never flattened by the watchdog; if the bot's
// uncovered exposure on it stays above the tolerance this long, it ALERTS (red): the executor is the one that must fix it.
export const BUSY_ALERT_MS = 15_000;
// Account-level margin use = maintenance margin / account value (both from account()). A venue liquidates the account
// when equity no longer covers maintenance (ratio 1). Warn at half of that, act (as for a position under reducePct)
// at 70 %. Used for every venue each tick, and per asset whenever a position has no usable liquidation distance
// (RISEx returns liquidation_price "0" today).
export const ACCOUNT_FAIL_ALERTS = 3; // lecturas de cuenta fallidas seguidas de un venue antes de avisar
export const ACCOUNT_MARGIN_WARN = 0.5;
export const ACCOUNT_MARGIN_CRITICAL = 0.7;
export const LIQ_THRESHOLDS = { warnPct: 4, reducePct: 2.5 }; // distancia a liquidación, en %
const EPS = 1e-9;
const isBot = (owner) => owner.startsWith('bot:');
const clean = (x) => Number(x.toFixed(10));
const pct = (r) => (Number.isFinite(r) ? `${(r * 100).toFixed(1)} %` : 'sin valor de cuenta');

// maintenance / equity; equity <= 0 with margin in use (or positions open) is as bad as it gets.
export function marginRatio(acc) {
  if (acc.accountValue > 0) return Math.max(0, acc.maintenanceUsed ?? 0) / acc.accountValue;
  return (acc.maintenanceUsed > 0 || (acc.positions ?? []).length > 0) ? Infinity : 0;
}

export function createWatchdog({
  venues, store, executor, registry, alert,
  intervalMs = 3000, graceMs = 8000, liq = LIQ_THRESHOLDS,
  accountMargin = { warn: ACCOUNT_MARGIN_WARN, critical: ACCOUNT_MARGIN_CRITICAL },
  reminderMs = MANUAL_REMINDER_MS, busyAlertMs = BUSY_ALERT_MS, accountFailAlerts = ACCOUNT_FAIL_ALERTS,
  now = Date.now, sleep,
}) {
  const stepOf = (asset, venue) => {
    const m = registry.get(asset)?.[venue];
    const step = m?.step ?? (m?.szDecimals != null ? 10 ** -m.szDecimals : null);
    if (!(step > 0)) throw new Error(`sin metadatos de step para ${asset} en ${venue}`);
    return step;
  };

  const imbalanceSince = new Map(); // `${asset}|${owner}` -> ts the imbalance was first seen
  const lastReduce = new Map(); // asset -> ts of the last liquidation reduce (cleared once the distance recovers)

  const fail = (e, asset, what) => {
    if (e instanceof VenueError) alert('venue_error', `watchdog:${asset}`, `Vigilante ${asset}: ${what}: ${e.message}`);
    else alert('watchdog_error', asset, `Vigilante ${asset}: ${what}: ${e?.message ?? e}`);
  };

  // ---- imbalance ----
  // Never flatten more than the owner holds on that venue: with same-sign legs each venue is reduced by its own
  // qty (both toward 0); otherwise the venue with more exposure gives back the imbalance (|imb| < |its qty|).
  function flattenPlan(q, imb) {
    if (q.risex * q.txflow > 0) return VENUES.map((v) => ({ venue: v, qty: q[v] }));
    const venue = Math.abs(q.risex) >= Math.abs(q.txflow) ? 'risex' : 'txflow';
    return [{ venue, qty: Math.sign(imb) * Math.min(Math.abs(imb), Math.abs(q[venue])) }];
  }

  // A ledger imbalance is not enough to trade: account snapshots can lag an earlier IOC. Re-read immediately
  // before each flatten and refuse if the account no longer equals bot + manual + the accepted external baseline.
  async function liveBasisMatches(asset) {
    for (const venue of VENUES) {
      const baseline = store.baseline(venue, asset);
      if (baseline == null) {
        alert('venue_error', `watchdog:${venue}:${asset}`, `${asset}: sin línea base de ${venue}; se omite el aplanamiento hasta poder conciliar la cuenta.`);
        return false;
      }
      const actual = (await venues[venue].positions({ urgent: true })).get(asset) ?? 0;
      const expected = clean(store.ownedQty(venue, asset) + baseline);
      if (Math.abs(actual - expected) >= stepOf(asset, venue) / 2) {
        if (!store.pausedAssets().has(asset)) store.setPaused(asset, 'external_change');
        alert('external_change', `watchdog:${venue}:${asset}`, `${asset}: ${venue} indica ${actual}, pero el bot y la línea base suman ${expected}. Activo en pausa; no se aplana automáticamente.`);
        return false;
      }
    }
    return true;
  }

  async function checkImbalance(asset, owners) {
    const step = Math.max(...VENUES.map((v) => stepOf(asset, v)));
    for (const owner of owners) {
      const key = `${asset}|${owner}`;
      try {
        const q = Object.fromEntries(VENUES.map((v) => [v, store.ownedQty(v, asset, owner)]));
        const imb = clean(q.risex + q.txflow);
        if (Math.abs(imb) < step - EPS) { imbalanceSince.delete(key); continue; }
        const since = imbalanceSince.get(key) ?? now();
        imbalanceSince.set(key, since);
        if (now() - since <= graceMs) continue;
        const plan = flattenPlan(q, imb);
        if (!(await liveBasisMatches(asset))) continue;
        alert('watchdog_flatten', key, `${asset} (${owner}): exposición del bot sin cubrir ${imb} (RISEx ${q.risex}, TxFlow ${q.txflow}); se aplana ${plan.map((x) => `${x.qty} en ${x.venue}`).join(' y ')}`);
        let allFlat = true;
        for (const [i, { venue, qty }] of plan.entries()) {
          if (i > 0 && !(await liveBasisMatches(asset))) { allFlat = false; break; }
          const r = await executor.flatten({ asset, venue, qty, owner, reason: 'watchdog' });
          if (r?.flat === false) allFlat = false;
        }
        if (allFlat) imbalanceSince.delete(key); // not flat: keep the clock, the next tick tries again
      } catch (e) {
        fail(e, asset, `no se pudo aplanar ${owner}`);
      }
    }
  }

  // Busy asset: alert only (never flatten). One red text per minute of persistence (sig), not one per tick.
  const busySince = new Map();
  function checkBusy(asset) {
    const step = Math.max(...VENUES.map((v) => stepOf(asset, v)));
    for (const owner of store.owners(asset).filter(isBot)) {
      const key = `${asset}|${owner}`;
      const q = Object.fromEntries(VENUES.map((v) => [v, store.ownedQty(v, asset, owner)]));
      const imb = clean(q.risex + q.txflow);
      if (Math.abs(imb) < step - EPS) { busySince.delete(key); continue; }
      const since = busySince.get(key) ?? now();
      busySince.set(key, since);
      if (now() - since <= busyAlertMs) continue;
      const secs = Math.round((now() - since) / 1000);
      alert('busy_imbalance', key, `${asset} (${owner}): hay una operación en curso y la exposición del bot sin cubrir es ${imb} (RISEx ${q.risex}, TxFlow ${q.txflow}) desde hace ${secs} s. El vigilante NO aplana mientras el ejecutor trabaja: el ejecutor debe corregirla; si no lo hace, mira la operación en Estado.`, `${key}:${Math.floor((now() - since) / 60_000)}`);
    }
  }
  const clearBusy = (asset) => { for (const k of [...busySince.keys()]) if (k.startsWith(`${asset}|`)) busySince.delete(k); };

  // Manual exposure is never closed automatically (spec §5.4): a cross-venue imbalance of the 'manual' owner that
  // comes from a pair (qty on both venues, or its latest op on the asset is a pair/close that failed or was unwound)
  // is reminded in red every `reminderMs` while it lasts. A deliberate single manual leg (latest op 'leg') does not nag.
  function checkManual(asset) {
    const key = `${asset}|manual-reminder`;
    const step = Math.max(...VENUES.map((v) => stepOf(asset, v)));
    const q = Object.fromEntries(VENUES.map((v) => [v, store.ownedQty(v, asset, 'manual')]));
    const imb = clean(q.risex + q.txflow);
    const both = VENUES.every((v) => Math.abs(q[v]) > EPS);
    const last = store.lastOp?.(asset, 'manual');
    const fromFailedPair = Boolean(last && ['pair', 'close'].includes(last.kind) && ['failed', 'unwound'].includes(last.status));
    if (Math.abs(imb) < step - EPS || !(both || fromFailedPair)) { imbalanceSince.delete(key); return; }
    const since = imbalanceSince.get(key) ?? now();
    imbalanceSince.set(key, since);
    if (now() - since <= graceMs) return;
    const n = Math.floor((now() - since) / reminderMs); // one distinct text per period: the red de-dup lets each through
    alert('leg_unhedged', `${asset}:manual`,
      `${asset} (manual): descuadre entre venues ${imb} (RISEx ${q.risex}, TxFlow ${q.txflow}); requiere acción manual: ciérralo desde la mini app. El vigilante no cierra posiciones manuales (recordatorio ${n + 1}, cada ${Math.round(reminderMs / 60000)} min mientras siga el descuadre).`);
  }

  // ---- liquidation ----
  const levelOfRatio = (r) => (r >= accountMargin.critical ? 2 : r >= accountMargin.warn ? 1 : 0);

  // Account-level check, every venue every tick: never skipped silently when a venue gives no liquidation price.
  function checkAccounts(accounts) {
    for (const [venue, acc] of Object.entries(accounts)) {
      const r = marginRatio(acc);
      const level = levelOfRatio(r);
      if (level === 0) continue;
      const txt = `${venue}: el margen de mantenimiento usa ${pct(r)} del valor de la cuenta (aviso ≥ ${accountMargin.warn * 100} %, crítico ≥ ${accountMargin.critical * 100} %): riesgo de liquidación de la cuenta`;
      alert(level === 2 ? 'liq_critical' : 'liq_warn', `${venue}:account`, txt, `${venue}:account:${level}`);
    }
  }

  // Alerts always (also for busy / stuck assets); the reduce is an extra action only when it can run.
  async function checkLiquidation(asset, owners, accounts, canAct) {
    let worst = null; // { level, dist, venue, txt, sig }
    for (const [venue, acc] of Object.entries(accounts)) {
      for (const p of acc.positions ?? []) {
        if (p.asset !== asset) continue;
        let c;
        if (p.liquidationPx != null && p.markPx != null && p.markPx > 0) {
          const dist = Math.abs(p.markPx - p.liquidationPx) / p.markPx * 100;
          const level = dist < liq.reducePct ? 2 : dist < liq.warnPct ? 1 : 0;
          c = { level, dist, venue, txt: `a ${dist.toFixed(2)} % de la liquidación en ${venue} (mark ${p.markPx}, liquidación ${p.liquidationPx})`, sig: `${venue}:dist:${level}:${Math.floor(dist * 2)}` };
        } else {
          // no usable liquidation distance (RISEx sends "0"): judge by the account's margin use instead
          const r = marginRatio(acc);
          const level = levelOfRatio(r);
          c = { level, dist: Infinity, venue, txt: `${venue} sin precio de liquidación; el margen de mantenimiento usa ${pct(r)} del valor de la cuenta`, sig: `${venue}:acct:${level}` };
        }
        if (!worst || c.level > worst.level || (c.level === worst.level && c.dist < worst.dist)) worst = c;
      }
    }
    if (!worst || worst.level === 0) { lastReduce.delete(asset); return; }
    const { venue } = worst;
    const critical = worst.level === 2;
    alert(critical ? 'liq_critical' : 'liq_warn', `${venue}:${asset}`, `${asset}: ${worst.txt}`, worst.sig);
    if (!critical || !canAct) return;
    const last = lastReduce.get(asset);
    if (last != null && now() - last < REDUCE_COOLDOWN_MS) return;
    // bot AND manual owners: near liquidation the protective reduce wins over "manual is never touched"
    const holders = owners.filter((o) => VENUES.some((v) => Math.abs(store.ownedQty(v, asset, o)) > EPS));
    if (holders.length === 0) return; // nothing of the engine's to reduce
    lastReduce.set(asset, now());
    alert('liq_reduce', `${venue}:${asset}`, `${asset}: se reduce el par a la mitad en ambos venues (${holders.join(', ')})`);
    for (const owner of holders) {
      // half of a position under 2 steps would round to zero: close it instead
      const tiny = VENUES.some((v) => {
        const qty = Math.abs(store.ownedQty(v, asset, owner));
        return qty > EPS && qty < 2 * stepOf(asset, v) - EPS;
      });
      try {
        const r = await executor.closePair({ asset, owner, fraction: tiny ? 1 : 0.5 });
        if (r?.status && r.status !== 'hedged') alert('liq_reduce', `${venue}:${asset}`, `${asset} (${owner}): la reducción terminó en estado ${r.status}`);
      } catch (e) {
        lastReduce.delete(asset); // retry next tick, not after the cooldown
        fail(e, asset, `no se pudo reducir ${owner}`);
      }
    }
  }

  // Un fallo suelto de lectura (un HTTP 500 puntual) no avisa: solo `accountFailAlerts` lecturas fallidas SEGUIDAS del mismo venue.
  const accountFails = { risex: 0, txflow: 0 };
  async function readAccounts() {
    const accounts = {};
    const settled = await Promise.allSettled(VENUES.map((v) => venues[v].account()));
    settled.forEach((r, i) => {
      const v = VENUES[i];
      if (r.status === 'fulfilled') {
        accounts[v] = r.value;
        accountFails[v] = 0;
        return;
      }
      accountFails[v] += 1;
      if (accountFails[v] >= accountFailAlerts) {
        alert('venue_error', `${v}:account`, `No se pudo leer la cuenta de ${v} (${accountFails[v]} lecturas seguidas fallidas): ${r.reason?.message ?? r.reason}. Se omite la comprobación de liquidación.`);
      }
    });
    return accounts;
  }

  const forget = (asset) => {
    for (const k of [...imbalanceSince.keys()]) if (k.startsWith(`${asset}|`)) imbalanceSince.delete(k);
  };

  async function runTick() {
    try {
      // the reconciliation's race guard starts here, before the account read it will reuse (3.)
      const guard = reconcileBefore({ store, assets: registry, busy: (a) => executor.busy(a), now });
      // 1. liquidation first: it alerts for every in-use asset, even busy or stuck ones
      const accounts = await readAccounts();
      try {
        checkAccounts(accounts);
      } catch (e) {
        fail(e, '*', 'error en la comprobación del margen de la cuenta');
      }
      const open0 = new Set(store.openOps().map((o) => o.asset));
      for (const asset of registry.common()) {
        try {
          const inUse = store.owners(asset).length > 0 || open0.has(asset);
          if (!inUse) { lastReduce.delete(asset); continue; }
          await checkLiquidation(asset, store.owners(asset), accounts, !executor.busy(asset) && !open0.has(asset));
        } catch (e) {
          fail(e, asset, 'error en la comprobación de liquidación');
        }
      }
      // 2. retry stuck ops
      for (const asset of open0) {
        if (executor.busy(asset)) continue;
        try {
          await executor.recover(asset);
        } catch (e) {
          fail(e, asset, 'no se pudo reintentar la recuperación');
        }
      }
      // 3. attribution
      try {
        await reconcile({ venues, store, assets: registry, alert, busy: (a) => executor.busy(a), before: guard });
      } catch (e) {
        fail(e, '*', 'falló la reconciliación');
      }
      // 4. imbalance
      const open1 = new Set(store.openOps().map((o) => o.asset));
      for (const asset of registry.common()) {
        try {
          const inUse = store.owners(asset).length > 0 || open1.has(asset);
          if (!inUse) { forget(asset); clearBusy(asset); continue; }
          if (executor.busy(asset) || open1.has(asset)) { forget(asset); checkBusy(asset); continue; } // not at rest: alert only
          clearBusy(asset);
          await checkImbalance(asset, store.owners(asset).filter(isBot));
          checkManual(asset);
        } catch (e) {
          fail(e, asset, 'error en el vigilante');
        }
      }
    } catch (e) {
      try { alert('watchdog_error', '*', `Vigilante: ${e?.message ?? e}`); } catch { /* alert itself failed */ }
    }
  }

  // never two ticks at once (manual call vs loop): a concurrent caller joins the one in flight
  let inflight = null;
  function tick() {
    if (!inflight) inflight = runTick().finally(() => { inflight = null; });
    return inflight;
  }

  // ---- loop ----
  let gen = 0; // bumped by start/stop: a stale loop sees another generation and exits
  let running = false;
  let timer = null;
  let wake = null;
  const pause = sleep ?? ((ms) => new Promise((resolve) => {
    wake = resolve;
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  }));
  async function loop(mine) {
    while (gen === mine) {
      await tick();
      if (gen !== mine) break;
      await pause(intervalMs);
    }
  }

  return {
    tick,
    start() {
      if (running) return;
      running = true;
      void loop(++gen);
    },
    stop() {
      running = false;
      gen++;
      if (timer) clearTimeout(timer);
      timer = null;
      wake?.();
      wake = null;
    },
  };
}
