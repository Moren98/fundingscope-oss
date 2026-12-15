import test from 'node:test';
import { epochToMs } from '../../server/engine/venues/risex.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wallet } from 'ethers';
import { buildRegistry } from '../../server/engine/assets.js';
import { createRisexVenue } from '../../server/engine/venues/risex.js';
import { createFakeRisex } from './fakes.js';
import {
  summarize, evaluateAsset, analyzeUniverse, createBoostWatcher, boostMessage, candidatesText, UNIVERSE_DEFAULTS,
} from '../../server/engine/carry-universe.js';

const H = 3600_000;
const NOW = 1_793_206_589_468;
const sum = (avg, last = avg, coverageH = 24, n = 100) => ({ avg, last, coverageH, n });

test('summarize: media, último y cobertura dentro de la ventana; ignora lo viejo y lo no finito', () => {
  const rows = [
    { ts: NOW - 30 * H, apr: 1000 }, // fuera de 24 h
    { ts: NOW - 10 * H, apr: 10 },
    { ts: NOW - 5 * H, apr: 20 },
    { ts: NOW - 1 * H, apr: 30 },
    { ts: NOW - 2 * H, apr: NaN },
  ];
  const s = summarize(rows, NOW);
  assert.equal(s.n, 3);
  assert.equal(s.avg, 20);
  assert.equal(s.last, 30);
  assert.equal(s.coverageH, 9);
  assert.equal(summarize([], NOW).n, 0);
  assert.ok(Number.isNaN(summarize([], NOW).avg));
});

test('evaluateAsset: candidato cuando el promedio 24 h y el actual superan el equilibrio y hay cobertura', () => {
  const ev = evaluateAsset('SOL', sum(30), sum(0));
  assert.equal(ev.verdict, 'candidato');
  assert.equal(ev.direction, 'sellRisex'); // cobra el corto en RISEx
  assert.equal(ev.avgApr, 30);
  // equilibrio = 0,1455 × 1,2 × 8760 / 72
  assert.equal(ev.breakevenApr, 21.24);
});

test('evaluateAsset: elige la dirección contraria cuando TxFlow es el que paga más', () => {
  const ev = evaluateAsset('WLD', sum(0), sum(40));
  assert.equal(ev.direction, 'buyRisex');
  assert.equal(ev.verdict, 'candidato');
});

test('evaluateAsset: vigilar si no cubre comisiones, si el actual flojea o si la cobertura es parcial; no si no llega al mínimo', () => {
  assert.equal(evaluateAsset('A', sum(10), sum(0)).verdict, 'vigilar'); // 10 % < equilibrio
  assert.match(evaluateAsset('A', sum(10), sum(0)).reason, /comisiones/);
  const flojo = evaluateAsset('B', sum(30, -5), sum(0, 0));
  assert.equal(flojo.verdict, 'vigilar');
  assert.match(flojo.reason, /flojea/);
  const parcial = evaluateAsset('C', sum(60), sum(0, 0, 2));
  assert.equal(parcial.verdict, 'vigilar');
  assert.match(parcial.reason, /parcial/);
  assert.equal(evaluateAsset('D', sum(3), sum(0)).verdict, 'no');
});

test('evaluateAsset: respeta las opciones (APR mínimo, horas de mantenimiento) y no inventa datos', () => {
  // con 24 h de mantenimiento el equilibrio sube a 63,7 %
  assert.equal(evaluateAsset('A', sum(30), sum(0), { expectedHoldH: 24 }).verdict, 'vigilar');
  assert.equal(evaluateAsset('A', sum(NaN, NaN, 0, 0), sum(NaN, NaN, 0, 0)).verdict, 'no');
  assert.equal(UNIVERSE_DEFAULTS.minApr, 5);
});

// ---- analyzeUniverse ----
const fakeVenues = (hist) => ({
  risex: {
    async fundingHistory(asset) {
      if (hist instanceof Error) throw hist;
      return hist[asset] ?? [];
    },
  },
});
const aprRate = (apr) => apr / 100 / 8760; // fracción por intervalo de 1 h

test('analyzeUniverse: completa el promedio de RISEx con su histórico, usa lo guardado de TxFlow y ordena por veredicto y APR', async () => {
  const hist = {
    SOL: Array.from({ length: 24 }, (_, i) => ({ ts: NOW - i * H, rate: aprRate(30), intervalMs: H })),
    ETH: Array.from({ length: 24 }, (_, i) => ({ ts: NOW - i * H, rate: aprRate(6), intervalMs: H })),
  };
  const stored = {
    'SOL|txflow': Array.from({ length: 25 }, (_, i) => ({ ts: NOW - i * H, apr: 0 })),
    'ETH|txflow': Array.from({ length: 25 }, (_, i) => ({ ts: NOW - i * H, apr: 0 })),
  };
  const rows = await analyzeUniverse({
    venues: fakeVenues(hist), assets: ['ETH', 'SOL'], readRows: (a, v) => stored[`${a}|${v}`] ?? [], now: () => NOW,
    boosts: [{ asset: 'SOL', pct: 50, endsAt: NOW + H, active: true }],
  });
  assert.deepEqual(rows.map((r) => [r.asset, r.verdict]), [['SOL', 'candidato'], ['ETH', 'vigilar']]);
  assert.equal(rows[0].boost.pct, 50);
  assert.equal(rows[1].boost, undefined);
});

test('analyzeUniverse: un fallo del histórico de un activo no tumba el análisis ni inventa datos', async () => {
  const logs = [];
  const rows = await analyzeUniverse({
    venues: fakeVenues(new Error('boom')), assets: ['SOL'], readRows: () => [], now: () => NOW, log: (m) => logs.push(m),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verdict, 'no');
  assert.ok(logs.some((l) => /boom/.test(l)));
});

test('epochToMs: las fechas de boost valen en segundos (lo real), milisegundos y nanosegundos', () => {
  const ms = 1_793_836_740_000;
  assert.equal(epochToMs('1793836740'), ms);
  assert.equal(epochToMs(ms), ms);
  assert.equal(epochToMs(`${ms}000000`), ms);
  assert.equal(epochToMs('0'), 0);
  assert.equal(epochToMs(undefined), 0);
});

// ---- vigilante del boost ----
function makeStore() {
  const m = new Map();
  return { getSetting: (k, d) => (m.has(k) ? structuredClone(m.get(k)) : d), setSetting: (k, v) => void m.set(k, structuredClone(v)) };
}

test('createBoostWatcher: un aviso por boost nuevo, ninguno si no cambia (ni tras reiniciar), otro si cambia, y se olvida al terminar', async () => {
  const store = makeStore();
  const sent = [];
  let boosts = [{ asset: 'SOL', pct: 50, startsAt: NOW - H, endsAt: NOW + 5 * H, active: true }];
  const venues = { risex: { boosts: async () => boosts } };
  const alert = async (kind, key, text) => void sent.push({ kind, key, text });
  const w1 = createBoostWatcher({ venues, store, alert, evaluate: async () => ({ asset: 'SOL', avgApr: 30, curApr: 25, verdict: 'candidato' }) });
  await w1.tick();
  await w1.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'risex_boost');
  assert.match(sent[0].text, /\+50 % en SOL/);
  assert.match(sent[0].text, /candidato/);
  // reinicio del motor: mismo store, no repite
  await createBoostWatcher({ venues, store, alert }).tick();
  assert.equal(sent.length, 1);
  // cambia el porcentaje: avisa otra vez
  boosts = [{ ...boosts[0], pct: 100 }];
  await w1.tick();
  assert.equal(sent.length, 2);
  // termina: se olvida y, si vuelve, avisa
  boosts = [];
  await w1.tick();
  boosts = [{ asset: 'SOL', pct: 100, startsAt: NOW, endsAt: NOW + 5 * H, active: true }];
  await w1.tick();
  assert.equal(sent.length, 3);
});

test('createBoostWatcher: tick() no lanza si el venue falla y avisa igualmente si evaluate falla', async () => {
  const store = makeStore();
  const logs = [];
  const bad = createBoostWatcher({ venues: { risex: { boosts: async () => { throw new Error('caído'); } } }, store, alert: async () => {}, log: (m) => logs.push(m) });
  assert.deepEqual(await bad.tick(), []);
  assert.ok(logs.some((l) => /caído/.test(l)));
  const sent = [];
  const ok = createBoostWatcher({
    venues: { risex: { boosts: async () => [{ asset: 'ARB', pct: 20, startsAt: null, endsAt: null, active: true }] } }, store,
    alert: async (k, key, text) => void sent.push(text), evaluate: async () => { throw new Error('sin datos'); },
  });
  await ok.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /sin fecha de fin/);
  assert.match(sent[0], /sin datos de funding/);
});

test('boostMessage y candidatesText: textos legibles y sin inventar', () => {
  const b = { asset: 'SOL', pct: 50, startsAt: NOW + H, endsAt: NOW + 5 * H, active: false };
  assert.match(boostMessage(b, null), /empieza/);
  const rows = [
    { asset: 'SOL', verdict: 'candidato', direction: 'sellRisex', avgApr: 30, curApr: 25, breakevenApr: 21.24, boost: { pct: 50 } },
    { asset: 'ETH', verdict: 'vigilar', direction: 'buyRisex', avgApr: 10, curApr: 8, breakevenApr: 21.24, reason: 'no cubre comisiones' },
    { asset: 'BTC', verdict: 'no', direction: 'sellRisex', avgApr: 1, curApr: 1, breakevenApr: 21.24 },
  ];
  const t = candidatesText(rows);
  assert.match(t, /Candidatos \(1\)/);
  assert.match(t, /SOL corto RISEx/);
  assert.match(t, /A vigilar/);
  assert.match(t, /Boost de puntos en RISEx: SOL \+50 %/);
  assert.doesNotMatch(t, /BTC/);
  assert.match(candidatesText([]), /ninguno/);
});

// ---- venue RISEx: boosts() e histórico ----
const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));
const registry = buildRegistry({ risexMarkets: load('risex-markets.json').data.markets, txflowUniverse: load('txflow-perpmeta.json').data.universe });
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const KEY = `0x${'cd'.repeat(32)}`;

function venueWith(mutate, history) {
  const fake = createFakeRisex({ signerAddress: new Wallet(KEY).address });
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (history && /funding-rate-history/.test(u)) return new Response(JSON.stringify({ data: history }), { status: 200, headers: { 'content-type': 'application/json' } });
    const res = await fake.fetchImpl(url, init);
    if (mutate && /\/v1\/markets$/.test(u)) {
      const j = await res.json();
      mutate((j.data ?? j).markets);
      return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return res;
  };
  return createRisexVenue({ account: ACCOUNT, signerKey: KEY, registry, fetchImpl, now: () => NOW });
}

test('RISEx boosts(): solo mercados con boost > 0 que no han terminado; fechas en ms', async () => {
  const ns = (ms) => String(BigInt(ms) * 1_000_000n);
  const venue = venueWith((markets) => {
    const xau = markets.find((m) => m.base_asset_symbol.startsWith('XAU'));
    xau.boost_pct = 50; xau.boost_starts_at = ns(NOW - H); xau.boost_ends_at = ns(NOW + 5 * H);
    const old = markets.find((m) => m.base_asset_symbol.startsWith('BTC'));
    old.boost_pct = 100; old.boost_starts_at = ns(NOW - 9 * H); old.boost_ends_at = ns(NOW - 1 * H); // ya terminó
    const future = markets.find((m) => m.base_asset_symbol.startsWith('CL'));
    future.boost_pct = 20; future.boost_starts_at = ns(NOW + 2 * H); future.boost_ends_at = ns(NOW + 9 * H);
  });
  const b = await venue.boosts();
  assert.deepEqual(b.map((x) => x.asset).sort(), ['CL', 'XAU']);
  const xau = b.find((x) => x.asset === 'XAU');
  assert.equal(xau.pct, 50);
  assert.equal(xau.endsAt, NOW + 5 * H);
  assert.equal(xau.active, true);
  assert.equal(b.find((x) => x.asset === 'CL').active, false); // aún no empieza
});

test('RISEx boosts(): sin boosts devuelve lista vacía', async () => {
  assert.deepEqual(await venueWith(null).boosts(), []);
});

test('RISEx fundingHistory(): convierte ns a ms y descarta registros no válidos', async () => {
  const ns = (ms) => String(BigInt(ms) * 1_000_000n);
  const venue = venueWith(null, {
    records: [
      { funding_rate: '0.00001', start_time: ns(NOW - 2 * H), end_time: ns(NOW - H) },
      { funding_rate: 'abc', start_time: ns(NOW - 3 * H), end_time: ns(NOW - 2 * H) },
      { funding_rate: '0.00002', start_time: ns(NOW - H), end_time: ns(NOW - H) }, // intervalo 0
    ],
  });
  assert.deepEqual(await venue.fundingHistory('XAU'), [{ ts: NOW - H, rate: 0.00001, intervalMs: H }]);
});
