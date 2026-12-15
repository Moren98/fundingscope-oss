import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { farmingSummary, pnlSummary, venueRisk, VIP1_VOLUME_USD } from '../../server/engine/farming.js';

const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m ?? ''} ${a} != ${b}`);
const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 10, 3, 15, 30); // 2026-11-03 15:30 UTC
const fill = (venue, ts, qty, px, fee, id) => ({ venue, venueId: id, asset: 'XAU', ts, side: 'buy', qty, px, fee, liquidity: 'taker', raw: {} });

test('farming summary: volume / fees / funding / net cost / cost per 10k per venue, today (UTC) and 7 d', () => {
  const st = openStore(':memory:');
  // RISEx: 2 fills today (10 000 $ and 5 000 $), 1 at 3 days (20 000 $), 1 at 9 days (50 000 $: outside 7 d)
  st.insertVenueFill(fill('risex', NOW - 60_000, 2.5, 4000, 3.0, 'r1'));
  st.insertVenueFill(fill('risex', Date.UTC(2026, 10, 3, 0, 5), 1.25, 4000, 1.5, 'r2'));
  st.insertVenueFill(fill('risex', NOW - 3 * DAY, 5, 4000, 6.0, 'r3'));
  st.insertVenueFill(fill('risex', NOW - 9 * DAY, 12.5, 4000, 15, 'r4'));
  st.insertVenueFill(fill('risex', Date.UTC(2026, 10, 2, 23, 59), 1, 4000, 1.2, 'rY')); // yesterday 23:59 UTC: not "today"
  st.insertVenueFill(fill('txflow', NOW - 1000, 2.5, 4000, 4.275, 't1'));
  // funding (USD received +): +0.5 today, -2 at 3 days, -10 at 20 days
  const fund = (ts, amount, id) => st.upsertVenueFunding({ venue: 'risex', venueId: id, asset: 'XAU', ts, amount, settled: true, raw: {} });
  fund(NOW - 30 * 60_000, 0.5, 'f1'); fund(NOW - 3 * DAY, -2, 'f2'); fund(NOW - 20 * DAY, -10, 'f3');
  const s = farmingSummary({ store: st, now: NOW });
  const rx = s.venues.risex;
  near(rx.today.volume, 15_000);
  near(rx.today.fees, 4.5);
  near(rx.today.funding, 0.5);
  near(rx.today.netCost, 4.0);
  near(rx.today.costPer10k, 4.0 / 15_000 * 1e4);
  assert.equal(rx.today.fills, 2);
  near(rx.d7.volume, 15_000 + 20_000 + 4_000);
  near(rx.d7.fees, 4.5 + 6.0 + 1.2);
  near(rx.d7.funding, 0.5 - 2);
  near(rx.d7.netCost, 4.5 + 6.0 + 1.2 - (0.5 - 2));
  assert.equal(rx.fundingAvailable, true);
  const tx = s.venues.txflow;
  near(tx.today.volume, 10_000);
  near(tx.today.fees, 4.275);
  assert.equal(tx.fundingAvailable, false);
  assert.equal(tx.today.funding, null); // TxFlow: no funding endpoint
  near(tx.today.netCost, 4.275);
  near(s.total.today.volume, 25_000);
  near(s.total.today.fees, 4.5 + 4.275);
  near(s.total.today.netCost, 4.5 + 4.275 - 0.5);
  near(s.total.today.costPer10k, (4.5 + 4.275 - 0.5) / 25_000 * 1e4);
});

test('VIP 1 progress counts TxFlow volume over 14 days and flags a partial history', () => {
  const st = openStore(':memory:');
  st.insertVenueFill(fill('txflow', NOW - 2 * DAY, 100, 4000, 1, 'a')); // 400 000 $
  st.insertVenueFill(fill('txflow', NOW - 13 * DAY, 250, 4000, 1, 'b')); // 1 000 000 $
  st.insertVenueFill(fill('txflow', NOW - 15 * DAY, 500, 4000, 1, 'c')); // outside 14 d
  let s = farmingSummary({ store: st, now: NOW });
  near(s.vip.volume14d, 1_400_000);
  near(s.vip.progress, 1_400_000 / VIP1_VOLUME_USD);
  near(s.vip.remaining, VIP1_VOLUME_USD - 1_400_000);
  assert.equal(s.vip.targetUsd, 5_000_000);
  assert.equal(s.vip.partial, false); // the history covers 14 d
  assert.equal(s.vip.dataSince, NOW - 15 * DAY);
  const t = openStore(':memory:');
  t.insertVenueFill(fill('txflow', NOW - 2 * DAY, 100, 4000, 1, 'a'));
  s = farmingSummary({ store: t, now: NOW });
  assert.equal(s.vip.partial, true); // only 2 days of history: the figure is a minimum
  // capped at 100 %
  const u = openStore(':memory:');
  u.insertVenueFill(fill('txflow', NOW - 14 * DAY + 1000, 2000, 4000, 1, 'z'));
  u.insertVenueFill(fill('txflow', NOW - 1000, 1000, 4000, 1, 'y'));
  assert.equal(farmingSummary({ store: u, now: NOW }).vip.progress, 1);
});

test('farming summary with no data is all zeros, no division by zero', () => {
  const s = farmingSummary({ store: openStore(':memory:'), now: NOW });
  assert.equal(s.venues.risex.today.volume, 0);
  assert.equal(s.venues.risex.today.costPer10k, null);
  assert.equal(s.total.d7.costPer10k, null);
  assert.equal(s.vip.partial, true);
  assert.equal(s.dataSince, null);
});

// ---------- coste real: comisiones − funding − PnL de precio de los ciclos ----------

const cycle = (over) => ({
  asset: 'XAU', mode: 'real', targetPct: 100, direction: 'buyRisex', entryTs: NOW - 3600_000, exitTs: NOW - 60_000, entrySpread: 0.3, exitSpread: -0.1,
  capturedPp: 0.2, feesPct: 0.1455, recoveredPct: 137, durationS: 3000, reason: 'objetivo', size: 1, pnlUsd: 1,
  realEntrySpread: 0.1, realExitSpread: -0.1, realCapturedPp: 0, realFeesUsd: 1.0, realFeesPct: 0.1455, realRecoveredPct: 0, realPnlUsd: -2.0, realSource: 'venue', ...over,
});

test('real cost = fees − funding − price PnL of the cycles (real fills); both costs are reported, today and 7 d', () => {
  const st = openStore(':memory:');
  st.insertVenueFill(fill('risex', NOW - 60_000, 2.5, 4000, 3.0, 'r1')); // 10 000 $ volume, 3 $ fees today
  st.insertVenueFill(fill('txflow', NOW - 60_000, 2.5, 4000, 4.275, 't1')); // 10 000 $ volume, 4.275 $ fees today
  st.upsertVenueFunding({ venue: 'risex', venueId: 'f1', asset: 'XAU', ts: NOW - 1800_000, amount: 0.5, settled: true, raw: {} }); // +0.5 $ received
  // cycle A, today: real net -2.0 with 1.0 of fees => the PRICE lost 1.0
  st.insertCycle(cycle({ exitTs: NOW - 60_000, realPnlUsd: -2.0, realFeesUsd: 1.0 }));
  // cycle B, 3 days ago: real net +0.5 with 0.5 of fees => the PRICE gained 1.0
  st.insertCycle(cycle({ exitTs: NOW - 3 * DAY, realPnlUsd: 0.5, realFeesUsd: 0.5 }));
  // never counted: a cycle without real figures, a paper cycle, a cycle older than 7 days
  st.insertCycle(cycle({ exitTs: NOW - 120_000, realPnlUsd: null, realFeesUsd: null, realCapturedPp: null, realSource: null }));
  st.insertCycle(cycle({ mode: 'paper', exitTs: NOW - 60_000, realPnlUsd: 99, realFeesUsd: 1 }));
  st.insertCycle(cycle({ exitTs: NOW - 9 * DAY, realPnlUsd: 50, realFeesUsd: 1 }));
  const s = farmingSummary({ store: st, now: NOW });
  const today = s.total.today;
  near(today.fees, 7.275);
  near(today.funding, 0.5);
  near(today.netCost, 6.775); // fees − funding (the previous figure)
  near(today.pricePnl, -1.0);
  near(today.realCost, 6.775 + 1.0); // minus a price LOSS adds to the cost
  near(today.costPer10k, 6.775 / 20_000 * 1e4);
  near(today.realCostPer10k, 7.775 / 20_000 * 1e4);
  assert.deepEqual(today.cycles, { withReal: 1, withoutReal: 1 });
  const d7 = s.total.d7;
  near(d7.pricePnl, -1.0 + 1.0); // cycles A and B
  near(d7.realCost, d7.netCost - 0);
  near(d7.realCostPer10k, d7.costPer10k);
  assert.deepEqual(d7.cycles, { withReal: 2, withoutReal: 1 });
  // a price GAIN lowers the real cost
  const g = openStore(':memory:');
  g.insertVenueFill(fill('risex', NOW - 60_000, 2.5, 4000, 3.0, 'r1'));
  g.insertCycle(cycle({ realPnlUsd: 1.0, realFeesUsd: 2.0 })); // price +3.0
  const gs = farmingSummary({ store: g, now: NOW }).total.today;
  near(gs.pricePnl, 3.0);
  near(gs.realCost, 3.0 - 3.0);
});

test('with no cycles the real cost equals fees − funding (no price PnL to subtract)', () => {
  const st = openStore(':memory:');
  st.insertVenueFill(fill('risex', NOW - 60_000, 1, 4000, 1.2, 'r1'));
  const t = farmingSummary({ store: st, now: NOW }).total.today;
  assert.equal(t.pricePnl, 0);
  near(t.realCost, t.netCost);
  assert.deepEqual(t.cycles, { withReal: 0, withoutReal: 0 });
});

test('farming includes the carry: volume, REAL funding and ESTIMATED funding kept apart, fees, price PnL and net, today and 7 d (real positions only)', () => {
  const st = openStore(':memory:');
  const pos = (over) => st.insertCarryCycle({ asset: 'XAU', mode: 'real', variant: 'real', direction: 'buyRisex', entryTs: NOW - 5 * 3600_000, exitTs: NOW - 3600_000, size: 0.01, notionalUsd: 40, hours: 4,
    fundingRealUsd: 0.02, fundingEstUsd: 0.03, feesUsd: 0.058, pricePnlUsd: -0.01, netUsd: -0.018, volumeUsd: 160, reason: 'rotacion', rotations: 1, ...over });
  pos({});
  pos({ exitTs: NOW - 3 * DAY, entryTs: NOW - 3 * DAY - 3600_000, fundingRealUsd: 0.05, fundingEstUsd: 0.04, netUsd: 0.02, volumeUsd: 80, reason: 'giro_carry' });
  pos({ exitTs: NOW - 9 * DAY, entryTs: NOW - 9 * DAY - 3600_000, volumeUsd: 999 }); // outside 7 d
  st.insertCarryCycle({ asset: 'XAU', mode: 'paper', variant: 'rotacion', direction: 'buyRisex', entryTs: NOW - 4000_000, exitTs: NOW - 1000, volumeUsd: 5000, netUsd: 1 }); // paper never counts
  const c = farmingSummary({ store: st, now: NOW }).carry;
  assert.equal(c.today.positions, 1);
  near(c.today.volumeUsd, 160);
  near(c.today.fundingRealUsd, 0.02);
  near(c.today.fundingEstUsd, 0.03);
  near(c.today.feesUsd, 0.058);
  near(c.today.pricePnlUsd, -0.01);
  near(c.today.netUsd, -0.018);
  assert.equal(c.today.rotations, 1);
  assert.equal(c.d7.positions, 2);
  near(c.d7.volumeUsd, 240);
  near(c.d7.fundingRealUsd, 0.07);
  near(c.d7.fundingEstUsd, 0.07);
  assert.equal(c.estimatedNote, true);
  const empty = farmingSummary({ store: openStore(':memory:'), now: NOW }).carry;
  assert.equal(empty.d7.positions, 0);
  assert.equal(empty.d7.volumeUsd, 0);
});

test('funding of TxFlow counts in the farming totals once real payments exist; before that the venue reports funding as unavailable', () => {
  const st = openStore(':memory:');
  assert.equal(farmingSummary({ store: st, now: NOW }).venues.txflow.fundingAvailable, false);
  st.upsertVenueFunding({ venue: 'txflow', venueId: 'XAU:1', asset: 'XAU', ts: NOW - 3600_000, amount: 0.25, settled: true, raw: {} });
  const f = farmingSummary({ store: st, now: NOW });
  assert.equal(f.venues.txflow.fundingAvailable, true);
  near(f.venues.txflow.today.funding, 0.25);
  near(f.total.today.funding, 0.25);
});

// ---------- PnL total del farmeo ----------

const opAt = (st, id, ts) => st.createOp({ id, kind: 'pair', owner: 'bot:spread-XAU', asset: 'XAU', plan: {}, ts });
function trade(st, { venue, id, op, side, qty, px, fee, ts, asset = 'XAU' }) {
  st.insertVenueFill({ venue, venueId: id, asset, ts, side, qty, px, fee, liquidity: 'taker', raw: {} });
  if (op) {
    const row = st.unlinkedVenueFills(0).find((f) => String(f.venueId) === id);
    st.linkVenueFill(row.id, op, 'cloid');
  }
}
const noMark = () => null;

test('pnl: un par cerrado = precio capturado menos comisiones mas funding', () => {
  const st = openStore(':memory:');
  opAt(st, 'o1', NOW - DAY);
  trade(st, { venue: 'risex', id: 'a', op: 'o1', side: 'buy', qty: 1, px: 4000, fee: 1.2, ts: NOW - DAY });
  trade(st, { venue: 'txflow', id: 'b', op: 'o1', side: 'sell', qty: 1, px: 4004, fee: 1.7, ts: NOW - DAY });
  trade(st, { venue: 'risex', id: 'c', op: 'o1', side: 'sell', qty: 1, px: 4010, fee: 1.2, ts: NOW - 1000 });
  trade(st, { venue: 'txflow', id: 'd', op: 'o1', side: 'buy', qty: 1, px: 4009, fee: 1.7, ts: NOW - 1000 });
  st.upsertVenueFunding({ venue: 'txflow', venueId: 'f', asset: 'XAU', ts: NOW - 5000, amount: 0.5, settled: true, raw: {} });
  const p = pnlSummary({ store: st, mark: noMark });
  near(p.priceUsd, 5); // RISEx +10, TxFlow -5
  near(p.feesUsd, 5.8);
  near(p.fundingUsd, 0.5);
  near(p.totalUsd, -0.3);
  near(p.volumeUsd, 16_023);
  near(p.costBps, 0.3 / 16_023 * 1e4);
  assert.equal(p.sinceTs, NOW - DAY);
  assert.equal(p.openLegs, 0);
  near(p.venues.risex.priceUsd, 10);
  near(p.venues.risex.feesUsd, 2.4);
  near(p.venues.risex.fundingUsd, 0);
  near(p.venues.risex.totalUsd, 7.6);
  near(p.venues.txflow.priceUsd, -5);
  near(p.venues.txflow.fundingUsd, 0.5);
  near(p.venues.txflow.totalUsd, -7.9);
  near(p.venues.risex.totalUsd + p.venues.txflow.totalUsd, p.totalUsd);
  near(p.venues.risex.volumeUsd + p.venues.txflow.volumeUsd, p.volumeUsd);
});

test('pnl: la posicion abierta se valora a mercado en cada venue', () => {
  const st = openStore(':memory:');
  opAt(st, 'o1', NOW);
  trade(st, { venue: 'risex', id: 'a', op: 'o1', side: 'buy', qty: 2, px: 4000, fee: 2, ts: NOW });
  trade(st, { venue: 'txflow', id: 'b', op: 'o1', side: 'sell', qty: 2, px: 4001, fee: 3, ts: NOW });
  const p = pnlSummary({ store: st, mark: (venue) => (venue === 'risex' ? 4010 : 4008) });
  near(p.priceUsd, 2 * 10 - 2 * 7);
  near(p.totalUsd, 6 - 5);
  near(p.venues.risex.priceUsd, 20);
  near(p.venues.txflow.priceUsd, -14);
  assert.equal(p.openLegs, 2);
  assert.equal(p.markEstimated, false);
});

test('pnl: sin precio de mercado usa el ultimo fill y lo dice', () => {
  const st = openStore(':memory:');
  opAt(st, 'o1', NOW);
  trade(st, { venue: 'risex', id: 'a', op: 'o1', side: 'buy', qty: 1, px: 4000, fee: 0, ts: NOW });
  const p = pnlSummary({ store: st, mark: noMark });
  near(p.priceUsd, 0);
  assert.equal(p.markEstimated, true);
});

test('pnl: los fills y el funding ajenos a las operaciones del motor no cuentan', () => {
  const st = openStore(':memory:');
  opAt(st, 'o1', NOW);
  trade(st, { venue: 'risex', id: 'a', op: 'o1', side: 'buy', qty: 1, px: 4000, fee: 1, ts: NOW });
  trade(st, { venue: 'risex', id: 'c', op: 'o1', side: 'sell', qty: 1, px: 4000, fee: 1, ts: NOW + 1 });
  trade(st, { venue: 'risex', id: 'x', side: 'buy', qty: 5, px: 70000, fee: 90, ts: NOW, asset: 'BTC' }); // web u otro bot
  st.upsertVenueFunding({ venue: 'risex', venueId: 'f1', asset: 'BTC', ts: NOW, amount: -50, settled: true, raw: {} });
  st.upsertVenueFunding({ venue: 'risex', venueId: 'f2', asset: 'XAU', ts: NOW - DAY, amount: -50, settled: true, raw: {} }); // antes del motor
  const p = pnlSummary({ store: st, mark: noMark });
  near(p.totalUsd, -2);
  near(p.fundingUsd, 0);
});

test('pnl: sin operaciones todo a cero', () => {
  const p = pnlSummary({ store: openStore(':memory:'), mark: noMark });
  assert.deepEqual(p, { sinceTs: null, totalUsd: 0, priceUsd: 0, feesUsd: 0, fundingUsd: 0, volumeUsd: 0, costBps: null, openLegs: 0, markEstimated: false, venues: {}, manual: { fills: 0, qtyClosed: 0, volumeUsd: 0 } });
});

// ---------- riesgo de cada cuenta ----------

const LIMITS = { liqWarnPct: 4, marginWarnPct: 50 };
const acct = (positions, accountValue = 1000, maintenanceUsed = 100) => ({ accountValue, maintenanceUsed, positions });
const pos = (o) => ({ asset: 'XAU', qty: -2, entryPx: 4000, liquidationPx: 4400, markPx: 4040, ...o });

test('riesgo: PnL abierto, distancia a liquidacion y margen de la cuenta', () => {
  const r = venueRisk({ account: acct([pos()]), ...LIMITS });
  near(r.unrealizedUsd, -80);
  near(r.minLiqDistPct, 360 / 4040 * 100);
  near(r.marginPct, 10);
  assert.equal(r.unrealizedPartial, false);
  assert.equal(r.alarm, false);
});

test('riesgo: suma las posiciones y se queda con la liquidacion mas cercana', () => {
  const r = venueRisk({ account: acct([pos(), pos({ asset: 'XAG', qty: 10, entryPx: 50, markPx: 51, liquidationPx: 49 })]), ...LIMITS });
  near(r.unrealizedUsd, -70);
  near(r.minLiqDistPct, 2 / 51 * 100);
  assert.equal(r.alarm, true);
});

test('riesgo: el precio de marca del venue manda; si viene a cero usa el de respaldo', () => {
  near(venueRisk({ account: acct([pos()]), fallbackMark: () => 1, ...LIMITS }).unrealizedUsd, -80);
  near(venueRisk({ account: acct([pos({ markPx: 0 })]), fallbackMark: () => 4010, ...LIMITS }).unrealizedUsd, -20);
});

test('riesgo: sin precio ni liquidacion queda en null, nunca en cero', () => {
  const r = venueRisk({ account: acct([pos({ markPx: null, liquidationPx: null })]), ...LIMITS });
  assert.equal(r.unrealizedUsd, null);
  assert.equal(r.minLiqDistPct, null);
  assert.equal(r.unrealizedPartial, true);
});

test('riesgo: el margen alto avisa aunque no haya precio de liquidacion', () => {
  assert.equal(venueRisk({ account: acct([pos({ liquidationPx: null })], 1000, 500), ...LIMITS }).alarm, true);
  assert.equal(venueRisk({ account: acct([pos()], 0, 0), ...LIMITS }).alarm, true);
});

test('riesgo: una cuenta sin posiciones no avisa', () => {
  const r = venueRisk({ account: acct([], 0, 0), ...LIMITS });
  assert.equal(r.unrealizedUsd, null);
  assert.equal(r.alarm, false);
});

test('pnl: un cierre manual (web) de un resto del bot cuenta y deja la pata plana; un fill manual sin resto del bot no', () => {
  const st = openStore(':memory:');
  opAt(st, 'o1', NOW - DAY);
  // el bot se quedó con 2 comprados en RISEx (su medición falló) y alguien los vendió a mano en la web
  trade(st, { venue: 'risex', id: 'a', op: 'o1', side: 'buy', qty: 2, px: 4000, fee: 2, ts: NOW - DAY });
  trade(st, { venue: 'risex', id: 'm', side: 'sell', qty: 3, px: 4010, fee: 3, ts: NOW - 1000 }); // 2 cierran el resto, 1 es ajeno
  trade(st, { venue: 'risex', id: 'z', side: 'buy', qty: 5, px: 4020, fee: 5, ts: NOW - 500 }); // sin resto del bot: ajeno
  const moved = pnlSummary({ store: st, mark: () => 9999 }); // el precio de ahora ya no importa: no queda nada abierto
  near(moved.priceUsd, 20);
  near(moved.feesUsd, 2 + 2);
  assert.equal(moved.openLegs, 0);
  near(moved.manual.qtyClosed, 2);
  assert.equal(moved.manual.fills, 1);
  near(pnlSummary({ store: st, mark: () => 1 }).totalUsd, moved.totalUsd);
});
