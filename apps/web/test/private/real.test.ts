/**
 * The real prover and verifying key, in Node: a payment and a swap made by the web client, checked against a ledger in
 * memory that verifies each proof. The ledger is still a double; no contract code runs.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadArtifacts } from "../../../../packages/private-wallet/src/node.ts";
import { extOf, type Spend } from "../../../../packages/private-wallet/src/xdr.ts";
import { DoublePool, FRIEND, PASSPHRASE, POOL, World, XLM } from "./world.ts";

const ONE = 10_000_000n;
const { prover, verifyingKey } = await loadArtifacts(fileURLToPath(new URL("../../../../privacy/artifacts", import.meta.url)));

class RealPool extends DoublePool {
  override readonly prover = prover as DoublePool["prover"];
  override async head() { return { count: this.leaves.length, root: await prover.root(this.leaves), time: this.time }; }
  async #spend(...spends: Spend[]) {
    const root = await prover.root(this.leaves);
    for (const s of spends) {
      expect(s.inputs[0]).toBe(root);
      expect(await prover.verify(verifyingKey, s.proof, [...s.inputs, extOf(PASSPHRASE, POOL, s.side)])).toBe(true);
    }
    for (const s of spends) {
      this.spent.add(s.inputs[1]!).add(s.inputs[2]!);
      this.leaves.push(s.inputs[3]!, s.inputs[4]!);
      this.sealed.push(...s.side.sealed);
    }
  }
  override async transact(s: Spend) { await this.#spend(s); }
  override async swap(a: Spend, b: Spend) {
    for (const [mine, other] of [[a, b], [b, a]] as const) expect(other.inputs.slice(3, 5)).toContain(mine.side.requireLeaf);
    await this.#spend(a, b);
  }
  override async payIn(_asset: number, amount: bigint, oc: string, sealed: Uint8Array) {
    this.leaves.push(await prover.leaf(_asset, amount.toString(), oc));
    this.sealed.push(sealed);
  }
}

describe("with the real artifacts", () => {
  it("pays and swaps", async () => {
    const w = new World(new RealPool());
    w.verifyingKey = new Uint8Array(verifyingKey);
    const client = await w.funded();
    await client.pay({ asset: 1, amount: 30n * ONE, personId: FRIEND });
    expect(client.snapshot().actions.pay).toMatchObject({ step: "DONE" });
    await w.friend.sync();
    expect(w.friend.total(XLM)).toBe(30n * ONE);
    await w.trader.payIn(2, 50n * ONE);
    await client.swap({ asset: 1, amount: 20n * ONE });
    await client.confirmSwap();
    expect(client.snapshot().actions.swap).toMatchObject({ step: "DONE" });
    await client.sync();
    expect(client.snapshot().balances.map((b) => b.available)).toEqual([50n * ONE, 2n * ONE]);
  }, 120_000);
});
