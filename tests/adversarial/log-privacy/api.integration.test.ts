/**
 * The real API, identity, sponsor, conversation and ledger code over HTTP with planted values, then a search of every
 * log line and stored error record. EMULATOR passkeys; fixture chain with FAULT INJECTION where stated.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import type { MandatePort, OperationRequest } from "../../../apps/api/src/ports.ts";
import { buildServer } from "../../../apps/api/src/server.ts";
import { createChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Transaction, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { fixtureContract, LocalChain } from "../../integration/identity-api/local-chain.ts";
import { approvalOf, httpClient, ORIGIN, sponsorSigner, type Http } from "../../integration/identity-api/support.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { capture, leaked, marker } from "./capture.ts";
import { storedBytes, watchStoredBytes } from "./stored-bytes.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";

const planted = new Map<string, string>();
const plant = (name: string, value: string) => { planted.set(planted.has(name) ? `${name}#${planted.size}` : name, value); return value; };
const chosen = (name: string) => plant(name, marker(name));

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let app: Awaited<ReturnType<typeof buildServer>>;
let http: Http;
let base: string;
let out: ReturnType<typeof capture>;
/** FAULT INJECTION: the next authorized simulation fails and echoes what it was sent, as host diagnostics can. */
let echoAuth = false;
let echoed: string[] = [];
let pauseError: Error | null = null;
let pause: OperationRequest;
const groupContract = fixtureContract("mandate");

beforeAll(async () => {
  out = capture();
  db = await temporaryDatabase();
  await watchStoredBytes(db.pool);
  chain = new LocalChain();
  const inner = await chain.client().rpc();
  const server: RpcPort = {
    ...inner,
    simulateTransaction: (async (tx: Transaction, resources: undefined, mode: "enforce") => {
      const auth = ((tx.operations[0] as unknown as { auth?: { toXdr(f: "base64"): string }[] }).auth ?? []).map((a) => a.toXdr("base64"));
      if (!echoAuth || mode !== "enforce") return inner.simulateTransaction(tx, resources, mode);
      echoed = auth;
      return { _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], error: `FAULT INJECTION auth failed: ${auth.join(" ")}` };
    }) as RpcPort["simulateTransaction"],
  };
  const client = createChainClient({ rpcUrl: "https://fixture.invalid", server });
  const mandate = { pauseRequest: async () => { if (pauseError) throw pauseError; return pause; } } as unknown as MandatePort;
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: { level: "trace", stream: out.stream },
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous },
    ports: { ...composePorts({ pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, limits: DEFAULT_LIMITS, poll: { attempts: 2, intervalMs: 1 } }).ports, mandate },
  });
  base = await app.listen({ host: "127.0.0.1", port: 0 });
  http = httpClient(base);
  plant("database password", new URL(db.url).password);
}, 60_000);

afterAll(async () => {
  out.restore();
  await app.close();
  await db.drop();
}, 60_000);

function keep(kind: string, record: object) {
  for (const [name, value] of Object.entries(record)) if (typeof value === "string") plant(`${kind} ${name}`, value);
}

async function member(label: string) {
  const device = new SoftwareAuthenticator(ORIGIN);
  const name = plant(`${label} email-like name`, `${marker("mail").toLowerCase()}@example.test`);
  const challenge = await http(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: name });
  if (challenge.status !== 200) throw new Error(`challenge ${challenge.status} ${JSON.stringify(challenge.body)}`);
  plant(`${label} challenge`, challenge.body.publicKey.challenge);
  const attestation = device.register(challenge.body.publicKey);
  keep(`${label} registration`, attestation);
  const verified = await http(null, "POST", "/v1/auth/verify", { challengeId: challenge.body.challengeId, credential: { type: "REGISTRATION", ...attestation } });
  plant(`${label} session token`, verified.cookie!.split("=")[1]!);
  return { device, cookie: verified.cookie!, passkey: attestation.credentialId, userId: verified.body.user.id as string };
}

const query = async (sql: string) => (await db.pool.query(sql)).rows.map((r) => JSON.stringify(r)).join("\n");
const errorRecords = async () => [await query("SELECT denial_code, effect FROM executions"), await query("SELECT * FROM quarantine")].join("\n");

describe("API flows with planted values", () => {
  it("writes none of them to the log, and no token to a stored error record", async () => {
    const owner = await member("owner");
    const guest = await member("guest");
    await http(owner.cookie, "POST", "/v1/account/deployment", {});
    await http(guest.cookie, "POST", "/v1/account/deployment", {});

    const login = await http(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    const assertion = owner.device.get(owner.passkey, login.body.publicKey.challenge);
    keep("login", assertion);
    const signedIn = await http(null, "POST", "/v1/auth/verify", { challengeId: login.body.challengeId, credential: { type: "ASSERTION", ...assertion } });
    plant("second session token", signedIn.cookie!.split("=")[1]!);
    // Replayed, so the refusal path sees the same passkey data.
    await http(null, "POST", "/v1/auth/verify", { challengeId: login.body.challengeId, credential: { type: "ASSERTION", ...assertion } });

    const groupId = (await http(owner.cookie, "POST", "/v1/groups", { name: chosen("group name") })).body.id as string;
    await joinGroupAsContact(async (by: { cookie: string }, path, body) => {
      const reply = await http(by.cookie, "POST", path, body);
      expect(reply.status).toBe(200);
      return reply.body;
    }, owner, { actor: guest, userId: guest.userId }, groupId);
    // People: a username searched, an invite link's token in every place it goes, and direct messages.
    const searched = plant("searched username", `findme_${marker("u").replace(/[^a-f0-9]/g, "").slice(0, 12)}`);
    await http(owner.cookie, "GET", `/v1/people/find?username=${searched}`);
    await http(null, "GET", `/v1/usernames/${searched}`);
    await http(guest.cookie, "POST", "/v1/me/username", { username: searched });
    expect((await http(owner.cookie, "GET", `/v1/people/find?username=%40${searched}`)).status).toBe(200);
    const linkToken = plant("invite token", (await http(owner.cookie, "POST", "/v1/me/invite-link", {})).body.token);
    await http(null, "GET", `/v1/invite-links/${linkToken}`);
    await http(guest.cookie, "POST", `/v1/invite-links/${linkToken}/request`, {});
    await http(null, "GET", `/v1/invite-links/${chosen("bad link token")}`);
    await http(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "n", invite: linkToken });
    const directChat = (await http(owner.cookie, "GET", "/v1/people")).body.chats[0].chatId as string;
    expect((await http(owner.cookie, "POST", `/v1/chats/${directChat}/messages`, { text: chosen("direct message") })).status).toBe(200);
    await http(guest.cookie, "GET", `/v1/chats/${directChat}/messages`);
    await http(guest.cookie, "GET", "/v1/people/events?after=0");
    const chat = `${chosen("chat text")} my mail is ${chosen("chat mail")}@example.test, limit 500 USDC`;
    expect((await http(owner.cookie, "POST", `/v1/groups/${groupId}/messages`, { text: chat })).status).toBe(200);
    await http(owner.cookie, "POST", `/v1/groups/${groupId}/preferences/extract`, {});
    await http(owner.cookie, "GET", `/v1/groups/${groupId}/events`);

    // Refused requests carrying values in every place a request has.
    await http(`sync_session=${chosen("forged cookie")}`, "GET", "/v1/groups");
    await http(null, "GET", `/v1/${chosen("unknown path")}?token=${chosen("query value")}`);
    await http(owner.cookie, "POST", `/v1/invites/${chosen("bad invite")}/accept`, {});
    await http(owner.cookie, "POST", "/v1/groups", { name: "x", [chosen("extra field")]: chosen("extra value") });
    await http(owner.cookie, "POST", `/v1/groups/${groupId}/messages`, { text: chosen("oversized").repeat(2000) });
    await http(owner.cookie, "GET", "/v1/groups", undefined, { authorization: `Bearer ${chosen("bearer")}`, "x-api-key": chosen("api key header") });
    await fetch(`${base}/v1/groups`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "idempotency-key": randomUUID() }, body: `{"a": ${chosen("malformed json")}` });
    await http(owner.cookie, "POST", "/v1/groups", { name: "x" }, { origin: `https://${chosen("foreign origin")}.example` });

    // A signed account change whose reply is lost.
    const added = await http(owner.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" });
    const recovery = owner.device.register(added.body.publicKey);
    keep("recovery registration", recovery);
    const approval = approvalOf(owner, added.body.challengeId, recovery);
    keep("recovery approval", approval);
    await http(owner.cookie, "POST", "/v1/account/passkeys", { challengeId: added.body.challengeId, credential: { type: "REGISTRATION", ...recovery }, approval });
    const operation = (await http(owner.cookie, "POST", "/v1/account/recovery", { signerCredentialId: owner.passkey, addCredentialId: recovery.credentialId })).body;
    const signature = owner.device.get(operation.credentialId, operation.signingPayload);
    keep("operation", signature);
    chain.send = "LOSE_RESPONSE";
    expect((await http(owner.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`, signature)).status).toBe(200);
    chain.send = "ACCEPT";
    await http(owner.cookie, "GET", "/v1/account");

    const rows = await storedBytes(db.pool);
    expect(rows.length).toBeGreaterThan(0);
    for (const { stored, signedXdr } of rows) {
      plant("signed transaction", signedXdr);
      plant("stored transaction", stored);
      const tx = TransactionBuilder.fromXdr(signedXdr, "Test SDF Network ; September 2015") as Transaction;
      plant("envelope signature", tx.signatures[0]!.signature.toString());
      plant("envelope signature (base64)", Buffer.from(tx.signatures[0]!.signature.toXdr()).toString("base64").slice(8, 80));
    }

    expect(out.lines.length).toBeGreaterThan(20);
    expect(leaked(out.text(), planted)).toEqual([]);
    expect(leaked(await errorRecords(), planted)).toEqual([]);
    // The replay cache keeps response bodies, chat text included, but must not keep a token.
    expect(leaked(await query("SELECT * FROM invite_links"), [["invite token", linkToken]])).toEqual([]);
    const tokens = [...planted].filter(([name]) => /session token|invite token|database password/.test(name));
    expect(leaked(await query("SELECT response FROM api_idempotency"), tokens)).toEqual([]);
  }, 60_000);

  async function pausedGroup() {
    const owner = await member("pauser");
    await http(owner.cookie, "POST", "/v1/account/deployment", {});
    const account = (await http(owner.cookie, "GET", "/v1/account")).body.smartAccount as string;
    const groupId = (await http(owner.cookie, "POST", "/v1/groups", { name: "ops" })).body.id as string;
    // The contract address is unique per group.
    await db.pool.query("UPDATE groups SET mandate = NULL WHERE mandate = $1", [groupContract]);
    await db.pool.query("UPDATE groups SET mandate = $2 WHERE id = $1", [groupId, groupContract]);
    pause = { kind: "PAUSE", groupId, summary: "FIXTURE pause", invocation: { contract: groupContract, function: "pause", args: [{ name: "member", type: "address", value: account }], subInvocations: [] } };
    return { owner, groupId };
  }

  it("does not log text from an unexpected error message", async () => {
    const { owner, groupId } = await pausedGroup();
    const secret = chosen("error message text");
    pauseError = new Error(`provider failed\n    at ${secret}`);
    const before = out.lines.length;
    expect((await http(owner.cookie, "POST", `/v1/groups/${groupId}/pause`, {})).status).toBe(500);
    pauseError = null;
    expect(leaked(out.lines.slice(before).join("\n"), [["error message text", secret]])).toEqual([]);
  }, 60_000);

  it("does not keep or serve a member's signed authorization from a failed simulation", async () => {
    const { owner, groupId } = await pausedGroup();
    const prepared = (await http(owner.cookie, "POST", `/v1/groups/${groupId}/pause`, {})).body;
    echoAuth = true;
    await http(owner.cookie, "POST", `/v1/operations/${prepared.operationId}/signature`, owner.device.get(prepared.credentialId, prepared.signingPayload));
    echoAuth = false;
    expect(echoed).toHaveLength(1);
    const { rows } = await db.pool.query<{ id: string }>("SELECT id FROM executions WHERE group_id = $1", [groupId]);
    const served = await http(owner.cookie, "GET", `/v1/executions/${rows[0]!.id}`);
    const stored = [await errorRecords(), JSON.stringify(served.body)].join("\n");
    expect(leaked(stored, [["signed authorization entry", echoed[0]!.slice(-200)]])).toEqual([]);
  }, 60_000);

  it("removes error text that records already hold", async () => {
    const id = randomUUID();
    const old = "HostError: Error(Auth, InvalidAction)\nEvent log: AAAAold-signed-entry https://rpc.example/KEY";
    await db.pool.query("INSERT INTO executions (id, action_key, kind, state, expected, effect) VALUES ($1, $3, 'SPONSORED', 'REJECTED', '{}', $2)",
      [id, JSON.stringify({ error: old, maxFeeStroops: "1" }), `old-${id}`]);
    await db.pool.query(readFileSync(new URL("../../../infra/migrations/0007_redact_execution_errors.sql", import.meta.url), "utf8"));
    const { rows } = await db.pool.query("SELECT effect FROM executions WHERE id = $1", [id]);
    expect(rows[0].effect).toEqual({ error: "Error(Auth, InvalidAction)", maxFeeStroops: "1" });
  });

  it("does not store signed transaction bytes in plaintext", async () => {
    // Every value ever written, not only what is left: a settled row holds none.
    const rows = await storedBytes(db.pool);
    expect(rows.length).toBeGreaterThan(0);
    const reads = (text: string) => {
      try { return Boolean(TransactionBuilder.fromXdr(text, "Test SDF Network ; September 2015")); } catch { return false; }
    };
    expect(rows.every((r) => reads(r.signedXdr))).toBe(true);
    expect(rows.filter((r) => reads(r.stored) || r.stored.includes(r.signedXdr.slice(0, 40)))).toEqual([]);
    const kept = await db.pool.query("SELECT state FROM executions WHERE signed_xdr IS NOT NULL AND state IN ('REJECTED','FAILED','RECONCILED','CONFIRMED')");
    expect(kept.rows).toEqual([]);
  });
});
