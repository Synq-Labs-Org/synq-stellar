// @vitest-environment jsdom
/** What a page says while it has read nothing: never that there is nothing. FIXTURE answers only. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity } from "../src/views/Activity.tsx";
import { Chat } from "../src/views/Chat.tsx";
import { GroupView } from "../src/views/Group.tsx";
import { MapDrawing } from "../src/views/Map.tsx";
import { moneyMap } from "../src/lib/map.ts";
import { GROUP, refusal } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const names = () => "Ada";

describe("before the event stream is live", () => {
  it.each([["connecting", "Reading the messages…", "Reading the activity…"], ["reconnecting", "The messages cannot be read right now.", "The activity cannot be read right now."]] as const)(
    "%s is not an empty conversation or history", (stream, messages, activity) => {
      render(<Chat groupId={GROUP} events={[]} names={names} me="u" onPosted={() => {}} stream={stream} />);
      render(<Activity groupId={GROUP} events={[]} names={names} stream={stream} />);
      expect(screen.getByText(messages)).toBeTruthy();
      expect(screen.getByText(activity)).toBeTruthy();
    });
});

describe("a section of a group that cannot be read", () => {
  it("gives Deposit its own title and counts no members", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => refusal("INTERNAL", 500)));
    const props = { groupId: GROUP, me: "u", onAccessLost: () => {}, open: () => () => {} };
    render(<GroupView {...props} tab="funding" />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Deposit");
    cleanup();
    render(<GroupView {...props} tab="members" />);
    await screen.findByText(/The server failed to handle the request/);
    expect(screen.queryByRole("heading", { name: /Members|in the group|own/ })).toBeNull();
    expect(screen.queryByRole("list", { name: "People" })).toBeNull();
  });
});

describe("the map's notes", () => {
  it("keeps the place's name beside what the mandate and the vault say of it", () => {
    const model = moneyMap({ me: "u", members: [], vaultError: null, shares: null, holdings: null, proposal: null, minLiquidBps: 2000,
      vault: { groupId: GROUP, quality: "OK", evidence: "LOCAL_UNIT", pending: [], confirmed: { ledger: 1, observedAt: new Date().toISOString(),
        navAtoms: "100000000", liquidAtoms: "100000000", reservedExitAtoms: "10000000", totalShares: "1", myShares: "1", myLockedShares: "0" } } });
    render(<MapDrawing model={model} groupId={GROUP} name="Fund" />);
    expect(screen.getByText("Idle cash")).toBeTruthy();
    expect(screen.getByText("At least 20% stays liquid, as the mandate says. 1 USDC reserved for exits")).toBeTruthy();
  });
});
