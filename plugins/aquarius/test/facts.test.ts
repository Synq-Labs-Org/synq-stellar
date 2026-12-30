// LOCAL_UNIT: recorded TESTNET_READ fixture server. Nothing here talks to the network.
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { AQUARIUS_POOL, AQUARIUS_REVIEWED_ON, CODE_OWNER, CONCENTRATED_RELEASE_HASH, FEE_BPS, TICK_SPACING, TOKEN0, TOKEN1, readAquariusPoolFacts } from "../src/index.ts";
import { badExternalRef, fixture, fixtureServer } from "./fixture-server.ts";

describe("readAquariusPoolFacts", () => {
  it("reads the pinned pool facts from the recorded fixture", async () => {
    const nowSec = Number(fixture.closeTime) + 5;
    const facts = await readAquariusPoolFacts(fixtureServer(), { now: () => nowSec });
    expect(facts.protocol).toBe("aquarius");
    expect(facts.kind).toBe("CONCENTRATED");
    expect(facts.network).toBe("TEST");
    expect(facts.address).toBe(AQUARIUS_POOL);
    expect(facts.reviewedOn).toBe(AQUARIUS_REVIEWED_ON);
    expect(facts.codeChanged).toBe(false);
    expect(facts.codeHash).toBe(CONCENTRATED_RELEASE_HASH);
    expect(facts.pinnedCodeHash).toBe(CONCENTRATED_RELEASE_HASH);
    expect(facts.token0).toBe(TOKEN0);
    expect(facts.token1).toBe(TOKEN1);
    expect(facts.feeBps).toBe(FEE_BPS);
    expect(facts.tickSpacing).toBe(TICK_SPACING);
    expect(facts.admin).toBe(CODE_OWNER);
    expect(facts.reserve0).toBeTypeOf("bigint");
    expect(facts.reserve1).toBeTypeOf("bigint");
    expect(facts.activeLiquidity).toBeTypeOf("bigint");
    expect(facts.totalShares).toBeTypeOf("bigint");
    expect(facts.killed).toBe(false);
    expect(facts.emergencyMode).toBe(true);
    expect(facts.closeTime).toBe(BigInt(fixture.closeTime));
    expect(facts.observedTime).toBe(BigInt(nowSec));
    // Figures that need another source or are not read are null, never 0.
    expect(facts.depositKilled).toBeNull();
    expect(facts.balanceCheck).toBeNull();
    expect(facts.valueUsdAtoms).toBeNull();
    expect(facts.offMarketBps).toBeNull();
    expect(facts.depth1Pct).toBeNull();
    expect(facts.volume).toBeNull();
    expect(facts.feeIncome).toBeNull();
    expect(facts.rewards).toBeNull();
    expect(facts.adminBehind).toBeNull();
    expect(facts.ageFirstSeen).toBeNull();
    expect(facts.missing.length).toBeGreaterThan(0);
  });

  it("reports code changed when the pool release hash differs from our pin", async () => {
    const newHash = Buffer.alloc(32, 0xaa);
    const server = fixtureServer({
      simulation: (call, original) => {
        if (call.fn === "get_active_release") {
          const native = scValToNative(original) as [bigint, Record<string, Uint8Array>];
          const map = new Map(Object.entries(native[1]));
          map.set("Concentrated", newHash);
          const entries = [...map.entries()].map(([key, value]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: xdr.ScVal.scvBytes(value) }));
          return { retval: xdr.ScVal.scvVec([xdr.ScVal.scvU64(native[0]), xdr.ScVal.scvMap(entries)]) };
        }
        return undefined;
      },
    });
    const facts = await readAquariusPoolFacts(server, { now: () => Number(fixture.closeTime) });
    expect(facts.codeChanged).toBe(true);
    expect(facts.codeNote).toBe("this pool's code changed");
    expect(facts.codeHash).toBe(newHash.toString("hex"));
    expect(facts.pinnedCodeHash).toBe(CONCENTRATED_RELEASE_HASH);
    expect(facts.reserve0).toBeNull();
    expect(facts.reserve1).toBeNull();
    expect(facts.activeLiquidity).toBeNull();
  });

  it("reports code changed when the external reference owner changes", async () => {
    const server = fixtureServer({
      instance: (contract, instance) => {
        if (contract !== AQUARIUS_POOL) return instance;
        return new xdr.ScContractInstance({
          executable: badExternalRef(TOKEN0, "amm.concentrated"),
          storage: instance.storage,
        });
      },
    });
    const facts = await readAquariusPoolFacts(server, { now: () => Number(fixture.closeTime) });
    expect(facts.codeChanged).toBe(true);
    expect(facts.codeNote).toBe("this pool's code changed");
    expect(facts.reserve0).toBeNull();
  });

  it("says that new code is waiting, not that it changed, and shows no figure", async () => {
    const server = fixtureServer({
      simulation: (call) => (call.fn === "get_pending_release" ? { retval: xdr.ScVal.scvU32(6) } : undefined),
    });
    const facts = await readAquariusPoolFacts(server, { now: () => Number(fixture.closeTime) });
    expect(facts).toMatchObject({ codeChanged: false, codePending: true, codeNote: "a change of this pool's code is waiting", codeHash: null, reserve0: null, killed: null });
  });

  it("reports killed swap state when swaps are switched off", async () => {
    const server = fixtureServer({
      simulation: (call) => (call.fn === "get_is_killed_swap" ? { retval: nativeToScVal(true) } : undefined),
    });
    const facts = await readAquariusPoolFacts(server, { now: () => Number(fixture.closeTime) });
    expect(facts.codeChanged).toBe(false);
    expect(facts.killed).toBe(true);
  });
});
