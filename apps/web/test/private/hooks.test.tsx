// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePay, usePrivate } from "../../src/lib/private/hooks.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the hooks", () => {
  it("say only that the feature is absent where the server has none", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: "ROUTE_NOT_FOUND", message: "no", requestId: "r" } }), { status: 404 })));
    const { result } = renderHook(() => usePrivate("made-up"));
    await waitFor(() => expect(result.current.absent).toBe(true));
    expect([result.current.snapshot.error, result.current.client]).toEqual([null, null]);
    expect(renderHook(() => usePay(result.current)).result.current.action).toBeNull();
  });
});
