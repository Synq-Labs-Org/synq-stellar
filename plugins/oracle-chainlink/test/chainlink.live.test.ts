// TESTNET_READ: real simulations against public testnet RPC. No key, no transaction.
import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { CHAINLINK_TESTNET, readChainlinkPrice } from "../src/index.ts";

const server = new rpc.Server("https://soroban-testnet.stellar.org");

describe("chainlink testnet live read", () => {
  it.each([CHAINLINK_TESTNET.usdcUsd, CHAINLINK_TESTNET.xlmUsd])("reads $pair within the heartbeat", async (feed) => {
    const result = await readChainlinkPrice(server, feed);
    console.log(JSON.stringify(result));
    expect(result.status).toBe("OK");
  }, 60_000);

  it("reports an unwritten feed id as a typed failure", async () => {
    const result = await readChainlinkPrice(server, { ...CHAINLINK_TESTNET.usdcUsd, feedId: "01".padEnd(64, "f") });
    expect(result).toMatchObject({ status: "MISSING", reason: "NO_DATA_PRESENT" });
  }, 60_000);
});
