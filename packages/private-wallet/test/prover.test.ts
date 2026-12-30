/**
 * The wallet against the real prover, when its built files are at hand: SYNC_PRIVATE_ARTIFACTS=<folder>. Skipped
 * otherwise. The pool is still the test double, with the real hashes and the real proof check.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planSpend } from "../src/plan.ts";
import { loadArtifacts } from "../src/node.ts";
import { newRecoveryCode, WalletSecrets } from "../src/secrets.ts";
import { buildPayIn, buildPayment, buildTakeOut, ownReceivingKey, type Wallet } from "../src/spend.ts";
import { emptyState, expect as expectNotes, markPending, type WalletState } from "../src/state.ts";
import { sync, type LedgerNote } from "../src/sync.ts";
import { PASSPHRASE, POOL } from "./support/double.ts";

const directory = process.env.SYNC_PRIVATE_ARTIFACTS ?? "";

describe.skipIf(!directory || !existsSync(join(directory, "manifest.json")))("with the real prover", () => {
  it("pays in, pays, receives and takes out, with real proofs", async () => {
    const { prover, verifyingKey } = await loadArtifacts(directory);
    const target = { passphrase: PASSPHRASE, pool: POOL, verifyingKey };
    const make = (): Wallet => ({ prover, target, secrets: WalletSecrets.fromCode(newRecoveryCode()) });
    const leaves: string[] = [];
    const sealed: Uint8Array[] = [];
    const spent = new Set<string>();
    const ledger = {
      head: async () => ({ count: leaves.length, root: await prover.root(leaves), time: 1000 }),
      isSpent: async (nf: string) => spent.has(nf),
      notes: async (from: number): Promise<LedgerNote[]> => leaves.slice(from).map((leaf, i) => ({ position: from + i, leaf, sealed: sealed[from + i]! })),
    };
    const run = (wallet: Wallet, state: WalletState) => sync(state, { ...wallet, ledger, source: ledger });
    const alice = make();
    const bob = make();
    const payIn = await buildPayIn(alice, { asset: 1, amount: 100n });
    leaves.push(payIn.leaf);
    sealed.push(payIn.sealed);
    let a = await run(alice, expectNotes(emptyState(PASSPHRASE, POOL), payIn.expected));

    const plan = planSpend(a, 1, 30n);
    if (plan.kind !== "spend") throw new Error("expected a spend");
    const pay = await buildPayment(alice, a, { to: await ownReceivingKey(bob), asset: 1, amount: 30n, inputs: plan.inputs, deadline: 2000 });
    a = markPending(a, pay.pending, pay.expected);
    const land = (built: typeof pay) => {
      for (const nf of built.spend.inputs.slice(1, 3)) spent.add(nf);
      leaves.push(...built.spend.inputs.slice(3, 5));
      sealed.push(...built.spend.side.sealed);
    };
    land(pay);
    a = await run(alice, a);
    let b = await run(bob, emptyState(PASSPHRASE, POOL));
    expect([a.notes.find((n) => !n.spent)?.amount, b.notes[0]?.amount]).toEqual([70n, 30n]);

    const out = await buildTakeOut(bob, b, { asset: 1, amount: 30n, recipient: POOL, inputs: b.notes, deadline: 2000 });
    b = markPending(b, out.pending, out.expected);
    land(out);
    b = await run(bob, b);
    expect(b.notes.every((n) => n.spent)).toBe(true);
  }, 120_000);
});
