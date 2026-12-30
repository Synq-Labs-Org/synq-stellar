/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles answer in whatever shape a test asks for */
import { describe, expect, it } from "vitest";
import { WalletSecrets } from "../../../../packages/private-wallet/src/secrets.ts";
import { buildPayment, ownReceivingKey } from "../../../../packages/private-wallet/src/spend.ts";
import { ApiFailure } from "../../src/lib/api.ts";
import { PrivateFailure } from "../../src/lib/private/errors.ts";
import { contractId, FRIEND, Passkey, payInEntry, World, XLM } from "./world.ts";

const ONE = 10_000_000n;
const OUT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const xlm = (client: { snapshot(): { balances: { available: bigint | null }[] } }) => client.snapshot().balances[0]!.available;
const action = (client: any, slot: string) => client.snapshot().actions[slot];
const lose = (w: World, route: string, times = 1) => {
  let left = times;
  w.meddle.set(route, (answer) => { if (left-- > 0) throw new ApiFailure("NETWORK"); return answer; });
};
const failWith = (w: World, route: string, code: string, status = 409) => {
  const handler = w.handlers[route]!;
  w.handlers[route] = () => { w.handlers[route] = handler; throw new ApiFailure(code, status); };
};

describe("turning on", () => {
  it("is absent where the server has no private payments, with no error", async () => {
    const w = new World();
    delete w.handlers.privateConfig;
    const client = w.client();
    await client.init();
    expect([client.snapshot().status, client.snapshot().error]).toEqual(["ABSENT", null]);
  });

  it("refuses another pool code, verifying key or coin contract", async () => {
    for (const change of [{ wasmHash: "0".repeat(64) }, { verifyingKeyHash: "0".repeat(64) }, { assets: [] }]) {
      const w = new World();
      w.meddle.set("privateConfig", (answer) => ({ ...answer, ...change }));
      const client = w.client();
      await client.init();
      expect(client.snapshot().error).toEqual({ code: "WRONG_POOL" });
    }
  });

  it("knows no balance before a reading, and keeps no code in the open", async () => {
    const w = new World();
    const client = w.client();
    await client.init();
    expect(client.snapshot().status).toBe("OFF");
    const words = client.newCode();
    await client.keepCode();
    expect(xlm(client)).toBeNull();
    await client.sync();
    expect(xlm(client)).toBe(0n);
    expect(await client.revealCode()).toEqual(words);
    const stored = JSON.stringify(await Promise.all((await w.store.keys()).map((k) => w.store.get(k))));
    expect(stored).not.toContain(words.join(" "));
    expect(JSON.stringify(client.snapshot(), (_k, v) => typeof v === "bigint" ? String(v) : v)).not.toContain(words.join(" "));
    // Another member of this browser gets nothing of it.
    const other = w.client("99999999-9999-4999-8999-999999999999");
    await other.init();
    expect(other.snapshot().status).toBe("OFF");
    await client.forget();
    expect(await w.store.keys()).toEqual([]);
  });

  it("restores from the words and names a wrong one by its place", async () => {
    const w = new World();
    await w.funded();
    const words = (await (await (async () => { const c = w.client(); await c.init(); return c; })()).revealCode())!;
    const fresh = new World();
    const client = fresh.client();
    await client.init();
    const wrong = [...words];
    wrong[2] = "zzzz";
    expect(await client.restore(wrong.join(" "))).toEqual({ code: "RECOVERY_UNKNOWN_WORD", place: 3 });
    expect(await client.restore("one two")).toEqual({ code: "RECOVERY_WORD_COUNT" });
    w.meddle.clear();
    await client.forget();
    const again = w.client();
    await again.init();
    await again.forget();
    await again.restore(words.join("  ").toUpperCase());
    expect(xlm(again)).toBe(100n * ONE);
  });

  it("publishes the receiving key under the passkey", async () => {
    const w = new World();
    const client = await w.ready();
    await client.publishKey();
    expect([client.snapshot().receivingKey, client.snapshot().error]).toEqual(["PUBLISHED", null]);
  });
});

describe("putting money in", () => {
  it("is done only when the note is there", async () => {
    const w = new World();
    const client = await w.ready();
    await client.putIn({ asset: 1, amount: 5n * ONE });
    expect(action(client, "putIn")).toMatchObject({ step: "NEEDS_PASSKEY", need: "SIGN_WITH_PASSKEY" });
    expect(w.count("submitPrivatePayIn")).toBe(0);
    await client.signPutIn();
    expect(action(client, "putIn").step).toBe("DONE");
    expect(xlm(client)).toBe(5n * ONE);
    expect(client.snapshot().history[0]).toMatchObject({ type: "PUT_IN", amount: 5n * ONE });
  });

  it("asks again after a cancelled passkey", async () => {
    const w = new World();
    const client = await w.ready();
    await client.putIn({ asset: 1, amount: ONE });
    w.cancelSigning = true;
    await client.signPutIn();
    expect(action(client, "putIn")).toMatchObject({ step: "NEEDS_PASSKEY", error: { code: "SIGN_CANCELLED" } });
    w.cancelSigning = false;
    await client.signPutIn();
    expect(action(client, "putIn").step).toBe("DONE");
  });

  it("finds a lost answer in the ledger", async () => {
    const w = new World();
    const client = await w.ready();
    await client.putIn({ asset: 1, amount: ONE });
    lose(w, "submitPrivatePayIn");
    await client.signPutIn();
    expect(action(client, "putIn").step).toBe("UNANSWERED");
    await client.tick();
    expect(action(client, "putIn").step).toBe("DONE");
    expect([w.count("submitPrivatePayIn"), xlm(client)]).toEqual([1, ONE]);
  });

  it("expires when nothing ever lands", async () => {
    const w = new World();
    const client = await w.ready();
    await client.putIn({ asset: 1, amount: ONE });
    w.handlers.submitPrivatePayIn = () => { throw new ApiFailure("NETWORK"); };
    await client.signPutIn();
    await client.tick();
    w.clock += 600_000;
    await client.tick();
    expect(action(client, "putIn")).toMatchObject({ step: "FAILED", error: { code: "EXPIRED" } });
  });

  it("refuses to sign another amount, another account or another pool", async () => {
    for (const bad of [
      (w: World, a: any, body: any) => ({ ...a, authorization: { ...a.authorization, unsignedEntry: payInEntry(w.account, { asset: 1, amount: 2n * ONE, oc: body.oc, sealed: body.sealed }) } }),
      (w: World, a: any, body: any) => ({ ...a, authorization: { ...a.authorization, unsignedEntry: payInEntry(w.friendAccount, { asset: 1, amount: ONE, oc: body.oc, sealed: body.sealed }) } }),
      (_w: World, a: any) => ({ ...a, contract: contractId("another pool") }),
      (_w: World, a: any) => ({ ...a, signingPayload: "AAAA" }),
    ]) {
      const w = new World();
      const client = await w.ready();
      w.meddle.set("privatePayIn", (a, options) => bad(w, a, options.body));
      await client.putIn({ asset: 1, amount: ONE });
      expect(action(client, "putIn").step).toBe("FAILED");
      expect(w.signs).toBe(0);
    }
  });

  it("is given up after a reload before signing", async () => {
    const w = new World();
    const client = await w.ready();
    await client.putIn({ asset: 1, amount: ONE });
    const again = w.client();
    await again.init();
    expect(action(again, "putIn")).toMatchObject({ step: "FAILED", error: { code: "INTERRUPTED" } });
  });
});

describe("paying a contact", () => {
  const pay = { asset: 1 as const, amount: 30n * ONE, personId: FRIEND };

  it("pays, sends the notice and shows it", async () => {
    const w = new World();
    const client = await w.funded();
    await client.pay({ ...pay, memo: "lunch", notice: true });
    expect(action(client, "pay").step).toBe("DONE");
    await w.friend.sync();
    expect([xlm(client), w.friend.total(XLM), w.count("privateNotice")]).toEqual([70n * ONE, 30n * ONE, 1]);
    expect(client.snapshot().history[0]).toMatchObject({ type: "SENT", amount: 30n * ONE, personId: FRIEND });
  });

  it("sends once on a double click", async () => {
    const w = new World();
    const client = await w.funded();
    await Promise.all([client.pay(pay), client.pay(pay)]);
    expect([w.count("privateRelay"), xlm(client)]).toEqual([1, 70n * ONE]);
  });

  it("asks again with the same body after a lost answer, and never pays twice", async () => {
    const w = new World();
    const client = await w.funded();
    // The server never got it the first time.
    const relay = w.handlers.privateRelay!;
    const bodies: string[] = [];
    w.handlers.privateRelay = (o) => { bodies.push(JSON.stringify(o.body)); w.handlers.privateRelay = (p) => { bodies.push(JSON.stringify(p.body)); return relay(p); }; throw new ApiFailure("NETWORK"); };
    await client.pay(pay);
    expect(action(client, "pay").step).toBe("UNANSWERED");
    expect(client.snapshot().balances[0]).toMatchObject({ available: 0n, pending: 100n * ONE });
    await client.tick();
    expect([action(client, "pay").step, bodies.length, bodies[0] === bodies[1], xlm(client)]).toEqual(["DONE", 2, true, 70n * ONE]);
  });

  it("keeps saying it is not confirmed while it looks again, rather than swapping back and forth", async () => {
    const w = new World();
    const client = await w.funded();
    w.handlers.privateRelay = () => { throw new ApiFailure("NETWORK"); };
    await client.pay(pay);
    const said: unknown[] = [];
    client.subscribe(() => said.push(client.snapshot().actions.pay?.step));
    await client.tick();
    expect(action(client, "pay").step).toBe("UNANSWERED");
    expect(said).not.toContain("SENDING");
  });

  it("carries on after a reload, from the ledger when the send did land", async () => {
    const w = new World();
    const client = await w.funded();
    lose(w, "privateRelay");
    await client.pay(pay);
    const again = w.client();
    await again.init();
    expect(action(again, "pay").step).toBe("UNANSWERED");
    await again.tick();
    expect([action(again, "pay").step, w.count("privateRelay")]).toEqual(["DONE", 1]);
  });

  it("fails when the ledger refuses, and frees the note", async () => {
    const w = new World();
    const client = await w.funded();
    failWith(w, "privateRelay", "PAYMENT_REFUSED");
    await client.pay(pay);
    expect(action(client, "pay")).toMatchObject({ step: "FAILED", error: { code: "SERVER_REFUSED" } });
    expect(xlm(client)).toBe(100n * ONE);
  });

  it("expires once ledger time passes the deadline", async () => {
    const w = new World();
    const client = await w.funded();
    w.handlers.privateRelay = () => ({ state: "PENDING", txHash: "ab".repeat(32) });
    await client.pay(pay);
    expect(action(client, "pay").step).toBe("CONFIRMING");
    w.pool.time += 1000;
    w.handlers.privateRelay = () => ({ state: "EXPIRED", txHash: "ab".repeat(32) });
    await client.tick();
    expect(action(client, "pay")).toMatchObject({ step: "FAILED", error: { code: "EXPIRED" } });
    expect(xlm(client)).toBe(100n * ONE);
  });

  it("merges small notes first, and says so", async () => {
    const w = new World();
    const client = await w.ready();
    for (let i = 0; i < 3; i++) { await client.putIn({ asset: 1, amount: 10n * ONE }); await client.signPutIn(); }
    const steps: string[] = [];
    client.subscribe(() => { const s = action(client, "pay")?.step; if (s && steps.at(-1) !== s) steps.push(s); });
    await client.pay({ ...pay, amount: 25n * ONE });
    expect(steps).toContain("MERGING");
    expect([action(client, "pay").step, xlm(client), w.count("privateRelay")]).toEqual(["DONE", 5n * ONE, 2]);
  });

  it("refuses a receiving key not signed by the contact's account", async () => {
    for (const spoil of [
      async (w: World) => w.friendsKey(new Passkey()),
      async (w: World) => ({ ...await w.friendsKey(), owner: "0".repeat(63) + "1" }),
      async (w: World) => ({ ...await w.friendsKey(), account: w.account }),
    ]) {
      const w = new World();
      const client = await w.funded();
      w.handlers.contactPrivateReceivingKey = () => spoil(w);
      await client.pay(pay);
      expect(action(client, "pay")).toMatchObject({ step: "FAILED", error: { code: "RECEIVING_KEY_BAD" } });
      expect(w.count("privateRelay")).toBe(0);
    }
  });

  it("stops when a contact's key changes until the person accepts it", async () => {
    const w = new World();
    const client = await w.funded();
    await client.pay({ ...pay, amount: ONE });
    const newKey = new Passkey();
    w.rules.set(w.friendAccount, [newKey.rule()]);
    Object.assign(w, { friend: new (w.friend.constructor as any)(w.pool) });
    w.handlers.contactPrivateReceivingKey = () => w.friendsKey(newKey);
    await client.pay({ ...pay, amount: ONE });
    expect(action(client, "pay").error).toEqual({ code: "CONTACT_KEY_CHANGED" });
    await client.acceptNewKey(FRIEND);
    await client.pay({ ...pay, amount: ONE });
    expect(action(client, "pay").step).toBe("DONE");
  });

  it("waits once for the server's copy of the notes to catch up, and says so if it does not", async () => {
    const w = new World();
    const client = await w.funded();
    let late = 1;
    w.meddle.set("privateNotes", (a) => (late-- > 0 ? { ...a, notes: [] } : a));
    await w.pool.payIn(1, 1n, "0".repeat(63) + "5", new Uint8Array(176));
    await client.sync();
    expect(client.snapshot().error).toBeNull();
    late = 5;
    await w.pool.payIn(1, 1n, "0".repeat(63) + "6", new Uint8Array(176));
    await client.sync();
    expect(client.snapshot().error?.code).toBe("SERVER_ANSWER_WRONG");
  });

  it("says when there is not enough, and believes no altered notes", async () => {
    const w = new World();
    const client = await w.funded(ONE);
    await client.pay(pay);
    expect(action(client, "pay").error).toEqual({ code: "NOT_ENOUGH" });
    await w.friend.payIn(XLM, 5n);
    w.meddle.set("privateNotes", (a) => ({ ...a, notes: a.notes.map((n: any) => ({ ...n, leaf: "0".repeat(63) + "7" })) }));
    await client.sync();
    expect(client.snapshot().error).toEqual({ code: "SERVER_ANSWER_WRONG" });
  });

  it("does not believe a root the ledger does not have", async () => {
    const w = new World();
    const client = await w.funded();
    const head = w.pool.head.bind(w.pool);
    w.pool.head = async () => ({ ...await head(), root: "0".repeat(63) + "9" });
    await client.sync();
    expect(client.snapshot().error).toEqual({ code: "SERVER_ANSWER_WRONG" });
  });
});

describe("taking out", () => {
  it("goes to the member's own account unless told otherwise", async () => {
    const w = new World();
    const client = await w.funded();
    await client.takeOut({ asset: 1, amount: 40n * ONE });
    expect([action(client, "takeOut").step, w.balances.get(w.account), xlm(client)]).toEqual(["DONE", 40n * ONE, 60n * ONE]);
  });

  it("refuses an address that is none, and an amount of nothing", async () => {
    const w = new World();
    const client = await w.funded();
    await client.takeOut({ asset: 1, amount: ONE, to: "nonsense" });
    expect(action(client, "takeOut").error).toEqual({ code: "ADDRESS_BAD" });
    await client.takeOut({ asset: 1, amount: 0n, to: OUT });
    expect(action(client, "takeOut").error).toEqual({ code: "AMOUNT_BAD" });
    expect(w.count("privateRelay")).toBe(0);
  });
});

describe("swapping", () => {
  async function set() {
    const w = new World();
    const client = await w.funded();
    await w.trader.payIn(2, 50n * ONE);
    return { w, client };
  }

  it("quotes, waits to be confirmed, and swaps", async () => {
    const { w, client } = await set();
    await client.swap({ asset: 1, amount: 20n * ONE });
    expect(action(client, "swap")).toMatchObject({ step: "NEEDS_CONFIRM", getAmount: 2n * ONE });
    expect(w.count("privateSwap")).toBe(0);
    await client.confirmSwap();
    expect(action(client, "swap").step).toBe("DONE");
    await client.sync();
    expect(client.snapshot().balances.map((b) => b.available)).toEqual([80n * ONE, 2n * ONE]);
  });

  it("refuses a quote for another amount or notes", async () => {
    for (const change of [{ getAtoms: "1" }, { makeLeaf: "0".repeat(63) + "1" }, { requireLeaf: "0".repeat(63) + "1" }]) {
      const { w, client } = await set();
      w.meddle.set("privateSwapQuote", (a) => ({ ...a, ...change }));
      await client.swap({ asset: 1, amount: 20n * ONE });
      expect(action(client, "swap").error).toEqual({ code: "SERVER_ANSWER_WRONG" });
    }
  });

  it("says a quote ran out", async () => {
    const { w, client } = await set();
    await client.swap({ asset: 1, amount: 20n * ONE });
    w.pool.time += 200;
    await client.confirmSwap();
    expect(action(client, "swap")).toMatchObject({ step: "FAILED", error: { code: "QUOTE_EXPIRED" } });
    expect(w.count("privateSwap")).toBe(0);
  });

  it("finds a swap whose answer was lost", async () => {
    const { w, client } = await set();
    await client.swap({ asset: 1, amount: 20n * ONE });
    lose(w, "privateSwap");
    await client.confirmSwap();
    expect(action(client, "swap").step).toBe("UNANSWERED");
    await client.tick();
    expect([action(client, "swap").step, w.count("privateSwap"), xlm(client)]).toEqual(["DONE", 1, 80n * ONE]);
  });
});

describe("the way out with no proof", () => {
  it("relays it", async () => {
    const w = new World();
    const client = await w.funded();
    await client.exitNote({ position: client.snapshot().notes[0]!.position, to: OUT });
    expect([action(client, "exitNote").step, xlm(client)]).toEqual(["DONE", 0n]);
  });

  it("hands over the finished call and sees it used", async () => {
    const w = new World();
    const client = await w.funded();
    await client.exitNote({ position: 0, to: OUT, mine: true });
    const found = action(client, "exitNote");
    expect(found).toMatchObject({ step: "EXPORTED", need: "SEND_CALL_YOURSELF", call: { fn: "open_exit" } });
    expect([found.call.args.length, w.count("privateRelay"), xlm(client)]).toEqual([10, 0, 0n]);
    await client.dismiss("exitNote");
    await client.sync();
    expect(xlm(client)).toBe(100n * ONE);
  });
});

export { PrivateFailure };

describe("who a received note says it is from", () => {
  /** The friend pays the member, who has never paid them. */
  async function received() {
    const w = new World();
    const client = await w.ready();
    const code = (await client.revealCode())!.join(" ");
    const mine = await ownReceivingKey({ prover: w.pool.prover, secrets: WalletSecrets.fromCode(code) });
    await w.friend.payIn(XLM, 10n * ONE);
    await w.friend.sync();
    const built = await buildPayment(w.friend.wallet, w.friend.state, {
      to: mine, asset: XLM, amount: 3n * ONE, inputs: w.friend.state.notes.filter((n) => !n.spent), deadline: w.friend.deadline,
    });
    await w.pool.transact(built.spend);
    return { w, client };
  }
  const contacts = () => ({ contacts: [{ userId: FRIEND }] });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("names a contact whose published key made it, marked as a claim, and asks once", async () => {
    const { w, client } = await received();
    w.handlers.people = contacts;
    await client.sync();
    await settle();
    expect(client.snapshot().history[0]).toMatchObject({ type: "RECEIVED", personId: FRIEND, claimed: true });
    await client.sync();
    await settle();
    expect(w.count("contactPrivateReceivingKey")).toBe(1);
  });

  it("says nothing where the key cannot be shown to be theirs, and the sync does not wait", async () => {
    const { w, client } = await received();
    w.handlers.people = contacts;
    w.handlers.contactPrivateReceivingKey = async () => w.friendsKey(new Passkey());
    await client.sync();
    await settle();
    expect(client.snapshot().history[0]!.personId).toBeUndefined();
    const other = await received();
    other.w.handlers.people = () => new Promise(() => {});
    await other.client.sync();
    expect(other.client.snapshot().history[0]).toMatchObject({ type: "RECEIVED", amount: 3n * ONE });
  });
});
