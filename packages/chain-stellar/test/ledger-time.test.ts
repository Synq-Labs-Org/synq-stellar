/** LOCAL_UNIT: the network's close time, and what a signature's life comes to at 2.5, 5 and 6 seconds. */
import { describe, expect, it } from "vitest";
import { boundedLedgerMs, ledgersFor } from "@sync-stellar/domain";
import { createPipeline, keypairAuthSigner, keypairEnvelopeSigner, ledgerMs, type RpcPort } from "../src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, memoryStore } from "./fixtures.ts";

const timing = (value: unknown) => ({ val: { configSetting: { contractScpTiming: { ledgerTargetCloseTimeMilliseconds: value } } } });

class TimedRpc extends FixtureRpc {
  target: unknown = 5000;
  reads = 0;
  down = false;
  override asPort(): RpcPort {
    return {
      ...super.asPort(),
      getLedgerEntries: (async () => {
        this.reads += 1;
        if (this.down) throw new Error("FIXTURE node down");
        return { latestLedger: this.ledger, entries: [timing(this.target)] };
      }) as unknown as RpcPort["getLedgerEntries"],
    };
  }
}

describe("the network's close time", () => {
  it.each([[2500, 72], [5000, 36], [6000, 30]])("gives a signature the same minutes at %i ms a ledger", async (target, ledgers) => {
    const s = depositScenario();
    const rpc = new TimedRpc();
    rpc.target = target;
    rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
    let until = 0;
    const auth = keypairAuthSigner(s.member);
    const pipeline = createPipeline({
      client: rpc.client(), store: memoryStore(), envelopeSigner: keypairEnvelopeSigner(s.source), poll: { attempts: 2, intervalMs: 1 },
      authSigners: [{ address: auth.address, signAuthEntry: (entry, last, passphrase) => { until = last; return auth.signAuthEntry(entry, last, passphrase); } }],
    });
    await pipeline.run({
      actionKey: "timed", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
      auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
    });
    // Two minutes wanted and one of margin, whatever a ledger takes.
    expect(until - rpc.ledger).toBe(ledgers);
    expect(ledgers * target).toBe(180_000);
  });

  it("is held to its bounds, so that a wrong node cannot stretch a signature far", () => {
    expect([1, 100, 2500, 60_000].map(boundedLedgerMs)).toEqual([2000, 2000, 2500, 10_000]);
    expect([0, -5, 2.5, Number.NaN, "2500", undefined].map(boundedLedgerMs)).toEqual(Array(6).fill(5000));
    expect(ledgersFor(120, boundedLedgerMs(1))).toBe(60);
  });

  it("is kept for five minutes, and a node that cannot say holds nothing up", async () => {
    const rpc = new TimedRpc();
    const client = rpc.client();
    rpc.down = true;
    expect(await ledgerMs(client, 0)).toBe(5000);
    rpc.down = false;
    rpc.target = 2500;
    expect(await ledgerMs(client, 1_000)).toBe(5000);
    expect(await ledgerMs(client, 31_000)).toBe(2500);
    expect(await ledgerMs(client, 32_000)).toBe(2500);
    expect(rpc.reads).toBe(2);
    rpc.down = true;
    expect(await ledgerMs(client, 400_000)).toBe(2500);
  });
});
