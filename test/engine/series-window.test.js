import test from 'node:test';
import assert from 'node:assert/strict';
import { createSeriesWindow } from '../../server/engine/strategies/series-window.js';
import { buildView, viewFromWindow } from '../../server/engine/strategies/spread-arb.js';

const HOUR = 3600e3;
const WINDOW = 24 * HOUR;
const COLS = ['buyRisexPct', 'sellRisexPct'];
const PS = [0, 0.5, 1, 5, 10, 25, 50, 75, 90, 95, 99, 99.5, 100];

// PRNG determinista
function rng(seed) {
  let x = seed >>> 0;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
}

// Todo lo que expone la vista: cifras, umbrales por percentil, suficiencia, histogramas y mini serie
function expose(view) {
  const out = { at: view.at, n: view.n, spanMs: view.spanMs };
  for (const name of ['buy', 'sell']) {
    out[name] = PS.map((p) => view.threshold(name, p));
    out[`hist_${name}`] = view.histogram(name);
  }
  out.enough = [1, 6, 12, 24, 30].map((h) => view.enough(h));
  out.spark = view.spark();
  return out;
}

// Simula la tabla `spreads`: filas con huecos y valores repetidos (redondeados a 2 decimales)
function makeDb(seed, { hours = 40, gaps = [[10, 11.5], [30.2, 30.6]] } = {}) {
  const rand = rng(seed);
  const rows = [];
  const t0 = 1_800_000_000_000;
  for (let t = t0; t < t0 + hours * HOUR; t += 1000 + Math.floor(rand() * 4000)) {
    if (gaps.some(([a, b]) => t >= t0 + a * HOUR && t < t0 + b * HOUR)) continue;
    rows.push({ ts: t, buyRisexPct: Math.round((rand() - 0.55) * 40) / 100 + 0, sellRisexPct: Math.round((rand() - 0.45) * 40) / 100 + 0 });
  }
  return { rows, t0, upTo: Infinity };
}
// búsqueda binaria sobre las filas (ordenadas por ts): primer índice con ts >= x
const lowerBound = (rows, x) => { let lo = 0; let hi = rows.length; while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m].ts < x) lo = m + 1; else hi = m; } return lo; };
const between = (db, from, inclusive) => db.rows.slice(lowerBound(db.rows, inclusive ? from : from + 1), lowerBound(db.rows, db.upTo + 1));
const loadAll = (db) => (from) => between(db, from, true);
const loadAfter = (db) => (ts) => between(db, ts, false);
const newWin = () => createSeriesWindow({ windowMs: WINDOW, columns: COLS, fullEveryMs: 10 * WINDOW });

test('la vista incremental es idéntica a reconstruir con la consulta completa, refresco tras refresco', () => {
  const db = makeDb(7);
  const win = newWin();
  const modes = { full: 0, incremental: 0 };
  // de 5 h a 40 h de historia, un refresco cada 30 s o 5 min (entran y salen filas en bloques de distinto tamaño)
  let i = 0;
  for (let t = db.t0 + 5 * HOUR; t < db.t0 + 40 * HOUR; t += (Math.floor(t / 1000) % 7 === 0 ? 5 * 60e3 : 30e3)) {
    db.upTo = t;
    modes[win.refresh(t, loadAll(db), loadAfter(db))]++;
    if (++i % 5 !== 0) continue; // la reconstrucción completa de referencia es cara: se compara cada 5 refrescos
    const full = buildView(loadAll(db)(t - WINDOW), t);
    assert.deepEqual(expose(viewFromWindow(win, t)), expose(full), `t=${t - db.t0}`);
  }
  assert.equal(modes.full, 1); // solo la carga inicial: todo lo demás fue incremental
  assert.ok(modes.incremental > 100);
});

test('la ventana cubre filas que entran y salen: n, extremos y orden coinciden con la consulta', () => {
  const db = makeDb(11, { hours: 60, gaps: [] });
  const win = newWin();
  for (let t = db.t0 + 2 * HOUR; t < db.t0 + 60 * HOUR; t += 61 * 60e3) {
    db.upTo = t;
    win.refresh(t, loadAll(db), loadAfter(db));
    const rows = loadAll(db)(t - WINDOW);
    assert.equal(win.n, rows.length);
    assert.equal(win.firstTs(), rows[0].ts);
    for (const [c, name] of COLS.entries()) {
      assert.deepEqual([...win.sortedCol(c)], rows.map((r) => r[name]).sort((a, b) => a - b));
    }
  }
});

test('un refresco que detecta algo raro reconstruye entero y sigue dando lo mismo', () => {
  const db = makeDb(3, { hours: 30 });
  const t1 = db.t0 + 26 * HOUR;
  const check = (win, t) => assert.deepEqual(expose(viewFromWindow(win, t)), expose(buildView(loadAll(db)(t - WINDOW), t)));
  const fresh = () => {
    const win = newWin();
    db.upTo = t1;
    assert.equal(win.refresh(t1, loadAll(db), loadAfter(db)), 'full');
    return win;
  };
  // reloj hacia atrás
  let win = fresh();
  db.upTo = t1 - 10 * 60e3;
  assert.equal(win.refresh(t1 - 10 * 60e3, loadAll(db), loadAfter(db)), 'full');
  check(win, t1 - 10 * 60e3);
  // hueco mayor que la ventana: todo lo cargado ya salió
  win = fresh();
  db.upTo = Infinity;
  const far = t1 + WINDOW + HOUR;
  assert.equal(win.refresh(far, loadAll(db), loadAfter(db)), 'full');
  check(win, far);
  // filas nuevas no posteriores a la última (un almacén que devuelve de más)
  win = fresh();
  db.upTo = t1 + 60e3;
  assert.equal(win.refresh(t1 + 60e3, loadAll(db), (ts) => loadAll(db)(ts - 5 * 60e3)), 'full');
  check(win, t1 + 60e3);
  // filas nuevas desordenadas
  win = fresh();
  db.upTo = t1 + 60e3;
  assert.equal(win.refresh(t1 + 60e3, loadAll(db), (ts) => loadAfter(db)(ts).reverse().concat([{ ts: ts + 1, buyRisexPct: 0.1, sellRisexPct: 0.1 }]).slice(0, 5)), 'full');
  check(win, t1 + 60e3);
});

test('valores no finitos o -0 pasan a reconstrucción completa y coinciden con buildView', () => {
  const db = makeDb(5, { hours: 28, gaps: [] });
  // NULL en la base (-> 0 al pasar a Float64Array) y un -0
  db.rows[100].buyRisexPct = null;
  db.rows[8000].sellRisexPct = -0; // ~8 h: sigue dentro de la ventana todo el bucle
  const win = newWin();
  for (let t = db.t0 + 26 * HOUR; t < db.t0 + 28 * HOUR; t += 10 * 60e3) {
    db.upTo = t;
    assert.equal(win.refresh(t, loadAll(db), loadAfter(db)), 'full'); // el -0 sigue dentro de la ventana: siempre completo (nunca arriesga)
    assert.deepEqual(expose(viewFromWindow(win, t)), expose(buildView(loadAll(db)(t - WINDOW), t)));
  }
  // un NaN en una fila nueva
  const db2 = makeDb(5, { hours: 28, gaps: [] });
  const w2 = newWin();
  db2.upTo = db2.t0 + 26 * HOUR;
  w2.refresh(db2.upTo, loadAll(db2), loadAfter(db2));
  db2.rows.find((r) => r.ts > db2.upTo + 30e3).buyRisexPct = NaN;
  db2.upTo += 60e3;
  assert.equal(w2.refresh(db2.upTo, loadAll(db2), loadAfter(db2)), 'full');
  assert.deepEqual(expose(viewFromWindow(w2, db2.upTo)), expose(buildView(loadAll(db2)(db2.upTo - WINDOW), db2.upTo)));
});

test('cada fullEveryMs se reconstruye entera (una fila insertada tarde con un ts viejo no se pierde)', () => {
  const db = makeDb(9, { hours: 30, gaps: [] });
  const win = createSeriesWindow({ windowMs: WINDOW, columns: COLS, fullEveryMs: HOUR });
  let t = db.t0 + 26 * HOUR;
  db.upTo = t;
  win.refresh(t, loadAll(db), loadAfter(db));
  // llega con retraso una fila con ts anterior a la última leída
  db.rows.push({ ts: t - 3 * 60e3 + 1, buyRisexPct: 9.99, sellRisexPct: -9.99 });
  db.rows.sort((a, b) => a.ts - b.ts);
  t += 30e3; db.upTo = t;
  assert.equal(win.refresh(t, loadAll(db), loadAfter(db)), 'incremental'); // no la ve: limitación conocida entre cargas completas
  t += HOUR; db.upTo = t;
  assert.equal(win.refresh(t, loadAll(db), loadAfter(db)), 'full');
  assert.deepEqual(expose(viewFromWindow(win, t)), expose(buildView(loadAll(db)(t - WINDOW), t)));
});

test('una vista ya entregada no cambia cuando la ventana avanza', () => {
  const db = makeDb(13, { hours: 30, gaps: [] });
  const win = newWin();
  let t = db.t0 + 26 * HOUR;
  db.upTo = t;
  win.refresh(t, loadAll(db), loadAfter(db));
  const view = viewFromWindow(win, t);
  const before = JSON.stringify(expose(view));
  t += 20 * 60e3; db.upTo = t;
  win.refresh(t, loadAll(db), loadAfter(db));
  assert.equal(JSON.stringify(expose(view)), before);
});

test('la mediana de centerNow (columna gap) sale igual por la ventana que por la consulta', () => {
  const rand = rng(21);
  const t0 = 1_800_000_000_000;
  const rows = [];
  for (let t = t0; t < t0 + 30 * HOUR; t += 1000 + Math.floor(rand() * 3000)) rows.push({ ts: t, gap: Math.round((rand() - 0.5) * 600) / 100 + 0 });
  const W = 12 * HOUR;
  const win = createSeriesWindow({ windowMs: W, columns: ['gap'], fullEveryMs: 100 * HOUR });
  const median = (rs) => { const s = Float64Array.from(rs.map((r) => r.gap)).sort(); return s.length ? s[s.length >> 1] : NaN; };
  for (let t = t0 + 4 * HOUR; t < t0 + 30 * HOUR; t += 5 * 60e3) {
    const all = (from) => rows.filter((r) => r.ts >= from && r.ts <= t);
    win.refresh(t, all, (ts) => rows.filter((r) => r.ts > ts && r.ts <= t));
    const n = win.n;
    assert.equal(n ? win.sortedCol(0)[n >> 1] : NaN, median(all(t - W)));
  }
});
