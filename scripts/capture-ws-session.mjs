// Public-data supervisor: bounded disk, hourly segments, status and cooperative stop.
import { mkdir, open, writeFile, rename, stat, statfs } from 'node:fs/promises';
import { createWriteStream, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function stopReason({ now, deadline, bytes, maxBytes, freeBytes, minFreeBytes, stopRequested }) {
  if (stopRequested) return 'requested';
  if (bytes >= maxBytes) return 'disk_budget';
  if (freeBytes < minFreeBytes) return 'low_disk';
  if (now >= deadline) return 'duration';
  return null;
}

export async function readCaptureFooter(path) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 65536));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    const last = buffer.toString('utf8').trimEnd().split('\n').at(-1);
    const row = JSON.parse(last);
    if (row.type !== 'end' || !Number.isSafeInteger(row.rows) || row.rows <= 0 || row.dropped !== 0) throw new Error('Capture incomplete, empty or dropped writes');
    return row;
  } finally { await file.close(); }
}

export async function main(args = process.argv.slice(2)) {
  const opts = new Map();
  for (let i = 0; i < args.length; i += 2) {
    if (!['--dir', '--hours', '--segment-seconds', '--max-gb', '--min-free-gb', '--assets', '--usd', '--depth'].includes(args[i]) || !args[i + 1] || opts.has(args[i])) throw new Error('Invalid session option');
    opts.set(args[i], args[i + 1]);
  }
  if (!opts.has('--dir')) throw new Error('Required: --dir NEW_DIRECTORY');
  const hours = Number(opts.get('--hours') ?? 48), segmentSeconds = Number(opts.get('--segment-seconds') ?? 3600);
  const maxBytes = Number(opts.get('--max-gb') ?? 16) * 1024 ** 3, minFreeBytes = Number(opts.get('--min-free-gb') ?? 10) * 1024 ** 3;
  const usd = Number(opts.get('--usd') ?? 8000), depth = Number(opts.get('--depth') ?? 20);
  if (![hours, segmentSeconds, maxBytes, minFreeBytes, usd].every((n) => Number.isFinite(n) && n > 0) || hours > 168 || segmentSeconds > 3600 || !Number.isInteger(depth) || depth < 1 || depth > 1000) throw new Error('Invalid session limits (max 168 h, segments <= 3600 s)');
  const assets = [...new Set((opts.get('--assets') ?? 'XAU,SOL,XRP,BNB,ZEC,HYPE,SPY,QQQ,MU,BTC,ETH').split(',').map((a) => a.trim().toUpperCase()).filter(Boolean))];
  if (!assets.length || assets.some((a) => !/^[A-Z0-9_-]+$/.test(a))) throw new Error('Invalid assets');
  const dir = resolve(opts.get('--dir'));
  await mkdir(dir); // exclusive new directory: never resume/overwrite another process's session
  const startedAt = Date.now(), deadline = startedAt + hours * 3600_000;
  const status = { version: 1, pid: process.pid, startedAt, deadline, state: 'starting', reason: null,
    assets, usd, depth, maxBytes, minFreeBytes, bytes: 0, segments: [], active: null };
  const statusPath = join(dir, 'session.json'), stopPath = join(dir, 'STOP');
  const childStopPath = join(dir, 'STOP-CHILD');
  const save = async () => {
    status.updatedAt = Date.now();
    await writeFile(join(dir, 'session.tmp'), `${JSON.stringify(status, null, 2)}\n`);
    await rename(join(dir, 'session.tmp'), statusPath);
  };
  let requested = false, active = null, stoppingAt = null, forced = false, reason = null;
  const requestStop = () => { requested = true; };
  process.once('SIGINT', requestStop); process.once('SIGTERM', requestStop);
  const log = createWriteStream(join(dir, 'capture.log'), { flags: 'wx' });
  const logDone = finished(log); logDone.catch(() => {});
  log.on('error', () => { requested = true; });
  const free = async () => { const fs = await statfs(dir); return fs.bavail * fs.bsize; };
  const sizeOf = async (path) => { try { return (await stat(path)).size; } catch (e) { if (e.code === 'ENOENT') return 0; throw e; } };
  try {
    await save();
    while (!reason) {
      status.bytes = status.segments.reduce((sum, s) => sum + s.bytes, 0) + await sizeOf(join(dir, 'capture.log'));
      reason = stopReason({ now: Date.now(), deadline, bytes: status.bytes, maxBytes, freeBytes: await free(), minFreeBytes, stopRequested: requested || existsSync(stopPath) });
      if (reason) break;
      const name = `part-${String(status.segments.length + 1).padStart(6, '0')}.jsonl`;
      const output = join(dir, name);
      const duration = Math.min(segmentSeconds, (deadline - Date.now()) / 1000);
      if (duration <= 0) { reason = 'duration'; break; }
      status.active = name; status.state = 'recording';
      await save();
      active = spawn(process.execPath, [fileURLToPath(new URL('./capture-ws-books.mjs', import.meta.url)),
        '--assets', assets.join(','), '--seconds', String(duration), '--out', output, '--usd', String(usd), '--depth', String(depth), '--stop-file', childStopPath],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      active.stderr.pipe(log, { end: false });
      let ended = false, exitCode = null, spawnError = null;
      const childDone = new Promise((res) => {
        active.once('error', (e) => { spawnError = e; });
        active.once('close', (code) => { ended = true; exitCode = code; res(); });
      });
      while (!ended) {
        status.bytes = status.segments.reduce((sum, s) => sum + s.bytes, 0) + await sizeOf(output) + await sizeOf(join(dir, 'capture.log'));
        const limit = stopReason({ now: Date.now(), deadline, bytes: status.bytes, maxBytes, freeBytes: await free(), minFreeBytes, stopRequested: requested || existsSync(stopPath) });
        if (limit && !stoppingAt) {
          reason = limit; stoppingAt = Date.now(); status.state = 'stopping'; status.reason = reason;
          await writeFile(childStopPath, 'stop\n', { flag: 'wx' });
        }
        if (stoppingAt && Date.now() - stoppingAt > 30_000) { forced = true; active.kill(); }
        await save();
        // Short cooperative wait also lets a finished child wake us immediately.
        let timer;
        await Promise.race([childDone, new Promise((res) => { timer = setTimeout(res, 2000); })]);
        clearTimeout(timer);
      }
      active = null;
      if (spawnError) throw spawnError;
      const footer = await readCaptureFooter(output);
      const bytes = await sizeOf(output);
      status.segments.push({ file: name, bytes, rows: footer.rows, endedAt: footer.endedAt, complete: true });
      status.active = null;
      if (forced || exitCode !== 0) throw new Error(`Capture process exited ${exitCode}; forced=${forced}`);
      await save();
    }
    status.state = 'finished'; status.reason = reason;
  } catch (e) {
    status.state = 'failed'; status.reason = 'error'; status.error = e.message;
    if (active) {
      // Prevent a child outliving a failed supervisor; preserve an honest incomplete segment on forced shutdown.
      try { await writeFile(childStopPath, 'stop\n'); } catch { /* disk may be full */ }
      const child = active;
      let timeout;
      await Promise.race([new Promise((res) => child.once('close', res)), new Promise((res) => { timeout = setTimeout(() => { child.kill(); res(); }, 30_000); })]);
      clearTimeout(timeout);
    }
    process.exitCode = 1;
  } finally {
    status.finishedAt = Date.now();
    status.bytes = status.segments.reduce((sum, s) => sum + s.bytes, 0) + await sizeOf(join(dir, 'capture.log')) + (status.active ? await sizeOf(join(dir, status.active)) : 0);
    await save();
    process.removeListener('SIGINT', requestStop); process.removeListener('SIGTERM', requestStop);
    log.end(); await logDone;
  }
  console.log(JSON.stringify(status));
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
