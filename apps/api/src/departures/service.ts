/**
 * A member sending their own USDC to an address on another chain: an approval of the exact amount, then the burn, each
 * under their passkey. The server builds both calls from the stored terms and takes no contract, function or XDR.
 *
 * One burn per transfer: a new burn is prepared only while none was sent, or the one sent provably moved nothing. The
 * allowance is for the exact amount, so a second burn would also need a second approval. Never part of leaving a group.
 * Who may ask follows ordinary account payments: any signed-in session, and the money moves only on the passkey's
 * signature over the exact call.
 */
import { createHash, randomBytes } from "node:crypto";
import { nativeToScVal, Address } from "@stellar/stellar-sdk";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { departureTerms, type DepartureFollower, type DepartureRow } from "@sync-stellar/funding";
import { signingContext, submitApproval, type Approval, type Approvals, type SponsorFactory } from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import {
  chainOf, departureApproveCall, departureAtoms, departureBurnCall, departureRecipient, DEPARTURE_SECONDS, EVM_CHAINS, manualMint,
  quoteForwardFee, STELLAR, type DepartureCall,
} from "@sync-stellar/plugin-cctp";
import type { Departure, DepartureSigning } from "@sync-stellar/schemas";
import type { DeparturesPort } from "./port.ts";

export interface DeparturesDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly follower: DepartureFollower;
  /** The server's setting: which chains are switched on. */
  readonly gate: { open(domain: number): boolean };
  /** Whether that chain and Stellar still show the pinned code. */
  readonly pinned: (domain: number) => Promise<boolean>;
  /** The member's passkey account, only while its code and rules on chain match their passkeys. */
  readonly ownAccount: (userId: string) => Promise<string | null>;
  /** Without a fee sponsor nothing can be sent. What was sent is still shown. */
  readonly signing?: {
    approvals: Pick<Approvals, "choose" | "prepare" | "check" | "complete">; sponsorFor: SponsorFactory; origin: string;
    /** The one send of a completed approval; the sponsor's unless a test says otherwise. */
    send?: typeof submitApproval;
  };
  /** USDC held and allowed to Circle's token messenger, read now. */
  readonly holdings?: { balance(holder: string): Promise<bigint>; allowance(holder: string): Promise<bigint> };
  readonly fee?: (domain: number, amountAtoms: bigint, level?: "cap" | "floor") => Promise<bigint>;
}

/** About four hours of ledgers: time to sign the burn after the approval. An allowance left over ends by itself. */
const APPROVAL_LEDGERS = 2_880;
/** Less than a cent arriving is not worth a transfer. */
const MIN_ARRIVES_ATOMS = 100_000n;

export function createDeparturesPort(deps: DeparturesDeps): DeparturesPort {
  const { pool, client, follower } = deps;
  const networkId = client.network.networkId;
  const quoteFee = deps.fee ?? ((domain: number, amount: bigint, level?: "cap" | "floor") => quoteForwardFee(domain, amount, fetch, level));

  const dto = async (r: DepartureRow): Promise<Departure> => {
    const chain = chainOf(r.domain);
    const fee = r.fee_atoms ?? r.max_fee_atoms;
    // When the burn was settled, near enough: "late" is counted from here, not from when the terms were made.
    const left = r.burn_tx ? (await pool.query<{ at: Date }>("SELECT updated_at AS at FROM executions WHERE tx_hash = $1", [r.burn_tx])).rows[0]?.at : undefined;
    return {
      ...(left ? { sentAt: left.toISOString() } : {}),
      id: r.id, state: r.state, domain: r.domain, chainId: chain.chainId, chainName: chain.name, recipient: r.recipient,
      amountAtoms: r.amount_atoms, feeAtoms: fee, arrivesAtoms: String(BigInt(r.amount_atoms) - BigInt(fee)), feeFinal: r.fee_atoms !== null,
      expectedSeconds: DEPARTURE_SECONDS[r.domain]!, createdAt: r.created_at.toISOString(), burnTxHash: r.burn_tx, mintTxHash: r.forward_tx,
      // Circle signed it and gave up sending it on: said at once, so the person is not left waiting.
      reason: r.state === "ATTESTED" && r.forward_state === "FAILED" ? "NOT_FORWARDED" : r.reason,
      manual: r.state === "ATTESTED" ? manualMint(r.domain, r.message!, r.attestation!) : null,
    };
  };

  async function owned(userId: string, id: string): Promise<DepartureRow> {
    const row = await follower.load(id);
    if (row.user_id !== userId) throw new Refusal("RESOURCE_NOT_FOUND");
    return row;
  }
  /** Looking at it may move it on; a node that does not answer leaves it as it was. */
  const seen = (row: DepartureRow) => follower.refresh(row.id).catch(() => row);

  async function open(domain: number): Promise<void> {
    if (!deps.gate.open(domain) || !deps.signing) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "CCTP_ROUTE_DISABLED" });
    if (!(await deps.pinned(domain))) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "pins" });
  }

  async function account(userId: string): Promise<string> {
    const found = await deps.ownAccount(userId);
    if (!found) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "account" });
    return found;
  }

  const holdings = deps.holdings ?? {
    balance: async (holder: string) => (await readContract(client, STELLAR.usdc, "balance", [Address.fromString(holder).toScVal()])).value as bigint,
    allowance: async (holder: string) => (await readContract(client, STELLAR.usdc, "allowance",
      [Address.fromString(holder).toScVal(), nativeToScVal(STELLAR.tokenMessengerMinter, { type: "address" })])).value as bigint,
  };

  async function byKey(userId: string, key: string): Promise<DepartureRow | null> {
    const { rows } = await pool.query<DepartureRow>("SELECT * FROM departures WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
    return rows[0] ?? null;
  }

  /** Refused once Circle asks more than was agreed (its middle quote): the burn would be made and might not be minted for them. */
  async function stillEnough(row: DepartureRow): Promise<void> {
    if ((await quoteFee(row.domain, BigInt(row.amount_atoms), "floor")) > BigInt(row.max_fee_atoms)) throw new Refusal("PAYMENT_CHANGED", { field: "fee" });
  }

  return {
    async list(userId) {
      const chains = await Promise.all(EVM_CHAINS.map(async (c) => {
        if (!(await open(c.domain).then(() => true, () => false))) return null;
        return { domain: c.domain, chainId: c.chainId, name: c.name, expectedSeconds: DEPARTURE_SECONDS[c.domain]! };
      }));
      // An APPROVE that was never signed moved nothing and is kept out of the list after a day.
      const { rows } = await pool.query<DepartureRow>(
        `SELECT * FROM departures WHERE user_id = $1 AND network_id = $2 AND (state <> 'APPROVE' OR created_at > now() - interval '1 day')
          ORDER BY created_at DESC LIMIT 50`, [userId, networkId]);
      return { chains: chains.filter((c) => c !== null), departures: await Promise.all(rows.map(dto)) };
    },

    async create(userId, key, input) {
      const requestHash = createHash("sha256").update(JSON.stringify([input.domain, input.recipient, input.amountAtoms])).digest("hex");
      const repeated = async () => {
        const found = await byKey(userId, key);
        if (found && found.request_hash !== requestHash) throw new Refusal("IDEMPOTENCY_CONFLICT");
        return found && dto(found);
      };
      const before = await repeated();
      if (before) return before;
      await open(input.domain);
      const recipient = departureRecipient(input.recipient);
      const amount = departureAtoms(BigInt(input.amountAtoms));
      const own = await account(userId);
      const fee = await quoteFee(input.domain, amount);
      if (amount - fee < MIN_ARRIVES_ATOMS) throw new Refusal("REQUEST_INVALID", { field: "amountBelowFee" });
      if ((await holdings.balance(own)) < amount) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "USDC" });
      await pool.query(
        `INSERT INTO departures (id, user_id, network_id, idempotency_key, request_hash, account, domain, recipient, amount_atoms, max_fee_atoms, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'APPROVE') ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
        [randomBytes(32).toString("hex"), userId, networkId, key, requestHash, own, input.domain, recipient, String(amount), String(fee)]);
      return (await repeated())!;
    },

    async get(userId, id) {
      return dto(await seen(await owned(userId, id)));
    },

    async prepare(userId, id, choice) {
      let row = await owned(userId, id);
      row = await seen(row);
      if (row.state !== "APPROVE" && row.state !== "BURN") throw new Refusal("PAYMENT_STATE", { state: row.state });
      await open(row.domain);
      const { approvals, origin } = deps.signing!;
      // Money goes only out of the account the terms were made for, as it is today.
      if ((await account(userId)) !== row.account) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "account" });
      await stillEnough(row);
      if ((await holdings.balance(row.account)) < BigInt(row.amount_atoms)) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "USDC" });
      // An allowance that ran out, or was replaced by a later transfer's, is asked for again.
      if (row.state === "BURN" && (await holdings.allowance(row.account)) < BigInt(row.amount_atoms)) row = await follower.move(row, { state: "APPROVE" });
      const step = row.state === "APPROVE" ? "APPROVE" as const : "BURN" as const;
      const call: DepartureCall = step === "APPROVE"
        ? departureApproveCall(departureTerms(row), (await (await client.rpc()).getLatestLedger()).sequence + APPROVAL_LEDGERS)
        : departureBurnCall(departureTerms(row));
      const credential = await approvals.choose(userId, choice);
      if (!credential) throw new Refusal("SIGNATURE_INVALID");
      const approval = await approvals.prepare({
        userId, credentialId: credential.credentialId, contract: call.contract, fn: call.fn, args: call.args.map((a) => a.val),
      }, origin);
      const { rowCount } = await pool.query(
        "UPDATE departures SET pending_operation = $3, pending_approval = $4, updated_at = now() WHERE id = $1 AND state = $2",
        [row.id, step, approval.challengeId, JSON.stringify(approval)]);
      if (!rowCount) throw new Refusal("PAYMENT_PENDING");
      const context = signingContext(approval);
      return {
        operationId: approval.challengeId, step,
        invocation: { contract: call.contract, function: call.fn, args: call.args.map(({ name, type, value }) => ({ name, type, value })), subInvocations: [] },
        networkId, signingPayload: Buffer.from(approval.authDigest, "hex").toString("base64url"), expiresAt: approval.expiresAt,
        credentialId: credential.credentialId, rpId: context.rpId, allowCredentials: context.allowCredentials, authorization: context.authorization,
      } satisfies DepartureSigning;
    },

    async sign(userId, sessionId, id, input) {
      const row = await owned(userId, id);
      // Asked again for what is being looked for: only what became of it is said. Nothing is sent twice.
      if (row.sent_operation === input.operationId) return dto(await seen(row));
      if (row.pending_operation !== input.operationId || (row.state !== "APPROVE" && row.state !== "BURN")) {
        throw new Refusal("PAYMENT_STATE", { state: row.state });
      }
      if (!deps.signing) throw new Refusal("CAPABILITY_UNAVAILABLE", { field: "sponsor" });
      const { approvals, sponsorFor, origin } = deps.signing;
      const approval = row.pending_approval as Approval;
      // A wrong signature is refused as that, before anything is read or used up.
      await approvals.check(approval, input.signature, { userId });
      await open(row.domain);
      if (row.state === "BURN") await stillEnough(row);
      const signed = await approvals.complete(approval, input.signature, { userId, origin });
      const next = row.state === "APPROVE" ? "APPROVING" : "BURNING";
      // Taken before the send, so that no other call of this transfer can be prepared or sent beside it.
      const taken = await pool.query<DepartureRow>(
        `UPDATE departures SET state = $3, sent_operation = pending_operation, expiry_ledger = $4, pending_operation = NULL, pending_approval = NULL,
           reason = NULL, updated_at = now() WHERE id = $1 AND state = $2 AND pending_operation = $5 RETURNING *`,
        [row.id, row.state, next, approval.signatureExpirationLedger, input.operationId]);
      if (!taken.rows[0]) return dto(await seen(await owned(userId, id)));
      let failed: unknown;
      try {
        await (deps.signing.send ?? submitApproval)(sponsorFor, approval, signed, sessionId);
      } catch (error) {
        failed = error;
      }
      let after = await seen(taken.rows[0]);
      if (failed) {
        // Refused before anything was recorded or sent: the member may sign it again. A send that may have gone out is
        // followed instead, and this answer says so.
        const { rowCount } = await pool.query("SELECT 1 FROM executions WHERE action_key IN ($1, $1 || ':exit') AND (state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN','CONFIRMED','RECONCILED') OR attempts > 0)",
          [`sponsor:${userId}:${input.operationId}`]);
        if (!rowCount) {
          after = await follower.move(after, { state: row.state, sent_operation: null, expiry_ledger: null });
          throw failed;
        }
      }
      return dto(after);
    },
  };
}
