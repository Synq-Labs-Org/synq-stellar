// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent, Mandate } from "@sync-stellar/schemas";
import { rulesEnding } from "../src/lib/asset-groups-rules.ts";
import { dateTime } from "../src/lib/network.ts";
import { RulesEnding, rulesInForce } from "../src/views/group/RulesEnding.tsx";
import { json, mandate as fixture } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 25, 12);
const at = (days: number): number => NOW / 1000 + days * 86_400;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("the line about rules that are ending", () => {
  it("says nothing while more than 7 days are left", () => {
    expect(rulesEnding(at(8), NOW, false)).toBeNull();
    expect(rulesEnding(at(7) + 1, NOW, false)).toBeNull();
  });

  it("says within 7 days what will stop, that everyone can still leave, and who must sign", () => {
    expect(rulesEnding(at(7), NOW, false)).toBe(`This group's rules end on ${dateTime(at(7) * 1000)}. After that the agent stops lending and no money can be added. `
      + "Everybody can still take their own share out. To go on, new rules need a signature from everyone they name.");
  });

  it("says once they have ended what has stopped", () => {
    expect(rulesEnding(at(-1), NOW, false)).toBe(`This group's rules ended on ${dateTime(at(-1) * 1000)}. The agent has stopped lending and no money can be added. `
      + "Everybody can still take their own share out. To go on, new rules need a signature from everyone they name.");
    expect(rulesEnding(at(0), NOW, false)).toContain("rules ended on");
  });

  it("says in a group with coins that everyone who has money in it must be among those who sign", () => {
    expect(rulesEnding(at(1), NOW, true)).toContain("everyone they name, and they must name everyone who has money in the group.");
  });
});

const listedMandate = (version: number, state: Mandate["state"], expiresAt: number): Mandate =>
  ({ id: String(version).repeat(64), version, state, params: { expiresAt: String(expiresAt) } }) as Mandate;
const activated = (version: number): ChatEvent => ({ kind: "MANDATE_ACTIVE", payload: { mandateHash: String(version).repeat(64) } }) as unknown as ChatEvent;

describe("which rules of an earlier group are in force", () => {
  it("takes the newest ones that came into force, and never a proposal that lapsed unused", () => {
    expect(rulesInForce([listedMandate(3, "DRAFT", at(90)), listedMandate(2, "AWAITING_APPROVAL", at(60)), listedMandate(1, "ACTIVE", at(3))], [])).toBe(at(3));
    expect(rulesInForce([listedMandate(2, "EXPIRED", at(-1)), listedMandate(1, "SUPERSEDED", at(30))], [])).toBeNull();
    expect(rulesInForce([listedMandate(2, "EXPIRED", at(-1)), listedMandate(1, "EXPIRED", at(-9))], [activated(1)])).toBe(at(-9));
    expect(rulesInForce([listedMandate(1, "PAUSED", at(2))], [])).toBe(at(2));
    expect(rulesInForce([], [])).toBeNull();
  });

});

describe("the line in the group", () => {
  const listed = (days: number) => vi.fn(async () => json({ mandates: [{ ...fixture(Date.now() + days * 86_400_000, "ACTIVE"),
    params: { ...fixture(Date.now(), "ACTIVE").params, expiresAt: String(Math.floor(Date.now() / 1000) + days * 86_400) } }] }));

  it("appears when the rules in force end within 7 days", async () => {
    vi.stubGlobal("fetch", listed(2));
    render(<RulesEnding groupId="g" coins={false} events={[]} />);
    expect((await screen.findByRole("status")).textContent).toContain("This group's rules end on ");
  });

  it("is absent while there is time, and when the rules cannot be read", async () => {
    for (const answer of [listed(30), vi.fn(async () => json({}))]) {
      vi.stubGlobal("fetch", answer);
      const { container } = render(<RulesEnding groupId="g" coins={false} events={[]} />);
      await waitFor(() => expect(answer).toHaveBeenCalled());
      await new Promise((done) => setTimeout(done, 20));
      expect(container.textContent).toBe("");
      cleanup();
    }
  });
});
