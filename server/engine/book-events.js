// One evaluation per asset at a time, with at most one pending rerun using the latest prices.
export function createBookEvents({ update, evaluate, log = () => {} }) {
  const running = new Map();
  const dirty = new Set();
  let stopped = false;
  function schedule(asset) {
    if (running.has(asset)) return;
    const run = Promise.resolve().then(async () => {
      while (!stopped && dirty.delete(asset)) {
        try { await evaluate(asset); } catch (e) { log(`[book-events] ${asset}: ${e.message}`); }
      }
    }).finally(() => {
      running.delete(asset);
      if (!stopped && dirty.has(asset)) schedule(asset);
    });
    running.set(asset, run);
  }
  function notify(asset) {
    if (stopped || !update(asset)) return;
    dirty.add(asset);
    schedule(asset);
  }
  return {
    notify,
    async stop() { stopped = true; dirty.clear(); await Promise.all([...running.values()]); },
  };
}
