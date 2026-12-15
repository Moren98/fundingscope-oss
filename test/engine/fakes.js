// Strict test doubles for venues. They accept only what the real venue accepts and return real captured shapes.
import { readFileSync } from 'node:fs';
import { verifyTypedData, Wallet, Signature, TypedDataEncoder, recoverAddress } from 'ethers';
import { VERIFY_WITNESS_TYPES, cancelAllHashV3, cancelOrderHashV3 } from '../../server/execution/risex-signing.js';
import { orderHashFromBody } from '../../server/execution/risex-client.js';
import { AGENT_TYPES, TXFLOW_NETWORKS, txflowDomain, connectionId } from '../../server/execution/txflow-signing.js';

const fixture = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8'));

const ORDER_KEYS = ['a', 'b', 'p', 's', 'r', 't', 'c', 'm'];
// keys must be a subsequence of expected, in that order (optional fields may be absent)
const sameOrder = (keys, expected) => {
  let i = 0;
  for (const k of keys) {
    i = expected.indexOf(k, i);
    if (i < 0) return false;
    i++;
  }
  return true;
};

/**
 * TxFlow double. Returns { fetchImpl, requests, state }.
 * opts: { agentAddress, net, assetIndex, bids, asks, position, entryPx, accountValue, maintenance, openOrders }
 * bids/asks: [[px, sz], ...] best first (configurable; IOC fills walk them, so partial fills are possible).
 * state.rejectNext = { code, message | response, times? }; state.statusesNext = [...]; state.httpStatusNext = 503.
 * "confirm":"executed" next to action in the request body (outside the signed action) is accepted; the reply then
 * carries confirm too. state.pendingNext = { afterReads: n } answers the next order with HTTP 202
 * { status: 'pending', txHash } (only valid with confirm) and applies its fill after n more clearinghouseState reads.
 */
export function createFakeTxflow(opts = {}) {
  const net = opts.net ?? 'mainnet';
  const index = opts.assetIndex ?? 51;
  const tick = opts.tick ?? 0.01; // XAU priceTick / szDecimals from txflow-perpmeta.json
  const szDecimals = opts.szDecimals ?? 3;
  const decimalsIn = (str) => (str.split('.')[1] ?? '').length;
  const state = {
    position: opts.position ?? 0,
    entryPx: opts.entryPx ?? 0,
    accountValue: opts.accountValue ?? 2602.997002,
    maintenance: opts.maintenance ?? 0,
    bids: opts.bids ?? [[4046.75, 10.457], [4046.74, 2.695]],
    asks: opts.asks ?? [[4047.41, 3.691], [4047.47, 9.595]],
    openOrders: opts.openOrders ?? [],
    leverage: null,
    rejectNext: null,
    statusesNext: null,
    httpStatusNext: null,
    seenCloids: new Set(),
    pendingNext: null,
    delayed: [], // { reads, orders }: fills that land after some clearinghouseState reads
    orders: new Map(), // cloid -> { order, status ('open' | 'filled' | 'partialcanceled' | 'canceled'), origSz, filled, avg, ts }: lo que responde historicalOrders
    holdNext: 0, // las próximas N órdenes se ACEPTAN (el POST responde bien) pero no se ejecutan hasta releaseHeld(): el nodo que ejecuta con retraso
    held: [],
    fills: [], // newest first: real userFills row shape (see fixtures/txflow-userfills.json)
    fillsTotal: opts.fillsTotal ?? null,
    fillsDown: false,
    takerBps: opts.takerBps ?? 4.275, // effective taker rate measured on 2026-11-03 (listed 4.5)
    nextTid: 357878866000003,
    nextOid: 353478444309,
    fundingPct: opts.fundingPct ?? 0.00125, // activeAssetCtx.nodeCtx.funding: PERCENT per interval (shape as read by server/exchanges)
    fundingIntervalMs: opts.fundingIntervalMs ?? 3600_000,
    fundingDown: false,
    // userFundings (documented: POST /info, newest-first FundingRow[] { time, coin, usdc, szi, fundingRate, amount }); funding payments of the account
    fundingRows: [],
    userFundingsForbidden: false, // the live 403 of the unknown types: { success:false, code:10000, message:'This action is not allowed.' }
  };
  const requests = [];
  const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fail = (msg) => { throw new Error(`fake txflow: ${msg}`); };

  async function handleInfo(body) {
    if (body.type === 'l2Book') {
      if (typeof body.coin !== 'string' || !/^\d+$/.test(body.coin)) fail(`l2Book coin must be a numeric string, got ${JSON.stringify(body.coin)}`);
      const lv = (rows) => rows.map(([px, sz]) => ({ px: String(px), sz: String(sz), n: 1 }));
      return json({ success: true, code: 0, data: { coin: 'XAU-USDC', time: 1793206589468, levels: [lv(state.bids), lv(state.asks)] } });
    }
    if (body.type === 'clearinghouseState') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(body.user ?? '')) fail('clearinghouseState needs the account address as user');
      if (body.user.toLowerCase() === (opts.agentAddress ?? '').toLowerCase()) fail('user must be the account, never the agent');
      for (const d of state.delayed) if (--d.reads < 0) d.orders.forEach(applyOrder);
      state.delayed = state.delayed.filter((d) => d.reads >= 0);
      const f = fixture('txflow-clearinghouse.json');
      const others = f.data.assetPositions.filter((p) => Number(p.position.asset) !== index);
      const mine = state.position === 0 ? [] : [{
        position: { ...f.data.assetPositions[0].position, asset: String(index), szi: String(state.position), entryPx: String(state.entryPx) },
        type: 'OneWay',
      }];
      f.data.assetPositions = [...mine, ...others];
      f.data.marginSummary.accountValue = String(state.accountValue);
      f.data.crossMaintenanceMarginUsed = String(state.maintenance);
      return json(f);
    }
    if (body.type === 'userFundings') {
      const allowed = new Set(['type', 'user', 'accountType', 'coin', 'contract', 'endTimeMs', 'fundingType', 'limit', 'offset', 'startTimeMs']);
      for (const k of Object.keys(body)) if (!allowed.has(k)) fail(`userFundings: unknown body key ${k}`);
      if (!/^0x[0-9a-fA-F]{40}$/.test(body.user ?? '')) fail('userFundings needs the account address as user');
      if (body.user.toLowerCase() === (opts.agentAddress ?? '').toLowerCase()) fail('user must be the account, never the agent');
      if (state.userFundingsForbidden) return json({ success: false, code: 10000, message: 'This action is not allowed.' }, 403);
      const limit = Math.min(body.limit ?? 300, 2000);
      const offset = body.offset ?? 0;
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0) return json({ success: false, code: 400, message: 'bad paging' }, 400);
      const rows = state.fundingRows.slice(offset, offset + limit);
      return json({ success: true, code: 0, data: { data: rows, hasMore: offset + limit < state.fundingRows.length, total: state.fundingRows.length } });
    }
    if (body.type === 'userFills') {
      if (Object.keys(body).sort().join() !== 'limit,offset,type,user') fail(`userFills body keys ${Object.keys(body).join()}`);
      if (!/^0x[0-9a-fA-F]{40}$/.test(body.user ?? '')) fail('userFills needs the account address as user');
      if (body.user.toLowerCase() === (opts.agentAddress ?? '').toLowerCase()) fail('user must be the account, never the agent');
      if (state.fillsDown) return json({ success: false, code: 500, message: 'down' }, 503);
      if (!Number.isInteger(body.offset) || body.offset < 0 || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 2000) fail('userFills paging invalid');
      const last = state.fills.slice(body.offset, body.offset + body.limit);
      return json({ success: true, code: 0, data: { data: last, hasMore: body.offset + body.limit < state.fills.length, total: state.fillsTotal ?? state.fills.length } });
    }
    if (body.type === 'historicalOrders') {
      if (!/^0x[0-9a-fA-F]{40}$/.test(body.user ?? '')) fail('historicalOrders needs the account address as user');
      if (body.user.toLowerCase() === (opts.agentAddress ?? '').toLowerCase()) fail('user must be the account, never the agent');
      // forma real (recortada): { data: { data: [ { order: { ..., cloid, status: 'Filled' }, status: 'filled', statusTimestamp } ] } }, las más recientes primero
      const rows = [...state.orders.entries()].reverse().map(([cloid, r]) => ({
        order: {
          coin: 'XAU', symbol: 'XAU-USDC', side: r.order.b ? 'B' : 'A', limitPx: r.order.p, sz: String(Number((r.origSz - r.filled).toFixed(6))), oid: 386010973727,
          timestamp: r.ts, isTrigger: false, reduceOnly: r.order.r, dir: r.order.b ? 'Buy' : 'Sell', orderType: 'Limit', origSz: String(r.origSz),
          tif: r.order.t.limit.tif, cloid, avgFillPrice: String(r.avg), status: r.status === 'open' ? 'Open' : r.status, instrumentId: index, fee: '0',
        },
        status: r.status, statusTimestamp: r.ts,
      }));
      return json({ success: true, code: 0, data: { data: rows } });
    }
    if (body.type === 'activeAssetCtx') {
      if (typeof body.coin !== 'string' || !/^\d+$/.test(body.coin)) fail(`activeAssetCtx coin must be a numeric string, got ${JSON.stringify(body.coin)}`);
      if (state.fundingDown) return json({ success: false, code: 500, message: 'no ctx' }, 500);
      const t = 1793206800000;
      return json({ success: true, code: 0, data: { markPx: '4047.1', nodeCtx: { funding: String(state.fundingPct), prevFundingTime: t, nextFundingTime: t + state.fundingIntervalMs, markPx: '4047.1' } } });
    }
    if (body.type === 'perpMeta') return json({ success: true, code: 0, data: fixture('txflow-perpmeta.json').data });
    if (body.type === 'frontendOpenOrders') {
      if (body.asset != null && typeof body.asset !== 'string') fail('frontendOpenOrders asset filter must be a numeric string');
      return json({ success: true, code: 0, data: state.openOrders.filter((o) => body.asset == null || String(o.asset) === body.asset) });
    }
    return fail(`unknown info type ${body.type}`);
  }

  function checkOrderBody(o) {
    if (!sameOrder(Object.keys(o), ORDER_KEYS)) fail(`order keys out of order: ${Object.keys(o).join(',')}`);
    for (const k of ['a', 'b', 'p', 's', 'r', 't']) if (!(k in o)) fail(`order missing ${k}`);
    if (!Number.isInteger(o.a)) fail(`order.a must be an integer, got ${typeof o.a}`);
    if (typeof o.b !== 'boolean' || typeof o.r !== 'boolean') fail('order.b / order.r must be booleans');
    if (typeof o.p !== 'string' || typeof o.s !== 'string') fail('order.p / order.s must be strings');
    if (!/^\d+(\.\d+)?$/.test(o.p) || !/^\d+(\.\d+)?$/.test(o.s)) fail(`order p/s must be plain decimals: ${o.p} ${o.s}`);
    if (Object.keys(o.t).join() !== 'limit' || Object.keys(o.t.limit).join() !== 'tif' || !['Gtc', 'Ioc', 'Alo'].includes(o.t.limit.tif)) fail(`bad order.t ${JSON.stringify(o.t)}`);
    if ('c' in o && (typeof o.c !== 'string' || o.c.length === 0 || o.c.startsWith('0x') || Buffer.byteLength(o.c) > 64)) fail(`bad cloid ${o.c}`);
    if ('m' in o && o.m !== 'cross') fail('order.m must be cross');
    if (Object.values(o).some((v) => v === null || v === undefined)) fail('null/undefined field in order');
  }

  function applyOrder(o) {
    const rec = o.c ? state.orders.get(o.c) : null;
    const done = (executed) => {
      if (!rec) return;
      rec.filled = executed;
      rec.status = executed >= Number(o.s) - 1e-9 ? 'filled' : (executed > 0 ? 'partialcanceled' : 'canceled');
    };
    const buy = o.b;
    const book = buy ? state.asks : state.bids;
    const limit = Number(o.p);
    if (o.t.limit.tif !== 'Ioc') {
      state.openOrders.push({ asset: o.a, oid: 1000 + state.openOrders.length, cloid: o.c ?? null, limitPx: o.p, sz: o.s, side: buy ? 'B' : 'A', state: 'Open' });
      return;
    }
    let left = Number(o.s);
    let signed = 0;
    let notional = 0;
    for (const [px, sz] of book) {
      if (left <= 1e-12) break;
      if (buy ? px > limit : px < limit) break;
      const take = Math.min(left, sz);
      left -= take; signed += buy ? take : -take; notional += take * px;
    }
    if (o.r) {
      const closes = (buy && state.position < 0) || (!buy && state.position > 0);
      if (!closes) signed = 0;
      else if (Math.abs(signed) > Math.abs(state.position)) signed = Math.sign(signed) * Math.abs(state.position);
    }
    const prev = state.position;
    state.position = Number((prev + signed).toFixed(8));
    if (signed !== 0 && Math.abs(state.position) > Math.abs(prev)) state.entryPx = notional / Math.abs(signed);
    const executed = Math.abs(Number((state.position - prev).toFixed(8)));
    done(executed);
    if (executed > 0) {
      const avg = notional / Math.abs(signed || 1);
      if (rec) rec.avg = avg;
      const taker = o.t.limit.tif === 'Ioc';
      const rate = (taker ? state.takerBps : 1.425) / 1e4; // real effective rates measured on 2026-11-03
      state.fills.unshift({
        coin: 'XAU', symbol: 'XAU-USDC', px: String(Number(avg.toFixed(6))), sz: String(Number(executed.toFixed(6))), side: buy ? 'B' : 'A',
        time: (opts.now ?? Date.now)(), startPosition: String(Math.abs(prev)), dir: buy ? 'Buy' : 'Sell', reduceOnly: o.r, closedPnl: '0',
        hash: `0x${(++state.nextTid).toString(16).padStart(64, '0')}`, oid: ++state.nextOid, crossed: null,
        fee: String(Number((executed * avg * rate).toFixed(10))), tid: state.nextTid, feeToken: 'USDC', twapId: null,
        tradeSide: taker ? 'Taker' : 'Maker', marginMode: 'Cross', leverage: 10, instrumentId: index, instrumentType: 'perps', marketType: 'perps',
      });
    }
  }

  async function handleExchange(body) {
    const { action, signature, nonce, confirm } = body;
    const keys = Object.keys(body).join();
    if (keys !== 'action,signature,nonce,vaultAddress,signatureChainId' && keys !== 'action,signature,nonce,vaultAddress,signatureChainId,confirm') fail(`envelope keys ${keys}`);
    if ('confirm' in body && confirm !== 'executed') fail(`confirm must be "executed", got ${JSON.stringify(confirm)}`);
    if (!Number.isSafeInteger(nonce)) fail('nonce must be an integer');
    const n = TXFLOW_NETWORKS[net];
    const recovered = verifyTypedData(txflowDomain(net), AGENT_TYPES,
      { txflowNetwork: n.txflowNetwork, chainId: n.chainId, apiVersion: 1, connectionId: connectionId(action, nonce) }, signature);
    if (opts.agentAddress && recovered.toLowerCase() !== opts.agentAddress.toLowerCase()) {
      return json({ status: 'err', code: 20002, message: 'Authorization failed: signature does not match an approved agent' });
    }
    if (state.rejectNext) {
      const r = state.rejectNext;
      // times: how many consecutive /exchange calls to reject (default 1; Infinity = always)
      if (!(r.times > 1)) state.rejectNext = null;
      else r.times -= 1;
      return json({ status: 'err', code: r.code, ...(r.response != null ? { response: r.response } : { message: r.message }) });
    }
    let type;
    if (action.type === 'order') {
      if (Object.keys(action).join() !== 'type,grouping,orders') fail(`order action keys ${Object.keys(action).join()}`);
      if (action.grouping !== 'na') fail('grouping must be na');
      if (!Array.isArray(action.orders) || action.orders.length < 1 || action.orders.length > 50) fail('orders 1..50');
      action.orders.forEach(checkOrderBody);
      for (const o of action.orders) {
        if (o.a !== index) fail(`unexpected asset ${o.a}`);
        const ticks = Number(o.p) / tick;
        if (!(Number(o.p) > 0) || Math.abs(ticks - Math.round(ticks)) > 1e-6) {
          return json({ status: 'err', code: 27005, message: `Order price must be a multiple of the tick size ${tick}` });
        }
        if (!(Number(o.s) > 0)) return json({ status: 'err', code: 27006, message: 'Order size must be positive' });
        if (decimalsIn(o.s) > szDecimals) {
          return json({ status: 'err', code: 27007, message: `Order size has more than ${szDecimals} decimals` });
        }
        if (o.c) {
          if (state.seenCloids.has(o.c)) return json({ status: 'err', code: 27003, message: 'Duplicate cloid' });
          state.seenCloids.add(o.c);
          state.orders.set(o.c, { order: o, status: 'open', origSz: Number(o.s), filled: 0, avg: 0, ts: (opts.now ?? Date.now)() });
        }
      }
      if (state.pendingNext) {
        if (confirm !== 'executed') fail('a 202 pending reply only exists with confirm "executed"');
        state.delayed.push({ reads: state.pendingNext.afterReads ?? 1, orders: action.orders });
        state.pendingNext = null;
        return json({ status: 'pending', txHash: `0x${'ab'.repeat(32)}` }, 202);
      }
      if (state.holdNext > 0 && !state.statusesNext) { state.holdNext -= 1; state.held.push(...action.orders); } else if (!state.statusesNext) action.orders.forEach(applyOrder);
      type = 'PlaceOrder';
    } else if (action.type === 'updateLeverage') {
      if (Object.keys(action).join() !== 'type,asset,leverage,marginMode') fail(`updateLeverage keys ${Object.keys(action).join()}`);
      if (!Number.isInteger(action.asset) || !Number.isInteger(action.leverage) || action.leverage <= 0) fail('updateLeverage asset/leverage must be positive integers');
      if (!['cross', 'isolated'].includes(action.marginMode)) fail('bad marginMode');
      if (state.openOrders.length) return json({ status: 'err', code: 27004, message: 'Cannot update leverage while you have open orders' });
      state.leverage = { leverage: action.leverage, marginMode: action.marginMode };
      type = 'UpdateLeverage';
    } else if (action.type === 'cancel') {
      if (Object.keys(action).join() !== 'type,cancels') fail(`cancel keys ${Object.keys(action).join()}`);
      if (!action.cancels.length || action.cancels.length > 200) fail('cancels 1..200');
      for (const c of action.cancels) {
        if (Object.keys(c).join() !== 'a,o' || !Number.isInteger(c.a) || !Number.isInteger(c.o)) fail(`bad cancel body ${JSON.stringify(c)}`);
      }
      const ids = new Set(action.cancels.map((c) => c.o));
      state.openOrders = state.openOrders.filter((o) => !ids.has(o.oid));
      type = 'CancelOrder';
    } else fail(`unknown action ${action.type}`);
    const statuses = state.statusesNext ?? ['success'];
    state.statusesNext = null;
    return json({ status: 'ok', code: 0, ...(confirm ? { confirm } : {}), data: { type, data: { statuses } } });
  }

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    requests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (u.hostname !== 'api.txflow.com') fail(`wrong host ${u.hostname}`);
    if (init.headers?.['x-api-version'] !== '2026-08-16') fail('missing x-api-version header');
    if (state.httpStatusNext) {
      const s = state.httpStatusNext;
      state.httpStatusNext = null;
      return json({ status: 'err', code: s, message: 'gateway' }, s);
    }
    const body = JSON.parse(init.body);
    if (u.pathname === '/info') return handleInfo(body);
    if (u.pathname === '/exchange') return handleExchange(body);
    return fail(`unknown path ${u.pathname}`);
  }

  // Ejecución retrasada: lo retenido con state.holdNext se ejecuta ('fill') o se cancela ('cancel') ahora
  function releaseHeld(outcome = 'fill') {
    for (const o of state.held.splice(0)) {
      if (outcome === 'fill') applyOrder(o);
      else { const r = state.orders.get(o.c); if (r) r.status = 'canceled'; }
    }
  }

  return { fetchImpl, requests, state, releaseHeld };
}

export const newAgent = () => {
  const w = Wallet.createRandom();
  return { key: w.privateKey, address: w.address };
};

const RX_ROUTER = '0xaadde0cea454f2bcb26f46ed54c5709b7bb34a7e';
const RX_PERPS_MANAGER = '0x53f10facfc8965750494e6965f5d6da39b41d852';
const RX_AUTH = '0x0D919DAA3f12AE715744Eb648c00066c5DBd66f0';
const PLAIN_UINT = /^\d+$/;

/**
 * RISEx double (same strictness as fakeVenue in test/risex-client.test.js: router target, base64 65-byte signature
 * recovering to the registered signer, no nonce reuse) plus the market grid, a configurable book, IOC fills and post_only.
 * Returns { fetchImpl, requests, state }.
 * opts: { signerAddress, account, marketId, step, tick, minSize, bids, asks, position, entryPx, accountValue,
 *         maintenance, leverage, leverageAccepts, maintenanceMode, nonceState }
 * bids/asks: [[px, qty], ...] best first. IOC walks them (partial fills possible); the book is not consumed.
 * state.usedNonces: Set of 'anchor:index' the venue rejects as "nonce already used" (pre-fill it to simulate another process).
 * state.httpStatusNext = 503 fails the next request. state.leverageAccepts=false (default) mirrors the live 403 on /v1/account/leverage.
 */
export function createFakeRisex(opts = {}) {
  const marketId = opts.marketId ?? 17;
  const step = opts.step ?? 0.0001; // XAU, from risex-markets.json
  const tick = opts.tick ?? 0.01;
  const minSize = opts.minSize ?? 0.0025;
  const account = opts.account ?? '0x1111111111111111111111111111111111111111';
  const domain = { name: 'RISEx', version: '1', chainId: 4153, verifyingContract: RX_AUTH };
  const state = {
    position: opts.position ?? 0,
    entryPx: opts.entryPx ?? 0,
    accountValue: opts.accountValue ?? 2602.997002,
    maintenance: opts.maintenance ?? 0,
    summaryOmit: [], // summary fields to drop, to simulate a venue that lacks them
    rowPatch: {}, // market_id -> fields merged into that portfolio row
    leverage: opts.leverage ?? 0,
    leverageAccepts: opts.leverageAccepts ?? false,
    maintenanceMode: opts.maintenanceMode ?? false,
    nonceState: opts.nonceState ?? { nonce_anchor: '7', current_bitmap_index: 3 },
    bids: opts.bids ?? [[4050.26, 8.2142], [4049.16, 10.604]],
    asks: opts.asks ?? [[4050.69, 8.0126], [4050.79, 0.0038]],
    openOrders: [],
    usedNonces: new Set(),
    posted: [],
    httpStatusNext: null,
    nextStatus: null,
    trades: [], // newest first: real trade-history row shape (see fixtures/risex-tradehistory.json)
    funding: [], // real funding-payments records, newest first
    tradesDown: false,
    takerBps: opts.takerBps ?? 3,
    nextTrade: 1,
    nextOrder: 1,
    // knobs for the maker-leg tests
    cancelFails: 0, // the next N /v1/orders/cancel answer 400 and the order stays
    cancelNetworkError: null, // 'applies' | 'ignored': the next cancel throws a network error; the cancel took effect or not
    cancelAllFails: 0,
    fillOnCancel: 0, // quantity that fills while the next cancel is being processed (the cancel then removes only the remainder)
    openOrdersDown: false,
    hideOpenOrders: false, // indexer lag: /v1/orders/open lists nothing while true (the orders still rest and can fill)
    fundingRate: opts.fundingRate ?? null, // overrides current_funding_rate of this market (fraction per interval)
  };
  const requests = [];
  const fail = (msg) => { throw new Error(`fake risex: ${msg}`); };
  const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => ({ data, request_id: 'x' }) });
  const err = (message, status = 400) => reply({ message }, status);

  // Validates the permit like the venue: returns an error response, or null when the permit is good.
  function checkPermit(body, hash) {
    const p = body.permit;
    if (!p || Object.keys(p).join() !== 'account,signer,nonce_anchor,nonce_bitmap_index,deadline,signature') fail(`permit keys ${Object.keys(p ?? {}).join()}`);
    if (!Number.isInteger(p.nonce_anchor) || !Number.isInteger(p.nonce_bitmap_index) || !Number.isInteger(p.deadline)) fail('permit numbers must be integers');
    const raw = Buffer.from(p.signature, 'base64');
    if (raw.length !== 65) return err(`signature must be 64 or 65 bytes, got ${raw.length}`);
    const message = { account: p.account, target: RX_ROUTER, hash, nonceAnchor: p.nonce_anchor, nonceBitmap: p.nonce_bitmap_index, deadline: p.deadline };
    const recovered = recoverAddress(TypedDataEncoder.hash(domain, VERIFY_WITNESS_TYPES, message), Signature.from(`0x${raw.toString('hex')}`));
    if (opts.signerAddress && recovered.toLowerCase() !== opts.signerAddress.toLowerCase()) return err('permit signature mismatch', 403);
    if (p.account.toLowerCase() !== account.toLowerCase()) return err('permit signature mismatch', 403);
    const key = `${p.nonce_anchor}:${p.nonce_bitmap_index}`;
    if (state.usedNonces.has(key)) return err('nonce already used');
    state.usedNonces.add(key);
    return null;
  }

  function checkPlaceBody(o) {
    const keys = ['market_id', 'side', 'order_type', 'price_ticks', 'size_steps', 'time_in_force', 'post_only', 'reduce_only', 'stp_mode', 'ttl_units', 'client_order_id', 'builder_id'];
    for (const k of keys) if (!(k in o)) fail(`place body missing ${k}`);
    for (const k of ['market_id', 'side', 'order_type', 'price_ticks', 'size_steps', 'time_in_force', 'stp_mode', 'ttl_units', 'builder_id']) {
      if (!Number.isSafeInteger(o[k])) fail(`place.${k} must be an integer, got ${JSON.stringify(o[k])}`);
    }
    if (typeof o.post_only !== 'boolean' || typeof o.reduce_only !== 'boolean') fail('post_only / reduce_only must be booleans');
    if (typeof o.client_order_id !== 'string' || !PLAIN_UINT.test(o.client_order_id) || BigInt(o.client_order_id) >= 1n << 64n) fail(`client_order_id must be a uint64 decimal string, got ${JSON.stringify(o.client_order_id)}`);
    if (![0, 1].includes(o.side)) fail('side must be 0 (buy) or 1 (sell)');
    if (o.builder_id !== 0) fail('builder_id must be 0');
  }

  function pushTrade({ buy, qty, px, maker, cloid }) {
    const n = state.nextTrade++;
    const rate = (maker ? 1 : state.takerBps) / 1e4;
    state.trades.unshift({
      id: `0x${n.toString(16).padStart(40, '0')}-0x${(n + 1000).toString(16).padStart(40, '0')}`, market_id: String(marketId),
      order_id: `0x${(n + 1000).toString(16).padStart(40, '0')}`, side: buy ? 'BUY' : 'SELL', price: String(Number(px.toFixed(6))),
      size: String(Number(qty.toFixed(6))), fee: String(Number((qty * px * rate).toFixed(10))), liquidity_indicator: maker ? 'MAKER' : 'TAKER',
      time: String(BigInt((opts.now ?? Date.now)()) * 1_000_000n), blockchain_data: { block_number: String(25000000 + n), tx_hash: `0x${n.toString(16).padStart(64, '0')}`, log_index: '0' },
      is_liquidation: false, realized_pnl: '0', leverage: '20', margin_mode: 0, realized_pnl_percentage: '0', avg_price: '0', position_side: 'BUY', is_otc: false,
      client_order_id: cloid === '0' ? '' : cloid,
    });
  }

  // Test hook: the market trades through a resting order (it fills `qty` as a maker at its own price). Returns what filled.
  function fillResting(cloid, qty) {
    const ord = state.openOrders.find((x) => x.client_order_id === cloid);
    if (!ord) return 0;
    const buy = ord.side === 0;
    let take = Math.min(qty, ord._left);
    if (ord.reduce_only) take = Math.min(take, Math.abs(state.position));
    if (take <= 1e-12) return 0;
    state.position = Number((state.position + (buy ? take : -take)).toFixed(8));
    ord._left = Number((ord._left - take).toFixed(8));
    pushTrade({ buy, qty: take, px: ord.price_ticks * tick, maker: true, cloid });
    if (ord._left <= 1e-12) state.openOrders = state.openOrders.filter((x) => x !== ord);
    return take;
  }

  function applyOrder(o) {
    const buy = o.side === 0;
    const book = buy ? state.asks : state.bids;
    const limit = o.price_ticks * tick;
    let left = o.size_steps * step;
    let signed = 0;
    let notional = 0;
    for (const [px, sz] of book) {
      if (left <= 1e-12) break;
      if (buy ? px > limit + 1e-9 : px < limit - 1e-9) break;
      const take = Math.min(left, sz);
      left -= take; signed += buy ? take : -take; notional += take * px;
    }
    if (o.reduce_only) {
      const closes = (buy && state.position < 0) || (!buy && state.position > 0);
      if (!closes) signed = 0;
      else if (Math.abs(signed) > Math.abs(state.position)) signed = Math.sign(signed) * Math.abs(state.position);
    }
    const prev = state.position;
    state.position = Number((prev + signed).toFixed(8));
    if (signed !== 0 && Math.abs(state.position) > Math.abs(prev)) state.entryPx = notional / Math.abs(signed);
    const executed = Math.abs(Number((state.position - prev).toFixed(8)));
    if (executed > 0) pushTrade({ buy, qty: executed, px: notional / Math.abs(signed || 1), maker: false, cloid: o.client_order_id });
    state.lastOrderId = null;
    if (o.time_in_force === 0 && left > 1e-12) {
      const n = state.nextOrder++;
      const ord = {
        order_id: `0x${(0x50bd0000 + n).toString(16).padStart(48, '0')}`, wide_order_id: String(20669), resting_order_id: String(10334 + (buy ? 0 : 1)),
        market_id: marketId, account, side: o.side, size_steps: o.size_steps, price_ticks: o.price_ticks, order_type: o.order_type,
        time_in_force: 0, post_only: o.post_only, reduce_only: o.reduce_only, client_order_id: o.client_order_id, _left: left,
      };
      state.openOrders.push(ord);
      state.lastOrderId = ord.order_id;
    }
    return Math.abs(signed) < 1e-12 ? 'CANCELLED' : left > 1e-12 ? 'PARTIALLY_FILLED' : 'FILLED';
  }

  async function handlePost(path, body) {
    if (path === '/v1/orders/place') {
      checkPlaceBody(body);
      const { permit, ...order } = body;
      const bad = checkPermit(body, orderHashFromBody(order));
      if (bad) return bad;
      if (order.market_id !== marketId) return err(`unknown market ${order.market_id}`);
      // the venue grid: integers > 0, size a multiple of step_size (size_steps), price a multiple of step_price (price_ticks)
      if (!(order.size_steps > 0)) return err('size_steps must be greater than 0');
      if (order.order_type === 1 && !(order.price_ticks > 0)) return err('price_ticks must be greater than 0 for limit orders');
      if (order.price_ticks >= 1 << 24 || order.size_steps >= 2 ** 32) return err('price_ticks / size_steps out of range');
      if (!order.reduce_only && order.size_steps * step < minSize - 1e-12) return err(`order size below min_order_size ${minSize}`);
      if (![0, 3].includes(order.time_in_force)) return err('unsupported time_in_force');
      if (order.post_only && order.time_in_force !== 0) return err('post_only requires GTC');
      const buy = order.side === 0;
      const best = buy ? state.asks[0]?.[0] : state.bids[0]?.[0];
      if (order.post_only && best != null && (buy ? order.price_ticks * tick >= best - 1e-9 : order.price_ticks * tick <= best + 1e-9)) {
        return err('post only order would cross the book');
      }
      state.posted.push(body);
      const status = state.nextStatus ?? applyOrder(order);
      state.nextStatus = null;
      return reply({
        order_id: state.lastOrderId ?? `0x${(0x50bd0000 + 100000 + state.posted.length).toString(16).padStart(48, '0')}`, tx_hash: `0x${state.posted.length.toString(16).padStart(64, '0')}`,
        block_number: String(26105000 + state.posted.length), sc_order_id: '20669', filled_quantity: '', message: '', filled_percent: '', tpsl_order_ids: [], tpsl_error: '', status,
      });
    }
    // Verified live 2026-11-03: body { market_id, order_id (0x hex), permit }; the permit hash is built from the order's
    // resting_order_id (NOT the hex id); reply { tx_hash, block_number, success: true }.
    if (path === '/v1/orders/cancel') {
      if (Object.keys(body).join() !== 'market_id,order_id,permit') fail(`cancel body keys ${Object.keys(body).join()}`);
      if (!Number.isInteger(body.market_id)) fail('cancel market_id must be an integer');
      if (typeof body.order_id !== 'string' || !/^0x[0-9a-fA-F]+$/.test(body.order_id)) return err('invalid order_id: decode order_id hex: hex string without 0x prefix', 400);
      const ord = state.openOrders.find((x) => x.order_id === body.order_id);
      const bad = checkPermit(body, cancelOrderHashV3(body.market_id, BigInt(ord?.resting_order_id ?? 0)));
      if (bad) return bad;
      if (!ord) return err('order not found', 400);
      if (state.cancelFails > 0) { state.cancelFails--; return err('cancel reverted', 400); }
      const net = state.cancelNetworkError;
      if (net) {
        state.cancelNetworkError = null;
        if (net === 'applies') state.openOrders = state.openOrders.filter((x) => x !== ord);
        throw new TypeError('fetch failed');
      }
      if (state.fillOnCancel > 0) { const q = state.fillOnCancel; state.fillOnCancel = 0; fillResting(ord.client_order_id, q); }
      state.openOrders = state.openOrders.filter((x) => x !== ord);
      return reply({ tx_hash: `0x${'24'.repeat(32)}`, block_number: '26105727', success: true });
    }
    if (path === '/v1/orders/cancel-all') {
      if (Object.keys(body).join() !== 'market_id,permit') fail(`cancel-all body keys ${Object.keys(body).join()}`);
      if (!Number.isInteger(body.market_id)) fail('cancel-all market_id must be an integer');
      const bad = checkPermit(body, cancelAllHashV3(body.market_id));
      if (bad) return bad;
      if (state.cancelAllFails > 0) { state.cancelAllFails--; return err('cancel-all failed', 400); }
      const cancelled = state.openOrders.length;
      state.openOrders = [];
      return reply({ cancelled });
    }
    if (path === '/v1/account/leverage') {
      if (Object.keys(body).join() !== 'market_id,leverage,permit_params') fail(`leverage body keys ${Object.keys(body).join()}`);
      if (typeof body.leverage !== 'string' || !PLAIN_UINT.test(body.leverage) || +body.leverage < 1 || +body.leverage > 255) return err(`leverage must be 1-255, got ${body.leverage}`);
      const pp = body.permit_params;
      if (Object.keys(pp).join() !== 'account,signer,nonce,deadline,signature' || typeof pp.nonce !== 'string') fail('permit_params shape');
      if (Buffer.from(pp.signature, 'base64').length !== 65) return err('signature must be 64 or 65 bytes');
      if (!state.leverageAccepts) return err('permit signature mismatch', 403);
      state.leverage = Number(body.leverage);
      return reply({});
    }
    return fail(`unknown POST ${path}`);
  }

  async function handleGet(u) {
    const path = u.pathname;
    if (path === '/v1/auth/eip712-domain') return reply({ name: 'RISEx', version: '1', chain_id: '4153', verifying_contract: domain.verifyingContract });
    if (path === '/v1/system/config') {
      return reply({ addresses: { router: RX_ROUTER, perps_manager: RX_PERPS_MANAGER, auth: RX_AUTH }, is_maintenance_mode: state.maintenanceMode, maintenance_message: 'upgrade' });
    }
    if (path.startsWith('/v1/nonce-state/')) return reply({ ...state.nonceState, bitmap: '0x0' });
    if (path === '/v1/markets') {
      const d = fixture('risex-markets.json').data;
      if (state.fundingRate !== null) d.markets = d.markets.map((m) => (Number(m.market_id) === marketId ? { ...m, current_funding_rate: String(state.fundingRate) } : m));
      return reply(d);
    }
    if (path === '/v1/orderbook') {
      if (u.searchParams.get('market_id') !== String(marketId)) fail(`orderbook market_id ${u.searchParams.get('market_id')}`);
      const lv = (rows) => rows.map(([price, quantity]) => ({ price: String(price), quantity: String(quantity), order_count: 1 }));
      return reply({ ...fixture('risex-orderbook.json').data, bids: lv(state.bids), asks: lv(state.asks) });
    }
    if (path === '/v1/orders/open') {
      const q = Object.fromEntries(u.searchParams);
      for (const k of Object.keys(q)) if (!['account', 'market_id'].includes(k)) fail(`${path}: unknown query param ${k}`);
      if (q.account?.toLowerCase() !== account.toLowerCase()) fail(`${path}: account query must be the main account`);
      if (!/^\d+$/.test(q.market_id ?? '')) fail(`${path}: market_id is required`);
      if (state.openOrdersDown) return err('down', 503);
      const rows = Number(q.market_id) === marketId && !state.hideOpenOrders ? state.openOrders.map(({ _left, ...o }) => o) : [];
      return reply({ orders: rows, market_id: q.market_id, account, total_orders: '0' }); // total_orders is "0" even with orders (real quirk)
    }
    if (path === '/v1/trade-history' || path === '/v1/account/funding-payments') {
      const q = Object.fromEntries(u.searchParams);
      for (const k of Object.keys(q)) if (!['account', 'sorted_by', 'limit', 'page', 'market_id'].includes(k)) fail(`${path}: unknown query param ${k}`);
      if (q.account?.toLowerCase() !== account.toLowerCase()) fail(`${path}: account query must be the main account`);
      if (q.sorted_by !== undefined && !['time', '-time'].includes(q.sorted_by)) return err(`invalid sorted_by ${q.sorted_by}`);
      if (state.tradesDown) return err('down', 503);
      const limit = Math.min(Number(q.limit ?? 50), 100);
      const page = Number(q.page ?? 1);
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(page) || page < 1) return err('bad paging');
      const isTrades = path === '/v1/trade-history';
      const all = isTrades ? state.trades : state.funding;
      const rows = q.sorted_by === 'time' ? [...all].reverse() : all;
      const slice = rows.slice((page - 1) * limit, page * limit);
      const more = page * limit < rows.length;
      return isTrades
        ? reply({ market_id: '0', wallet_address: account, trades: slice, page, has_next_page: more })
        : reply({ account, records: slice, page, has_next_page: more });
    }
    if (path === '/v1/portfolio/details') {
      if (u.searchParams.get('account')?.toLowerCase() !== account.toLowerCase()) fail('account query must be the main account');
      const f = fixture('risex-portfolio.json').data;
      const mine = {
        market_id: String(marketId), market_name: 'XAU/USDC', size: String(state.position), side: 0,
        avg_entry_price: String(state.entryPx), mark_price: '4050.5', unrealized_pnl: '0',
        liquidation_price: state.position === 0 ? '0' : String(state.position > 0 ? 3000 : 5000), leverage: String(state.leverage),
      };
      const summary = { ...f.summary, total_account_value: String(state.accountValue), total_maintenance_margin: String(state.maintenance) };
      for (const k of state.summaryOmit) delete summary[k];
      const full = { ...f.positions[0], ...mine };
      const rows = [full, ...f.positions.filter((p) => p.market_id !== String(marketId))].map((r) => ({ ...r, ...state.rowPatch[r.market_id] }));
      return reply({ ...f, summary, positions: rows });
    }
    return fail(`unknown GET ${path}`);
  }

  async function fetchImpl(url, init = {}) {
    const u = new URL(url);
    requests.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.hostname !== 'api.rise.trade') fail(`wrong host ${u.hostname}`);
    if (state.httpStatusNext) {
      const s = state.httpStatusNext;
      state.httpStatusNext = null;
      return err('gateway', s);
    }
    if (init.method === 'POST') return handlePost(u.pathname, JSON.parse(init.body));
    return handleGet(u);
  }

  return { fetchImpl, requests, state, fillResting };
}

/**
 * Keeps the event loop alive while a test awaits a promise only a timer can settle. AbortSignal.timeout() (used by
 * withTimeout) does not hold the loop in Node 22, so node:test would cancel that test and every later one in the file.
 * Returns the function that releases it; call it in a finally.
 */
export function keepAlive() {
  const h = setInterval(() => {}, 1000);
  return () => clearInterval(h);
}
