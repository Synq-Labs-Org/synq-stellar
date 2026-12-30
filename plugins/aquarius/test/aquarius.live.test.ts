// TESTNET_READ: real simulations against public testnet RPC. No key, no signature, no transaction.
import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { AQUARIUS_POOL, TOKEN0, TOKEN1, readDepth, readPool, quoteSwap } from "../src/index.ts";

const server = new rpc.Server("https://soroban-testnet.stellar.org");

describe("aquarius testnet live read", () => {
  it("reads the pinned pool, tokens, code release and decimals", async () => {
    const pool = await readPool(server);
    console.log(JSON.stringify({ ...pool, sqrtPriceX96: pool.sqrtPriceX96.toString() }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
    expect(pool.pool).toBe(AQUARIUS_POOL);
    expect(pool.token0).toBe(TOKEN0);
    expect(pool.token1).toBe(TOKEN1);
    expect(pool.decimals0).toBe(7);
    expect(pool.decimals1).toBe(7);
  }, 60_000);

  it("quotes XLM to USDC and USDC to XLM by simulation", async () => {
    const sell = await quoteSwap(server, "XLM_TO_USDC", 10_000_000n);
    const buy = await quoteSwap(server, "USDC_TO_XLM", 10_000_000n);
    expect(sell.amountOut).toBeGreaterThan(0n);
    expect(buy.amountOut).toBeGreaterThan(0n);
    const depth = await readDepth(server, [
      { direction: "XLM_TO_USDC", amountIn: 1_000_000_000n },
      { direction: "USDC_TO_XLM", amountIn: 1_000_000_000n },
    ]);
    expect(depth.quotes).toHaveLength(2);
  }, 60_000);

  it("refuses a zero amount before any simulation", async () => {
    await expect(quoteSwap(server, "XLM_TO_USDC", 0n)).rejects.toMatchObject({ code: "ZERO_AMOUNT" });
  }, 60_000);
});
