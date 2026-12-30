// TESTNET_READ: simulations and ledger entry reads against public testnet. No key, no transaction is sent. The
// transaction checked in the last case is built here by RPC simulation; it did not come from the hosted SDK.
import { Account, Contract, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { createChainClient, readContract } from "@sync-stellar/chain-stellar";
import { TESTNET_PASSPHRASE } from "@sync-stellar/domain";
import { BLEND_POOL, readPoolOpen, readPoolStanding } from "../../blend/src/index.ts";
import { expect, it } from "vitest";
import {
  CIRCLE_USDC, POOL, VAULT, checkHostedTransaction, depositArgs, expectedAuth, exposureReports,
  STRATEGY, probeDeFindex, readComposition, readStrategyPool, readVaultState, readVenueQuote, readVenueStatus, valueOfShares,
} from "../src/index.ts";

const RPC = "https://soroban-testnet.stellar.org";
const client = createChainClient({ rpcUrl: RPC });
/** Bound to the TEST-ONLY vault owner, not to a Sync group vault. */
const PROOF_VENUE = "CA7SI4P5IAK4J6RRLWD3JOQ6FYX2EYOXELCAZNDYSFSHZ4UXQ6O2FX7W";

/** The disposable account that funded the proof; public key only, used as a simulation source. */
const HOLDER = "GAPJTD7T6LBT473WSKXYDSGDQ4SAU52DACNH2GMCQMHDEX76IATKWH3I";

it("pinned identity and roles match testnet", { timeout: 90_000 }, async () => {
  expect(await probeDeFindex(client)).toMatchObject({ status: "ENABLED", reasons: [] });
});

it("reads the vault, and the venue's value agrees with the vault's own accounting", { timeout: 90_000 }, async () => {
  const state = await readVaultState(client);
  const shares = state.totalSupply / 2n;
  const quote = await readVenueQuote(client, PROOF_VENUE, shares);
  console.log(JSON.stringify({ state, shares, quote }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  expect(state.strategyPool).toBe(POOL.address);
  expect(state.invested).toBeGreaterThan(0n);
  const local = valueOfShares(shares, state.netAssets, state.totalSupply);
  expect(quote.value - local).toBeGreaterThanOrEqual(-2n);
  expect(quote.value - local).toBeLessThanOrEqual(2n);
  expect(quote.maxExit).toBe(shares);
});

it("reports the live composition down to the Blend pool", { timeout: 90_000 }, async () => {
  const { composition, pools } = await readComposition(client, PROOF_VENUE);
  const reports = exposureReports(composition, pools);
  expect(reports.map((r) => r.node)).toContain(POOL.address);
  expect(reports.every((r) => r.underlying !== null)).toBe(true);
});

it("reads the pool under the venue's strategy and reports whether it takes new money", { timeout: 90_000 }, async () => {
  const { observation, reasons } = await readVenueStatus(client, PROOF_VENUE, (pool) => readPoolOpen(client, pool));
  const [strategyPool, standing, assets, upgradable] = await Promise.all([
    readStrategyPool(client, STRATEGY.address), readPoolStanding(client, POOL.address),
    readContract(client, VAULT.address, "get_assets"),
    client.rpc().then((s) => s.getLedgerEntries(new Contract(VAULT.address).getFootprint())),
  ]);
  const instance = upgradable.entries[0]!.val;
  const storage = instance.type === "contractData" && instance.contractData.val.type === "scvContractInstance"
    ? instance.contractData.val.instance.storage!.map((e) => [scValToNative(e.key), scValToNative(e.val)] as const) : [];
  console.log(JSON.stringify({ observation, reasons, strategyPool, standing, assets: assets.value, storage }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  expect(strategyPool).toBe(BLEND_POOL.address);
  expect(observation).toMatchObject({ kind: "STATUS", contract: PROOF_VENUE, value: reasons.length === 0 ? 1n : 0n, quality: "OK" });
});

it("the checker accepts an honest direct deposit assembled by RPC", { timeout: 90_000 }, async () => {
  const server = new rpc.Server(RPC);
  const source = HOLDER;
  const account = await server.getAccount(source);
  const args = depositArgs(1_000n, source);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const built = new TransactionBuilder(new Account(source, account.sequenceNumber()), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(new Contract(VAULT.address).call("deposit", ...args)).setTimeout(120).build();
  const simulated = await server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(simulated)) throw new Error(simulated.error);
  const prepared = rpc.assembleTransaction(built, simulated).build();
  const checked = checkHostedTransaction({ xdr: prepared.toXDR(), networkPassphrase: TESTNET_PASSPHRASE }, {
    source, contract: VAULT.address, fn: "deposit", args,
    auth: expectedAuth(source, VAULT.address, "deposit", args, { asset: CIRCLE_USDC, amount: 1_000n }),
    maxFee: 100_000_000n, now, maxTtlSecs: 300n,
  });
  expect(checked.operations).toHaveLength(1);
});
