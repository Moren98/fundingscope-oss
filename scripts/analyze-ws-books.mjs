// SOLO LECTURA: streaming JSONL -> JSON de movimientos, reversiones y escenarios de bandas.
// node scripts/analyze-ws-books.mjs --input capture/ws-candidatos.jsonl --out capture/ws-informe.json
import { createReadStream } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createWsResearch } from '../server/engine/ws-research.js';

export async function main(args = process.argv.slice(2)) {
  const opts = new Map();
  const keys = ['--input', '--session', '--out', '--half-bps', '--latencies-ms', '--window-hours', '--warmup-hours', '--validation-hours', '--risex-fee-bps', '--txflow-fee-bps'];
  for (let i = 0; i < args.length; i += 2) {
    if (!keys.includes(args[i]) || !args[i + 1] || opts.has(args[i])) throw new Error(`Opciones: ${keys.join(', ')}`);
    opts.set(args[i], args[i + 1]);
  }
  if (opts.has('--input') === opts.has('--session')) throw new Error('Elegir --input ARCHIVO o --session DIRECTORIO');
  let files, session = null;
  if (opts.has('--session')) {
    const dir = resolve(opts.get('--session'));
    session = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));
    if (!Array.isArray(session.segments) || !session.segments.length) throw new Error('No hay segmentos cerrados para analizar');
    files = session.segments.map((s) => {
      if (!s.complete || !/^part-\d{6}\.jsonl$/.test(s.file)) throw new Error('Segmento inválido en la sesión');
      return join(dir, s.file);
    });
  } else files = opts.get('--input').split(',').map((s) => s.trim());
  const list = (key, fallback) => opts.has(key) ? opts.get(key).split(',').map(Number) : fallback;
  const research = createWsResearch({ halfBps: list('--half-bps', [3, 6, 9, 12]), latenciesMs: list('--latencies-ms', [0, 500, 1500]),
    windowMs: Number(opts.get('--window-hours') ?? 12) * 3600_000, warmupMs: Number(opts.get('--warmup-hours') ?? 6) * 3600_000,
    validationAfterMs: Number(opts.get('--validation-hours') ?? 24) * 3600_000,
    feesBps: { risex: Number(opts.get('--risex-fee-bps') ?? 3), txflow: Number(opts.get('--txflow-fee-bps') ?? 4.275) } });
  for (const file of files) {
    const input = createReadStream(file, { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    try {
      for await (const line of lines) {
        lineNumber++;
        if (!line.trim()) continue;
        try { research.ingest(JSON.parse(line.replace(/^\uFEFF/, ''))); }
        catch (e) { throw new Error(`${file}, línea ${lineNumber}: ${e.message}`); }
      }
    } finally { lines.close(); input.destroy(); }
  }
  const report = research.report();
  report.inputs = files;
  if (session) report.session = { state: session.state, reason: session.reason, provisional: session.state !== 'finished', activeExcluded: session.active ?? null };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.has('--out')) await writeFile(opts.get('--out'), json, { flag: 'wx' });
  else process.stdout.write(json);
  if (!report.quality.complete || !report.quality.footerMatches || report.quality.invalidRows || report.quality.dropped || report.quality.sequenceGaps) process.exitCode = 1;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
