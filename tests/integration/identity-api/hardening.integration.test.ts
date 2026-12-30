/** HTTP and ledger on a temporary local database. EMULATOR passkeys and a LOCAL_UNIT chain fixture. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composePorts, DEFAULT_LIMITS } from "../../../apps/api/src/compose.ts";
import type { MandatePort, OperationRequest } from "../../../apps/api/src/ports.ts";
import { buildServer, type ServerOptions } from "../../../apps/api/src/server.ts";
import { appendEvent } from "../../../packages/conversation/src/index.ts";
import { pruneExpired } from "../../../packages/ledger/src/index.ts";
import { SoftwareAuthenticator } from "../../../packages/identity/test/software-authenticator.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { fixtureContract, LocalChain } from "./local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, startServer } from "./support.ts";

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
beforeAll(async () => { db = await temporaryDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

const generous = { capacity: 1e6, refillPerSecond: 1e6 };

async function limited(over: Partial<ServerOptions>) {
  await db.pool.query("TRUNCATE registration_usage");
  const { ports } = composePorts({ pool: db.pool, client: new LocalChain().client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, limits: DEFAULT_LIMITS });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, registrationsPerIpPerDay: 1,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous }, ...over,
  });
  const http = httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
  const register = async (forwardedFor: string) => {
    const headers = { "x-forwarded-for": forwardedFor };
    const device = new SoftwareAuthenticator(ORIGIN);
    const challenge = await http(null, "POST", "/v1/auth/challenge", { purpose: "REGISTER", displayName: "r" }, headers);
    const credential = { type: "REGISTRATION", ...device.register(challenge.body.publicKey) };
    return (await http(null, "POST", "/v1/auth/verify", { challengeId: challenge.body.challengeId, credential }, headers)).status;
  };
  return { app, register };
}

describe("registrations per address", () => {
  it("are limited per day, and a forwarded address is ignored unless the proxy is trusted", async () => {
    const direct = await limited({});
    expect([await direct.register("203.0.113.1"), await direct.register("203.0.113.2")]).toEqual([200, 429]);
    await direct.app.close();
    const proxied = await limited({ trustedProxies: ["127.0.0.1"] });
    expect([await proxied.register("203.0.113.1"), await proxied.register("203.0.113.2"), await proxied.register("203.0.113.1")]).toEqual([200, 200, 429]);
    await proxied.app.close();
  });
});

describe("safety calls", () => {
  it("are sponsored from their own budget when the ordinary one is spent", async () => {
    const paused: { request?: OperationRequest } = {};
    const server = await startServer(db.pool, new LocalChain(), {
      limits: { ...DEFAULT_LIMITS, calls: { ...DEFAULT_LIMITS.calls, global: { maxStroops: 0n, maxOperations: 0 } } },
      mandate: { pauseRequest: async () => paused.request! } as unknown as MandatePort,
    });
    await db.pool.query("TRUNCATE registration_usage");
    const owner = await signUp(server.http, "p");
    await server.http(owner.cookie, "POST", "/v1/account/deployment", {});
    const account = (await server.http(owner.cookie, "GET", "/v1/account")).body.smartAccount as string;
    const groupId = (await server.http(owner.cookie, "POST", "/v1/groups", { name: "ops" })).body.id as string;
    const contract = fixtureContract("mandate");
    await db.pool.query("UPDATE groups SET mandate = $2 WHERE id = $1", [groupId, contract]);
    paused.request = { kind: "PAUSE", groupId, summary: "FIXTURE pause", invocation: { contract, function: "pause", args: [{ name: "member", type: "address", value: account }], subInvocations: [] } };
    const prepared = (await server.http(owner.cookie, "POST", `/v1/groups/${groupId}/pause`, {})).body;
    const done = await server.http(owner.cookie, "POST", `/v1/operations/${prepared.operationId}/signature`, owner.device.get(prepared.credentialId, prepared.signingPayload));
    expect(done.body.transaction?.finality).toBe("CONFIRMED");
    await server.app.close();
  });
});

describe("group records", () => {
  async function group() {
    const [a, b, groupId] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [a, b]) await db.pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'f', $2)", [id, "11".repeat(32)]);
    await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1, $2, 'f', $3)", [groupId, randomUUID().replaceAll("-", "").repeat(2), a]);
    for (const id of [a, b]) await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1, $2, 'MEMBER', 'ACTIVE')", [groupId, id]);
    return { a, b, groupId };
  }

  it("hold one financial card per key, whichever member the server acted for", async () => {
    const { a, b, groupId } = await group();
    const card = { kind: "TX_STATE", payload: { n: 1 }, clientKey: "execution:1" } as const;
    const first = await appendEvent(db.pool, a, groupId, card);
    expect((await appendEvent(db.pool, b, groupId, card)).id).toBe(first.id);
    await expect(appendEvent(db.pool, b, groupId, { ...card, payload: { n: 2 } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("pruning drops finished sessions and old replies and keeps live ones", async () => {
    const { a } = await group();
    const hash = () => randomUUID().replaceAll("-", "").repeat(2);
    const [dead, live] = [hash(), hash()];
    await db.pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $3, now() - interval '2 days'), ($2, $3, now() + interval '1 day')", [dead, live, a]);
    await db.pool.query("INSERT INTO registration_usage (ip_hash, day, registrations) VALUES ($1, current_date - 3, 1)", [dead]);
    await pruneExpired(db.pool);
    expect((await db.pool.query("SELECT token_hash FROM sessions WHERE user_id = $1", [a])).rows).toEqual([{ token_hash: live }]);
    expect((await db.pool.query("SELECT 1 FROM registration_usage WHERE ip_hash = $1", [dead])).rowCount).toBe(0);
  });
});
