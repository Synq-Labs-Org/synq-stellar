/**
 * Adding the second passkey from the question about it. The same calls as the account page (views/Passkeys.tsx), in the
 * same order: the passkey is made, a working one approves it, the change is read on screen and signed. Nothing here has
 * any say the account page does not have, and it is called done only once the account's rules hold the new passkey.
 */
import { passkeyAdditionText, type AccountOperation, type PasskeyState, type VerifyRequest } from "@sync-stellar/schemas";
import { api as server, ApiFailure } from "./api.ts";
import { intendedOperation, type PasskeyIntent } from "./passkeys.ts";
import { approveTerms, passkeyError, register, signPrepared, toBase64Url } from "./signing.ts";

/** A passkey just made on a device, not stored until a working one approves it. */
export interface Made {
  challengeId: string;
  credential: Extract<VerifyRequest["credential"], { type: "REGISTRATION" }>;
  signer: PasskeyState;
  account: string;
}
export interface Review { operation: AccountOperation; intent: PasskeyIntent }

export type AddState =
  | { at: "ask" }
  | { at: "waiting" }
  | { at: "approve"; made: Made; problem?: string }
  | { at: "review"; review: Review; problem?: string }
  | { at: "confirming" }
  | { at: "done" }
  | { at: "failed" }
  /** The device offered already holds the passkey. */
  | { at: "same" }
  /** Made and approved but not on the account, or not known to be: the account page finishes or shows it. */
  | { at: "unfinished"; unknown: boolean };

export interface AddDeps {
  readonly api: typeof server;
  readonly register: typeof register;
  readonly approve: typeof approveTerms;
  readonly sign: typeof signPrepared;
  readonly wait: (ms: number) => Promise<void>;
}
const DEPS: AddDeps = { api: server, register, approve: approveTerms, sign: signPrepared, wait: (ms) => new Promise((done) => setTimeout(done, ms)) };

/** Makes the passkey. `null`: there is no account to add it to yet, or it is not one passkey short of two. */
export async function makeSecond(deps: AddDeps = DEPS): Promise<AddState | null> {
  try {
    const { passkeys, smartAccount } = await deps.api("passkeys");
    const onChain = passkeys.filter((p) => p.ruleId !== null);
    if (!smartAccount || onChain.length !== 1) return null;
    const request = await deps.register(await deps.api("passkeyChallenge", { body: { role: "RECOVERY" } }));
    if (request.credential.type !== "REGISTRATION") return { at: "failed" };
    return { at: "approve", made: { challengeId: request.challengeId, credential: request.credential, signer: onChain[0]!, account: smartAccount } };
  } catch (error) {
    return (error as { name?: string }).name === "InvalidStateError" ? { at: "same" } : { at: "failed" };
  }
}

/** The working passkey approves exactly the one just made; then it is stored and the change prepared. */
export async function approveSecond(made: Made, deps: AddDeps = DEPS): Promise<AddState> {
  const { challengeId, credential, signer, account } = made;
  let approval;
  try {
    const text = new TextEncoder().encode(passkeyAdditionText(challengeId, credential));
    approval = await deps.approve(toBase64Url(await crypto.subtle.digest("SHA-256", text)), [signer.credentialId]);
  } catch (error) {
    return { at: "approve", made, problem: passkeyError(error) ?? "Nothing was stored." };
  }
  let stored;
  try {
    // The server takes the registration once, whatever it answers.
    stored = await deps.api("passkeyVerify", { body: { challengeId, credential, approval } });
  } catch {
    return { at: "failed" };
  }
  try {
    const target = (await deps.api("passkeys")).passkeys.find((p) => p.credentialId === stored.credentialId);
    if (!target) return { at: "unfinished", unknown: false };
    const operation = await deps.api("addRecovery", { key: crypto.randomUUID(), body: { signerCredentialId: signer.credentialId, addCredentialId: target.credentialId } });
    return { at: "review", review: { operation, intent: { action: "ADD", account, signer, target } } };
  } catch {
    return { at: "unfinished", unknown: false };
  }
}

/** Signs what was read, sends it once, and waits for the account's rules to show the new passkey. */
export async function signSecond(review: Review, deps: AddDeps = DEPS, onSent: () => void = () => {}): Promise<AddState> {
  const { operation, intent } = review;
  let signature;
  try {
    signature = await deps.sign(intendedOperation(operation, intent));
  } catch (error) {
    return { at: "review", review, problem: passkeyError(error) ?? "Nothing was sent." };
  }
  onSent();
  try {
    await deps.api("submitAccountSignature", { params: { id: operation.operationId }, body: signature, key: crypto.randomUUID() });
  } catch (error) {
    return { at: "unfinished", unknown: !(error instanceof ApiFailure && error.refused) };
  }
  for (let i = 0; i < 20; i++) {
    const now = await deps.api("passkeys").catch(() => null);
    if (now?.passkeys.some((p) => p.credentialId === intent.target.credentialId && p.ruleId !== null)) return { at: "done" };
    await deps.wait(3000);
  }
  return { at: "unfinished", unknown: true };
}
