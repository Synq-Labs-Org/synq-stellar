// @vitest-environment jsdom
/** A new exit check is asked for once a private deposit into a group, or a part taken out, has ended. */
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exampleAction } from "../src/lib/private/examples.ts";
import { useFreshExitCheck } from "../src/views/private/fresh-exit.ts";

const asked = vi.hoisted(() => [] as string[]);
const canAskAt = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  api: async (name: string, { params }: { params: { id: string } }) => { asked.push(`${name} ${params.id}`); return { checking: false, canAskAt: canAskAt.value }; },
}));

const GROUP = "11111111-1111-4111-8111-111111111111";
const action = (kind: "groupIn" | "groupOut", step: "DONE" | "LEAVING", id: string) => ({ ...exampleAction(kind, step), id, groupId: GROUP });

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); sessionStorage.clear(); asked.length = 0; canAskAt.value = null; });

describe("the exit check after private money moved", () => {
  it("is asked for once, when the move has ended", async () => {
    const hook = renderHook(({ actions }) => useFreshExitCheck(actions), { initialProps: { actions: { [`groupOut:${GROUP}`]: action("groupOut", "LEAVING", "a") } } });
    expect(asked).toEqual([]);
    hook.rerender({ actions: { [`groupOut:${GROUP}`]: action("groupOut", "DONE", "a") } });
    hook.rerender({ actions: { [`groupOut:${GROUP}`]: action("groupOut", "DONE", "a") } });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual([`askExitCheck ${GROUP}`]);
  });

  it("is asked for again as soon as it may be, where one began too lately", async () => {
    canAskAt.value = new Date(Date.now() + 30_000).toISOString();
    renderHook(() => useFreshExitCheck(actions));
    const before = asked.length;
    await vi.advanceTimersByTimeAsync(32_000);
    expect(before).toBeLessThan(asked.length);
    expect(asked).toHaveLength(2);
  });
});

const actions = { [`groupIn:${GROUP}`]: action("groupIn", "DONE", "b") };
