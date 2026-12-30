/**
 * What a passkey change must say before it is signed. The call is rebuilt here from what is on screen: the account, the
 * passkey that signs and the passkey added or removed. `verifyPrepared` (signing.ts) then requires the signed entry to
 * hold exactly this call and the payload to be its digest. The public keys and rule ids come from the server's reading
 * of the chain; the verifier contract is pinned here.
 */
import type { AccountOperation, Invocation, PasskeyState } from "@sync-stellar/schemas";
import { fromBase64Url, toBase64Url, type Signable } from "./signing.ts";

/** The WebAuthn verifier every member's rule names on testnet (packages/identity/src/config.ts). */
export const WEBAUTHN_VERIFIER = "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F";

export interface PasskeyIntent {
  readonly action: "ADD" | "REMOVE";
  readonly account: string;
  /** The passkey that signs. It stays. */
  readonly signer: PasskeyState;
  /** The passkey added or removed. */
  readonly target: PasskeyState;
}

const refuse = (reason: string): never => {
  throw new Error(`PAYLOAD_MISMATCH: ${reason}`);
};

const join = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const int32 = (value: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};
/** XDR opaque data: length, bytes, padding to four. */
const opaque = (data: Uint8Array) => join([int32(data.length), data, new Uint8Array((4 - (data.length % 4)) % 4)]);
const text = (value: string) => opaque(new TextEncoder().encode(value));
// The ScVal forms the smart account's `add_context_rule` takes.
const symbol = (value: string) => join([int32(15), text(value)]);
const string = (value: string) => join([int32(14), text(value)]);
const bytes = (value: Uint8Array) => join([int32(13), opaque(value)]);
const vec = (...items: Uint8Array[]) => join([int32(16), int32(1), int32(items.length), ...items]);
const emptyMap = () => join([int32(17), int32(1), int32(0)]);
const nothing = () => int32(1);

/** The 32 bytes of a contract address. */
function contractKey(address: string): Uint8Array {
  let bits = 0, held = 0;
  const out: number[] = [];
  for (const letter of address) {
    held = ((held << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter)) & 0xfff;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((held >> bits) & 0xff); }
  }
  return new Uint8Array(out.slice(1, 33));
}

export const shortId = (credentialId: string): string => credentialId.slice(0, 8);

/** The same figure the server's summary gives, so the two can be compared by eye. */
export async function fingerprint(passkey: PasskeyState): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", fromBase64Url(passkey.publicKey)));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

function addArgs(target: PasskeyState): Invocation["args"] {
  const publicKey = fromBase64Url(target.publicKey);
  if (publicKey.length !== 65 || publicKey[0] !== 4) refuse("the public key of the new passkey is not one");
  const signer = vec(
    symbol("External"),
    join([int32(18), int32(1), contractKey(WEBAUTHN_VERIFIER)]),
    bytes(join([publicKey, fromBase64Url(target.credentialId)])),
  );
  return ([
    ["context_type", vec(symbol("Default"))],
    ["name", string(target.role === "OWNER" ? "owner" : "recovery")],
    ["valid_until", nothing()],
    ["signers", vec(signer)],
    ["policies", emptyMap()],
  ] as const).map(([name, value]) => ({ name, type: "scval" as const, value: btoa(String.fromCharCode(...value)) }));
}

/** Throws PAYLOAD_MISMATCH unless the server prepared the change asked for, for the passkey asked for. */
export function intendedOperation(operation: AccountOperation, intent: PasskeyIntent): Signable {
  const { action, account, signer, target } = intent;
  const fn = action === "ADD" ? "add_context_rule" : "remove_context_rule";
  if (operation.kind !== (action === "ADD" ? "ADD_PASSKEY" : "REMOVE_PASSKEY") || operation.function !== fn) refuse("function differs");
  if (operation.contract !== account) refuse("contract differs");
  if (signer.credentialId === target.credentialId) refuse("a passkey cannot change itself");
  if (signer.ruleId === null) refuse("the signing passkey is not on the account");
  const allowed = operation.allowCredentials;
  if (operation.credentialId !== signer.credentialId || allowed.length !== 1 || allowed[0]!.id !== toBase64Url(fromBase64Url(signer.credentialId))) {
    refuse("another passkey would be asked to sign");
  }
  if (operation.authorization.contextRuleIds.some((id) => id !== signer.ruleId)) refuse("context rules differ");
  if (action === "ADD" ? target.ruleId !== null : target.ruleId === null) refuse("the passkey to change is not in the expected state");
  if (target.ruleId === signer.ruleId) refuse("the change would remove the signing passkey's rule");
  const args: Invocation["args"] = action === "ADD" ? addArgs(target) : [{ name: "context_rule_id", type: "u32", value: String(target.ruleId) }];
  return {
    invocation: { contract: account, function: fn, args, subInvocations: [] },
    signingPayload: operation.signingPayload, expiresAt: operation.expiresAt, networkId: operation.networkId,
    rpId: operation.rpId, allowCredentials: allowed, authorization: operation.authorization,
  };
}
