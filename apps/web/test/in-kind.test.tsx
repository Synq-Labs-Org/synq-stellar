// @vitest-environment jsdom
/** The leaving-in-kind screen against FIXTURE answers: what is listed, what must be ticked and what is asked for. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InKind } from "@sync-stellar/schemas";
import { InKindExit } from "../src/views/strategies/InKindExit.tsx";
import { contract, GROUP, json, refusal } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const found: InKind = {
  vault: contract("A"), account: contract("E"), freeShares: "500", lockedShares: "0", baseAtoms: "100000000", refused: null,
  tokens: [
    { receipt: contract("D"), symbol: "XLM", decimals: 7, amountAtoms: "200000000", movable: true },
    { receipt: contract("F"), symbol: "STUCK", decimals: 7, amountAtoms: "30000000", movable: false },
  ],
};
const text = () => document.body.textContent!.replaceAll("\u00a0", " ");

function server(answer: InKind) {
  const sent: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: { body?: string; method: string }) => {
    if (init.method === "GET") return json(answer);
    sent.push({ path, body: JSON.parse(init.body!) });
    return refusal("SIMULATION_FAILED", 409);
  }));
  return sent;
}

describe("leaving in kind", () => {
  it("gives nothing up unless the member ticks it, then asks for exactly what is listed", async () => {
    const sent = server(found);
    render(<InKindExit groupId={GROUP} onClose={() => {}} />);
    const go = await screen.findByRole("button", { name: "Review and sign" }) as HTMLButtonElement;
    expect(text()).toContain("At least 9.9 USDC");
    expect(text()).toContain("At least 19.8 XLM");
    expect(go.disabled).toBe(true);
    const tick = screen.getByRole("checkbox", { name: /Give up my share of STUCK/ }) as HTMLInputElement;
    expect(tick.checked).toBe(false);
    expect(screen.queryByRole("checkbox", { name: /XLM/ })).toBeNull();
    await userEvent.click(tick);
    await userEvent.click(go);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ path: `/v1/vaults/${GROUP}/redeem-in-kind`, body: {
      shares: "500", minBaseAtoms: "99000000", receipts: [{ receipt: contract("D"), minAtoms: "198000000" }], forfeit: [contract("F")],
    } });
  });

  it.each([
    [{ refused: "DEBT" as const }, /owes a loan/],
    [{ refused: "REFUSED" as const }, /refused a trial run/],
    [{ refused: "NO_SHARES" as const, freeShares: "0", lockedShares: "500" }, /open withdrawal/],
  ])("says why before anything can be signed: %j", async (over, message) => {
    server({ ...found, ...over });
    render(<InKindExit groupId={GROUP} onClose={() => {}} />);
    await screen.findByText(message);
    expect(screen.queryByRole("button", { name: "Review and sign" })).toBeNull();
  });
});
