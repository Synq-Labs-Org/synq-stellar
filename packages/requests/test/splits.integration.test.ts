import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeContact } from "../../conversation/src/index.ts";
import { decodeLinkTerms, splitEqually, type NewBillBody } from "../../schemas/src/index.ts";
import {
  createPayLinks, createSplits, listNotices, type PayLinkChain, type SeenTransfer,
} from "../src/index.ts";
import {
  befriend, CHOICES, createDatabase, hex, NETWORK, person, service, USDC, XLM,
} from "./fixtures.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); });

const WALLET = `G${"A".repeat(55)}`;
/** A well-formed contract address for a person, for the link's words. */
const addressOf = (id: string) => `C${createHash("sha256").update(id).digest("hex").slice(0, 55).toUpperCase().replace(/[0-9]/g, (d) => "GHIJKLMNOP"[Number(d)]!)}`;
const token = () => randomBytes(32).toString("base64url");
const code = (promise: Promise<unknown>) => promise.then(() => "OK", (e: { code?: string }) => e.code ?? String(e));

/** A ledger and a transaction builder that hold what the test tells them. */
function fakeChain(clock: { at: number }) {
  const built = new Map<string, { from: string; to: string; assetId: string; atoms: string; validUntil: string; xdr: string }>();
  const landed = new Map<string, SeenTransfer[] | "FAILED">();
  const sent: string[] = [];
  let down = false;
  const chain: PayLinkChain = {
    async lookup(txHash, validUntil) {
      if (down) throw new Error("no answer");
      const found = landed.get(txHash);
      if (found === "FAILED") return { state: "FAILED" };
      if (found) return { state: "CONFIRMED", transfers: found };
      return { state: "NOT_FOUND", closed: clock.at > Date.parse(validUntil) + 10_000 };
    },
    async build(terms) {
      const txHash = hex();
      built.set(txHash, { ...terms, xdr: `xdr:${txHash}` });
      return { xdr: `xdr:${txHash}`, txHash };
    },
    isPrepared: (_network, signed, txHash) => signed === `signed:xdr:${txHash}`,
    async send(signed) { sent.push(signed); },
  };
  return {
    chain, built, sent,
    down(value: boolean) { down = value; },
    /** The ledger shows the prepared transaction, as built unless told otherwise. */
    land(txHash: string, over: Partial<SeenTransfer> = {}) {
      const b = built.get(txHash)!;
      landed.set(txHash, [{
        networkId: NETWORK, txHash, opIndex: 0, ledger: 7, closedAt: new Date(clock.at).toISOString(), from: b.from, to: b.to,
        assetId: b.assetId, atoms: b.atoms, ...over,
      }]);
    },
    fail(txHash: string) { landed.set(txHash, "FAILED"); },
  };
}

function world(options: { guest?: boolean; privateAsks?: boolean; receives?: (userId: string) => string | null } = {}) {
  const s = service(db.pool);
  const clock = { at: Date.now() };
  const ledger = fakeChain(clock);
  const bills = createSplits({ pool: db.pool, networkId: NETWORK, requests: s.requests, flags: { requests: true, privateAsks: options.privateAsks ?? true, guest: options.guest ?? true } });
  const links = createPayLinks({
    pool: db.pool, networkId: NETWORK, chain: ledger.chain, now: () => clock.at, flags: { requests: true, guest: options.guest ?? true },
    directory: {
      receiving: async (userId) => {
        const address = options.receives ? options.receives(userId) : addressOf(userId);
        return address ? { kind: "CONTRACT_C", address, bindingVersion: 1 } : null;
      },
    },
  });
  return { ...s, bills, links, clock, ledger };
}

/** A payer and two contacts of theirs who are not each other's, all in one group. */
async function table(extra = 0) {
  const ids: string[] = [];
  for (let i = 0; i < 3 + extra; i++) ids.push(await person(db.pool));
  const [ann, ben, cat] = ids as [string, string, string];
  const chat = await befriend(db.pool, ann, ben);
  await befriend(db.pool, ann, cat);
  const group = randomUUID();
  await db.pool.query("INSERT INTO groups (id, chain_group_id, name, created_by) VALUES ($1,$2,'Flat',$3)", [group, hex(), ann]);
  for (const id of ids) await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [group, id]);
  return { ann, ben, cat, chat, group, others: ids.slice(3) };
}

const dinner = (context: Extract<NewBillBody, { private: false }>["context"], parts: ({ personId: string } | { label: string })[], total = 100n): NewBillBody => {
  const { each, own } = splitEqually(total, parts.length, true);
  return {
    private: false, context, assetId: XLM.id, totalAtoms: total.toString(), ownAtoms: own.toString(), title: "Dinner",
    parts: parts.map((p) => ({ ...p, amountAtoms: each.toString() })),
  };
};
const sealedFor = (context: Extract<NewBillBody, { private: true }>["context"], ...people: string[]): NewBillBody => ({
  private: true, context, parts: people.map((personId) => ({ id: randomUUID(), personId, sealed: "A".repeat(120) })),
});
const part = (bill: { parts: { id: string; personId: string | null; label: string | null }[] }, who: string) =>
  bill.parts.find((p) => p.personId === who || p.label === who)!.id;

describe("splitting", () => {
  it("adds up exactly, the payer taking what does not divide", () => {
    for (let total = 1n; total < 60n; total++) {
      for (let others = 1; others <= 7; others++) {
        for (const shares of [true, false]) {
          const { each, own } = splitEqually(total, others, shares);
          expect(each * BigInt(others) + own).toBe(total);
          expect(own >= 0n && own < (shares ? each + BigInt(others) + 1n : BigInt(others))).toBe(true);
        }
      }
    }
  });
});

describe("a public bill", () => {
  it("asks each member with a request of their own, and shows who has paid from the ledger alone", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { personId: t.cat }]));
    expect(made).toMatchObject({ direction: "OWED_TO_ME", totalAtoms: "100", ownAtoms: "34", groupId: t.group });
    expect(made.parts.map((p) => [p.amountAtoms, p.state])).toEqual([["33", "waiting"], ["33", "waiting"]]);

    const bens = made.parts.find((p) => p.personId === t.ben)!;
    const { intentId } = await w.requests.pay(t.ben, bens.requestId!, CHOICES);
    expect((await w.bills.get(t.ann, made.id)).parts.find((p) => p.id === bens.id)!.state).toBe("paying");
    w.engine.confirm(intentId);
    await w.requests.refresh(t.ben, bens.requestId!);
    await w.requests.refresh(t.ben, bens.requestId!);
    expect((await w.bills.get(t.ann, made.id)).parts.map((p) => p.state).sort()).toEqual(["paid", "waiting"]);
    expect((await db.pool.query("SELECT 1 FROM transfer_receipts WHERE payer = $1", [t.ben])).rowCount).toBe(1);
    // Paying again is refused, and a paid part cannot be written off or taken back.
    expect(await code(w.requests.pay(t.ben, bens.requestId!, CHOICES))).toBe("REQUEST_NOT_OPEN");
    expect(await code(w.bills.paidOutside(t.ann, bens.id))).toBe("REQUEST_NOT_OPEN");
    expect(await code(w.bills.cancel(t.ann, bens.id))).toBe("REQUEST_NOT_OPEN");
  });

  it("shows the group who has paid and no more, each their own part, and strangers nothing", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { personId: t.cat }]));
    await w.bills.decline(t.cat, part(made, t.cat));
    const bens = await w.bills.get(t.ben, made.id);
    expect(bens.direction).toBe("I_OWE");
    expect(bens.parts.find((p) => p.personId === t.cat)).toMatchObject({ state: "cancelled", requestId: null, txHash: null, sealed: null, remindedAt: null });
    expect((await w.bills.list(t.ben, { groupId: t.group })).bills.map((b) => b.id)).toEqual([made.id]);
    const stranger = await person(db.pool);
    expect(await code(w.bills.get(stranger, made.id))).toBe("RESOURCE_NOT_FOUND");
    expect((await w.bills.list(stranger, { groupId: t.group })).bills).toEqual([]);
    // Only the person owed marks or takes back, and only the person asked says no.
    for (const call of [() => w.bills.paidOutside(t.ben, part(made, t.ben)), () => w.bills.cancel(t.cat, part(made, t.ben)), () => w.bills.remind(t.ben, part(made, t.ben)), () => w.bills.decline(t.ann, part(made, t.ben)), () => w.bills.decline(t.cat, part(made, t.ben))]) {
      expect(await code(call())).toBe("RESOURCE_NOT_FOUND");
    }
  });

  it("is made whole or not at all, and once for one key", async () => {
    const w = world();
    const t = await table();
    const outsider = await person(db.pool);
    const before = (await db.pool.query("SELECT count(*) FROM payment_requests")).rows[0];
    // The second is not a contact: nobody is asked.
    const stranger = await person(db.pool);
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [t.group, stranger]);
    expect(await code(w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { personId: stranger }])))).toBe("CANNOT_REQUEST");
    expect((await db.pool.query("SELECT count(*) FROM payment_requests")).rows[0]).toEqual(before);
    expect(await code(w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: outsider }])))).toBe("CANNOT_REQUEST");
    expect(await code(w.bills.create(outsider, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ label: "Sam" }])))).toBe("GROUP_NOT_FOUND");
    expect(await code(w.bills.create(t.ann, randomUUID(), dinner({ kind: "direct", personId: t.ben }, [{ personId: t.cat }])))).toBe("REQUEST_INVALID");
    expect(await code(w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { personId: t.ben }])))).toBe("REQUEST_INVALID");
    expect(await code(w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ann }])))).toBe("REQUEST_INVALID");
    const off = dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }]) as Extract<NewBillBody, { private: false }>;
    expect(await code(w.bills.create(t.ann, randomUUID(), { ...off, ownAtoms: String(BigInt(off.ownAtoms) + 1n) }))).toBe("REQUEST_INVALID");

    const key = randomUUID();
    const body = dinner({ kind: "direct", personId: t.ben }, [{ personId: t.ben }, { label: "Sam" }]);
    const [first, second] = await Promise.all([w.bills.create(t.ann, key, body), w.bills.create(t.ann, key, body)]);
    expect(second.id).toBe(first.id);
    expect((await db.pool.query("SELECT 1 FROM payment_requests WHERE requester = $1", [t.ann])).rowCount).toBe(1);
    expect(await code(w.bills.create(t.ann, key, { ...body, title: "Lunch" } as NewBillBody))).toBe("IDEMPOTENCY_CONFLICT");
    expect((await w.bills.list(t.ben, { chatId: t.chat })).bills.map((b) => b.id)).toEqual([first.id]);
    expect(await code(w.bills.list(t.cat, { chatId: t.chat }))).toBe("RESOURCE_NOT_FOUND");
  });

  it("asks a euro group for no dollars, before it is set up and after, whatever a screen offered", async () => {
    const w = world();
    const t = await table();
    const inGroup = dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }]) as Extract<NewBillBody, { private: false }>;
    const dollars = { ...inGroup, assetId: USDC.id };
    await db.pool.query("UPDATE groups SET intended_holds = 'EURC_ONLY' WHERE id = $1", [t.group]);
    const count = async () => (await db.pool.query("SELECT count(*)::int AS n FROM bill_splits WHERE group_id = $1", [t.group])).rows[0]!.n;
    await expect(w.bills.create(t.ann, randomUUID(), dollars)).rejects.toMatchObject({ code: "REQUEST_INVALID", detail: { field: "EuroGroup" } });
    expect(await count()).toBe(0);
    // XLM can still be split there, and dollars in any other group or chat.
    await w.bills.create(t.ann, randomUUID(), inGroup);
    await w.bills.create(t.ann, randomUUID(), { ...dollars, context: { kind: "direct", personId: t.ben } });
    await db.pool.query("UPDATE groups SET intended_holds = 'MIXED' WHERE id = $1", [t.group]);
    await w.bills.create(t.ann, randomUUID(), dollars);
    expect(await count()).toBe(2);
  });

  it("may be marked paid elsewhere or taken back, but never while an approval is out", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { personId: t.cat }, { label: "Sam" }]));
    const bens = made.parts.find((p) => p.personId === t.ben)!;
    const { intentId } = await w.requests.pay(t.ben, bens.requestId!, CHOICES);
    w.engine.set(intentId, "SIGNED");
    expect(await code(w.bills.paidOutside(t.ann, bens.id))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.cancel(t.ann, bens.id))).toBe("REQUEST_PAYING");

    const outside = await w.bills.paidOutside(t.ann, part(made, t.cat));
    expect(outside.parts.find((p) => p.personId === t.cat)!.state).toBe("paid_outside");
    expect(await code(w.requests.pay(t.cat, made.parts.find((p) => p.personId === t.cat)!.requestId!, CHOICES))).toBe("REQUEST_NOT_OPEN");
    expect((await w.bills.paidOutside(t.ann, part(made, t.cat))).parts.find((p) => p.personId === t.cat)!.state).toBe("paid_outside");
    expect((await w.bills.cancel(t.ann, part(made, "Sam"))).parts.find((p) => p.label === "Sam")!.state).toBe("cancelled");
  });

  it("reminds at most once a day and three times, showing the notice again", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }]));
    const id = part(made, t.ben);
    const later = () => db.pool.query("UPDATE bill_parts SET reminded_at = reminded_at - interval '25 hours' WHERE id = $1", [id]);
    // Not within a day of asking.
    expect(await code(w.bills.remind(t.ann, id))).toBe("REQUEST_LIMIT");
    await db.pool.query("UPDATE bill_parts SET reminded_at = now() - interval '25 hours' WHERE id = $1", [id]);
    await db.pool.query("UPDATE payment_notices SET read_at = now() WHERE user_id = $1", [t.ben]);
    for (let i = 0; i < 3; i++) {
      await w.bills.remind(t.ann, id);
      expect(await code(w.bills.remind(t.ann, id))).toBe("REQUEST_LIMIT");
      await later();
    }
    expect(await code(w.bills.remind(t.ann, id))).toBe("REQUEST_LIMIT");
    const notices = (await listNotices(db.pool, t.ben)).notices;
    expect(notices.filter((n) => n.kind === "RECEIVED")).toHaveLength(1);
  });
});

describe("a private bill", () => {
  it("keeps no amount or words, shows each person their own part, and is paid only on the word of who is owed", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), sealedFor({ kind: "group", groupId: t.group }, t.ben, t.cat));
    expect(made).toMatchObject({ private: true, assetId: null, totalAtoms: null, ownAtoms: null, title: null });
    const stored = await db.pool.query("SELECT asset_id, total, own_atoms, title FROM bill_splits WHERE id = $1", [made.id]);
    expect(Object.values(stored.rows[0])).toEqual([null, null, null, null]);
    expect((await w.bills.get(t.ben, made.id)).parts.map((p) => p.personId)).toEqual([t.ben]);
    const outsider = await person(db.pool);
    await db.pool.query("INSERT INTO memberships (group_id, user_id, role, status) VALUES ($1,$2,'MEMBER','ACTIVE')", [t.group, outsider]);
    expect(await code(w.bills.get(outsider, made.id))).toBe("RESOURCE_NOT_FOUND");

    const id = part(made, t.ben);
    const [first, second] = [randomUUID(), randomUUID()];
    expect((await w.bills.claim(t.ben, id, first)).parts[0]!.state).toBe("paying");
    await w.bills.claim(t.ben, id, first);
    // A second device waits, and neither side can end it while the money may be moving.
    expect(await code(w.bills.claim(t.ben, id, second))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.decline(t.ben, id))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.cancel(t.ann, id))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.paidOutside(t.ann, id))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.sent(t.ben, id, second))).toBe("REQUEST_NOT_OPEN");
    expect((await w.bills.sent(t.ben, id, first)).parts[0]!.state).toBe("sent");
    // The payer's word pays nothing.
    expect((await w.bills.get(t.ann, made.id)).parts.find((p) => p.id === id)!.state).toBe("sent");
    expect(await code(w.bills.received(t.ben, id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(w.bills.cancel(t.ann, id))).toBe("REQUEST_PAYING");
    expect((await w.bills.received(t.ann, id)).parts.find((p) => p.id === id)!.state).toBe("paid");
    expect(await code(w.bills.claim(t.ben, id, first))).toBe("REQUEST_NOT_OPEN");
    // The money is there twice: both see it, and only the person owed can say so.
    expect(await code(w.bills.received(t.ben, id, true))).toBe("RESOURCE_NOT_FOUND");
    await w.bills.received(t.ann, id, true);
    for (const who of [t.ann, t.ben]) expect((await w.bills.get(who, made.id)).parts.find((p) => p.id === id)!.state).toBe("attention");
  });

  it("frees a hold that ran out, and marks money arriving after it was written off", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), sealedFor({ kind: "direct", personId: t.ben }, t.ben));
    const id = part(made, t.ben);
    await w.bills.claim(t.ben, id, randomUUID());
    await db.pool.query("UPDATE bill_parts SET claim_until = now() - interval '1 second' WHERE id = $1", [id]);
    expect((await w.bills.get(t.ben, made.id)).parts[0]!.state).toBe("waiting");
    await w.bills.paidOutside(t.ann, id);
    expect((await w.bills.received(t.ann, id)).parts[0]!.state).toBe("attention");
  });

  it("ends with the contact, and is not offered where private payments are off", async () => {
    const w = world();
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), sealedFor({ kind: "direct", personId: t.ben }, t.ben));
    await removeContact(db.pool, t.ben, t.ann);
    expect((await w.bills.get(t.ann, made.id)).parts[0]!.state).toBe("cancelled");
    expect(await code(w.bills.claim(t.ben, part(made, t.ben), randomUUID()))).toBe("REQUEST_NOT_PAYABLE");
    const off = world({ privateAsks: false });
    const u = await table();
    expect(await code(off.bills.create(u.ann, randomUUID(), sealedFor({ kind: "direct", personId: u.ben }, u.ben)))).toBe("REQUESTS_DISABLED");
  });
});

describe("a pay link", () => {
  async function linked(options: Parameters<typeof world>[0] = {}) {
    const w = world(options);
    const t = await table();
    const made = await w.bills.create(t.ann, randomUUID(), dinner({ kind: "group", groupId: t.group }, [{ personId: t.ben }, { label: "Sam" }]));
    const id = part(made, "Sam");
    const link = await w.links.create(t.ann, id);
    const state = async () => (await w.bills.get(t.ann, made.id)).parts.find((p) => p.id === id)!;
    return { w, t, made, id, link, state };
  }
  const pay = async (w: ReturnType<typeof world>, linkToken: string, from = WALLET, key = token()) => {
    const prepared = await w.links.prepare(linkToken, { from, attemptKey: key }, "1.2.3.4");
    return { key, ...prepared };
  };

  it("says it is off where guest checkout is switched off, and tells a chat not to offer links", async () => {
    const { w, t, link } = await linked();
    const off = world({ guest: false });
    expect((await off.links.view(link.token)).status).toBe("OFF");
    expect((await off.bills.list(t.ann, { groupId: t.group })).can).toEqual({ split: true, link: false, ask: true, pay: false });
    expect((await w.links.view(link.token)).status).toBe("OPEN");
  });

  it("shows only who asks, how much and what for, and stores no token", async () => {
    const { w, t, made, link } = await linked();
    const view = await w.links.view(link.token);
    expect(view).toMatchObject({ status: "OPEN", receipt: null, heldUntil: null });
    const terms = decodeLinkTerms(view.terms);
    expect(Object.keys(terms).sort()).toEqual(["amountAtoms", "askedBy", "assetId", "expiresAt", "networkId", "partId", "reference", "title", "to", "version"]);
    expect(terms).toMatchObject({ to: addressOf(t.ann), amountAtoms: "33", title: "Dinner" });
    for (const other of [t.ben, t.group, made.id]) expect(view.terms).not.toContain(other);
    const rows = JSON.stringify((await db.pool.query("SELECT * FROM bill_links")).rows);
    expect(rows).not.toContain(link.token);
    expect(await code(w.links.view(token()))).toBe("RESOURCE_NOT_FOUND");
  });

  it("is made only by the person owed, only for a part outside Sync", async () => {
    const { w, t, made } = await linked();
    expect(await code(w.links.create(t.ben, part(made, "Sam")))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(w.links.create(t.ann, part(made, t.ben)))).toBe("REQUEST_INVALID");
    expect(await code(w.links.revoke(t.ben, part(made, "Sam")))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(world({ guest: false }).links.create(t.ann, part(made, "Sam")))).toBe("CHECKOUT_DISABLED");
    expect(await code(world({ receives: () => null }).links.create(t.ann, part(made, "Sam")))).toBe("RECIPIENT_NOT_ACTIVATED");
  });

  it("is paid once, from the ledger, and never sends what was not prepared", async () => {
    const { w, link, state } = await linked();
    const a = await pay(w, link.token);
    expect(w.ledger.built.get(a.txHash)).toMatchObject({ atoms: "33", assetId: XLM.id, from: WALLET });
    // The same browser gets the same transaction; anybody else waits.
    expect((await pay(w, link.token, WALLET, a.key)).txHash).toBe(a.txHash);
    expect(await code(pay(w, link.token))).toBe("REQUEST_PAYING");
    expect((await w.links.view(link.token)).status).toBe("HELD");
    expect(await code(w.links.submit(link.token, { attemptKey: a.key, signedXdr: "signed:xdr:other" }))).toBe("GUEST_TRANSACTION_CHANGED");
    expect(await code(w.links.submit(link.token, { attemptKey: token(), signedXdr: `signed:${a.xdr}` }))).toBe("RESOURCE_NOT_FOUND");
    expect(w.ledger.sent).toEqual([]);
    expect((await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` })).state).toBe("WAITING");
    expect(w.ledger.sent).toHaveLength(1);
    w.ledger.land(a.txHash);
    expect((await w.links.status(link.token, a.key)).state).toBe("PAID");
    // Sent again, it is looked for, found, and not sent.
    expect((await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` })).state).toBe("PAID");
    await w.links.sweep();
    expect(w.ledger.sent).toHaveLength(1);
    expect((await state()).state).toBe("paid");
    expect((await state()).txHash).toBe(a.txHash);
    expect((await w.links.view(link.token))).toMatchObject({ status: "PAID", receipt: { txHash: a.txHash } });
    expect(await code(pay(w, link.token))).toBe("REQUEST_NOT_PAYABLE");
    expect((await db.pool.query("SELECT 1 FROM bill_payments WHERE tx_hash = $1", [a.txHash])).rowCount).toBe(1);
  });

  it.each([
    ["amount", { atoms: "32" }], ["asset", { assetId: "other" }], ["recipient", { to: `C${"B".repeat(55)}` }],
  ])("does not call a part paid by a wrong %s", async (_what, over) => {
    const { w, link, state } = await linked();
    const a = await pay(w, link.token);
    await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` });
    w.ledger.land(a.txHash, over);
    expect((await w.links.status(link.token, a.key)).state).toBe("NEEDS_A_LOOK");
    expect((await state()).state).toBe("attention");
    expect((await w.links.view(link.token)).status).toBe("CLOSED");
  });

  it("runs out, and only the ledger's answer frees the part", async () => {
    const { w, link, state } = await linked();
    const a = await pay(w, link.token);
    await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` });
    w.clock.at += 300_000;
    w.ledger.down(true);
    // Unread, it may still have landed: the part stays held.
    expect(await code(pay(w, link.token))).toBe("REQUEST_PAYING");
    w.ledger.down(false);
    expect((await w.links.status(link.token, a.key)).state).toBe("EXPIRED");
    expect((await state()).state).toBe("waiting");
    const b = await pay(w, link.token);
    expect(b.txHash).not.toBe(a.txHash);
    // The old one is not sent after its time.
    const before = w.ledger.sent.length;
    await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` });
    expect(w.ledger.sent.length).toBe(before);
    // A link past its own end takes nothing new.
    w.clock.at += 8 * 86400_000;
    expect((await w.links.view(link.token)).status).toBe("EXPIRED");
    expect(await code(pay(w, link.token))).toBe("REQUEST_NOT_PAYABLE");
  });

  it("limits how often one caller may hold a part without paying", async () => {
    const { w, link } = await linked();
    for (let i = 0; i < 2; i++) {
      await pay(w, link.token);
      w.clock.at += 150_000;
    }
    expect(await code(pay(w, link.token))).toBe("HOLD_LIMIT");
    w.clock.at += 700_000;
    expect(await code(pay(w, link.token))).toBe("OK");
  });

  it("can be switched off, keeps what was on its way, and cannot be written off meanwhile", async () => {
    const { w, t, id, link, state } = await linked();
    const a = await pay(w, link.token);
    await w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` });
    await w.links.revoke(t.ann, id);
    expect(await code(w.links.view(link.token))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(pay(w, link.token))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(w.links.submit(link.token, { attemptKey: a.key, signedXdr: `signed:${a.xdr}` }))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(w.bills.paidOutside(t.ann, id))).toBe("REQUEST_PAYING");
    expect(await code(w.bills.cancel(t.ann, id))).toBe("REQUEST_PAYING");
    w.ledger.land(a.txHash);
    // The guest still learns what became of their money.
    expect((await w.links.status(link.token, a.key)).state).toBe("PAID");
    expect((await state()).state).toBe("paid");
  });

  it("replaces an earlier link, and stops when the receiving address changes", async () => {
    let address: string | null = null;
    const { w, t, id, link } = await linked({ receives: (user) => address ?? addressOf(user) });
    const next = await w.links.create(t.ann, id);
    expect(await code(w.links.view(link.token))).toBe("RESOURCE_NOT_FOUND");
    address = addressOf("moved");
    expect(await code(pay(w, next.token))).toBe("INVOICE_ADDRESS_CHANGED");
  });

  it("shows nothing when the stored words were changed", async () => {
    const { w, link } = await linked();
    // The table refuses the change itself; a database that did not would still be caught.
    await db.pool.query("ALTER TABLE bill_links DISABLE TRIGGER ALL");
    await db.pool.query("UPDATE bill_links SET terms = replace(terms, '\"33\"', '\"99\"') WHERE revoked_at IS NULL");
    await db.pool.query("ALTER TABLE bill_links ENABLE TRIGGER ALL");
    expect(await code(w.links.view(link.token))).toBe("INVOICE_TAMPERED");
  });
});
