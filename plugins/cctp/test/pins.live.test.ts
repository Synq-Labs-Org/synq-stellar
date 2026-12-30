/** TESTNET_READ: the pinned hashes still match Arc testnet and Stellar testnet. No transaction is sent. */
import { createChainClient } from "@sync-stellar/chain-stellar";
import { expect, it } from "vitest";
import { checkRoute, createEvmReader } from "../src/index.ts";

it("P05 route pins match both testnets", { timeout: 60_000 }, async () => {
  const status = await checkRoute(createEvmReader(), createChainClient({ rpcUrl: "https://soroban-testnet.stellar.org" }));
  expect(status).toEqual({ enabled: true, failures: [] });
});
