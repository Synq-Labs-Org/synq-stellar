/**
 * Transaction consent. A server-prepared call becomes the exact authorization entry, its auth digest and a passkey request;
 * the assertion becomes a signed entry that is checked to be the same entry. A session alone never produces one.
 */
import { createHash, randomUUID } from "node:crypto";
import { generateAuthenticationOptions } from "@simplewebauthn/server";
import { Account, hash, rpc, scValToNative, TransactionBuilder, Operation, xdr } from "@stellar/stellar-sdk";
import { ledgerMs, assertExactAuth, credentialsOf, fromXdrInvocation, safeDiagnostic, stableJson, toWire, type Invocation, type WireInvocation } from "@sync-stellar/chain-stellar";
import { ledgersFor, Refusal } from "@sync-stellar/domain";
import type { Pool } from "@sync-stellar/ledger";
import type { AllowedCall, createSponsor } from "@sync-stellar/sponsor";
import { createChallengeStore, takeChallenge } from "./challenges.ts";
import { checkRelyingParty, type IdentityConfig } from "./config.ts";
import { signatureInvalid } from "./refuse.ts";
import { bindNonce, markSigned, storeApprovalChallenge } from "./retry-nonce.ts";
import { entry, readRules, ruleOf, signerScVal, u32 } from "./rules.ts";
import { listCredentials, type Credential } from "./service.ts";
import { chooseSigner, requireStillOnLedger, type SigningChoice } from "./signing.ts";
import { P256_ORDER, verifyAssertion, type Assertion } from "./webauthn.ts";

export interface DecodedInvocation {
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly { type: string; value: string }[];
  readonly sub: readonly DecodedInvocation[];
}

/** Keep this server side between prepare and complete; its hash is bound to the challenge, so any edit is refused. */
export interface Approval {
  readonly challengeId: string;
  readonly userId: string;
  readonly account: string;
  readonly credentialId: string;
  readonly contextRuleId: number;
  readonly networkPassphrase: string;
  readonly contract: string;
  readonly fn: string;
  readonly args: string[];
  readonly sub: WireInvocation[];
  /** Exactly what the member is consenting to, decoded from the entry that is signed. */
  readonly invocation: DecodedInvocation;
  readonly unsignedEntry: string;
  readonly signatureExpirationLedger: number;
  /** Hex. Its base64url form is the WebAuthn challenge. */
  readonly authDigest: string;
  readonly expiresAt: string;
  /** PublicKeyCredentialRequestOptions, JSON form, for navigator.credentials.get. */
  readonly publicKey: Record<string, unknown>;
}

export interface ApprovalRequest {
  readonly userId: string;
  readonly credentialId: string;
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  /** Nested authorizations the call is expected to need, for example a token transfer. */
  readonly sub?: readonly Invocation[];
}

export interface SignedOperation {
  /** Idempotency key: one approval, one submission. */
  readonly requestKey: string;
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  readonly auth: readonly [string];
}

/** Digest of stellar-accounts 0.8.0: binds network, nonce, expiry, account, the call tree and the chosen context rules. */
export function authDigest(authEntry: xdr.SorobanAuthorizationEntry, ruleIds: readonly number[], passphrase: string): Buffer {
  const credentials = credentialsOf(authEntry);
  if (!credentials) throw signatureInvalid("SOURCE_CREDENTIALS");
  const shared = {
    networkId: hash(Buffer.from(passphrase)), nonce: credentials.nonce,
    signatureExpirationLedger: credentials.signatureExpirationLedger, invocation: authEntry.rootInvocation,
  };
  const preimage = authEntry.credentials.type === "sorobanCredentialsAddressV2"
    ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(new xdr.HashIdPreimageSorobanAuthorizationWithAddress({ ...shared, address: credentials.address }))
    : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization(shared));
  return Buffer.from(hash(xdr.ScVal.scvMap([
    entry("account", xdr.ScVal.scvAddress(credentials.address)),
    entry("context_rule_ids", xdr.ScVal.scvVec(ruleIds.map(u32))),
    entry("signature_payload", xdr.ScVal.scvBytes(hash(preimage.toXdr()))),
  ]).toXdr()));
}

const countNodes = (node: xdr.SorobanAuthorizedInvocation): number => 1 + node.subInvocations.reduce((sum, child) => sum + countNodes(child), 0);

/** What the browser needs, beyond the digest, to recompute it and to ask the right passkey. */
export function signingContext(approval: Approval) {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(approval.unsignedEntry, "base64");
  const { rpId, allowCredentials } = approval.publicKey as { rpId: string; allowCredentials: { id: string }[] };
  return {
    rpId,
    allowCredentials: allowCredentials.map(({ id }) => ({ type: "public-key" as const, id })),
    authorization: {
      unsignedEntry: approval.unsignedEntry, networkPassphrase: approval.networkPassphrase,
      contextRuleIds: Array<number>(countNodes(entry.rootInvocation)).fill(approval.contextRuleId),
    },
  };
}

export function withSignature(authEntry: xdr.SorobanAuthorizationEntry, validUntilLedger: number, signature: xdr.ScVal,
  nonce?: bigint): xdr.SorobanAuthorizationEntry {
  const old = credentialsOf(authEntry)!;
  const credentials = new xdr.SorobanAddressCredentials({ address: old.address, nonce: nonce ?? old.nonce, signatureExpirationLedger: validUntilLedger, signature });
  return new xdr.SorobanAuthorizationEntry({
    credentials: authEntry.credentials.type === "sorobanCredentialsAddressV2"
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
    rootInvocation: authEntry.rootInvocation,
  });
}

/** The `AuthPayload` the account's __check_auth takes, with one WebAuthn signer. */
export function authPayload(verifier: string, passkey: { credentialId: string; publicKey: Uint8Array }, ruleIds: readonly number[],
  assertion: { authenticatorData: Buffer; clientData: Buffer; signature: Buffer }): xdr.ScVal {
  const webauthn = xdr.ScVal.scvMap([
    entry("authenticator_data", xdr.ScVal.scvBytes(assertion.authenticatorData)),
    entry("client_data", xdr.ScVal.scvBytes(assertion.clientData)),
    entry("signature", xdr.ScVal.scvBytes(assertion.signature)),
  ]);
  return xdr.ScVal.scvMap([
    entry("context_rule_ids", xdr.ScVal.scvVec(ruleIds.map(u32))),
    entry("signers", xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerScVal(verifier, passkey), val: xdr.ScVal.scvBytes(webauthn.toXdr()) })])),
  ]);
}

const field = (map: xdr.ScVal, name: string): xdr.ScVal => {
  const found = map.type === "scvMap" ? map.map?.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === name) : undefined;
  if (!found) throw signatureInvalid("ENTRY_MALFORMED");
  return found.val;
};

/** Refuses a signed entry that differs from the approved one in anything but the signature. */
export function assertSignedEntry(approval: Pick<Approval, "unsignedEntry" | "contextRuleId" | "networkPassphrase" | "authDigest">, signedEntry: string): void {
  const signed = xdr.SorobanAuthorizationEntry.fromXdr(signedEntry, "base64");
  const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(approval.unsignedEntry, "base64");
  const credentials = credentialsOf(signed);
  if (!credentials) throw signatureInvalid("ENTRY_CHANGED");
  const stripped = withSignature(signed, credentials.signatureExpirationLedger, xdr.ScVal.scvVoid());
  if (stripped.toXdr("base64") !== unsigned.toXdr("base64")) throw signatureInvalid("ENTRY_CHANGED");
  const ruleIds = Array<number>(countNodes(signed.rootInvocation)).fill(approval.contextRuleId);
  if (authDigest(signed, ruleIds, approval.networkPassphrase).toString("hex") !== approval.authDigest) throw signatureInvalid("ENTRY_CHANGED");
  const payload = credentials.signature;
  if (stableJson(scValToNative(field(payload, "context_rule_ids"))) !== stableJson(ruleIds)) throw signatureInvalid("ENTRY_CHANGED");
  const signers = field(payload, "signers");
  const only = signers.type === "scvMap" && signers.map?.length === 1 ? signers.map[0]!.val : undefined;
  if (only?.type !== "scvBytes") throw signatureInvalid("ENTRY_MALFORMED");
  const webauthn = xdr.ScVal.fromXdr(Buffer.from(only.bytes.toBytes()));
  const bytesOf = (name: string) => {
    const value = field(webauthn, name);
    if (value.type !== "scvBytes") throw signatureInvalid("ENTRY_MALFORMED");
    return Buffer.from(value.bytes.toBytes());
  };
  const clientData = JSON.parse(bytesOf("client_data").toString("utf8")) as { challenge?: unknown };
  if (clientData.challenge !== Buffer.from(approval.authDigest, "hex").toString("base64url")) throw signatureInvalid("ENTRY_CHANGED");
  const signature = bytesOf("signature");
  if (signature.length !== 64 || BigInt(`0x${signature.subarray(32).toString("hex")}`) > P256_ORDER / 2n) throw signatureInvalid("SIGNATURE_NOT_LOW_S");
}

function decode(node: WireInvocation): DecodedInvocation {
  return {
    contract: node.contract, fn: node.fn, sub: node.sub.map(decode),
    args: node.args.map((text) => {
      const value = xdr.ScVal.fromXdr(text, "base64");
      const native = scValToNative(value) as unknown;
      const shown = typeof native === "string" || typeof native === "bigint" ? String(native) : JSON.stringify(native, (_k, v: unknown) =>
        typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v) ?? "none";
      return { type: value.type.slice(3).toLowerCase(), value: shown };
    }),
  };
}

const hashApproval = (approval: Approval) => createHash("sha256").update(stableJson(approval)).digest("hex");

export interface ApprovalConfig extends IdentityConfig {
  readonly pool: Pool;
  /** Public address of the fee sponsor, used as the simulation source. No key. */
  readonly sponsorAddress: string;
  readonly approvalTtlSeconds?: number;
  /** The clock an approval's expiry is checked against before a node is believed about it. Defaults to `now`. */
  readonly ledgerClock?: () => number;
}

export function createApprovals(config: ApprovalConfig) {
  const { pool, client, relyingParty: rp } = config;
  checkRelyingParty(rp);
  const now = config.now ?? Date.now;
  const ledgerClock = config.ledgerClock ?? now;
  const store = createChallengeStore(pool);
  const passphrase = client.network.passphrase;

  async function member(userId: string, credentialId: string): Promise<{ account: string; credential: Credential }> {
    const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [userId]);
    const account = rows[0]?.smart_account;
    if (!account) throw new Refusal("MEMBER_ACCOUNT_MISSING");
    const credential = (await listCredentials(pool, userId)).find((c) => c.credentialId === credentialId);
    if (!credential?.active) throw signatureInvalid("CREDENTIAL_UNKNOWN");
    return { account, credential };
  }

  /** Includes account mutations. Only the recovery planner may pass one; `prepare` refuses them. */
  async function prepareAny(request: ApprovalRequest, origin: string): Promise<Approval> {
    if (!rp.origins.includes(origin)) throw new Refusal("ORIGIN_REFUSED");
    const { account, credential } = await member(request.userId, request.credentialId);
    const rule = ruleOf(await readRules(client, account), config.webauthnVerifier, credential);
    if (!rule) throw signatureInvalid("CREDENTIAL_NOT_ON_CHAIN");

    const server = await client.rpc();
    const probe = new TransactionBuilder(new Account(config.sponsorAddress, "0"), { fee: "100", networkPassphrase: passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: request.contract, function: request.fn, args: [...request.args] }))
      .setTimeout(60).build();
    const simulation = await server.simulateTransaction(probe, undefined, "record");
    if (rpc.Api.isSimulationError(simulation)) throw new Refusal("SIMULATION_FAILED", { error: safeDiagnostic(simulation.error) });
    const recorded = simulation.result?.auth ?? [];
    const call: Invocation = { contract: request.contract, fn: request.fn, args: request.args, sub: request.sub ?? [] };
    assertExactAuth(recorded, [{ address: account, invocation: toWire(call) }], config.sponsorAddress);

    const ttl = config.approvalTtlSeconds ?? 120;
    const challengeId = randomUUID();
    const closeMs = await ledgerMs(client);
    // While an earlier entry for this operation could still take effect, this one shares its nonce and expiry.
    const { nonce, expirationLedger: expiration, ledgersLeft } = await bindNonce(pool, client, {
      passphrase, userId: request.userId, account, contract: request.contract, fn: request.fn, args: request.args, latestLedger: simulation.latestLedger,
      actionKey: `sponsor:${request.userId}:${challengeId}`,
      nonce: credentialsOf(recorded[0]!)!.nonce, expirationLedger: simulation.latestLedger + ledgersFor(ttl + 60, closeMs), now: ledgerClock(),
    });
    const unsigned = withSignature(recorded[0]!, expiration, xdr.ScVal.scvVoid(), nonce);
    const ruleIds = Array<number>(countNodes(unsigned.rootInvocation)).fill(rule.id);
    const digest = authDigest(unsigned, ruleIds, passphrase);
    const expiresAt = new Date(now() + Math.min(ttl * 1000, ledgersLeft * closeMs));
    const wire = fromXdrInvocation(unsigned.rootInvocation);
    const approval: Approval = {
      challengeId, userId: request.userId, account, credentialId: credential.credentialId, contextRuleId: rule.id, networkPassphrase: passphrase,
      contract: request.contract, fn: request.fn, args: request.args.map((a) => a.toXdr("base64")), sub: (request.sub ?? []).map(toWire),
      invocation: decode(wire), unsignedEntry: unsigned.toXdr("base64"), signatureExpirationLedger: expiration,
      authDigest: digest.toString("hex"), expiresAt: expiresAt.toISOString(),
      publicKey: { ...(await generateAuthenticationOptions({
        rpID: rp.rpId, challenge: new Uint8Array(digest), userVerification: "required", allowCredentials: [{ id: credential.credentialId }],
      })) },
    };
    await storeApprovalChallenge(pool, { id: challengeId, challenge: digest, purpose: "TX", userId: request.userId, origin, rpId: rp.rpId, boundHash: hashApproval(approval), expiresAt });
    return approval;
  }

  return {
    prepareAny,
    /** The passkey to prepare an approval for. */
    choose: (userId: string, choice?: SigningChoice) => chooseSigner(config, userId, choice),
    async prepare(request: ApprovalRequest, origin: string): Promise<Approval> {
      const { rows } = await pool.query<{ smart_account: string | null }>("SELECT smart_account FROM users WHERE id = $1", [request.userId]);
      const touches = (node: { contract: string; sub?: readonly Invocation[] }): boolean =>
        node.contract === rows[0]?.smart_account || (node.sub ?? []).some(touches);
      if (touches({ contract: request.contract, sub: request.sub ?? [] })) throw new Refusal("ACCOUNT_MUTATION_REFUSED");
      return prepareAny(request, origin);
    },

    /**
     * What `complete` checks that needs no lock and changes nothing: for a caller that must know the signature is good
     * before it takes one. `complete` checks all of it again.
     */
    async check(approval: Approval, assertion: Assertion, actor: { userId: string }): Promise<void> {
      if (new Date(approval.expiresAt).getTime() <= now()) throw new Refusal("OPERATION_EXPIRED");
      if (actor.userId !== approval.userId) throw signatureInvalid("CREDENTIAL_UNKNOWN");
      if (assertion.credentialId !== approval.credentialId) throw signatureInvalid("CREDENTIAL_MISMATCH");
      const { credential } = await member(actor.userId, approval.credentialId);
      await verifyAssertion(assertion, Buffer.from(approval.authDigest, "hex").toString("base64url"), credential.publicKey, rp);
    },

    /** `userId` and `origin` come from the session and the request; the approval from server storage. */
    async complete(approval: Approval, assertion: Assertion, actor: { userId: string; origin: string }): Promise<SignedOperation> {
      if (new Date(approval.expiresAt).getTime() <= now()) throw new Refusal("OPERATION_EXPIRED");
      if (actor.userId === approval.userId) await requireStillOnLedger(config, approval);
      const record = await takeChallenge(store, approval.challengeId, new Date(now()), { purpose: (p) => p === "TX", origin: actor.origin, rpId: rp.rpId });
      if (record.boundHash !== hashApproval(approval)) throw signatureInvalid("APPROVAL_CHANGED");
      if (actor.userId !== approval.userId || record.userId !== actor.userId) throw signatureInvalid("CREDENTIAL_UNKNOWN");
      if (assertion.credentialId !== approval.credentialId) throw signatureInvalid("CREDENTIAL_MISMATCH");
      const { credential } = await member(actor.userId, approval.credentialId);
      // The digest is part of the approval, which the challenge is bound to.
      const verified = await verifyAssertion(assertion, Buffer.from(approval.authDigest, "hex").toString("base64url"), credential.publicKey, rp);
      if (!(await store.recordCounter(credential.credentialId, verified.counter))) throw signatureInvalid("COUNTER_REGRESSION");
      const unsigned = xdr.SorobanAuthorizationEntry.fromXdr(approval.unsignedEntry, "base64");
      const ruleIds = Array<number>(countNodes(unsigned.rootInvocation)).fill(approval.contextRuleId);
      const signed = withSignature(unsigned, approval.signatureExpirationLedger, authPayload(config.webauthnVerifier, credential, ruleIds, verified)).toXdr("base64");
      assertSignedEntry(approval, signed);
      await markSigned(pool, `sponsor:${approval.userId}:${approval.challengeId}`);
      return {
        requestKey: approval.challengeId, contract: approval.contract, fn: approval.fn,
        args: approval.args.map((a) => xdr.ScVal.fromXdr(a, "base64")), auth: [signed],
      };
    },
  };
}

export type Approvals = ReturnType<typeof createApprovals>;

/** Builds a sponsor whose allowlist is exactly these calls. The composition root owns the key and the quotas. */
export type SponsorFactory = (allow: readonly AllowedCall[]) => Pick<ReturnType<typeof createSponsor>, "sponsor">;

export async function submitApproval(sponsorFor: SponsorFactory, approval: Approval, signed: SignedOperation, sessionId: string, groupId?: string) {
  assertSignedEntry(approval, signed.auth[0]);
  const call = xdr.SorobanAuthorizationEntry.fromXdr(signed.auth[0], "base64").rootInvocation;
  const root = fromXdrInvocation(call);
  if (signed.contract !== root.contract || signed.fn !== root.fn || stableJson(signed.args.map((a) => a.toXdr("base64"))) !== stableJson(root.args)) {
    throw signatureInvalid("ENTRY_CHANGED");
  }
  const nested = (node: WireInvocation): AllowedCall[] => node.sub.flatMap((c) => [{ contract: c.contract, fn: c.fn, nestedOnly: true }, ...nested(c)]);
  return sponsorFor([{ contract: signed.contract, fn: signed.fn }, ...nested(root)])
    .sponsor({ ...signed, sessionId, accountId: approval.userId, ...(groupId ? { groupId } : {}) });
}
