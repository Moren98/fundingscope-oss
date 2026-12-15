// Foto de la cuenta compartida entre lectores que la piden explícitamente. Por defecto toda lectura va al venue (el ejecutor
// mide con lecturas frescas); con opciones se reutiliza una foto ya tomada, o la que está en vuelo:
//   { notBefore: ts } — vale una foto cuya petición SALIÓ en ts o después (la reconciliación: la lectura queda dentro de su ventana)
//   { maxAgeMs: n }   — vale una foto de hace como mucho n ms (la mini app)
// Así el vigilante, que lee cuenta y posiciones en el mismo tick, hace una petición por venue en vez de dos.
export function createSnapshot(fetchState, now = Date.now) {
  let last = null; // { startedAt, at, data }
  let inflight = null; // { startedAt, promise }
  const usable = (startedAt, at, o) => (o.notBefore != null && startedAt >= o.notBefore) || (o.maxAgeMs > 0 && now() - at <= o.maxAgeMs);
  return function read(o = {}) {
    if (last && usable(last.startedAt, last.at, o)) return Promise.resolve(last.data);
    if (inflight && (o.notBefore != null ? inflight.startedAt >= o.notBefore : o.maxAgeMs > 0)) return inflight.promise;
    const startedAt = now();
    const promise = new Promise((resolve) => resolve(fetchState(o))).then((data) => {
      if (!last || startedAt >= last.startedAt) last = { startedAt, at: now(), data };
      return data;
    });
    const mine = { startedAt, promise };
    inflight = mine;
    const done = () => { if (inflight === mine) inflight = null; };
    promise.then(done, done);
    return promise;
  };
}
