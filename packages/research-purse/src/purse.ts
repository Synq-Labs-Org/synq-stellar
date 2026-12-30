import { createHash } from "node:crypto";
import { Refusal } from "@sync-stellar/domain";
import { withTransaction, type Pool, type Queryable } from "@sync-stellar/ledger";
import {
  PURSE_NETWORK, type PaymentMode, type PurseBalance, type PurseLimits, type Quote, type Receipt, type Reservation,
  type ReservationState, type ResearchPurse, type ServiceGrant, type SessionTerms,
} from "./index.ts";

export interface PurseOptions {
  readonly id: string;
  readonly account: string;
  readonly pool: Pool;
  readonly grants: readonly ServiceGrant[];
  readonly limits: PurseLimits;
  /** The purse's on-chain balance of the payment asset. */
  readonly readBalance: (asset: string) => Promise<bigint>;
  /** The one asset this purse pays in. */
  readonly asset: string;
  readonly now?: () => Date;
}

export function quoteHash(mode: PaymentMode, q: Quote): string {
  const terms: unknown[] = [mode, q.resource, q.method, q.network, q.asset, q.recipient, q.amount.toString()];
  // Appended only when present, so hashes of one-call rows written earlier still match.
  if (q.session) terms.push(q.session.unitPriceAtoms.toString(), q.session.channelWasmHash, q.session.refundWaitingLedgers);
  return createHash("sha256").update(JSON.stringify(terms)).digest("hex");
}

interface StoredTerms { unitPriceAtoms: string; channelWasmHash: string; refundWaitingLedgers: number }
const terms = (t: StoredTerms | null): SessionTerms | null => t && { ...t, unitPriceAtoms: BigInt(t.unitPriceAtoms) };

interface Row {
  request_key: string; purse_id: string; purse_account: string; service_id: string; developer_run: boolean;
  mode: PaymentMode; state: ReservationState; resource: string; method: "GET" | "POST"; network: string; asset: string;
  recipient: string; amount: string; quote_expires_at: Date; quote_hash: string; payment: Record<string, string> | null;
  tx_hash: string | null; valid_until_ledger: string | null; paid_atoms: string | null; settled_ledger: string | null;
  content_hash: string | null; created_at: Date; updated_at: Date;
  session_terms: StoredTerms | null; funded_ledger: string | null;
}

const reservation = (r: Row): Reservation => ({
  requestKey: r.request_key, purseId: r.purse_id, serviceId: r.service_id, mode: r.mode, state: r.state,
  quote: {
    resource: r.resource, method: r.method, network: r.network, asset: r.asset, recipient: r.recipient,
    amount: BigInt(r.amount), expiresAt: r.quote_expires_at,
    ...(r.session_terms ? { session: terms(r.session_terms)! } : {}),
  },
  fundedLedger: r.funded_ledger === null ? null : Number(r.funded_ledger),
  quoteHash: r.quote_hash, payment: r.payment, txHash: r.tx_hash,
  validUntilLedger: r.valid_until_ledger === null ? null : Number(r.valid_until_ledger),
  paidAtoms: r.paid_atoms === null ? null : BigInt(r.paid_atoms), createdAt: r.created_at,
});

const receipt = (r: Row): Receipt => ({
  requestKey: r.request_key, purseId: r.purse_id, purseAccount: r.purse_account, serviceId: r.service_id,
  developerRun: r.developer_run, mode: r.mode, resource: r.resource, network: r.network, asset: r.asset,
  recipient: r.recipient, reservedAtoms: BigInt(r.amount), paidAtoms: BigInt(r.paid_atoms!), quoteHash: r.quote_hash,
  txHash: r.tx_hash!, ledger: Number(r.settled_ledger), contentHash: r.content_hash, settledAt: r.updated_at,
  session: terms(r.session_terms),
});

const HEX32 = /^[0-9a-f]{64}$/;

export function createResearchPurse(options: PurseOptions): ResearchPurse {
  const { id, account, pool, limits, asset } = options;
  const grants = options.grants.map((g) => Object.freeze({ ...g, modes: Object.freeze([...g.modes]) }));
  const now = options.now ?? (() => new Date());
  for (const g of grants) {
    if (g.network !== PURSE_NETWORK || g.asset !== asset) throw new Refusal("GRANT_INVALID", { service: g.id });
    if (g.recipient === account) throw new Refusal("GRANT_INVALID", { service: g.id });
  }

  function check(mode: PaymentMode, quote: Quote): ServiceGrant {
    const grant = grants.find((g) => g.resource === quote.resource && g.method === quote.method && g.modes.includes(mode));
    if (!grant) throw new Refusal("SERVICE_NOT_ALLOWED", { resource: quote.resource.slice(0, 200) });
    const differs = (field: string) => new Refusal("QUOTE_MISMATCH", { field, service: grant.id });
    if (quote.network !== grant.network) throw differs("network");
    if (quote.asset !== grant.asset) throw differs("asset");
    if (quote.recipient !== grant.recipient) throw differs("recipient");
    const at = now().getTime();
    if (!(grant.expiresAt.getTime() > at)) throw new Refusal("GRANT_EXPIRED", { service: grant.id });
    if (!(quote.expiresAt.getTime() > at)) throw new Refusal("QUOTE_EXPIRED", { service: grant.id });
    if (typeof quote.amount !== "bigint" || quote.amount <= 0n) throw differs("amount");
    const callCap = (price: bigint) => {
      if (price > grant.maxPerCall || price > limits.perCall) {
        throw new Refusal("OVER_PER_CALL_CAP", { service: grant.id, amount: price.toString() });
      }
    };
    if (mode !== "MPP_SESSION") {
      if (quote.session) throw differs("session");
      callCap(quote.amount);
      return grant;
    }
    const agreed = grant.session;
    const asked = quote.session;
    if (!agreed || !asked || limits.perSession === undefined) throw differs("session");
    if (asked.unitPriceAtoms !== agreed.unitPriceAtoms || asked.unitPriceAtoms <= 0n) throw differs("unitPrice");
    if (asked.channelWasmHash !== agreed.channelWasmHash) throw differs("channelWasmHash");
    if (!Number.isSafeInteger(asked.refundWaitingLedgers) || asked.refundWaitingLedgers < agreed.minRefundWaitingLedgers) {
      throw differs("refundWaitingLedgers");
    }
    callCap(asked.unitPriceAtoms);
    if (quote.amount < asked.unitPriceAtoms) throw differs("amount");
    if (quote.amount > agreed.maxDeposit || quote.amount > limits.perSession) {
      throw new Refusal("OVER_SESSION_CAP", { service: grant.id, amount: quote.amount.toString() });
    }
    return grant;
  }

  /** held: still open. period/total: what counts against a cap, at the paid amount once known. */
  async function usage(q: Queryable, at: Date): Promise<{ held: bigint; inChannels: bigint; period: bigint; total: bigint }> {
    const since = new Date(at.getTime() - limits.periodSeconds * 1000);
    const { rows } = await q.query<{ held: string; in_channels: string; period: string; total: string }>(
      `SELECT coalesce(sum(amount) FILTER (WHERE state IN ('RESERVED','PAYING','UNCERTAIN') AND funded_ledger IS NULL), 0)::text AS held,
              coalesce(sum(amount) FILTER (WHERE state IN ('PAYING','UNCERTAIN') AND funded_ledger IS NOT NULL), 0)::text AS in_channels,
              coalesce(sum(CASE WHEN state = 'SETTLED' THEN paid_atoms ELSE amount END)
                FILTER (WHERE state <> 'RELEASED' AND (state <> 'SETTLED' OR created_at > $2)), 0)::text AS period,
              coalesce(sum(CASE WHEN state = 'SETTLED' THEN paid_atoms ELSE amount END) FILTER (WHERE state <> 'RELEASED'), 0)::text AS total
       FROM research_reservations WHERE purse_id = $1`, [id, since]);
    const r = rows[0]!;
    return { held: BigInt(r.held), inChannels: BigInt(r.in_channels), period: BigInt(r.period), total: BigInt(r.total) };
  }

  async function find(q: Queryable, requestKey: string, lock = false): Promise<Row | null> {
    const { rows } = await q.query<Row>(
      `SELECT * FROM research_reservations WHERE request_key = $1${lock ? " FOR UPDATE" : ""}`, [requestKey]);
    const row = rows[0];
    if (row && row.purse_id !== id) throw new Refusal("REQUEST_KEY_CONFLICT", { requestKey });
    return row ?? null;
  }

  /** Compare-and-swap on the state, under a row lock. */
  async function move(requestKey: string, from: (row: Row) => boolean, code: string, set: Record<string, unknown>): Promise<Row> {
    return withTransaction(pool, async (client) => {
      const row = await find(client, requestKey, true);
      if (!row) throw new Refusal("RESERVATION_UNKNOWN", { requestKey });
      if (!from(row)) throw new Refusal(code, { requestKey, state: row.state });
      const columns = Object.keys(set);
      const sql = `UPDATE research_reservations SET ${columns.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = $2
                   WHERE request_key = $1 RETURNING *`;
      try {
        const { rows } = await client.query<Row>(sql, [requestKey, now(), ...columns.map((c) => set[c])]);
        return rows[0]!;
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new Refusal("TX_HASH_REUSED", { requestKey });
        throw error;
      }
    });
  }

  return {
    id, account, check,

    async reserve({ requestKey, mode, quote }) {
      const hash = quoteHash(mode, quote);
      const same = (row: Row) => {
        if (row.quote_hash !== hash) throw new Refusal("REQUEST_KEY_CONFLICT", { requestKey });
        return reservation(row);
      };
      const existing = await find(pool, requestKey);
      if (existing) return same(existing);
      const grant = check(mode, quote);
      return withTransaction(pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`research-purse:${id}`]);
        const raced = await find(client, requestKey);
        if (raced) return same(raced);
        const at = now();
        const used = await usage(client, at);
        // Read the chain after the ledger rows: a deposit counted as gone by then is already out of this balance.
        const onChain = await options.readBalance(asset);
        const amount = quote.amount;
        if (used.period + amount > limits.perPeriod) throw new Refusal("OVER_PERIOD_CAP", { amount: amount.toString() });
        if (used.total + amount > limits.total) throw new Refusal("OVER_TOTAL_CAP", { amount: amount.toString() });
        if (used.held + amount > onChain) throw new Refusal("PURSE_INSUFFICIENT", { amount: amount.toString() });
        const { rows } = await client.query<Row>(
          `INSERT INTO research_reservations (request_key, purse_id, purse_account, service_id, developer_run, mode, state,
             resource, method, network, asset, recipient, amount, quote_expires_at, quote_hash, created_at, updated_at, session_terms)
           VALUES ($1,$2,$3,$4,$5,$6,'RESERVED',$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16)
           ON CONFLICT (request_key) DO NOTHING RETURNING *`,
          [requestKey, id, account, grant.id, grant.developerRun, mode, quote.resource, quote.method, quote.network,
            quote.asset, quote.recipient, amount.toString(), quote.expiresAt, hash, at,
            quote.session ? JSON.stringify({ ...quote.session, unitPriceAtoms: quote.session.unitPriceAtoms.toString() }) : null]);
        if (!rows[0]) throw new Refusal("REQUEST_KEY_CONFLICT", { requestKey });
        return reservation(rows[0]);
      });
    },

    async begin(requestKey, attempt) {
      const row = await move(requestKey,
        (r) => r.state === "RESERVED" && r.quote_expires_at.getTime() > now().getTime(), "PAYMENT_NOT_ALLOWED", {
          state: "PAYING", payment: JSON.stringify(attempt.payment), tx_hash: attempt.txHash ?? null,
          valid_until_ledger: attempt.validUntilLedger ?? null,
        });
      return reservation(row);
    },

    async funded(requestKey, proof) {
      if (!Number.isSafeInteger(proof.ledger) || proof.ledger <= 0) throw new Refusal("SETTLEMENT_INVALID", { requestKey });
      const open = (r: Row) => r.mode === "MPP_SESSION" && r.tx_hash === proof.txHash
        && (r.state === "PAYING" || r.state === "UNCERTAIN");
      const existing = await find(pool, requestKey);
      // Already recorded, or already over: nothing to hold either way.
      if (existing && (existing.funded_ledger !== null || (existing.state === "SETTLED" && existing.mode === "MPP_SESSION"))) {
        return reservation(existing);
      }
      return reservation(await move(requestKey, open, "FUNDING_NOT_ALLOWED", { funded_ledger: proof.ledger }));
    },

    async settle(requestKey, proof) {
      if (!HEX32.test(proof.txHash) || !Number.isSafeInteger(proof.ledger) || proof.paidAtoms < 0n) {
        throw new Refusal("SETTLEMENT_INVALID", { requestKey });
      }
      const existing = await find(pool, requestKey);
      if (existing?.state === "SETTLED") {
        if (existing.tx_hash !== proof.txHash) throw new Refusal("SETTLEMENT_CONFLICT", { requestKey });
        return receipt(existing);
      }
      if (existing && proof.paidAtoms > BigInt(existing.amount)) throw new Refusal("SETTLEMENT_OVER_RESERVED", { requestKey });
      // A session's open transaction was stored by begin(); the settling hash is the close, so it replaces it.
      const row = await move(requestKey,
        (r) => (r.state === "PAYING" || r.state === "UNCERTAIN") && (r.mode === "MPP_SESSION" || r.tx_hash === null || r.tx_hash === proof.txHash),
        "SETTLEMENT_NOT_ALLOWED", {
          state: "SETTLED", paid_atoms: proof.paidAtoms.toString(), tx_hash: proof.txHash, settled_ledger: proof.ledger,
          content_hash: proof.contentHash ?? null,
        });
      return receipt(row);
    },

    async release(requestKey, proof) {
      const row = await move(requestKey, (r) => {
        if (proof.kind === "NOT_SENT") return r.state === "RESERVED";
        // A confirmed deposit ends only by settle().
        if (r.funded_ledger !== null || (r.state !== "PAYING" && r.state !== "UNCERTAIN")) return false;
        if (proof.kind === "EXPIRED_UNUSED") return r.valid_until_ledger !== null && proof.observedLedger > Number(r.valid_until_ledger);
        return r.tx_hash === proof.txHash;
      }, "RELEASE_NOT_ALLOWED", { state: "RELEASED", reason: proof.kind });
      return reservation(row);
    },

    async uncertain(requestKey, reason) {
      const row = await move(requestKey, (r) => r.state === "PAYING" || r.state === "UNCERTAIN", "PAYMENT_NOT_ALLOWED",
        { state: "UNCERTAIN", reason: reason.slice(0, 200) });
      return reservation(row);
    },

    async get(requestKey) {
      const row = await find(pool, requestKey);
      return row ? reservation(row) : null;
    },

    async receipt(requestKey) {
      const row = await find(pool, requestKey);
      return row?.state === "SETTLED" ? receipt(row) : null;
    },

    async balance(): Promise<PurseBalance> {
      // Rows first, chain second: see reserve().
      const used = await usage(pool, now());
      const onChain = await options.readBalance(asset);
      const periodRemaining = limits.perPeriod > used.period ? limits.perPeriod - used.period : 0n;
      return {
        onChain, held: used.held, inChannels: used.inChannels, available: onChain > used.held ? onChain - used.held : 0n,
        periodUsed: used.period, periodRemaining, totalUsed: used.total,
      };
    },
  };
}
