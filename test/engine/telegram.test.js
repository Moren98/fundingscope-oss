import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyInitData, createTelegram } from '../../server/engine/telegram.js';

const TOKEN = '123456:TEST';
const NOW = 1_800_000_000_000;
const sec = Math.floor(NOW / 1000);

function sign(fields, token = TOKEN) {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  return createHmac('sha256', secret).update(dcs).digest('hex');
}
function build(over = {}, { userId = 42, authDate = sec - 10 } = {}) {
  const fields = { auth_date: String(authDate), query_id: 'AAH', user: JSON.stringify({ id: userId, first_name: 'Ánge' }), ...over };
  const hash = sign(fields);
  return new URLSearchParams({ ...fields, hash }).toString();
}
const opts = { allowedUserIds: new Set([42]), now: NOW };

test('valid initData from allowed user passes', () => {
  assert.deepEqual(verifyInitData(build(), TOKEN, opts), { userId: 42 });
});
test('tampered field fails', () => {
  const p = new URLSearchParams(build());
  p.set('query_id', 'EVIL');
  assert.equal(verifyInitData(p.toString(), TOKEN, opts), null);
});
test('other user fails', () => {
  assert.equal(verifyInitData(build({}, { userId: 7 }), TOKEN, opts), null);
});
test('older than 24h fails', () => {
  assert.equal(verifyInitData(build({}, { authDate: sec - 86401 }), TOKEN, opts), null);
});
test('auth_date in the future beyond 60 s fails; within 60 s passes', () => {
  assert.equal(verifyInitData(build({}, { authDate: sec + 120 }), TOKEN, opts), null);
  assert.deepEqual(verifyInitData(build({}, { authDate: sec + 30 }), TOKEN, opts), { userId: 42 });
});
test('wrong token, missing/short hash and garbage fail without throwing', () => {
  assert.equal(verifyInitData(build(), '999:OTHER', opts), null);
  const p = new URLSearchParams(build());
  p.set('hash', 'abcd');
  assert.equal(verifyInitData(p.toString(), TOKEN, opts), null);
  p.delete('hash');
  assert.equal(verifyInitData(p.toString(), TOKEN, opts), null);
  assert.equal(verifyInitData('', TOKEN, opts), null);
  assert.equal(verifyInitData(undefined, TOKEN, opts), null);
  const bad = build({ user: 'not json' });
  assert.equal(verifyInitData(bad, TOKEN, opts), null);
});

// ---- Bot API ----
const HANG = Symbol('hang'); // la petición no responde hasta que se aborta
function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ url, body });
    const r = await new Promise((resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) return reject(new Error('aborted'));
      sig?.addEventListener('abort', () => reject(new Error(`aborted ${url}`)), { once: true });
      Promise.resolve(handler(url, body, calls.length)).then((v) => (v === HANG ? undefined : resolve(v)), reject);
    });
    if (r instanceof Error) throw r;
    return { ok: r.ok ?? true, status: r.status ?? 200, json: async () => r.json ?? { ok: true, result: true } };
  };
  return { fetchImpl, calls };
}
const mk = (fetchImpl, extra = {}) => createTelegram({ token: TOKEN, chatIds: [1, 2], webAppUrl: 'https://x.example/app', fetchImpl, sleep: async () => {}, log: () => {}, ...extra });

test('menu button payload is web_app with the URL', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({}));
  await mk(fetchImpl).setMenuButton();
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    assert.match(c.url, /\/bot123456:TEST\/setChatMenuButton$/);
    assert.deepEqual(c.body.menu_button, { type: 'web_app', text: 'Panel', web_app: { url: 'https://x.example/app' } });
  }
});

test('send posts plain text to every chat, no parse_mode, truncated to 4096', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({}));
  await mk(fetchImpl).send('x'.repeat(5000));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.body.chat_id), [1, 2]);
  for (const c of calls) {
    assert.match(c.url, /sendMessage$/);
    assert.equal(c.body.text.length, 4096);
    assert.ok(c.body.text.endsWith('…'));
    assert.equal(c.body.disable_web_page_preview, true);
    assert.equal('parse_mode' in c.body, false);
  }
});

test('send: one chat failing still tries the rest; throws only if all fail, without the token', async () => {
  const one = fakeFetch((url, body) => (body.chat_id === 1 ? { ok: false, status: 400, json: { ok: false, description: 'bad' } } : {}));
  await mk(one.fetchImpl).send('hola');
  assert.equal(one.calls.length, 2);
  const all = fakeFetch(() => new Error('fail https://api.telegram.org/bot123456:TEST/sendMessage'));
  await assert.rejects(() => mk(all.fetchImpl).send('hola'), (e) => !e.message.includes('123456:TEST'));
});

test('pollCommands: /start button, /estado text, ignores other chats, advances offset, backs off', async () => {
  const updates = [
    { update_id: 10, message: { chat: { id: 1 }, text: '/start' } },
    { update_id: 11, message: { chat: { id: 999 }, text: '/estado' } },
    { update_id: 12, message: { chat: { id: 1 }, text: '/estado' } },
  ];
  let poll = 0, tg;
  const sleeps = [];
  const logs = [];
  const { fetchImpl, calls } = fakeFetch((url, body) => {
    if (url.endsWith('/getUpdates')) {
      poll++;
      if (poll === 1) return new Error('net');
      if (poll === 2) return new Error('net');
      if (poll === 3) return { json: { ok: true, result: updates } };
      queueMicrotask(() => handle.stop());
      return { json: { ok: true, result: [] } };
    }
    return {};
  });
  tg = createTelegram({ token: TOKEN, chatIds: [1], webAppUrl: 'https://x.example/app', fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, log: (m) => logs.push(m) });
  const handle = tg.pollCommands({ estado: async () => 'todo ok' });
  await handle.done;
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => !l.includes('123456:TEST')));
  const gets = calls.filter((c) => c.url.endsWith('/getUpdates'));
  assert.equal(gets[0].body.timeout, 30);
  assert.equal(gets[3].body.offset, 13);
  const sends = calls.filter((c) => c.url.endsWith('/sendMessage'));
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].body.reply_markup.inline_keyboard[0][0], { text: 'Abrir panel', web_app: { url: 'https://x.example/app' } });
  assert.equal(sends[1].body.text, 'todo ok');
  assert.ok(sends.every((s) => s.body.chat_id === 1));
});

test('stop() during a pending getUpdates aborts it and resolves done promptly', async () => {
  const { fetchImpl, calls } = fakeFetch((url) => (url.endsWith('/getUpdates') ? HANG : {}));
  const h = mk(fetchImpl).pollCommands({});
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  h.stop();
  await Promise.race([h.done, new Promise((_, rej) => setTimeout(() => rej(new Error('done no resuelve')), 500))]);
});

test('a hung getUpdates times out and the loop retries', async () => {
  let n = 0;
  let h;
  const logs = [];
  const { fetchImpl } = fakeFetch(() => {
    n++;
    if (n >= 3) { queueMicrotask(() => h.stop()); return { json: { ok: true, result: [] } }; }
    return HANG;
  });
  h = mk(fetchImpl, { requestTimeoutMs: 10, log: (m) => logs.push(m) }).pollCommands({});
  await Promise.race([h.done, new Promise((_, rej) => setTimeout(() => rej(new Error('colgado')), 2000))]);
  assert.equal(n, 3);
  assert.equal(logs.length, 2);
});

test('stop() mid-batch skips the remaining updates', async () => {
  let h;
  const updates = [1, 2, 3].map((i) => ({ update_id: i, message: { chat: { id: 1 }, text: '/estado' } }));
  const { fetchImpl, calls } = fakeFetch((url) => (url.endsWith('/getUpdates') ? { json: { ok: true, result: updates } } : {}));
  h = mk(fetchImpl, { chatIds: [1] }).pollCommands({ estado: async () => { h.stop(); return 'x'; } });
  await h.done;
  assert.equal(calls.filter((c) => c.url.endsWith('/sendMessage')).length, 1);
});

test('estado handler errors are logged redacted and do not kill the loop', async () => {
  let h;
  let n = 0;
  const logs = [];
  const { fetchImpl } = fakeFetch((url) => {
    if (!url.endsWith('/getUpdates')) return {};
    if (++n === 1) return { json: { ok: true, result: [{ update_id: 1, message: { chat: { id: 1 }, text: '/estado' } }] } };
    queueMicrotask(() => h.stop());
    return { json: { ok: true, result: [] } };
  });
  h = mk(fetchImpl, { chatIds: [1], log: (m) => logs.push(m) }).pollCommands({ estado: async () => { throw new Error('boom 123456:TEST 123456%3ATEST'); } });
  await h.done;
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('123456:TEST') && !logs[0].includes('123456%3ATEST'));
});

test('setMenuButton tries every chat and throws only if all fail', async () => {
  const one = fakeFetch((url, body) => (body.chat_id === 1 ? { ok: false, status: 400, json: { ok: false } } : {}));
  await mk(one.fetchImpl).setMenuButton();
  assert.equal(one.calls.length, 2);
  const all = fakeFetch(() => ({ ok: false, status: 500, json: { ok: false } }));
  await assert.rejects(() => mk(all.fetchImpl).setMenuButton());
});

test('verifyInitData negatives: uppercase hash, missing auth_date, missing user, non-numeric id, string allowed ids, duplicated hash', () => {
  const good = build();
  const p = new URLSearchParams(good);
  const up = new URLSearchParams(good);
  up.set('hash', p.get('hash').toUpperCase());
  assert.equal(verifyInitData(up.toString(), TOKEN, opts), null);
  const noDate = { query_id: 'AAH', user: JSON.stringify({ id: 42 }) };
  assert.equal(verifyInitData(new URLSearchParams({ ...noDate, hash: sign(noDate) }).toString(), TOKEN, opts), null);
  const noUser = { auth_date: String(sec), query_id: 'AAH' };
  assert.equal(verifyInitData(new URLSearchParams({ ...noUser, hash: sign(noUser) }).toString(), TOKEN, opts), null);
  assert.equal(verifyInitData(build({ user: JSON.stringify({ id: '42' }) }), TOKEN, opts), null);
  assert.equal(verifyInitData(build({ user: JSON.stringify({ id: 'abc' }) }), TOKEN, opts), null);
  assert.equal(verifyInitData(good, TOKEN, { ...opts, allowedUserIds: new Set(['42']) }), null);
  assert.equal(verifyInitData(`${good}&hash=${p.get('hash')}`, TOKEN, opts), null);
});
