import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { attribute, reconcile, rebaseline } from '../../server/engine/attribution.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({
  risexMarkets: load('risex-markets.json').data.markets,
  txflowUniverse: load('txflow-perpmeta.json').data.universe,
});
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

function setup({ risex = {}, txflow = {} } = {}) {
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, ...risex });
  const fx = createFakeTxflow({ agentAddress: agent.address, ...txflow });
  const now = () => 1_793_206_589_468;
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const store = openStore(':memory:');
  const alerts = [];
  const alert = (kind, key, text) => alerts.push({ kind, key, text });
  const run = () => reconcile({ venues, store, assets: registry, alert });
  const fill = (venue, qty, owner) => store.recordFill({ opId: null, venue, asset: 'XAU', owner, qty, px: 4000, fee: 0, ts: 1 });
  // puts XAU in use: a manual app fill of 1 on risex, matched by the actual position
  const use = () => { fill('risex', 1, 'manual'); fr.state.position += 1; };
  return { fr, fx, use, venues, store, alerts, alert, run, fill };
}
const orderPosts = (fr, fx) => [
  ...fx.requests.filter((r) => r.url.endsWith('/exchange')),
  ...fr.requests.filter((r) => r.method === 'POST' && /order/i.test(r.url)),
];

test('external equals actual minus owned', () => {
  const s = setup();
  s.fill('risex', 0.5, 'bot:op1');
  s.fill('risex', 0.2, 'manual');
  const r = attribute({ actual: new Map([['XAU', 1]]), store: s.store, venue: 'risex', asset: 'XAU' });
  near(r.bot, 0.5); near(r.manual, 0.2); near(r.external, 0.3);
  const none = attribute({ actual: new Map(), store: s.store, venue: 'txflow', asset: 'XAU' });
  assert.deepEqual(none, { bot: 0, manual: 0, external: 0 });
});

test('baseline is captured once', async () => {
  const s = setup({ risex: { position: 0.3 } });
  s.use();
  assert.deepEqual(await s.run(), []);
  near(s.store.baseline('risex', 'XAU'), 0.3);
  s.fr.state.position = 1.5; // pre-existing baseline must not be overwritten silently
  const d = await s.run();
  near(s.store.baseline('risex', 'XAU'), 0.3);
  assert.equal(d.length, 1);
});

test('manual trade outside the app pauses the asset and sends no order', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.fx.state.position = -0.01;
  const before = orderPosts(s.fr, s.fx).length;
  const d = await s.run();
  assert.equal(d.length, 1);
  assert.equal(d[0].kind, 'external_changed');
  assert.equal(d[0].venue, 'txflow');
  assert.equal(d[0].asset, 'XAU');
  near(d[0].baseline, 0); near(d[0].external, -0.01);
  assert.ok(s.store.pausedAssets().has('XAU'));
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].kind, 'external_change');
  assert.equal(s.alerts[0].key, 'txflow:XAU');
  assert.ok(s.alerts[0].text.includes('Posición') && s.alerts[0].text.includes('envía'));
  assert.equal(orderPosts(s.fr, s.fx).length, before);
});

test('does not overwrite a pause set by someone else but still alerts', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.store.setPaused('XAU', 'op_stuck');
  s.fx.state.position = -0.01;
  await s.run();
  assert.equal(s.alerts.length, 1);
  assert.equal(s.store.pausedAssets().has('XAU'), true);
});

test('change smaller than one step is ignored', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.fr.state.position = 1 + registry.get('XAU').risex.step / 2;
  assert.deepEqual(await s.run(), []);
  assert.equal(s.alerts.length, 0);
  assert.equal(s.store.pausedAssets().size, 0);
});

test('bot-owned fills do not count as external', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.fill('risex', 0.01, 'bot:op1');
  s.fr.state.position += 0.01;
  assert.deepEqual(await s.run(), []);
});

test('assets with an open op are skipped', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.store.createOp({ id: 'op1', kind: 'pair', owner: 'bot:s1', asset: 'XAU', plan: {} });
  s.fx.state.position = -0.5;
  assert.deepEqual(await s.run(), []);
  assert.equal(s.alerts.length, 0);
});

test('rebaseline sets baseline to current external', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.fx.state.position = -0.5;
  await rebaseline({ venues: s.venues, store: s.store, asset: 'XAU' });
  near(s.store.baseline('txflow', 'XAU'), -0.5);
  assert.deepEqual(await s.run(), []);
});

test('unused common asset changing externally: no alert, no pause, no baseline', async () => {
  const s = setup();
  s.fx.state.position = -0.5; // XAU not in use
  assert.deepEqual(await s.run(), []);
  assert.equal(s.alerts.length, 0);
  assert.equal(s.store.pausedAssets().size, 0);
  assert.equal(s.store.baseline('txflow', 'XAU'), null);
});

test('entering use after an earlier manual trade: no discrepancy at entry', async () => {
  const s = setup({ risex: { position: 0.3 } }); // operator traded before the engine used XAU
  await s.run();
  s.fill('risex', 0.1, 'bot:op1');
  s.fr.state.position = 0.4;
  assert.deepEqual(await s.run(), []);
  near(s.store.baseline('risex', 'XAU'), 0.3);
  assert.equal(s.alerts.length, 0);
});

test('leaving use clears the baselines', async () => {
  const s = setup();
  s.use();
  await s.run();
  assert.notEqual(s.store.baseline('risex', 'XAU'), null);
  s.fill('risex', -1, 'manual');
  s.fr.state.position -= 1;
  await s.run();
  assert.equal(s.store.baseline('risex', 'XAU'), null);
  assert.equal(s.store.baseline('txflow', 'XAU'), null);
});

test('a failing venue is skipped and alerted; the other is still reconciled', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.venues.risex.positions = async () => { throw new Error('boom'); };
  s.fx.state.position = -0.5;
  const d = await s.run();
  assert.equal(d.length, 1);
  assert.equal(d[0].venue, 'txflow');
  const ve = s.alerts.filter((a) => a.kind === 'venue_error');
  assert.equal(ve.length, 1);
  assert.equal(ve[0].key, 'risex:positions');
});

test('missing step metadata throws instead of silently disabling detection', async () => {
  const s = setup();
  s.use();
  await s.run();
  s.fx.state.position = -0.5;
  const broken = { common: () => ['XAU'], get: () => ({ risex: {}, txflow: { szDecimals: 3 } }) };
  await assert.rejects(reconcile({ venues: s.venues, store: s.store, assets: broken, alert: s.alert }), /step/);
});

// ---- final review fixes ----

test('a fill recorded while positions are being read skips the asset: no false external, no racy first baseline', async () => {
  const s = setup();
  s.use();
  const orig = s.venues.txflow.positions;
  // an op records its fill (and the venue moves) while reconcile is reading
  s.venues.txflow.positions = async () => {
    const r = await orig();
    s.fill('txflow', -1, 'manual');
    s.fx.state.position -= 1;
    return r;
  };
  assert.deepEqual(await s.run(), []);
  assert.equal(s.store.baseline('risex', 'XAU'), null); // no first-entry baseline from a racy read
  assert.equal(s.store.baseline('txflow', 'XAU'), null);
  assert.equal(s.alerts.length, 0);
  assert.ok(!s.store.pausedAssets().has('XAU'));
  // next (quiet) run captures it
  s.venues.txflow.positions = orig;
  assert.deepEqual(await s.run(), []);
  near(s.store.baseline('txflow', 'XAU'), 0);
});

test('an op opened during the read, or an asset the executor is busy on, is skipped', async () => {
  const s = setup();
  s.use();
  const orig = s.venues.risex.positions;
  s.venues.risex.positions = async () => {
    const r = await orig();
    s.store.createOp({ id: 'mid', kind: 'pair', owner: 'manual', asset: 'XAU', plan: {} });
    return r;
  };
  await s.run();
  assert.equal(s.store.baseline('risex', 'XAU'), null);
  s.store.updateOp('mid', { status: 'done' });
  s.venues.risex.positions = orig;
  let busy = true;
  await reconcile({ venues: s.venues, store: s.store, assets: registry, alert: s.alert, busy: () => busy });
  assert.equal(s.store.baseline('risex', 'XAU'), null);
  busy = false;
  await reconcile({ venues: s.venues, store: s.store, assets: registry, alert: s.alert, busy: () => busy });
  near(s.store.baseline('risex', 'XAU'), 0);
});
