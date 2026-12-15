import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createWatchdog } from '../../server/engine/watchdog.js';
import { createAlerts } from '../../server/engine/alerts.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});

// Venue stubs: positions mirror the store (so reconcile sees no external change); account() is configurable.
function setup({ graceMs = 8000, yieldSleep = false, alert } = {}) {
  const store = openStore(':memory:');
  const clock = { t: 1_000_000 };
  const alerts = [];
  const calls = { flatten: [], closePair: [], recover: [] };
  const acct = { risex: { accountValue: 1000, maintenanceUsed: 10, positions: [] }, txflow: { accountValue: 1000, maintenanceUsed: 10, positions: [] } };
  const state = { busy: new Set(), failAccount: null, flatResult: { flat: true }, throwFlatten: false, throwClose: false };
  const venues = {};
  for (const v of ['risex', 'txflow']) {
    venues[v] = {
      positions: async () => new Map([['XAU', store.ownedQty(v, 'XAU')]]),
      account: async () => {
        if (state.failAccount === v) throw new VenueError('http', `${v} caído`);
        return acct[v];
      },
    };
  }
  const executor = {
    busy: (a) => state.busy.has(a),
    flatten: async (a) => {
      calls.flatten.push(a);
      if (state.throwFlatten) throw new Error('explotó');
      return state.flatResult;
    },
    closePair: async (a) => {
      calls.closePair.push(a);
      if (state.throwClose) throw new Error('explotó');
      return { status: 'hedged' };
    },
    recover: async (a) => { calls.recover.push(a); },
  };
  const wd = createWatchdog({
    venues, store, executor, registry, graceMs,
    alert: (kind, key, text, sig) => { alerts.push({ kind, key, text }); return alert?.(kind, key, text, sig); },
    now: () => clock.t, sleep: async (ms) => {
      clock.t += ms;
      if (yieldSleep) await new Promise((r) => setImmediate(r)); // let the test's own loop run
    },
  });
  const fill = (venue, owner, qty) => store.recordFill({ opId: 'o', venue, asset: 'XAU', owner, qty, px: 4000, fee: 0, ts: 1 });
  const liq = (venue, markPx, liquidationPx) => {
    acct[venue].positions = [{ asset: 'XAU', qty: 1, entryPx: 4000, liquidationPx, markPx }];
  };
  return { wd, store, clock, alerts, calls, state, venues, fill, liq, acct };
}
const ofKind = (alerts, kind) => alerts.filter((a) => a.kind === kind);

test('imbalance within grace is left alone', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05); // hedge missing: +0.05 net
  await s.wd.tick();
  s.clock.t += 5000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
});

test('imbalance past grace is flattened once', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  await s.wd.tick();
  s.clock.t += 9000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 1);
  const f = s.calls.flatten[0];
  assert.deepEqual([f.asset, f.venue, f.owner, f.qty], ['XAU', 'risex', 'bot:a', 0.05]);
  assert.equal(ofKind(s.alerts, 'watchdog_flatten').length, 1);
  // the flatten recorded its fill: balanced again; further ticks do nothing
  s.fill('risex', 'bot:a', -0.05);
  s.clock.t += 9000;
  await s.wd.tick();
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 1);
});

test('a stale venue position blocks watchdog flatten even when the ledger is unhedged', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', -0.02);
  await s.wd.tick(); // capture the external baseline while account and ledger agree
  s.venues.risex.positions = async () => new Map([['XAU', 0]]); // delayed pre-trade snapshot
  s.clock.t += 9000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
  assert.ok(ofKind(s.alerts, 'external_change').length > 0);
  assert.equal(ofKind(s.alerts, 'watchdog_flatten').length, 0);
});

test('watchdog rechecks account attribution before the second flatten leg', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  s.fill('txflow', 'bot:a', 0.03);
  await s.wd.tick();
  s.venues.risex.positions = async () => new Map([['XAU', s.calls.flatten.length ? 0 : 0.05]]);
  s.clock.t += 9000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 1);
  assert.equal(s.calls.flatten[0].venue, 'risex');
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

test('a flatten that did not finish is retried on the next tick', async () => {
  const s = setup();
  s.fill('txflow', 'bot:a', -0.02);
  await s.wd.tick();
  s.clock.t += 9000;
  s.state.flatResult = { flat: false };
  await s.wd.tick();
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 2);
  assert.deepEqual([s.calls.flatten[0].venue, s.calls.flatten[0].qty], ['txflow', -0.02]);
});

test('imbalance below one step of the coarsest venue is ignored; manual exposure is excluded', async () => {
  const s = setup();
  s.fill('risex', 'manual', 0.5); // manual-app exposure: not the bot's business
  s.fill('risex', 'bot:a', 0.0001);
  s.fill('txflow', 'bot:a', -0.00005);
  await s.wd.tick();
  s.clock.t += 20000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
});

test('busy asset is not touched', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  s.state.busy.add('XAU');
  await s.wd.tick();
  s.clock.t += 20000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
  assert.equal(s.calls.closePair.length, 0);
  // once free, the grace period starts from then, not from before
  s.state.busy.delete('XAU');
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
  s.clock.t += 9000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 1);
});

test('assets not in use are never touched', async () => {
  const s = setup();
  s.liq('risex', 4000, 3990); // 0.25% but nobody uses XAU
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.alerts.length, 0);
});

test('liquidation under 2.5% reduces both legs', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, 3920); // 2%
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 1);
  assert.equal(ofKind(s.alerts, 'liq_reduce').length, 1);
});

test('reduce uses closePair with fraction 0.5', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('txflow', 4000, 4050); // short, 1.25%
  await s.wd.tick();
  assert.deepEqual(s.calls.closePair, [{ asset: 'XAU', owner: 'bot:a', fraction: 0.5 }]);
});

test('under 4% only alerts', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, 3880); // 3%
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(ofKind(s.alerts, 'liq_warn').length, 1);
  assert.equal(ofKind(s.alerts, 'liq_reduce').length, 0);
});

test('null liquidationPx / markPx falls back to the account ratio: healthy account, no alert, no reduce', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, null);
  s.liq('txflow', null, 4010);
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.alerts.length, 0);
});

test('liq reduce is not repeated every tick: cooldown 60 s, or after the distance recovers', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, 3920);
  await s.wd.tick();
  s.clock.t += 3000;
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 1);
  s.clock.t += 60000;
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 2);
  s.liq('risex', 4000, 3500); // recovered above warnPct
  s.clock.t += 3000;
  await s.wd.tick();
  s.liq('risex', 4000, 3920);
  s.clock.t += 3000;
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 3);
});

test('stuck ops are retried each tick, only when the asset is not busy', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.store.createOp({ id: 'stuck', kind: 'pair', owner: 'bot:a', asset: 'XAU', plan: {} });
  await s.wd.tick();
  assert.deepEqual(s.calls.recover, ['XAU']);
  s.state.busy.add('XAU');
  await s.wd.tick();
  assert.equal(s.calls.recover.length, 1);
  assert.equal(s.calls.flatten.length, 0); // an asset with an open op is never flattened
});

test('tick never throws: venue and executor failures are alerted and the rest continues', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.state.failAccount = 'risex';
  for (let i = 0; i < 3; i++) await s.wd.tick(); // el aviso llega con la tercera lectura fallida seguida
  assert.ok(ofKind(s.alerts, 'venue_error').some((a) => /risex/.test(a.text)));

  const t = setup();
  t.fill('risex', 'bot:a', 0.05);
  t.state.throwFlatten = true;
  await t.wd.tick();
  t.clock.t += 9000;
  await t.wd.tick();
  assert.equal(t.calls.flatten.length, 1);
  assert.equal(ofKind(t.alerts, 'watchdog_error').length, 1);

  const u = setup();
  u.fill('risex', 'bot:a', 0.1);
  u.fill('txflow', 'bot:a', -0.1);
  u.liq('risex', 4000, 3920);
  u.state.throwClose = true;
  await u.wd.tick();
  assert.equal(ofKind(u.alerts, 'watchdog_error').length, 1);
});

test('a failed account read alerts only after 3 consecutive failures of that venue; a success resets the count', async () => {
  const s = setup();
  s.state.failAccount = 'txflow';
  await s.wd.tick();
  await s.wd.tick();
  assert.equal(ofKind(s.alerts, 'venue_error').length, 0);
  s.state.failAccount = null; // una lectura buena reinicia la cuenta
  await s.wd.tick();
  s.state.failAccount = 'txflow';
  await s.wd.tick();
  await s.wd.tick();
  assert.equal(ofKind(s.alerts, 'venue_error').length, 0);
  await s.wd.tick();
  const [a, ...rest] = ofKind(s.alerts, 'venue_error');
  assert.equal(rest.length, 0);
  assert.equal(a.key, 'txflow:account');
  assert.match(a.text, /3 lecturas seguidas/);
});

test('the account-failure threshold is a factory parameter (1 = alert on the first failure) and counts per venue', async () => {
  const store = openStore(':memory:');
  const alerts = [];
  let failing = 'risex';
  const venues = {};
  for (const v of ['risex', 'txflow']) {
    venues[v] = {
      positions: async () => new Map(),
      account: async () => {
        if (failing === v) throw new VenueError('http', `${v} caído`);
        return { accountValue: 1000, maintenanceUsed: 10, positions: [] };
      },
    };
  }
  const wd = createWatchdog({
    venues, store, registry, accountFailAlerts: 1,
    executor: { busy: () => false, flatten: async () => ({ flat: true }), closePair: async () => ({ status: 'hedged' }), recover: async () => {} },
    alert: (kind, key, text) => alerts.push({ kind, key, text }),
    now: () => 1_000_000, sleep: async () => {},
  });
  await wd.tick();
  assert.equal(ofKind(alerts, 'venue_error').length, 1);
  assert.match(ofKind(alerts, 'venue_error')[0].text, /risex/);
  failing = 'txflow'; // el contador de risex ya se reinició; el de txflow cuenta aparte
  await wd.tick();
  assert.ok(ofKind(alerts, 'venue_error').some((a) => a.key === 'txflow:account'));
});

test('start/stop loop ticks using the injected sleep', async () => {
  const s = setup({ yieldSleep: true });
  s.fill('risex', 'bot:a', 0.05);
  s.wd.start();
  s.wd.start(); // idempotent
  for (let i = 0; i < 50 && s.calls.flatten.length === 0; i++) await new Promise((r) => setImmediate(r));
  s.wd.stop();
  assert.equal(s.calls.flatten.length, 1);
});

test('same-sign legs: each venue is reduced by its own qty, never past zero', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  s.fill('txflow', 'bot:a', 0.03);
  await s.wd.tick();
  s.clock.t += 9000;
  await s.wd.tick();
  assert.deepEqual(s.calls.flatten.map((f) => [f.venue, f.qty]), [['risex', 0.05], ['txflow', 0.03]]);
});

test('opposite-sign partial imbalance never exceeds the venue qty', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  s.fill('txflow', 'bot:a', -0.03);
  await s.wd.tick();
  s.clock.t += 9000;
  await s.wd.tick();
  assert.deepEqual(s.calls.flatten.map((f) => [f.venue, f.qty]), [['risex', 0.02]]);
});

test('near liquidation always alerts: manual-only exposure, busy asset, cooldown', async () => {
  const m = setup();
  m.fill('risex', 'manual', 0.1);
  m.liq('risex', 4000, 3960); // 1%
  await m.wd.tick();
  assert.equal(ofKind(m.alerts, 'liq_critical').length, 1);
  assert.deepEqual(m.calls.closePair, [{ asset: 'XAU', owner: 'manual', fraction: 0.5 }]); // manual is reduced too

  const b = setup();
  b.fill('risex', 'bot:a', 0.1);
  b.fill('txflow', 'bot:a', -0.1);
  b.liq('risex', 4000, 3960);
  b.state.busy.add('XAU');
  await b.wd.tick();
  assert.equal(ofKind(b.alerts, 'liq_critical').length, 1);
  assert.equal(b.calls.closePair.length, 0);

  const c = setup();
  c.fill('risex', 'bot:a', 0.1);
  c.fill('txflow', 'bot:a', -0.1);
  c.liq('risex', 4000, 3960);
  await c.wd.tick();
  c.clock.t += 3000;
  await c.wd.tick();
  assert.equal(c.calls.closePair.length, 1);
  assert.equal(ofKind(c.alerts, 'liq_critical').length, 2);
});

test('stuck-op asset near liquidation alerts but is not reduced or flattened', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.store.createOp({ id: 'stuck', kind: 'pair', owner: 'bot:a', asset: 'XAU', plan: {} });
  s.liq('risex', 4000, 3960);
  s.clock.t += 20000;
  await s.wd.tick();
  await s.wd.tick();
  assert.ok(ofKind(s.alerts, 'liq_critical').length >= 1);
  assert.equal(s.calls.closePair.length, 0);
  assert.equal(s.calls.flatten.length, 0);
});

test('a failing flatten does not skip other owners; a failing reduce retries next tick', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05);
  s.fill('risex', 'bot:b', 0.04);
  s.state.throwFlatten = true;
  await s.wd.tick();
  s.clock.t += 9000;
  await s.wd.tick();
  assert.deepEqual(s.calls.flatten.map((f) => f.owner), ['bot:a', 'bot:b']);
  assert.equal(ofKind(s.alerts, 'watchdog_error').length, 2);

  const u = setup();
  u.fill('risex', 'bot:a', 0.1);
  u.fill('txflow', 'bot:a', -0.1);
  u.liq('risex', 4000, 3960);
  u.state.throwClose = true;
  await u.wd.tick();
  u.clock.t += 3000;
  await u.wd.tick();
  assert.equal(u.calls.closePair.length, 2);
});

test('a position under 2 steps is closed (fraction 1) instead of halved to zero', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.0001);
  s.fill('txflow', 'bot:a', -0.0001);
  s.liq('risex', 4000, 3960);
  await s.wd.tick();
  assert.equal(s.calls.closePair[0].fraction, 1);
});

test('concurrent ticks share one run; start/stop/start leaves a single loop', async () => {
  const s = setup({ yieldSleep: true });
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, 3960);
  await Promise.all([s.wd.tick(), s.wd.tick()]);
  assert.equal(ofKind(s.alerts, 'liq_critical').length, 1);
  s.wd.start();
  s.wd.stop();
  s.wd.start();
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  s.wd.stop();
  const n = s.alerts.length;
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.equal(s.alerts.length, n); // fully stopped
});

// ---- final review fixes ----

const realAlerts = (s0) => {
  const sent = [];
  const box = { s: null };
  const alerts = createAlerts({ send: async (t) => { sent.push(t); }, store: null, now: () => box.s.clock.t, log: () => {} });
  return { sent, box, alert: (k, key, text, sig) => alerts.alert(k, key, text, sig) };
};

test('a manual pair left unhedged gets a red reminder every 5 min; it is never flattened', async () => {
  const r = realAlerts();
  const s = setup({ alert: r.alert });
  r.box.s = s;
  s.fill('risex', 'manual', 0.02);
  s.fill('txflow', 'manual', -0.01); // qty on both venues: it comes from a pair
  const reminders = () => r.sent.filter((m) => m.startsWith('🔴') && /requiere acción manual/.test(m));
  await s.wd.tick();
  assert.equal(reminders().length, 0); // grace
  for (let i = 0; i < 10; i++) { s.clock.t += 3000; await s.wd.tick(); } // 30 s
  assert.equal(reminders().length, 1);
  assert.match(reminders()[0], /XAU \(manual\)/);
  assert.match(reminders()[0], /0\.01/);
  for (let i = 0; i < 100; i++) { s.clock.t += 3000; await s.wd.tick(); } // +5 min
  assert.equal(reminders().length, 2);
  assert.ok(s.alerts.filter((a) => /requiere acción manual/.test(a.text)).every((a) => a.kind === 'leg_unhedged' && a.key === 'XAU:manual'));
  assert.equal(s.calls.flatten.length, 0);
  // balanced again: no more reminders
  s.fill('txflow', 'manual', -0.01);
  for (let i = 0; i < 120; i++) { s.clock.t += 3000; await s.wd.tick(); }
  assert.equal(reminders().length, 2);
});

test('a deliberate single manual leg does not nag; one left by a failed manual pair op does', async () => {
  const s = setup();
  s.fill('risex', 'manual', 0.02);
  s.store.createOp({ id: 'leg1', kind: 'leg', owner: 'manual', asset: 'XAU', plan: {} });
  s.store.updateOp('leg1', { status: 'done' });
  await s.wd.tick();
  s.clock.t += 20000;
  await s.wd.tick();
  assert.equal(s.alerts.filter((a) => a.key === 'XAU:manual').length, 0);

  const f = setup();
  f.fill('risex', 'manual', 0.02);
  f.store.createOp({ id: 'p1', kind: 'pair', owner: 'manual', asset: 'XAU', plan: {} });
  f.store.updateOp('p1', { status: 'failed' });
  await f.wd.tick();
  f.clock.t += 20000;
  await f.wd.tick();
  assert.equal(f.alerts.filter((a) => a.key === 'XAU:manual' && a.kind === 'leg_unhedged').length, 1);
  assert.equal(f.calls.flatten.length, 0);
});

test('account margin ratio: warn at 50 %, critical at 70 %, also for positions without a liquidation price', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4050, null); // live RISEx: liquidation_price "0" -> null
  s.acct.risex.maintenanceUsed = 500; // 50 %
  await s.wd.tick();
  assert.ok(ofKind(s.alerts, 'liq_warn').some((a) => a.key === 'risex:account'), JSON.stringify(s.alerts));
  assert.ok(ofKind(s.alerts, 'liq_warn').some((a) => a.key === 'risex:XAU' && /sin precio de liquidación/.test(a.text)));
  assert.equal(s.calls.closePair.length, 0);
  s.acct.risex.maintenanceUsed = 700; // 70 %
  s.clock.t += 3000;
  await s.wd.tick();
  assert.ok(ofKind(s.alerts, 'liq_critical').some((a) => a.key === 'risex:account'));
  assert.ok(ofKind(s.alerts, 'liq_critical').some((a) => a.key === 'risex:XAU'));
  assert.deepEqual(s.calls.closePair, [{ asset: 'XAU', owner: 'bot:a', fraction: 0.5 }]);
  // equity gone with positions open is critical too
  const z = setup();
  z.fill('risex', 'bot:a', 0.1);
  z.liq('risex', 4050, null);
  z.acct.risex.accountValue = 0;
  await z.wd.tick();
  assert.ok(ofKind(z.alerts, 'liq_critical').some((a) => a.key === 'risex:account'));
});

test('liquidation reduce includes manual owners (fraction 0.5, same cooldown)', async () => {
  const s = setup();
  s.fill('risex', 'manual', 0.1);
  s.fill('txflow', 'manual', -0.1);
  s.fill('risex', 'bot:a', 0.1);
  s.fill('txflow', 'bot:a', -0.1);
  s.liq('risex', 4000, 3960);
  await s.wd.tick();
  assert.deepEqual(s.calls.closePair.map((c) => [c.owner, c.fraction]).sort(), [['bot:a', 0.5], ['manual', 0.5]]);
  s.clock.t += 3000;
  await s.wd.tick();
  assert.equal(s.calls.closePair.length, 2); // cooldown
});

test('a BUSY asset with bot exposure above the tolerance for more than busyAlertMs: red alert, never a flatten', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.05); // 0.05 uncovered (tolerance = 1 step of the coarser venue)
  s.state.busy.add('XAU'); // e.g. a maker leg that lives for seconds
  await s.wd.tick();
  s.clock.t += 10_000; // inside the 15 s budget
  await s.wd.tick();
  assert.equal(ofKind(s.alerts, 'busy_imbalance').length, 0);
  s.clock.t += 10_000;
  await s.wd.tick();
  const a = ofKind(s.alerts, 'busy_imbalance');
  assert.equal(a.length, 1);
  assert.match(a[0].text, /NO aplana mientras el ejecutor trabaja/);
  assert.equal(s.calls.flatten.length, 0);
  assert.equal(s.calls.closePair.length, 0);
  // still busy and still uncovered: nothing is flattened later either
  s.clock.t += 120_000;
  await s.wd.tick();
  assert.equal(s.calls.flatten.length, 0);
  // the executor fixes it (covered): the clock resets; a new episode would start over
  s.fill('txflow', 'bot:a', -0.05);
  await s.wd.tick();
  const before = ofKind(s.alerts, 'busy_imbalance').length;
  s.clock.t += 60_000;
  await s.wd.tick();
  assert.equal(ofKind(s.alerts, 'busy_imbalance').length, before);
});

test('a busy asset with exposure BELOW the tolerance (up to 1 step) never alerts', async () => {
  const s = setup();
  s.fill('risex', 'bot:a', 0.0009); // < 1 TxFlow step (0.001)
  s.state.busy.add('XAU');
  await s.wd.tick();
  s.clock.t += 60_000;
  await s.wd.tick();
  assert.equal(ofKind(s.alerts, 'busy_imbalance').length, 0);
  assert.equal(s.calls.flatten.length, 0);
});
