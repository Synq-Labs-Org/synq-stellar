// TESTNET_READ: simulations and ledger entry reads against our own testnet deployment. No key, no transaction.
import { Address, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, Account } from "@stellar/stellar-sdk";
import { createChainClient } from "@sync-stellar/chain-stellar";
import { expect, it } from "vitest";
import {
  CIRCLE_USDC, MARKETS, WRAPPER, probeSpectra, quoteEnter, readExposure, readMarket, readRedeemable, readVenueTerm,
} from "../src/index.ts";

const RPC = "https://soroban-testnet.stellar.org";
const client = createChainClient({ rpcUrl: RPC });
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

it("P10-T01: code, admins and wiring of our own deployment match the pins", { timeout: 120_000 }, async () => {
  const health = await probeSpectra(client);
  console.log(json(health));
  expect(health).toMatchObject({ status: "ENABLED", reasons: [] });
});

it("reads maturity, rates, listed liquidity, redeemable and exposure of the long market", { timeout: 120_000 }, async () => {
  const observed = await readMarket(client, "long");
  const redeemable = await readRedeemable(client, "long", 10_0000000n);
  const exposure = await readExposure(client, "long");
  console.log(json({ observed, redeemable, exposure }));
  expect(observed.value.matured).toBe(false);
  expect(observed.value.liquidity).toBe("DEVELOPER_CONTROLLED");
  expect(redeemable.value).toBeLessThan(redeemable.redeemable);
  expect(exposure.map((r) => r.underlying === null)).toEqual([false, false, false, false]);
});

/** Simulation only: the venue's `vault` account is the source, nothing is signed or sent. */
async function simulate(source: string, contract: string, fn: string, amount: bigint): Promise<bigint> {
  const server = new rpc.Server(RPC);
  const tx = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: client.network.passphrase })
    .addOperation(new Contract(contract).call(fn, nativeToScVal(amount, { type: "i128" }))).setTimeout(30).build();
  const out = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(out)) throw new Error("error" in out ? out.error : "no result");
  return scValToNative(out.result!.retval) as bigint;
}

it("the offline quote matches what a simulated ENTER returns", { timeout: 120_000 }, async () => {
  const market = MARKETS.find((m) => m.id === "long")!;
  const amount = 5_0000000n;
  const [observed, entered] = await Promise.all([
    readMarket(client, "long"),
    simulate(market.vault, market.venue.address, "enter", amount),
  ]);
  const server = new rpc.Server(RPC);
  const tx = new TransactionBuilder(new Account(market.vault, "0"), { fee: "100", networkPassphrase: client.network.passphrase })
    .addOperation(new Contract(WRAPPER.address).call("preview_deposit", nativeToScVal(amount, { type: "i128" }))).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("preview failed");
  const shares = scValToNative(sim.result!.retval) as bigint;
  const quote = quoteEnter(observed.value.pricing, observed.value.offers, shares, 50n);
  console.log(json({ amount, shares, quote, entered, usdc: CIRCLE_USDC, vault: Address.fromString(market.vault).toString() }));
  expect(quote.complete).toBe(true);
  expect(entered).toBeGreaterThanOrEqual(quote.minOut);
  expect(entered - quote.out).toBeLessThan(100n);
  expect(quote.out - entered).toBeLessThan(100n);
});

it("P10-T05 input: maturity and the value that could be exited now, from the released long venue", { timeout: 120_000 }, async () => {
  // The venue the group vault trades (evidence/P10/raw/strategy-vault), not the earlier one in MARKETS.
  const term = await readVenueTerm(client, "CBDP3DCIXAGRHUVUMBAWA3YUN2RG2U6O656I4ETPL53R36ORYWRVYORQ");
  console.log(json(term));
  expect(term.maturity).toBe(1_800_573_792n);
  expect(term.exitableValue).toBeGreaterThanOrEqual(0n);
});
