// Alertas del motor: severidad por emoji, rearme (kind+key) y redacción de claves.
// De-dup: un aviso 🟠/🟢 se suprime 10 min por kind+key. Un aviso 🔴 (una pata puede estar sin cubrir) solo se
// suprime si su TEXTO es idéntico (kind+key+hash(texto)): un 🔴 con texto distinto (p. ej. "no se pudo deshacer"
// tras "se deshace") siempre sale. Quien emita un 🔴 periódico pasa `sig` para agruparlo (banda, tramo de tiempo).
import { createHash } from 'node:crypto';

const SETTING = 'alerts_state';

const RED = ['leg_unhedged', 'watchdog_flatten', 'liq_reduce', 'liq_critical', 'close_incomplete', 'external_change', 'maker_cancel_failed', 'busy_imbalance', 'txflow_order_unknown', 'txflow_ws_mismatch'];
const GREEN = ['engine_started'];
// 🟠 (aviso): liq_warn, venue_error, maintenance, collector_stale, daily_cost, watchdog_error, executor_error,
// engine_error, engine_stop y cualquier kind desconocido. Estrategia de spread (rearme por flanco: quien emite llama a
// clear() al volver la condición a la normalidad): spread_cycle_long, spread_loss_cap, spread_stale, spread_blocked, spread_orphan, spread_slippage, spread_rest_book.
// Carry de funding (todas 🟠, rearme por flanco): carry_flip, carry_price_loss, carry_max_hold, carry_funding_unreadable, carry_estimate_mismatch, carry_window_empty,
// carry_orphan, carry_blocked. daily_cost lo comparten spread y carry (clave por estrategia).
// Fills reales de los venues: fills_gap, fills_parse, fee_deviation (rearme por flanco con clear()).
// TxFlow: txflow_order_unknown es 🔴 (una orden sin estado final tras la espera: puede haber una pata sin cubrir); txflow_order_pending, 🟠 (rearme con clear()). txflow_ws_mismatch es 🔴 (el WebSocket dijo un fill y REST midió otro: se corrige a REST y el activo queda en pausa).
// Pata maker: maker_cancel_failed y busy_imbalance son 🔴; maker_measure_mismatch y maker_residual, 🟠.
// txflow_blocked 🟠 (rearme con clear()): TxFlow rechaza el mercado entero de un activo («instrument <n> is not allowed»); sustituye
// al venue_error de ese rechazo. Si deja una pata sin cubrir, el aviso rojo lo da leg_unhedged / el vigilante.

export const severityEmoji = (kind) => (RED.includes(kind) ? '🔴' : GREEN.includes(kind) ? '🟢' : '🟠');

// Última línea de defensa: una clave privada (64 hex o más, con o sin 0x) nunca sale. Las direcciones (40 hex) se conservan.
const KEY_RE = /(?:0x)?[0-9a-fA-F]{64,}/gi;
// y tampoco un token de bot de Telegram (<id numérico>:<35 caracteres>)
const BOT_TOKEN_RE = /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g;
export const redact = (text) => String(text)
  .replace(KEY_RE, (m) => (/^0x/i.test(m) ? '0x…[redacted]' : '…[redacted]'))
  .replace(BOT_TOKEN_RE, '…[redacted-token]');

const digest = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export function createAlerts({ send, store, cooldownMs = 600000, now = Date.now, log = console.error }) {
  const load = () => {
    try { return store?.getSetting(SETTING, {}) ?? {}; } catch { return {}; }
  };
  const save = (state) => {
    try { store?.setSetting(SETTING, state); } catch (e) { log(`[alerts] no se pudo guardar el estado: ${e.message}`); }
  };
  const id = (kind, key) => `${kind}|${key}`;
  const state = load(); // id -> ts del último envío

  // Las marcas vencidas no suprimen nada: se podan para que el estado persistido no crezca sin límite.
  const prune = (t) => {
    for (const [k, ts] of Object.entries(state)) if (!(t - ts < cooldownMs)) delete state[k];
  };

  /** sig (opcional, solo 🔴): lo que identifica el mensaje para el de-dup; por defecto, el propio texto. */
  async function alert(kind, key, text, sig = text) {
    const k = RED.includes(kind) ? `${id(kind, key)}|${digest(sig)}` : id(kind, key);
    const t = now();
    if (state[k] !== undefined && t - state[k] < cooldownMs) return;
    prune(t);
    const prev = state[k];
    state[k] = t; // marcar antes de enviar: llamadas concurrentes no duplican
    save(state);
    try {
      await send(`${severityEmoji(kind)} ${redact(text)}`);
    } catch (e) {
      // el envío falló: se deshace la marca para reintentar en la siguiente llamada
      if (prev === undefined) delete state[k]; else state[k] = prev;
      save(state);
      log(`[alerts] fallo al enviar ${kind}/${key}: ${redact(e?.message ?? e)}`);
    }
  }

  // Rearma kind+key, también todas sus variantes 🔴 (una por texto).
  function clear(kind, key) {
    const base = id(kind, key);
    let changed = false;
    for (const k of Object.keys(state)) {
      if (k === base || k.startsWith(`${base}|`)) { delete state[k]; changed = true; }
    }
    if (changed) save(state);
  }

  return { alert, clear };
}
