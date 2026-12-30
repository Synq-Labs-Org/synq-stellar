import { describe, expect, it } from "vitest";
import type { BillDto, BillPartDto, LinkTerms } from "@sync-stellar/schemas";
import { encodeLinkTerms } from "@sync-stellar/schemas";
import { atomsFrom, billBody, billCard, draftOf, paidTwice, partStatus, type Candidate } from "../src/lib/splits.ts";
import { checkPayLinkTx, takePayLink, verifyPayLink } from "../src/lib/pay-link.ts";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";

const ONE = 10_000_000n;
const XLM = ASSET_IDS.XLM;
const c = (key: string, kind: Candidate["kind"], typed = "", picked = true): Candidate => ({ key, kind, name: key, picked, typed });
const people = [c("you", "you"), c("ben", "person"), c("leo", "person"), c("Noor", "outside")];

describe("sharing out a bill", () => {
  it("splits equally and gives what does not divide to the payer", () => {
    const d = draftOf(96n * ONE, "equal", people);
    expect([d.shares.get("ben"), d.shares.get("you"), d.left, d.ready]).toEqual([24n * ONE, 24n * ONE, 0n, true]);
    const odd = draftOf(10n, "equal", [c("you", "you"), c("ben", "person"), c("leo", "person")]);
    expect([odd.shares.get("ben"), odd.shares.get("leo"), odd.shares.get("you")]).toEqual([3n, 3n, 4n]);
    const without = draftOf(11n, "equal", [c("you", "you", "", false), c("ben", "person"), c("leo", "person")]);
    expect([without.shares.get("ben"), without.shares.get("you"), without.ready]).toEqual([5n, 1n, true]);
  });

  it("asks for own amounts to add up exactly", () => {
    const rows = [c("you", "you", "8"), c("ben", "person", "40"), c("leo", "person", "40")];
    expect(draftOf(96n * ONE, "own", rows)).toMatchObject({ left: 8n * ONE, ready: false });
    rows[0]!.typed = "16";
    expect(draftOf(96n * ONE, "own", rows)).toMatchObject({ left: 0n, ready: true });
    rows[1]!.typed = "abc";
    expect(draftOf(96n * ONE, "own", rows).ready).toBe(false);
    expect(atomsFrom("0")).toBeNull();
    expect(atomsFrom(" 2.5 ")).toBe(25_000_000n);
  });

  it("sends only the others' parts, and the payer's is exactly the rest", () => {
    const rows = [c("you", "you", "", false), c("ben", "person"), c("Noor", "outside")];
    const body = billBody({ context: { kind: "group", groupId: "g" }, assetId: "a", total: 11n, title: " Dinner ", candidates: rows, draft: draftOf(11n, "equal", rows) });
    expect(body).toMatchObject({ ownAtoms: "1", title: "Dinner", parts: [{ personId: "ben", amountAtoms: "5" }, { label: "Noor", amountAtoms: "5" }] });
  });
});

const part = (over: Partial<BillPartDto>): BillPartDto => ({
  id: "p", personId: "ben", label: null, amountAtoms: String(24n * ONE), state: "waiting", requestId: "r", mine: false, sealed: null,
  linkExpiresAt: null, remindedAt: null, paidAt: null, txHash: null, ...over,
} as BillPartDto);
const bill = (parts: BillPartDto[]): BillDto => ({
  id: "b", creatorId: "maya", private: false, title: "Dinner", assetId: "a", totalAtoms: String(96n * ONE), ownAtoms: String(24n * ONE),
  createdAt: "2026-12-30T10:00:00.000Z", parts,
} as BillDto);
const name = (id: string) => ({ maya: "Maya", ben: "Ben", leo: "Leo" })[id] ?? id;

describe("reading a bill", () => {
  const parts = [part({ state: "paid", paidAt: "2026-12-30T12:00:00.000Z" }), part({ id: "q", personId: "leo" }), part({ id: "n", personId: null, label: "Noor" })];
  const soon = Date.parse("2026-12-30T13:00:00.000Z");

  it("tells the payer what came back and what each row can do", () => {
    const card = billCard(bill(parts), "maya", name, soon);
    expect(card.headline).toBe("24 of 72 back to you");
    expect(card.who).toBe("You paid. 4 split it.");
    expect(card.rows.map((r) => [r.name, r.action, r.paid])).toEqual([["Ben", null, true], ["Leo", null, false], ["Noor", "link", false]]);
    expect(billCard(bill(parts), "maya", name, soon + 86400_000).rows[1]!.action).toBe("remind");
  });

  it("tells a sharer their own part and nothing to press for others", () => {
    const card = billCard(bill([part({ mine: true }), part({ id: "q", personId: "leo", state: "paid" })]), "ben", name, soon);
    expect([card.headline, card.count, card.rows.length, card.mine?.canPay]).toEqual(["Your part: 24", "1 of 2 paid", 0, true]);
    expect(card.who.startsWith("Maya paid.")).toBe(true);
  });
});

describe("a private part paid twice", () => {
  it("is said to both, and the payer how to ask for one back", () => {
    const twice = part({ state: "attention", sealed: "x".repeat(60), amountAtoms: null, requestId: null });
    expect(partStatus(twice, 0)).toBe("Paid twice");
    expect(paidTwice(twice, "maya", "maya", name)).toContain("Ben paid this twice");
    expect(paidTwice(twice, "maya", "ben", name)).toContain("ask privately for the same amount");
    expect(paidTwice(part({ state: "paid", sealed: "x".repeat(60) }), "maya", "ben", name)).toBeNull();
  });
});

const terms: LinkTerms = {
  version: 1, networkId: TESTNET_NETWORK_ID, partId: "b0000000-0000-4000-8000-000000000000", assetId: XLM, amountAtoms: String(24n * ONE),
  to: `C${"A".repeat(55)}`, reference: "1".repeat(64), title: "Dinner", askedBy: { name: "Maya", username: null }, expiresAt: "2027-01-06T00:00:00.000Z",
};
const digestOf = async (text: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");

describe("a pay link", () => {
  it("is taken out of the address bar at once", () => {
    let replaced = "";
    const hist = { replaceState: (_a: unknown, _b: unknown, url?: string | URL | null) => { replaced = String(url); } };
    const held = takePayLink({ hash: `#/pay/${"t".repeat(43)}.${"a".repeat(64)}`, pathname: "/", search: "" }, hist);
    expect([held?.token, replaced]).toEqual(["t".repeat(43), "/#/pay"]);
    expect(takePayLink({ hash: "#/pay/short.bad", pathname: "/", search: "" }, hist)).toBeNull();
  });

  it("refuses words other than those the link was made with", async () => {
    const text = encodeLinkTerms(terms);
    const digest = await digestOf(text);
    expect((await verifyPayLink(text, digest)).terms).toMatchObject({ to: terms.to });
    for (const changed of [{ to: `C${"B".repeat(55)}` }, { amountAtoms: "1" }, { title: "Rent" }]) {
      expect((await verifyPayLink(encodeLinkTerms({ ...terms, ...changed }), digest)).terms).toBeNull();
    }
    const other = encodeLinkTerms({ ...terms, networkId: "2".repeat(64) });
    expect((await verifyPayLink(other, await digestOf(other))).terms).toBeNull();
  });

  it("asks no wallet to sign a payment to another address", async () => {
    const from = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    const check = await checkPayLinkTx({ xdr: "AAAA", txHash: "3".repeat(64), validUntil: "2027-01-07T00:00:00.000Z" }, terms, from, Date.parse("2027-01-05T23:59:00.000Z"));
    expect(check.details).toBeNull();
    expect(check.problems.length).toBeGreaterThan(0);
  });
});
