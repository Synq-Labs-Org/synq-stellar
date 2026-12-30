/**
 * A contact's receiving key is believed only under the signature of the contact's own account, checked here against the
 * ledger. The server also names which account is theirs, so the first key paid is remembered and a change is refused
 * until the person accepts it.
 */
import { ed25519 } from "@noble/curves/ed25519";
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha2";
import { receivingKeyMessage, type ReceivingKey } from "@sync-stellar/private-wallet/receiving";
import type { PrivateReceivingKey } from "@sync-stellar/schemas";
import { WEBAUTHN_VERIFIER } from "../passkeys.ts";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { addressBytes, fromBase64Url, toBase64Url } from "../signing.ts";
import type { Core } from "./core.ts";
import { fail } from "./errors.ts";

const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function passkeySigned(core: Core, key: PrivateReceivingKey, message: Uint8Array): Promise<boolean> {
  const proof = key.proof;
  if (proof.kind !== "PASSKEY" || !key.account.startsWith("C")) return false;
  const credential = fromBase64Url(proof.credentialId);
  const rule = (await core.deps.chain.accountRules(key.account))
    .find((r) => r.verifier === WEBAUTHN_VERIFIER && r.keyData.length === 65 + credential.length && same(r.keyData.subarray(65), credential));
  if (!rule) return false;
  const clientData = fromBase64Url(proof.clientDataJSON);
  const data = fromBase64Url(proof.authenticatorData);
  const told = JSON.parse(new TextDecoder().decode(clientData)) as { type?: unknown; challenge?: unknown; origin?: unknown };
  if (told.type !== "webauthn.get" || told.challenge !== toBase64Url(sha256(message)) || told.origin !== core.deps.origin) return false;
  const parts = core.deps.host.split(".");
  const sites = parts.map((_, i) => parts.slice(i).join("."));
  // This site, user present and user verified.
  if (data.length < 37 || !sites.some((site) => same(data.subarray(0, 32), sha256(new TextEncoder().encode(site)))) || (data[32]! & 0x05) !== 0x05) return false;
  const signed = new Uint8Array([...data, ...sha256(clientData)]);
  return p256.verify(fromBase64Url(proof.signature), sha256(signed), rule.keyData.subarray(0, 65), { lowS: false, format: "der" });
}

async function walletSigned(core: Core, key: PrivateReceivingKey, message: Uint8Array): Promise<boolean> {
  const proof = key.proof;
  if (proof.kind !== "WALLET" || proof.address !== key.account || !key.account.startsWith("G")) return false;
  const account = await core.deps.chain.account(key.account);
  if (account.exists && (account.masterWeight === 0 || account.masterWeight < account.mediumThreshold)) return false;
  const signature = /^[0-9a-f]{128}$/.test(proof.signature) ? hex(proof.signature) : fromBase64Url(proof.signature);
  const text = new TextEncoder().encode(`Stellar Signed Message:\n${base64(message)}`);
  return ed25519.verify(signature, sha256(text), addressBytes(key.account));
}

/** The key to pay, remembered the first time. */
export async function contactKey(core: Core, personId: string): Promise<ReceivingKey> {
  const { found, seen } = await checkedContactKey(core, personId);
  core.contacts[personId] = seen;
  return found;
}

/** A contact's published key, believed only as above. Nothing is remembered. */
export async function checkedContactKey(core: Core, personId: string): Promise<{ found: ReceivingKey; seen: Core["contacts"][string] }> {
  let key: PrivateReceivingKey;
  try {
    key = await core.deps.api("contactPrivateReceivingKey", { params: { userId: personId } });
  } catch (error) {
    if ((error as { code?: string }).code === "RESOURCE_NOT_FOUND") return fail("NO_RECEIVING_KEY");
    throw error;
  }
  const found: ReceivingKey = { owner: key.owner, viewPublic: hex(key.viewPublic) };
  let good = false;
  let message: Uint8Array;
  try {
    message = receivingKeyMessage(TESTNET_PASSPHRASE, key.account, found);
  } catch {
    return fail("RECEIVING_KEY_BAD");
  }
  try {
    good = key.proof.kind === "PASSKEY" ? await passkeySigned(core, key, message) : await walletSigned(core, key, message);
  } catch (error) {
    if ((error as { code?: string }).code === "LEDGER_UNREADABLE") throw error;
  }
  if (!good) return fail("RECEIVING_KEY_BAD");
  const before = core.contacts[personId];
  if (before && (before.account !== key.account || before.owner !== key.owner || before.viewPublic !== key.viewPublic)) return fail("CONTACT_KEY_CHANGED");
  return { found, seen: { account: key.account, owner: key.owner, viewPublic: key.viewPublic } };
}
