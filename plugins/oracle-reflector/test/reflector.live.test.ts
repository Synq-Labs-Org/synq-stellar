// TESTNET_READ: real simulations against public testnet RPC. No key, no transaction.
import { rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { REFLECTOR_TESTNET, readReflectorPrice } from "../src/index.ts";

const server = new rpc.Server("https://soroban-testnet.stellar.org");

describe("reflector testnet live read", () => {
  it.each(["USDC", "XLM"])("reads a fresh %s/USD price", async (symbol) => {
    const result = await readReflectorPrice(server, REFLECTOR_TESTNET.externalMarkets, { other: symbol });
    console.log(JSON.stringify(result));
    expect(result.status).toBe("OK");
  }, 60_000);

  it("reports an unknown asset as MISSING", async () => {
    const result = await readReflectorPrice(server, REFLECTOR_TESTNET.externalMarkets, { other: "NOPE" });
    expect(result.status).toBe("MISSING");
  }, 60_000);
});
