#!/usr/bin/env node
// Captura de SOLO LECTURA para el carry de funding: (1) qué endpoint de /info de TxFlow devuelve los pagos de funding de la cuenta
// (userFundings), (2) cómo liquida cada venue (a qué hora, y con qué tipo/tamaño/precio), con datos reales. No firma nada, no
// usa claves; solo direcciones públicas. No inventa formas de respuesta: guarda lo que contesta cada venue.
//
//   node --env-file=/etc/fundingscope/secrets.env scripts/capture-funding.js [--out capture-funding] [--asset XAU] [--probe]
//
// Escribe <out>/*.json y un resumen. Pásame los ficheros que den 200 (revisa antes que no haya nada que no quieras compartir).
// Con --probe prueba además tipos candidatos documentados en otros venues de la familia (los que no existan darán 4xx, inofensivo).
// Para comparar el pago de funding con el saldo: apunta el saldo de la cuenta de cada venue justo antes y justo después de una hora
// en punto con la posición abierta; el script imprime los tipos vigentes y los próximos cobros para que lo puedas contrastar.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TXFLOW = 'https://api.txflow.com';
const RISEX = 'https://api.rise.trade';
const TXFLOW_VERSION = '2026-08-16';
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  if (!process.argv[i].startsWith('--')) continue;
  const v = process.argv[i + 1];
  if (v !== undefined && !v.startsWith('--')) { args[process.argv[i].slice(2)] = v; i++; } else args[process.argv[i].slice(2)] = true;
}
const out = typeof args.out === 'string' ? args.out : 'capture-funding';
const asset = String(args.asset ?? 'XAU').toUpperCase();
const txAccount = args['txflow-account'] ?? process.env.FS_TXFLOW_ACCOUNT;
const rxAccount = args['risex-account'] ?? process.env.FS_RISEX_ACCOUNT;
for (const [n, v] of [['TxFlow', txAccount], ['RISEx', rxAccount]]) {
  if (!ADDRESS_RE.test(String(v ?? ''))) { console.error(`Falta la dirección de ${n} (0x + 40 hex): FS_${n.toUpperCase()}_ACCOUNT`); process.exit(2); }
}
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shape = (v, d = 0) => (Array.isArray(v) ? `[${v.length}]${v.length && d < 2 ? ` de ${shape(v[0], d + 1)}` : ''}` : v && typeof v === 'object' ? `{${Object.keys(v).slice(0, 24).join(', ')}}` : typeof v);
const results = [];
async function attempt(name, fn) {
  let status = null; let body = null; let note = '';
  try {
    const res = await fn();
    status = res.status;
    const text = await res.text();
    try { body = JSON.parse(text); } catch { body = text.slice(0, 500); note = 'no es JSON'; }
  } catch (e) { note = `error de red: ${e.message}`; }
  writeFileSync(join(out, `${name}.json`), JSON.stringify({ request: name, status, body }, null, 2));
  results.push({ name, status, shape: shape(body?.data ?? body), note });
  await sleep(400);
  return body;
}
const tx = (body) => () => fetch(`${TXFLOW}/info`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-version': TXFLOW_VERSION }, body: JSON.stringify(body) });
const rise = (path, params = {}) => () => fetch(`${RISEX}${path}?${new URLSearchParams(params)}`);
const week = Date.now() - 7 * 86400e3;

// ---- TxFlow: pagos de la cuenta ----
// userFundings (documentado en docs.txflow.com/api/info/userFundings: offset / limit, fundingType collected|paid, coin, startTimeMs / endTimeMs;
// amount firmado: positivo = cobrado). Los nombres antiguos (userFunding...) dieron 403 «This action is not allowed».
await attempt('txflow-userFundings', tx({ type: 'userFundings', user: txAccount, offset: 0, limit: 50 }));
await attempt('txflow-userFundings-coin', tx({ type: 'userFundings', user: txAccount, coin: asset, offset: 0, limit: 50, startTimeMs: week }));
await attempt('txflow-userFundings-collected', tx({ type: 'userFundings', user: txAccount, fundingType: 'collected', offset: 0, limit: 20 }));
if (args.probe) {
  for (const type of ['userFunding', 'userFundingHistory', 'userNonFundingLedgerUpdates']) await attempt(`txflow-${type}`, tx({ type, user: txAccount, startTime: week }));
}
// ---- TxFlow: tipo vigente, intervalo y próximo cobro del activo ----
const meta = await attempt('txflow-perpMeta', tx({ type: 'perpMeta' }));
const universe = meta?.data?.universe ?? meta?.universe ?? [];
const idx = universe.findIndex((u) => String(u.name ?? u.coin).split('-')[0] === asset);
if (idx >= 0) await attempt(`txflow-activeAssetCtx-${asset}`, tx({ type: 'activeAssetCtx', coin: String(universe[idx].index ?? idx) }));
await attempt('txflow-clearinghouseState', tx({ type: 'clearinghouseState', user: txAccount }));

// ---- RISEx: pagos reales, tipo vigente y próximo cobro ----
await attempt('risex-funding-payments-p1', rise('/v1/account/funding-payments', { account: rxAccount, sorted_by: '-time', limit: '100', page: '1' }));
await attempt('risex-funding-payments-p2', rise('/v1/account/funding-payments', { account: rxAccount, sorted_by: '-time', limit: '100', page: '2' }));
await attempt('risex-markets', rise('/v1/markets'));
await attempt('risex-portfolio', rise('/v1/portfolio/details', { account: rxAccount }));

console.log(`\nCapturado en ${out}/ (ninguna petición firmada, ninguna clave usada)\n`);
for (const r of results) console.log(`${String(r.status ?? '---').padEnd(4)} ${r.name}\n     forma: ${r.shape}${r.note ? `  (${r.note})` : ''}`);
console.log('\nQué mirar: (1) ¿algún tipo de TxFlow da 200 con pagos? Entonces sustituye la estimación. (2) en RISEx, block_time de cada pago:');
console.log('si es siempre una hora en punto, liquida por foto a la hora (tamaño de la posición en ese instante). (3) en activeAssetCtx,');
console.log('nextFundingTime y prevFundingTime: su diferencia es el intervalo y el instante del cobro.');
