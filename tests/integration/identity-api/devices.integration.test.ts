/**
 * P27. One member in two browser profiles (separate cookies, separate authenticators), over HTTP on a temporary local
 * database. EMULATOR passkeys and a LOCAL_UNIT chain fixture: nothing here is evidence of a real device or network.
 */
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkRelyingParty, type Attestation } from "../../../packages/identity/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import type { AccountOperation } from "../../../packages/schemas/src/index.ts";
import { LocalChain } from "./local-chain.ts";
import { addPasskey, approvalOf, httpClient, ORIGIN, signInRequest, signUp, startServer, type Member } from "./support.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
let chain: LocalChain;
let server: Awaited<ReturnType<typeof startServer>>;
let base: string;

beforeAll(async () => {
  db = await temporaryDatabase();
  chain = new LocalChain();
  server = await startServer(db.pool, chain);
  const { address, port } = server.app.server.address() as { address: string; port: number };
  base = `http://${address}:${port}`;
}, 60_000);
afterAll(async () => {
  await server.app.close();
  await db.drop();
}, 60_000);

const http = (...args: Parameters<typeof server.http>) => server.http(...args);
const count = async (sql: string, ...values: unknown[]) => Number((await db.pool.query(`SELECT count(*) AS n FROM ${sql}`, values)).rows[0].n);
const deploy = (cookie: string) => http(cookie, "POST", "/v1/account/deployment", {}, { "idempotency-key": randomUUID() });
const session = (cookie: string) => http(cookie, "GET", "/v1/auth/session");
const submit = (member: Member, operation: AccountOperation) =>
  http(member.cookie, "POST", `/v1/account/operations/${operation.operationId}/signature`,
    member.device.get(operation.credentialId, operation.signingPayload));

/** Profile B: its own cookie jar and authenticator. */
async function signIn(device: SoftwareAuthenticator, passkey: string) {
  const reply = await http(null, "POST", "/v1/auth/verify", await signInRequest(server.http, device, passkey));
  return { status: reply.status, cookie: reply.cookie!, userId: reply.body.user?.id as string | undefined };
}

async function twoDevices(name: string) {
  const a = await signUp(server.http, name);
  expect((await deploy(a.cookie)).body.transaction.finality).toBe("CONFIRMED");
  const phone = new SoftwareAuthenticator(ORIGIN);
  const passkey = await addPasskey(server.http, a, "RECOVERY", phone);
  const add = (await http(a.cookie, "POST", "/v1/account/recovery", { signerCredentialId: a.passkey, addCredentialId: passkey })).body;
  expect((await submit(a, add)).body.transaction.finality).toBe("CONFIRMED");
  const b = await signIn(phone, passkey);
  expect(b.status).toBe(200);
  return { a, b, phone, passkey };
}
const rules = async (member: Member) =>
  chain.contracts.get((await http(member.cookie, "GET", "/v1/account")).body.smartAccount)!;

describe("a second device", () => {
  it("is nobody until a working passkey approves it, and is then the same member and account", async () => {
    const a = await signUp(server.http, "Ada");
    expect((await deploy(a.cookie)).status).toBe(200);
    const phone = new SoftwareAuthenticator(ORIGIN);
    const made = async (): Promise<{ challengeId: string; attestation: Attestation }> => {
      const challenge = await http(a.cookie, "POST", "/v1/account/passkeys/challenge", { role: "RECOVERY" });
      return { challengeId: challenge.body.challengeId, attestation: phone.register(challenge.body.publicKey) };
    };
    const store = (body: object) => http(a.cookie, "POST", "/v1/account/passkeys", body);
    // No approval, then the new passkey approving itself: neither is stored.
    const bare = await made();
    expect((await store({ challengeId: bare.challengeId, credential: { type: "REGISTRATION", ...bare.attestation } })).status).toBe(401);
    const own = await made();
    expect((await store({ challengeId: own.challengeId, credential: { type: "REGISTRATION", ...own.attestation },
      approval: approvalOf({ device: phone, passkey: own.attestation.credentialId }, own.challengeId, own.attestation) })).status).toBe(401);
    expect((await signIn(phone, own.attestation.credentialId)).status).toBe(401);

    // Approved by the first device, and still unable to sign in until the account has its rule.
    const passkey = await addPasskey(server.http, a, "RECOVERY", phone);
    expect((await signIn(phone, passkey)).status).toBe(401);
    const add = (await http(a.cookie, "POST", "/v1/account/recovery", { signerCredentialId: a.passkey, addCredentialId: passkey })).body;
    expect((await submit(a, add)).body.transaction.finality).toBe("CONFIRMED");

    const b = await signIn(phone, passkey);
    expect([b.status, b.userId]).toEqual([200, a.userId]);
    expect(b.cookie).not.toBe(a.cookie);
    expect((await http(b.cookie, "GET", "/v1/account")).body.smartAccount).toBe((await http(a.cookie, "GET", "/v1/account")).body.smartAccount);
    expect((await session(a.cookie)).status).toBe(200);
  });

  it("opening the deployment from both devices at once creates one account, once", async () => {
    const a = await signUp(server.http, "Bea");
    // A second session of the same member, as a second tab or profile has.
    const again = await signIn(a.device, a.passkey);
    const contracts = chain.contracts.size;
    const sent = chain.sent.length;
    const both = await Promise.all([deploy(a.cookie), deploy(again.cookie)]);
    expect(both.some((r) => r.status === 200)).toBe(true);
    const later = await deploy(again.cookie);
    expect(later.body.transaction.finality).toBe("CONFIRMED");
    expect([chain.contracts.size - contracts, chain.sent.length - sent]).toEqual([1, 1]);
    expect(await count("users WHERE id = $1 AND smart_account IS NOT NULL", a.userId)).toBe(1);
    expect(await count("executions WHERE action_key LIKE $1", `%${a.userId}%`)).toBe(1);
  });

  it("removed through this server, it loses its sessions and cannot sign in again", async () => {
    const { a, b, phone, passkey } = await twoDevices("Cy");
    const next = new SoftwareAuthenticator(ORIGIN);
    const replacement = await addPasskey(server.http, a, "RECOVERY", next);
    const step = async () => (await http(a.cookie, "POST", "/v1/account/rotation",
      { signerCredentialId: a.passkey, oldCredentialId: passkey, replacementCredentialId: replacement })).body.operation as AccountOperation;
    expect((await submit(a, await step())).body.transaction.finality).toBe("CONFIRMED");
    expect((await session(b.cookie)).status).toBe(200);
    expect((await submit(a, await step())).body.transaction.finality).toBe("CONFIRMED");
    expect((await session(b.cookie)).status).toBe(401);
    expect((await http(b.cookie, "GET", "/v1/people")).status).toBe(401);
    expect((await signIn(phone, passkey)).status).toBe(401);
  });

  const removedOutside = async (name: string) => {
    const made = await twoDevices(name);
    const account = await rules(made.a);
    account.rules = account.rules.filter((r) => r.id === 0);
    // The member looks at the account on the device that stayed, as they would after removing one elsewhere.
    expect((await http(made.a.cookie, "GET", "/v1/account/passkeys")).status).toBe(200);
    return made;
  };
  it("removed by other means, it cannot sign in again", async () => {
    const { phone, passkey } = await removedOutside("Dee");
    expect((await signIn(phone, passkey)).status).toBe(401);
  });
  it("removed by other means, its open session stops reading", async () => {
    const { b } = await removedOutside("Eli");
    expect((await session(b.cookie)).status).toBe(401);
  });
});

const HOSTILE = [
  // Look-alike, subdomain and parent.
  "http://localhost.evil.example:5173", "http://1ocalhost:5173", "http://evil.localhost:5173",
  // Userinfo tricks.
  "http://localhost:5173@evil.example", "http://evil.example@localhost:5173",
  // Backslashes and encoded slashes.
  "http://localhost:5173\\@evil.example", "http://localhost:5173%2F@evil.example", "http:\\\\localhost:5173",
  // Not a web origin at all.
  "javascript:alert(1)", "data:text/html,x", "null",
  // Near misses of the one origin: exact matching.
  "http://localhost:5173/", "HTTP://LOCALHOST:5173", "https://localhost:5173", "http://localhost:5174", "http://127.0.0.1:5173",
];

describe("origins", () => {
  it.each(HOSTILE)("refuses a change sent from %s", async (origin) => {
    const reply = await httpClient(base, origin)(null, "POST", "/v1/auth/challenge", { purpose: "LOGIN" });
    expect([reply.status, reply.body.error.code]).toEqual([403, "ORIGIN_REFUSED"]);
  });

  it.each(HOSTILE.filter((o) => o !== "HTTP://LOCALHOST:5173"))("refuses a passkey answer made on %s", async (origin) => {
    const member = await signUp(server.http, createHash("sha256").update(origin).digest("hex").slice(0, 8));
    const request = await signInRequest(server.http, member.device, member.passkey);
    const forged = member.device.get(member.passkey, JSON.parse(Buffer.from(request.credential.clientDataJSON, "base64url").toString()).challenge, { origin });
    const reply = await http(null, "POST", "/v1/auth/verify", { challengeId: request.challengeId, credential: { type: "ASSERTION", ...forged } });
    expect([reply.status, reply.cookie]).toEqual([401, null]);
    await db.pool.query("DELETE FROM registration_usage");
  });

  it("refuses to configure an origin outside the relying party, or one that is not exact", () => {
    for (const origin of ["https://sync.example.evil.test", "https://evilsync.example", "https://a@sync.example", "https://sync.example/", "http://sync.example", "data:text/html,x", "javascript:alert(1)"]) {
      expect(() => checkRelyingParty({ rpId: "sync.example", rpName: "Sync", origins: [origin] })).toThrow();
    }
  });
});
