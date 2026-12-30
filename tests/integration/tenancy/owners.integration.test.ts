/**
 * Things that belong to one person inside a group: deposit intents, prepared operations and their signing payloads,
 * account changes. And what a removed member keeps of their own. Also who can read agent runs, which quote the chat.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, sha256, type Actor } from "../../../apps/api/test/support.ts";
import { CANARY, createWorld, observed, OTHER_CANARY, type World } from "./world.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.close(); });

const INTENT_ROUTES: ["GET" | "POST", string, unknown][] = [
  ["GET", "", undefined], ["POST", "/operation", {}], ["POST", "/cancellation", {}], ["POST", "/burn", {}],
  ["POST", "/source-transaction", { txHash: `0x${"ab".repeat(32)}` }],
];

/** Every intent route answers the same for this intent as for one that does not exist, and changes nothing. */
async function cannotReach(actor: Actor, intentId: string) {
  const before = await w.snapshot();
  for (const [method, suffix, body] of INTENT_ROUTES) {
    const real = await call(w.app, actor, method, `/v1/funding/${intentId}${suffix}`, body);
    const missing = await call(w.app, actor, method, `/v1/funding/${sha256(randomUUID())}${suffix}`, body);
    expect([suffix, real.statusCode, real.json().error?.code]).toEqual([suffix, 404, "RESOURCE_NOT_FOUND"]);
    expect(observed(real)).toBe(observed(missing));
  }
  expect(await w.snapshot()).toEqual(before);
}

describe("another member of the same group", () => {
  it.each(["native", "referenced", "cctp"] as const)("cannot reach the %s deposit intent", async (which) => {
    await cannotReach(w.bob, w[which]);
  });

  it("cannot submit a signature for a prepared operation or account change, even a well formed one", async () => {
    const before = await w.snapshot();
    for (const [path, operation] of [["/v1/operations", w.operation], ["/v1/account/operations", w.accountOperation]] as const) {
      const body = w.bob.device.get(w.bob.passkey, operation.signingPayload);
      const real = await call(w.app, w.bob, "POST", `${path}/${operation.operationId}/signature`, body);
      const missing = await call(w.app, w.bob, "POST", `${path}/${randomUUID()}/signature`, body);
      expect([path, real.statusCode]).toEqual([path, 404]);
      expect(observed(real)).toBe(observed(missing));
    }
    expect(await w.snapshot()).toEqual(before);
  });

  it("is not shown the owner's preferences, passkeys or signing payloads anywhere it can read", async () => {
    const group = `/v1/groups/${w.groupId}`;
    const own = (await call(w.app, w.bob, "GET", `${group}/preferences`)).body;
    expect(own).toContain(w.messages[1]!);
    expect(own).not.toContain(w.messages[0]!);
    const reads = [
      "/v1/account", group, `${group}/events?limit=500`, `${group}/preferences`, `${group}/mandates`, `${group}/vault`,
      `${group}/deployment`, `${group}/agent/runs`, `/v1/executions/${w.executionId}`,
    ];
    for (const url of reads) {
      const response = await call(w.app, w.bob, "GET", url);
      expect([url, response.statusCode]).toEqual([url, 200]);
      for (const private_ of [w.operation.signingPayload, w.accountOperation.signingPayload, w.operation.operationId, w.accountOperation.operationId, w.alice.passkey]) {
        expect([url, private_, response.body.includes(private_)]).toEqual([url, private_, false]);
      }
    }
  });
});

describe("a removed member", () => {
  it("cannot reach the deposit intent they made while a member", async () => {
    await cannotReach(w.dave, w.daveIntent);
  });

  it("cannot submit the operation they prepared while a member, with their own valid signature", async () => {
    const before = await w.snapshot();
    const body = w.dave.device.get(w.dave.passkey, w.daveOperation.signingPayload);
    const response = await call(w.app, w.dave, "POST", `/v1/operations/${w.daveOperation.operationId}/signature`, body);
    expect([response.statusCode, response.json().error.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
    expect(await w.snapshot()).toEqual(before);
  });

  it("is not shown the result of a signature they submitted while a member by repeating it", async () => {
    const { url, body, key } = w.daveSigned;
    const before = await w.snapshot();
    const replay = await call(w.app, w.dave, "POST", url, body, { "idempotency-key": key });
    expect([replay.statusCode, replay.body.includes(w.groupId)]).toEqual([404, false]);
    expect(await w.snapshot()).toEqual(before);
  });

  it("cannot read the agent run they started, by reading or by repeating the request", async () => {
    const url = `/v1/groups/${w.groupId}/agent/runs`;
    const before = await w.snapshot();
    for (const response of [await call(w.app, w.dave, "GET", url), await call(w.app, w.dave, "POST", url, {}, { "idempotency-key": w.daveRunKey })]) {
      expect([response.statusCode, response.json().error.code, response.body.includes(CANARY)]).toEqual([403, "GROUP_NOT_FOUND", false]);
    }
    expect(await w.snapshot()).toEqual(before);
  });

  it("is not handed a stored signing payload again by repeating a request with its old key", async () => {
    const replay = await call(w.app, w.dave, "POST", `/v1/funding/${w.daveIntent}/operation`, {}, { "idempotency-key": w.daveKey });
    expect([replay.statusCode, replay.body.includes(w.daveOperation.signingPayload)]).toEqual([404, false]);
  });
});

describe("agent runs", () => {
  it("serve their records to members only, and quote no chat", async () => {
    const url = `/v1/groups/${w.groupId}/agent/runs`;
    const member = await call(w.app, w.bob, "GET", url);
    expect(member.body).toContain(w.run.runId);
    // The record is the supervisor's trace, which holds codes, ids and hashes: chat is not handed to the planner.
    expect(member.body).not.toContain(CANARY);
    expect(member.body).not.toContain(OTHER_CANARY);
    for (const actor of [w.mallory, w.carol, w.dave]) {
      const response = await call(w.app, actor, "GET", url);
      expect([response.statusCode, response.body.includes(w.run.runId)]).toEqual([403, false]);
    }
    const own = await call(w.app, w.carol, "GET", `/v1/groups/${w.groupB}/agent/runs`);
    expect(own.body).not.toContain(CANARY);
  });

  it("put no chat text in the group event that announces them, nor in any other card", async () => {
    const { events } = (await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/events?limit=500`)).json();
    const cards = (events as { kind: string }[]).filter((e) => e.kind !== "MESSAGE");
    expect(cards.map((e) => e.kind)).toContain(w.run.verdict === "DENY" || w.run.verdict === "REFUSED" ? "PLAN_DENIED" : "PLAN_PROPOSED");
    expect(JSON.stringify(cards)).not.toContain("please keep an eye");
  });
});

describe("the owner", () => {
  it("is refused, not failed, when asking for burn calls or reporting a burn on a deposit of another route", async () => {
    const requests = [["/burn", {}], ["/source-transaction", { txHash: `0x${"ab".repeat(32)}` }]] as const;
    for (const [suffix, body] of requests) {
      const response = await call(w.app, w.alice, "POST", `/v1/funding/${w.referenced}${suffix}`, body);
      expect([suffix, response.statusCode < 500, response.json().error.code]).toEqual([suffix, true, expect.not.stringContaining("INTERNAL")]);
    }
  });

  it("can submit their own prepared operation, so the refusals above mean something", async () => {
    const done = await w.sign(w.alice, w.operation);
    expect(done.transaction.finality).toBe("CONFIRMED");
  });
});
