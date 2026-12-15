// Recordatorios del operador: salen en la pantalla Estado de la mini app y, al vencer, por Telegram (una vez; posponer rearma el aviso).
// Se guardan en settings ('reminders'): marcar «hecho» sobrevive a los reinicios y un recordatorio nuevo en DEFAULT_REMINDERS aparece solo.
const SETTING = 'reminders';
const DAY_MS = 864e5;
const SSH = 'ssh root@<tu-vps>';

export const DEFAULT_REMINDERS = [
  {
    id: 'informes-bandas',
    title: 'Lanza los dos informes y pásaselos a Claude',
    body: `Desde PowerShell, en la carpeta del repo:\n\ncmd /c "${SSH} bash -s < scripts\\scout-report-vps.sh > diag-scout.log 2>&1"\ncmd /c "${SSH} bash -s < scripts\\diagnose-vps-detalle.sh > diag2.log 2>&1"\n\nCon eso se decide qué pares activar, si la ejecución real cuadra con la simulación y si se sube el tamaño.`,
    dueTs: Date.UTC(2026, 10, 11, 8),
  },
  {
    id: 'grabacion-libros',
    title: 'Baja la grabación de libros y pásasela a Claude',
    body: `Desde PowerShell, en la carpeta del repo:\n\ncmd /c "${SSH} bash -s < scripts\\export-record-vps.sh > capture\\record-books.csv.gz"\n\nCon eso se comprueba si SOL, XRP, NEAR y ENA dan el volumen y el coste que salen en las velas, antes de operarlos. La grabación se borra a los 14 días.`,
    dueTs: Date.UTC(2026, 10, 14, 8),
  },
  {
    id: 'revision-remate-xau',
    title: 'Revisa con Claude el remate a taker, el coste por ciclo y los tamaños',
    body: 'Dile a Claude: «revisa cómo va el remate a taker de XAU y XRP» (él consulta el VPS por SSH, solo lectura).\n\nSe decide con 3-4 días de datos desde el 16-nov:\n• bandMaxCostBps de XAU: sigue en 0 o sube a 2 como mucho (cada pb por ciclo de 4 XAU ≈ 1,55 USD; 2 pb ≈ 50 USD por millón de volumen).\n• Tamaño de XAU: de 4 a 5 solo si hay 5-10 ciclos con coste real ≤ 1 pb por ciclo (el tope de 20k por pata deja ~5,1 XAU).\n• XRP: con ±6 pb el paper pierde ~5 pb por ciclo; pasarlo a ±8/±10 cuando cierre el ciclo abierto, o pararlo. No subir tamaño.\n\nBusca en el log «se remata a taker» para ver cuántas veces ha saltado.',
    dueTs: Date.UTC(2026, 10, 20, 8),
  },
  {
    id: 'revision-ciclos-5dic',
    title: 'Revisa con Claude los ciclos desde el arreglo del polvo',
    body: 'Dile a Claude: «revisa cómo van los ciclos desde el 3-dic» (él consulta el VPS por SSH, solo lectura).\n\nDesde el 3-dic 20:41 UTC: XAU ±6 maker con bandMaxCostBps 4 (antes 2) y la vuelta tras cada cierre otra vez activa; XAG ±8 maker reactivado.\n\nSe mira:\n• Ciclos y vueltas de XAU por día (antes ~0,4) y su coste real por volumen, con el funding.\n• Cuántas veces sale «se remata a taker» en el log y cuánto costó.\n• Si XAG llega a abrir (su libro de TxFlow suele ser más ancho que el filtro de 3,7 pb).\n\nSe decide: si bandMaxCostBps 4 compensa, si XAG sigue y si se sube el tamaño de XAU.',
    dueTs: Date.UTC(2026, 11, 5, 8),
  },
  {
    id: 'token-github',
    title: 'Renueva el token de GitHub del VPS',
    body: 'Caduca sobre el 1 de febrero de 2027. Sin él, deploy/update.sh deja de poder traer código. Pasos en deploy/DEPLOY.md, «Despliegue por git».',
    dueTs: Date.UTC(2027, 0, 20, 8),
  },
];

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
