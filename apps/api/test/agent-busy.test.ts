import { describe, expect, it, vi } from "vitest";
import { agentPort } from "../src/adapters/agent.ts";
import { publicError, statusOf } from "../src/errors.ts";

vi.mock("@sync-stellar/ledger", async (original) => ({
  ...(await original<typeof import("@sync-stellar/ledger")>()), withAdvisoryLock: (_pool: unknown, _name: string, work: () => unknown) => work(),
}));

describe("a second request while the agent is at work", () => {
  it("is refused under a code of its own, with nothing read or started", async () => {
    // The member is in the group, and one of its moves is unfinished.
    const pool = { query: vi.fn(async () => ({ rowCount: 1, rows: [] })) };
    const port = agentPort({ pool: pool as never, client: {} as never, pins: {} as never, market: {} as never });
    const refusal = await port.run("user", "group", "key").catch((error: unknown) => error);
    const shown = publicError(refusal);
    expect(shown).toEqual({ code: "AGENT_BUSY", field: "EXECUTION_IN_PROGRESS" });
    expect(statusOf(shown.code)).toBe(409);
    expect(pool.query).toHaveBeenCalledTimes(2);
  });
});
