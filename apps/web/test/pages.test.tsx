// @vitest-environment jsdom
/** The activity days, the groups page and the purchase tiles, on FIXTURE data. */
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@sync-stellar/schemas";
import { Activity } from "../src/views/Activity.tsx";
import { Groups } from "../src/views/Groups.tsx";
import { RecurringBuys } from "../src/views/strategies/RecurringBuys.tsx";
import { GROUP, HASH, TX, json } from "./helpers.ts";
import * as f from "./strategies/fixtures.ts";

const USER = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const event = (seq: string, kind: ChatEvent["kind"], occurredAt: string, payload: unknown = {}): ChatEvent =>
  ({ schemaVersion: 1, id: `00000000-0000-4000-8000-00000000000${seq}`, groupId: GROUP, seq, actor: USER, kind, occurredAt, correlationId: null, visibility: "GROUP", payload }) as ChatEvent;

describe("activity by day", () => {
  it("heads each day, shows the time in UTC and gives a deposit card its own words as its state", () => {
    const now = new Date().toISOString();
    render(<Activity groupId={GROUP} names={() => "Ada"} events={[
      event("1", "MEMBER_JOINED", "2020-01-02T03:04:05.000Z"),
      event("2", "SHARES_CREDITED", now, { intentId: HASH, memberId: USER, amountAtoms: "10000000", shares: "10000000", txHash: TX }),
    ]} />);
    expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["Today", "2 January 2020"]);
    expect(screen.getByText("03:04 UTC")).toBeTruthy();
    expect(screen.getByText("Deposit credited").getAttribute("data-status")).toBe("confirmed");
    fireEvent.click(screen.getByRole("button", { name: /added 1 USDC/ }));
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });
});

describe("the groups page", () => {
  it("takes a name on to the new group's page and makes nothing there", async () => {
    const fetching = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetching);
    render(<Groups />);
    await userEvent.type(screen.getByLabelText("Name a new group"), "Fund");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(location.hash).toBe("#/new");
    expect(history.state).toEqual({ newGroup: "Fund" });
    expect(fetching.mock.calls.filter((c) => String((c as unknown[])[0]).includes("/v1/groups"))).toEqual([]);
    location.hash = "";
  });
});

describe("purchase tiles", () => {
  it("draw one per purchase, and dash only those still to come", () => {
    const { container } = render(<RecurringBuys resource={f.ready(f.schedules)} />);
    expect(container.querySelectorAll(".slot")).toHaveLength(10);
    expect(container.querySelectorAll(".slot.to-come")).toHaveLength(7);
    cleanup();
    const stopped = render(<RecurringBuys resource={f.ready(f.schedules.map((s) => ({ ...s, status: "STOPPED" as const })))} />);
    expect(stopped.container.querySelectorAll(".slot.to-come")).toHaveLength(0);
  });
});
