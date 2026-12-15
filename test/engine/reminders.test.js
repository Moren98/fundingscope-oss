import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { createReminders, DEFAULT_REMINDERS } from '../../server/engine/reminders.js';

const DAY = 864e5;
const T0 = Date.UTC(2026, 10, 7, 12);
const ONE = [{ id: 'a', title: 'Lanza', body: 'cmd', dueTs: T0 + DAY }];
function setup({ defaults = ONE, store = openStore(':memory:'), failAlert = false } = {}) {
  const clock = { t: T0 };
  const sent = [];
  const r = createReminders({
    store, defaults, now: () => clock.t,
    alert: async (kind, key, text) => { if (failAlert) throw new Error('telegram caído'); sent.push({ kind, key, text }); },
  });
  return { r, clock, sent, store };
}

test('the seeded reminders are the reports, the taker-close review, the 5-dic cycles review and the GitHub token', () => {
  const ids = DEFAULT_REMINDERS.map((d) => d.id);
  assert.deepEqual(ids, ['informes-bandas', 'grabacion-libros', 'revision-remate-xau', 'revision-ciclos-5dic', 'token-github']);
  assert.ok(DEFAULT_REMINDERS[2].body.includes('bandMaxCostBps') && DEFAULT_REMINDERS[2].dueTs === Date.UTC(2026, 10, 20, 8));
  assert.ok(DEFAULT_REMINDERS[3].body.includes('se remata a taker') && DEFAULT_REMINDERS[3].dueTs === Date.UTC(2026, 11, 5, 8));
  assert.ok(DEFAULT_REMINDERS[0].body.includes('scout-report-vps.sh') && DEFAULT_REMINDERS[0].body.includes('diagnose-vps-detalle.sh'));
  assert.ok(DEFAULT_REMINDERS[1].body.includes('export-record-vps.sh'));
});

test('a reminder is listed before it is due, and marked due when the day comes', () => {
  const s = setup();
  assert.equal(s.r.list()[0].due, false);
  s.clock.t += DAY;
  assert.equal(s.r.list()[0].due, true);
});

test('it notifies by Telegram once, when due', async () => {
  const s = setup();
  await s.r.tick();
  assert.equal(s.sent.length, 0);
  s.clock.t += DAY;
  await s.r.tick();
  await s.r.tick();
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].kind, 'reminder');
  assert.match(s.sent[0].text, /Lanza/);
});

test('a failed notification is retried on the next tick', async () => {
  const store = openStore(':memory:');
  const a = setup({ store, failAlert: true });
  a.clock.t += DAY;
  await a.r.tick();
  const b = setup({ store });
  b.clock.t += DAY;
  await b.r.tick();
  assert.equal(b.sent.length, 1);
});

test('done removes it for good, and it survives a restart', () => {
  const store = openStore(':memory:');
  const a = setup({ store });
  assert.equal(a.r.done('a'), true);
  assert.deepEqual(a.r.list(), []);
  assert.deepEqual(setup({ store }).r.list(), [], 'el reinicio no lo resucita');
});

test('snooze moves it one day from now and it notifies again', async () => {
  const s = setup();
  s.clock.t += DAY;
  await s.r.tick();
  assert.equal(s.r.snooze('a'), true);
  assert.equal(s.r.list()[0].due, false);
  await s.r.tick();
  assert.equal(s.sent.length, 1);
  s.clock.t += DAY;
  await s.r.tick();
  assert.equal(s.sent.length, 2);
});

test('an unknown id is refused', () => {
  const s = setup();
  assert.equal(s.r.done('x'), false);
  assert.equal(s.r.snooze('x'), false);
});

test('a new default appears on an existing store without touching the others', () => {
  const store = openStore(':memory:');
  setup({ store }).r.done('a');
  const s = setup({ store, defaults: [...ONE, { id: 'b', title: 'B', body: '', dueTs: T0 }] });
  assert.deepEqual(s.r.list().map((x) => x.id), ['b']);
});
