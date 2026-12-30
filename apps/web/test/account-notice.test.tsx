// @vitest-environment jsdom
/** LOCAL_UNIT. The "no account" notice is shown only where a missing account stands in the way. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.tsx";
import { GROUP, json, refusal } from "./helpers.ts";

const USER = "44444444-4444-4444-8444-444444444444";
const NOTICE = /Your deposits, approvals and withdrawals need one/;

async function at(hash: string): Promise<{ path: string }[]> {
  const calls: { path: string }[] = [];
  location.hash = hash;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = url.split("?")[0]!;
    calls.push({ path });
    if (path === "/v1/auth/session") return json({ user: { id: USER, displayName: "Ada", username: "ada" }, expiresAt: "2030-01-01T00:00:00.000Z" });
    if (path === "/v1/groups") return json({ groups: [] });
    if (path === "/v1/account") return json({ smartAccount: null, passkeys: [], deployment: null });
    return refusal("CAPABILITY_UNAVAILABLE", 503);
  }));
  render(<App />);
  await screen.findByRole("link", { name: "Skip to content" });
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); location.hash = ""; });

describe("the notice that there is no account", () => {
  it.each(["#/wallet", "#/wallet/send", "#/wallet/swap", "#/account", `#/g/${GROUP}/funding`, `#/g/${GROUP}/vault`])("is shown on %s", async (hash) => {
    await at(hash);
    await screen.findByText(NOTICE);
  });

  it.each(["#/", "#/people", "#/services", `#/g/${GROUP}/chat`, `#/g/${GROUP}/members`, `#/g/${GROUP}/activity`])("is not shown on %s", async (hash) => {
    const calls = await at(hash);
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});
