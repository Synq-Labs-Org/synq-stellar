/** HTTP on a temporary local database. EMULATOR passkeys (software authenticator) and a LOCAL_UNIT chain fixture. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import type { MandatePort, OperationRequest } from "../../../apps/api/src/ports.ts";
import { TESTNET_SMART_ACCOUNT } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { txStatePayload } from "../../../packages/schemas/src/index.ts";
import { verifyPrepared } from "../../../apps/web/src/lib/signing.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createDeploymentSponsor } from "../../../packages/sponsor/src/index.ts";
import { fixtureContract, LocalChain } from "./local-chain.ts";
import { addPasskey, ORIGIN, signInRequest, signUp, sponsorSigner, startServer, type Member } from "./support.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let server: Awaited<ReturnType<typeof startServer>>;
const groupContract = fixtureContract("mandate");
let operationRequest: OperationRequest;
// TEST ONLY: stands in for the mandate service, which needs a deployed group.
const mandate = { pauseRequest: async () => operationRequest } as unknown as MandatePort;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  server = await startServer(db.pool, chain, { mandate });
}, 60_000);
afterAll(async () => {
  await server.app.close();
  await db.drop();
}, 60_000);

const http = (...args: Parameters<typeof server.http>) => server.http(...args);
const deploy = (member: Member, key: string = randomUUID()) => http(member.cookie, "POST", "/v1/account/deployment", {}, { "idempotency-key": key });
const account = async (member: Member) => (await http(member.cookie, "GET", "/v1/account")).body;
const rulesOf = async (member: Member) => chain.contracts.get((await account(member)).smartAccount)!.rules;
const refusal = (status: number, code: string, field?: string) => ({ status, body: { error: { code, ...(field ? { field } : {}) } } });
const sign = (device: SoftwareAuthenticator, operation: { credentialId: string; signingPayload: string }) =>
  device.get(operation.credentialId, operation.signingPayload);
const submit = (member: Member, operation: { operationId: string; credentialId: string; signingPayload: string }, device = member.device) =>
  http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`, sign(device, operation));

async function deployed(name: string): Promise<Member> {
  const member = await signUp(server.http, name);
  const reply = await deploy(member);
  expect(reply.body.transaction.finality).toBe("CONFIRMED");
  return member;
}

async function withRecovery(name: string) {
  const member = await deployed(name);
  const recovery = await addPasskey(server.http, member, "RECOVERY");
  const operation = (await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery })).body;
  expect((await submit(member, operation)).body.transaction.finality).toBe("CONFIRMED");
  return { member, recovery };
}

describe("sign up, deploy, sign in over HTTP", () => {
  it("creates one account, labelled EMULATOR, and signs in again after sign out", async () => {
    const member = await signUp(server.http, "Asha");
    expect(await account(member)).toMatchObject({ smartAccount: null, deployment: null, passkeys: [{ kind: "EMULATOR", role: "OWNER", active: true }] });
    const sends = chain.sent.length;
    const first = await deploy(member);
    expect(first).toMatchObject({ status: 200, body: { transaction: { finality: "CONFIRMED", state: "CONFIRMED" } } });
    expect(first.body.smartAccount).toMatch(/^C/);
    expect(chain.contracts.get(first.body.smartAccount)!.wasmHash).toBe(TESTNET_SMART_ACCOUNT.accountWasmHash);
    expect((await deploy(member)).body).toEqual(first.body);
    expect(chain.sent.length).toBe(sends + 1);

    expect((await http(member.cookie, "POST", "/v1/auth/logout", {})).status).toBe(200);
    expect(await http(member.cookie, "GET", "/v1/account")).toMatchObject(refusal(401, "UNAUTHENTICATED"));
    const login = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, member.passkey));
    expect(login.body.user.id).toBe(member.userId);
    expect(login.cookie).not.toBe(member.cookie);
    expect((await http(login.cookie, "GET", "/v1/auth/session")).body.user.displayName).toBe("Asha");
  });

  it("requires a session on every account route", async () => {
    for (const [method, path] of [["GET", "/v1/account"], ["POST", "/v1/account/deployment"], ["POST", "/v1/account/passkeys/challenge"],
      ["POST", "/v1/account/passkeys"], ["POST", "/v1/account/recovery"], ["POST", "/v1/account/rotation"], ["POST", `/v1/account/operations/${randomUUID()}/signature`]] as const) {
      expect(await http(null, method, path), path).toMatchObject(refusal(401, "UNAUTHENTICATED"));
    }
  });
});

describe("wrong origin and replay", () => {
  it("refuses a foreign request origin, a ceremony made on another origin, a reused challenge and a replayed counter", async () => {
    const member = await signUp(server.http, "Ben");
    expect(await http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" }, { origin: "https://evil.example" })).toMatchObject(refusal(403, "ORIGIN_REFUSED"));

    const phished = new SoftwareAuthenticator("https://evil.example");
    const challenge = await http(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "Mallory" });
    expect(await http(null, "POST", "/v1/auth/verify", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...phished.register(challenge.body.publicKey) } }))
      .toMatchObject(refusal(401, "AUTH_FAILED"));
    const login = await http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    const elsewhere = member.device.get(member.passkey, login.body.publicKey.challenge, { origin: "https://evil.example" });
    expect(await http(null, "POST", "/v1/auth/verify", { challengeId: login.body.challengeId, credential: { type: "ASSERTION", ...elsewhere } }))
      .toMatchObject(refusal(401, "AUTH_FAILED"));

    const request = await signInRequest(server.http, member.device, member.passkey);
    const key = randomUUID();
    expect((await http(null, "POST", "/v1/auth/verify", request, { "idempotency-key": key })).status).toBe(200);
    // Same key: the session token is never stored for replay. Another key: the challenge is used up.
    expect(await http(null, "POST", "/v1/auth/verify", request, { "idempotency-key": key })).toMatchObject(refusal(409, "IDEMPOTENCY_REPLAY_UNAVAILABLE"));
    const replay = await http(null, "POST", "/v1/auth/verify", request);
    expect(replay).toMatchObject(refusal(401, "AUTH_FAILED"));
    expect(replay.cookie).toBeNull();

    const next = await http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    const stale = member.device.get(member.passkey, next.body.publicKey.challenge, { counter: 1 });
    expect(await http(null, "POST", "/v1/auth/verify", { challengeId: next.body.challengeId, credential: { type: "ASSERTION", ...stale } }))
      .toMatchObject(refusal(401, "AUTH_FAILED"));
    expect((await db.pool.query("SELECT sign_count FROM credentials WHERE credential_id = $1", [member.passkey])).rows[0].sign_count).toBe("2");
  });
});

describe("second passkey and recovery rotation", () => {
  it("keeps a new passkey unusable until its rule exists, rotates a lost one, and never removes the last rule", async () => {
    const member = await deployed("Cy");
    const recovery = await addPasskey(server.http, member, "RECOVERY");
    expect(await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, recovery))).toMatchObject(refusal(401, "AUTH_FAILED"));

    // One rule: no removal can be prepared, whoever is named as signer.
    const rotate = (signer: string, old: string, replacement: string) =>
      http(member.cookie, "POST", "/v1/account/rotation", { signerCredentialId: signer, oldCredentialId: old, replacementCredentialId: replacement });
    expect(await rotate(member.passkey, member.passkey, recovery)).toMatchObject(refusal(400, "REQUEST_INVALID", "SELF_REMOVAL_REFUSED"));
    expect((await rotate(recovery, member.passkey, "bm9uZQ")).status).toBe(404);
    expect((await rotate(recovery, member.passkey, await addPasskey(server.http, member, "OWNER"))).status).toBe(400);
    expect(await rulesOf(member)).toHaveLength(1);

    const added = await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery });
    expect(added.body).toMatchObject({ kind: "ADD_PASSKEY", function: "add_context_rule", credentialId: member.passkey });
    // Says which passkey gains control, not only which one signs.
    expect(added.body.summary).toContain(`passkey ${recovery.slice(0, 8)} (recovery, key fingerprint `);
    expect((await submit(member, added.body)).body.transaction.finality).toBe("CONFIRMED");
    expect((await account(member)).passkeys.find((p: { credentialId: string }) => p.credentialId === recovery).active).toBe(true);
    expect(await submit(member, added.body)).toMatchObject(refusal(401, "AUTH_FAILED"));

    const newDevice = new SoftwareAuthenticator(ORIGIN);
    const replacement = await addPasskey(server.http, member, "OWNER", newDevice);
    const first = (await rotate(recovery, member.passkey, replacement)).body.operation;
    expect(first.function).toBe("add_context_rule");
    expect((await submit(member, first)).body.transaction.finality).toBe("CONFIRMED");
    const second = (await rotate(recovery, member.passkey, replacement)).body.operation;
    expect(second).toMatchObject({ kind: "REMOVE_PASSKEY", function: "remove_context_rule", credentialId: recovery });
    expect((await submit(member, second)).body.transaction.finality).toBe("CONFIRMED");
    // The removal ended every session, and the lost passkey no longer signs in.
    expect(await http(member.cookie, "GET", "/v1/account")).toMatchObject(refusal(401, "UNAUTHENTICATED"));
    expect(await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, member.device, member.passkey))).toMatchObject(refusal(401, "AUTH_FAILED"));
    member.cookie = (await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, newDevice, replacement))).cookie!;
    expect((await rotate(recovery, member.passkey, replacement)).body).toEqual({ operation: null });
    expect(await rulesOf(member)).toHaveLength(2);
  });
});

describe("cross-user attempts", () => {
  it("binds challenges, passkeys, operations and executions to the session user", async () => {
    const { member: alice } = await withRecovery("Alice");
    const bob = await deployed("Bob");
    const sends = chain.sent.length;

    const challenge = await http(alice.cookie, "POST", "/v1/account/passkeys/challenge", { role: "OWNER" });
    const attestation = new SoftwareAuthenticator(ORIGIN).register(challenge.body.publicKey);
    expect(await http(bob.cookie, "POST", "/v1/account/passkeys", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...attestation } }))
      .toMatchObject(refusal(401, "AUTH_FAILED"));

    expect((await http(bob.cookie, "POST", "/v1/account/recovery", { signerCredentialId: bob.passkey, addCredentialId: alice.passkey })).status).toBe(404);
    expect((await http(bob.cookie, "POST", "/v1/account/recovery", { signerCredentialId: alice.passkey, addCredentialId: bob.passkey })).status).not.toBe(200);
    expect((await http(bob.cookie, "POST", "/v1/account/rotation", { signerCredentialId: alice.passkey, oldCredentialId: bob.passkey, replacementCredentialId: alice.passkey.slice(1) })).status).toBe(404);

    const third = await addPasskey(server.http, alice, "OWNER");
    const mine = (await http(alice.cookie, "POST", "/v1/account/rotation", { signerCredentialId: alice.passkey, oldCredentialId: third, replacementCredentialId: bob.passkey }));
    expect(mine.status).toBe(404);
    const bobSecond = await addPasskey(server.http, bob, "RECOVERY");
    const operation = (await http(bob.cookie, "POST", "/v1/account/recovery", { signerCredentialId: bob.passkey, addCredentialId: bobSecond })).body;
    expect((await submit(alice, operation, bob.device)).status).toBe(404);
    expect(chain.sent.length).toBe(sends);
    // Alice's attempt did not consume Bob's approval.
    expect((await submit(bob, operation)).body.transaction.finality).toBe("CONFIRMED");
  });
});

describe("group operations through the sponsor port", () => {
  it("prepares and submits a member-signed call once, only on the group's recorded contract", async () => {
    const owner = await deployed("Dee");
    const other = await deployed("Eli");
    const groupId = (await http(owner.cookie, "POST", "/v1/groups", { name: "ops" })).body.id as string;
    await db.pool.query("UPDATE groups SET mandate = $2 WHERE id = $1", [groupId, groupContract]);
    const request = (contract: string, fn = "pause"): OperationRequest => ({
      kind: "PAUSE", groupId, summary: "FIXTURE pause",
      invocation: { contract, function: fn, args: [{ name: "member", type: "address", value: "" }], subInvocations: [] },
    });
    const memberAccount = (await account(owner)).smartAccount;
    const prepare = async (contract: string, fn?: string) => {
      operationRequest = request(contract, fn);
      operationRequest.invocation.args[0]!.value = memberAccount;
      return http(owner.cookie, "POST", `/v1/groups/${groupId}/pause`, {});
    };
    expect(await prepare(fixtureContract("elsewhere"))).toMatchObject(refusal(400, "REQUEST_INVALID", "SPONSOR_CALL_NOT_ALLOWED"));
    expect(await prepare(groupContract, "activate")).toMatchObject(refusal(400, "REQUEST_INVALID", "SPONSOR_CALL_NOT_ALLOWED"));

    const prepared = (await prepare(groupContract)).body;
    expect(prepared).toMatchObject({ kind: "PAUSE", credentialId: owner.passkey, rpId: "localhost", allowCredentials: [{ type: "public-key", id: owner.passkey }] });
    // The browser's own recomputation, from what the server sent.
    vi.stubGlobal("location", { hostname: "localhost" });
    expect(Buffer.from((await verifyPrepared(prepared)).challenge as Uint8Array).toString("base64url")).toBe(prepared.signingPayload);
    await expect(verifyPrepared({ ...prepared, invocation: { ...prepared.invocation, function: "approve" } })).rejects.toThrow("function differs");
    vi.unstubAllGlobals();
    const sends = chain.sent.length;
    const path = `/v1/operations/${prepared.operationId}/signature`;
    expect((await http(other.cookie, "POST", path, sign(owner.device, prepared))).status).toBe(404);
    // An account route does not take a group operation.
    expect((await submit(owner, prepared)).status).toBe(404);
    const done = await http(owner.cookie, "POST", path, sign(owner.device, prepared));
    expect(done.body).toMatchObject({ groupId, transaction: { finality: "CONFIRMED" } });
    expect(txStatePayload(done.body.executionId, done.body.transaction)).toMatchObject({ transaction: done.body.transaction.txHash, state: "CONFIRMED", ledger: expect.any(Number) });
    expect((await http(owner.cookie, "GET", `/v1/executions/${done.body.executionId}`)).body.transaction.finality).toBe("CONFIRMED");
    expect((await http(other.cookie, "GET", `/v1/executions/${done.body.executionId}`)).status).toBe(404);
    expect((await http(owner.cookie, "POST", path, sign(owner.device, prepared))).status).toBe(401);
    expect(chain.sent.length).toBe(sends + 1);
  });
});

describe("quota, fee cap and pinned code", () => {
  it("refuses over quota or fee cap with nothing sent, and the same user can deploy once within them", async () => {
    const member = await signUp(server.http, "Fay");
    const sends = chain.sent.length;
    const attempt = async (deployment: Partial<typeof DEFAULT_LIMITS.deployment>) => {
      const tight = await startServer(db.pool, chain, { limits: { ...DEFAULT_LIMITS, deployment: { ...DEFAULT_LIMITS.deployment, ...deployment } } });
      try { return await tight.http(member.cookie, "POST", "/v1/account/deployment", {}); } finally { await tight.app.close(); }
    };
    expect(await attempt({ perAccount: { maxStroops: 25_000_000n, maxOperations: 0 } })).toMatchObject(refusal(429, "QUOTA_EXCEEDED", "SPONSOR_QUOTA_EXCEEDED"));
    expect(await attempt({ global: { maxStroops: 1n, maxOperations: 300 } })).toMatchObject(refusal(429, "QUOTA_EXCEEDED", "SPONSOR_QUOTA_EXCEEDED"));
    expect(await attempt({ maxFeeStroops: 100n })).toMatchObject(refusal(400, "FEE_CEILING_EXCEEDED", "FEE_CAP_EXCEEDED"));
    expect(chain.sent.length).toBe(sends);
    expect((await deploy(member)).body.transaction.finality).toBe("CONFIRMED");
    const usage = await db.pool.query("SELECT operations FROM sponsor_usage WHERE scope_kind = 'ACCOUNT' AND scope_id = $1", [`deploy:${member.userId}`]);
    expect(usage.rows).toEqual([{ operations: 1 }]);
  });

  it("will not sponsor any other code hash, and never calls the signer for it", async () => {
    const signEnvelope = vi.fn(sponsorSigner.signEnvelope);
    const quota = { maxStroops: 10_000_000n, maxOperations: 5 };
    const sponsor = createDeploymentSponsor({
      client: chain.client(), store: createExecutionStore(db.pool), signer: { publicKey: sponsorSigner.publicKey, signEnvelope },
      policy: { ...TESTNET_SMART_ACCOUNT, maxFeeStroops: 5_000_000n, perSession: quota, perAccount: quota, global: quota },
    });
    const passkey = { credentialId: "Zml4dHVyZQ", publicKey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]) };
    const sends = chain.sent.length;
    await expect(sponsor.deploy({ sessionId: "s", accountId: "a", requestKey: "1", wasmHash: "0".repeat(64), passkey })).rejects.toMatchObject({ code: "SPONSOR_WASM_NOT_ALLOWED" });
    expect(signEnvelope).not.toHaveBeenCalled();
    expect(chain.sent.length).toBe(sends);
    expect((await db.pool.query("SELECT 1 FROM executions WHERE action_key = 'deploy:a:1'")).rowCount).toBe(0);
  });
});

describe("uncertain outcomes", () => {
  it("a lost reply is UNKNOWN, then settled by hash without a second send", async () => {
    const member = await signUp(server.http, "Gil");
    const sends = chain.sent.length;
    chain.send = "LOSE_RESPONSE";
    const key = randomUUID();
    const first = await deploy(member, key);
    chain.send = "ACCEPT";
    expect(first.body).toMatchObject({ smartAccount: null, transaction: { finality: "UNKNOWN" } });
    expect((await deploy(member, key)).body).toEqual(first.body);
    const again = await deploy(member);
    expect(again.body).toMatchObject({ executionId: first.body.executionId, transaction: { finality: "CONFIRMED", txHash: first.body.transaction.txHash } });
    expect(again.body.smartAccount).toMatch(/^C/);
    expect(chain.sent.length).toBe(sends + 1);
  });

  it("a dropped send is never resent; a new attempt needs proof of expiry", async () => {
    const member = await signUp(server.http, "Hal");
    const sends = chain.sent.length;
    chain.send = "DROP";
    const first = await deploy(member);
    chain.send = "ACCEPT";
    expect(first.body.transaction.finality).toBe("UNKNOWN");
    expect((await deploy(member)).body).toEqual(first.body);
    expect((await account(member)).deployment.transaction.finality).toBe("UNKNOWN");
    expect(chain.sent.length).toBe(sends + 1);
    chain.offsetSeconds += 600;
    expect((await account(member)).deployment.transaction.finality).toBe("FAILED");
    const second = await deploy(member);
    expect(second.body.transaction.finality).toBe("CONFIRMED");
    expect(second.body.executionId).not.toBe(first.body.executionId);
    expect(chain.sent.length).toBe(sends + 2);
  });

  it("a failure after the send leaves the idempotency key outcome-unknown", async () => {
    const member = await signUp(server.http, "Ida");
    const sends = chain.sent.length;
    chain.readBackWasmHash = "1".repeat(64);
    const key = randomUUID();
    expect(await deploy(member, key)).toMatchObject(refusal(500, "INTERNAL"));
    chain.readBackWasmHash = null;
    expect(await deploy(member, key)).toMatchObject(refusal(409, "IDEMPOTENCY_OUTCOME_UNKNOWN"));
    expect(chain.sent.length).toBe(sends + 1);
    expect((await account(member)).smartAccount).toMatch(/^C/);
  });

  it("an account change with a lost reply is followed up by hash", async () => {
    const member = await deployed("Jo");
    const recovery = await addPasskey(server.http, member, "RECOVERY");
    const operation = (await http(member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: member.passkey, addCredentialId: recovery })).body;
    const sends = chain.sent.length;
    chain.send = "LOSE_RESPONSE";
    expect((await submit(member, operation)).body.transaction.finality).toBe("UNKNOWN");
    chain.send = "ACCEPT";
    expect((await account(member)).passkeys.map((p: { active: boolean }) => p.active)).toEqual([true, true]);
    expect(chain.sent.length).toBe(sends + 1);
  });
});

describe("per-IP limits", () => {
  it("limits routes that need no session, separately from signed-in ones", async () => {
    const member = await signUp(server.http, "Kay");
    const generous = { capacity: 1000, refillPerSecond: 1000 };
    const limited = await startServer(db.pool, chain, { rateLimits: { ip: generous, session: generous, account: generous, anonymous: { capacity: 2, refillPerSecond: 0.01 } } });
    try {
      const login = () => limited.http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
      expect([(await login()).status, (await login()).status, (await login()).status]).toEqual([200, 200, 429]);
      expect(await limited.http(null, "POST", "/v1/auth/verify", {})).toMatchObject(refusal(429, "RATE_LIMITED"));
      expect((await limited.http(member.cookie, "GET", "/v1/auth/session")).status).toBe(200);
      expect((await limited.http(null, "GET", "/healthz")).status).toBe(200);
    } finally {
      await limited.app.close();
    }
  });
});
