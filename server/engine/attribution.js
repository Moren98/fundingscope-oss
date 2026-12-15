// Position attribution: actual venue position = bot-owned + manual + external (everything else).
// External exposure is never closed automatically: a change in it alerts and pauses the asset.
const EPS = 1e-9;

export const stepFor = (meta, venue, asset) => {
  const m = meta?.[venue];
  const step = m?.step ?? (m?.szDecimals != null ? 10 ** -m.szDecimals : null);
  if (!(step > 0)) throw new Error(`sin metadatos de step para ${asset} en ${venue}`);
  return step;
};

export function attribute({ actual, store, venue, asset }) {
  const bot = store.ownedQty(venue, asset, 'bot:*');
  const manual = store.ownedQty(venue, asset, 'manual');
  const external = (actual.get(asset) ?? 0) - bot - manual;
  return { bot, manual, external };
}

// Only assets "in use" (bot/manual-app qty on any venue, or an open op) are watched; the rest of the
// account belongs to the operator. Baselines are captured on entry and cleared on exit.
// Race guard: the positions are read without the executor's lock, so an asset is skipped for this run when its fill
// watermark (store.fillSeq) moved, an op was open before or after the read, or `busy(asset)` (the executor is working
// on it) held before or after. A racy read never sets a baseline nor raises an external change.
// The state "before" the read, for the race guard. The watchdog takes it at the start of its tick, BEFORE reading the
// accounts, so that reconcile can reuse that same account snapshot (the read still falls inside the guarded window).
export function reconcileBefore({ store, assets, busy = () => false, now = Date.now }) {
  const list = assets.common();
  return {
    at: now(), list,
    open: new Set(store.openOps().map((o) => o.asset)),
    seq: new Map(list.map((a) => [a, store.fillSeq(a)])),
    busy: new Set(list.filter((a) => busy(a))),
  };
}

export async function reconcile({ venues, store, assets, alert, busy = () => false, before = null }) {
  before ??= reconcileBefore({ store, assets, busy });
  const { list } = before;
  const openAssets = () => new Set(store.openOps().map((o) => o.asset));
  const out = [];
  const names = Object.keys(venues);
  // a snapshot whose request left after `before` is as good as a new read (one request per venue per watchdog tick)
  const settled = await Promise.allSettled(names.map((n) => venues[n].positions({ notBefore: before.at })));
  const afterOpen = openAssets();
  const racy = (a) => before.open.has(a) || afterOpen.has(a) || before.busy.has(a) || busy(a) || store.fillSeq(a) !== before.seq.get(a);
  const actuals = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') { actuals[names[i]] = r.value; return; }
    alert('venue_error', `${names[i]}:positions`,
      `No se pudieron leer las posiciones de ${names[i]}: ${r.reason?.message ?? r.reason}. Se omite en esta pasada.`);
  });
  for (const asset of list) {
    if (racy(asset)) continue; // fills in flight: external would look wrong momentarily
    if (store.owners(asset).length === 0) { // not in use: forget baselines so the next entry re-captures them
      for (const venue of names) if (store.baseline(venue, asset) != null) store.clearBaseline(venue, asset);
      continue;
    }
    const meta = assets.get(asset);
    for (const venue of names) {
      if (!actuals[venue]) continue;
      const { external } = attribute({ actual: actuals[venue], store, venue, asset });
      const baseline = store.baseline(venue, asset);
      if (baseline == null) { store.setBaseline(venue, asset, external); continue; }
      const step = stepFor(meta, venue, asset);
      if (Math.abs(external - baseline) < step - EPS) continue;
      out.push({ asset, venue, kind: 'external_changed', baseline, external });
      if (!store.pausedAssets().has(asset)) store.setPaused(asset, 'external_change');
      alert('external_change', `${venue}:${asset}`,
        `Posición externa en ${venue} para ${asset}: antes ${baseline}, ahora ${external}. Activo en pausa; no se envía ninguna orden.`);
    }
  }
  return out;
}

// Lo que la cuenta no puede cerrar de cada dueño: por venue, lo que queda para él (posición menos lo de los demás dueños) debe tener
// su signo y al menos su tamaño. Si no, rebaseline lo escondería como «externa» y sus cierres mandarían reduce_only que el venue
// rechaza una y otra vez (XAU, 24/25-nov-2026: contabilidad +4/-4 con la cuenta plana).
export async function ledgerGaps({ venues, store, registry, asset }) {
  const gaps = [];
  const meta = registry.get(asset);
  for (const [venue, v] of Object.entries(venues)) {
    const actual = (await v.positions()).get(asset) ?? 0;
    const step = stepFor(meta, venue, asset);
    for (const owner of store.owners(asset)) {
      const q = store.ownedQty(venue, asset, owner);
      if (Math.abs(q) < step / 2) continue;
      const left = actual - (store.ownedQty(venue, asset) - q);
      if (Math.sign(left) !== Math.sign(q) || Math.abs(left) < Math.abs(q) - step / 2) gaps.push(`${venue}: ${owner} cuenta ${q}, la cuenta tiene ${actual}`);
    }
  }
  return gaps;
}

// After an operator reviews and unpauses: accept the current external as the new baseline.
export async function rebaseline({ venues, store, asset }) {
  for (const [venue, v] of Object.entries(venues)) {
    const { external } = attribute({ actual: await v.positions(), store, venue, asset });
    store.setBaseline(venue, asset, external);
  }
}
