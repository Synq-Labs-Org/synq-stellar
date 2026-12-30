/**
 * Money from the member's own account into the pool: one sponsored call, `pay_in`, with the token's transfer under it,
 * signed with the member's passkey. The ledger shows the account, the coin and the amount.
 */
import { nativeToScVal } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import {
  signingContext, submitApproval, type Approval, type Approvals, type SponsorFactory,
} from "@sync-stellar/identity";
import type { Pool } from "@sync-stellar/ledger";
import { payInArgs } from "@sync-stellar/private-wallet";
import type { PrivatePayIn, PrivatePayInRequest, PrivatePayInResult, SubmitPrivatePayIn } from "@sync-stellar/schemas";
import { sending } from "../adapters/identity.ts";
import { transactionOf } from "../adapters/executions.ts";
import type { PoolFacts } from "./chain.ts";
import type { AccountReads } from "./keys.ts";
import { requireStrongSession } from "./guard.ts";
import type { Caller } from "./port.ts";
import { address, raw } from "./xdr.ts";

export interface PayInDeps {
  readonly approvals: Pick<Approvals, "choose" | "prepare" | "complete">;
  readonly sponsorFor: SponsorFactory;
  readonly origin: string;
}

export function payIns(deps: { pool: Pool; facts: PoolFacts; signing: PayInDeps | null; accounts: AccountReads }) {
  const { pool, facts, signing, accounts } = deps;
  const on = (): PayInDeps => {
    if (!signing) throw new Refusal("CAPABILITY_UNAVAILABLE", { capability: "private.pay_in" });
    return signing;
  };
  async function accountOf(userId: string): Promise<string> {
    const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId]);
    const account = rows[0]?.smart_account;
    if (!account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    if (await accounts.verified(userId) !== account) throw new Refusal("ACCOUNT_NOT_VERIFIED");
    return account;
  }

  return {
    async prepare(caller: Caller, input: PrivatePayInRequest): Promise<PrivatePayIn> {
      const { approvals, origin } = on();
      await requireStrongSession(pool, caller);
      const amount = BigInt(input.amountAtoms);
      if (amount > facts.maxPayIn[input.asset - 1]!) throw new Refusal("AMOUNT_OUT_OF_RANGE");
      const account = await accountOf(caller.userId);
      const token = facts.tokens[input.asset - 1]!;
      const credential = await approvals.choose(caller.userId, { sessionHash: caller.sessionHash, credentialId: input.credentialId });
      if (!credential) throw new Refusal("SIGNATURE_INVALID");
      const approval = await approvals.prepare({
        userId: caller.userId, credentialId: credential.credentialId, contract: facts.pool, fn: "pay_in",
        args: payInArgs(account, { asset: input.asset, amount, oc: input.oc, sealed: raw(input.sealed) }),
        sub: [{ contract: token, fn: "transfer", args: [address(account), address(facts.pool), nativeToScVal(amount, { type: "i128" })], sub: [] }],
      }, origin);
      await pool.query("DELETE FROM private_pay_ins WHERE expires_at < now()");
      await pool.query("INSERT INTO private_pay_ins (id, user_id, approval, expires_at) VALUES ($1,$2,$3,$4)",
        [approval.challengeId, caller.userId, JSON.stringify(approval), approval.expiresAt]);
      return {
        operationId: approval.challengeId, contract: facts.pool, token, amountAtoms: input.amountAtoms,
        signingPayload: Buffer.from(approval.authDigest, "hex").toString("base64url"), expiresAt: approval.expiresAt,
        credentialId: approval.credentialId, ...signingContext(approval),
      };
    },

    async submit(caller: Caller, input: SubmitPrivatePayIn): Promise<PrivatePayInResult> {
      const { approvals, sponsorFor, origin } = on();
      await requireStrongSession(pool, caller);
      const { operationId, ...assertion } = input;
      const { rows } = await pool.query<{ approval: Approval }>("SELECT approval FROM private_pay_ins WHERE id = $1 AND user_id = $2", [operationId, caller.userId]);
      const approval = rows[0]?.approval;
      if (!approval) throw new Refusal("RESOURCE_NOT_FOUND");
      // The pool may have been changed in the settings since this was prepared.
      if (approval.contract !== facts.pool || approval.fn !== "pay_in") throw new Refusal("SPONSOR_CALL_NOT_ALLOWED");
      await accountOf(caller.userId);
      const signed = await approvals.complete(approval, assertion, { userId: caller.userId, origin });
      const record = await sending(pool, `sponsor:${caller.userId}:${operationId}`, () => submitApproval(sponsorFor, approval, signed, caller.sessionHash));
      await pool.query("DELETE FROM private_pay_ins WHERE id = $1", [operationId]);
      return { operationId, transaction: transactionOf(record) };
    },
  };
}
