import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { randomBytes } from "../src/bytes.ts";
import { planSpend } from "../src/plan.ts";
import { KIND, sealNote } from "../src/sealed.ts";
import { buildMerge, buildOpenExit, buildPayIn, buildPayment, buildTakeOut, checkSpend } from "../src/spend.ts";
import { balance, markPending, parseState, serializeState, spendable, type OwnNote, type WalletState } from "../src/state.ts";
import { acceptSwap, askSwap, quoteSwap } from "../src/swap.ts";
import { rescan, type LedgerNote, type NoteSource } from "../src/sync.ts";
import { DoublePool, PASSPHRASE, POOL } from "./support/double.ts";
import { Person, USDC, XLM } from "./support/wallet.ts";

const OUT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const code = (name: string) => expect.objectContaining({ code: name });

async function world() {
  const pool = new DoublePool();
  const alice = new Person(pool);
  const bob = new Person(pool);
  await alice.payIn(XLM, 100n);
  await alice.sync();
  await bob.sync();
  return { pool, alice, bob };
}
const planned = (who: Person, asset: number, total: bigint) => {
  const plan = planSpend(who.state, asset, total);
  if (plan.kind !== "spend") throw new Error("expected a spend");
  return plan.inputs;
};
async function pay(from: Person, to: Person, amount: bigint, asset = XLM) {
  const built = await buildPayment(from.wallet, from.state, { to: await to.key(), asset, amount, inputs: planned(from, asset, amount), deadline: from.deadline });
  from.mark(built);
  return built;
}

describe("paying", () => {
  it("moves money, and each side finds it by scanning", async () => {
    const { pool, alice, bob } = await world();
    const built = await pay(alice, bob, 30n);
    expect(built.spend.inputs[5]).toBe("0".repeat(64));
    expect(built.spend.inputs[6]).toBe("0".repeat(64));
    expect(balance(alice.state, XLM)).toEqual({ available: 0n, pending: 100n });
    await pool.transact(built.spend);
    await alice.sync();
    await bob.sync();
    expect([alice.total(XLM), bob.total(XLM)]).toEqual([70n, 30n]);
    expect(alice.state.pending).toEqual([]);
    expect(bob.state.notes[0]).toMatchObject({ kind: KIND.payment, amount: 30n, position: 1 });
  });

  it("takes out, with the fee on top", async () => {
    const { pool, alice } = await world();
    const built = await buildTakeOut(alice.wallet, alice.state, { asset: XLM, amount: 40n, fee: 2n, relayer: OUT, recipient: OUT, inputs: planned(alice, XLM, 42n), deadline: alice.deadline });
    alice.mark(built);
    await pool.transact(built.spend);
    await alice.sync();
    expect(alice.total(XLM)).toBe(58n);
    expect(pool.held.get(XLM)).toBe(58n);
  });

  it("is rebuilt from the code alone", async () => {
    const { pool, alice, bob } = await world();
    await pool.transact((await pay(alice, bob, 30n)).spend);
    for (const person of [alice, bob]) {
      const again = new Person(pool, person.code);
      await again.sync();
      await person.sync();
      expect(again.state.notes).toEqual(person.state.notes);
    }
    expect(parseState(serializeState(alice.state))).toEqual(alice.state);
  });
});

describe("one note, one spend", () => {
  it("never plans a note that is in flight", async () => {
    const { alice, bob } = await world();
    const built = await pay(alice, bob, 30n);
    expect(() => planSpend(alice.state, XLM, 1n)).toThrow(code("WAITING_FOR_PENDING"));
    expect(() => alice.mark(built)).toThrow(code("PAYMENT_PENDING"));
    expect(() => markPending(alice.state, { ...built.pending, paymentId: "other" })).toThrow(code("NOTE_PENDING"));
  });

  it("frees the note only once ledger time is past the deadline and it is unspent", async () => {
    const { pool, alice, bob } = await world();
    const built = await pay(alice, bob, 30n);
    pool.time = built.pending.deadline;
    await alice.sync();
    expect(alice.state.pending).toHaveLength(1);
    pool.time += 1;
    await alice.sync();
    expect(alice.state.pending).toEqual([]);
    expect(spendable(alice.state, XLM)).toHaveLength(1);
    await expect(pool.transact(built.spend)).rejects.toThrow("too late");
  });

  it("survives a lost answer and a repeated send", async () => {
    const { pool, alice, bob } = await world();
    const built = await pay(alice, bob, 30n);
    await pool.transact(built.spend);
    await expect(pool.transact(built.spend)).rejects.toThrow("already spent");
    pool.time = built.pending.deadline + 100;
    await alice.sync();
    expect([alice.total(XLM), alice.state.pending.length]).toEqual([70n, 0]);
    expect(() => markPending(alice.state, built.pending)).toThrow(code("NOTE_SPENT"));
  });

  it("seals the same notes again under the same payment id", async () => {
    const { alice, bob } = await world();
    const paymentId = randomBytes(16);
    const build = async () => buildPayment(alice.wallet, alice.state, { to: await bob.key(), asset: XLM, amount: 30n, inputs: planned(alice, XLM, 30n), deadline: alice.deadline, paymentId });
    const [a, b] = [await build(), await build()];
    expect(a.spend.inputs.slice(3, 5)).toEqual(b.spend.inputs.slice(3, 5));
  });
});

describe("merging", () => {
  it("says so, merges, then pays", async () => {
    const pool = new DoublePool();
    const alice = new Person(pool);
    const bob = new Person(pool);
    for (const amount of [10n, 20n, 30n, 40n]) await alice.payIn(XLM, amount);
    await alice.sync();
    let merges = 0;
    for (;;) {
      const plan = planSpend(alice.state, XLM, 95n);
      if (plan.kind === "spend") break;
      expect(plan.mergesNeeded).toBe(2 - merges);
      const built = await buildMerge(alice.wallet, alice.state, { inputs: plan.inputs, deadline: alice.deadline });
      alice.mark(built);
      await pool.transact(built.spend);
      await alice.sync();
      merges++;
    }
    await bob.sync();
    await pool.transact((await pay(alice, bob, 95n)).spend);
    await bob.sync();
    await alice.sync();
    expect([merges, bob.total(XLM), alice.total(XLM)]).toEqual([2, 95n, 5n]);
  });

  it("plans only what it has, and never more than two notes", () => {
    const note = (amount: bigint, position: number): OwnNote => ({ position, asset: XLM, amount, rho: "", nullifier: `${position}`, spent: false, kind: KIND.payment, sender: "", paymentId: "", memo: "" });
    fc.assert(fc.property(fc.array(fc.bigInt({ min: 1n, max: 1000n }), { maxLength: 12 }), fc.bigInt({ min: 1n, max: 5000n }), (amounts, total) => {
      let state: WalletState = { network: PASSPHRASE, pool: POOL, leaves: [], root: "", pending: [], expected: [], notes: amounts.map(note) };
      const have = amounts.reduce((a, b) => a + b, 0n);
      if (have < total) return void expect(() => planSpend(state, XLM, total)).toThrow(code("NOT_ENOUGH"));
      // Merging always ends, and nothing is made or lost on the way.
      for (let step = 0; step <= amounts.length; step++) {
        const plan = planSpend(state, XLM, total);
        const sum = plan.inputs.reduce((s, n) => s + n.amount, 0n);
        expect(plan.inputs.length).toBeLessThanOrEqual(2);
        expect(new Set(plan.inputs.map((n) => n.position)).size).toBe(plan.inputs.length);
        if (plan.kind === "spend") return void expect(sum - plan.change).toBe(total);
        state = { ...state, notes: [...state.notes.filter((n) => !plan.inputs.includes(n)), note(sum, 100 + step)] };
        expect(state.notes.reduce((s, n) => s + n.amount, 0n)).toBe(have);
      }
      throw new Error("never enough in two notes");
    }), { numRuns: 500 });
  });

  it("keeps every unit through random payments, lost sends and repeats", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.record({
      who: fc.nat(2), to: fc.nat(2), amount: fc.bigInt({ min: 1n, max: 200n }), fate: fc.constantFrom("lands", "lost", "twice", "answerLost"),
    }), { maxLength: 15 }), async (steps) => {
      const pool = new DoublePool();
      const people = [new Person(pool), new Person(pool), new Person(pool)];
      const model = [100n, 200n, 50n];
      for (const [i, p] of people.entries()) await p.payIn(XLM, model[i]!);
      for (const step of steps) {
        const from = people[step.who]!;
        await from.sync();
        if (step.amount > from.total(XLM)) continue;
        let plan = planSpend(from.state, XLM, step.amount);
        while (plan.kind === "merge") {
          const merge = await buildMerge(from.wallet, from.state, { inputs: plan.inputs, deadline: from.deadline });
          from.mark(merge);
          await pool.transact(merge.spend);
          await from.sync();
          plan = planSpend(from.state, XLM, step.amount);
        }
        const built = await pay(from, people[step.to]!, step.amount);
        if (step.fate !== "lost") {
          await pool.transact(built.spend);
          model[step.who]! -= step.amount;
          model[step.to]! += step.amount;
        }
        if (step.fate === "twice") await expect(pool.transact(built.spend)).rejects.toThrow();
        // The wallet cannot tell a lost send from a slow one, and waits for the deadline.
        if (step.fate === "lost") {
          await from.sync();
          expect(from.state.pending).toHaveLength(1);
          pool.time += 601;
        }
      }
      for (const [i, p] of people.entries()) {
        await p.sync();
        expect(p.total(XLM)).toBe(model[i]);
        const again = new Person(pool, p.code);
        await again.sync();
        expect(again.total(XLM)).toBe(model[i]);
      }
    }), { numRuns: 25 });
  }, 60_000);
});

describe("a lying server", () => {
  const lying = (pool: DoublePool, change: (notes: LedgerNote[]) => LedgerNote[]): NoteSource =>
    ({ notes: async (from) => change((await pool.notes(from)).map((n) => ({ ...n }))) });

  async function funded() {
    const w = await world();
    await w.pool.transact((await pay(w.alice, w.bob, 30n)).spend);
    return w;
  }

  it.each([
    ["a changed leaf", (n: LedgerNote[]) => n.map((x) => x.position === 1 ? { ...x, leaf: "05".repeat(32) } : x), "NOTES_WRONG"],
    ["swapped positions", (n: LedgerNote[]) => n.map((x) => x.position > 0 ? { ...x, position: 3 - x.position } : x), "NOTES_WRONG"],
    ["a gap", (n: LedgerNote[]) => n.filter((x) => x.position !== 1), "NOTES_INCOMPLETE"],
    ["nothing", () => [], "NOTES_INCOMPLETE"],
    ["two answers for one place", (n: LedgerNote[]) => [...n, ...n.map((x) => ({ ...x, leaf: "05".repeat(32) }))], "NOTES_CONFLICT"],
  ])("is noticed: %s", async (_name, change, expected) => {
    const { pool, bob } = await funded();
    await expect(bob.sync(lying(pool, change))).rejects.toThrow(code(expected));
    expect(bob.state.notes).toEqual([]);
    await bob.sync();
    expect(bob.total(XLM)).toBe(30n);
  });

  it("cannot invent money with repeats, extra notes or forged messages", async () => {
    const { pool, bob } = await funded();
    const key = await bob.key();
    const forged = sealNote({ kind: KIND.payment, asset: XLM, amount: 1_000_000n, rho: "07".repeat(32), sender: key.owner, paymentId: randomBytes(16), memo: new Uint8Array(0) }, key.viewPublic);
    await bob.sync(lying(pool, (n) => [...n.map((x) => x.position === 0 ? { ...x, sealed: forged } : x), ...n, { position: 99, leaf: "05".repeat(32), sealed: forged }]));
    expect(bob.total(XLM)).toBe(30n);
    expect(bob.state.notes).toHaveLength(1);
  });

  it("can hide a payment behind a wrong message, which a rescan finds", async () => {
    const { pool, bob } = await funded();
    await bob.sync(lying(pool, (n) => n.map((x) => ({ ...x, sealed: new Uint8Array(176) }))));
    expect(bob.total(XLM)).toBe(0n);
    bob.state = await rescan(bob.state, { ...bob.wallet, ledger: pool, source: pool });
    expect(bob.total(XLM)).toBe(30n);
  });

  it("cannot hide the wallet's own change or pay-in", async () => {
    const { pool, alice } = await funded();
    await alice.sync(lying(pool, (n) => n.map((x) => ({ ...x, sealed: new Uint8Array(176) }))));
    expect(alice.total(XLM)).toBe(70n);
  });

  it("is refused when the ledger itself seems to go back", async () => {
    const { pool, bob } = await funded();
    await bob.sync();
    pool.leaves.pop();
    await expect(bob.sync()).rejects.toThrow(code("LEDGER_BEHIND"));
  });
});

describe("before a proof leaves the device", () => {
  it("is checked against what was asked and against the key", async () => {
    const { alice, bob } = await world();
    const built = await buildPayment(alice.wallet, alice.state, { to: await bob.key(), asset: XLM, amount: 1n, inputs: planned(alice, XLM, 1n), deadline: alice.deadline });
    const [root, nf1, , cm1, cm2] = built.spend.inputs as string[];
    const want = { root: root!, nullifiers: [nf1!], commitments: [cm1!, cm2!], pubOut: 0n, pubAsset: 0 };
    await checkSpend(alice.wallet, built.spend, want);
    await expect(checkSpend(alice.wallet, built.spend, { ...want, commitments: [cm2!, cm1!] })).rejects.toThrow(code("PROOF_NOT_AS_ASKED"));
    await expect(checkSpend(alice.wallet, { ...built.spend, side: { ...built.spend.side, deadline: 5 } }, want)).rejects.toThrow(code("PROOF_INVALID"));
  });

  it("refuses sums that do not add up and notes that are not on the ledger", async () => {
    const { alice, bob } = await world();
    const [note] = planned(alice, XLM, 1n);
    const to = await bob.key();
    await expect(buildPayment(alice.wallet, alice.state, { to, asset: XLM, amount: 101n, inputs: [note!], deadline: alice.deadline })).rejects.toThrow(code("AMOUNT_BAD"));
    await expect(buildPayment(alice.wallet, alice.state, { to, asset: XLM, amount: 1n, inputs: [{ ...note!, amount: 500n }], deadline: alice.deadline })).rejects.toThrow(code("NOTE_NOT_IN_LEDGER"));
    await expect(buildPayment(alice.wallet, alice.state, { to, asset: XLM, amount: 1n, inputs: [note!, note!], deadline: alice.deadline })).rejects.toThrow(code("INPUTS_BAD"));
  });
});

describe("open exit", () => {
  it("pays the named address once, with no proof", async () => {
    const { pool, alice } = await world();
    const exit = await buildOpenExit(alice.wallet, alice.state, alice.state.notes[0]!, OUT);
    await expect(pool.openExit({ ...exit, to: POOL })).rejects.toThrow("bad signature");
    await pool.openExit(exit);
    await expect(pool.openExit(exit)).rejects.toThrow("already spent");
    await alice.sync();
    expect(alice.total(XLM)).toBe(0n);
  });
});

describe("swap", () => {
  async function market() {
    const w = await world();
    const trader = w.bob;
    await trader.payIn(USDC, 500n);
    await trader.sync();
    await w.alice.sync();
    const ask = await askSwap(w.alice.wallet, { giveAsset: XLM, giveAmount: 40n, getAsset: USDC, getAmount: 8n });
    const quoted = await quoteSwap(trader.wallet, trader.state, ask, { inputs: planned(trader, USDC, 8n), deadline: trader.deadline });
    trader.mark(quoted.built);
    return { ...w, trader, ask, ...quoted, quoted: quoted.built.pending.paymentId };
  }
  const accept = (w: Awaited<ReturnType<typeof market>>, quote = w.quote, ask = w.ask) =>
    acceptSwap(w.alice.wallet, w.alice.state, ask, quote, { inputs: planned(w.alice, XLM, 40n), now: w.pool.time });

  it("goes through whole, and neither half alone", async () => {
    const w = await market();
    const mine = await accept(w);
    expect(w.quoted).not.toBe(mine.pending.paymentId);
    w.alice.mark(mine);
    await expect(w.pool.transact(mine.spend)).rejects.toThrow("swap side alone");
    await expect(w.pool.transact(w.quote.side)).rejects.toThrow("swap side alone");
    await w.pool.swap(mine.spend, w.quote.side);
    await w.alice.sync();
    await w.trader.sync();
    expect([w.alice.total(XLM), w.alice.total(USDC), w.trader.total(XLM), w.trader.total(USDC)]).toEqual([60n, 8n, 40n, 492n]);
    const again = new Person(w.pool, w.alice.code);
    await again.sync();
    expect([again.total(XLM), again.total(USDC)]).toEqual([60n, 8n]);
  });

  it("refuses a quote that is not exactly what was asked", async () => {
    const w = await market();
    const side = w.quote.side;
    await expect(accept(w, w.quote, { ...w.ask, getAmount: 9n })).rejects.toThrow(code("QUOTE_WRONG_NOTE"));
    await expect(accept(w, w.quote, { ...w.ask, getAsset: XLM, giveAsset: USDC })).rejects.toThrow(code("QUOTE_WRONG_NOTE"));
    await expect(accept(w, w.quote, { ...w.ask, giveAmount: 41n })).rejects.toThrow(code("QUOTE_WRONG_DEMAND"));
    await expect(accept(w, { ...w.quote, rho: "04".repeat(32) })).rejects.toThrow(code("QUOTE_WRONG_DEMAND"));
    await expect(accept(w, { ...w.quote, side: { ...side, side: { ...side.side, sealed: [new Uint8Array(176), side.side.sealed[1]] } } })).rejects.toThrow(code("QUOTE_UNREADABLE"));
    await expect(accept(w, { ...w.quote, side: { ...side, side: { ...side.side, deadline: side.side.deadline + 1 } } })).rejects.toThrow(code("PROOF_INVALID"));
    await expect(accept(w, { ...w.quote, side: { ...side, side: { ...side.side, fee: 1n } } })).rejects.toThrow(code("QUOTE_PAYS_OUT"));
    w.pool.time = side.side.deadline - 901;
    await expect(accept(w)).rejects.toThrow(code("QUOTE_TOO_LONG"));
    w.pool.time = side.side.deadline;
    await expect(accept(w)).rejects.toThrow(code("QUOTE_EXPIRED"));
  });
});

describe("pay in", () => {
  it("makes the leaf the pool will make", async () => {
    const { pool, alice } = await world();
    const built = await buildPayIn(alice.wallet, { asset: USDC, amount: 9n });
    await pool.payIn(USDC, 9n, built.oc, built.sealed);
    expect(pool.leaves.at(-1)).toBe(built.leaf);
    await alice.sync();
    expect(alice.total(USDC)).toBe(9n);
  });
});

