// @vitest-environment jsdom
/**
 * LOCAL_UNIT. The pool card draws only what the server's sentences say: no figure of its own, no "yes" it was not told,
 * a size only where it is to scale, and every sentence still there for a reader. The cards are the server's own, made by
 * `poolCards` over made-up pool readings.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { poolCards, type PoolCardsInput } from "../../api/src/assistant/pools.ts";
import { makeCard, type CardDraft } from "../../../packages/assistant/src/check/index.ts";
import type { TurnSalt } from "../../../packages/assistant/src/shapes/index.ts";
import { AQUARIUS_POOL, AQUARIUS_REVIEWED_ON } from "../../../plugins/aquarius/src/index.ts";
import { BLEND_ORACLE, BLEND_POOL, BLEND_REVIEWED_ON, CIRCLE_USDC, XLM } from "../../../plugins/blend/src/index.ts";
import { readAnswer, type CardOf } from "../src/lib/assistant.ts";
import { PoolCard } from "../src/views/assistant/cards/PoolCard.tsx";
import * as fixtures from "../src/views/assistant/cards/market-fixtures.ts";
import { MOCK_WORDS, radiusOfShare, RATE_NOTE, readPool, SMALLEST_R, WHOLE_R } from "../src/views/assistant/cards/PoolCard.read.ts";

afterEach(cleanup);

type Pool = CardOf<"POOL">;
const NOW = new Date("2026-12-26T12:00:00.000Z");
const NOW_SEC = BigInt(Math.floor(NOW.getTime() / 1000));
const units = (n: number) => BigInt(n) * 10_000_000n;

const reserve = (address: string, over: object = {}) => ({
  address, suppliedAtoms: units(1000), freeAtoms: units(900), utilisation7: 1_000_000n, supplyAprWad: 29_000_000_000_000n, ...over,
});
const blend = (over: object = {}) => ({
  address: BLEND_POOL.address, reviewedOn: BLEND_REVIEWED_ON, codeHash: BLEND_POOL.wasmHash, codeChanged: false, status: 0,
  stateWord: "active", admin: BLEND_POOL.admin, oracle: BLEND_ORACLE.address, oracleKind: "mock",
  backstop: { blnd: 1n, usdc: 1n, meetsMinimum: true, q4wPct: 500_000n }, reserves: [reserve(CIRCLE_USDC)], ledgerTime: NOW_SEC - 5n, ...over,
});
const aquarius = (over: object = {}) => ({
  address: AQUARIUS_POOL, reviewedOn: AQUARIUS_REVIEWED_ON, codeChanged: false, codePending: false, reserve0: units(1000), reserve1: units(8000),
  feeBps: 30, admin: `C${"A".repeat(55)}`, killed: false, emergencyMode: false, closeTime: NOW_SEC - 5n, offMarketBps: null, ...over,
});

const made = (draft: CardDraft): Pool => {
  const card = makeCard(draft, "bcdfghjk" as TurnSalt, 0) as unknown as Pool;
  expect(readAnswer({ outcome: "ANSWER", ask: "NOTHING", reason: null, blocks: [], unknown: [], buttons: [], searched: [], catchUp: null, closing: null, cards: [card] })).not.toBeNull();
  return card;
};

async function cards(over: { blend?: object; aquarius?: object; fail?: boolean } & Partial<PoolCardsInput> = {}): Promise<Pool[]> {
  const fails = async () => { throw new Error("down"); };
  const out = await poolCards({
    readers: {
      blend: (over.fail ? fails : async () => blend(over.blend)) as never,
      aquarius: (over.fail ? fails : async () => aquarius(over.aquarius)) as never,
    },
    question: "ours", pools: ["ours"], what: "ALL", lossAmount: null, move: null, now: NOW, swapsStatus: "DISABLED",
    ...(over.groupPart ? { groupPart: over.groupPart } : {}), ...(over.what ? { what: over.what } : {}),
  });
  if (!out.ok) throw new Error(out.code);
  return out.drafts.map(made);
}
const lending = async (over: Parameters<typeof cards>[0] = {}) => (await cards(over))[0]!;

const show = (card: Pool, live = false) => render(<PoolCard card={card} live={live} />).container;
const headline = (c: HTMLElement) => c.querySelector(".pool-status")!.textContent;
const radii = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>(".pool-body")].map((b) => Number(b.dataset.r));
const digits = (text: string) => text.replaceAll(",", "");
const group = (usdc: number | null, xlm: number | null = 0) =>
  ({ kind: "READ" as const, USDC: usdc === null ? null : units(usdc), XLM: xlm === null ? null : units(xlm) });

/** Every sentence of the card is on the page as written, or was read into a figure or a row by its exact words. */
function accountsFor(card: Pool, container: HTMLElement) {
  const text = container.textContent!;
  const read = readPool(card.body);
  const b = card.body;
  for (const line of [b.circleLine, ...b.warnings, ...b.wentWrongBefore, ...(b.yourPart ? [b.yourPart] : []), ...read.words]) expect(text).toContain(line);
  if (!card.title.startsWith("Aquarius")) expect(text).toContain(b.canGetOut);
  if (b.loss) for (const line of [b.loss.asked, ...b.loss.lines, b.loss.noFees, b.loss.toZero]) if (line) expect(text).toContain(line);
  for (const r of read.reserves) expect(digits(text)).toContain(r.free === null ? "not known" : String(r.free / 10_000_000n));
  if (b.address) expect(text).toContain(b.address);
  if (read.mock) expect(text).toContain(MOCK_WORDS);
  expect(text).toContain(card.closing);
  expect(text).toContain("Test money");
}

describe("the server's own cards", () => {
  it("are all read into figures, with nothing left as loose words", async () => {
    const [first, second] = await cards({ blend: { reserves: [reserve(XLM), reserve(CIRCLE_USDC)] } });
    expect(readPool(first!.body).words).toEqual([]);
    expect(readPool(first!.body).reserves.map((r) => r.coin)).toEqual(["USDC", "XLM"]);
    expect(readPool(second!.body).words).toEqual([]);
    expect(readPool(second!.body).pair).toEqual({ usdc: units(1000), xlm: units(8000) });
    for (const card of [first!, second!]) { accountsFor(card, show(card)); cleanup(); }
  });

  it("keep every sentence in the hard cases", async () => {
    const hard = [
      ...await cards({ groupPart: group(5000, 9000), blend: { reserves: [reserve(XLM, { freeAtoms: 0n }), reserve(CIRCLE_USDC, { utilisation7: 9_900_000n })] } }),
      ...await cards({ groupPart: { kind: "UNREAD" }, blend: { status: 2, stateWord: "on ice", backstop: null, admin: null, oracleKind: null } }),
      ...await cards({ what: "LOSS", aquarius: { emergencyMode: true, killed: true } }),
      ...await cards({ blend: { codeChanged: true, reserves: null }, aquarius: { codeChanged: true } }),
      ...await cards({ fail: true }),
      ...await cards({ blend: { reserves: [reserve(CIRCLE_USDC, { suppliedAtoms: null, freeAtoms: null, utilisation7: null })], status: null, stateWord: null } }),
    ];
    for (const card of hard) { accountsFor(card, show(card)); cleanup(); }
  });

  it("are what the stories show: every story sentence is one the card can read", () => {
    for (const card of Object.values(fixtures).filter((f): f is Pool => f.type === "POOL")) {
      made({ type: card.type, net: card.net, title: card.title, body: card.body, source: card.source } as CardDraft);
      const known = card === fixtures.poolLongWords ? ["How much XLM is free to take out now is not known."] : [];
      expect(readPool(card.body).words, card.ref).toEqual(known);
    }
  });
});

describe("can you take it out", () => {
  it("says yes only when the server said the cash is free", async () => {
    expect(headline(show(await lending()))).toBe("Yes, right now");
    cleanup();
    expect(headline(show(await lending({ groupPart: group(50) })))).toBe("Yes, right now");
    cleanup();
    expect(headline(show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, { freeAtoms: 10_000_000n })] } })))).toBe("Yes, right now");
  });

  it.each([
    ["nothing free", { blend: { reserves: [reserve(CIRCLE_USDC, { freeAtoms: 0n, utilisation7: 10_000_000n })] } }, "Not right now"],
    ["nothing put in", { blend: { reserves: [reserve(CIRCLE_USDC, { suppliedAtoms: 0n, freeAtoms: 0n, utilisation7: 0n })] } }, "Nothing in it now"],
    ["less than one coin free", { blend: { reserves: [reserve(CIRCLE_USDC, { freeAtoms: 9_999_999n })] } }, "Almost nothing is free"],
    ["less than one coin free in an old reading", { blend: { ledgerTime: NOW_SEC - 3600n, reserves: [reserve(CIRCLE_USDC, { freeAtoms: 1n })] } }, "Almost nothing was free"],
    ["less than the group's", { groupPart: group(950) }, "Not all of it now"],
    ["nearly all lent", { blend: { reserves: [reserve(CIRCLE_USDC, { utilisation7: 9_600_000n })] } }, "In doubt"],
    ["free cash not read", { blend: { reserves: [reserve(CIRCLE_USDC, { freeAtoms: null })] } }, "Not known"],
    ["no coin read", { blend: { reserves: null } }, "Not known"],
    ["whether it is open not read", { blend: { status: null, stateWord: null } }, "Not known"],
    ["being set up", { blend: { status: 6, stateWord: "being set up" } }, "Not known"],
    ["the reading failed", { fail: true }, "Not known"],
    ["the code changed", { blend: { codeChanged: true, reserves: null } }, "Sync cannot read it"],
    ["an old reading", { blend: { ledgerTime: NOW_SEC - 3600n } }, "Yes, at that reading"],
    ["a reading of unknown time", { blend: { ledgerTime: null } }, "Yes, at that reading"],
    ["the group's part not read", { groupPart: { kind: "UNREAD" as const } }, "Your part is not known"],
    ["one of the group's coins not read", { groupPart: group(null, 1), blend: { reserves: [reserve(XLM), reserve(CIRCLE_USDC)] } }, "Your part is not known"],
    ["none of the group's here", { groupPart: group(0) }, "Cash is free now"],
  ])("does not say a plain yes with %s", async (_name, over, words) => {
    const card = await lending(over);
    const container = show(card);
    expect(headline(container)).toBe(words);
    expect(container.textContent).not.toContain("Yes, right now");
    expect(container.textContent).toContain(card.body.canGetOut);
  });

  it("is drawn amber with a dashed ring and no free body when nothing is free", async () => {
    const container = show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, { freeAtoms: 0n, utilisation7: 10_000_000n })] } }));
    expect(container.querySelector(".pool-card.is-amber")).not.toBeNull();
    expect(container.querySelector(".pool-empty")).not.toBeNull();
    expect(radii(container)).toEqual([WHOLE_R]);
  });

  it("is not asked of the exchange pool, which says what it does itself", async () => {
    const [, swap] = await cards({ aquarius: { emergencyMode: true } });
    const container = show(swap!);
    expect(container.textContent).not.toContain("Can you take it out?");
    expect(headline(container)).toBe("The pool itself takes swaps now.");
    expect(container.querySelector(".pool-card.is-amber")).not.toBeNull();
    expect(container.textContent).toContain("Emergency mode is on");
  });
});

describe("sizes", () => {
  it("make a circle's area its share of what was supplied, or draw none", () => {
    expect(radiusOfShare(1)).toBe(WHOLE_R);
    expect(radiusOfShare(0.25)).toBe(WHOLE_R / 2);
    expect(radiusOfShare((SMALLEST_R / WHOLE_R) ** 2 * 0.99)).toBeNull();
    for (const share of [null, 0, -0.1, 1.01, Number.NaN]) expect(radiusOfShare(share)).toBeNull();
  });

  it("follow that rule for the two bodies", async () => {
    const [free, lent] = radii(show(await lending()));
    expect((free! / WHOLE_R) ** 2).toBeCloseTo(0.9, 3);
    expect((lent! / WHOLE_R) ** 2).toBeCloseTo(0.1, 3);
  });

  it("draw no shape for a share too small to be true, and still say it", async () => {
    const container = show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, { utilisation7: 1_000n })] } }));
    expect(radii(container)).toHaveLength(1);
    expect(container.textContent).toContain("0.01%");
  });

  it("draw nothing sized when more is free than was supplied, or nothing was", async () => {
    for (const over of [{ suppliedAtoms: units(1), freeAtoms: units(2), utilisation7: 0n }, { suppliedAtoms: 0n, freeAtoms: 0n, utilisation7: 0n }]) {
      expect(radii(show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, over)] } })))).toEqual([]);
      cleanup();
    }
  });

  it("leave no empty stage when there is nothing to draw", async () => {
    const container = show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, { suppliedAtoms: null, freeAtoms: null, utilisation7: null })] } }));
    expect(container.querySelector(".pool-stage")).toBeNull();
    expect(container.textContent).toContain("Not known");
  });

  it("are alike for two different coins, whatever their amounts", async () => {
    const [, swap] = await cards({ aquarius: { reserve0: 1n, reserve1: units(9_000_000) } });
    const [a, b] = radii(show(swap!));
    expect(a).toBe(b);
  });
});

describe("what else is on the card", () => {
  it("groups large figures without rounding them", async () => {
    const container = show(await lending({ blend: { reserves: [reserve(CIRCLE_USDC, { suppliedAtoms: 987654321091234567n, freeAtoms: 987654321000000001n, utilisation7: 1n })] } }));
    expect(container.textContent).toContain("98,765,432,100.0000001");
    expect(container.textContent).toContain("98,765,432,109.1234567");
  });

  it("says each row, the mock feed and the rate note once, under the names promised", async () => {
    const container = show(await lending());
    const terms = [...container.querySelectorAll("dt")].map((t) => t.textContent);
    expect(terms).toEqual(["Rate a year", "Cushion", "Admin"]);
    for (const once of [MOCK_WORDS, RATE_NOTE, "Sync can't see who holds it", "waiting to leave", "Checked does not mean safe"]) {
      expect(container.textContent!.split(once)).toHaveLength(2);
    }
    expect(container.textContent).not.toContain("One key");
    expect(container.textContent).not.toContain("Prices here are set by hand");
  });

  it("says Not known for a rate that was not shown, never 0", async () => {
    const container = show(await lending({ blend: { backstop: null } }));
    const rows = [...container.querySelectorAll(".pool-rows > div")].map((r) => r.textContent);
    expect(rows).toContain("Rate a yearNot known");
    expect(rows).toContain("CushionNot known");
  });

  it("shows a sentence it does not know as words, and draws nothing from it", () => {
    const card: Pool = { ...fixtures.poolReviewed, body: { ...fixtures.poolReviewed.body, howMuch: ["USDC: about 5 supplied, mostly free."], canGetOut: "Probably free." } };
    const container = show(card);
    expect(radii(container)).toEqual([]);
    expect(headline(container)).toBe("Not known");
    expect(container.textContent).toContain("USDC: about 5 supplied, mostly free.");
    expect(container.textContent).toContain("Probably free.");
  });

  it("borrows no figure for a pool with no record, even one sent with it", () => {
    const card: Pool = { ...fixtures.poolUnknown, body: { ...fixtures.poolReviewed.body, circle: "UNKNOWN", circleLine: "I have no record of this.", canGetOut: "Sync read nothing about it.", address: `C${"D".repeat(55)}` } };
    const container = show(card);
    expect(container.querySelector(".pool-picture, dl")).toBeNull();
    expect(container.textContent).not.toMatch(/28,?000|0\.0029|Yes,/);
    expect(container.textContent).toContain(card.body.address);
  });

  it("moves at most one body, and only on the newest card", () => {
    for (const card of Object.values(fixtures).filter((f): f is Pool => f.type === "POOL")) {
      expect(show(card, true).querySelectorAll(".orb-live").length).toBeLessThanOrEqual(1);
      cleanup();
    }
    expect(show(fixtures.poolReviewed, true).querySelectorAll(".orb-live")).toHaveLength(1);
    cleanup();
    expect(show(fixtures.poolReviewed).querySelectorAll(".orb-live")).toHaveLength(0);
  });
});
