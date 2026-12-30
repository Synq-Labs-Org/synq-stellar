// LOCAL_UNIT: all successful reads are served from fixtures/testnet-read.json, recorded from real testnet
// reads and labelled TESTNET_READ. The fake never touches the network.
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  AQUARIUS_POOL, CONFIG_CONTRACT, CONFIG_WASM_HASH, CONCENTRATED_RELEASE_HASH, DECIMALS, FEE_BPS, MANIFEST,
  TOKEN0, TOKEN1, XLM, readDepth, readPool, quoteSwap, type AquariusRpc,
} from "../src/index.ts";
import { badExternalRef, fixture, fixtureServer, type Call, type SimOverride } from "./fixture-server.ts";

const NOW = Number(fixture.closeTime);
const read = (server: AquariusRpc) => readPool(server, { now: () => NOW });
const quote = (server: AquariusRpc, direction: "XLM_TO_USDC" | "USDC_TO_XLM", amountIn: bigint) =>
  quoteSwap(server, direction, amountIn, { now: () => NOW });

function recorded(fn: string, args: readonly string[] = []): unknown {
  const match = fixture.simulations.find((s) => s.contract === AQUARIUS_POOL && s.fn === fn && s.args.length === args.length && s.args.every((a, i) => a === args[i]));
  if (!match) throw new Error(`fixture has no ${fn}`);
  return scValToNative(xdr.ScVal.fromXDR(match.retval, "hex"));
}

function override(fn: string, build: (call: Call, original: xdr.ScVal) => SimOverride): AquariusRpc {
  return fixtureServer({ simulation: (call, original) => (call.fn === fn ? build(call, original) : undefined) });
}

describe("aquarius fixture provenance", () => {
  it("is explicitly labelled as recorded testnet reads, not live evidence", () => {
    expect(fixture.evidenceClass).toBe("TESTNET_READ");
    expect(fixture.label).toMatch(/recorded from real testnet reads/i);
    expect(fixture.label).toMatch(/not live evidence/i);
    expect(fixture.rpcUrl).toBe("https://soroban-testnet.stellar.org");
    expect(fixture.method).toMatch(/no signature, no submission/i);
    expect(fixture.network.passphrase).toBe("Test SDF Network ; September 2015");
    expect(fixture.pool).toBe(AQUARIUS_POOL);
    expect(MANIFEST.contracts.map((c) => c.address)).toContain(AQUARIUS_POOL);
  });
});

describe("aquarius read-only pool client", () => {
  it("reads the pinned pool, code release, token order and decimals", async () => {
    const pool = await read(fixtureServer());
    expect(pool).toMatchObject({
      pool: AQUARIUS_POOL, codeHash: CONCENTRATED_RELEASE_HASH, configContract: CONFIG_CONTRACT,
      configWasmHash: CONFIG_WASM_HASH, release: 5, token0: TOKEN0, token1: TOKEN1,
      decimals0: DECIMALS[0], decimals1: DECIMALS[1], symbols: ["USDC", "native"],
      poolType: "concentrated", feeBps: FEE_BPS, tickSpacing: 60, version: 230, killed: false,
      emergencyMode: true, closeTime: BigInt(fixture.closeTime),
    });
    expect(pool.reserve0).toBe(recorded("get_reserves") instanceof Array ? (recorded("get_reserves") as bigint[])[0] : -1n);
    expect(pool.reserve1).toBe((recorded("get_reserves") as bigint[])[1]);
    expect(pool.ledger).toBeGreaterThanOrEqual(fixture.ledger);
    expect(Object.values(pool.digests).every((d) => /^[0-9a-f]{64}$/.test(d))).toBe(true);
  });

  it("quotes both directions from recorded estimates without trusting an API", async () => {
    const amount = 100_000_000n;
    const args = [nativeToScVal(1, { type: "u32" }).toXDR("hex"), nativeToScVal(0, { type: "u32" }).toXDR("hex"), nativeToScVal(amount, { type: "u128" }).toXDR("hex")];
    const sellXlm = await quote(fixtureServer(), "XLM_TO_USDC", amount);
    expect(sellXlm).toMatchObject({
      direction: "XLM_TO_USDC", tokenIn: XLM, tokenOut: TOKEN0, inIndex: 1, outIndex: 0,
      amountIn: amount, amountOut: recorded("estimate_swap", args),
      pool: AQUARIUS_POOL, codeHash: CONCENTRATED_RELEASE_HASH, feeBps: 30, tickSpacing: 60,
      reserveIn: sellXlm.reserve1, reserveOut: sellXlm.reserve0,
    });
    expect(sellXlm.quoteDigest).toMatch(/^[0-9a-f]{64}$/);
    const buyXlm = await quote(fixtureServer(), "USDC_TO_XLM", amount);
    expect(buyXlm).toMatchObject({ direction: "USDC_TO_XLM", tokenIn: TOKEN0, tokenOut: XLM, inIndex: 0, outIndex: 1, amountIn: amount });
    expect(buyXlm.amountOut).toBeGreaterThan(0n);
  });

  it("reports depth and marginal impact from one consistent snapshot", async () => {
    const depth = await readDepth(fixtureServer(), [
      { direction: "XLM_TO_USDC", amountIn: 10_000_000n },
      { direction: "USDC_TO_XLM", amountIn: 1_000_000_000n },
    ], { now: () => NOW });
    expect(depth.snapshot.pool).toBe(AQUARIUS_POOL);
    expect(depth.quotes).toHaveLength(2);
    for (const entry of depth.quotes) {
      expect(entry.marginalOut).toBeGreaterThan(0n);
      expect(entry.amountOut).toBeGreaterThan(0n);
      expect(entry.impactBps).toBeGreaterThanOrEqual(0n);
      expect(entry.digest).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("refuses wrong network and changed pool or config code", async () => {
    await expect(read(fixtureServer({ passphrase: "Public Global Stellar Network ; September 2015" }))).rejects.toMatchObject({ code: "NETWORK_MISMATCH" });
    const wasmPool = (contract: string, instance: xdr.ScContractInstance) =>
      contract === AQUARIUS_POOL
        ? new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)), storage: instance.storage })
        : instance;
    await expect(read(fixtureServer({ instance: wasmPool }))).rejects.toMatchObject({ code: "CODE_MISMATCH", detail: { reason: "executable_not_external_ref" } });
    for (const [owner, tag] of [[XLM, "amm.concentrated"], [CONFIG_CONTRACT, "amm.constant"]] as const) {
      await expect(read(fixtureServer({
        instance: (contract, instance) => contract === AQUARIUS_POOL
          ? new xdr.ScContractInstance({ executable: badExternalRef(owner, tag), storage: instance.storage })
          : instance,
      }))).rejects.toMatchObject({ code: "CODE_MISMATCH" });
    }
    await expect(read(fixtureServer({
      instance: (contract, instance) => contract === CONFIG_CONTRACT
        ? new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 9)), storage: instance.storage })
        : instance,
    }))).rejects.toMatchObject({ code: "CODE_MISMATCH", detail: { reason: "config_wasm" } });
  });

  it("refuses a changed, pending or missing release", async () => {
    const changed = (_call: Call, original: xdr.ScVal) => {
      const native = scValToNative(original) as [bigint, Record<string, Uint8Array>];
      const map = new Map(Object.entries(native[1]));
      map.set("Concentrated", Buffer.alloc(32, 7));
      const entries = [...map.entries()].map(([key, value]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: xdr.ScVal.scvBytes(value) }));
      return { retval: xdr.ScVal.scvVec([xdr.ScVal.scvU64(native[0]), xdr.ScVal.scvMap(entries)]) };
    };
    await expect(read(override("get_active_release", changed))).rejects.toMatchObject({ code: "CODE_MISMATCH", detail: { reason: "release_hash" } });
    await expect(read(override("get_active_release", () => ({ retval: xdr.ScVal.scvVec([xdr.ScVal.scvU64(6n), xdr.ScVal.scvMap([])]) })))).rejects.toMatchObject({ code: "CODE_MISMATCH", detail: { reason: "release_number" } });
    await expect(read(override("get_pending_release", () => ({ retval: xdr.ScVal.scvVoid() })))).resolves.toMatchObject({ release: 5 });
    await expect(read(override("get_pending_release", () => ({ retval: xdr.ScVal.scvU32(6) })))).rejects.toMatchObject({ code: "PENDING_RELEASE" });
  });

  it("checks token order, token identity and decimals", async () => {
    const vec = (...tokens: string[]) => xdr.ScVal.scvVec(tokens.map((t) => Address.fromString(t).toScVal()));
    await expect(read(override("get_tokens", () => ({ retval: vec(TOKEN1, TOKEN0) })))).rejects.toMatchObject({ code: "TOKEN_ORDER_MISMATCH" });
    await expect(read(override("get_tokens", () => ({ retval: vec(TOKEN0, TOKEN0) })))).rejects.toMatchObject({ code: "TOKEN_MISMATCH" });
    await expect(read(fixtureServer({
      simulation: (call) => (call.fn === "decimals" && call.contract === TOKEN0 ? { retval: nativeToScVal(6, { type: "u32" }) } : undefined),
    }))).rejects.toMatchObject({ code: "TOKEN_DECIMALS_MISMATCH" });
    await expect(read(fixtureServer({
      simulation: (call) => (call.fn === "symbol" && call.contract === TOKEN0 ? { retval: xdr.ScVal.scvSymbol("FAKE") } : undefined),
    }))).rejects.toMatchObject({ code: "TOKEN_MISMATCH" });
  });

  it("refuses wrong pool metadata and version", async () => {
    await expect(read(override("get_fee_fraction", () => ({ retval: nativeToScVal(25, { type: "u32" }) })))).rejects.toMatchObject({ code: "POOL_MISMATCH" });
    await expect(read(override("get_info", () => ({
      retval: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("fee"), val: nativeToScVal(30, { type: "u32" }) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("pool_type"), val: xdr.ScVal.scvSymbol("concentrated") }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("tick_spacing"), val: nativeToScVal(20, { type: "u32" }) }),
      ]),
    })))).rejects.toMatchObject({ code: "POOL_MISMATCH", detail: { reason: "tick_spacing" } });
    await expect(read(override("version", () => ({ retval: nativeToScVal(229, { type: "u32" }) })))).rejects.toMatchObject({ code: "POOL_MISMATCH", detail: { reason: "version" } });
  });

  it("refuses a killed pool, empty output and simulation failures", async () => {
    const killed = override("get_is_killed_swap", () => ({ retval: xdr.ScVal.scvBool(true) }));
    await expect(read(killed)).resolves.toMatchObject({ killed: true });
    await expect(quote(killed, "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "POOL_KILLED" });
    await expect(quote(override("estimate_swap", () => ({ retval: nativeToScVal(0n, { type: "u128" }) })), "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "INSUFFICIENT_LIQUIDITY" });
    await expect(quote(override("estimate_swap", () => ({ error: "HostError: Error(Contract, #2121)" })), "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "INSUFFICIENT_LIQUIDITY" });
    await expect(quote(override("estimate_swap", () => ({ error: "HostError: Error(Contract, #510)" })), "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "POOL_OVERFLOW" });
    await expect(quote(override("estimate_swap", () => ({ error: "HostError: Error(Contract, #9999)" })), "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "SIMULATION_ERROR" });
    await expect(quote(override("estimate_swap", () => ({ restore: true })), "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "RESTORE_REQUIRED" });
    await expect(read(fixtureServer({ rpcDown: true }))).rejects.toMatchObject({ code: "READ_FAILED" });
  });

  it("refuses zero, negative, non-bigint, overflowing and invalid inputs", async () => {
    await expect(quote(fixtureServer(), "XLM_TO_USDC", 0n)).rejects.toMatchObject({ code: "ZERO_AMOUNT" });
    await expect(quote(fixtureServer(), "XLM_TO_USDC", -1n)).rejects.toMatchObject({ code: "AMOUNT_NEGATIVE" });
    await expect(quote(fixtureServer(), "XLM_TO_USDC", 5 as unknown as bigint)).rejects.toMatchObject({ code: "AMOUNT_NOT_CANONICAL" });
    await expect(quote(fixtureServer(), "XLM_TO_USDC", (1n << 127n))).rejects.toMatchObject({ code: "AMOUNT_OUT_OF_RANGE" });
    await expect(quote(fixtureServer(), "SIDEWAYS" as "XLM_TO_USDC", 10_000_000n)).rejects.toMatchObject({ code: "DIRECTION_INVALID" });
    const killed = override("get_is_killed_swap", () => ({ retval: xdr.ScVal.scvBool(true) }));
    await expect(readDepth(killed, [{ direction: "XLM_TO_USDC", amountIn: 10_000_000n }])).rejects.toMatchObject({ code: "POOL_KILLED" });
  });
});
