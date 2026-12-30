/**
 * EURC out of a member's own passkey account: the token's `transfer`, the account as sender, signed with their passkey
 * and paid for as every call that account signs is (the sponsor, fee payer only, ordinary quota). The sponsor can sign
 * nothing for anyone: what moves is what the passkey signed. Sent once; afterwards the hash says what became of it.
 *
 * It asks for no feature to be switched on and reads nothing about the coin's issuer: this is the member's way to move
 * what left a group. Without this server the same transfer is made with scripts/try/exit-own-fee-payer.ts
 * (docs/EXITS.md).
 */
import { createHash } from "node:crypto";
import { nativeToScVal, Address } from "@stellar/stellar-sdk";
import { readContract, type ChainClient, type ExecutionRecord } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { signingContext, submitApproval, type AccountBindings, type Approval, type Approvals, type SponsorFactory } from "@sync-stellar/identity";
import { createExecutionStore, withAdvisoryLockIfFree, type Pool } from "@sync-stellar/ledger";
import { EURC } from "@sync-stellar/registry";
import { record } from "@sync-stellar/requests";
import type { AccountSendDto, CreateAccountSendRequest, SubmitSignatureRequest } from "@sync-stellar/schemas";
import { sending } from "../adapters/identity.ts";
import { transactionOf } from "../adapters/executions.ts";
import { requireStrongSession } from "../private/guard.ts";
import type { Caller } from "../private/port.ts";
import { walletChain } from "../wallet-send/chain.ts";
import type { AccountSendPort } from "./port.ts";

export interface AccountSendDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  readonly origin: string;
  readonly approvals: Pick<Approvals, "choose" | "prepare" | "complete">;
  readonly sponsorFor: SponsorFactory;
  readonly bindings: Pick<AccountBindings, "requireVerified">;
  /** Looks a sent transaction up by its hash. Never sends. */
  readonly reconcile: (executionId: string) => Promise<ExecutionRecord>;
}

interface Row {
  id: string; user_id: string; request_hash: string; effect_hash: string; source: string; destination: string; person_id: string | null;
  atoms: string; approval: Approval; expires_at: Date;
}

const UUID = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Signed bytes may exist and nothing has settled them. */
const UNSETTLED = ["SIGNED_PERSISTED", "SUBMITTED", "UNKNOWN"];
const actionKey = (userId: string, id: string) => `sponsor:${userId}:${id}`;

export function createAccountSends(deps: AccountSendDeps): AccountSendPort & { tick(): Promise<string[]> } {
  const { pool, client, approvals, bindings } = deps;
  const networkId = client.network.networkId;
  const chain = walletChain(client);
  const store = createExecutionStore(pool);

  async function own(userId: string, id: string): Promise<Row> {
    const row = UUID.test(id)
      ? (await pool.query<Row>("SELECT * FROM account_sends WHERE id = $1 AND user_id = $2 AND network_id = $3", [id, userId, networkId])).rows[0] : undefined;
    // Somebody else's does not exist for this caller.
    if (!row) throw new Refusal("RESOURCE_NOT_FOUND");
    return row;
  }

  async function execution(row: Row): Promise<ExecutionRecord | null> {
    const found = (await pool.query<{ id: string }>("SELECT id FROM executions WHERE action_key = $1", [actionKey(row.user_id, row.id)])).rows[0];
    if (!found) return null;
    const current = await store.get(found.id);
    return UNSETTLED.includes(current.state) ? deps.reconcile(current.id).catch(() => current) : current;
  }

  /** The history line, once, from the confirmed transaction. A contact paid by name has it in the chat too. */
  async function receipt(row: Row, sent: ExecutionRecord): Promise<void> {
    const ledger = sent.effect?.ledger;
    if (typeof ledger !== "number" || !sent.txHash) return;
    const at = (await pool.query<{ updated_at: Date }>("SELECT updated_at FROM executions WHERE id = $1", [sent.id])).rows[0]!.updated_at;
    const member = row.person_id
      ?? (await pool.query<{ id: string }>("SELECT id FROM users WHERE smart_account = $1 AND network_id = $2", [row.destination, networkId])).rows[0]?.id ?? null;
    await record(pool, {
      networkId, intentId: sha(["account-send", row.id]), txHash: sent.txHash, ledger, landedBy: at.toISOString(), payerId: row.user_id,
      recipientId: member, payerAddress: row.source, recipientAddress: row.destination, assetId: EURC.id, atoms: row.atoms, fee: null, reference: null,
    });
  }

  async function view(row: Row): Promise<AccountSendDto> {
    const sent = await execution(row);
    const live = row.expires_at.getTime() > Date.now();
    const transaction = sent ? transactionOf(sent) : null;
    let state: AccountSendDto["state"] = live ? "PREPARED" : "EXPIRED";
    if (transaction) state = transaction.finality;
    // Never signed by the fee payer and the approval's time over: nothing can land.
    if (sent && !live && ["PROPOSED", "VALIDATED", "RESERVED", "SIMULATED"].includes(sent.state)) state = "EXPIRED";
    if (state === "CONFIRMED") await receipt(row, sent!).catch(() => {});
    return {
      id: row.id, state, source: row.source, destination: row.destination, personId: row.person_id, asset: "EURC", amountAtoms: row.atoms,
      expiresAt: row.expires_at.toISOString(), transaction,
      approval: state === "PREPARED" ? {
        networkId,
        invocation: {
          contract: EURC.contract, function: "transfer", subInvocations: [],
          args: [
            { name: "from", type: "address", value: row.source }, { name: "to", type: "address", value: row.destination },
            { name: "amount", type: "i128", value: row.atoms },
          ],
        },
        signingPayload: Buffer.from(row.approval.authDigest, "hex").toString("base64url"), expiresAt: row.approval.expiresAt,
        credentialId: row.approval.credentialId, ...signingContext(row.approval),
      } : null,
    };
  }

  /** Who may be paid: an accepted contact's proven account, a member's account, or a classic account that can take it. */
  async function destinationOf(userId: string, payee: CreateAccountSendRequest["payee"]): Promise<{ destination: string; personId: string | null }> {
    if (payee.type === "PERSON") {
      // A stranger, a blocker and nobody at all answer alike.
      const contact = await pool.query(
        `SELECT 1 FROM contacts c WHERE c.a = least($1::uuid, $2::uuid) AND c.b = greatest($1::uuid, $2::uuid)
           AND NOT EXISTS (SELECT 1 FROM blocks x WHERE (x.blocker = $1 AND x.blocked = $2) OR (x.blocker = $2 AND x.blocked = $1))`, [userId, payee.personId]);
      if (payee.personId === userId || !contact.rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
      const account = (await pool.query<{ smart_account: string | null }>(
        "SELECT smart_account FROM users WHERE id = $1 AND network_id = $2", [payee.personId, networkId])).rows[0]?.smart_account;
      if (!account || await bindings.requireVerified(payee.personId) !== account) throw new Refusal("RECIPIENT_NOT_ACTIVATED");
      return { destination: account, personId: payee.personId };
    }
    if (payee.address.startsWith("G")) return { destination: payee.address, personId: null };
    // A contract that is not a member's proven account may have no way to give money back.
    const member = (await pool.query<{ id: string }>("SELECT id FROM users WHERE smart_account = $1 AND network_id = $2", [payee.address, networkId])).rows[0];
    if (!member || await bindings.requireVerified(member.id) !== payee.address) throw new Refusal("RECIPIENT_CANNOT_RECEIVE");
    return { destination: payee.address, personId: null };
  }

  /** Refuses what the network would refuse, and says why in words the member can act on. */
  async function canTake(destination: string, atoms: bigint): Promise<void> {
    if (destination.startsWith("C")) return;
    if (!await chain.account(destination)) throw new Refusal("DESTINATION_MISSING", { field: "EURC" });
    if (await chain.memoRequired(destination)) throw new Refusal("MEMO_REQUIRED");
    if (((await chain.trustline(destination, "EURC"))?.room ?? -1n) < atoms) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "TRUSTLINE" });
  }

  /** Another transfer of the same money that may still land. */
  async function nothingPending(row: Pick<Row, "user_id" | "effect_hash" | "id">): Promise<void> {
    const { rows } = await pool.query<Row>(
      `SELECT s.* FROM account_sends s JOIN executions e ON e.action_key = 'sponsor:' || s.user_id || ':' || s.id
        WHERE s.user_id = $1 AND s.effect_hash = $2 AND s.id <> $3 AND e.state = ANY($4::text[])`,
      [row.user_id, row.effect_hash, row.id, UNSETTLED]);
    for (const other of rows) if (UNSETTLED.includes((await execution(other))?.state ?? "")) throw new Refusal("PAYMENT_PENDING");
  }

  async function holds(account: string, atoms: bigint): Promise<void> {
    let balance: unknown;
    try {
      balance = (await readContract(client, EURC.contract!, "balance", [new Address(account).toScVal()])).value;
    } catch (error) {
      // The balance is archived. It is not read as anything here: the send is then refused until it is awake, which
      // is what offers the member to wake it.
      if (error instanceof Refusal && error.code === "RESTORE_REQUIRED") return;
      throw error;
    }
    if (typeof balance !== "bigint") throw new Refusal("READ_UNAVAILABLE");
    if (balance < atoms) throw new Refusal("NOT_ENOUGH_FUNDS", { field: "EURC" });
  }

  return {
    async create(caller: Caller, key, input) {
      await requireStrongSession(pool, caller);
      const { userId } = caller;
      const requestHash = sha([input.payee, input.asset, input.amountAtoms]);
      const before = async () => {
        const { rows } = await pool.query<Row>("SELECT * FROM account_sends WHERE user_id = $1 AND idempotency_key = $2", [userId, key]);
        if (rows[0] && rows[0].request_hash !== requestHash) throw new Refusal("IDEMPOTENCY_CONFLICT");
        return rows[0] ?? null;
      };
      const repeated = await before();
      if (repeated) return view(repeated);

      const source = await bindings.requireVerified(userId);
      const { destination, personId } = await destinationOf(userId, input.payee);
      if (destination === source) throw new Refusal("RECIPIENT_CANNOT_RECEIVE", { field: "SAME_ADDRESS" });
      const atoms = BigInt(input.amountAtoms);
      await canTake(destination, atoms);
      await holds(source, atoms);
      const effect = sha([source, destination, input.asset, input.amountAtoms]);
      await nothingPending({ id: "00000000-0000-0000-0000-000000000000", user_id: userId, effect_hash: effect });
      const credential = await approvals.choose(userId, { sessionHash: caller.sessionHash });
      if (!credential) throw new Refusal("SIGNATURE_INVALID");
      const approval = await approvals.prepare({
        userId, credentialId: credential.credentialId, contract: EURC.contract!, fn: "transfer",
        args: [new Address(source).toScVal(), new Address(destination).toScVal(), nativeToScVal(atoms, { type: "i128" })],
      }, deps.origin);
      await pool.query(
        `INSERT INTO account_sends (id, user_id, network_id, idempotency_key, request_hash, effect_hash, source, destination, person_id, asset, atoms, approval, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
        [approval.challengeId, userId, networkId, key, requestHash, effect, source, destination, personId, input.asset, input.amountAtoms,
          JSON.stringify(approval), approval.expiresAt]);
      return view((await before())!);
    },

    async get(userId, id) {
      return view(await own(userId, id));
    },

    async submit(caller: Caller, id, assertion: SubmitSignatureRequest) {
      await requireStrongSession(pool, caller);
      const { userId } = caller;
      const row = await own(userId, id);
      // Asked again: what was sent is looked up, and nothing is sent twice.
      if (await execution(row)) return view(row);
      if (row.expires_at.getTime() <= Date.now()) throw new Refusal("OPERATION_EXPIRED");
      const { approval } = row;
      if (approval.contract !== EURC.contract || approval.fn !== "transfer") throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
      // One at a time for a member, so that two approvals of one payment cannot both be sent.
      const locked = await withAdvisoryLockIfFree(pool, `account-send:${userId}`, async () => {
        if (await bindings.requireVerified(userId) !== row.source) throw new Refusal("PAYMENT_CHANGED");
        // A contact removed or blocked, an account that changed and a memo now asked for all stop it here.
        const again = await destinationOf(userId, row.person_id ? { type: "PERSON", personId: row.person_id } : { type: "ADDRESS", address: row.destination });
        if (again.destination !== row.destination) throw new Refusal("PAYMENT_CHANGED");
        await canTake(row.destination, BigInt(row.atoms));
        await nothingPending(row);
        const signed = await approvals.complete(approval, assertion, { userId, origin: deps.origin });
        await sending(pool, actionKey(userId, id), () => submitApproval(deps.sponsorFor, approval, signed, caller.sessionHash))
          // An answer lost after the send is not a refusal: what the hash shows is told below. Old data to wake is one:
          // nothing was sent, and the member has to be told so that they can pay for it.
          .catch(async (error: unknown) => {
            if ((error instanceof Refusal && error.code === "RESTORE_NEEDED") || !await execution(row)) throw error;
          });
      });
      if (!locked.free) throw new Refusal("PAYMENT_PENDING");
      return view(row);
    },

    /** What a lost answer or a restart left: sent transfers are looked up, and confirmed ones get their history line. */
    async tick() {
      const problems: string[] = [];
      const { rows } = await pool.query<Row>(
        `SELECT s.* FROM account_sends s JOIN executions e ON e.action_key = 'sponsor:' || s.user_id || ':' || s.id
          WHERE s.network_id = $1 AND (e.state = ANY($2::text[]) OR (e.state IN ('CONFIRMED','RECONCILED')
            AND NOT EXISTS (SELECT 1 FROM transfer_receipts t WHERE t.network_id = s.network_id AND t.tx_hash = e.tx_hash))) LIMIT 100`,
        [networkId, UNSETTLED]);
      for (const row of rows) await view(row).catch(() => problems.push(`account send ${row.id}: UNAVAILABLE`));
      return problems;
    },
  };
}
