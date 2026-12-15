// Ventana deslizante en memoria de una serie temporal ({ ts, ...columnas numéricas }) con cada columna también ORDENADA, para
// percentiles y medianas sin releer ni reordenar toda la historia en cada refresco.
//   - La primera vez (o ante cualquier cosa rara) se carga entera con `loadAll(desdeTs)`: lo mismo que antes se hacía cada vez.
//   - Después, cada refresco pide solo las filas posteriores a la última (`loadAfter(ts)`), descarta las que salen de la ventana
//     y las dos puntas se funden con el vector ordenado en UNA pasada lineal (sin sort, sin consulta de 24 h).
//   - El resultado es el mismo que reconstruir con `loadAll`: los valores se convierten con Number() igual que al volcarlos a un
//     Float64Array, y el orden es el numérico de Float64Array.sort().
// Se reconstruye entera (en vez de arriesgar) si: la ventana está vacía, el reloj va hacia atrás, el hueco desde el último refresco
// supera la ventana, llegan filas desordenadas o no posteriores a la última, hay un valor no finito o un -0 (su orden en sort() es
// especial), un borrado no encuentra su valor en el vector ordenado, o pasó `fullEveryMs` desde la última carga completa (una fila
// insertada con retraso con un ts viejo no se vería nunca de otro modo).

const HOUR_MS = 3600 * 1000;

class Anomaly extends Error {}

const clean = (v) => Number.isFinite(v) && !(v === 0 && 1 / v < 0);

// Funde `old` (ordenado, n elementos) quitando `removed` y metiendo `added` (ambos ordenados) en `out`. Devuelve la nueva longitud.
function mergeSorted(old, n, removed, added, out) {
  let i = 0;
  let r = 0;
  let a = 0;
  let o = 0;
  while (i < n) {
    const v = old[i];
    if (r < removed.length) {
      if (removed[r] === v) { i++; r++; continue; }
      if (removed[r] < v) throw new Anomaly('borrado sin valor');
    }
    while (a < added.length && added[a] < v) out[o++] = added[a++];
    out[o++] = v;
    i++;
  }
  if (r < removed.length) throw new Anomaly('borrado sin valor');
  while (a < added.length) out[o++] = added[a++];
  return o;
}

/**
 * @param {{ windowMs: number, columns: string[], fullEveryMs?: number }} o
 * @returns ventana con refresh(t, loadAll, loadAfter) -> 'full' | 'incremental', más lectores (n, firstTs, sorted, snapshot).
 */
export function createSeriesWindow({ windowMs, columns, fullEveryMs = HOUR_MS }) {
  const k = columns.length;
  let cap = 0;
  let n = 0;
  let ts = new Float64Array(0);
  let cols = columns.map(() => new Float64Array(0));
  let sorted = columns.map(() => new Float64Array(0));
  let spare = columns.map(() => new Float64Array(0));
  let lastTs = null; // el ts más alto cargado (aunque ya haya salido de la ventana)
  let lastAt = -Infinity;
  let lastFullAt = -Infinity;
  let poisoned = false; // hay valores que no se pueden tratar de forma incremental: siempre completo

  const alloc = (c) => {
    cap = c;
    const grow = (a) => { const b = new Float64Array(c); b.set(a.subarray(0, n)); return b; };
    ts = grow(ts);
    cols = cols.map(grow);
    sorted = sorted.map(grow);
    spare = spare.map(() => new Float64Array(c));
  };

  function load(rows, t) {
    const m = rows.length;
    n = 0;
    alloc(Math.max(1024, Math.ceil(m * 1.1) + 64));
    poisoned = false;
    for (let i = 0; i < m; i++) {
      ts[i] = rows[i].ts;
      for (let c = 0; c < k; c++) {
        const v = Number(rows[i][columns[c]]);
        cols[c][i] = v;
        if (!clean(v)) poisoned = true;
      }
    }
    n = m;
    for (let c = 0; c < k; c++) { sorted[c].set(cols[c].subarray(0, m)); sorted[c].subarray(0, m).sort(); }
    lastTs = m ? ts[m - 1] : null;
    lastAt = t;
    lastFullAt = t;
  }

  function incremental(t, loadAfter) {
    const cutoff = t - windowMs;
    let drop = 0;
    while (drop < n && ts[drop] < cutoff) drop++;
    const rows = loadAfter(lastTs);
    const m = rows.length;
    // validar todo ANTES de tocar nada
    let prev = lastTs;
    const newCols = columns.map(() => new Float64Array(m));
    const newTs = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const row = rows[i];
      if (!(row.ts > prev)) throw new Anomaly('fila no posterior');
      prev = row.ts;
      newTs[i] = row.ts;
      for (let c = 0; c < k; c++) {
        const v = Number(row[columns[c]]);
        if (!clean(v)) throw new Anomaly('valor no tratable');
        newCols[c][i] = v;
      }
    }
    const nOut = n - drop + m;
    const merged = [];
    for (let c = 0; c < k; c++) {
      const removed = cols[c].slice(0, drop).sort();
      const added = newCols[c].slice().sort();
      const out = nOut > cap ? new Float64Array(Math.ceil(nOut * 1.25) + 64) : spare[c];
      const len = mergeSorted(sorted[c], n, removed, added, out);
      if (len !== nOut) throw new Anomaly('longitud');
      merged.push(out);
    }
    // todo bien: se confirma
    if (nOut > cap) alloc(Math.ceil(nOut * 1.25) + 64);
    for (let c = 0; c < k; c++) {
      cols[c].copyWithin(0, drop, n);
      cols[c].set(newCols[c], n - drop);
      spare[c] = sorted[c]; // el vector fundido pasa a ser el ordenado; el viejo, el de reserva
      sorted[c] = merged[c];
    }
    ts.copyWithin(0, drop, n);
    ts.set(newTs, n - drop);
    n = nOut;
    if (m) lastTs = newTs[m - 1];
    lastAt = t;
  }

  return {
    /** Pone al día la ventana a la hora `t`. loadAll(desdeTs) = filas con ts >= desdeTs; loadAfter(ts) = filas con ts > ts. */
    refresh(t, loadAll, loadAfter) {
      const mustRebuild = poisoned || lastTs === null || t < lastAt || t - lastAt > windowMs || t - lastFullAt >= fullEveryMs;
      if (!mustRebuild) {
        try {
          incremental(t, loadAfter);
          return 'incremental';
        } catch (e) {
          if (!(e instanceof Anomaly)) throw e;
          // algo raro: se reconstruye entera
        }
      }
      load(loadAll(t - windowMs), t);
      return 'full';
    },
    get n() { return n; },
    firstTs: () => (n ? ts[0] : null),
    /** Vector ordenado de la columna c (n elementos), EN VIVO: úsese antes del siguiente refresco. */
    sortedCol: (c) => sorted[c].subarray(0, n),
    /** Copia independiente de la ventana (los refrescos siguientes no la tocan). */
    snapshot: () => ({
      n, ts: ts.slice(0, n), cols: cols.map((a) => a.slice(0, n)), sorted: sorted.map((a) => a.slice(0, n)),
    }),
  };
}
