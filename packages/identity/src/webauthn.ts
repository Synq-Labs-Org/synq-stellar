/**
 * Server-side verification of WebAuthn responses. @simplewebauthn/server does the parsing and the cryptography; the checks
 * before it name the failure and add what it lacks (crossOrigin, size limits the chain enforces, backup flags, low-S).
 * The on-chain verifier ignores origin and RP ID, so nothing may skip this file.
 */
import { createHash } from "node:crypto";
import { verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { authFailed } from "./refuse.ts";
import type { RelyingParty } from "./config.ts";

/** AAGUID the test authenticator reports, so its credentials can never pass for a platform passkey. */
export const EMULATOR_AAGUID = "454d554c-4154-4f52-0000-454d554c4154";

export const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
/** Limits of the on-chain verifier and account: clientDataJSON bytes, and key_data 256 = 65 key bytes + credential id. */
const MAX_CLIENT_DATA = 1024;
const MAX_CREDENTIAL_ID = 191;

export interface Assertion {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
}
export interface Attestation {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
}

const bytes = (text: string) => Buffer.from(text, "base64url");

function checkClientData(clientDataJSON: string, type: string, challenge: string, rp: RelyingParty): void {
  const raw = bytes(clientDataJSON);
  if (raw.length > MAX_CLIENT_DATA) throw authFailed("CLIENT_DATA_TOO_LARGE");
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw authFailed("CLIENT_DATA_MALFORMED");
  }
  if (data?.type !== type) throw authFailed("TYPE_MISMATCH");
  if (data.challenge !== challenge) throw authFailed("CHALLENGE_MISMATCH");
  if (typeof data.origin !== "string" || !rp.origins.includes(data.origin)) throw authFailed("ORIGIN_MISMATCH");
  if (data.crossOrigin === true || data.topOrigin !== undefined) throw authFailed("CROSS_ORIGIN");
}

function checkAuthenticatorData(data: Buffer, rp: RelyingParty): { counter: number } {
  if (data.length < 37) throw authFailed("AUTHENTICATOR_DATA_MALFORMED");
  if (!data.subarray(0, 32).equals(createHash("sha256").update(rp.rpId).digest())) throw authFailed("RP_ID_MISMATCH");
  const flags = data[32]!;
  if (!(flags & 0x01)) throw authFailed("USER_PRESENCE_MISSING");
  if (!(flags & 0x04)) throw authFailed("USER_VERIFICATION_MISSING");
  if (flags & 0x10 && !(flags & 0x08)) throw authFailed("BACKUP_FLAGS_INVALID");
  return { counter: data.readUInt32BE(33) };
}

/** COSE_Key for an ES256 key, from the 65-byte uncompressed point. */
function coseKey(publicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  const hex = Buffer.from(publicKey).toString("hex");
  if (publicKey.length !== 65 || publicKey[0] !== 4) throw authFailed("PUBLIC_KEY_INVALID");
  return new Uint8Array(Buffer.from(`a5010203262001215820${hex.slice(2, 66)}225820${hex.slice(66)}`, "hex"));
}

/** DER ECDSA signature to 64-byte r||s with s in the lower half, the only form Soroban's secp256r1 accepts. */
export function lowSSignature(der: Uint8Array): Buffer {
  let offset = 2;
  const integer = () => {
    const length = der[offset + 1];
    if (der[offset] !== 0x02 || length === undefined || length === 0 || offset + 2 + length > der.length) throw authFailed("SIGNATURE_MALFORMED");
    const value = BigInt(`0x${Buffer.from(der.subarray(offset + 2, offset + 2 + length)).toString("hex")}`);
    offset += 2 + length;
    if (value <= 0n || value >= P256_ORDER) throw authFailed("SIGNATURE_MALFORMED");
    return value;
  };
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw authFailed("SIGNATURE_MALFORMED");
  const r = integer();
  let s = integer();
  if (offset !== der.length) throw authFailed("SIGNATURE_MALFORMED");
  if (s > P256_ORDER / 2n) s = P256_ORDER - s;
  return Buffer.from(r.toString(16).padStart(64, "0") + s.toString(16).padStart(64, "0"), "hex");
}

export async function verifyRegistration(input: Attestation, challenge: string, rp: RelyingParty, allowEmulator: boolean): Promise<{
  credentialId: string; publicKey: Buffer; counter: number; kind: "PLATFORM" | "EMULATOR";
}> {
  checkClientData(input.clientDataJSON, "webauthn.create", challenge, rp);
  if (bytes(input.credentialId).length > MAX_CREDENTIAL_ID) throw authFailed("CREDENTIAL_ID_TOO_LONG");
  const result = await verifyRegistrationResponse({
    response: {
      id: input.credentialId, rawId: input.credentialId, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: input.clientDataJSON, attestationObject: input.attestationObject },
    },
    expectedChallenge: challenge, expectedOrigin: [...rp.origins], expectedRPID: rp.rpId, requireUserVerification: true, supportedAlgorithmIDs: [-7],
  }).catch(() => { throw authFailed("REGISTRATION_INVALID"); });
  if (!result.verified) throw authFailed("REGISTRATION_INVALID");
  const { credential, aaguid } = result.registrationInfo;
  if (credential.id !== input.credentialId) throw authFailed("CREDENTIAL_ID_MISMATCH");
  const emulator = aaguid === EMULATOR_AAGUID;
  if (emulator && !allowEmulator) throw authFailed("EMULATOR_REFUSED");
  const cose = decodeCredentialPublicKey(credential.publicKey) as unknown as Map<number, Uint8Array>;
  const x = cose.get(-2), y = cose.get(-3);
  if (x?.length !== 32 || y?.length !== 32) throw authFailed("PUBLIC_KEY_INVALID");
  return { credentialId: credential.id, publicKey: Buffer.concat([Buffer.from([4]), x, y]), counter: credential.counter, kind: emulator ? "EMULATOR" : "PLATFORM" };
}

/** Verifies an assertion against one stored key. The signature counter is compared by the caller, which persists it. */
export async function verifyAssertion(input: Assertion, challenge: string, publicKey: Uint8Array, rp: RelyingParty): Promise<{
  counter: number; authenticatorData: Buffer; clientData: Buffer; signature: Buffer;
}> {
  checkClientData(input.clientDataJSON, "webauthn.get", challenge, rp);
  const authenticatorData = bytes(input.authenticatorData);
  const { counter } = checkAuthenticatorData(authenticatorData, rp);
  const signature = lowSSignature(bytes(input.signature));
  const result = await verifyAuthenticationResponse({
    response: {
      id: input.credentialId, rawId: input.credentialId, type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: input.clientDataJSON, authenticatorData: input.authenticatorData, signature: input.signature },
    },
    expectedChallenge: challenge, expectedOrigin: [...rp.origins], expectedRPID: rp.rpId, requireUserVerification: true,
    credential: { id: input.credentialId, publicKey: coseKey(publicKey), counter: 0 },
  }).catch(() => { throw authFailed("SIGNATURE_INVALID"); });
  if (!result.verified) throw authFailed("SIGNATURE_INVALID");
  return { counter, authenticatorData, clientData: bytes(input.clientDataJSON), signature };
}
