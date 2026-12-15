import test from 'node:test';
import assert from 'node:assert/strict';
import { createBookEvents } from '../../server/engine/book-events.js';

test('book events coalesce bursts, serialize each asset and let other assets proceed', async () => {
  const calls = [], releases = [], updates = [];
  const events = createBookEvents({ update: (a) => { updates.push(a); return true; }, evaluate: async (a) => {
    calls.push(a);
    if (a === 'XAU') await new Promise((r) => releases.push(r));
  } });
  events.notify('XAU'); events.notify('XAU');
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['XAU']);
  for (let i = 0; i < 100; i++) events.notify('XAU');
  events.notify('SOL');
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['XAU', 'SOL']);
  releases.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['XAU', 'SOL', 'XAU']);
  const stopping = events.stop();
  events.notify('SOL');
  releases.shift()(); await stopping;
  assert.equal(calls.length, 3);
  assert.equal(updates.length, 103);
});

test('unavailable books do not evaluate; a failure does not poison subsequent events', async () => {
  let ready = false, calls = 0;
  const logs = [];
  const events = createBookEvents({ update: () => ready, evaluate: async () => { calls++; throw new Error('test'); }, log: (m) => logs.push(m) });
  events.notify('XAU'); await new Promise(setImmediate); assert.equal(calls, 0);
  ready = true;
  events.notify('XAU'); await new Promise(setImmediate);
  events.notify('XAU'); await new Promise(setImmediate);
  assert.equal(calls, 2); assert.equal(logs.length, 2);
  await events.stop();
});
