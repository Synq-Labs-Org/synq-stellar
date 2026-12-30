/**
 * LOCAL_UNIT: fixture RPC and in-memory store. Asserts the safe behaviour, so a failure demonstrates the flaw
 * (docs/security/OFFCHAIN_REVIEW.md). A lost send that the RPC can no longer prove either way must not stop every
 * later transaction of the same source once its time bound has passed.
 */
import { describe, expect, it } from "vitest";
import { createPipeline, keypairAuthSigner, keypairEnvelopeSigner, type ActionRequest } from "../../../packages/chain-stellar/src/index.ts";
import { addressEntry, depositScenario, FixtureRpc, memoryStore } from "../../../packages/chain-stellar/test/fixtures.ts";

describe("offchain review: sequence lane", () => {
  it("accepts a new action after an expired, unprovable one", async () => {
    const s = depositScenario();
    const rpc = new FixtureRpc();
    rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
    const pipeline = createPipeline({
      client: rpc.client(), store: memoryStore(), envelopeSigner: keypairEnvelopeSigner(s.source),
      authSigners: [keypairAuthSigner(s.member)], poll: { attempts: 1, intervalMs: 1 },
    });
    const request: ActionRequest = {
      actionKey: "first", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
      auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
    };

    rpc.send = "DROP";
    expect((await pipeline.run(request)).state).toBe("UNKNOWN");

    // Nothing else used this source until the RPC had forgotten the ledgers around the send.
    rpc.send = "ACCEPT";
    rpc.now += 8 * 86_400;
    rpc.oldestCloseTime = rpc.now - 7 * 86_400;

    expect((await pipeline.run({ ...request, actionKey: "second" })).state).toBe("CONFIRMED");
  });

  it("still refuses while the lost one could be included", async () => {
    const s = depositScenario();
    const rpc = new FixtureRpc();
    rpc.recorded = [addressEntry(s.member.publicKey(), s.root)];
    const pipeline = createPipeline({
      client: rpc.client(), store: memoryStore(), envelopeSigner: keypairEnvelopeSigner(s.source),
      authSigners: [keypairAuthSigner(s.member)], poll: { attempts: 1, intervalMs: 1 },
    });
    const request: ActionRequest = {
      actionKey: "first", kind: "DEPOSIT", source: s.source.publicKey(), call: { contract: s.vault, fn: "deposit", args: s.root.args },
      auth: [{ address: s.member.publicKey(), invocation: s.root }], maxFeeStroops: 100_000n,
    };
    rpc.send = "DROP";
    await pipeline.run(request);
    rpc.send = "ACCEPT";
    rpc.now += 120; // exactly the time bound
    await expect(pipeline.run({ ...request, actionKey: "second" })).rejects.toMatchObject({ code: "SEQUENCE_LANE_BUSY" });
  });
});
