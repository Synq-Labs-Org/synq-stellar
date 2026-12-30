// @vitest-environment jsdom
/** Each member's share, only from the vault's own shares read. FIXTURE answers. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VaultShares } from "@sync-stellar/schemas";
import { Members, shareOf } from "../src/views/Members.tsx";
import { GROUP, json, refusal } from "./helpers.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const [ada, bo] = ["aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb"];
const read = (totalShares: string | null, a: string, b?: string): VaultShares => ({ groupId: GROUP, evidence: "LOCAL_UNIT", totalShares,
  members: [{ userId: ada, shares: a }, ...(b === undefined ? [] : [{ userId: bo, shares: b }])] });
const members = [ada, bo].map((userId, i) => ({ userId, displayName: i ? "Bo" : "Ada", role: "MEMBER" as const, smartAccount: null }));

describe("a member's share", () => {
  it("is a part of all shares, never rounded up, and unknown when the read is missing or does not add up", () => {
    expect(shareOf(read("3", "2", "1"), ada)).toBe("66.66%");
    expect(shareOf(read("100", "0"), ada)).toBe("0%");
    expect(shareOf(read(null, "2"), ada)).toBeNull();
    expect(shareOf(read("3", "2"), bo)).toBeNull();
    expect(shareOf(read("3", "2", "2"), ada)).toBeNull();
    expect(shareOf(null, ada)).toBeNull();
  });

  it("is shown per member, and as Not known when the read is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(read("4", "1"))));
    render(<Members groupId={GROUP} members={members} isCreator={false} />);
    expect(await screen.findByText("25%")).toBeTruthy();
    expect(screen.getByText("Not known")).toBeTruthy();
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async () => refusal("READ_UNAVAILABLE", 503)));
    render(<Members groupId={GROUP} members={members} isCreator={false} />);
    expect(await screen.findAllByText("Not known")).toHaveLength(2);
  });
});
