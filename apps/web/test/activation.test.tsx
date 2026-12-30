// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ActivationQuote } from "@sync-stellar/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivationSection } from "../src/views/Wallet.tsx";

const granted: ActivationQuote = { status: "GRANTED", grant: { source: "INVITER", maxFeeStroops: "3000000", expiresAt: "2099-01-01T00:00:00.000Z" }, payWithFirstPayment: false };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("an account that is being created", () => {
  it("offers one way to check on it, which works, and no second way to start it", async () => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      posts.push(`${init.method} ${url}`);
      return new Response(JSON.stringify({ status: "PENDING", address: null, txHash: null }), { headers: { "content-type": "application/json" } });
    });
    render(<ActivationSection quote={granted} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Create my account" }));
    await screen.findByText(/It is being created/);
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Check on it"]);
    expect(buttons[0]).toHaveProperty("disabled", false);
    await userEvent.click(buttons[0]!);
    // The same call again: the server holds one grant per account and runs it once.
    expect(posts).toEqual(["POST /v1/me/activation", "POST /v1/me/activation"]);
  });
});
