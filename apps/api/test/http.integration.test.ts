import { randomUUID } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routes, type RouteDef } from "../../../packages/schemas/src/index.ts";
import {
  call, createActor, createDatabase, healthy, ORIGIN, sha256, testServer, testSponsor, type Actor,
} from "./support.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
let app: FastifyInstance;
let alice: Actor;
let bob: Actor;
let eve: Actor;
let groupId: string;

const account = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const newGroup = async (actor: Actor, name = "g") => (await call(app, actor, "POST", "/v1/groups", { name })).json().id as string;
const post = async (actor: Actor, url: string, body: object) => {
  const response = await call(app, actor, "POST", url, body);
  expect([url, response.statusCode]).toEqual([url, 200]);
  return response.json();
};
const join = (owner: Actor, member: Actor, group: string) => joinGroupAsContact(post, owner, { actor: member, userId: member.id }, group);
/** An invitation waiting for `member`, who becomes a contact first. */
const newInvitation = async (owner: Actor, member: Actor, group: string): Promise<string> => {
  const { person } = await post(owner, "/v1/people/requests", { personId: member.id });
  if (person.relation === "REQUESTED") await post(member, `/v1/people/requests/${person.requestId}/accept`, {});
  return (await post(owner, `/v1/groups/${group}/invitations`, { personId: member.id })).invitationId;
};
const groupCount = async (userId: string) => Number((await db.pool.query("SELECT count(*) n FROM groups WHERE created_by = $1", [userId])).rows[0].n);

beforeAll(async () => {
  db = await createDatabase();
  app = await testServer(db.pool);
  [alice, bob, eve] = await Promise.all([createActor(db.pool, "Alice", account(1)), createActor(db.pool, "Bob", account(2)), createActor(db.pool, "Eve", account(3))]);
  groupId = await newGroup(alice, "alpha");
  await join(alice, bob, groupId);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

/** A valid request body per route, so a refusal cannot come from validation. */
const BODIES: Record<string, unknown> = {
  createInvite: {}, inviteToGroup: { personId: randomUUID() }, postMessage: { text: "hi" }, extractPreferences: {}, confirmPreferences: { revision: 1 },
  compileMandate: { approvalWindowSeconds: 3600, durationSeconds: 86400 }, createDepositIntent: { route: "NATIVE", amountAtoms: "1", minSharesAtoms: "1" },
  redeem: { shares: "1", minOutAtoms: "1", deadlineSeconds: 600 }, pause: {}, revokeAgent: {}, approveMandate: {},
  submitSignature: { credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" },
};
const shown = (response: { statusCode: number; body: string }) => ({ status: response.statusCode, body: response.body.replace(/"requestId":"[^"]*"/, "") });

describe("a group name that poses as Sync", () => {
  it("is refused with its own code and no group is made", async () => {
    const actor = await createActor(db.pool, "Nia", account(9));
    for (const name of ["Sync", "Sync Support", "  stellar wallet ", "\uD835\uDC12ync admin"]) {
      const response = await call(app, actor, "POST", "/v1/groups", { name });
      expect([name, response.statusCode, response.json().error?.code]).toEqual([name, 400, "GROUP_NAME_RESERVED"]);
    }
    expect(await groupCount(actor.id)).toBe(0);
    expect((await call(app, actor, "POST", "/v1/groups", { name: "Sunday Sync" })).statusCode).toBe(200);
  });
});

describe("P03-T01 tenant isolation over HTTP", () => {
  const groupRoutes = (Object.entries(routes) as [string, RouteDef][]).filter(([, r]) => r.group);

  it("gives a non-member one refusal on every group route, for a real, a missing and a malformed group", async () => {
    expect(groupRoutes.length).toBeGreaterThanOrEqual(14);
    const results = new Set<string>();
    for (const [name, route] of groupRoutes) {
      for (const id of [groupId, randomUUID(), "not-a-uuid"]) {
        const url = route.path.replace(":id", id).replace(":inviteId", randomUUID()).replace(":invitationId", randomUUID()).replace(":userId", randomUUID());
        for (const body of route.method === "POST" ? [BODIES[name], { junk: true }] : [undefined]) {
          results.add(JSON.stringify(shown(await call(app, eve, route.method, url, body))));
        }
      }
    }
    expect([...results]).toEqual([JSON.stringify({ status: 403, body: '{"error":{"code":"GROUP_NOT_FOUND",}}' })]);
    const stream = await call(app, eve, "GET", `/v1/groups/${groupId}/events`, undefined, { accept: "text/event-stream" });
    expect(stream.statusCode).toBe(403);
  });

  it("refuses withdrawn, declined, used, another's and unknown invitations alike, granting nothing", async () => {
    const other = await newGroup(alice, "beta");
    const another = await newInvitation(alice, bob, other);
    const withdrawn = await newInvitation(alice, eve, groupId);
    expect((await call(app, alice, "DELETE", `/v1/groups/${groupId}/invitations/${withdrawn}`)).statusCode).toBe(200);
    const declined = await newInvitation(alice, eve, groupId);
    await post(eve, `/v1/group-invitations/${declined}/decline`, {});
    const used = await newInvitation(alice, eve, other);
    await post(eve, `/v1/group-invitations/${used}/accept`, {});
    await db.pool.query("UPDATE memberships SET status = 'LEFT' WHERE group_id = $1 AND user_id = $2", [other, eve.id]);
    const attempts = [another, withdrawn, declined, used, randomUUID(), "not-a-uuid"].map((id) => call(app, eve, "POST", `/v1/group-invitations/${id}/accept`, {}));
    const results = (await Promise.all(attempts)).map(shown);
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(results[0]).toEqual({ status: 404, body: '{"error":{"code":"RESOURCE_NOT_FOUND",}}' });
    // The retired group links, whatever their token, are one answer too.
    const links = await Promise.all([{ expectedGroupId: other }, {}].map((body) => call(app, eve, "POST", `/v1/invites/${"A".repeat(43)}/accept`, body))
      .concat(call(app, eve, "POST", "/v1/invites/short/accept", {})));
    expect(new Set(links.map((r) => JSON.stringify(shown(r))))).toEqual(new Set([JSON.stringify({ status: 403, body: '{"error":{"code":"INVITE_INVALID",}}' })]));
    expect((await call(app, eve, "GET", "/v1/groups")).json()).toEqual({ groups: [] });
    // A non-creator member cannot invite, and learns nothing a stranger would not.
    expect((await call(app, bob, "POST", `/v1/groups/${groupId}/invitations`, { personId: eve.id })).statusCode).toBe(403);
  });

  it("does not reveal another group's execution or mandate", async () => {
    const executionId = randomUUID();
    await db.pool.query(
      "INSERT INTO executions (id, action_key, group_id, kind, state, expected) VALUES ($1, $3, $2, 'SUPPLY', 'SUBMITTED', '{}')",
      [executionId, groupId, `test-${executionId}`],
    );
    const hash = sha256("mandate");
    await db.pool.query(
      "INSERT INTO mandates (group_id, version, hash, state, params, terms, voters_hash) VALUES ($1, 90, $2, 'AWAITING_APPROVAL', '{}', '{}', $2)",
      [groupId, hash],
    );
    for (const [url, real, missing] of [["/v1/executions/:id", executionId, randomUUID()], ["/v1/mandates/:id/approval", hash, sha256("none")]] as const) {
      const method = url.includes("approval") ? "POST" : "GET";
      const body = method === "POST" ? {} : undefined;
      const a = shown(await call(app, eve, method, url.replace(":id", real), body));
      const b = shown(await call(app, eve, method, url.replace(":id", missing), body));
      expect(a).toEqual(b);
      expect(a.status).toBe(404);
    }
    const mine = await call(app, bob, "GET", `/v1/executions/${executionId}`);
    expect(mine.json().transaction).toEqual({ finality: "PENDING", state: "SUBMITTED", txHash: null });
    await db.pool.query("DELETE FROM mandates WHERE hash = $1", [hash]);
  });
});

describe("session, origin and cookie", () => {
  it("requires a live session and takes no actor from the request", async () => {
    expect((await call(app, null, "GET", "/v1/groups")).json().error.code).toBe("UNAUTHENTICATED");
    expect((await call(app, { id: "", token: "x".repeat(43) }, "GET", "/v1/groups")).statusCode).toBe(401);
    const doubled = await app.inject({ url: "/v1/groups", headers: { cookie: `sync_session=${alice.token}; sync_session=${eve.token}` } });
    expect(doubled.statusCode).toBe(401);
    const injected = await call(app, eve, "POST", "/v1/groups", { name: "x", userId: alice.id });
    expect(injected.json().error.code).toBe("REQUEST_INVALID");
  });

  it("refuses mutations from a missing or foreign origin, and those without a key", async () => {
    for (const origin of ["https://evil.example", "null", ""]) {
      expect((await call(app, alice, "POST", "/v1/groups", { name: "x" }, { origin })).json().error.code).toBe("ORIGIN_REFUSED");
    }
    const noKey = await app.inject({ method: "POST", url: "/v1/groups", headers: { cookie: `sync_session=${alice.token}`, origin: ORIGIN }, payload: { name: "x" } });
    expect(noKey.json().error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });

  it("sets an HttpOnly Strict cookie, Secure outside localhost, and never stores it for replay", async () => {
    const body = { challengeId: randomUUID(), credential: { type: "ASSERTION", credentialId: "a", clientDataJSON: "a", authenticatorData: "a", signature: "a" } };
    const key = randomUUID();
    const local = await call(app, null, "POST", "/v1/auth/verify", body, { "idempotency-key": key });
    expect(local.headers["set-cookie"]).toMatch(/^sync_session=[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    const replay = await call(app, null, "POST", "/v1/auth/verify", body, { "idempotency-key": key });
    expect(replay.json().error.code).toBe("IDEMPOTENCY_REPLAY_UNAVAILABLE");
    const remote = await testServer(db.pool, { publicOrigin: "https://app.example" });
    const secure = await call(remote, null, "POST", "/v1/auth/verify", body, { origin: "https://app.example" });
    expect(secure.headers["set-cookie"]).toMatch(/^__Host-sync_session=.*HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    await remote.close();
    await expect(testServer(db.pool, { publicOrigin: "http://app.example" })).rejects.toThrow(/https/);
  });
});

describe("what a group is meant to hold", () => {
  it("stores the choice with the group and returns it to every reader", async () => {
    const actor = await createActor(db.pool, "Holder");
    for (const holds of ["USDC_ONLY", "XLM_ONLY", "MIXED"]) {
      const made = (await call(app, actor, "POST", "/v1/groups", { name: holds, holds })).json();
      expect(made.holds).toBe(holds);
      expect((await call(app, actor, "GET", `/v1/groups/${made.id}`)).json().group.holds).toBe(holds);
    }
    const listed = (await call(app, actor, "GET", "/v1/groups")).json().groups as { name: string; holds: string }[];
    expect(listed.map((g) => g.holds)).toEqual(listed.map((g) => g.name));
  });

  it("is absent from a group made without saying, and an unknown value makes no group", async () => {
    const actor = await createActor(db.pool, "Unsaid");
    expect((await call(app, actor, "POST", "/v1/groups", { name: "old" })).json().holds).toBeNull();
    for (const holds of ["usdc_only", "BOTH", "", null, 1, ["MIXED"]]) {
      expect((await call(app, actor, "POST", "/v1/groups", { name: "bad", holds })).json().error.code).toBe("REQUEST_INVALID");
    }
    expect(await groupCount(actor.id)).toBe(1);
    await expect(db.pool.query("UPDATE groups SET intended_holds = 'BOTH' WHERE created_by = $1", [actor.id])).rejects.toThrow(/check constraint/);
  });

  it("is part of the request a key stands for", async () => {
    const actor = await createActor(db.pool, "Keyed");
    const headers = { "idempotency-key": "holds-key-0001" };
    const first = (await call(app, actor, "POST", "/v1/groups", { name: "k", holds: "MIXED" }, headers)).json();
    expect((await call(app, actor, "POST", "/v1/groups", { name: "k", holds: "MIXED" }, headers)).json()).toEqual(first);
    expect((await call(app, actor, "POST", "/v1/groups", { name: "k", holds: "XLM_ONLY" }, headers)).json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await groupCount(actor.id)).toBe(1);
  });
});

describe("idempotency", () => {
  it("replays the same request and refuses the key for a different body or path", async () => {
    const actor = await createActor(db.pool, "Idem");
    const headers = { "idempotency-key": "same-key-0001" };
    const first = await call(app, actor, "POST", "/v1/groups", { name: "one" }, headers);
    const again = await call(app, actor, "POST", "/v1/groups", { name: "one" }, headers);
    expect(again.json()).toEqual(first.json());
    expect(again.headers["idempotent-replay"]).toBe("true");
    const different = await call(app, actor, "POST", "/v1/groups", { name: "two" }, headers);
    expect([different.statusCode, different.json().error.code]).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
    const elsewhere = await call(app, actor, "POST", `/v1/groups/${first.json().id}/pause`, {}, headers);
    expect(elsewhere.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await groupCount(actor.id)).toBe(1);
    // The same key belongs to each actor separately.
    expect((await call(app, eve, "POST", "/v1/groups", { name: "eve" }, headers)).json().name).toBe("eve");
  });

  it("lets exactly one of concurrent duplicates act", async () => {
    const actor = await createActor(db.pool, "Race");
    const results = await Promise.all(Array.from({ length: 12 }, () => call(app, actor, "POST", "/v1/groups", { name: "r" }, { "idempotency-key": "race-key-0001" })));
    expect(await groupCount(actor.id)).toBe(1);
    const ids = new Set(results.filter((r) => r.statusCode === 200).map((r) => r.json().id));
    expect(ids.size).toBe(1);
    for (const r of results.filter((r) => r.statusCode !== 200)) expect(r.json().error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
  });

  it("frees the key after a refusal, and holds it after an unknown failure", async () => {
    const url = `/v1/groups/${groupId}/pause`;
    const headers = { "idempotency-key": "pause-key-0001" };
    expect((await call(app, alice, "POST", url, {}, headers)).json().error.code).toBe("NOT_DEPLOYED");
    expect((await call(app, alice, "POST", url, {}, headers)).json().error.code).toBe("NOT_DEPLOYED");

    let attempts = 0;
    const broken = await testServer(db.pool, { ports: { sponsor: { prepare: testSponsor.prepare, submit: async () => { attempts++; throw new Error("timeout after send"); }, activate: testSponsor.activate, consent: testSponsor.consent, acknowledge: testSponsor.acknowledge } } });
    const id = randomUUID();
    const once = () => call(broken, alice, "POST", `/v1/operations/${id}/signature`, BODIES.submitSignature, { "idempotency-key": "submit-key-01" });
    expect((await once()).statusCode).toBe(500);
    expect((await once()).json().error.code).toBe("IDEMPOTENCY_OUTCOME_UNKNOWN");
    expect(attempts).toBe(1);
    await broken.close();
  });
});

describe("limits, errors and logs", () => {
  it("limits the body size and the content type", async () => {
    const big = await call(app, alice, "POST", "/v1/groups", { name: "x".repeat(40_000) });
    expect([big.statusCode, big.json().error.code]).toEqual([413, "BODY_TOO_LARGE"]);
    const text = await call(app, alice, "POST", "/v1/groups", "name=x", { "content-type": "text/plain" });
    expect([text.statusCode, text.json().error.code]).toEqual([415, "UNSUPPORTED_MEDIA_TYPE"]);
    const broken = await call(app, alice, "POST", "/v1/groups", "{\"name\":");
    expect([broken.statusCode, broken.json().error.code]).toEqual([400, "REQUEST_INVALID"]);
    const polluted = await call(app, alice, "POST", "/v1/groups", "{\"__proto__\":{\"a\":1},\"name\":\"x\"}");
    expect(polluted.statusCode).toBe(400);
  });

  it("limits by IP, by known-session IP, by session and by account", async () => {
    const tight = { capacity: 2, refillPerSecond: 0.001 };
    const wide = { capacity: 1000, refillPerSecond: 1000 };
    const all = { ip: wide, knownIp: wide, session: wide, account: wide, sessionReads: wide, accountReads: wide };
    for (const [which, method] of [["ip", "GET"], ["knownIp", "GET"], ["sessionReads", "GET"], ["accountReads", "GET"], ["session", "POST"], ["account", "POST"]] as const) {
      const limited = await testServer(db.pool, { rateLimits: { ...all, [which]: tight } });
      const actor = await createActor(db.pool, "Limited");
      const statuses = [];
      // The address's count is for all but the signed-in steps of an exit, which the list of groups is one of.
      const path = which === "ip" || which === "knownIp" ? "/v1/me" : "/v1/groups";
      if (which === "ip") {
        for (let i = 0; i < 3; i++) {
          statuses.push((await limited.inject({ method, url: path, headers: { cookie: `sync_session=${randomUUID()}${randomUUID()}` } })).statusCode);
        }
        expect(statuses, which).toEqual([401, 401, 429]);
      } else {
        if (which === "knownIp") {
          // Warm the session into `known` first; subsequent requests use `knownIp`.
          expect((await call(limited, actor, "GET", "/v1/auth/session")).statusCode).toBe(200);
        }
        for (let i = 0; i < 3; i++) statuses.push((await call(limited, actor, method, path, method === "POST" ? { name: `g${i}` } : undefined)).statusCode);
        expect(statuses, which).toEqual([200, 200, 429]);
      }
      await limited.close();
    }
  });

  it("allows a session 240 reads and 60 changes, each counted apart", async () => {
    const wide = { capacity: 1000, refillPerSecond: 1000 };
    const limited = await testServer(db.pool, { rateLimits: { ip: wide, anonymous: wide } });
    const actor = await createActor(db.pool, "Reader");
    const taken = async (method: "GET" | "POST"): Promise<number> => {
      for (let n = 0; n < 1000; n++) {
        const response = await call(limited, actor, method, "/v1/groups", method === "POST" ? { name: "g" } : undefined);
        if (response.statusCode === 429) return n;
      }
      return Infinity;
    };
    const started = Date.now();
    const writes = await taken("POST");
    const reads = await taken("GET");
    // What refilled while the requests ran: at most 2 changes and 4 reads a second.
    const seconds = Math.ceil((Date.now() - started) / 1000);
    expect(writes).toBeGreaterThanOrEqual(60);
    expect(writes).toBeLessThanOrEqual(60 + 2 * seconds);
    expect(reads).toBeGreaterThanOrEqual(240);
    expect(reads).toBeLessThanOrEqual(240 + 4 * seconds);
    await limited.close();
  }, 60_000);

  it("shows and logs no internal detail, cookie or invite token", async () => {
    const lines: string[] = [];
    const secret = "postgres://user:hunter2@db/secret";
    const invite = "B".repeat(43);
    const server = await testServer(db.pool, {
      logger: { level: "trace", stream: { write: (line) => void lines.push(line) } },
      ports: { market: { snapshot: async () => { throw new Error(secret); } } },
    });
    const response = await call(server, alice, "GET", `/v1/groups/${groupId}/market`);
    expect(response.statusCode).toBe(500);
    expect(Object.keys(response.json().error).sort()).toEqual(["code", "requestId"]);
    await call(server, alice, "POST", `/v1/invites/${invite}/accept`, {});
    await call(server, alice, "GET", `/nope/${invite}?token=${invite}`);
    await call(server, alice, "GET", "/v1/%zz");
    const log = lines.join("");
    expect(log).toContain("request failed");
    for (const value of [secret, "hunter2", alice.token, invite]) {
      expect(log).not.toContain(value);
      expect(response.body).not.toContain(value);
    }
    await server.close();
  });

  it("refuses unbuilt services with a typed refusal and accepts no arbitrary transfer", async () => {
    for (const [method, url, body] of [
      ["GET", `/v1/groups/${groupId}/market`], ["GET", `/v1/groups/${groupId}/vault`], ["GET", `/v1/funding/${sha256("x")}`],
      ["POST", `/v1/groups/${groupId}/deposit-intents`, BODIES.createDepositIntent], ["POST", `/v1/vaults/${groupId}/redeem`, BODIES.redeem],
      ["POST", `/v1/operations/${randomUUID()}/signature`, BODIES.submitSignature],
    ] as const) {
      const response = await call(app, alice, method, url, body);
      expect([url, response.statusCode, response.json().error.code]).toEqual([url, 503, "CAPABILITY_UNAVAILABLE"]);
    }
    for (const url of ["/v1/transfer", "/v1/transactions", "/v1/sign"]) expect((await call(app, alice, "POST", url, {})).statusCode).toBe(404);
    const capabilities = (await call(app, alice, "GET", "/v1/capabilities")).json().capabilities;
    expect(capabilities).toContainEqual({ capability: "sponsor", status: "NOT_RUN" });
    expect(capabilities).toContainEqual({ capability: "conversation", status: "ENABLED" });
    // Without an identity service nobody can be signed in.
    const bare = await testServer(db.pool, { ports: { identity: undefined as never } });
    expect((await call(bare, alice, "GET", "/v1/groups")).json().error.code).toBe("CAPABILITY_UNAVAILABLE");
    await bare.close();
  });

  it("reports database, Temporal and RPC separately", async () => {
    expect((await call(app, null, "GET", "/readyz")).json()).toEqual({ status: "OK", checks: { database: "UP", temporal: "UP", rpc: "UP" } });
    const degraded = await testServer(db.pool, {
      health: { ...healthy, temporal: async () => "NOT_CONFIGURED", rpc: async () => { throw new Error("down"); } },
    });
    const ready = await call(degraded, null, "GET", "/readyz");
    expect(ready.statusCode).toBe(503);
    expect(ready.json().checks).toEqual({ database: "UP", temporal: "NOT_CONFIGURED", rpc: "DOWN" });
    expect((await call(degraded, null, "GET", "/healthz")).statusCode).toBe(200);
    await degraded.close();
  });
});

describe("conversation to mandate approval", () => {
  it("compiles only confirmed agreement and returns the exact invocation to sign", async () => {
    const a = await createActor(db.pool, "A", account(11));
    const b = await createActor(db.pool, "B", account(12));
    const group = await newGroup(a, "mandate");
    await join(a, b, group);
    const base = `/v1/groups/${group}`;
    const asset = account(20);
    const statement = [
      "objective: income", "horizon: 90 days", "liquidity minimum: 10%", `assets: ${asset}`, "protocols: blend", "max pool exposure: 50%",
      "max action: 100 USDC", "max turnover: 500 USDC", "turnover period: 1 day", "max cost: 1000 USDC", "borrowing: no",
      "oracle max age: 5 minutes", "oracle max deviation: 1%", "max exit: 7 days",
    ].join("\n");
    const compile = () => call(app, a, "POST", `${base}/mandates`, BODIES.compileMandate);
    expect((await compile()).json().conflicts[0].type).toBe("MISSING_CONFIRMATION");
    for (const actor of [a, b]) {
      expect((await call(app, actor, "POST", `${base}/messages`, { text: statement })).statusCode).toBe(200);
      const candidate = (await call(app, actor, "POST", `${base}/preferences`, {})).json().preference;
      expect(candidate.status).toBe("CANDIDATE");
      const confirmed = await call(app, actor, "POST", `${base}/preferences/confirm`, { revision: candidate.revision });
      expect(confirmed.json().preference.status).toBe("CONFIRMED");
    }
    // Agreement is complete but there is no deployment reader yet.
    expect((await compile()).json().error.code).toBe("CAPABILITY_UNAVAILABLE");

    const now = BigInt(Math.floor(Date.now() / 1000));
    const full = await testServer(db.pool, {
      ports: { sponsor: testSponsor },
      deployment: { compileContext: async () => ({
        vault: account(21), authority: account(22), asset, agent: account(23), networkId: sha256("net"), now,
        pools: [{ protocol: "blend", pool: account(24), wasmHash: sha256("wasm"), asset }],
      }) },
    });
    const compiled = (await call(full, a, "POST", `${base}/mandates`, BODIES.compileMandate)).json();
    expect(compiled.outcome).toBe("CANDIDATE");
    expect(compiled.mandate.state).toBe("DRAFT");
    const approval = `/v1/mandates/${compiled.mandate.id}/approval`;
    expect((await call(full, b, "POST", approval, {})).json().error.code).toBe("MANDATE_NOT_OPEN");
    // Stands in for the chain projection confirming the proposal.
    await db.pool.query("UPDATE mandates SET state = 'AWAITING_APPROVAL' WHERE hash = $1", [compiled.mandate.id]);
    expect((await call(full, b, "POST", approval, {})).json().error.code).toBe("NOT_DEPLOYED");
    const contract = account(30);
    await db.pool.query("UPDATE groups SET mandate = $2 WHERE id = $1", [group, contract]);
    const prepared = (await call(full, b, "POST", approval, {})).json();
    expect(prepared.invocation).toEqual({
      contract, function: "approve", subInvocations: [],
      args: [{ name: "member", type: "address", value: account(12) }, { name: "hash", type: "bytes32", value: compiled.mandate.id }],
    });
    expect(prepared.summary).toContain(`Mandate hash: ${compiled.mandate.id}`);
    expect((await call(app, b, "POST", approval, {})).json().error.code).toBe("CAPABILITY_UNAVAILABLE");

    // A sponsor that alters the invocation is refused.
    const lying = await testServer(db.pool, { ports: { sponsor: { ...testSponsor, prepare: async (user, request) => ({
      ...(await testSponsor.prepare(user, request)), invocation: { ...request.invocation, contract: account(31) },
    }) } } });
    expect((await call(lying, b, "POST", approval, {})).statusCode).toBe(500);
    expect((await call(full, a, "POST", `${base}/pause`, {})).json().invocation.function).toBe("pause");
    await Promise.all([full.close(), lying.close()]);
  });
});
