/**
 * What a member is told about a blocked provider, and where a receipt's transaction hash comes from. LOCAL_UNIT: the
 * chain, market and bridge probe are fixtures; no transaction reaches a network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "../../../apps/api/test/support.ts";
import type { ChatEvent } from "../../../packages/schemas/src/index.ts";
import { createWorld, type World } from "../tenancy/world.ts";

// Generous, so that a busy machine does not turn into a failure.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let w: World;
beforeAll(async () => { w = await createWorld(); });
afterAll(async () => { await w.close(); });

describe("P14-T06 truthfulness", () => {
  it("P14-T06 says the bridge is unavailable when its provider route is off, and hands out no burn", async () => {
    w.provider.cctpEnabled = false;
    const blocked = await call(w.app, w.alice, "POST", `/v1/funding/${w.cctp}/burn`, {});
    expect([blocked.statusCode, blocked.json().error.code]).toEqual([503, "CAPABILITY_UNAVAILABLE"]);
    expect(blocked.json().burn).toBeUndefined();
    // Control: the same request succeeds once the route is back.
    w.provider.cctpEnabled = true;
    const open = await call(w.app, w.alice, "POST", `/v1/funding/${w.cctp}/burn`, {});
    expect([open.statusCode, typeof open.json().burn]).toEqual([200, "object"]);
  });

  it("P14-T06 lists the bridge as BLOCKED_PROVIDER exactly while its route probe fails", async () => {
    const bridge = async () => ((await call(w.app, w.alice, "GET", "/v1/capabilities")).json().capabilities as { capability: string; status: string }[])
      .find((c) => c.capability === "funding.cctp")?.status;
    w.provider.cctpEnabled = false;
    expect(await bridge()).toBe("BLOCKED_PROVIDER");
    w.provider.cctpEnabled = true;
    expect(await bridge()).toBe("ENABLED");
  });

  it("P14-T06 labels rates, prices, vault figures and agent runs with the injected readers' own class", async () => {
    const get = async (path: string) => (await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}${path}`)).json();
    const market = await get("/market");
    expect(market.rates).toEqual([expect.objectContaining({ quality: "OK", type: "APR", rateWad: "80000000000000000", evidence: "LOCAL_UNIT", developerLiquidity: false })]);
    expect(new Set(market.observations.map((o: { evidence: string }) => o.evidence))).toEqual(new Set(["LOCAL_UNIT"]));
    expect((await get("/vault")).evidence).toBe("LOCAL_UNIT");
    const { runs } = await get("/agent/runs");
    expect(runs.length).toBeGreaterThan(0);
    expect(new Set(runs.map((r: { evidence: string }) => r.evidence))).toEqual(new Set(["LOCAL_UNIT"]));
  });

  it("P14-T06 refuses a second request for the burn calls by name, and hands nothing out", async () => {
    // Whether or not an earlier test already took them, they are out after this.
    await call(w.app, w.alice, "POST", `/v1/funding/${w.cctp}/burn`, {});
    const again = await call(w.app, w.alice, "POST", `/v1/funding/${w.cctp}/burn`, {});
    expect([again.statusCode, again.json().error.code]).toEqual([409, "BURN_ALREADY_ISSUED"]);
    expect(again.json().burn).toBeUndefined();
  });

  it("P14-T06 gives transaction hashes only for envelopes that were handed to the chain", async () => {
    const events = (await call(w.app, w.alice, "GET", `/v1/groups/${w.groupId}/events?limit=500`)).json().events as ChatEvent[];
    const shown = events.filter((e) => e.kind === "TX_STATE").map((e) => (e.payload as { txHash: string | null }).txHash)
      .filter((hash): hash is string => hash !== null);
    const sent = w.chain.sent;
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter((hash) => !sent.includes(hash))).toEqual([]);
  });
});
