/**
 * Member accounts and recovery. Each passkey has its own Default rule and there is no admin or service signer, so EITHER
 * passkey can evict the other. A removal is never signed by the rule being removed, so one rule always survives.
 */
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { readContractIdentity } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { deploymentActionPrefix, UNSIGNED } from "@sync-stellar/sponsor";
import type { Approval, Approvals, ApprovalConfig } from "./approval.ts";
import { inspectAccount } from "./binding.ts";
import { TESTNET_SMART_ACCOUNT } from "./config.ts";
import type { AccountDeployer } from "./deploy.ts";
import { syncAccount } from "./follow.ts";
import { keyData, readRules, ruleOf, signerScVal, sym, u32, type ContextRule } from "./rules.ts";
import { listCredentials, mayBeAdded, type Credential } from "./service.ts";

/** What a stored approval asked for, read from the arguments that were signed. Null when they cannot be read. */
export function plannedChange(approval: Pick<Approval, "fn" | "args">): { add: Buffer } | { remove: number } | null {
  try {
    if (approval.fn === "remove_context_rule") {
      const id = scValToNative(xdr.ScVal.fromXdr(approval.args[0]!, "base64")) as unknown;
      return typeof id === "number" ? { remove: id } : null;
    }
    const signers = scValToNative(xdr.ScVal.fromXdr(approval.args[3]!, "base64")) as [string, string, Uint8Array][];
    return approval.fn === "add_context_rule" && signers.length === 1 ? { add: Buffer.from(signers[0]![2]) } : null;
  } catch {
    return null;
  }
}

/** Where a member without an account is told it will be: the pinned factory, the passkey it is made with, the address. */
export interface ShownAccount { readonly factory: string; readonly credentialId: string; readonly address: string }

export function createAccounts(config: ApprovalConfig & {
  approvals: Approvals; deployer: AccountDeployer; verifierWasmHash?: string;
  /**
   * Given where the payment contracts are configured. Accounts are then made by the factory at the address the member
   * is shown before they have one. Without it, no address is shown and the sponsor creates the account itself.
   */
  shownAccount?: (userId: string) => Promise<ShownAccount>;
}) {
  const { pool, client, approvals, deployer, webauthnVerifier: verifier } = config;

  async function userOf(userId: string) {
    const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId]);
    if (!rows[0]) throw new Refusal("RESOURCE_NOT_FOUND");
    return { account: rows[0].smart_account, credentials: await listCredentials(pool, userId) };
  }

  async function state(userId: string, minLedger = 0) {
    const { account, credentials } = await userOf(userId);
    if (!account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    const rules = await readRules(client, account, minLedger);
    const passkey = (id: string): Credential => {
      const found = credentials.find((c) => c.credentialId === id);
      if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
      return found;
    };
    return { account, rules, passkey, rule: (c: Credential): ContextRule | undefined => ruleOf(rules, verifier, c), credentials };
  }

  /**
   * Only a passkey that was never removed, approved by one that still works, is given a rule. An active one with no rule
   * on an existing account had its rule taken away, whether or not that was recorded.
   */
  const requireAddable = (c: Credential, s: Awaited<ReturnType<typeof state>>) => {
    if (c.removed || c.active) throw new Refusal("CREDENTIAL_REMOVED");
    if (!mayBeAdded(c, (id) => s.credentials.some((a) => a.credentialId === id && s.rule(a)))) throw new Refusal("CREDENTIAL_NOT_APPROVED");
  };

  const addRule = (userId: string, signer: string, passkey: Credential, account: string, origin: string) => approvals.prepareAny({
    userId, credentialId: signer, contract: account, fn: "add_context_rule",
    args: [
      xdr.ScVal.scvVec([sym("Default")]), xdr.ScVal.scvString(passkey.role === "OWNER" ? "owner" : "recovery"), xdr.ScVal.scvVoid(),
      xdr.ScVal.scvVec([signerScVal(verifier, passkey)]), xdr.ScVal.scvMap([]),
    ],
  }, origin);

  async function removeRule(userId: string, signer: string, target: string, origin: string): Promise<Approval> {
    const s = await state(userId);
    const targetRule = s.rule(s.passkey(target));
    if (!targetRule) throw new Refusal("CREDENTIAL_NOT_ON_CHAIN");
    if (s.rules.length <= 1) throw new Refusal("LAST_RULE_REFUSED");
    if (signer === target) throw new Refusal("SELF_REMOVAL_REFUSED");
    return approvals.prepareAny({ userId, credentialId: signer, contract: s.account, fn: "remove_context_rule", args: [u32(targetRule.id)] }, origin);
  }

  return {
    /**
     * Creates the account with the first passkey in rule 0. The member needs and receives no XLM. A member has one
     * address: what was shown is what is created, and nothing else is ever recorded.
     */
    async deploy(userId: string, sessionId: string, requestKey = "1") {
      const { account, credentials } = await userOf(userId);
      // An attempt that was signed is finished as it was made, whatever is configured now.
      const made = (await pool.query<{ id: string; expected: { contractId: string; factory?: string } }>(
        "SELECT id, expected FROM executions WHERE action_key = $1 AND NOT (state = ANY($2::text[]))",
        [`${deploymentActionPrefix(userId)}${requestKey}`, UNSIGNED])).rows[0];
      let record, contractId: string, factory: string | undefined;
      if (made) {
        record = await deployer.resume(made.id);
        ({ contractId, factory } = made.expected);
        if (record.state === "REJECTED") throw new Refusal(record.denialCode ?? "SPONSOR_REFUSED", { executionId: record.id });
      } else {
        // A second account would be a second address, and the sponsor would pay for it.
        if (account !== null) throw new Refusal("ACCOUNT_EXISTS");
        const shown = config.shownAccount ? await config.shownAccount(userId) : null;
        if (!shown && (await pool.query("SELECT 1 FROM payment_new_accounts WHERE user_id = $1", [userId])).rowCount) {
          throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "ADDRESS_ALREADY_SHOWN" });
        }
        const first = credentials.find((c) => (shown ? c.credentialId === shown.credentialId : c.active));
        if (!first) throw new Refusal("RESOURCE_NOT_FOUND");
        factory = shown?.factory;
        ({ record, contractId } = await deployer.deploy({
          sessionId, accountId: userId, requestKey, wasmHash: config.accountWasmHash, passkey: first,
          ...(shown ? { factory: shown.factory, address: shown.address } : {}),
        }));
      }
      if (record.state !== "CONFIRMED" && record.state !== "RECONCILED") return { record, account: null };
      const identity = await readContractIdentity(client, contractId);
      if (identity.wasmHash !== config.accountWasmHash) throw new Refusal("ACCOUNT_CODE_MISMATCH", { address: contractId });
      // The factory answers the same whoever had it create the account: its rules must be this member's alone.
      if (factory && account === null) {
        const found = await inspectAccount(client, contractId, {
          accountWasmHash: config.accountWasmHash, webauthnVerifier: verifier, verifierWasmHash: config.verifierWasmHash ?? TESTNET_SMART_ACCOUNT.verifierWasmHash,
        }, credentials, Number(record.effect?.ledger ?? 0));
        if (!found.verified) throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: found.reason });
      }
      if (account === null) {
        await pool.query("UPDATE users SET smart_account = $2 WHERE id = $1 AND smart_account IS NULL", [userId, contractId]).catch((error: unknown) => {
          // The database refuses an address other than the one shown.
          if ((error as { constraint?: string }).constraint === "users_one_address") throw new Refusal("ACCOUNT_NOT_VERIFIED", { field: "ADDRESS_MISMATCH" });
          throw error;
        });
      }
      return { record, account: contractId };
    },

    /** Enrolment: the first passkey gives the second its own rule. */
    async planAddRecovery(userId: string, signer: string, added: string, origin: string): Promise<Approval> {
      const s = await state(userId);
      if (s.rules.length !== 1) throw new Refusal("PASSKEY_LIMIT");
      if (s.rule(s.passkey(added))) throw new Refusal("CREDENTIAL_ALREADY_ON_CHAIN");
      requireAddable(s.passkey(added), s);
      return addRule(userId, signer, s.passkey(added), s.account, origin);
    },

    /**
     * The next approval `signer` (the surviving passkey) must give to replace `old` with `replacement`, decided from the
     * chain: first add, then remove, then null. Between the two steps all three passkeys are valid.
     */
    async planRotation(userId: string, signer: string, old: string, replacement: string, origin: string): Promise<Approval | null> {
      if (signer === old || signer === replacement || old === replacement) throw new Refusal("SELF_REMOVAL_REFUSED");
      const s = await state(userId);
      if (!s.rule(s.passkey(replacement))) {
        if (s.rules.length !== 2 || !s.rule(s.passkey(old))) throw new Refusal("PASSKEY_LIMIT");
        requireAddable(s.passkey(replacement), s);
        return addRule(userId, signer, s.passkey(replacement), s.account, origin);
      }
      return s.rule(s.passkey(old)) ? removeRule(userId, signer, old, origin) : null;
    },

    planRemove: removeRule,

    /**
     * Read again just before an approval is sent: an addition must still be of a key with no rule at all, on an account
     * with room for it; a removal must leave at least two of the member's passkeys, the signing one among them.
     */
    async assertStillSafe(userId: string, approval: Approval, subject: string | null): Promise<void> {
      const s = await state(userId);
      if (approval.fn === "add_context_rule") {
        const added = s.passkey(subject ?? "");
        if (s.rules.some((r) => r.keyData?.equals(keyData(added)))) throw new Refusal("CREDENTIAL_ALREADY_ON_CHAIN");
        requireAddable(added, s);
        if (s.rules.length > 2) throw new Refusal("PASSKEY_LIMIT");
        return;
      }
      const target = Number(scValToNative(xdr.ScVal.fromXdr(approval.args[0]!, "base64")));
      const working = s.credentials.filter((c) => s.rule(c));
      const signer = working.find((c) => c.credentialId === approval.credentialId);
      if (!signer) throw new Refusal("CREDENTIAL_NOT_ON_CHAIN");
      if (s.rule(signer)!.id === target) throw new Refusal("SELF_REMOVAL_REFUSED");
      if (working.length < 3 || !working.some((c) => s.rule(c)!.id === target)) throw new Refusal("LAST_RULE_REFUSED");
    },

    /** Each passkey with the id of its on-chain rule, or null. Reads only. */
    async onChain(userId: string): Promise<{ account: string | null; passkeys: { credential: Credential; ruleId: number | null }[] }> {
      const { account, credentials } = await userOf(userId);
      const rules = account ? await readRules(client, account) : [];
      return { account, passkeys: credentials.map((credential) => ({ credential, ruleId: ruleOf(rules, verifier, credential)?.id ?? null })) };
    },

    /** Whether the account's rules, read no earlier than `minLedger`, show the change. Null when it cannot be told. */
    async tookEffect(userId: string, approval: Approval, minLedger: number): Promise<boolean | null> {
      const planned = plannedChange(approval);
      if (!planned) return null;
      const s = await state(userId, minLedger);
      return "add" in planned ? s.rules.some((r) => r.keyData?.equals(planned.add)) : !s.rules.some((r) => r.id === planned.remove);
    },

    /** Makes the database follow the chain: see syncAccount. */
    async syncCredentials(userId: string, minLedger = 0): Promise<Credential[]> {
      const { account } = await userOf(userId);
      if (!account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
      return syncAccount(config, userId, account, { minLedger });
    },
  };
}

export type Accounts = ReturnType<typeof createAccounts>;
