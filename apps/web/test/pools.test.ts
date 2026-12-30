/** LOCAL_UNIT. What the screens say about lending pools: the map's places, the card for rules that add one, the draft. */
import { describe, expect, it } from "vitest";
import type { AssetPoolFacts, AssetTermsDto, AssetTermsView } from "@sync-stellar/schemas";
import type { AssetParams } from "../src/lib/asset-groups-params.ts";
import { reviewedPools } from "../src/lib/asset-groups-terms.ts";
import { EMPTY_MONEY, type Money, type Node } from "../src/views/group/money.tsx";
import { poolChange, splitEdited, withPools } from "../src/views/group/pools/words.ts";

const [MAIN, , OWN] = reviewedPools().map((p) => p.pool) as [string, string, string];
const NOW = Date.parse("2027-01-01T00:00:00Z");
const atoms = (n: number) => String(BigInt(n) * 10_000_000n);
const node = (key: string, held: number): Node => ({
  key, name: key, atoms: BigInt(atoms(held)), figure: String(held), sub: "USDC", note: null, developer: false, idle: false, href: "#", go: "", spoken: key,
  share: null, yours: null, rate: null, weight: 0.5,
});
const money: Money = {
  ...EMPTY_MONEY, status: "ready", figures: [{ figure: "820", unit: "USDC in the group" }], places: [node("USDC-cash", 580), node("USDC-pools", 240)],
};
const facts = (pools: [string, number | null][], time: string | null = new Date(NOW).toISOString()): AssetPoolFacts => ({
  groupId: "g", ledger: 1, time, totalShares: "1", me: { sharesAtoms: "0", lockedSharesAtoms: "0" },
  coins: [{ asset: "USDC", cashAtoms: atoms(580), reservedExitAtoms: "0" }],
  pools: pools.map(([pool, held]) => ({ pool, asset: "USDC", state: "NOT_KNOWN", positionAtoms: held === null ? null : atoms(held), freeAtoms: null, partAtoms: null })),
});
const signed = (...pools: string[]) => ({ pools: pools.map((pool) => ({ pool, asset: "USDC" as const, maxExposureBps: 5000, wasmHash: "55".repeat(32) })) });
const rules = (active: string[], proposal: string[] | null = null, deadline = NOW + 60_000): AssetTermsView => ({
  vault: null, active: signed(...active),
  proposal: proposal && { ...signed(...proposal), approvalDeadline: new Date(deadline).toISOString(), members: [{ approved: true }, { approved: false }] },
}) as unknown as AssetTermsView;
const map = (f: AssetPoolFacts | null, terms: AssetTermsView | null = rules([MAIN]), m: Money = money) => withPools({ money: m, facts: f, terms, groupId: "g", now: NOW });
const names = (m: Money) => m.places.map((p) => `${p.name} ${p.figure}`);

describe("the map with pools", () => {
  it("gives each pool its own place, by name", () => {
    const found = map(facts([[MAIN, 150], [OWN, 90]]), rules([MAIN, OWN]));
    expect(names(found)).toEqual(["USDC-cash 580", "Blend pool 150", "Sync test pool 90"]);
    expect(found.figures).toEqual(money.figures);
    expect(found.quiet.map((l) => l.content)).toContain("Lending rates change. Money in a pool can lose value.");
  });
  it("reads the whole name aloud, and names a euro group's coin in one place", () => {
    const found = withPools({ money, facts: facts([[MAIN, 150], [OWN, 90]]), terms: rules([MAIN, OWN]), groupId: "g", now: NOW, mode: "EURC_ONLY" });
    expect(found.places[2]!.spoken).toBe("Sync's own test pool: 90 EURC");
    expect(found.places[2]!.sub).toBe("EURC");
  });
  it("shows 0 for a signed pool that holds nothing", () => {
    expect(names(map(facts([[MAIN, 240]]), rules([MAIN, OWN])))).toContain("Sync test pool 0");
  });
  it("says a pool was not read, never 0, and leaves it out of the middle figure", () => {
    const found = map(facts([[MAIN, 150], [OWN, null]]), rules([MAIN, OWN]), { ...EMPTY_MONEY, status: "unread", serious: [{ key: "balances", content: "x" }] });
    expect(names(found)).toEqual(["USDC cash 580", "Blend pool 150", "Sync test pool Not read"]);
    expect(found.places[2]!.atoms).toBeNull();
    expect(found.figures).toEqual([{ figure: "730", unit: "USDC in the group" }]);
    expect(found.serious.map((l) => l.content)).toEqual(["One pool didn't answer. It isn't in the 730."]);
  });
  it("shows no second total beside the one that leaves a pool out", () => {
    const found = map(facts([[MAIN, 150], [OWN, null]]), rules([MAIN, OWN]), { ...money, quiet: [{ key: "value", content: "about 820" }] });
    expect(found.quiet.map((l) => l.key)).toEqual(["rates"]);
  });
  it("is left as it was without a reading, or with one of no ledger", () => {
    expect(map(null)).toBe(money);
    expect(map(facts([[MAIN, null]], null))).toBe(money);
  });
  it("leaves unreadable balances as they were when every pool answered", () => {
    const unread: Money = { ...EMPTY_MONEY, status: "unread" };
    expect(map(facts([[MAIN, 150]]), rules([MAIN]), unread)).toBe(unread);
  });
  it("draws a proposed pool as waiting, until its time ends", () => {
    const found = map(facts([[MAIN, 240]]), rules([MAIN], [MAIN, OWN]));
    expect(found.moves.map((m) => `${m.title}, ${m.text}`)).toEqual(["Sync test pool, Waiting for 1"]);
    expect(found.quiet.map((l) => l.content)).toContain("Members are signing new rules.");
    expect(map(facts([[MAIN, 240]]), rules([MAIN], [MAIN, OWN], NOW - 1)).moves).toEqual([]);
  });
});

const params = (pools: [string, number][]): AssetParams => ({
  pools: pools.map(([pool, maxExposureBps]) => ({ pool, asset: 0, maxExposureBps, wasmHash: "55".repeat(32) })),
}) as unknown as AssetParams;
const changed = (title: string) => ({ title, label: title });

describe("rules that add a pool", () => {
  it("names the pool, what is known about it and every limit", () => {
    const found = poolChange(params([[MAIN, 9000]]), params([[MAIN, 5000], [OWN, 5000]]), [changed("Lend to a new pool"), changed("Lend less in pool")])!;
    expect(found.title).toBe("Add a second lending pool");
    expect([found.before, found.after]).toEqual([1, 2]);
    expect(found.most).toEqual(["At most 50% of the USDC in Blend lending pool, was 90%", "At most 50% of the USDC in Sync's own test pool"]);
    expect(found.added[0]!.warnings.join(" ")).toMatch(/Sync runs this pool itself.*test money/);
    expect(found.facts).toEqual([["Change", "Add Sync's own test pool"], ["Money moving now", "None"]]);
  });
  it("leaves the ordinary card to anything that changes more, or takes a pool away", () => {
    expect(poolChange(params([[MAIN, 9000]]), params([[MAIN, 5000], [OWN, 5000]]), [changed("Lend to a new pool"), changed("Who is in")])).toBeNull();
    expect(poolChange(params([[MAIN, 9000]]), params([[OWN, 5000]]), [changed("Lend to a new pool")])).toBeNull();
    expect(poolChange(params([[MAIN, 9000]]), params([[MAIN, 5000]]), [changed("Lend less in pool")])).toBeNull();
  });
});

describe("asking for a second pool", () => {
  it("keeps everything signed but the pools, and never lengthens the agent's time", () => {
    const from = {
      limits: { USDC: {}, XLM: {} }, expensePayee: null, periodSeconds: 86_400, price: null, termsText: null,
      agentExpiresAt: new Date(NOW + 10 * 86_400_000).toISOString(), expiresAt: new Date(NOW + 300 * 86_400_000).toISOString(),
    } as unknown as AssetTermsDto;
    const pools = [{ pool: MAIN, asset: "USDC" as const, maxExposureBps: 5000 }];
    const made = splitEdited({ memberIds: [], limits: { USDC: { maxActionAtoms: "9" } }, pools, periodSeconds: 1, approvalDays: 7, expiresDays: 9 } as never, from, NOW);
    expect(made).toEqual({ limits: from.limits, pools, payee: null, periodSeconds: 86_400, price: null, agentExpiresDays: 10 });
  });
});
