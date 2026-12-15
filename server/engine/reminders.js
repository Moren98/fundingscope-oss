// Recordatorios del operador: salen en la pantalla Estado de la mini app y, al vencer, por Telegram (una vez; posponer rearma el aviso).
// Se guardan en settings ('reminders'): marcar «hecho» sobrevive a los reinicios y un recordatorio nuevo en DEFAULT_REMINDERS aparece solo.
const SETTING = 'reminders';
const DAY_MS = 864e5;
// Vacío por defecto: cada operador añade los suyos ({ id, title, body, dueTs con Date.UTC(...) }).
export const DEFAULT_REMINDERS = [];

export function createReminders({ store, alert, now = Date.now, defaults = DEFAULT_REMINDERS, log = () => {} }) {
  const load = () => {
    const saved = store.getSetting(SETTING, {}) ?? {};
    for (const d of defaults) saved[d.id] ??= { dueTs: d.dueTs, doneTs: null, notifiedTs: null };
    return saved;
  };
  const save = (state) => store.setSetting(SETTING, state);
  const textOf = (id) => defaults.find((d) => d.id === id);

  function list() {
    const state = load();
    const t = now();
    return defaults
      .filter((d) => !state[d.id].doneTs)
      .map((d) => ({ id: d.id, title: d.title, body: d.body, dueTs: state[d.id].dueTs, due: t >= state[d.id].dueTs }))
      .sort((a, b) => a.dueTs - b.dueTs);
  }

  async function tick() {
    const state = load();
    const t = now();
    for (const d of defaults) {
      const r = state[d.id];
      if (r.doneTs || r.notifiedTs || t < r.dueTs) continue;
      try {
        await alert('reminder', d.id, `⏰ Recordatorio: ${textOf(d.id).title}. Lo tienes en la pantalla Estado de la mini app.`);
        r.notifiedTs = t;
        save(state);
      } catch (e) {
        log(`[reminders] ${d.id}: ${e?.message ?? e}`);
      }
    }
  }

  function change(id, fn) {
    const state = load();
    if (!state[id] || !textOf(id)) return false;
    fn(state[id]);
    save(state);
    return true;
  }

  return {
    list,
    tick,
    done: (id) => change(id, (r) => { r.doneTs = now(); }),
    snooze: (id) => change(id, (r) => { r.dueTs = now() + DAY_MS; r.notifiedTs = null; }),
  };
}
