// Telegram: validación de initData de la mini app y cliente mínimo de la Bot API (fetch global, sin dependencias).
import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_TEXT = 4096;
const FUTURE_SKEW_SEC = 60;

/** Valida el initData de una Mini App (algoritmo oficial). `now` en ms. Devuelve { userId } o null. */
export function verifyInitData(initData, botToken, { allowedUserIds, maxAgeSec = 86400, now = Date.now() } = {}) {
  try {
    if (typeof initData !== 'string' || !initData || !botToken) return null;
    const params = new URLSearchParams(initData);
    const hashes = params.getAll('hash');
    if (hashes.length !== 1 || !hashes[0]) return null;
    const hash = hashes[0];
    const pairs = [];
    for (const [k, v] of params.entries()) if (k !== 'hash') pairs.push([k, v]);
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const dcs = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expected = Buffer.from(createHmac('sha256', secret).update(dcs).digest('hex'));
    const got = Buffer.from(hash);
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;

    const authDate = Number(params.get('auth_date'));
    if (!Number.isFinite(authDate) || authDate <= 0) return null;
    const nowSec = Math.floor((typeof now === 'function' ? now() : now) / 1000);
    if (nowSec - authDate > maxAgeSec) return null;
    if (authDate - nowSec > FUTURE_SKEW_SEC) return null;

    const user = JSON.parse(params.get('user') ?? '');
    if (typeof user?.id !== 'number' || !Number.isSafeInteger(user.id) || !allowedUserIds?.has(user.id)) return null;
    return { userId: user.id };
  } catch {
    return null;
  }
}

export function createTelegram({
  token, chatIds = [], webAppUrl, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.error, requestTimeoutMs = 40000,
}) {
  const redactToken = (s) => String(s)
    .split(token).join('[token]')
    .split(encodeURIComponent(token)).join('[token]')
    .replace(/bot[^/\s]*:[^/\s]*/g, 'bot[token]');
  const fail = (msg) => new Error(redactToken(msg));

  // Cada petición lleva su AbortController (tiempo máximo) y puede abortarse desde fuera (parentSignal).
  async function call(method, body, parentSignal) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    if (parentSignal?.aborted) ctl.abort(); else parentSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(), requestTimeoutMs);
    const cleanup = () => { clearTimeout(timer); parentSignal?.removeEventListener('abort', onAbort); };
    let res;
    let json = null;
    try {
      try {
        res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctl.signal,
        });
      } catch (e) {
        throw fail(`Telegram ${method}: ${ctl.signal.aborted ? 'abortado o tiempo agotado' : (e?.message ?? e)}`);
      }
      try { json = await res.json(); } catch { /* cuerpo no JSON o abortado */ }
    } finally {
      cleanup();
    }
    if (!res.ok || json?.ok === false) throw fail(`Telegram ${method}: HTTP ${res.status} ${json?.description ?? ''}`.trim());
    return json?.result;
  }

  const clip = (text) => {
    const t = String(text);
    return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
  };

  async function sendTo(chatId, text, extra = {}) {
    return call('sendMessage', { chat_id: chatId, text: clip(text), disable_web_page_preview: true, ...extra });
  }

  // Ejecuta fn por chat; solo lanza si fallan todos.
  async function allChats(what, fn) {
    const results = await Promise.allSettled(chatIds.map(fn));
    const failed = results.filter((r) => r.status === 'rejected');
    if (chatIds.length > 0 && failed.length === chatIds.length) throw fail(`Telegram ${what}: fallaron todos los chats (${failed[0].reason?.message})`);
  }

  const send = (text) => allChats('send', (id) => sendTo(id, text));

  const setMenuButton = () => allChats('setMenuButton', (id) => call('setChatMenuButton', {
    chat_id: id, menu_button: { type: 'web_app', text: 'Panel', web_app: { url: webAppUrl } },
  }));

  function pollCommands(handlers = {}) {
    let stopped = false;
    const pollCtl = new AbortController();
    const allowed = new Set(chatIds.map(Number));
    const run = async () => {
      let offset;
      let backoff = 1000;
      while (!stopped) {
        let updates;
        try {
          updates = await call('getUpdates', { timeout: 30, ...(offset !== undefined ? { offset } : {}), allowed_updates: ['message'] }, pollCtl.signal);
          backoff = 1000;
        } catch (e) {
          if (stopped) break;
          log(`[telegram] getUpdates: ${e.message}`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 30000);
          continue;
        }
        for (const u of updates ?? []) {
          if (stopped) break;
          offset = u.update_id + 1;
          const chatId = u.message?.chat?.id;
          if (!allowed.has(Number(chatId))) continue;
          const cmd = String(u.message?.text ?? '').trim().split(/[\s@]/)[0];
          try {
            if (cmd === '/start') {
              await sendTo(chatId, 'Panel de farming', { reply_markup: { inline_keyboard: [[{ text: 'Abrir panel', web_app: { url: webAppUrl } }]] } });
            } else if (cmd === '/estado' && handlers.estado) {
              await sendTo(chatId, await handlers.estado());
            } else if (cmd === '/candidatos' && handlers.candidatos) {
              await sendTo(chatId, await handlers.candidatos());
            }
          } catch (e) {
            log(`[telegram] comando ${cmd}: ${redactToken(e?.message ?? e)}`);
          }
        }
      }
    };
    const done = run();
    return { stop() { stopped = true; pollCtl.abort(); }, done };
  }

  return { send, setMenuButton, pollCommands };
}
