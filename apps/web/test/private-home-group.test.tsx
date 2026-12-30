// @vitest-environment jsdom
/** The orbit's group place is the group holding most of this member's private money, not the first one listed. */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { examplePrivate, exampleOn } from "../src/lib/private/examples.ts";
import { byPart, useGroupPlace } from "../src/views/private/moves/GroupOrbit.tsx";
import type { Private } from "../src/lib/private/hooks.ts";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

vi.mock("../src/lib/api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/api.ts")>(),
  api: async () => ({ groups: [{ id: FIRST, name: "Trip", private: true }, { id: SECOND, name: "Flat", private: true }] }),
}));
vi.mock("../src/lib/asset-groups-api.ts", async (original) => ({
  ...await original<typeof import("../src/lib/asset-groups-api.ts")>(),
  assetApi: async (_: string, { params }: { params: { id: string } }) => ({ me: { claim: { xlmAtoms: params.id === SECOND ? "20000000" : "0" } } }),
}));

afterEach(cleanup);

function Place({ wallet }: { wallet: Private }) {
  const { place } = useGroupPlace(wallet);
  return place ? <a href={place.href}>{place.name}: {place.sub}</a> : null;
}

describe("the group on the home orbit", () => {
  it("shows where the money is, says how many, and opens the list", async () => {
    render(<Place wallet={examplePrivate(exampleOn)} />);
    const link = await screen.findByRole("link", { name: "Flat: Your part 2 XLM · 2 groups" });
    expect(link.getAttribute("href")).toBe("#/wallet/private/groups");
  });

  it("orders by what is held and leaves an unread part last", () => {
    expect(byPart(["a", "b", "c"], new Map([["a", null], ["b", 0n], ["c", 5n]]))).toEqual(["c", "b", "a"]);
  });
});
