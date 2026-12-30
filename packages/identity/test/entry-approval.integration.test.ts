/** Local Postgres, EMULATOR passkeys, the labelled RPC fixture and a stand-in for the account's rules. No network. */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import { temporaryDatabase } from "../../ledger/test/db.ts";
import { addressEntry, FixtureRpc, fixtureContract } from "../../chain-stellar/test/fixtures.ts";
import { contractIdFor } from "../../sponsor/src/index.ts";
import {
  createEntryApprovals, createIdentityService, keyData, listCredentials, TESTNET_SMART_ACCOUNT, type ContextRule,
} from "../src/index.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";

const origin = "http://localhost:3000";
const relyingParty = { rpId: "localhost", rpName: "Sync", origins: [origin] };
const factory = fixtureContract("account factory");
const rpc = new FixtureRpc();
let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let rules: ContextRule[] = [];

beforeAll(async () => { db = await temporaryDatabase(); }, 60000);
afterAll(async () => { await db.drop(); }, 60000);

async function member() {
  const identity = createIdentityService({ pool: db.pool, client: rpc.client(), ...TESTNET_SMART_ACCOUNT, relyingParty, allowEmulator: true });
  const device = new SoftwareAuthenticator();
  const { challengeId, publicKey } = await identity.challenge({ purpose: "REGISTER", displayName: "fixture" }, origin);
  const attestation = device.register(publicKey);
  const session = await identity.verify({ challengeId, credential: { type: "REGISTRATION", ...attestation } }, origin);
  const credential = (await listCredentials(db.pool, session.user.id))[0]!;
  const address = contractIdFor(rpc.passphrase, factory, createHash("sha256").update(keyData(credential)).digest());
  return { userId: session.user.id, device, credential, address };
}

const approvals = () => createEntryApprovals({ pool: db.pool, client: rpc.client(), ...TESTNET_SMART_ACCOUNT, relyingParty, rulesOf: async () => rules });

/** A tree of three contexts, as a payment has, with the expiry the server chose. */
function entryFor(account: string, expiry = 5000, child = "token"): string {
  const transfer = { contract: fixtureContract(child), fn: "transfer", args: [] };
  const entry = addressEntry(account, { contract: fixtureContract("router"), fn: "pay", args: [], sub: [transfer, transfer] });
  const c = entry.credentials.value as xdr.SorobanAddressCredentials;
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: c.address, nonce: 42n, signatureExpirationLedger: expiry, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: entry.rootInvocation,
  }).toXdr("base64");
}

const ruleIdsOf = (signed: string) => {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64");
  const payload = (entry.credentials.value as xdr.SorobanAddressCredentials).signature;
  return (scValToNative(payload) as { context_rule_ids: number[] }).context_rule_ids;
};

describe("approval of a server-built entry", () => {
  it("signs for an account that does not exist yet, at the address derived from the passkey", async () => {
    const m = await member();
    const a = approvals();
    const approval = await a.prepare({ userId: m.userId, credentialId: m.credential.credentialId, unsignedEntry: entryFor(m.address), newAccountFactory: factory }, origin);
    expect(approval).toMatchObject({ account: m.address, contextRuleId: 0 });
    const assertion = m.device.get(m.credential.credentialId, Buffer.from(approval.authDigest, "hex").toString("base64url"));
    const signed = await a.complete(approval, assertion, { userId: m.userId, origin });
    expect(ruleIdsOf(signed)).toEqual([0, 0, 0]);
    await expect(a.complete(approval, assertion, { userId: m.userId, origin })).rejects.toMatchObject({ detail: { reason: "CHALLENGE_REUSED" } });
    // Another passkey's address is refused: nobody signs for an account that is not derived from their own key.
    await expect(a.prepare({ userId: m.userId, credentialId: m.credential.credentialId, unsignedEntry: entryFor(fixtureContract("chosen")), newAccountFactory: factory }, origin))
      .rejects.toMatchObject({ detail: { reason: "ENTRY_CHANGED" } });
  });

  it("sends the on-chain rule of the passkey once per context, and refuses what it must", async () => {
    const m = await member();
    const account = fixtureContract("existing account");
    await db.pool.query("UPDATE users SET smart_account = $2 WHERE id = $1", [m.userId, account]);
    const a = approvals();
    const request = { userId: m.userId, credentialId: m.credential.credentialId, unsignedEntry: entryFor(account) };
    rules = [];
    await expect(a.prepare(request, origin)).rejects.toMatchObject({ detail: { reason: "CREDENTIAL_NOT_ON_CHAIN" } });
    rules = [{ id: 3, name: "fixture", ownerShaped: true, verifier: TESTNET_SMART_ACCOUNT.webauthnVerifier, keyData: keyData(m.credential) }];
    const approval = await a.prepare(request, origin);
    const assertion = m.device.get(m.credential.credentialId, Buffer.from(approval.authDigest, "hex").toString("base64url"));
    await expect(a.complete({ ...approval, contextRuleId: 0 }, assertion, { userId: m.userId, origin })).rejects.toMatchObject({ detail: { reason: "APPROVAL_CHANGED" } });
    const again = await a.prepare(request, origin);
    const signed = await a.complete(again, m.device.get(m.credential.credentialId, Buffer.from(again.authDigest, "hex").toString("base64url")), { userId: m.userId, origin });
    expect(ruleIdsOf(signed)).toEqual([3, 3, 3]);

    await expect(a.prepare({ ...request, newAccountFactory: factory }, origin)).rejects.toMatchObject({ code: "ACCOUNT_EXISTS" });
    await expect(a.prepare({ ...request, unsignedEntry: entryFor(account, rpc.ledger) }, origin)).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
    const onItself = xdr.SorobanAuthorizationEntry.fromXdr(entryFor(account), "base64");
    const own = addressEntry(account, { contract: account, fn: "add_signer", args: [] });
    const mutation = new xdr.SorobanAuthorizationEntry({ credentials: onItself.credentials, rootInvocation: own.rootInvocation }).toXdr("base64");
    await expect(a.prepare({ ...request, unsignedEntry: mutation }, origin)).rejects.toMatchObject({ code: "ACCOUNT_MUTATION_REFUSED" });
    await expect(a.prepare(request, "https://evil.example")).rejects.toMatchObject({ code: "ORIGIN_REFUSED" });
  });

  it("never prepares an entry again once it has been approved, even with a counter that does not move", async () => {
    const m = await member();
    const a = approvals();
    const request = { userId: m.userId, credentialId: m.credential.credentialId, unsignedEntry: entryFor(m.address, 5001), newAccountFactory: factory };
    const first = await a.prepare(request, origin);
    const assertion = m.device.get(m.credential.credentialId, Buffer.from(first.authDigest, "hex").toString("base64url"), { counter: 0 });
    await a.complete(first, assertion, { userId: m.userId, origin });
    await expect(a.prepare(request, origin)).rejects.toMatchObject({ code: "ENTRY_ALREADY_APPROVED" });
  });
});
