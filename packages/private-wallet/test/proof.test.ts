import { x25519 } from "@noble/curves/ed25519";
import { describe, expect, it } from "vitest";
import { toHex } from "../src/bytes.ts";
import { asProof, checkProof, PROOF_FORMAT, proofCode, readProof, type PaymentProof } from "../src/proof.ts";
import { askPaymentId, openAsk, sealAsk } from "../src/requests.ts";
import { openNote } from "../src/sealed.ts";
import { buildPayment } from "../src/spend.ts";
import { DoublePool, PASSPHRASE, POOL } from "./support/double.ts";
import { Person, XLM } from "./support/wallet.ts";

/** Ann pays Bob privately with a request's payment ID, on test doubles. */
async function paid() {
  const pool = new DoublePool();
  const [ann, bob] = [new Person(pool), new Person(pool)];
  await ann.payIn(XLM, 100n);
  await ann.sync();
  const paymentId = askPaymentId("part-1");
  const built = await buildPayment(ann.wallet, ann.state, {
    to: await bob.key(), asset: XLM, amount: 30n, inputs: ann.state.notes, deadline: ann.deadline, paymentId,
  });
  ann.mark(built);
  await pool.transact(built.spend);
  await ann.sync();
  await bob.sync();
  const note = bob.state.notes[0]!;
  const proof: PaymentProof = {
    format: PROOF_FORMAT, network: PASSPHRASE, pool: POOL, position: note.position, asset: XLM, amount: "30",
    owner: (await bob.key()).owner, rho: ann.wallet.secrets.noteRandom(paymentId, 0),
    said: { reader: "Landlord", madeBy: "PAYER", other: "bob", at: "2026-12-30T10:00:00.000Z", txHash: null },
  };
  return { pool, ann, bob, proof, note, paymentId };
}
const ports = (pool: DoublePool) => ({ prover: pool.prover, network: PASSPHRASE, pool: POOL, ledger: pool });

describe("a payment proof", () => {
  it("is found on the ledger from the code and from the file, by either side's making", async () => {
    const { pool, proof, note } = await paid();
    expect(proof.rho).toBe(note.rho);
    for (const text of [proofCode(proof), JSON.stringify(proof, null, 2), proofCode({ ...proof, rho: note.rho, said: { ...proof.said, madeBy: "PAYEE" } })]) {
      expect((await checkProof(text, ports(pool))).status).toBe("ON_LEDGER");
    }
    expect(proofCode(proof)).not.toMatch(/https?:|\//);
  });

  it("fails for any changed fact, another pool, or words added", async () => {
    const { pool, proof, ann } = await paid();
    const status = async (over: Partial<PaymentProof> & Record<string, unknown>) => (await checkProof(JSON.stringify({ ...proof, ...over }), ports(pool))).status;
    expect(await status({ amount: "31" })).toBe("NOT_ON_LEDGER");
    expect(await status({ asset: 2 })).toBe("NOT_ON_LEDGER");
    expect(await status({ owner: (await ann.key()).owner })).toBe("NOT_ON_LEDGER");
    expect(await status({ position: proof.position + 1 })).toBe("NOT_ON_LEDGER");
    expect(await status({ position: 999 })).toBe("NOT_ON_LEDGER");
    expect(await status({ pool: `C${"A".repeat(55)}` })).toBe("OTHER_POOL");
    expect(await status({ network: "Public Global Stellar Network ; September 2015" })).toBe("OTHER_POOL");
    expect(await status({ extra: 1 })).toBe("NOT_A_PROOF");
    expect(await status({ said: { ...proof.said, reader: "" } })).toBe("NOT_A_PROOF");
    for (const junk of ["", "syncproof1.!!!", "{}", "null", "x".repeat(5000)]) expect(readProof(junk)).toBeNull();
    await expect(checkProof(proofCode(proof), { ...ports(pool), ledger: { head: async () => { throw new Error("down"); }, notes: async () => [] } })).rejects.toThrow("down");
  });

  it("holds no key, no recovery word, no nullifier and no other note's opening", async () => {
    const { ann, bob, proof, note, paymentId } = await paid();
    const text = JSON.stringify(proof);
    const change = ann.state.notes.find((n) => !n.spent)!;
    for (const person of [ann, bob]) {
      const secrets = person.wallet.secrets;
      const { nk64, spend64 } = secrets.forProver();
      const derived = await person.wallet.prover.derive(secrets.forProver());
      for (const secret of [nk64, spend64, derived.nk, toHex(secrets.viewSecret()), toHex(secrets.oneTimeSeed(0)), ...person.code.split(" ").map((w) => `"${w}"`)]) {
        expect(text).not.toContain(secret);
      }
      for (const n of person.state.notes) expect(text).not.toContain(n.nullifier);
    }
    for (const other of [change.rho, ann.wallet.secrets.noteRandom(paymentId, 1)]) expect(text).not.toContain(other);
    expect(Object.keys(asProof(proof)!).sort()).toEqual(["amount", "asset", "format", "network", "owner", "pool", "position", "rho", "said"]);
    expect(note.rho).toBe(proof.rho);
  });

  it("opens no sealed message and finds no other note for a reader who tries", async () => {
    const { pool, proof } = await paid();
    for (const [position, sealed] of pool.sealed.entries()) {
      // Nothing in the proof is a view key.
      expect(openNote(sealed, Buffer.from(proof.rho, "hex"), x25519.getPublicKey(Buffer.from(proof.rho, "hex")))).toBeNull();
      const same = await pool.prover.leaf(proof.asset, proof.amount, await pool.prover.oc(proof.owner, proof.rho));
      expect(pool.leaves[position] === same).toBe(position === proof.position);
    }
  });
});

describe("a private request's words", () => {
  const place = { passphrase: PASSPHRASE, partId: "p1", requesterId: "ann", payerId: "bob" };
  const ask = { asset: XLM, amount: 30n, title: "Dinner" };

  it("open for the two it is between and nobody else, only where they were made", async () => {
    const pool = new DoublePool();
    const [ann, bob, eve] = [new Person(pool), new Person(pool), new Person(pool)];
    const view = (p: Person) => p.wallet.secrets;
    const sealed = sealAsk(ask, place, view(ann).viewSecret(), view(bob).viewPublic());
    expect(sealed).toMatch(/^[A-Za-z0-9_-]{40,2000}$/);
    expect(openAsk(sealed, place, view(bob).viewSecret(), view(ann).viewPublic())).toEqual(ask);
    expect(openAsk(sealed, place, view(ann).viewSecret(), view(bob).viewPublic())).toEqual(ask);
    expect(openAsk(sealed, place, view(eve).viewSecret(), view(ann).viewPublic())).toBeNull();
    expect(openAsk(sealed, place, view(bob).viewSecret(), view(eve).viewPublic())).toBeNull();
    for (const moved of [{ ...place, partId: "p2" }, { ...place, requesterId: "eve" }, { ...place, payerId: "eve" }, { ...place, passphrase: "other" }]) {
      expect(openAsk(sealed, moved, view(bob).viewSecret(), view(ann).viewPublic())).toBeNull();
    }
    expect(openAsk(`${sealed.slice(0, -2)}AA`, place, view(bob).viewSecret(), view(ann).viewPublic())).toBeNull();
    expect(Buffer.from(sealed, "base64url").toString("latin1")).not.toContain("Dinner");
    // The longest words and the shortest make the same size.
    const longest = sealAsk({ asset: XLM, amount: (1n << 64n) - 1n, title: "\u{1F35C}".repeat(140) }, place, view(ann).viewSecret(), view(bob).viewPublic());
    expect(longest.length).toBe(sealed.length);
  });

  it("give one payment ID per part, so that the same leaf is made again", async () => {
    expect(askPaymentId("p1")).toEqual(askPaymentId("p1"));
    expect(askPaymentId("p1")).not.toEqual(askPaymentId("p2"));
    expect(askPaymentId("p1")).toHaveLength(16);
  });
});
