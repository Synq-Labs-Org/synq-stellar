// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api, ApiFailure, failureOf, parseRetryAfterMs } from "../src/lib/api.ts";
import { useResource } from "../src/lib/hooks.ts";
import { json } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const rateLimited = (retryAfter?: string) => new Response(
  JSON.stringify({ error: { code: "RATE_LIMITED", requestId: "req-1" } }),
  { status: 429, headers: { "content-type": "application/json", ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }) } },
);

test("a replayed history reads a resource once more, not once per event", () => {
  vi.useFakeTimers();
  const load = vi.fn(async () => 1);
  const view = renderHook(({ revision }) => useResource("vault", load, undefined, revision), { initialProps: { revision: "0" } });
  expect(load).toHaveBeenCalledTimes(1);
  for (let seq = 1; seq <= 60; seq++) {
    view.rerender({ revision: String(seq) });
    vi.advanceTimersByTime(5);
  }
  expect(load).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1000);
  expect(load).toHaveBeenCalledTimes(2);
});

test("a read the rate limit refused is read again on its own up to twice, clears stale data, and no other refusal is", async () => {
  vi.useFakeTimers();
  for (const [code, loads] of [["RATE_LIMITED", 3], ["RESOURCE_NOT_FOUND", 1]] as const) {
    let first = true;
    const load = vi.fn(async (): Promise<number> => {
      if (code === "RATE_LIMITED" && first) { first = false; return 42; }
      throw new ApiFailure(code, 429);
    });
    const view = renderHook(() => useResource(code, load));
    await act(() => vi.advanceTimersByTimeAsync(0));
    if (code === "RATE_LIMITED") {
      expect(view.result.current.data).toBe(42);
      act(() => view.result.current.reload());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(view.result.current.data).toBeNull();
    }
    for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(3500));
    // Initial success (1) + failed reload (1) + 2 auto retries (2) = 4 for RATE_LIMITED; 1 for RESOURCE_NOT_FOUND.
    expect(load).toHaveBeenCalledTimes(code === "RATE_LIMITED" ? 4 : loads);
    if (code === "RATE_LIMITED") expect(view.result.current.error).toBeInstanceOf(ApiFailure);
    view.unmount();
  }
});

test("useResource does not retry again when retryAfterMs shows api.ts already retried", async () => {
  vi.useFakeTimers();
  const load = vi.fn(async (): Promise<number> => { throw new ApiFailure("RATE_LIMITED", 429, "r1", null, 1000); });
  const view = renderHook(() => useResource("already-retried", load));
  await act(() => vi.advanceTimersByTimeAsync(0));
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(load).toHaveBeenCalledTimes(1);
  view.unmount();
});

test("parseRetryAfterMs reads seconds and dates and ignores invalid values", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
  expect(parseRetryAfterMs("2")).toBe(2000);
  expect(parseRetryAfterMs("0.5")).toBe(500);
  expect(parseRetryAfterMs("0")).toBe(0);
  expect(parseRetryAfterMs("Fri, 25 Dec 2026 12:00:03 GMT")).toBe(3000);
  expect(parseRetryAfterMs("Fri, 25 Dec 2026 11:59:59 GMT")).toBe(0);
  expect(parseRetryAfterMs("")).toBeNull();
  expect(parseRetryAfterMs("not-a-date")).toBeNull();
  expect(parseRetryAfterMs(null)).toBeNull();
});

test("failureOf preserves retry-after in milliseconds", async () => {
  const failure = await failureOf(rateLimited("4"));
  expect(failure.code).toBe("RATE_LIMITED");
  expect(failure.status).toBe(429);
  expect(failure.retryAfterMs).toBe(4000);
});

test("api waits retry-after and retries a GET up to twice, then fails plainly", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(rateLimited("1"))
    .mockResolvedValueOnce(rateLimited("1"))
    .mockResolvedValueOnce(json({ groups: [] }));
  vi.stubGlobal("fetch", fetchMock);
  const promise = api("listGroups");
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(999));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await expect(promise).resolves.toEqual({ groups: [] });

  // All 3 attempts refused: stops after 2 retries and rejects with RATE_LIMITED.
  const always = vi.fn(() => Promise.resolve(rateLimited("1")));
  vi.stubGlobal("fetch", always);
  const failing = api("listGroups").catch((e: unknown) => e);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(always).toHaveBeenCalledTimes(3);
  const error = await failing;
  expect(error).toBeInstanceOf(ApiFailure);
  expect((error as ApiFailure).code).toBe("RATE_LIMITED");
  expect((error as ApiFailure).retryAfterMs).toBe(1000);
});

test("api does not retry a mutation refused with RATE_LIMITED", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(() => Promise.resolve(rateLimited("0")));
  vi.stubGlobal("fetch", fetchMock);
  const failing = api("createGroup", { body: { name: "Test" } }).catch((e: unknown) => e);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const error = await failing;
  expect(error).toBeInstanceOf(ApiFailure);
  expect((error as ApiFailure).code).toBe("RATE_LIMITED");
});

test("api does not hang waiting on an excessively long retry-after header", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(() => Promise.resolve(rateLimited("60")));
  vi.stubGlobal("fetch", fetchMock);
  const error = await api("listGroups").catch((e: unknown) => e);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(ApiFailure);
  expect((error as ApiFailure).retryAfterMs).toBe(60_000);
});
