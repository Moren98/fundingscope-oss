import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/engine/store.js';
import { createAlerts, redact } from '../../server/engine/alerts.js';

function setup(opts = {}) {
  const store = opts.store ?? openStore(':memory:');
  const sent = [];
  const clock = { t: 1_000_000 };
  const send = opts.send ?? (async (text) => { sent.push(text); });
  const a = createAlerts({ send, store, cooldownMs: 600000, now: () => clock.t, log: () => {}, ...opts.extra });
  return { a, sent, clock, store };
}

test('same alert is not repeated until cleared', async () => {
  const { a, sent } = setup();
  await a.alert('leg_unhedged', 'XAU', 'pata sin cubrir');
  await a.alert('leg_unhedged', 'XAU', 'pata sin cubrir');
  assert.equal(sent.length, 1);
  await a.alert('leg_unhedged', 'BTC', 'otra clave');
  assert.equal(sent.length, 2);
  a.clear('leg_unhedged', 'XAU');
  await a.alert('leg_unhedged', 'XAU', 'de nuevo');
  assert.equal(sent.length, 3);
});

test('cooldown re-arms', async () => {
  const { a, sent, clock } = setup();
  await a.alert('liq_warn', 'XAU', 'x');
  clock.t += 599_999;
  await a.alert('liq_warn', 'XAU', 'x');
  assert.equal(sent.length, 1);
  clock.t += 1;
  await a.alert('liq_warn', 'XAU', 'x');
  assert.equal(sent.length, 2);
});

test('send failure does not throw and is retried next time', async () => {
  let fail = true;
  const sent = [];
  const { a } = setup({ send: async (t) => { if (fail) throw new Error('telegram caído'); sent.push(t); } });
  await a.alert('venue_error', 'k', 'texto');
  fail = false;
  await a.alert('venue_error', 'k', 'texto');
  assert.equal(sent.length, 1);
});

test('synchronous throw in send does not throw either', async () => {
  const { a } = setup({ send: () => { throw new Error('boom'); } });
  await a.alert('venue_error', 'k', 'texto');
});

test('severity emoji by kind; unknown kind is orange and still sent', async () => {
  const { a, sent } = setup();
  const red = ['leg_unhedged', 'watchdog_flatten', 'liq_reduce', 'liq_critical', 'close_incomplete', 'external_change'];
  const orange = ['liq_warn', 'venue_error', 'maintenance', 'collector_stale', 'daily_cost', 'watchdog_error'];
  for (const k of red) await a.alert(k, 'k', 'hola');
  for (const k of orange) await a.alert(k, 'k', 'hola');
  await a.alert('engine_started', 'k', 'hola');
  await a.alert('algo_raro', 'k', 'hola');
  const all = [...red, ...orange];
  all.forEach((_, i) => assert.ok(sent[i].startsWith(i < red.length ? '🔴' : '🟠'), sent[i]));
  assert.ok(sent[all.length].startsWith('🟢'));
  assert.ok(sent[all.length + 1].startsWith('🟠'));
});

test('redact also removes a Telegram bot token', () => {
  const out = redact('fallo en https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage');
  assert.ok(!out.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));
  assert.ok(out.includes('[redacted-token]'));
  assert.equal(redact('XAU 4050.25 a las 12:30'), 'XAU 4050.25 a las 12:30');
});

test('redacts 64-hex private keys, keeps 40-hex addresses', async () => {
  const { a, sent } = setup();
  const key = '0x' + 'ab12'.repeat(16);
  const addr = '0x' + 'cd'.repeat(20);
  await a.alert('venue_error', 'k', `clave ${key} y dirección ${addr}`);
  assert.ok(!sent[0].includes(key));
  assert.ok(sent[0].includes('0x…[redacted]'));
  assert.ok(sent[0].includes(addr));
});

test('re-arm state survives a restart (persisted in the store)', async () => {
  const s1 = setup();
  await s1.a.alert('external_change', 'XAU', 'x');
  const s2 = setup({ store: s1.store });
  await s2.a.alert('external_change', 'XAU', 'x');
  assert.equal(s2.sent.length, 0);
  s2.a.clear('external_change', 'XAU');
  const s3 = setup({ store: s1.store });
  await s3.a.alert('external_change', 'XAU', 'x');
  assert.equal(s3.sent.length, 1);
});

// ---- final review fixes ----

test('red alerts with a different text are never suppressed; identical red text still is', async () => {
  const { a, sent, clock } = setup();
  await a.alert('leg_unhedged', 'XAU', 'XAU (manual): txflow no cubrió 0.02 de risex; se deshace en risex');
  await a.alert('leg_unhedged', 'XAU', 'XAU (manual): queda descubierto 0.02 en risex');
  assert.equal(sent.length, 2);
  assert.match(sent[0], /no cubrió/);
  assert.match(sent[1], /queda descubierto/);
  // the same red text repeated every tick is sent once per cooldown
  for (let i = 0; i < 5; i++) { clock.t += 3000; await a.alert('leg_unhedged', 'XAU', 'XAU (manual): queda descubierto 0.02 en risex'); }
  assert.equal(sent.length, 2);
  clock.t += 600_000;
  await a.alert('leg_unhedged', 'XAU', 'XAU (manual): queda descubierto 0.02 en risex');
  assert.equal(sent.length, 3);
  // sig groups a red alert whose text carries live numbers
  await a.alert('liq_critical', 'risex:XAU', 'a 2.31 %', 'band:2');
  await a.alert('liq_critical', 'risex:XAU', 'a 2.29 %', 'band:2');
  assert.equal(sent.length, 4);
  // orange alerts keep the kind+key de-dup regardless of text
  await a.alert('venue_error', 'risex:XAU', 'uno');
  await a.alert('venue_error', 'risex:XAU', 'dos');
  assert.equal(sent.length, 5);
});

test('red de-dup state is persisted, cleared per kind+key and pruned once expired', async () => {
  const s1 = setup();
  await s1.a.alert('leg_unhedged', 'XAU', 'a');
  const s2 = setup({ store: s1.store });
  await s2.a.alert('leg_unhedged', 'XAU', 'a');
  assert.equal(s2.sent.length, 0);
  s2.a.clear('leg_unhedged', 'XAU');
  await s2.a.alert('leg_unhedged', 'XAU', 'a');
  assert.equal(s2.sent.length, 1);
  s2.clock.t += 600_000;
  await s2.a.alert('leg_unhedged', 'XAU', 'b');
  const keys = Object.keys(s2.store.getSetting('alerts_state', {}));
  assert.equal(keys.length, 1); // the expired 'a' entry was pruned
});

test('redacts 64+ hex runs with or without 0x, keeps 40-hex addresses', async () => {
  const { a, sent } = setup();
  const bare = 'ab12'.repeat(16);
  const long = `0x${'ef'.repeat(40)}`;
  const addr = `0x${'cd'.repeat(20)}`;
  await a.alert('venue_error', 'k', `clave ${bare} larga ${long} dirección ${addr}`);
  assert.ok(!sent[0].includes(bare), sent[0]);
  assert.ok(!sent[0].includes('ef'.repeat(32)), sent[0]);
  assert.ok(sent[0].includes(addr));
  assert.ok(sent[0].includes('…[redacted]'));
});

test('spread strategy alerts are orange, sent once per episode and re-armed by clear()', async () => {
  const { a, sent } = setup();
  for (const kind of ['spread_cycle_long', 'spread_loss_cap', 'spread_stale', 'spread_blocked', 'spread_orphan']) {
    await a.alert(kind, 'XAU', `aviso ${kind}`);
    await a.alert(kind, 'XAU', `aviso ${kind}`); // repeated while the condition holds: suppressed
    assert.equal(sent.filter((t) => t.includes(kind)).length, 1, kind);
    assert.ok(sent.find((t) => t.includes(kind)).startsWith('🟠'), kind);
  }
  a.clear('spread_stale', 'XAU'); // the condition went away: the next episode alerts again
  await a.alert('spread_stale', 'XAU', 'aviso spread_stale');
  assert.equal(sent.filter((t) => t.includes('spread_stale')).length, 2);
});
