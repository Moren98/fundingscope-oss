// TxFlow puede bloquear un mercado entero durante unos minutos: rechaza toda orden de ese activo con
// «instrument <n> is not allowed» (visto en real con XAU el 2026-11-23, 07:08-07:13 UTC). Mientras dura, una pata maker en
// RISEx que se llene deja exposición sin cubrir, así que el ejecutor marca el activo como bloqueado en TxFlow y no
// sale nada que empiece por RISEx hasta que TxFlow acepte una orden de ese activo o pase FS_TXFLOW_BLOCK_MS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { openStore } from '../../server/engine/store.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createExecutor, ExecutorRefused, isTxflowMarketBlocked } from '../../server/engine/executor.js';
import { VenueError } from '../../server/engine/venues/errors.js';
import { createFakeRisex, createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SIGNER_KEY = `0x${'cd'.repeat(32)}`;
const OWNER = 'bot:block';
const BLOCKED = { code: 30001, message: 'instrument 51 is not allowed', times: Infinity };
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m ?? ''} ${a} != ${b}`);

function setup({ txflowBlockMs } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const now = () => clock.t;
  const agent = newAgent();
  const fr = createFakeRisex({ signerAddress: new Wallet(SIGNER_KEY).address, now, fundingRate: 0.0000125 });
  const fx = createFakeTxflow({ agentAddress: agent.address, now });
  const venues = {
    risex: createRisexVenue({ account: ACCOUNT, signerKey: SIGNER_KEY, registry, fetchImpl: fr.fetchImpl, now }),
    txflow: createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fx.fetchImpl, now }),
  };
  const alerts = [];
  const cleared = [];
  const logs = [];
  const hooks = [];
  const sleep = async (ms) => {
    clock.t += ms;
    for (const h of hooks) if (!h.done && clock.t >= h.at) { h.done = true; h.fn(); }
  };
  const executor = createExecutor({
    venues, store: openStore(':memory:'), registry, limits: { maxLegNotionalUsd: 1000, maxSlippageBps: 30 },
    alert: (kind, key, text) => alerts.push({ kind, key, text }), clearAlert: (kind, key) => cleared.push({ kind, key }),
    sleep, now, maker: { enabled: true, improveTicks: 0 }, log: (m) => logs.push(m),
    ...(txflowBlockMs ? { txflowBlockMs } : {}),
  });
  const cloid = () => fr.state.openOrders[0]?.client_order_id;
  return {
    clock, fr, fx, executor, alerts, cleared, logs,
    at: (ms, fn) => hooks.push({ at: clock.t + ms, fn }),
    // la maker de RISEx se llena entera 1,5 s después de colocarse
    openMaker: () => {
      hooks.push({ at: clock.t + 1500, fn: () => fr.fillResting(cloid(), 0.01) });
      return executor.openPairMaker({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
    },
    blocks: () => alerts.filter((a) => a.kind === 'txflow_blocked'),
  };
}

// Bloquea XAU con una orden que empieza por TxFlow: TxFlow dice que no y no se envía nada a RISEx.
async function blockWithTxflowFirst(s) {
  s.fx.state.rejectNext = { ...BLOCKED };
  const postedBefore = s.fr.state.posted.length;
  const r = await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, first: 'txflow' });
  assert.equal(r.status, 'failed');
  assert.equal(s.fr.state.posted.length, postedBefore, 'nada sale a RISEx si la pata A (TxFlow) no se ejecuta');
  s.fx.state.rejectNext = null;
}

test('reconoce el rechazo de mercado bloqueado de TxFlow y solo ese', () => {
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', 30001, 'instrument 51 is not allowed', 'rejected')), true);
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', null, 'Instrument 122 is not allowed.', 'rejected')), true);
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', null, 'Instrument 51 not allowed', 'rejected')), true);
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', null, 'instrument is not allowed', 'rejected')), true);
  assert.equal(isTxflowMarketBlocked(new VenueError('risex', null, 'instrument 51 is not allowed', 'rejected')), false, 'solo TxFlow');
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', 27001, 'Insufficient margin', 'rejected')), false);
  // el 403 de los /info desconocidos no es un bloqueo de mercado
  assert.equal(isTxflowMarketBlocked(new VenueError('txflow', 10000, 'This action is not allowed.', 'rejected')), false);
  assert.equal(isTxflowMarketBlocked(new Error('instrument 51 is not allowed')), false, 'solo errores del venue');
  assert.equal(isTxflowMarketBlocked(undefined), false);
});

test('la cobertura de la maker choca con el bloqueo: se deshace en RISEx, se avisa con el texto de TxFlow y se registra en el log', async () => {
  const s = setup();
  s.fx.state.rejectNext = { ...BLOCKED };
  const r = await s.openMaker();
  assert.equal(r.status, 'unwound', 'lo que la maker llenó se deshace en RISEx (comportamiento de siempre)');
  near(s.fr.state.position, 0);
  near(s.fx.state.position, 0);
  assert.equal(s.blocks().length, 1);
  assert.equal(s.blocks()[0].key, 'XAU');
  assert.match(s.blocks()[0].text, /instrument 51 is not allowed/);
  assert.ok(s.logs.some((l) => /txflow/.test(l) && /XAU/.test(l) && /instrument 51 is not allowed/.test(l)), s.logs.join('\n'));
  assert.ok(s.executor.txflowBlocked('XAU'));
});

test('con XAU bloqueado en TxFlow no sale ninguna orden a RISEx: maker y aperturas que empiezan por RISEx se rechazan', async () => {
  const s = setup();
  await blockWithTxflowFirst(s);
  assert.equal(s.blocks().length, 1);
  const refused = (e) => e instanceof ExecutorRefused && e.code === 'txflow_blocked';
  await assert.rejects(s.openMaker(), refused);
  await assert.rejects(s.executor.closePairMaker({ asset: 'XAU', owner: OWNER }), refused);
  await assert.rejects(s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER }), refused);
  // una pata manual que abre en RISEx tampoco
  await assert.rejects(s.executor.placeLeg({ asset: 'XAU', venue: 'risex', side: 'buy', size: 0.01, owner: 'manual' }), refused);
  assert.equal(s.fr.state.posted.length, 0, 'ni una orden a RISEx mientras TxFlow tiene el mercado bloqueado');
});

test('con el bloqueo, un cierre con límite que empezaría por RISEx se rechaza (el límite es el precio de RISEx)', async () => {
  const s = setup();
  await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  const postedBefore = s.fr.state.posted.length;
  await blockWithTxflowFirst(s);
  await assert.rejects(s.executor.closePair({ asset: 'XAU', owner: OWNER, limitPx: 4050 }), (e) => e.code === 'txflow_blocked');
  assert.equal(s.fr.state.posted.length, postedBefore);
});

test('una orden "solo reducir" aceptada por TxFlow no levanta el bloqueo (TxFlow podría dejar cerrar y no abrir)', async () => {
  const s = setup();
  await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  await blockWithTxflowFirst(s);
  const r = await s.executor.closePair({ asset: 'XAU', owner: OWNER, first: 'txflow' });
  assert.equal(r.status, 'hedged', 'el cierre (solo reducir) sale y TxFlow lo acepta');
  near(s.fx.state.position, 0);
  assert.ok(s.executor.txflowBlocked('XAU'), 'sigue bloqueado: solo una orden que abre en TxFlow demuestra que el mercado está abierto');
});

test('el mismo error de un venue no se repite en el log más de una vez cada 10 s', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin', times: 2 };
  for (let i = 0; i < 2; i++) await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, first: 'txflow' });
  assert.equal(s.logs.filter((l) => /Insufficient margin/.test(l)).length, 1, s.logs.join('\n'));
  s.clock.t += 10_001;
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin' };
  await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, first: 'txflow' });
  assert.equal(s.logs.filter((l) => /Insufficient margin/.test(l)).length, 2);
});

test('con el bloqueo, un cierre que empezaría por RISEx empieza por TxFlow: no se cierra RISEx dejando TxFlow al aire', async () => {
  const s = setup();
  const opened = await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER });
  assert.equal(opened.status, 'hedged');
  const postedBefore = s.fr.state.posted.length;
  // el bloqueo llega con un cierre que ya empieza por TxFlow (el de las bandas)
  s.fx.state.rejectNext = { ...BLOCKED };
  const first = await s.executor.closePair({ asset: 'XAU', owner: OWNER, first: 'txflow' });
  assert.equal(first.status, 'incomplete');
  assert.ok(s.executor.txflowBlocked('XAU'));
  // ahora un cierre por defecto (RISEx primero, p. ej. Parar desde la mini app)
  const second = await s.executor.closePair({ asset: 'XAU', owner: OWNER });
  assert.equal(second.status, 'incomplete', 'TxFlow sigue diciendo que no: el par queda abierto y cubierto');
  assert.equal(s.fr.state.posted.length, postedBefore, 'RISEx no se toca');
  near(s.fr.state.position, 0.01);
  near(s.fx.state.position, -0.01);
});

test('el bloqueo se levanta en cuanto TxFlow acepta una orden de ese activo y se rearma el aviso', async () => {
  const s = setup();
  await blockWithTxflowFirst(s);
  // una apertura que empieza por TxFlow sí puede salir (si TxFlow dice que no, RISEx no se toca); esta vez TxFlow acepta
  const r = await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, first: 'txflow' });
  assert.equal(r.status, 'hedged');
  assert.equal(s.executor.txflowBlocked('XAU'), null);
  assert.deepEqual(s.cleared.filter((c) => c.kind === 'txflow_blocked'), [{ kind: 'txflow_blocked', key: 'XAU' }]);
  assert.ok(s.logs.some((l) => /TxFlow vuelve a aceptar órdenes de XAU/.test(l)), s.logs.join('\n'));
  const m = await s.openMaker();
  assert.equal(m.status, 'hedged', 'la maker vuelve a funcionar');
});

test('el bloqueo caduca a los FS_TXFLOW_BLOCK_MS aunque no haya salido ninguna orden a TxFlow', async () => {
  const s = setup({ txflowBlockMs: 60_000 });
  await blockWithTxflowFirst(s);
  s.clock.t += 59_000;
  await assert.rejects(s.openMaker(), (e) => e.code === 'txflow_blocked');
  s.clock.t += 2_000;
  assert.equal(s.executor.txflowBlocked('XAU'), null);
  const m = await s.openMaker();
  assert.equal(m.status, 'hedged');
});

test('otros rechazos de TxFlow no bloquean el activo, pero su texto queda en el log', async () => {
  const s = setup();
  s.fx.state.rejectNext = { code: 27001, message: 'Insufficient margin' };
  const r = await s.executor.openPair({ asset: 'XAU', size: 0.01, longVenue: 'risex', owner: OWNER, first: 'txflow' });
  assert.equal(r.status, 'failed');
  assert.equal(s.executor.txflowBlocked('XAU'), null);
  assert.equal(s.blocks().length, 0);
  assert.ok(s.logs.some((l) => /txflow/.test(l) && /Insufficient margin/.test(l)), s.logs.join('\n'));
  const m = await s.openMaker();
  assert.equal(m.status, 'hedged');
});
