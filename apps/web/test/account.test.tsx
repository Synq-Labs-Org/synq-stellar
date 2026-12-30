// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { contract, json, TX } from "./helpers.ts";

// The notice is shown where a missing account stands in the way, the wallet among them.
beforeEach(() => { location.hash = "#/wallet"; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

const USER = { user: { id: "44444444-4444-4444-8444-444444444444", displayName: "Ada" }, expiresAt: "2027-01-01T00:00:00.000Z" };
const transaction = (finality: string) => ({ state: finality === "CONFIRMED" ? "CONFIRMED" : "SUBMITTED", finality, txHash: TX, ledger: null, updatedAt: "2026-12-23T10:00:00.000Z" });

/** The server's answers for a signed-in user; the account exists once it has been asked for, unless `has`. */
function server(has: boolean) {
  const posts: string[] = [];
  let asked = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/v1/auth/session") return json(USER);
    if (url === "/v1/groups") return json({ groups: [] });
    if (url === "/v1/account/deployment") {
      posts.push(init.method!);
      asked = true;
      return json({ executionId: USER.user.id, transaction: transaction("PENDING"), smartAccount: null });
    }
    if (url === "/v1/account") return json({ smartAccount: has || asked ? contract("A") : null, passkeys: [], deployment: null });
    if (url === "/v1/me/login-methods") return json({ email: null, wallets: [], passkeys: 1, confirmWith: ["PASSKEY"] });
    if (url === "/v1/me/activation") return json({ status: "NEEDS_PAYER", grant: null, payWithFirstPayment: true });
    throw new Error(`unexpected ${url}`);
  }));
  return posts;
}

describe("the member's smart account", () => {
  it("can be created from the app by a member who has none, who is then brought back", async () => {
    const posts = server(false);
    render(<App />);
    await userEvent.click(await screen.findByRole("link", { name: "Create wallet" }));
    await userEvent.click(await screen.findByRole("button", { name: "Create wallet" }));
    await screen.findByText("Your wallet is ready");
    expect(posts).toEqual(["POST"]);
    await userEvent.click(screen.getByRole("button", { name: "Open wallet" }));
    await vi.waitFor(() => expect(location.hash).toBe("#/wallet"));
    await vi.waitFor(() => expect(screen.queryByText(/need one/)).toBeNull());
  });

  it("asks nothing of a member who already has one", async () => {
    const posts = server(true);
    render(<App />);
    await screen.findByRole("link", { name: "Skip to content" });
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/v1/account")).toBe(true));
    expect(screen.queryByRole("link", { name: "Create wallet" })).toBeNull();
    expect(posts).toEqual([]);
  });

  it("takes the notice away once the account exists by another way, such as a first payment", async () => {
    let has = false;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/v1/auth/session") return json(USER);
      if (url === "/v1/groups") return json({ groups: [] });
      if (url === "/v1/account") return json({ smartAccount: has ? contract("A") : null, passkeys: [], deployment: null });
      throw new Error(`unexpected ${url}`);
    }));
    render(<App />);
    await screen.findByText(/need one/);
    // The repeat is set up once the answer without an account is on screen.
    await act(async () => {});
    has = true;
    await vi.advanceTimersByTimeAsync(11_000);
    await vi.waitFor(() => expect(screen.queryByText(/need one/)).toBeNull());
    vi.useRealTimers();
  });
});
