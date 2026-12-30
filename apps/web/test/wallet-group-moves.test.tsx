// @vitest-environment jsdom
/** LOCAL_UNIT. The wallet's Activity also lists the reader's own money taken from groups and put into them. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { WalletGroupMove } from "@sync-stellar/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { WalletActivity } from "../src/views/WalletActivity.tsx";
import { GROUP, json, refusal, TX } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const move = (n: number, over: Partial<WalletGroupMove> = {}): WalletGroupMove => ({
  id: `0000000${n}-0000-4000-8000-000000000000`, direction: "IN", groupId: GROUP, groupName: `Group ${n}`,
  amounts: [{ assetId: ASSET_IDS.USDC, atoms: "500000000" }], txHash: TX, at: `2026-12-2${n}T10:00:00.000Z`, ...over,
});
const asked: string[] = [];
function server(moves: (url: URL) => Response, receipts: () => Response = () => json({ receipts: [] })) {
  asked.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const at = new URL(url, "http://app");
    if (at.pathname === "/v1/receipts") return receipts();
    asked.push(at.search);
    return moves(at);
  }));
}
const draw = () => render(<WalletActivity people={{ data: null } as never} payments={[]} held={new Set()} />);
const rows = () => [...document.querySelectorAll(".activity-row > button")].map((b) => b.textContent);
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("money of groups in the wallet's Activity", () => {
  const found = [
    move(3, { amounts: [{ assetId: ASSET_IDS.USDC, atoms: "125000001" }, { assetId: ASSET_IDS.XLM, atoms: "34000000" }] }),
    move(2, { direction: "OUT" }),
    move(1, { amounts: null }),
  ];

  it("says for each which way it went, the group, the exact amounts and the transaction", async () => {
    server(() => json({ moves: found, next: null }));
    draw();
    await screen.findByText("Group 3");
    expect(rows()[0]).toContain("Taken from the group");
    expect(rows()[0]).toContain("+12.5000001 USDC and 3.4 XLM");
    expect(rows()[1]).toContain("Put into the group");
    expect(rows()[1]).toContain("−50 USDC");
    fireEvent.click(document.querySelectorAll(".activity-row > button")[0]!);
    expect(screen.getByText("Confirmed on the ledger.")).toBeTruthy();
    expect(document.querySelector(".activity-facts")!.textContent).toContain(TX.slice(0, 6));
  });

  it("says Not known, never nothing, for a figure that could not be read", async () => {
    server(() => json({ moves: found, next: null }));
    draw();
    await screen.findByText("Group 1");
    expect(rows()[2]).toContain("Not known");
    expect(rows()[2]).not.toMatch(/[+−]0/);
  });

  it("is filtered by In and Out", async () => {
    server(() => json({ moves: found, next: null }));
    draw();
    await screen.findByText("Group 3");
    press("In");
    expect(rows()).toHaveLength(2);
    press("Out");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("Group 2");
  });

  it("asks for older ones when asked to, after the last one shown", async () => {
    server((url) => json(url.searchParams.get("before") ? { moves: [move(1)], next: null } : { moves: [move(2)], next: move(2).id }));
    draw();
    await screen.findByText("Group 2");
    press("Older group money");
    await screen.findByText("Group 1");
    expect(rows()).toHaveLength(2);
    expect(asked.at(-1)).toContain(`before=${move(2).id}`);
    expect(screen.queryByRole("button", { name: "Older group money" })).toBeNull();
  });

  it("says that it could not be read, and does not pass for having nothing", async () => {
    server(() => refusal("INTERNAL", 500));
    draw();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText(/Your group money/)).toBeTruthy();
  });

  it.each([["there is none", () => json({ moves: [], next: null })], ["this server has no coin groups", () => refusal("CAPABILITY_UNAVAILABLE", 503)]])(
    "takes no place where %s and there is nothing else", async (_name, reply) => {
      server(reply);
      draw();
      await waitFor(() => expect(document.querySelector(".activity")).toBeNull());
    });
});
