/** LOCAL_UNIT. The pinned swap contract agrees with every other place the same values are written down. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, TOKEN0, TOKEN1 } from "../../../plugins/aquarius/src/pins.ts";
import { FEE_CEILINGS } from "../../payments/src/index.ts";
import { USDC, XLM } from "../../registry/src/index.ts";
import { TESTNET_PAYMENTS, TESTNET_SWAP } from "../src/index.ts";

describe("the pinned swap contract", () => {
  it("names the pool, code, tokens, fee recipient and limits the app otherwise uses", () => {
    expect(TESTNET_SWAP).toMatchObject({
      pool: AQUARIUS_POOL, poolCodeHash: CONCENTRATED_RELEASE_HASH, usdc: TOKEN0, xlm: TOKEN1, feeRecipient: TESTNET_PAYMENTS.feeRecipient,
    });
    expect([TOKEN0, TOKEN1]).toEqual([USDC.contract, XLM.contract]);
    expect(TESTNET_SWAP.feeCaps).toEqual({ USDC: String(FEE_CEILINGS.USDC), XLM: String(FEE_CEILINGS.XLM) });
  });

  it("is the build recorded for it", () => {
    const readme = readFileSync(new URL("../../../contracts/README.md", import.meta.url), "utf8");
    expect(readme).toContain(`| \`${TESTNET_SWAP.wasmHash}\` |`);
    expect(readme).toContain(TESTNET_SWAP.contract);
  });
});
