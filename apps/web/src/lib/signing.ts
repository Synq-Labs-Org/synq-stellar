/**
 * The one adapter between the app and passkeys (packages/identity on the server). If the identity interface changes,
 * only this file changes.
 *
 * A prepared operation is signed only after `verifyPrepared` has recomputed its payload here from the unsigned
 * authorization entry and found that the entry says exactly what is shown. It cannot check the context rule ids or how
 * far ahead the entry's expiry ledger is, which need the chain, and it relies on approval.ts to compare the shown call
 * with what the member asked for.
 */
import type { ChallengeResponse, Invocation, PreparedOperation, SubmitSignatureRequest, VerifyRequest } from "@sync-stellar/schemas";
import { TESTNET_PASSPHRASE } from "./network.ts";

export function toBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

type Json = Record<string, unknown>;
const descriptors = (list: unknown): PublicKeyCredentialDescriptor[] =>
  (Array.isArray(list) ? (list as { id: string }[]) : []).map((c) => ({ type: "public-key", id: fromBase64Url(c.id) }));

function credentials(): CredentialsContainer {
  if (!navigator.credentials || typeof PublicKeyCredential === "undefined") throw new Error("PASSKEYS_UNSUPPORTED");
  return navigator.credentials;
}

async function assertion(publicKey: PublicKeyCredentialRequestOptions): Promise<SubmitSignatureRequest> {
  const credential = (await credentials().get({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error("PASSKEY_CANCELLED");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credentialId: toBase64Url(credential.rawId),
    clientDataJSON: toBase64Url(response.clientDataJSON),
    authenticatorData: toBase64Url(response.authenticatorData),
    signature: toBase64Url(response.signature),
  };
}

/**
 * A passkey approval that the server checks and that is not a transaction. `challenge` must be computed in this browser
 * from what is on screen, never taken from the server.
 */
export async function approveTerms(challenge: string, credentialIds: readonly string[]): Promise<SubmitSignatureRequest> {
  return assertion({
    challenge: fromBase64Url(challenge), allowCredentials: descriptors(credentialIds.map((id) => ({ id }))), userVerification: "required",
  });
}

export async function register(challenge: ChallengeResponse): Promise<VerifyRequest> {
  const json = challenge.publicKey as Json & { challenge: string; user: { id: string; name: string; displayName: string } };
  const publicKey = {
    ...json,
    challenge: fromBase64Url(json.challenge),
    user: { ...json.user, id: fromBase64Url(json.user.id) },
    excludeCredentials: descriptors(json.excludeCredentials),
  } as unknown as PublicKeyCredentialCreationOptions;
  const credential = (await credentials().create({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error("PASSKEY_CANCELLED");
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    challengeId: challenge.challengeId,
    credential: {
      type: "REGISTRATION",
      credentialId: toBase64Url(credential.rawId),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
    },
  };
}

export async function login(challenge: ChallengeResponse): Promise<VerifyRequest> {
  const json = challenge.publicKey as Json & { challenge: string };
  const signed = await assertion({
    ...json, challenge: fromBase64Url(json.challenge), allowCredentials: descriptors(json.allowCredentials),
  } as unknown as PublicKeyCredentialRequestOptions);
  return { challengeId: challenge.challengeId, credential: { type: "ASSERTION", ...signed } };
}

const refuse = (reason: string): never => {
  throw new Error(`PAYLOAD_MISMATCH: ${reason}`);
};
const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const join = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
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

const symbol = (name: string) => {
  const text = new TextEncoder().encode(name);
  return join(int32(15), int32(text.length), text, new Uint8Array((4 - (text.length % 4)) % 4));
};

/** Stellar strkey: version byte, key, CRC16-XMODEM, base32. */
export function strkey(version: number, key: Uint8Array): string {
  const data = join(new Uint8Array([version]), key);
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  let bits = 0, held = 0, out = "";
  for (const byte of join(data, new Uint8Array([crc & 0xff, crc >> 8]))) {
    held = ((held << 8) | byte) & 0xffff;
    for (bits += 8; bits >= 5; bits -= 5) out += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(held >> (bits - 5)) & 31];
  }
  return out;
}

/** Keeps a leading byte-order mark, so that a name is compared byte for byte. */
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Reads the few XDR shapes an authorization entry of this app can hold. Anything else is refused. */
export function reader(data: Uint8Array) {
  let at = 0;
  const bytes = (n: number): Uint8Array => (at + n <= data.length ? data.slice(at, (at += n)) : refuse("truncated entry"));
  const u32 = () => new DataView(bytes(4).buffer).getUint32(0);
  const big = (n: number) => BigInt(`0x${hex(bytes(n))}`);
  const padded = (n: number) => {
    const value = bytes(n);
    bytes((4 - (n % 4)) % 4);
    return value;
  };
  const address = (): string => {
    const type = u32();
    if (type === 1) return strkey(2 << 3, bytes(32));
    if (type === 0 && u32() === 0) return strkey(6 << 3, bytes(32));
    return refuse("unsupported address");
  };
  const value = (): { type: string; value: string } => {
    switch (u32()) {
      case 0: return { type: "bool", value: String(u32() === 1) };
      case 3: return { type: "u32", value: String(u32()) };
      case 5: return { type: "u64", value: String(big(8)) };
      case 10: return { type: "i128", value: String(BigInt.asIntN(128, big(16))) };
      case 13: {
        const found = padded(u32());
        return found.length === 32 ? { type: "bytes32", value: hex(found) } : refuse("unsupported bytes");
      }
      case 18: return { type: "address", value: address() };
      default: return refuse("unsupported argument type");
    }
  };
  /** Steps over one whole value of the kinds a contract argument struct is made of. */
  const skip = (depth = 0): void => {
    if (depth > 8) refuse("argument nested too deeply");
    switch (u32()) {
      case 0: u32(); return;
      case 1: return;
      case 3: u32(); return;
      case 5: bytes(8); return;
      case 10: bytes(16); return;
      case 13: case 14: case 15: padded(u32()); return;
      case 16: {
        if (u32() !== 1) refuse("unsupported argument type");
        for (let n = u32(); n > 0; n--) skip(depth + 1);
        return;
      }
      case 17: {
        if (u32() !== 1) refuse("unsupported argument type");
        for (let n = u32(); n > 0; n--) { skip(depth + 1); skip(depth + 1); }
        return;
      }
      case 18: address(); return;
      default: refuse("unsupported argument type");
    }
  };
  /** The exact bytes of the next value, base64, for arguments shown as XDR. */
  const raw = (): string => {
    const start = at;
    skip();
    return btoa(String.fromCharCode(...data.slice(start, at)));
  };
  const list = <T,>(item: () => T, max = 16): T[] => {
    const count = u32();
    if (count > max) refuse("list too long");
    return Array.from({ length: count }, item);
  };
  /** Any value of the kinds a payment's arguments are made of, read whole. */
  const any = (depth = 0): Value => {
    if (depth > 6) return refuse("argument nested too deeply");
    switch (u32()) {
      case 0: return { t: "bool", v: String(u32() === 1) };
      case 1: return { t: "void" };
      case 3: return { t: "u32", v: String(u32()) };
      case 5: return { t: "u64", v: String(big(8)) };
      case 10: return { t: "i128", v: String(BigInt.asIntN(128, big(16))) };
      case 13: return { t: "bytes", v: hex(padded(u32())) };
      case 15: return { t: "symbol", v: utf8.decode(padded(u32())) };
      case 16: return u32() === 1 ? { t: "vec", v: list(() => any(depth + 1)) } : refuse("unsupported argument type");
      // MandateParams holds 21 fields and AssetParams holds 20.
      case 17: return u32() === 1 ? { t: "map", v: list(() => [any(depth + 1), any(depth + 1)] as [Value, Value], 32) } : refuse("unsupported argument type");
      case 18: return { t: "address", v: address() };
      default: return refuse("unsupported argument type");
    }
  };
  return { bytes, u32, address, value, raw, padded, list, any, position: () => at, done: () => at === data.length };
}

/** Walks the signed call tree beside the one on screen and returns how many calls it has. */
function compareCall(xdr: ReturnType<typeof reader>, shown: Omit<Invocation, "subInvocations">, subs: Invocation["subInvocations"]): number {
  if (xdr.u32() !== 0) refuse("not a contract call");
  if (xdr.address() !== shown.contract) refuse("contract differs");
  if (new TextDecoder().decode(xdr.padded(xdr.u32())) !== shown.function) refuse("function differs");
  if (xdr.u32() !== shown.args.length) refuse("argument count differs");
  for (const arg of shown.args) {
    const signed = arg.type === "scval" ? { type: "scval", value: xdr.raw() } : xdr.value();
    if (signed.type !== arg.type || signed.value !== arg.value) refuse(`argument "${arg.name}" differs`);
  }
  if (xdr.u32() !== subs.length) refuse("nested calls differ");
  return subs.reduce((count, sub) => count + compareCall(xdr, sub, []), 1);
}

/** What of a prepared operation is checked and signed: a group operation, or a passkey change (lib/passkeys.ts). */
export type Signable = Pick<PreparedOperation, "invocation" | "signingPayload" | "expiresAt" | "networkId" | "rpId" | "allowCredentials" | "authorization">;

/**
 * Returns the passkey request only if the payload is the one the shown call produces on testnet. The challenge is the
 * digest computed here.
 */
export async function verifyPrepared(operation: Signable, now = Date.now()): Promise<PublicKeyCredentialRequestOptions> {
  const { authorization, rpId, allowCredentials } = operation;
  if (!authorization || !rpId || !allowCredentials?.length) return refuse("the server sent nothing to check the payload against");
  if (!(Date.parse(operation.expiresAt) > now)) refuse("expired");
  const host = globalThis.location?.hostname;
  if (!host || (host !== rpId && !host.endsWith(`.${rpId}`))) refuse("another relying party");
  const networkId = await sha256(new TextEncoder().encode(TESTNET_PASSPHRASE));
  if (authorization.networkPassphrase !== TESTNET_PASSPHRASE || operation.networkId !== hex(networkId)) refuse("another network");

  const entry = fromBase64Url(authorization.unsignedEntry);
  const xdr = reader(entry);
  const credentials = xdr.u32();
  if (credentials !== 1 && credentials !== 2) refuse("unsupported credentials");
  const addressStart = xdr.position();
  xdr.address();
  const account = entry.slice(addressStart, xdr.position());
  const nonce = xdr.bytes(8);
  const expiry = xdr.bytes(4);
  if (xdr.u32() !== 1) refuse("already signed");
  const callStart = xdr.position();
  const calls = compareCall(xdr, operation.invocation, operation.invocation.subInvocations);
  if (!xdr.done()) refuse("unexpected data after the call");
  const ruleIds = authorization.contextRuleIds;
  if (ruleIds.length !== calls) refuse("context rules differ");

  // HashIdPreimage: 9 is a Soroban authorization, 10 is one that also binds the address.
  const preimage = join(int32(credentials === 1 ? 9 : 10), networkId, nonce, expiry, ...(credentials === 2 ? [account] : []), entry.slice(callStart));
  // ScVal map { account, context_rule_ids, signature_payload }, the digest of stellar-accounts 0.8.0.
  const digest = await sha256(join(
    int32(17), int32(1), int32(3),
    symbol("account"), int32(18), account,
    symbol("context_rule_ids"), int32(16), int32(1), int32(ruleIds.length), ...ruleIds.flatMap((id) => [int32(3), int32(id)]),
    symbol("signature_payload"), int32(13), int32(32), await sha256(preimage),
  ));
  if (toBase64Url(digest) !== operation.signingPayload) refuse("the payload is not the digest of this call");
  return { challenge: digest, rpId, allowCredentials: descriptors(allowCredentials), userVerification: "required", timeout: 60_000 };
}

/** Nothing reaches the authenticator unless the payload checks out. */
export async function signPrepared(operation: Signable): Promise<SubmitSignatureRequest> {
  return assertion(await verifyPrepared(operation));
}

/** A decoded contract value of an authorization entry. Map fields keep the order they are signed in. */
export type Value =
  | { t: "bool" | "address" | "u32" | "u64" | "i128" | "bytes" | "symbol"; v: string }
  | { t: "void" }
  | { t: "vec"; v: Value[] }
  | { t: "map"; v: [Value, Value][] };
export interface Call { contract: string; fn: string; args: Value[]; sub: Call[] }

export interface Entry {
  /** 1: address credentials. 2: the same, with the address bound into what is signed. */
  credentials: 1 | 2;
  address: string;
  expiryLedger: number;
  root: Call;
  /** How many calls the tree holds: a passkey repeats its rule ID once for each. */
  contexts: number;
  /** The exact bytes a signer hashes, for this network. */
  preimage: (networkId: Uint8Array) => Uint8Array<ArrayBuffer>;
  /** The entry with its empty signature replaced by an Ed25519 wallet's. */
  signedByWallet: (signature: Uint8Array) => string;
  scAddress: Uint8Array;
}

const base64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

/** An unsigned authorization entry, read whole. A type this app never signs, or a byte left over, is refused. */
export function decodeEntry(unsigned: string): Entry {
  const bytes = fromBase64Url(unsigned);
  const xdr = reader(bytes);
  const credentials = xdr.u32();
  if (credentials !== 1 && credentials !== 2) return refuse("unsupported credentials");
  const addressStart = xdr.position();
  const address = xdr.address();
  const scAddress = bytes.slice(addressStart, xdr.position());
  const nonce = xdr.bytes(8);
  const expiry = xdr.bytes(4);
  const signatureStart = xdr.position();
  if (xdr.u32() !== 1) refuse("already signed");
  const callStart = xdr.position();
  let contexts = 0;
  const call = (depth: number): Call => {
    if (depth > 3 || ++contexts > 8) return refuse("too many calls");
    if (xdr.u32() !== 0) return refuse("not a contract call");
    const contract = xdr.address();
    const fn = utf8.decode(xdr.padded(xdr.u32()));
    const args = xdr.list(() => xdr.any());
    return { contract, fn, args, sub: xdr.list(() => call(depth + 1)) };
  };
  const root = call(0);
  if (!xdr.done()) refuse("unexpected data after the call");
  return {
    credentials, address, scAddress, root, contexts,
    expiryLedger: new DataView(expiry.buffer).getUint32(0),
    // HashIdPreimage: 9 is a Soroban authorization, 10 is one that also binds the address.
    preimage: (networkId) => join(int32(credentials === 1 ? 9 : 10), networkId, nonce, expiry, ...(credentials === 2 ? [scAddress] : []), bytes.slice(callStart)),
    signedByWallet: (signature) => {
      if (scAddress.length !== 40 || signature.length !== 64) return refuse("not an account signature");
      const map = join(int32(17), int32(1), int32(2),
        symbol("public_key"), int32(13), int32(32), scAddress.slice(8),
        symbol("signature"), int32(13), int32(64), signature);
      return base64(join(bytes.slice(0, signatureStart), int32(16), int32(1), int32(1), map, bytes.slice(callStart)));
    },
  };
}

/** The passkey challenge of an entry: the digest of stellar-accounts 0.8.0, on testnet. */
export async function authDigest(entry: Entry, contextRuleIds: readonly number[]): Promise<Uint8Array<ArrayBuffer>> {
  const networkId = await sha256(new TextEncoder().encode(TESTNET_PASSPHRASE));
  // ScVal map { account, context_rule_ids, signature_payload }.
  return sha256(join(
    int32(17), int32(1), int32(3),
    symbol("account"), int32(18), entry.scAddress,
    symbol("context_rule_ids"), int32(16), int32(1), int32(contextRuleIds.length), ...contextRuleIds.flatMap((id) => [int32(3), int32(id)]),
    symbol("signature_payload"), int32(13), int32(32), await sha256(entry.preimage(networkId)),
  ));
}

/** The hash a wallet signs for an entry. */
export async function walletPreimage(entry: Entry): Promise<string> {
  return base64(entry.preimage(await sha256(new TextEncoder().encode(TESTNET_PASSPHRASE))));
}

/**
 * The address the pinned factory gives the account of this key: deployer the factory, salt sha256(key data).
 * HashIdPreimage 8 is a contract ID from an address.
 */
export async function accountAddressOf(factory: string, keyData: Uint8Array<ArrayBuffer>): Promise<string> {
  const networkId = await sha256(new TextEncoder().encode(TESTNET_PASSPHRASE));
  const id = await sha256(join(int32(8), networkId, int32(0), int32(1), contractBytes(factory), await sha256(keyData)));
  return strkey(2 << 3, id);
}

/** The 32 bytes of a C or G address. */
export function addressBytes(address: string): Uint8Array {
  let bits = 0, held = 0;
  const out: number[] = [];
  for (const letter of address) {
    held = ((held << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter)) & 0xfff;
    bits += 5;
    if (bits >= 8) out.push((held >> (bits -= 8)) & 255);
  }
  return new Uint8Array(out.slice(1, 33));
}
const contractBytes = addressBytes;

/**
 * Asks the authenticator for this digest and no other. Without a credential ID the person picks any passkey of this
 * site, and whoever checks the signature has to refuse one that is not theirs.
 */
export function signDigest(digest: Uint8Array<ArrayBuffer>, rpId: string, credentialId?: string): Promise<SubmitSignatureRequest> {
  return assertion({ challenge: digest, rpId, allowCredentials: descriptors(credentialId ? [{ id: credentialId }] : []), userVerification: "required", timeout: 60_000 });
}

export function passkeyError(error: unknown): string | null {
  const e = error as { name?: string; message?: string };
  if (e?.message?.startsWith("PAYLOAD_MISMATCH")) return "What you were shown does not match what would be signed. Nothing was signed or sent.";
  if (e?.message === "PASSKEYS_UNSUPPORTED") return "This browser does not support passkeys here.";
  if (e?.message === "PASSKEY_CANCELLED" || e?.name === "NotAllowedError" || e?.name === "AbortError") {
    return "The passkey request was cancelled or timed out. Nothing was sent.";
  }
  if (e?.name === "InvalidStateError") return "This passkey is already registered.";
  if (e?.name === "SecurityError") return "The passkey cannot be used on this address. Nothing was sent.";
  return null;
}
