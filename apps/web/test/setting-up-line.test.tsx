// @vitest-environment jsdom
/** LOCAL_UNIT. The line about a group not set up yet: only its maker is offered the way on. */
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAssetMoney } from "../src/views/group/money.tsx";
import { group } from "./asset-groups-screens-kit.tsx";

vi.mock("../../../packages/ledger/src/index.ts", () => ({}));
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
  globalThis.TextEncoder = class { encode(text = "") { return new Uint8Array(Buffer.from(text)); } } as unknown as typeof TextEncoder;
});
afterEach(cleanup);

function line(maker: string | null) {
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
  const pending = group({ status: "PENDING" });
  const { result } = renderHook(() => useAssetMoney(pending, pending.groupId, 0, maker));
  render(<p>{result.current.serious.find((l) => l.key === "setup")!.content}</p>);
}

describe("a group that is still being set up", () => {
  it("offers its maker the way on", () => {
    line(null);
    expect(screen.getByRole("link", { name: "Continue setting up" })).toBeTruthy();
  });
  it("tells everybody else who is setting it up, with no way on", () => {
    line("Ravi");
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.body.textContent).toContain("Ravi is setting it up.");
  });
});
