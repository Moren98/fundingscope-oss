// RiseX signed-write client: resolves the permit inputs from the API, signs with the session signer key
// and POSTs. Only reached from the guarded --live CLI path. Mirrors perp-farming-bot's RisexClient, which
// trades on mainnet — the lessons it paid for are kept here:
//   - permit target is addresses.router (SDK priority); perps_manager signs fine but the venue rejects it
//   - signatures go in base64; nonce is a bitmap (anchor + index), never reused
//   - signed writes are serialised: two concurrent orders read the same nonce and the venue drops one
//   - prefetchNonce() adelanta la lectura de nonce-state (~245 ms) para el SIGUIENTE permiso: se usa como mucho una vez, caduca
//     pronto, la invalida cualquier escritura firmada y un reintento por choque de nonce nunca la usa (siempre relee)

import { AbiCoder, Signature, Wallet, keccak256 } from 'ethers';
import { RISEX_REST } from './config.js';
import { placeOrderHashV3, cancelOrderHashV3, cancelAllHashV3, signVerifyWitness, nextBitmapNonce } from './risex-signing.js';

const PERMIT_WINDOW_SEC = 60;
const MAX_NONCE_RETRIES = 3;
const NONCE_PREFETCH_TTL_MS = 5000;
// Another process signing on the same account can take the index we just read: re-read nonce-state and re-sign.
const isNonceError = (e) => /nonce/i.test(e?.message ?? '') && /(used|invalid|reuse|already|consumed)/i.test(e?.message ?? '');
const VERIFY_SIGNATURE_TYPES = {
  VerifySignature: [
    { name: 'account', type: 'address' }, { name: 'target', type: 'address' }, { name: 'hash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
};

export class RiseXClient {
  /** @param {{ account: string, signerKey: string, rest?: string, fetchImpl?: typeof fetch, now?: () => number }} o */
  constructor({ account, signerKey, rest = RISEX_REST, fetchImpl = fetch, now = Date.now, nonceTtlMs = NONCE_PREFETCH_TTL_MS }) {
    if (!account || !signerKey) throw new Error('RiseX client needs FS_RISEX_ACCOUNT and FS_RISEX_SIGNER_KEY');
    this.account = account;
    this.signerKey = signerKey;
    this.signer = new Wallet(signerKey).address;
    this.rest = rest.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.now = now;
    this.domain = null;
    this.target = null;
    this.lastNonce = null;
    this.queue = Promise.resolve();
    this.nonceTtlMs = nonceTtlMs;
    this.prefetched = null; // { at, writes, promise }: lectura adelantada de nonce-state, de un solo uso
    this.writes = 0; // se incrementa al terminar cada intento de escritura firmada: invalida toda precarga lanzada antes
  }

  async get(path) {
    const res = await this.fetch(`${this.rest}${path}`);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw httpError(`RiseX GET ${path} → HTTP ${res.status}: ${JSON.stringify(body)}`, res.status, body);
    return body?.data ?? body;
  }

  async post(path, payload) {
    const res = await this.fetch(`${this.rest}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw httpError(`RiseX ${path} rejected: HTTP ${res.status} ${JSON.stringify(body)}`, res.status, body);
    return body?.data ?? body;
  }

  async resolveDomain() {
    if (!this.domain) {
      const d = await this.get('/v1/auth/eip712-domain');
      this.domain = { name: d.name, version: d.version, chainId: Number(d.chain_id), verifyingContract: d.verifying_contract };
    }
    return this.domain;
  }

  /** The permit target must be the UniversalRouter, never an orders manager. */
  async resolveTarget() {
    const cfg = await this.get('/v1/system/config');
    if (cfg.is_maintenance_mode) {
      throw Object.assign(new Error(`RiseX is in maintenance: ${cfg.maintenance_message || 'no message'}`), { maintenance: true });
    }
    if (!this.target) {
      const a = cfg.addresses ?? {};
      this.target = a.router;
      if (!this.target) throw new Error('RiseX system/config has no UniversalRouter address');
    }
    return this.target;
  }

  /**
   * Lee ya el estado del nonce y lo deja para el SIGUIENTE permit() (ahorra esa lectura en la pata de cobertura). Nunca lanza:
   * si falla, el permit lee como siempre. Devuelve una promesa que se resuelve cuando termina la lectura (el llamador no necesita esperarla).
   */
  prefetchNonce() {
    const entry = { at: this.now(), writes: this.writes, promise: null };
    entry.promise = Promise.resolve().then(() => this.get(`/v1/nonce-state/${this.account}`)).catch(() => null);
    this.prefetched = entry;
    return entry.promise.then(() => undefined);
  }

  /** La precarga vigente (la saca: uso único) o null si no hay, caducó o alguna escritura firmada terminó desde que se lanzó. */
  takePrefetched() {
    const entry = this.prefetched;
    this.prefetched = null;
    if (!entry || entry.writes !== this.writes || this.now() - entry.at > this.nonceTtlMs) return null;
    return entry;
  }

  /** Espera la lectura adelantada como mucho lo que le queda de vida (una lectura colgada no frena la orden). Estado o null. */
  async awaitPrefetched(entry) {
    const left = this.nonceTtlMs - (this.now() - entry.at);
    const state = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), Math.max(0, left));
      timer.unref?.();
      entry.promise.then((st) => { clearTimeout(timer); resolve(st); });
    });
    // otra escritura pudo terminar mientras tanto: el estado ya no es de fiar
    return state && entry.writes === this.writes ? state : null;
  }

  /**
   * Build the v3 permit for an action hash. `timing` (opcional) recibe permitMs (nonce y firma listos, desde `t0`) y noncePre.
   * `fresh`: ignora cualquier precarga y relee (reintento por choque de nonce).
   */
  async permit(hash, { fresh = false, timing = null, t0 = null } = {}) {
    // la precarga se saca ya (uso único), antes de cualquier espera
    const entry = fresh ? null : this.takePrefetched();
    if (fresh) this.prefetched = null;
    const domain = await this.resolveDomain();
    // system/config (chequeo de mantenimiento) y nonce-state son dos lecturas independientes de ~245 ms: salen a la vez. El chequeo
    // sigue haciéndose en cada permiso y sigue cortando antes de firmar; el catch vacío solo evita un rechazo sin dueño.
    const nonceP = entry ? null : this.get(`/v1/nonce-state/${this.account}`);
    nonceP?.catch(() => {});
    const target = await this.resolveTarget();
    let picked = null;
    if (entry) {
      const state = await this.awaitPrefetched(entry);
      if (state && Number.isFinite(Number(state.nonce_anchor)) && Number.isFinite(Number(state.current_bitmap_index))) {
        try { picked = { next: nextBitmapNonce(state, this.lastNonce), pre: true }; } catch { picked = null; } // estado raro: se relee
      }
    }
    if (!picked) {
      const state = await (nonceP ?? this.get(`/v1/nonce-state/${this.account}`));
      picked = { next: nextBitmapNonce(state, this.lastNonce), pre: false };
    }
    const { anchor, bitmap } = picked.next;
    this.lastNonce = { anchor, bitmap };
    const deadline = Math.floor(this.now() / 1000) + PERMIT_WINDOW_SEC;
    const signature = await signVerifyWitness(this.signerKey, domain, {
      account: this.account, target, hash, nonceAnchor: anchor, nonceBitmap: bitmap, deadline,
    });
    if (timing) { timing.permitMs = this.now() - (t0 ?? this.now()); timing.noncePre = picked.pre ? 1 : 0; }
    return { account: this.account, signer: this.signer, nonce_anchor: anchor, nonce_bitmap_index: bitmap, deadline, signature };
  }

  /**
   * One signed write at a time: permit + POST happen under the same slot. A nonce collision re-signs with a fresh index (max 3 retries).
   * `timing` (opcional) se va rellenando: queueMs (esperando el turno), permitMs, postMs (respuesta recibida, desde `t0`) y retries.
   */
  signedPost(path, hash, body, permitKey = 'permit', makePermit = (h, o) => this.permit(h, o), timing = null, t0 = this.now()) {
    const run = this.queue.then(async () => {
      if (timing) timing.queueMs = this.now() - t0;
      for (let attempt = 0; ; attempt++) {
        try {
          const permit = await makePermit(hash, { fresh: attempt > 0, timing, t0 });
          const res = await this.post(path, { ...body, [permitKey]: permit });
          if (timing) { timing.postMs = this.now() - t0; timing.retries = attempt; }
          return res;
        } catch (e) {
          if (timing) { timing.postMs = this.now() - t0; timing.retries = attempt; }
          if (attempt >= MAX_NONCE_RETRIES || !isNonceError(e)) throw e;
        } finally {
          this.writes++; // el nonce pudo gastarse: ninguna lectura anterior a este punto vale ya
          this.prefetched = null;
        }
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Cancel ONE resting order. orderId = the hex `order_id` of the order (goes in the body); restingOrderId = the venue's
   * `resting_order_id` from GET /v1/orders/open (goes in the action HASH, not the hex id; the venue answers
   * SignerNotAuthorized when the hash is built from anything else). Verified live 2026-11-03: -> { tx_hash, block_number, success: true }.
   */
  cancelOrder(marketId, orderId, restingOrderId) {
    return this.signedPost('/v1/orders/cancel', cancelOrderHashV3(marketId, BigInt(restingOrderId)), { market_id: marketId, order_id: orderId });
  }

  /** Cancel every resting order of a market (marketId 0 = all markets). */
  cancelAll(marketId) {
    return this.signedPost('/v1/orders/cancel-all', cancelAllHashV3(marketId), { market_id: marketId });
  }

  /**
   * POST /v1/account/leverage with the legacy VerifySignature permit (single ns nonce). The venue currently answers
   * 403 "permit signature mismatch" (see perp-farming-bot RisexAdapter.set_account_leverage); callers must expect it.
   * `leverage` is the plain 1-255 multiplier, in the hash and in the body.
   */
  setLeverage(marketId, leverage) {
    const hash = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'uint128'], [marketId, leverage]));
    return this.signedPost('/v1/account/leverage', hash, { market_id: marketId, leverage: String(leverage) }, 'permit_params', async (h) => {
      const domain = await this.resolveDomain();
      const target = await this.resolveTarget();
      const nonce = BigInt(this.now()) * 1_000_000n;
      const deadline = Math.floor(this.now() / 1000) + PERMIT_WINDOW_SEC;
      const raw = await new Wallet(this.signerKey).signTypedData(domain, VERIFY_SIGNATURE_TYPES,
        { account: this.account, target, hash: h, nonce, deadline });
      const signature = Buffer.from(Signature.from(raw).serialized.slice(2), 'hex').toString('base64');
      return { account: this.account, signer: this.signer, nonce: String(nonce), deadline, signature };
    });
  }

  /** Sign and submit a /v1/orders/place body as built by buildRiseXOrder (its dry-run permit is replaced). */
  async placeOrder(body, timing = null, t0 = this.now()) {
    const { permit, ...order } = body;
    return this.signedPost('/v1/orders/place', orderHashFromBody(order), order, 'permit', undefined, timing, t0);
  }

  /** Sign without sending (sign demo). Consumes a local nonce slot only. */
  async signOrder(body) {
    const { permit, ...order } = body;
    try {
      return { ...order, permit: await this.permit(orderHashFromBody(order)) };
    } finally {
      this.writes++; // consume un hueco de nonce local: invalida la precarga
      this.prefetched = null;
    }
  }
}

function httpError(message, status, body) {
  return Object.assign(new Error(message), { status, body });
}

/** The v3 action hash for a /v1/orders/place body (snake_case API fields). */
export const orderHashFromBody = (body) => placeOrderHashV3({
  marketId: body.market_id, sizeSteps: body.size_steps, priceTicks: body.price_ticks, side: body.side,
  orderType: body.order_type, timeInForce: body.time_in_force, postOnly: body.post_only, reduceOnly: body.reduce_only,
  stpMode: body.stp_mode, builderId: body.builder_id, clientOrderId: BigInt(body.client_order_id ?? 0), ttlUnits: body.ttl_units,
});
