import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { blockUser, readDirectMessages, readMemberEvents, removeContact } from "../../conversation/src/index.ts";
import {
  chatCards, DAILY_PAYMENT_REQUESTS, exportReceipts, getReceipt, listNotices, listReceipts, markNoticeRead, OPEN_PER_CONTACT, record, recordFailure, referenceOf, type RequestView,
} from "../src/index.ts";
import {
  addressOf, asked, befriend, CHOICES, createDatabase, effectOf, fakeEngine, hex, person, service, USDC, XLM,
} from "./fixtures.ts";

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeAll(async () => { db = await createDatabase(); }, 60_000);
afterAll(async () => { await db.drop(); }, 60_000);

const setup = async (over: Parameters<typeof asked>[2] = {}) => {
  const s = service(db.pool);
  return { ...s, ...(await asked(db.pool, s, over)) };
};
const code = async (promise: Promise<unknown>) => promise.then(() => "OK", (e: { code?: string; message: string }) => e.code ?? e.message);
/** Time passes. The guard trigger forbids it, so it is switched off for the one statement. */
const age = async (id: string) => {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN; SET LOCAL session_replication_role = replica");
    await client.query("UPDATE payment_requests SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    await client.query("COMMIT");
  } finally {
    client.release();
  }
};
const cardKinds = async (user: string, chat: string) => (await chatCards(db.pool, user, chat)).cards.map((c) => c.kind);

describe("asking", () => {
  it("is seen by both and nobody else, and cannot be altered", async () => {
    const t = await setup();
    expect(t.request).toMatchObject({ state: "open", direction: "OUTGOING", amountAtoms: "10000000", note: "lunch", personId: t.bob });
    expect(await t.requests.get(t.bob, t.id)).toMatchObject({ direction: "INCOMING", personId: t.alice });
    const eve = await person(db.pool);
    await befriend(db.pool, eve, t.alice);
    await befriend(db.pool, eve, t.bob);
    const missing = randomUUID();
    for (const id of [t.id, missing, "nonsense"]) {
      for (const call of [() => t.requests.get(eve, id), () => t.requests.pay(eve, id, CHOICES), () => t.requests.cancel(eve, id),
        () => t.requests.decline(eve, id), () => t.requests.abandon(eve, id), () => t.requests.refresh(eve, id), () => t.requests.list(eve, { before: id })]) {
        expect(await code(call())).toBe("RESOURCE_NOT_FOUND");
      }
    }
    // Neither end may do the other's part.
    expect(await code(t.requests.pay(t.alice, t.id, CHOICES))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(t.requests.cancel(t.bob, t.id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(t.requests.decline(t.alice, t.id))).toBe("RESOURCE_NOT_FOUND");
    expect((await t.requests.list(eve)).requests).toEqual([]);
    await expect(db.pool.query("UPDATE payment_requests SET atoms = 1 WHERE id = $1", [t.id])).rejects.toThrow(/immutable/);
    await expect(db.pool.query("UPDATE payment_requests SET state = 'paid' WHERE id = $1", [t.id])).rejects.toThrow(/illegal/);
    await expect(db.pool.query("DELETE FROM payment_requests WHERE id = $1", [t.id])).rejects.toThrow(/never deleted/);
  });

  it("refuses strangers, oneself, nobody and someone who blocked you with one answer", async () => {
    const [alice, stranger, blocker] = [await person(db.pool), await person(db.pool), await person(db.pool)];
    await befriend(db.pool, alice, blocker);
    await blockUser(db.pool, blocker, alice);
    const { requests } = service(db.pool);
    for (const personId of [alice, stranger, blocker, randomUUID()]) {
      expect(await code(requests.create(alice, randomUUID(), { personId, assetId: XLM.id, amountAtoms: "1" }))).toBe("CANNOT_REQUEST");
    }
  });

  it("takes exact amounts of a known asset only, and nothing while off", async () => {
    const [alice, bob] = [await person(db.pool), await person(db.pool)];
    await befriend(db.pool, alice, bob);
    const { requests } = service(db.pool);
    const ask = (over: Record<string, unknown>) => code(requests.create(alice, randomUUID(), { personId: bob, assetId: XLM.id, amountAtoms: "1", ...over }));
    expect(await ask({ amountAtoms: "0" })).toBe("ZERO_AMOUNT");
    for (const amountAtoms of ["1.5", "01", "-1", "1e3", ""]) expect([amountAtoms, await ask({ amountAtoms })]).not.toContain("OK");
    expect(await ask({ assetId: "XLM" })).toBe("ASSET_UNKNOWN");
    expect(await ask({ note: "x".repeat(141) })).toBe("REQUEST_INVALID");
    expect(await ask({ note: "pay\u202eme" })).toBe("REQUEST_INVALID");
    expect(await ask({ expiresInSeconds: 60 })).toBe("REQUEST_INVALID");
    expect(await ask({ assetId: USDC.id })).toBe("OK");
    const off = service(db.pool, fakeEngine(), undefined, false);
    expect(await code(off.requests.create(alice, randomUUID(), { personId: bob, assetId: XLM.id, amountAtoms: "1" }))).toBe("REQUESTS_DISABLED");
  });

  it("creates once per key and holds the limits under parallel calls", async () => {
    const [alice, bob] = [await person(db.pool), await person(db.pool)];
    await befriend(db.pool, alice, bob);
    const { requests } = service(db.pool);
    const input = { personId: bob, assetId: XLM.id, amountAtoms: "5" };
    const key = randomUUID();
    const twice = await Promise.all([requests.create(alice, key, input), requests.create(alice, key, input)]);
    expect(twice[0].id).toBe(twice[1].id);
    expect(await code(requests.create(alice, key, { ...input, amountAtoms: "6" }))).toBe("IDEMPOTENCY_CONFLICT");
    const many = await Promise.all(Array.from({ length: 10 }, () => code(requests.create(alice, randomUUID(), input))));
    expect(many.filter((r) => r === "OK")).toHaveLength(OPEN_PER_CONTACT - 1);
    expect(many.filter((r) => r === "REQUEST_LIMIT")).toHaveLength(10 - OPEN_PER_CONTACT + 1);
    // Cancelling frees an open place but not the day's count.
    let made = OPEN_PER_CONTACT;
    for (;;) {
      const [first] = (await requests.list(alice, { limit: 100 })).requests.filter((r) => r.state === "open");
      await requests.cancel(alice, first!.id);
      if ((await code(requests.create(alice, randomUUID(), input))) !== "OK") break;
      made++;
    }
    expect(made).toBe(DAILY_PAYMENT_REQUESTS);
  });
});

describe("ending", () => {
  it("cancels, declines and expires an open request, once", async () => {
    const a = await setup();
    expect((await a.requests.cancel(a.alice, a.id)).state).toBe("cancelled");
    expect((await a.requests.cancel(a.alice, a.id)).state).toBe("cancelled");
    expect(await code(a.requests.decline(a.bob, a.id))).toBe("REQUEST_NOT_OPEN");
    expect(await code(a.requests.pay(a.bob, a.id, CHOICES))).toBe("REQUEST_NOT_OPEN");
    const d = await setup();
    expect((await d.requests.decline(d.bob, d.id)).state).toBe("declined");
    const e = await setup();
    await age(e.id);
    expect((await e.requests.get(e.bob, e.id)).state).toBe("expired");
    expect(await code(e.requests.pay(e.bob, e.id, CHOICES))).toBe("REQUEST_NOT_OPEN");
    const f = await setup();
    await age(f.id);
    expect(await f.requests.sweep()).toEqual([]);
    expect((await db.pool.query("SELECT state FROM payment_requests WHERE id = $1", [f.id])).rows[0]).toEqual({ state: "expired" });
  });

  it("is cancelled by removal and by block, which read alike, and stays cancelled", async () => {
    for (const end of [removeContact, blockUser]) {
      const t = await setup();
      await end(db.pool, t.bob, t.alice);
      expect(await t.requests.get(t.alice, t.id)).toMatchObject({ state: "cancelled", ending: "CONTACT_ENDED" });
      // What was said stays readable.
      expect(await cardKinds(t.alice, t.chatId)).toEqual(["REQUEST"]);
      expect(await code(t.requests.pay(t.bob, t.id, CHOICES))).toBe("REQUEST_NOT_OPEN");
    }
  });
});

describe("paying", () => {
  it("binds one intent: two devices get the same one, other choices wait", async () => {
    const t = await setup();
    const [one, two] = await Promise.all([t.requests.pay(t.bob, t.id, CHOICES), t.requests.pay(t.bob, t.id, CHOICES)]);
    expect(one.intentId).toBe(two.intentId);
    expect(t.engine.intents.size).toBe(1);
    expect(one.request).toMatchObject({ state: "paying", intentId: one.intentId });
    expect((await t.requests.get(t.alice, t.id)).intentId).toBeNull();
    expect(t.engine.intents.get(one.intentId)!.terms).toMatchObject({
      recipient: { address: addressOf(t.alice), bindingVersion: 1 }, assetId: XLM.id, amountAtoms: "10000000", reference: referenceOf(t.id),
    });
    expect(await code(t.requests.pay(t.bob, t.id, { ...CHOICES, feeMode: "USDC" }))).toBe("REQUEST_PAYING");
    // A draft nobody signed can be given up, and a new attempt is a new intent.
    expect((await t.requests.abandon(t.bob, t.id)).state).toBe("open");
    const next = await t.requests.pay(t.bob, t.id, { ...CHOICES, feeMode: "USDC" });
    expect(next.intentId).not.toBe(one.intentId);
    expect(await code(t.requests.assertMayApprove(t.bob, one.intentId, referenceOf(t.id)))).toBe("REQUEST_NOT_PAYABLE");
    await t.requests.assertMayApprove(t.bob, next.intentId, referenceOf(t.id));
  });

  it("lets only the bound intent be approved for the request's reference", async () => {
    const t = await setup();
    const reference = referenceOf(t.id);
    // An intent made on the side, carrying the reference.
    expect(await code(t.requests.assertMayApprove(t.bob, hex(), reference))).toBe("REQUEST_NOT_PAYABLE");
    await t.requests.assertMayApprove(t.bob, hex(), null);
    await t.requests.assertMayApprove(t.bob, hex(), hex());
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    expect(await code(t.requests.assertMayApprove(t.alice, intentId, reference))).toBe("REQUEST_NOT_PAYABLE");
    await removeContact(db.pool, t.alice, t.bob);
    expect(await code(t.requests.assertMayApprove(t.bob, intentId, reference))).toBe("REQUEST_NOT_PAYABLE");
  });

  it("stays paying while a payment may still land, whoever asks to end it", async () => {
    const t = await setup();
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    t.engine.set(intentId, "AWAITING_SIGNATURE");
    expect(await code(t.requests.cancel(t.alice, t.id))).toBe("REQUEST_PAYING");
    expect(await code(t.requests.decline(t.bob, t.id))).toBe("REQUEST_PAYING");
    // Given up by the payer, but the entry may be signed already.
    expect((await t.requests.abandon(t.bob, t.id)).state).toBe("paying");
    expect(t.engine.intents.get(intentId)!.status).toMatchObject({ state: "CANCELLED", closed: false });
    expect(await code(t.requests.pay(t.bob, t.id, { ...CHOICES, feeMode: "USDC" }))).toBe("REQUEST_PAYING");
    await age(t.id);
    await t.requests.sweep();
    expect((await t.requests.get(t.bob, t.id)).state).toBe("paying");
    for (const state of ["SIGNED", "SUBMITTED", "UNKNOWN"] as const) {
      t.engine.set(intentId, state);
      await t.requests.sweep();
      expect((await t.requests.get(t.bob, t.id)).state).toBe("paying");
      // A second attempt while the first is uncertain is the first one again, or nothing.
      expect(await code(t.requests.pay(t.bob, t.id, { ...CHOICES, feeMode: "USDC" }))).toBe("REQUEST_PAYING");
      expect(await code(t.requests.cancel(t.alice, t.id))).toBe("REQUEST_PAYING");
      expect(t.engine.intents.size).toBe(1);
    }
    // The ledger passed it with nothing recorded.
    t.engine.set(intentId, "EXPIRED", true, "NOT_RECORDED");
    await t.requests.sweep();
    expect((await t.requests.get(t.bob, t.id)).state).toBe("expired");
    expect(await cardKinds(t.alice, t.chatId)).toEqual(["REQUEST", "PAYMENT_FAILED"]);
  });

  it("reopens after a proven failure, with one failed card however often it is seen", async () => {
    const t = await setup();
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    t.engine.set(intentId, "FAILED", true);
    await Promise.all([t.requests.refresh(t.bob, t.id), t.requests.refresh(t.alice, t.id), t.requests.sweep()]);
    await recordFailure(db.pool, { intentId, payerId: t.bob, recipientId: t.alice });
    expect((await t.requests.get(t.bob, t.id)).state).toBe("open");
    expect((await chatCards(db.pool, t.bob, t.chatId)).cards.map((c) => [c.kind, c.intentId])).toEqual([["REQUEST", null], ["PAYMENT_FAILED", intentId]]);
    expect((await chatCards(db.pool, t.alice, t.chatId)).cards.map((c) => c.intentId)).toEqual([null, null]);
    const again = await t.requests.pay(t.bob, t.id, CHOICES);
    expect(again.intentId).not.toBe(intentId);
  });

  it("survives a crash between reserving and binding, and a refusal to create", async () => {
    const t = await setup();
    t.engine.failCreate(new Error("process died"));
    expect(await code(t.requests.pay(t.bob, t.id, CHOICES))).toBe("process died");
    expect((await t.requests.get(t.bob, t.id)).state).toBe("paying");
    t.engine.failCreate(null);
    await t.requests.sweep();
    expect((await t.requests.get(t.bob, t.id)).intentId).not.toBeNull();
    expect(t.engine.intents.size).toBe(1);
    const u = await setup();
    u.engine.failCreate(Object.assign(new (await import("../../domain/src/index.ts")).Refusal("PAYMENTS_DISABLED")));
    expect(await code(u.requests.pay(u.bob, u.id, CHOICES))).toBe("PAYMENTS_DISABLED");
    expect((await u.requests.get(u.bob, u.id)).state).toBe("open");
  });

  it("is single use in the database: two calls race, the same payer comes twice, a second payer has no way in", async () => {
    const t = await setup();
    const eve = await person(db.pool);
    await befriend(db.pool, eve, t.alice);
    const [mine, theirs, again] = await Promise.allSettled(
      [t.requests.pay(t.bob, t.id, CHOICES), t.requests.pay(eve, t.id, CHOICES), t.requests.pay(t.bob, t.id, { ...CHOICES, feeMode: "USDC" })]);
    expect(theirs).toMatchObject({ status: "rejected", reason: { code: "RESOURCE_NOT_FOUND" } });
    // One of the payer's two calls wins and the other is refused.
    expect([mine.status, again.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(t.engine.intents.size).toBe(1);
    // Whatever the code does, the database takes no second open attempt.
    await expect(db.pool.query("INSERT INTO payment_request_attempts (request_id, attempt, fixed, choices) VALUES ($1, 9, '{}', '{}')", [t.id]))
      .rejects.toThrow(/payment_request_attempts_live/);
    // Another payer's on-chain payment under the same intent ID does not touch the request.
    const [bound] = t.engine.intents.keys();
    await record(db.pool, effectOf(eve, bound!, { recipientId: t.alice, recipientAddress: addressOf(t.alice), reference: referenceOf(t.id) }));
    expect((await t.requests.get(t.alice, t.id)).state).toBe("paying");
    expect((await t.requests.get(t.alice, t.id)).payments).toEqual([]);
  });

  it("needs a verified receiving address", async () => {
    const s = service(db.pool, fakeEngine(), () => null);
    const t = await asked(db.pool, s);
    expect(await code(s.requests.pay(t.bob, t.id, CHOICES))).toBe("RECIPIENT_NOT_ACTIVATED");
    expect((await s.requests.get(t.bob, t.id)).state).toBe("open");
  });

  it("contact ended in the middle: an unsigned attempt is dropped, a signed one is followed", async () => {
    const t = await setup();
    await t.requests.pay(t.bob, t.id, CHOICES);
    await blockUser(db.pool, t.alice, t.bob);
    expect(await t.requests.get(t.bob, t.id)).toMatchObject({ state: "paying", ending: "CONTACT_ENDED" });
    // Trying to pay again drops the unsigned attempt instead of handing it back.
    expect(await code(t.requests.pay(t.bob, t.id, CHOICES))).toBe("REQUEST_NOT_OPEN");
    expect((await t.requests.get(t.bob, t.id)).state).toBe("cancelled");

    const u = await setup();
    const { intentId } = await u.requests.pay(u.bob, u.id, CHOICES);
    u.engine.set(intentId, "SUBMITTED");
    await blockUser(db.pool, u.alice, u.bob);
    await u.requests.sweep();
    expect((await u.requests.get(u.bob, u.id)).state).toBe("paying");
    u.engine.confirm(intentId, { recipientId: u.alice });
    await u.requests.sweep();
    expect(await u.requests.get(u.bob, u.id)).toMatchObject({ state: "attention", attention: "AFTER_END" });
    expect((await listReceipts(db.pool, u.alice)).receipts).toHaveLength(1);
  });

  it("a block racing a payment never leaves an open or approvable request", async () => {
    for (let i = 0; i < 8; i++) {
      const t = await setup();
      const [paid] = await Promise.all([code(t.requests.pay(t.bob, t.id, CHOICES)), blockUser(db.pool, t.alice, t.bob)]);
      expect(["OK", "REQUEST_NOT_OPEN"]).toContain(paid);
      await t.requests.sweep();
      expect((await t.requests.get(t.bob, t.id)).state).toBe("cancelled");
      for (const id of t.engine.intents.keys()) {
        expect(await code(t.requests.assertMayApprove(t.bob, id, referenceOf(t.id)))).toBe("REQUEST_NOT_PAYABLE");
      }
    }
  });
});

describe("receipts decide", () => {
  const paying = async () => {
    const t = await setup();
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    return { ...t, intentId };
  };
  const stateOf = async (t: { requests: { get(u: string, id: string): Promise<RequestView> }; alice: string; id: string }) => {
    const r = await t.requests.get(t.alice, t.id);
    return [r.state, r.attention];
  };

  it("paid once from the matching effect, however often and in whatever order it is reported", async () => {
    const t = await paying();
    const effect = t.engine.confirm(t.intentId, { recipientId: t.alice });
    const [a, b] = await Promise.all([record(db.pool, effect), record(db.pool, effect)]);
    await t.requests.sweep();
    await t.requests.refresh(t.bob, t.id);
    expect(a.receiptId).toBe(b.receiptId);
    expect(await stateOf(t)).toEqual(["paid", null]);
    expect(await cardKinds(t.alice, t.chatId)).toEqual(["REQUEST", "PAYMENT_RECEIVED"]);
    expect(await cardKinds(t.bob, t.chatId)).toEqual(["REQUEST", "PAYMENT_SENT"]);
    expect(await code(record(db.pool, { ...effect, atoms: "1" }))).toBe("RECEIPT_CONFLICT");
    expect(await code(record(db.pool, { ...effect, intentId: hex() }))).toBe("RECEIPT_CONFLICT");
    await expect(db.pool.query("UPDATE transfer_receipts SET atoms = 1")).rejects.toThrow(/immutable/);
    expect(await code(t.requests.pay(t.bob, t.id, CHOICES))).toBe("REQUEST_NOT_OPEN");
  });

  it("sends a partial, over, wrong-asset or wrong-recipient payment to attention with the facts", async () => {
    for (const [over, reason, toRequester] of [
      [{ atoms: "9999999" }, "WRONG_AMOUNT", true], [{ atoms: "10000001" }, "WRONG_AMOUNT", true], [{ assetId: USDC.id }, "WRONG_ASSET", true],
      [{ recipientAddress: addressOf("elsewhere") }, "WRONG_RECIPIENT", false],
    ] as const) {
      const t = await paying();
      await record(db.pool, t.engine.confirm(t.intentId, { recipientId: toRequester ? t.alice : null, ...over }));
      expect(await stateOf(t)).toEqual(["attention", reason]);
      expect((await t.requests.get(t.alice, t.id)).payments).toMatchObject([{ toRequester }]);
      expect((await listReceipts(db.pool, t.alice)).receipts).toHaveLength(toRequester ? 1 : 0);
      expect(await cardKinds(t.alice, t.chatId)).toEqual(toRequester ? ["REQUEST", "PAYMENT_RECEIVED"] : ["REQUEST"]);
    }
  });

  it("late, double and unbound payments go to attention", async () => {
    const late = await paying();
    await record(db.pool, late.engine.confirm(late.intentId, { recipientId: late.alice, landedBy: new Date(Date.now() + 40 * 86400_000).toISOString() }));
    expect(await stateOf(late)).toEqual(["attention", "LATE"]);

    const twice = await paying();
    const first = twice.engine.confirm(twice.intentId, { recipientId: twice.alice });
    await record(db.pool, first);
    await record(db.pool, effectOf(twice.bob, hex(), {
      recipientId: twice.alice, recipientAddress: addressOf(twice.alice), reference: referenceOf(twice.id),
    }));
    expect(await stateOf(twice)).toEqual(["attention", "DOUBLE"]);
    expect((await twice.requests.get(twice.alice, twice.id)).payments).toHaveLength(2);

    const unbound = await setup();
    await record(db.pool, effectOf(unbound.bob, hex(), {
      recipientId: unbound.alice, recipientAddress: addressOf(unbound.alice), reference: referenceOf(unbound.id),
    }));
    expect(await stateOf(unbound)).toEqual(["attention", "UNEXPECTED_ATTEMPT"]);
  });

  it("records a payment that lands after cancel or expiry as such, once, and follows it with requests turned off", async () => {
    for (const [end, reason] of [["cancel", "AFTER_END"], ["expire", "AFTER_END"]] as const) {
      const t = await setup();
      // The attempt given up before anything was signed, and a payment for the request turning up all the same.
      const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
      await t.requests.abandon(t.bob, t.id);
      if (end === "cancel") await t.requests.cancel(t.alice, t.id);
      else {
        await age(t.id);
        await t.requests.sweep();
      }
      const effect = t.engine.confirm(intentId, { recipientId: t.alice });
      const reports = await Promise.all([record(db.pool, effect), record(db.pool, effect), record(db.pool, effect)]);
      await record(db.pool, effect);
      await t.requests.sweep();
      expect(new Set(reports.map((r) => r.receiptId)).size).toBe(1);
      expect(await stateOf(t)).toEqual(["attention", reason]);
      expect((await t.requests.get(t.alice, t.id)).payments).toHaveLength(1);
      expect((await listReceipts(db.pool, t.alice)).receipts).toMatchObject([{ requestId: t.id }]);
      expect((await cardKinds(t.alice, t.chatId)).filter((k) => k === "PAYMENT_RECEIVED")).toHaveLength(1);
    }
    const late = await paying();
    await age(late.id);
    late.engine.confirm(late.intentId, { recipientId: late.alice });
    const off = service(db.pool, late.engine, undefined, false);
    await off.requests.sweep();
    await off.requests.sweep();
    expect(await stateOf(late)).toEqual(["attention", "LATE"]);
    expect((await late.requests.get(late.alice, late.id)).payments).toHaveLength(1);
  });

  it("does not attribute by address or let a stranger's payment touch a request", async () => {
    const t = await setup();
    const eve = await person(db.pool);
    // From the payer's own address, for the exact amount, but by another member, with the reference.
    await record(db.pool, effectOf(eve, hex(), {
      payerAddress: addressOf(t.bob), recipientAddress: addressOf(t.alice), recipientId: t.alice, reference: referenceOf(t.id),
    }));
    // The payer, same amount, no reference and no attempt: a direct payment.
    await record(db.pool, effectOf(t.bob, hex(), { recipientAddress: addressOf(t.alice), recipientId: t.alice }));
    expect(await stateOf(t)).toEqual(["open", null]);
    expect(await cardKinds(t.alice, t.chatId)).toEqual(["REQUEST", "PAYMENT_RECEIVED"]);
  });

  it("puts no card in the chat of someone who blocked the payer", async () => {
    const t = await setup();
    await blockUser(db.pool, t.alice, t.bob);
    await record(db.pool, effectOf(t.bob, hex(), { recipientAddress: addressOf(t.alice), recipientId: t.alice }));
    expect(await cardKinds(t.alice, t.chatId)).toEqual(["REQUEST"]);
    expect((await listReceipts(db.pool, t.alice)).receipts).toHaveLength(1);
  });
});

describe("receipts and cards are private and ordered", () => {
  it("shows each end only what is theirs, in lists, lookups and CSV", async () => {
    const t = await setup({ note: "=HYPERLINK(\"x\")" });
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    const { receiptId } = await record(db.pool, t.engine.confirm(intentId, { recipientId: t.alice }));
    expect(await getReceipt(db.pool, t.bob, receiptId)).toMatchObject({
      direction: "SENT", toAddress: addressOf(t.alice), ownAddress: addressOf(t.bob), fee: { atoms: "500" }, intentId,
    });
    const theirs = await getReceipt(db.pool, t.alice, receiptId);
    expect(theirs).toMatchObject({ direction: "RECEIVED", toAddress: null, ownAddress: addressOf(t.alice), fee: null, intentId: null });
    expect(JSON.stringify(theirs)).not.toContain(addressOf(t.bob));
    const eve = await person(db.pool);
    for (const id of [receiptId, randomUUID(), "x"]) expect(await code(getReceipt(db.pool, eve, id))).toBe("RESOURCE_NOT_FOUND");
    expect(await code(listReceipts(db.pool, eve, { before: receiptId }))).toBe("RESOURCE_NOT_FOUND");
    for (const chat of [t.chatId, randomUUID()]) expect(await code(chatCards(db.pool, eve, chat))).toBe("RESOURCE_NOT_FOUND");
    const csv = await exportReceipts(db.pool, t.alice);
    expect(csv.split("\r\n")).toHaveLength(3);
    expect(csv).toContain(",RECEIVED,1,XLM,,,person");
    expect(csv).not.toContain(addressOf(t.bob));
    expect(csv).not.toContain("HYPERLINK");
    expect(await exportReceipts(db.pool, t.bob)).toContain(",SENT,1,XLM,0.00005,XLM,");
    expect((await exportReceipts(db.pool, eve)).split("\r\n")).toHaveLength(2);
  });

  it("keeps cards in order beside untouched messages and old events, without duplicates on reload", async () => {
    const { postDirectMessage } = await import("../../conversation/src/index.ts");
    const t = await setup();
    await postDirectMessage(db.pool, t.alice, t.chatId, { clientKey: "one", text: "please" });
    const second = await t.requests.create(t.alice, randomUUID(), { personId: t.bob, assetId: XLM.id, amountAtoms: "2" });
    await postDirectMessage(db.pool, t.bob, t.chatId, { clientKey: "two", text: "ok" });
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    const effect = t.engine.confirm(intentId, { recipientId: t.alice });
    await record(db.pool, effect);
    await record(db.pool, effect);
    const all = (await chatCards(db.pool, t.bob, t.chatId)).cards;
    expect(all.map((c) => [c.seq, c.afterSeq, c.kind])).toEqual([["1", "0", "REQUEST"], ["2", "1", "REQUEST"], ["3", "2", "PAYMENT_SENT"]]);
    expect(all[1]!.request!.id).toBe(second.id);
    expect((await chatCards(db.pool, t.bob, t.chatId)).cards).toEqual(all);
    const page = await chatCards(db.pool, t.bob, t.chatId, { after: "1", limit: 1 });
    expect([page.cards.map((c) => c.seq), page.cursor]).toEqual([["2"], "2"]);
    // What an old client reads: the same messages, numbered without gaps, and only the two kinds of event it knows.
    expect((await readDirectMessages(db.pool, t.bob, t.chatId)).messages.map((m) => [m.seq, m.text])).toEqual([["1", "please"], ["2", "ok"]]);
    const { events } = await readMemberEvents(db.pool, t.bob);
    expect(new Set(events.map((e) => e.kind))).toEqual(new Set(["CHANGE", "MESSAGE"]));
    expect(events.map((e) => Number(e.seq))).toEqual(events.map((_, i) => i + 1));
  });
});

describe("notices", () => {
  const kinds = async (user: string, id: string) => (await listNotices(db.pool, user)).notices.filter((n) => n.requestId === id).map((n) => n.kind).sort();

  it("tells the two members what happened, once each, with no amount or address", async () => {
    const t = await setup();
    expect([await kinds(t.alice, t.id), await kinds(t.bob, t.id)]).toEqual([[], ["RECEIVED"]]);
    const { intentId } = await t.requests.pay(t.bob, t.id, CHOICES);
    t.engine.set(intentId, "SUBMITTED");
    await t.requests.sweep();
    // Sent is not paid.
    expect(await kinds(t.alice, t.id)).toEqual([]);
    const effect = t.engine.confirm(intentId, { recipientId: t.alice });
    await Promise.all([record(db.pool, effect), record(db.pool, effect)]);
    await t.requests.sweep();
    expect([await kinds(t.alice, t.id), await kinds(t.bob, t.id)]).toEqual([["PAID"], ["PAID", "RECEIVED"]]);
    await record(db.pool, effectOf(t.bob, hex(), { recipientId: t.alice, recipientAddress: addressOf(t.alice), reference: referenceOf(t.id) }));
    expect(await kinds(t.alice, t.id)).toEqual(["ATTENTION", "PAID"]);
    const told = JSON.stringify(await listNotices(db.pool, t.alice));
    for (const secret of ["10000000", addressOf(t.alice), addressOf(t.bob), "lunch", XLM.id]) expect(told).not.toContain(secret);
    const eve = await person(db.pool);
    expect(await listNotices(db.pool, eve)).toEqual({ notices: [], unread: 0 });
    const [first] = (await listNotices(db.pool, t.alice)).notices;
    expect(await code(markNoticeRead(db.pool, eve, first!.id))).toBe("RESOURCE_NOT_FOUND");
    await markNoticeRead(db.pool, t.alice, first!.id);
    await markNoticeRead(db.pool, t.alice, first!.id);
    expect((await listNotices(db.pool, t.alice)).unread).toBe(1);
  });

  it("tells of decline, cancel and expiry, and reads the same after a block as after a removal", async () => {
    const d = await setup();
    await d.requests.decline(d.bob, d.id);
    expect([await kinds(d.alice, d.id), await kinds(d.bob, d.id)]).toEqual([["DECLINED"], ["RECEIVED"]]);
    const c = await setup();
    await c.requests.cancel(c.alice, c.id);
    expect([await kinds(c.alice, c.id), await kinds(c.bob, c.id)]).toEqual([[], ["CANCELLED", "RECEIVED"]]);
    const e = await setup();
    await age(e.id);
    await e.requests.sweep();
    await e.requests.sweep();
    expect([await kinds(e.alice, e.id), await kinds(e.bob, e.id)]).toEqual([["EXPIRED"], ["EXPIRED", "RECEIVED"]]);
    const seen: unknown[] = [];
    for (const end of [removeContact, blockUser]) {
      const t = await setup();
      const before = (await readMemberEvents(db.pool, t.bob)).events.length;
      await end(db.pool, t.alice, t.bob);
      seen.push([await kinds(t.alice, t.id), await kinds(t.bob, t.id), (await readMemberEvents(db.pool, t.bob)).events.slice(before).map((v) => v.kind),
        (await t.requests.get(t.bob, t.id)).ending]);
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]).toEqual([["CANCELLED"], ["CANCELLED", "RECEIVED"], ["CHANGE"], "CONTACT_ENDED"]);
  });
});
