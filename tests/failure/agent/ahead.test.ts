/**
 * Part C2 (TEST_2.md point 2): reading ahead belongs to one turn and one asker, never leaks to another
 * person/group/turn/place, respects revocations before look-up, survives failing/slow early reads, and
 * reads nothing for a refused question.
 */
import { describe, expect, it, vi } from "vitest";
import { begin, using } from "../../../apps/api/src/assistant/tools/ahead.ts";
import { createTools } from "../../../apps/api/src/assistant/tools/index.ts";
import { read, wire } from "../../../apps/api/src/assistant/tools/kit.ts";
import type { ToolTurn } from "../../../apps/api/src/assistant/port.ts";
import { NO_LOOKUPS } from "../../../packages/assistant/src/shapes/index.ts";
import { Refusal } from "../../../packages/domain/src/index.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const GROUP_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GROUP_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeTurn(over: Partial<ToolTurn> = {}): ToolTurn {
  return {
    id: "99999999-9999-4999-8999-999999999999",
    kind: "GROUP",
    place: "GROUP",
    groupId: GROUP_1,
    asker: USER_A,
    question: "what is our balance?",
    names: { salt: "bcdfghjk", fact: (f: unknown) => f, message: (m: unknown) => m } as never,
    clean: ((s: string) => s) as never,
    reads: {
      openTurn: async () => ({ kind: "GROUP", groupId: GROUP_1, asker: USER_A }),
    } as never,
    searched: [],
    passages: new Map(),
    looks: [],
    cards: new Map(),
    lookups: NO_LOOKUPS,
    ahead: new Map(),
    signal: new AbortController().signal,
    ...over,
  } as ToolTurn;
}

function makeDeps(over: {
  getGroup?: (u: string, g: string) => Promise<unknown>;
  holds?: (g: string) => Promise<boolean>;
  balances?: (u: string, g: string) => Promise<unknown>;
  holders?: (u: string, g: string) => Promise<unknown>;
  withdrawals?: (u: string, g: string) => Promise<unknown>;
  terms?: (u: string, g: string) => Promise<unknown>;
  readMs?: number;
} = {}) {
  return wire({
    ports: {
      conversation: {
        getGroup: over.getGroup ?? (async (_u: string, g: string) => ({ id: g })),
      } as never,
      mandate: { list: async () => ({ items: [] }) } as never,
      assetGroups: {
        holds: over.holds ?? (async () => true),
        service: {
          view: async (_u: string, g: string) => ({ groupId: g, mode: "USDC_ONLY", assets: [] }),
          balances: over.balances ?? (async (u: string, g: string) => ({ who: u, group: g, assets: [], totalShares: "0", lockedShares: "0", positions: [] })),
          holders: over.holders ?? (async () => ({ items: [] })),
          withdrawals: over.withdrawals ?? (async () => ({ items: [] })),
          terms: over.terms ?? (async () => ({ active: null, proposal: null, vault: null })),
        },
      } as never,
    },
    people: async () => ({ contacts: [] }),
    openIntents: async () => ({ items: [], nextCursor: null }) as never,
    capabilities: async () => [] as never,
    passages: { find: async () => [] } as never,
    ...(over.readMs !== undefined ? { readMs: over.readMs } : {}),
  });
}

describe("C2: reading ahead", () => {
  it("keeps readings strictly scoped to one turn, one asker, and one group", async () => {
    const balances = vi.fn(async (u: string, g: string) => ({ who: u, group: g }));
    const deps = makeDeps({ balances });
    const turnA = makeTurn({ asker: USER_A, groupId: GROUP_1, ahead: new Map() });
    await begin(deps, turnA);
    expect(balances).toHaveBeenCalledTimes(1);

    // Same asker + same group on the same turn hits the early read.
    const wrappedA = using(deps, turnA.ahead!);
    expect(await wrappedA.ports.assetGroups.service!.balances(USER_A, GROUP_1)).toEqual({ who: USER_A, group: GROUP_1 });
    expect(balances).toHaveBeenCalledTimes(1);

    // Another user or another group never hits A's early read.
    expect(await wrappedA.ports.assetGroups.service!.balances(USER_B, GROUP_1)).toEqual({ who: USER_B, group: GROUP_1 });
    expect(await wrappedA.ports.assetGroups.service!.balances(USER_A, GROUP_2)).toEqual({ who: USER_A, group: GROUP_2 });
    expect(balances).toHaveBeenCalledTimes(3);

    // A different turn with its own Map never reuses turnA's Map.
    const turnB = makeTurn({ asker: USER_A, groupId: GROUP_1, ahead: new Map() });
    const wrappedB = using(deps, turnB.ahead!);
    await wrappedB.ports.assetGroups.service!.balances(USER_A, GROUP_1);
    expect(balances).toHaveBeenCalledTimes(4);
  });

  it("reads nothing for PRIVATE (no group) or CATCH_UP turns, or when gate refuses", async () => {
    const holds = vi.fn(async () => true);
    const balances = vi.fn(async () => ({}));
    const deps = makeDeps({ holds, balances });

    await begin(deps, makeTurn({ place: "PRIVATE", groupId: null }));
    await begin(deps, makeTurn({ place: "CATCH_UP", kind: "CATCH_UP" }));
    await begin(deps, makeTurn({ reads: { openTurn: async () => null } as never }));
    await begin(deps, makeTurn({ reads: { openTurn: async () => { throw new Refusal("GROUP_NOT_FOUND"); } } as never }));

    expect(holds).not.toHaveBeenCalled();
    expect(balances).not.toHaveBeenCalled();
  });

  it("returns nothing when membership, consent, or group switch changes between begin() and look-up", async () => {
    let allowed = true;
    const balances = vi.fn(async () => ({ secret: "1000 USDC" }));
    const deps = makeDeps({
      balances,
      getGroup: async () => {
        if (!allowed) throw new Refusal("GROUP_NOT_FOUND");
        return { id: GROUP_1 };
      },
    });
    const turn = makeTurn({
      ahead: new Map(),
      reads: {
        openTurn: async () => (allowed ? { kind: "GROUP", groupId: GROUP_1, asker: USER_A } : null),
      } as never,
    });
    await begin(deps, turn);
    expect(balances).toHaveBeenCalledTimes(1);

    // Asker leaves / is removed / withdraws consent / group switched off before the look-up runs.
    allowed = false;
    const tools = createTools({
      ports: deps.ports,
      people: deps.people,
      openIntents: deps.openIntents,
      capabilities: deps.capabilities,
      passages: deps.passages,
    });
    const res = await tools.run(turn, { name: "group_money", input: {} } as never);
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain("1000 USDC");
  });

  it("falls back cleanly when an early read rejects (including holds())", async () => {
    let holdsCalls = 0;
    let balCalls = 0;
    const deps = makeDeps({
      holds: async () => {
        holdsCalls++;
        if (holdsCalls === 1) throw new Error("transient holds failure");
        return true;
      },
      balances: async () => {
        balCalls++;
        if (balCalls === 1) throw new Error("transient balance failure");
        return { recovered: true };
      },
    });
    const turn = makeTurn({ ahead: new Map() });
    await begin(deps, turn);
    const wrapped = using(deps, turn.ahead!);
    // First call failed during begin(); using() must retry and succeed.
    expect(await wrapped.ports.assetGroups.holds(GROUP_1)).toBe(true);
    expect(holdsCalls).toBe(2);

    // Seed a failing balances promise directly to test fallback in proxy.
    const failing = Promise.reject(new Error("boom"));
    failing.catch(() => {});
    balCalls = 1;
    turn.ahead!.set(`service.balances ${USER_A} ${GROUP_1}`, failing);
    expect(await wrapped.ports.assetGroups.service!.balances(USER_A, GROUP_1)).toEqual({ recovered: true });
    expect(balCalls).toBe(2);
  });

  it("bounds a slow/hanging early read with readMs and does not hang", async () => {
    const never = new Promise(() => {});
    const deps = makeDeps({
      balances: () => never,
      readMs: 50,
    });
    const turn = makeTurn({ ahead: new Map() });
    await begin(deps, turn);
    const wrapped = using(deps, turn.ahead!);
    const got = await read({ deps, turn: { signal: turn.signal } }, () => wrapped.ports.assetGroups.service!.balances(USER_A, GROUP_1));
    expect(got).toEqual({ ok: false, code: "READ_UNAVAILABLE" });
  });
});
