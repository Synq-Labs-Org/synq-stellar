/**
 * The gate before a passkey is asked to sign anything of a goal. What must be signed is built here, from what the
 * screen shows and the member typed, and the authorization entry has to say exactly that: the server's own list of
 * calls and summary are not used. A goal's terms are believed only when they hash to its id.
 */
import { expectedInvocation, goalId, noteHash, coinContract, TESTNET_GOALS, type GoalAction, type Terms } from "@sync-stellar/goals/terms";
import type { Goal, GoalOperation } from "@sync-stellar/schemas";
import { checkSignatureLife } from "./paymentCheck.ts";
import { verifyPrepared, type Signable } from "./signing.ts";

export class GoalMismatch extends Error {
  constructor(problem: string) {
    super(`PAYLOAD_MISMATCH: ${problem}`);
  }
}
const no = (problem: string): never => { throw new GoalMismatch(problem); };
/** Longest an approval may live. */
const MAX_LIFE_MS = 10 * 60_000;

const termsOf = (t: Goal["terms"]): Terms => ({ ...t, target: BigInt(t.target), deadline: BigInt(t.deadline) });

/**
 * The terms of a goal as they may be shown to somebody about to sign: payee, coin, target and date from the very bytes
 * the id is the hash of, and the title and note the hash in them was made from.
 */
export async function trustedTerms(goal: Pick<Goal, "id" | "terms" | "title" | "note" | "asset">): Promise<Terms> {
  const terms = termsOf(goal.terms);
  if ((await goalId(TESTNET_GOALS.contract, terms)) !== goal.id) no("these terms are not this goal's");
  if ((await noteHash(goal.title, goal.note)) !== terms.noteHash) no("the name or note differs from the goal's");
  // The screen writes the coin's name beside every figure, so the name has to be the coin in the terms.
  if (coinContract(goal.asset) !== terms.token) no("the coin differs from the goal's");
  return terms;
}

/** What the member asked for, as typed: nothing here comes from the server's answer. */
export type Asked =
  | { kind: "create"; title: string; note: string; asset: string; target: bigint; deadline: number; payee: string | null; mostMembers: number }
  | { kind: "give"; goal: Goal; amount: bigint }
  | { kind: "give_from_vault"; goal: Goal; amount: bigint; vault: string; shares: bigint; minUsdc: bigint; minXlm: bigint }
  | { kind: "take_back"; goal: Goal; amount: bigint }
  | { kind: "cancel"; goal: Goal };

async function actionOf(asked: Asked, operation: GoalOperation): Promise<{ id: string; action: GoalAction }> {
  if (asked.kind === "create") {
    const terms = termsOf(operation.terms);
    const id = await goalId(TESTNET_GOALS.contract, terms);
    if (terms.noteHash !== (await noteHash(asked.title.trim(), asked.note.trim()))) no("the name or note differs");
    if (terms.token !== coinContract(asked.asset)) no("the coin differs");
    if (terms.target !== asked.target) no("the amount differs");
    if (terms.deadline !== BigInt(asked.deadline)) no("the date differs");
    // Somebody chosen by name has an address only the server knows: it is shown from the terms before the passkey.
    if (asked.payee !== null && terms.payee !== asked.payee) no("who gets paid differs");
    if (terms.members.length > asked.mostMembers || !terms.members.includes(terms.creator)) no("who can give differs");
    return { id, action: { fn: "create", terms } };
  }
  const { goal } = asked;
  const terms = await trustedTerms(goal);
  const member = goal.myAddress;
  if (asked.kind === "cancel") return { id: goal.id, action: { fn: "cancel", id: goal.id } };
  if (!member || !terms.members.includes(member)) return no("you are not one of this goal's people");
  if (asked.kind === "take_back") return { id: goal.id, action: { fn: "take_back", member, id: goal.id, amount: asked.amount } };
  if (asked.kind === "give") return { id: goal.id, action: { fn: "give", member, id: goal.id, token: terms.token, amount: asked.amount } };
  // The number that tells two redemptions apart is the server's to make; everything else is the member's.
  const opId = operation.invocation.args.find((a) => a.name === "op_id")?.value ?? "";
  if (!/^[0-9a-f]{64}$/.test(opId)) no("the request has no number of its own");
  const { amount, vault, shares, minUsdc, minXlm } = asked;
  return { id: goal.id, action: { fn: "give_from_vault", member, id: goal.id, token: terms.token, amount, vault, shares, minUsdc, minXlm, opId } };
}

/** The operation to sign, with the calls replaced by the ones built here. Throws rather than hand back anything else. */
export async function checkGoalOperation(operation: GoalOperation, asked: Asked, now = Date.now()): Promise<Signable> {
  const { id, action } = await actionOf(asked, operation);
  if (operation.goalId !== id) no("another goal");
  if (Date.parse(operation.expiresAt) - now > MAX_LIFE_MS) no("the approval would live too long");
  await checkSignatureLife(operation.signatureExpirationLedger, operation.expiresAt, now);
  const signable: Signable = {
    invocation: expectedInvocation(action), signingPayload: operation.signingPayload, expiresAt: operation.expiresAt, networkId: operation.networkId,
    rpId: operation.rpId, allowCredentials: operation.allowCredentials, authorization: operation.authorization,
  };
  // Recomputes the payload from these calls: anything else in the entry is refused.
  await verifyPrepared(signable, now);
  return signable;
}
