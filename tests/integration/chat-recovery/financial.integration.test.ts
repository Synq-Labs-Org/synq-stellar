/**
 * Transaction cards through reload and reconnect. They are written by the database as the real services and workers move
 * executions along, against the fixture chain. LOCAL_UNIT: no transaction reaches a network.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call, cookieOf, type Actor } from "../../../apps/api/test/support.ts";
import { openEventStream } from "../../../apps/web/src/lib/stream.ts";
import { txStatePayloadSchema, type ChatEvent } from "../../../packages/schemas/src/index.ts";
import { reconcileOpen, syncGroups } from "../../../workers/workflow/src/dispatch.ts";
import { createWorld, type World } from "../tenancy/world.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld({ heartbeatMs: 200, pollMs: 100 }); });
afterAll(async () => { await w.close(); });

function client(actor: Actor) {
  const events: ChatEvent[] = [];
  let current = new AbortController();
  const close = openEventStream(w.groupId, { onEvent: (e) => events.push(e), onState: () => {}, onEnd: () => {} }, {
    minDelayMs: 10, maxDelayMs: 50, idleMs: 10_000,
    fetch: (url, init) => {
      current = new AbortController();
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookieOf(actor));
      return fetch(`${w.base}${url as string}`, { ...init, headers, signal: AbortSignal.any([init!.signal!, current.signal]) });
    },
  });
  return { events, close, cut: () => current.abort() };
}
const stored = async (): Promise<ChatEvent[]> =>
  (await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/events?limit=500`)).json().events;
const caughtUp = async (c: { events: ChatEvent[] }) => {
  const all = await stored();
  await vi.waitFor(() => expect(c.events.length).toBeGreaterThanOrEqual(all.length), { timeout: 30_000, interval: 20 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return all;
};
type Tx = { executionId: string; state: string; finality: string; txHash: string | null };
const txCards = (events: ChatEvent[]) => events.filter((e) => e.kind === "TX_STATE").map((e) => e.payload as Tx);

const RANK: Record<string, number> = { PENDING: 0, UNKNOWN: 1, CONFIRMED: 2, FAILED: 2 };

/** What must hold of any history a member is shown. */
async function consistent(events: ChatEvent[]) {
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => String(i + 1)));
  expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  const byExecution = new Map<string, Tx[]>();
  for (const card of txCards(events)) {
    expect(txStatePayloadSchema.safeParse(card).success, JSON.stringify(card)).toBe(true);
    byExecution.set(card.executionId, [...(byExecution.get(card.executionId) ?? []), card]);
  }
  const rows = await w.pool.query<{ id: string; state: string; tx_hash: string | null }>("SELECT id, state, tx_hash FROM executions WHERE group_id = $1", [w.groupId]);
  expect([...byExecution.keys()].sort()).toEqual(rows.rows.map((r) => r.id).sort());
  for (const row of rows.rows) {
    const cards = byExecution.get(row.id)!;
    const states = cards.map((c) => c.state);
    expect(new Set(states).size, `${row.id} repeats a state: ${states.join(" ")}`).toBe(states.length);
    expect([states.at(-1), cards.at(-1)!.txHash]).toEqual([row.state, row.tx_hash]);
    const ranks = cards.map((c) => RANK[c.finality]!);
    expect(ranks, `${row.id} goes back: ${states.join(" ")}`).toEqual([...ranks].sort((a, b) => a - b));
  }
  // A mandate milestone is announced once.
  const milestones = events.filter((e) => e.kind.startsWith("MANDATE_") || e.kind === "AGENT_REVOKED")
    .map((e) => `${e.kind}:${JSON.stringify(e.payload)}`);
  expect(new Set(milestones).size).toBe(milestones.length);
}

describe("transaction cards", () => {
  it("stay ordered and single while a client reconnects through deposits, an unknown send and a pause", async () => {
    const watching = client(w.bob);
    await caughtUp(watching);
    let working = true;
    const cutting = (async () => {
      while (working) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        watching.cut();
      }
    })();

    if (!w.run.executionId) await w.ok(w.alice, "POST", `/v1/groups/${w.groupId}/agent/runs`);
    const processor = w.processor();
    // The reply to the send is lost: unknown until the hash is looked up.
    w.chain.send = "LOSE_RESPONSE";
    await processor.tick();
    w.chain.send = "ACCEPT";
    await processor.tick();

    await w.sign(w.alice, w.operation);
    // A member presses the button twice while the page reloads: one key, one signature.
    const pause = await w.ok(w.bob, "POST", `/v1/groups/${w.groupId}/pause`);
    const key = randomUUID();
    const signature = w.bob.device.get(w.bob.passkey, pause.signingPayload);
    const url = `/v1/operations/${pause.operationId}/signature`;
    const sends = w.chain.sent.length;
    const twice = await Promise.all([1, 2, 3, 4].map(() => call(w.app, w.bob, "POST", url, signature, { "idempotency-key": key })));
    for (const response of twice) expect([200, 409]).toContain(response.statusCode);
    expect(w.chain.sent.length).toBe(sends + 1);

    working = false;
    await cutting;
    const all = await caughtUp(watching);
    watching.close();
    expect(watching.events).toEqual(all);
    await consistent(all);
    expect(all.map((e) => e.kind)).toContain("MANDATE_PAUSED");
    expect(txCards(all).some((c) => c.state === "UNKNOWN")).toBe(true);
  });

  it("are not written again when the workers look at everything once more", async () => {
    const before = await stored();
    const client_ = w.chain.client();
    await Promise.all(Array.from({ length: 6 }, () => syncGroups(w.pool, client_)));
    await reconcileOpen(w.pool, async () => { throw new Error("nothing should be open"); }).catch(() => {});
    await w.processor().tick();
    await w.ok(w.alice, "GET", `/v1/groups/${w.groupId}/deployment`);
    await w.ok(w.alice, "GET", `/v1/groups/${w.groupId}/mandates`);
    await w.ok(w.alice, "GET", "/v1/account");
    await w.pool.query("UPDATE executions SET state = state, updated_at = now() WHERE group_id = $1", [w.groupId]);
    expect(await stored()).toEqual(before);
  });

  it("are rebuilt identically by a reload", async () => {
    const first = client(w.alice);
    const second = client(w.bob);
    const all = await caughtUp(first);
    await caughtUp(second);
    first.close();
    second.close();
    expect(first.events).toEqual(all);
    expect(second.events).toEqual(all);
    await consistent(all);
  });

  it("do not include another group's transactions", async () => {
    const other = (await call(w.app, w.carol, "GET", `/v1/groups/${w.groupB}/events?limit=500`)).json().events as ChatEvent[];
    expect(txCards(other)).toEqual([]);
  });
});
