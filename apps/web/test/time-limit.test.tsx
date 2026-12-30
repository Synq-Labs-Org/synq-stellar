// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiFailure } from "../src/lib/api.ts";
import { assetApi } from "../src/lib/asset-groups-api.ts";
import { useAction } from "../src/lib/hooks.ts";
import { invoiceApi } from "../src/lib/invoices.ts";
import { explain } from "../src/lib/messages.ts";
import { exportReceipts } from "../src/lib/requests.ts";

const sent: { url: string; key: string | null }[] = [];
/** A server that accepts and never answers. With `body`, it sends the headers and then nothing. */
function silent(body = false): void {
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    sent.push({ url, key: new Headers(init.headers).get("idempotency-key") });
    const never = <T,>() => new Promise<T>((_, reject) => {
      const fail = () => reject(new DOMException("Aborted", "AbortError"));
      if (init.signal?.aborted) fail();
      init.signal?.addEventListener("abort", fail);
    });
    return body ? Promise.resolve({ ok: true, status: 200, json: never, blob: never } as unknown as Response) : never<Response>();
  });
}
const outcome = (request: Promise<unknown>) => {
  const seen: { failure?: unknown } = {};
  request.catch((failure: unknown) => { seen.failure = failure; });
  return seen;
};
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.useFakeTimers(); sent.length = 0; silent(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const reads = {
  "a read": () => api("authSession"),
  "a read of a group with coins": () => assetApi("assetBalances", { params: { id: "g" } }),
  "a read of a business": () => invoiceApi("listBusinesses"),
  "a file": () => exportReceipts({}),
};
const changes = {
  "a signed send": () => api("submitSignature", { params: { id: "o" }, body: {} as never }),
  "a change to a group with coins": () => assetApi("assetPause", { params: { id: "g" } }),
  "a change to a business": () => invoiceApi("createBusiness"),
};

describe("a server that never answers", () => {
  for (const [name, read] of Object.entries(reads)) {
    it(`gives up on ${name} after 30 seconds and says it took too long`, async () => {
      const seen = outcome(read());
      await wait(29_000);
      expect(seen.failure).toBeUndefined();
      await wait(1_000);
      expect(seen.failure).toMatchObject({ code: "TIMEOUT" });
      expect(explain("TIMEOUT")).toBe("The server took too long to answer. Try again.");
    });
  }

  for (const [name, change] of Object.entries(changes)) {
    it(`gives up on ${name} later, as an answer that was lost and never as a refusal`, async () => {
      const seen = outcome(change());
      await wait(149_000);
      expect(seen.failure).toBeUndefined();
      await wait(1_000);
      expect(seen.failure).toBeInstanceOf(ApiFailure);
      expect(seen.failure).toMatchObject({ code: "NETWORK", refused: false });
      expect(sent).toHaveLength(1);
    });
  }

  it("also gives up when the answer starts and then stops", async () => {
    silent(true);
    const read = outcome(api("authSession"));
    const change = outcome(api("submitSignature", { params: { id: "o" }, body: {} as never }));
    await wait(150_000);
    expect(read.failure).toMatchObject({ code: "TIMEOUT" });
    expect(change.failure).toMatchObject({ code: "NETWORK" });
  });

  it("asks again under the same key, and only when asked to", async () => {
    const { result } = renderHook(() => useAction());
    const send = () => result.current.run(["sign", "o"], (key) => api("submitSignature", { params: { id: "o" }, body: {} as never, key }));
    act(() => { void send(); });
    await wait(150_000);
    await wait(600_000);
    expect(sent).toHaveLength(1);
    act(() => { void send(); });
    await wait(150_000);
    expect(sent.map((s) => s.key)).toEqual([sent[0]!.key, sent[0]!.key]);
  });

  it("still lets the screen stop a request itself", async () => {
    const stop = new AbortController();
    const seen = outcome(api("authSession", { signal: stop.signal }));
    stop.abort();
    await wait(0);
    expect((seen.failure as Error).name).toBe("AbortError");
  });
});
