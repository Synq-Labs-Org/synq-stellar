/**
 * The account and sponsor ports over packages/identity and packages/sponsor. For both, a `Refusal` promises that nothing
 * was sent; once signed bytes may have left, any failure is rethrown as a plain error so it is treated as unknown.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import {
  acknowledgeEarlier, listCredentials, mayBeAdded, pickSigner, plannedChange, sessionPasskey, setAside, signingContext, submitApproval, type Accounts, type Approval, type Approvals, type Credential, type IdentityService, type SponsorFactory,
} from "@sync-stellar/identity";
import { createExecutionStore, recordedContracts, syncMandates, withAdvisoryLockIfFree, type Pool } from "@sync-stellar/ledger";
import type { AccountDeployment, AccountOperation, Invocation, OperationKind, Passkey, PasskeyList } from "@sync-stellar/schemas";
import { addUnwindConsent } from "@sync-stellar/redemption";
import { deploymentActionPrefix, type DeploymentSponsor } from "@sync-stellar/sponsor";
import { isPublicCode, sponsorRefusal } from "../errors.ts";
import { WAKE_PAYMENT } from "../wake/index.ts";
import type { AccountPort, SponsorPort } from "../ports.ts";
import { transactionOf } from "./executions.ts";

export interface IdentityAdapterDeps {
  readonly pool: Pool;
  readonly client: ChainClient;
  /** The configured web origin, which the HTTP layer has already compared with the request's. */
  readonly origin: string;
  readonly identity: IdentityService;
  readonly approvals: Approvals;
  /** Approvals whose signature stays valid this long. Only for consents that are stored, never sent at once. */
  readonly approvalsFor: (ttlSeconds: number) => Approvals;
  readonly accounts: Accounts;
  readonly deployer: DeploymentSponsor;
  readonly sponsorFor: SponsorFactory;
  /** For the account route's own passkey additions, which a member who lost a passkey needs before leaving. */
  readonly recoverySponsorFor: SponsorFactory;
  /** Whether someone no longer in the chat may still send this kind of operation of this group. */
  readonly holderExit?: (userId: string, groupId: string, kind: string) => Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Internal refusal codes are reported under a public one, with the internal code in `field`. */
function toPublic(cause: unknown): unknown {
  const error = sponsorRefusal(cause);
  if (!(error instanceof Refusal) || isPublicCode(error.code)) return error;
  return new Refusal("REQUEST_INVALID", { field: error.code });
}
const refusing = async <T>(run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    throw toPublic(error);
  }
};

/** True once the execution under this key could have been broadcast. */
async function maybeSent(pool: Pool, actionKey: string): Promise<boolean> {
  // A second attempt from another pool, or another account, is recorded beside the first under the same key with `:exit`.
  const { rows } = await pool.query("SELECT 1 FROM executions WHERE action_key IN ($1, $1 || ':exit') AND (state IN ('SUBMITTED','UNKNOWN','CONFIRMED','RECONCILED') OR attempts > 0)", [actionKey]);
  return rows.length > 0;
}

export async function sending<T>(pool: Pool, actionKey: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refusal && (await maybeSent(pool, actionKey))) throw new Error(`outcome unknown after ${error.code}`);
    throw toPublic(error);
  }
}

const passkeyView = (c: Credential): Passkey => ({ credentialId: c.credentialId, role: c.role, kind: c.kind, active: c.active });

async function operationRow(pool: Pool, userId: string, operationId: string, scope: "ACCOUNT" | "GROUP") {
  if (!UUID.test(operationId)) throw new Refusal("RESOURCE_NOT_FOUND");
  const { rows } = await pool.query<{ approval: Approval; group_id: string | null; kind: string }>(
    "SELECT approval, group_id, kind FROM operations WHERE id = $1 AND user_id = $2 AND (group_id IS NULL) = $3 AND kind <> 'WAKE_PAYMENT'",
    [operationId, userId, scope === "ACCOUNT"]);
  if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
  return rows[0];
}

/** `since` is the database's time from before the chain was read for this approval; the insert's own time when omitted. */
const saveOperation = (pool: Pool, approval: Approval, kind: string, groupId: string | null, subject: string | null = null, since: string | null = null) =>
  pool.query("INSERT INTO operations (id, user_id, group_id, kind, approval, subject, created_at) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))",
    [approval.challengeId, approval.userId, groupId, kind, JSON.stringify(approval), subject, since]);

const signingPayload = (approval: Approval) => Buffer.from(approval.authDigest, "hex").toString("base64url");

export function accountPort(deps: IdentityAdapterDeps): AccountPort {
  const { pool, client, identity, approvals, accounts, deployer, sponsorFor, origin } = deps;
  const store = createExecutionStore(pool);

  async function smartAccount(userId: string): Promise<string | null> {
    return (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account ?? null;
  }

  async function latestDeployment(userId: string) {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM executions WHERE action_key LIKE $1 ORDER BY split_part(action_key, ':', 3)::int DESC LIMIT 1", [`${deploymentActionPrefix(userId)}%`]);
    return rows[0] ? store.get(rows[0].id) : null;
  }

  /** A new attempt only after every earlier one ended without creating anything. */
  async function attempt(userId: string): Promise<string> {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${deploymentActionPrefix(userId)}%`]);
    return String(rows[0]!.n + 1);
  }

  const databaseTime = async () => (await pool.query<{ now: string }>("SELECT now()::text AS now")).rows[0]!.now;

  /**
   * For a change still unknown after the lookup. Once its time window has passed it can never be included, so what the
   * account holds is final, and that settles the change. The execution stays unknown: no inclusion is claimed.
   */
  async function settleFromChain(userId: string, operationId: string, validUntil: number | null): Promise<void> {
    if (validUntil === null) return;
    const latest = await (await client.rpc()).getLatestLedger();
    if (!(Number(latest.closeTime) > validUntil)) return;
    const { rows } = await pool.query<{ approval: Approval }>("SELECT approval FROM operations WHERE id = $1", [operationId]);
    try {
      // Every read must come from that ledger or a later one, all of them past the window.
      const applied = await accounts.tookEffect(userId, rows[0]!.approval, latest.sequence);
      if (applied === null) return;
      await accounts.syncCredentials(userId, latest.sequence);
      await pool.query("UPDATE operations SET chain_outcome = $2, synced_at = now() WHERE id = $1", [operationId, applied ? "APPLIED" : "NOT_APPLIED"]);
    } catch (error) {
      if (!(error instanceof Refusal && error.code === "READ_BEHIND")) throw error;
    }
  }

  /** Makes the database catch up with account changes that have ended. Lookups only; nothing is submitted. */
  async function follow(userId: string): Promise<void> {
    const { rows } = await pool.query<{ id: string; execution_id: string }>(
      `SELECT o.id, e.id AS execution_id FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
       WHERE o.user_id = $1 AND o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND o.synced_at IS NULL`, [userId]);
    for (const row of rows) {
      const record = await deployer.reconcile(row.execution_id);
      if (record.state === "UNKNOWN") await settleFromChain(userId, row.id, record.validUntil);
      if (!["CONFIRMED", "RECONCILED", "FAILED", "REJECTED"].includes(record.state)) continue;
      if (record.state === "CONFIRMED" || record.state === "RECONCILED") await accounts.syncCredentials(userId);
      await pool.query("UPDATE operations SET synced_at = now() WHERE id = $1", [row.id]);
    }
  }

  async function deployment(userId: string): Promise<AccountDeployment | null> {
    let record = await latestDeployment(userId);
    if (!record) return null;
    if (record.state === "SUBMITTED" || record.state === "UNKNOWN") record = await deployer.reconcile(record.id);
    let account = await smartAccount(userId);
    // A deployment found confirmed only now: this reads the contract back and records it, without sending.
    if (!account && (record.state === "CONFIRMED" || record.state === "RECONCILED")) {
      account = (await accounts.deploy(userId, "reconcile", record.actionKey.slice(deploymentActionPrefix(userId).length))).account;
    }
    return { executionId: record.id, transaction: transactionOf(record), smartAccount: account };
  }

  /**
   * A passkey change is decided from what the chain holds now, so none is prepared or sent while another may still land.
   * One prepared before a change that has since landed is stale: `since` is from before its own read of the chain.
   */
  async function settled(userId: string, operationId: string | null = null): Promise<void> {
    const { rows } = await pool.query<{ unresolved: boolean }>(
      `SELECT (o.chain_outcome IS NULL AND e.state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN')) AS unresolved
       FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
       LEFT JOIN operations mine ON mine.id = $2::uuid
       WHERE o.user_id = $1 AND o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND o.id IS DISTINCT FROM $2::uuid
         AND ((o.chain_outcome IS NULL AND e.state IN ('SIGNED_PERSISTED','SUBMITTED','UNKNOWN'))
           OR (e.state IN ('CONFIRMED','RECONCILED') AND e.updated_at >= mine.created_at)
           OR (o.chain_outcome = 'APPLIED' AND o.synced_at >= mine.created_at))
       ORDER BY unresolved DESC LIMIT 1`, [userId, operationId]);
    if (rows[0]) throw new Refusal(rows[0].unresolved ? "PASSKEY_CHANGE_UNRESOLVED" : "PASSKEY_CHANGE_STALE");
  }

  /** The newest account change that may have been sent, an unresolved one before any other. */
  async function latestChange(userId: string): Promise<PasskeyList["change"]> {
    const { rows } = await pool.query<{ operation_id: string; kind: AccountOperation["kind"]; subject: string | null; signer: string; execution_id: string; chain_outcome: "APPLIED" | "NOT_APPLIED" | null; approval: Approval }>(
      `SELECT o.id AS operation_id, o.kind, o.subject, o.approval->>'credentialId' AS signer, e.id AS execution_id, o.chain_outcome, o.approval
       FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
       WHERE o.user_id = $1 AND o.group_id IS NULL AND o.kind <> 'WAKE_PAYMENT' AND e.state NOT IN ('PROPOSED','VALIDATED','RESERVED','SIMULATED')
       ORDER BY (o.chain_outcome IS NOT NULL OR e.state IN ('CONFIRMED','RECONCILED','FAILED','REJECTED')), o.created_at DESC LIMIT 1`, [userId]);
    const row = rows[0];
    if (!row) return null;
    const transaction = transactionOf(await store.get(row.execution_id));
    return {
      operationId: row.operation_id, executionId: row.execution_id, kind: row.kind, passkeyId: row.subject, signerCredentialId: row.signer,
      transaction, settledFromChain: row.chain_outcome, cannotSettle: transaction.finality === "UNKNOWN" && !row.chain_outcome && !plannedChange(row.approval),
    };
  }

  async function prepared(approval: Approval, kind: AccountOperation["kind"], subject: string, since: string): Promise<AccountOperation> {
    await saveOperation(pool, approval, kind, null, subject, since);
    const short = approval.credentialId.slice(0, 8);
    // Which passkey gains or loses control of the account, so the member can compare it with their own.
    const changed = (await listCredentials(pool, approval.userId)).find((c) => c.credentialId === subject);
    if (!changed) throw new Refusal("REQUEST_INVALID");
    const named = `passkey ${subject.slice(0, 8)} (${changed.role === "OWNER" ? "owner" : "recovery"}, key fingerprint ${createHash("sha256").update(changed.publicKey).digest("hex").slice(0, 16)})`;
    return {
      operationId: approval.challengeId, kind, networkId: client.network.networkId, contract: approval.contract,
      function: approval.fn as AccountOperation["function"],
      summary: kind === "ADD_PASSKEY"
        ? `Add ${named} to smart account ${approval.account}, signed by passkey ${short}`
        : `Remove passkey rule ${approval.invocation.args[0]!.value}, ${named}, from smart account ${approval.account}, signed by passkey ${short}`,
      credentialId: approval.credentialId, signingPayload: signingPayload(approval), publicKey: approval.publicKey, expiresAt: approval.expiresAt,
      ...signingContext(approval),
    };
  }

  return {
    view: (userId) => refusing(async () => {
      // A lookup that fails leaves the stored state, which still says pending or unknown.
      await follow(userId).catch(() => {});
      const current = await deployment(userId).catch(async () => {
        const record = await latestDeployment(userId);
        return record ? { executionId: record.id, transaction: transactionOf(record), smartAccount: await smartAccount(userId) } : null;
      });
      return { smartAccount: await smartAccount(userId), passkeys: (await listCredentials(pool, userId)).map(passkeyView), deployment: current };
    }),

    passkeys: (userId, sessionHash) => refusing(async () => {
      // As in `view`: a lookup that fails leaves the stored state.
      await follow(userId).catch(() => {});
      const change = await latestChange(userId);
      let { account, passkeys } = await accounts.onChain(userId);
      // A rule taken away elsewhere is followed here too, by a second read that may not lag behind.
      if (account && passkeys.some((p) => p.credential.active && p.ruleId === null)) {
        await follow(userId)
          .then(async () => accounts.syncCredentials(userId, (await (await client.rpc()).getLatestLedger()).sequence))
          .then(async () => { ({ account, passkeys } = await accounts.onChain(userId)); })
          .catch(() => {});
      }
      const { rows } = await pool.query<{ subject: string | null }>(
        `SELECT o.subject FROM operations o JOIN executions e ON e.action_key = 'sponsor:' || o.user_id || ':' || o.id
         WHERE o.user_id = $1 AND o.group_id IS NULL AND o.kind = 'REMOVE_PASSKEY' AND (e.state IN ('CONFIRMED','RECONCILED') OR o.chain_outcome = 'APPLIED')`, [userId]);
      const removed = new Set(rows.map((r) => r.subject));
      const works = (id: string) => passkeys.some((p) => p.credential.credentialId === id && (account ? p.ruleId !== null : p.credential.active));
      const current = pickSigner(passkeys.filter((p) => p.ruleId !== null && p.credential.active).map((p) => p.credential),
        await sessionPasskey(pool, userId, sessionHash))?.credentialId;
      return {
        smartAccount: account, change,
        passkeys: passkeys.map(({ credential, ruleId }) => {
          // Working in the database with no rule on an existing account: its rule was taken away by other means.
          const gone = ruleId === null && (credential.removed || removed.has(credential.credentialId) || (account !== null && credential.active));
          return {
            ...passkeyView(credential), publicKey: credential.publicKey.toString("base64url"), ruleId,
            removed: gone, current: credential.credentialId === current, addable: ruleId === null && !gone && mayBeAdded(credential, works),
          };
        }),
      };
    }),

    async deploy(userId, sessionId) {
      if (await smartAccount(userId)) {
        const done = await refusing(() => deployment(userId));
        if (done) return done;
      }
      const requestKey = await attempt(userId);
      return sending(pool, `${deploymentActionPrefix(userId)}${requestKey}`, async () => {
        const { record, account } = await accounts.deploy(userId, sessionId, requestKey);
        return { executionId: record.id, transaction: transactionOf(record), smartAccount: account };
      });
    },

    passkeyChallenge: (userId, role) => refusing(() => identity.addPasskeyChallenge(userId, role, origin)),
    passkeyVerify: (userId, input, sessionHash) => refusing(async () => {
      const { credentialId, clientDataJSON, attestationObject } = input.credential;
      // A passkey that a change has since removed approves nothing.
      await follow(userId).catch(() => {});
      return passkeyView(await identity.addPasskeyVerify(userId, input.challengeId, { credentialId, clientDataJSON, attestationObject }, origin, input.approval, sessionHash));
    }),

    addRecovery: (userId, input) => refusing(async () => {
      // Taken before anything is read, so that a change landing during the read makes this one stale.
      const since = await databaseTime();
      await follow(userId);
      await settled(userId);
      return prepared(await accounts.planAddRecovery(userId, input.signerCredentialId, input.addCredentialId, origin), "ADD_PASSKEY", input.addCredentialId, since);
    }),

    rotate: (userId, input) => refusing(async () => {
      const since = await databaseTime();
      await follow(userId);
      await settled(userId);
      const approval = await accounts.planRotation(userId, input.signerCredentialId, input.oldCredentialId, input.replacementCredentialId, origin);
      if (!approval) {
        await accounts.syncCredentials(userId);
        return { operation: null };
      }
      const adds = approval.fn === "add_context_rule";
      return { operation: await prepared(approval, adds ? "ADD_PASSKEY" : "REMOVE_PASSKEY", adds ? input.replacementCredentialId : input.oldCredentialId, since) };
    }),

    async submit(userId, sessionId, operationId, signature) {
      const { approval } = await refusing(() => operationRow(pool, userId, operationId, "ACCOUNT"));
      // Nothing is locked for a request that would be refused anyway.
      await refusing(async () => {
        const account = await smartAccount(userId);
        if (approval.contract !== account || !["add_context_rule", "remove_context_rule"].includes(approval.fn)) throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
        await approvals.check(approval, signature, { userId });
      });
      // One change per member at a time, across every process on this database, from the check until the send is on
      // record. The lock is its own database session, so a process that dies lets go of it. Nobody waits for it.
      const locked = await withAdvisoryLockIfFree(pool, `sync-stellar:passkey-change:${userId}`, async () => {
        const signed = await refusing(async () => {
          // A lookup that fails leaves the other change unresolved, which refuses below.
          await follow(userId).catch(() => {});
          await settled(userId, operationId);
          const { rows } = await pool.query<{ subject: string | null }>("SELECT subject FROM operations WHERE id = $1", [operationId]);
          // The signature first, so that one already used is refused as such.
          const complete = await approvals.complete(approval, signature, { userId, origin });
          await accounts.assertStillSafe(userId, approval, rows[0]!.subject);
          return complete;
        });
        const paidBy = addsPasskey(approval) ? deps.recoverySponsorFor : sponsorFor;
        const record = await sending(pool, `sponsor:${userId}:${operationId}`, () => submitApproval(paidBy, approval, signed, sessionId));
        // Already sent: a failed read here is retried by the next account view.
        await follow(userId).catch(() => {});
        return { operationId, executionId: record.id, transaction: transactionOf(record) };
      });
      if (!locked.free) {
        // Only a lock someone holds means another change of this member's: a full or unreachable server does not.
        throw toPublic(locked.reason === "HELD" ? new Refusal("PASSKEY_CHANGE_UNRESOLVED") : new Refusal("RATE_LIMITED", { field: "PASSKEY_SERVER_BUSY" }));
      }
      return locked.value;
    },
  };
}

/** The only calls a member is asked to sign for a group, and which of the group's recorded contracts each must be on. */
const GROUP_CALLS: Record<OperationKind, { contract: "mandate" | "vault"; fn: string; transfers?: true }> = {
  MANDATE_APPROVAL: { contract: "mandate", fn: "approve" },
  PAUSE: { contract: "mandate", fn: "pause" },
  AGENT_REVOKE: { contract: "mandate", fn: "revoke_agent" },
  REDEEM_REQUEST: { contract: "vault", fn: "request_redeem" },
  MANDATE_PROPOSE: { contract: "mandate", fn: "propose" },
  DEPOSIT: { contract: "vault", fn: "deposit", transfers: true },
  REGISTER_INTENT: { contract: "vault", fn: "register_intent" },
  CANCEL_INTENT: { contract: "vault", fn: "cancel_intent" },
  REPAY: { contract: "vault", fn: "repay_debt", transfers: true },
  REDEEM_CANCEL: { contract: "vault", fn: "cancel_redeem" },
  REDEEM_UNWIND: { contract: "vault", fn: "unwind_for_exit" },
  REDEEM_IN_KIND: { contract: "vault", fn: "redeem_in_kind" },
};

const EXIT_SIGNATURES: ReadonlySet<OperationKind> = new Set<OperationKind>(["PAUSE", "AGENT_REVOKE", "REDEEM_REQUEST", "REDEEM_CANCEL", "REDEEM_IN_KIND", "CANCEL_INTENT", "REPAY"]);

/** The arguments of a rule that lets one more passkey in, and does nothing else: the default context, no expiry, no policy. */
const addsPasskey = (approval: Approval): boolean => {
  const change = plannedChange(approval);
  const fixed = [[0, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")])], [2, xdr.ScVal.scvVoid()], [4, xdr.ScVal.scvMap([])]] as const;
  return approval.fn === "add_context_rule" && change !== null && "add" in change && fixed.every(([i, v]) => approval.args[i] === v.toXdr("base64"));
};

function scVal(arg: Invocation["args"][number]): xdr.ScVal {
  if (arg.type === "address") return nativeToScVal(Address.fromString(arg.value));
  if (arg.type === "bytes32") {
    if (!/^[0-9a-f]{64}$/.test(arg.value)) throw new Refusal("REQUEST_INVALID");
    return xdr.ScVal.scvBytes(Buffer.from(arg.value, "hex"));
  }
  if (arg.type === "bool") return xdr.ScVal.scvBool(arg.value === "true");
  if (arg.type === "scval") return xdr.ScVal.fromXdr(arg.value, "base64");
  return nativeToScVal(BigInt(arg.value), { type: arg.type });
}

export function sponsorPort(deps: IdentityAdapterDeps): SponsorPort {
  const { pool, client, approvals, sponsorFor, origin } = deps;
  const stillMember = async (userId: string, groupId: string) => {
    const member = await pool.query("SELECT 1 FROM memberships WHERE group_id = $1 AND user_id = $2 AND status = 'ACTIVE'", [groupId, userId]);
    if (!member.rowCount) throw new Refusal("RESOURCE_NOT_FOUND");
  };

  return {
    exitSignature: async (userId, operationId) => {
      if (!UUID.test(operationId)) return false;
      const { rows } = await pool.query<{ kind: OperationKind }>("SELECT kind FROM operations WHERE id = $1 AND user_id = $2 AND group_id IS NOT NULL", [operationId, userId]);
      return EXIT_SIGNATURES.has(rows[0]?.kind as OperationKind);
    },

    prepare: (userId, request, choice) => refusing(async () => {
      const allowed = GROUP_CALLS[request.kind];
      const { rows } = await pool.query<{ mandate: string | null; vault: string | null }>(
        `SELECT g.mandate, g.vault FROM groups g JOIN memberships m ON m.group_id = g.id AND m.user_id = $2 AND m.status = 'ACTIVE' WHERE g.id = $1`,
        [request.groupId, userId]);
      if (!rows[0]) throw new Refusal("GROUP_NOT_FOUND");
      const contract = rows[0][allowed.contract];
      if (!contract) throw new Refusal("NOT_DEPLOYED");
      const call = request.invocation;
      if (call.contract !== contract || call.function !== allowed.fn) throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
      // The only nested authorization is a deposit's transfer of the group's asset from the member into its vault.
      const asset = allowed.transfers ? (await recordedContracts(pool, request.groupId))?.asset : undefined;
      const account = (await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId])).rows[0]?.smart_account;
      const transfer = call.subInvocations.every((s) => allowed.transfers && s.contract === asset && s.function === "transfer"
        && s.args[0]?.value === account && s.args[1]?.value === contract);
      const fromWallet = request.kind !== "REPAY" || call.args.at(-1)?.value === "true";
      if (!transfer || call.subInvocations.length !== (allowed.transfers && fromWallet ? 1 : 0)) throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
      const credential = await approvals.choose(userId, choice);
      if (!credential) throw new Refusal("SIGNATURE_INVALID");
      const { subject, validForSeconds, ...shown } = request;
      const signer = request.kind === "REDEEM_UNWIND" ? deps.approvalsFor(validForSeconds!) : approvals;
      const approval = await signer.prepare({
        userId, credentialId: credential.credentialId, contract, fn: call.function, args: call.args.map(scVal),
        sub: call.subInvocations.map((s) => ({ contract: s.contract, fn: s.function, args: s.args.map(scVal) })),
      }, origin);
      await saveOperation(pool, approval, request.kind, request.groupId, subject ?? null);
      if (choice?.replaces) await setAside(pool, userId, choice.replaces);
      return {
        ...shown, operationId: approval.challengeId, networkId: client.network.networkId, signingPayload: signingPayload(approval),
        expiresAt: approval.expiresAt, credentialId: credential.credentialId,
        ...signingContext(approval),
      };
    }),

    async submit(userId, operationId, signature, sessionId) {
      const { approval, group_id: groupId, kind } = await refusing(() => operationRow(pool, userId, operationId, "GROUP"));
      const signed = await refusing(async () => {
        await stillMember(userId, groupId!).catch(async (error: unknown) => {
          if (!(await deps.holderExit?.(userId, groupId!, kind))) throw error;
        });
        // A payment for a restore goes only with its restore (apps/api/src/wake): sent alone it would buy nothing.
        if (kind === WAKE_PAYMENT) throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
        // A stored consent is for the redemption worker to use, not to be sent from here.
        if (kind === "REDEEM_UNWIND") throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
        return approvals.complete(approval, signature, { userId, origin });
      });
      const record = await sending(pool, `sponsor:${userId}:${operationId}`, () => submitApproval(sponsorFor, approval, signed, sessionId, groupId!));
      // Already sent: a failed read here is picked up by the workflow worker.
      await syncMandates(pool, client, groupId!).catch(() => {});
      return { operationId, groupId: groupId!, executionId: record.id, transaction: transactionOf(record) };
    },

    acknowledge: (userId, earlier) => refusing(() => acknowledgeEarlier(pool, userId, earlier)),

    consent: (userId, operationId, signature) => refusing(async () => {
      const { approval, group_id: groupId, kind } = await operationRow(pool, userId, operationId, "GROUP");
      await stillMember(userId, groupId!);
      if (kind !== "REDEEM_UNWIND") throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
      const signed = await approvals.complete(approval, signature, { userId, origin });
      // The request and pool are the ones in the approval the server stored, never ones sent with the signature.
      const [, id, from] = signed.args.map((a) => scValToNative(a) as unknown);
      await addUnwindConsent(pool, { vault: signed.contract, requestId: BigInt(id as bigint), pool: String(from), authEntry: signed.auth[0] });
    }),

    async activate(userId, target, sessionId) {
      const prefix = `sponsor:${userId}:activate-${target.hash}-`;
      const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM executions WHERE action_key LIKE $1 AND state IN ('REJECTED','FAILED')", [`${prefix}%`]);
      const requestKey = `activate-${target.hash}-${rows[0]!.n + 1}`;
      const record = await sending(pool, `sponsor:${userId}:${requestKey}`, () => sponsorFor([{ contract: target.contract, fn: "activate" }]).sponsor({
        sessionId, accountId: userId, requestKey, contract: target.contract, fn: "activate",
        args: [xdr.ScVal.scvBytes(Buffer.from(target.hash, "hex"))], auth: [], groupId: target.groupId,
      }));
      await syncMandates(pool, client, target.groupId).catch(() => {});
      return { executionId: record.id, transaction: transactionOf(record) };
    },
  };
}
