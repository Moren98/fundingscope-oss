#!/usr/bin/env node
// Captura de solo lectura de los fills y pagos de funding REALES de TxFlow y RISEx, para construir los fixtures y los
// dobles estrictos con respuestas reales (no se inventa ninguna forma de respuesta).
//
//   node --env-file=/etc/fundingscope/secrets.env scripts/capture-fills.js
//   node scripts/capture-fills.js --txflow-account 0x... --risex-account 0x... [--out capture] [--limit 50]
//        [--risex-trades-path /v1/...] [--risex-funding-path /v1/...] [--txflow-type userFills] [--probe]
//
// Solo hace peticiones públicas de lectura: POST api.txflow.com/info y GET api.rise.trade (con la dirección de la cuenta).
// NO firma nada, NO usa claves privadas y no importa ninguna dependencia (se puede ejecutar con el Node del host).
// Lee únicamente FS_TXFLOW_ACCOUNT / FS_RISEX_ACCOUNT (direcciones públicas) del entorno. Escribe cada respuesta cruda en
// <out>/<nombre>.json y un resumen por pantalla. Los ficheros contienen tu dirección pública y tus operaciones (ningún
// secreto): revísalos antes de compartirlos. Sin --probe solo se prueban los tipos y rutas conocidos; con --probe se
// intentan además rutas candidatas (las que no existan darán 404/400, inofensivo).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TXFLOW = 'https://api.txflow.com';
const RISEX = 'https://api.rise.trade';
const TXFLOW_VERSION = '2026-08-16';
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1];
    if (v !== undefined && !v.startsWith('--')) { a[k] = v; i++; } else a[k] = true;
  }
  return a;
}
const args = parseArgs(process.argv.slice(2));
const out = typeof args.out === 'string' ? args.out : 'capture';
const limit = Number(args.limit ?? 50);
const txAccount = args['txflow-account'] ?? process.env.FS_TXFLOW_ACCOUNT;
const rxAccount = args['risex-account'] ?? process.env.FS_RISEX_ACCOUNT;
for (const [n, v] of [['TxFlow', txAccount], ['RISEx', rxAccount]]) {
  if (!ADDRESS_RE.test(String(v ?? ''))) {
    console.error(`Falta la dirección de la cuenta de ${n} (0x + 40 hex): --${n.toLowerCase()}-account o FS_${n.toUpperCase()}_ACCOUNT`);
    process.exit(2);
  }
}
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shape = (v, depth = 0) => {
  if (Array.isArray(v)) return `[${v.length}]${v.length && depth < 2 ? ` de ${shape(v[0], depth + 1)}` : ''}`;
  if (v && typeof v === 'object') return `{${Object.keys(v).slice(0, 24).join(', ')}}`;
  return typeof v;
};
const results = [];

async function attempt(name, fn) {
  let status = null;
  let body = null;
  let note = '';
  try {
    const res = await fn();
    status = res.status;
    const text = await res.text();
    try { body = JSON.parse(text); } catch { body = text.slice(0, 500); note = 'no es JSON'; }
  } catch (e) {
    note = `error de red: ${e.message}`;
  }
  const file = join(out, `${name}.json`);
  writeFileSync(file, JSON.stringify({ request: name, status, body }, null, 2));
  results.push({ name, status, shape: shape(body?.data ?? body), file, note });
  await sleep(300); // TxFlow limita las ráfagas
}

const txInfo = (body) => () => fetch(`${TXFLOW}/info`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_VERSION }, body: JSON.stringify(body),
});
const riseGet = (path, params) => () => fetch(`${RISEX}${path}?${new URLSearchParams(params)}`);

// ---- TxFlow (userFills solo devuelve los últimos 300: hay que sondear a menudo) ----
const txType = typeof args['txflow-type'] === 'string' ? args['txflow-type'] : 'userFills';
await attempt(`txflow-${txType}`, txInfo({ type: txType, user: txAccount }));
await attempt('txflow-userFunding', txInfo({ type: 'userFunding', user: txAccount, startTime: Date.now() - 7 * 86400e3 }));
if (args.probe) {
  await attempt('txflow-userFillsByTime', txInfo({ type: 'userFillsByTime', user: txAccount, startTime: Date.now() - 7 * 86400e3 }));
  await attempt('txflow-userFundingHistory', txInfo({ type: 'userFundingHistory', user: txAccount, startTime: Date.now() - 7 * 86400e3 }));
}

// ---- RISEx (timestamps en ns; sorted_by solo time / -time) ----
const rxTrades = typeof args['risex-trades-path'] === 'string' ? [args['risex-trades-path']] : ['/v1/account/trade-history', '/v1/trade-history'];
const rxFunding = typeof args['risex-funding-path'] === 'string' ? [args['risex-funding-path']] : ['/v1/account/funding-payments', '/v1/funding-payments'];
const candidates = args.probe ? [...rxTrades, ...rxFunding, '/v1/account/trades', '/v1/trades/history', '/v1/account/funding-history'] : [...rxTrades, ...rxFunding];
for (const path of [...new Set(candidates)]) {
  await attempt(`risex${path.replaceAll('/', '-')}`, riseGet(path, { account: rxAccount, sorted_by: '-time', limit: String(limit) }));
}

console.log(`\nCapturado en ${out}/ (ninguna petición firmada, ninguna clave usada)\n`);
for (const r of results) {
  console.log(`${String(r.status ?? '---').padEnd(4)} ${r.name}\n     forma: ${r.shape}${r.note ? `  (${r.note})` : ''}\n     fichero: ${r.file}`);
}
console.log('\nPásame los ficheros que den 200 (revisa antes que no haya nada que no quieras compartir). Los 404/400 indican rutas o tipos que no existen.');
