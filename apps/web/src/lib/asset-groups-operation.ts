/**
 * From what is on screen to the check of one prepared operation. Amounts, shares and minimums come from the screen; only
 * the deadline and the operation reference are the server's to choose, and both are limited and shown before signing.
 */
import type { AssetGroupDto, AssetOperation, AssetOperationKind, AssetTermsDto, SubmitSignatureRequest } from "@sync-stellar/schemas";
import { TESTNET_NETWORK_ID } from "./network.ts";
import { TOKENS } from "./pins.ts";
import { signDigest, signPrepared } from "./signing.ts";
import { coinAmount, COINS, coinsOf, slotOf, type Coin, type Pair } from "./asset-groups.ts";
import { actionNeedsNode, checkAction, Refused, type Action, type GroupContracts, type Leg } from "./asset-groups-check.ts";
import { rememberedGroupContracts, rememberGroupContracts } from "./asset-groups-known.ts";
import { checkApproval, checkProposal, readTerms, verifyRulesAgent, type ShownTerms } from "./asset-groups-terms.ts";
import type { AssetParams } from "./asset-groups-params.ts";
import { fromBase64Url } from "./signing.ts";

export type Intent =
  | { kind: "DEPOSIT_ONE"; coin: Coin; amount: bigint; minShares: bigint; allowPriced: boolean; rulesHash: string; rulesXdr: string }
  | { kind: "DEPOSIT_BOTH"; most: Pair; minShares: bigint; rulesHash: string; rulesXdr: string }
  | { kind: "EXIT"; shares: bigint; min: Pair; forfeit: readonly Leg[] }
  | { kind: "WITHDRAW"; shares: bigint; min: Pair; deadlineSeconds: number }
  | { kind: "CANCEL"; requestId: string }
  | { kind: "UNWIND"; requestId: string; pool: string; coin: Coin }
  | { kind: "PAY_OUT"; holder: string }
  | { kind: "PAUSE" }
  | { kind: "REVOKE" }
  /** `told` is the server's readable form, `encoded` the bytes that are hashed, as hex. */
  | { kind: "APPROVE"; hash: string; told: AssetTermsDto; encoded: string | null }
  | { kind: "PROPOSE"; terms: ShownTerms };

export const OPERATION_OF: Record<Intent["kind"], AssetOperationKind> = {
  DEPOSIT_ONE: "DEPOSIT", DEPOSIT_BOTH: "DEPOSIT", EXIT: "REDEEM_IN_KIND", WITHDRAW: "REDEEM_REQUEST", CANCEL: "REDEEM_CANCEL",
  UNWIND: "ASSET_UNWIND", PAY_OUT: "ASSET_PAY_OUT", PAUSE: "PAUSE", REVOKE: "AGENT_REVOKE", APPROVE: "MANDATE_APPROVAL", PROPOSE: "MANDATE_PROPOSE",
};

export interface Where { groupId: string; group: AssetGroupDto; member: string }

/** The group's addresses and code as the screen shows them, or a refusal when they cannot be right. */
export function contractsOf(group: AssetGroupDto, adding = false): GroupContracts {
  const of = (role: "vault" | "mandate" | "authority") => group.contracts.find((c) => c.role === role);
  const [vault, mandate, authority] = [of("vault"), of("mandate"), of("authority")];
  if (!vault || !mandate || !group.mode) throw new Refused(["The group's contracts are not all known yet."]);
  if (adding && !authority) throw new Refused(["The group's contracts are not all known yet."]);
  // Only adding money signs a call on a coin's contract. A wrong listing must not stand between a member and the way out.
  for (const coin of adding ? coinsOf(group.mode) : []) {
    if (group.assets.find((a) => a.asset === coin)?.contract !== TOKENS[coin]) throw new Refused([`The group names another contract for ${coin} than this app knows.`]);
  }
  return { ...(group.mode === "EURC_ONLY" ? { euro: true } : {}), vault: vault.address, mandate: mandate.address, vaultCode: vault.wasmHash, mandateCode: mandate.wasmHash, authority: authority?.address ?? "", ...(authority ? { authorityCode: authority.wasmHash } : {}) };
}

export interface Ready {
  sign: () => Promise<SubmitSignatureRequest>;
  /** Read out of the checked request, for the closed details. Empty for a proposal, which is shown from the call. */
  exact: [string, string][];
  /** Plain facts that are known only from the checked request. */
  facts: [string, string][];
  /** For rules: the terms read from the bytes that will be signed. */
  terms?: AssetParams;
}

const pairOf = (p: { usdcAtoms: string; xlmAtoms: string } | null): string => (p ? `${p.usdcAtoms},${p.xlmAtoms}` : "");
const unix = (time: string | null): number => (time ? Math.floor(Date.parse(time) / 1000) : NaN);

/** The server's plain restatement must agree with the screen as well, though the entry decides. */
function consentProblems(o: AssetOperation, intent: Intent): string[] {
  const c = o.consent;
  const found: string[] = [];
  const must = (ok: boolean, problem: string): void => { if (!ok) found.push(problem); };
  if (intent.kind === "DEPOSIT_ONE") {
    must(pairOf(c.amounts) === (slotOf(intent.coin) === 0 ? `${intent.amount},0` : `0,${intent.amount}`), "The amount differs from what you entered.");
    must(c.minSharesAtoms === String(intent.minShares), "The lowest number of shares differs from what is shown.");
    must(c.rulesHash === intent.rulesHash, "The group's rules differ from those shown.");
    must(c.allowPriced === intent.allowPriced, "The use of a price differs from your choice.");
  }
  if (intent.kind === "DEPOSIT_BOTH") {
    must(pairOf(c.maxAmounts) === `${intent.most[0]},${intent.most[1]}`, "The most to be taken differs from what you entered.");
    must(c.amounts !== null, "The amounts to be taken are not stated.");
    must(c.minSharesAtoms === String(intent.minShares), "The lowest number of shares differs from what is shown.");
    must(c.rulesHash === intent.rulesHash, "The group's rules differ from those shown.");
  }
  if (intent.kind === "EXIT" || intent.kind === "WITHDRAW") {
    must(c.sharesAtoms === String(intent.shares), "The number of shares differs from what you chose.");
    must(pairOf(c.minAmounts) === `${intent.min[0]},${intent.min[1]}`, "The lowest payout differs from what is shown.");
  }
  if (intent.kind === "APPROVE") {
    must(c.rulesHash === null || c.rulesHash === intent.hash, "The request names other rules.");
    must(!o.terms || o.terms.paramsXdr === intent.encoded, "The request carries other rules than those shown.");
  }
  return found;
}

export function actionOf(o: { consent: Omit<AssetOperation["consent"], "signatureExpirationLedger"> }, intent: Exclude<Intent, { kind: "PROPOSE" }>, now: number): Action {
  const c = o.consent;
  const opId = c.operationId ?? "";
  const deadline = unix(c.deadline);
  switch (intent.kind) {
    case "DEPOSIT_ONE": return { fn: "deposit", coin: intent.coin, amount: intent.amount, minShares: intent.minShares, mandateHash: intent.rulesHash, deadline, opId, allowPriced: intent.allowPriced };
    case "DEPOSIT_BOTH": return { fn: "deposit_ratio", most: intent.most, take: [BigInt(c.amounts?.usdcAtoms ?? "0"), BigInt(c.amounts?.xlmAtoms ?? "0")], minShares: intent.minShares, mandateHash: intent.rulesHash, deadline, opId };
    case "EXIT": return { fn: "redeem_in_kind", shares: intent.shares, min: intent.min, forfeit: intent.forfeit, opId };
    case "WITHDRAW": {
      // The deadline must be the one asked for, give or take the time the request took.
      if (Math.abs(deadline - Math.floor(now / 1000) - intent.deadlineSeconds) > 900) throw new Refused(["The deadline differs from what you chose."]);
      return { fn: "request_redeem", shares: intent.shares, min: intent.min, deadline, opId };
    }
    case "CANCEL": return { fn: "cancel_redeem", requestId: intent.requestId };
    case "UNWIND": return { fn: "unwind_for_exit", requestId: intent.requestId, pool: intent.pool, coin: intent.coin };
    case "PAY_OUT": return { fn: "pay_out_former", holder: intent.holder };
    case "PAUSE": return { fn: "pause" };
    case "REVOKE": return { fn: "revoke_agent" };
    case "APPROVE": return { fn: "approve", hash: intent.hash };
  }
}

export async function checkOperation(o: AssetOperation, intent: Intent, where: Where, now = Date.now()): Promise<Ready> {
  const problems: string[] = [];
  if (o.kind !== OPERATION_OF[intent.kind]) problems.push("The server prepared a different kind of action.");
  if (o.groupId !== where.groupId) problems.push("The request belongs to another group.");
  if (o.networkId !== TESTNET_NETWORK_ID) problems.push("The request is not for Stellar testnet.");
  problems.push(...consentProblems(o, intent));
  if (problems.length) throw new Refused(problems);
  const needsNode = intent.kind === "DEPOSIT_ONE" || intent.kind === "DEPOSIT_BOTH" || intent.kind === "APPROVE" || intent.kind === "PROPOSE";
  const group = contractsOf(where.group, needsNode);
  if (!needsNode) {
    // Use locally remembered addresses where known, and never block an exit on their absence.
    const known = rememberedGroupContracts(where.groupId);
    if (known) {
      const isMandate = intent.kind === "PAUSE" || intent.kind === "REVOKE";
      if (isMandate ? group.mandate !== known.mandate : group.vault !== known.vault) {
        throw new Refused(["The contract called differs from the one you used before for this group."]);
      }
    }
  }
  if (intent.kind === "PROPOSE") {
    await checkProposal(o, intent.terms, group, where.member, now);
    rememberGroupContracts(where.groupId, { vault: group.vault, mandate: group.mandate, authority: group.authority });
    // Checked again at the moment of signing.
    const terms = readTerms(() => fromBase64Url(o.invocation.args[1]!.value));
    return { exact: [], facts: [], terms, sign: async () => { await checkProposal(o, intent.terms, group, where.member, Date.now()); return signPrepared(o); } };
  }
  if (intent.kind === "DEPOSIT_ONE" || intent.kind === "DEPOSIT_BOTH") {
    await verifyRulesAgent(intent.rulesXdr, intent.rulesHash);
  }
  const payload = {
    networkPassphrase: o.authorization.networkPassphrase, expiresAt: o.expiresAt, expiresLedger: o.consent.signatureExpirationLedger,
    unsignedEntry: o.authorization.unsignedEntry, contextRuleIds: o.authorization.contextRuleIds, rpId: o.rpId, credentialId: o.credentialId, challenge: o.signingPayload,
  };
  const terms = intent.kind === "APPROVE" ? await checkApproval(intent.encoded, intent.hash, intent.told, where.group.mode!, group, now) : undefined;
  const action = actionOf(o, intent, now);
  const checked = await checkAction(payload, action, group, where.member, now);
  if (actionNeedsNode(action.fn)) {
    rememberGroupContracts(where.groupId, { vault: group.vault, mandate: group.mandate, authority: group.authority });
  }
  return {
    exact: checked.exact,
    ...(terms ? { terms } : {}),
    facts: action.fn === "deposit_ratio" ? [["Taken from you, exactly", COINS.map((c, i) => coinAmount(action.take[i]!, c)).join(" and ")]] : [],
    sign: async () => {
      if (intent.kind === "DEPOSIT_ONE" || intent.kind === "DEPOSIT_BOTH") {
        await verifyRulesAgent(intent.rulesXdr, intent.rulesHash);
      }
      const again = await checkAction(payload, action, group, where.member, Date.now());
      return signDigest(again.digest, again.rpId, again.credentialId);
    },
  };
}
