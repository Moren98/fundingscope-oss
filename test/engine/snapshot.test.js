import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSnapshot } from '../../server/engine/venues/snapshot.js';
import { buildRegistry } from '../../server/engine/assets.js';
import { createTxflowVenue } from '../../server/engine/venues/txflow.js';
import { createFakeTxflow, newAgent } from './fakes.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';

function counter() {
  const clock = { t: 1000 };
  const st = { n: 0 };
  const read = createSnapshot(async () => { st.n += 1; return { n: st.n }; }, () => clock.t);
  return { clock, st, read };
}

test('snapshot: without options every read goes to the venue (the executor always measures fresh)', async () => {
  const { st, read } = counter();
  await read();
  await read();
  assert.equal(st.n, 2);
});

test('snapshot: notBefore reuses only a snapshot whose request left at or after that moment', async () => {
  const { clock, st, read } = counter();
  const t0 = clock.t;
  assert.deepEqual(await read(), { n: 1 }); // left at t0
  assert.deepEqual(await read({ notBefore: t0 }), { n: 1 });
  assert.equal(st.n, 1);
  clock.t += 10;
  assert.deepEqual(await read({ notBefore: clock.t }), { n: 2 }, 'a snapshot older than the window is never reused');
});

test('snapshot: maxAgeMs reuses a recent snapshot and refreshes an old one', async () => {
  const { clock, st, read } = counter();
  await read();
  clock.t += 2000;
  await read({ maxAgeMs: 3000 });
  assert.equal(st.n, 1);
  clock.t += 2000;
  await read({ maxAgeMs: 3000 });
  assert.equal(st.n, 2);
});

test('snapshot: a reader with options joins the request in flight; a plain reader does not', async () => {
  const clock = { t: 1000 };
  let n = 0;
  const releases = [];
  const read = createSnapshot(() => { n += 1; return new Promise((r) => { releases.push(r); }); }, () => clock.t);
  const a = read();
  const b = read({ notBefore: clock.t });
  assert.equal(n, 1);
  const c = read();
  assert.equal(n, 2, 'a fresh reader never rides on an earlier request');
  for (const r of releases) r({ x: 1 });
  assert.deepEqual(await b, await a);
  await c;
});

test('snapshot: a failed read is not kept', async () => {
  const clock = { t: 1000 };
  let n = 0;
  const read = createSnapshot(async () => { n += 1; if (n === 1) throw new Error('caído'); return { ok: true }; }, () => clock.t);
  await assert.rejects(read());
  assert.deepEqual(await read({ maxAgeMs: 5000 }), { ok: true });
  assert.equal(n, 2);
});

test('txflow: account() then positions({ notBefore }) is one clearinghouseState request', async () => {
  const agent = newAgent();
  const fake = createFakeTxflow({ agentAddress: agent.address, position: 0.1, entryPx: 4000 });
  const clock = { t: 1_793_206_589_468 };
  const venue = createTxflowVenue({ account: ACCOUNT, agentKey: agent.key, registry, fetchImpl: fake.fetchImpl, now: () => clock.t });
  const ch = () => fake.requests.filter((r) => r.body?.type === 'clearinghouseState').length;
  const t0 = clock.t;
  const acc = await venue.account();
  const pos = await venue.positions({ notBefore: t0 });
  assert.equal(ch(), 1);
  assert.equal(pos.get('XAU'), acc.positions.find((p) => p.asset === 'XAU').qty);
  await venue.positions(); // the executor's read: always to the venue
  assert.equal(ch(), 2);
  await venue.account({ maxAgeMs: 3000 }); // the mini app's read right after: served from the snapshot
  assert.equal(ch(), 2);
});
