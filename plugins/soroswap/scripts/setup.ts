/**
 * Creates the testnet accounts, our own Soroswap deployment (upstream WASM, DEVELOPER-CONTROLLED liquidity priced at
 * the oracle) and three venue instances. Resumable: each finished step is kept in evidence/P11/soroswap/deployment.json.
 * Run: node plugins/soroswap/scripts/setup.ts <optimized venue wasm>
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Contract, Operation, Address } from "@stellar/stellar-sdk";
import { readContract } from "../../../packages/chain-stellar/src/index.ts";
import { OFFICIAL_ROUTE, FACTORY_WASM_HASH, PAIR_WASM_HASH, ROUTER_WASM_HASH, readRate, type Route } from "../src/index.ts";
import {
  addressVal, bytes, buyUsdc, client, deploy, ensureAccount, EVIDENCE, i128, key, record, send, server, u64, venueConfig,
} from "./testnet.ts";

const UNIT = 10_000_000n;
const LP_USDC = 500n * UNIT;
/** The official pool is about 3.9x off the oracle. Only this labelled instance tolerates that, to prove routing. */
export const SKEW_SLIPPAGE_BPS = 7_600;

const path = `${EVIDENCE}deployment.json`;
/** Step results by name: the shapes differ per step. */
const state: Record<string, unknown> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (state[name] === undefined) {
    state[name] = await run();
    record("deployment.json", state);
    console.log(name, "done");
  }
  return state[name] as T;
}

const wasm = readFileSync(process.argv[2]!);
const venueHash = createHash("sha256").update(wasm).digest("hex");
const owner = key("owner"), fee = key("fee"), lp = key("lp");

await ensureAccount(owner, true);
await ensureAccount(fee, false);
await ensureAccount(lp, true);
await step("accounts", async () => ({
  TEST_VAULT_OWNER: owner.publicKey(), feePayer: fee.publicKey(), developerControlledLiquidityProvider: lp.publicKey(),
}));
await step("usdcPurchases", async () => ({ owner: await buyUsdc(owner, "40"), liquidityProvider: await buyUsdc(lp, "510") }));
await step("venueWasm", async () => ({ hash: venueHash, tx: (await send(fee, Operation.uploadContractWasm({ wasm }))).hash }));
if ((state.venueWasm as { hash: string }).hash !== venueHash) throw new Error("deployment.json was made with another venue wasm");

const factory = await step("devFactory", () => deploy(lp, FACTORY_WASM_HASH));
await step("devFactoryInit", async () => (await send(lp, new Contract(factory.id).call("initialize", addressVal(lp.publicKey()), bytes(PAIR_WASM_HASH)))).hash);
const router = await step("devRouter", () => deploy(lp, ROUTER_WASM_HASH));
await step("devRouterInit", async () => (await send(lp, new Contract(router.id).call("initialize", addressVal(factory.id)))).hash);

const { base, receipt } = OFFICIAL_ROUTE;
await step("devLiquidity", async () => {
  const rate = await readRate(client);
  const xlm = (LP_USDC * rate.den) / rate.num;
  const deadline = BigInt((await server.getLatestLedger()).closeTime) + 300n;
  const sent = await send(lp, new Contract(router.id).call("add_liquidity",
    addressVal(base), addressVal(receipt), i128(LP_USDC), i128(xlm), i128(LP_USDC), i128(xlm), addressVal(lp.publicKey()), u64(deadline)));
  return { label: "developer-controlled", tx: sent.hash, usdcAtoms: LP_USDC, xlmAtoms: xlm, oracleRate: { num: rate.num, den: rate.den } };
});
const pair = await step("devPair", async () =>
  (await readContract(client, router.id, "router_pair_for", [addressVal(base), addressVal(receipt)])).value as string);

const devRoute: Route = {
  label: "developer-controlled", base, receipt,
  router: { address: router.id, wasmHash: ROUTER_WASM_HASH },
  factory: { address: factory.id, wasmHash: FACTORY_WASM_HASH },
  pair: { address: pair, wasmHash: PAIR_WASM_HASH },
};
await step("devRoute", async () => devRoute);

const venue = (route: Route, slippage: number) =>
  deploy(fee, venueHash, [Address.fromString(owner.publicKey()).toScVal(), addressVal(base), addressVal(receipt), venueConfig(route, slippage)]);
await step("venueOfficial", async () => ({ ...(await venue(OFFICIAL_ROUTE, 100)), route: "official", maxSlippageBps: 100 }));
await step("venueOfficialSkew", async () => ({
  ...(await venue(OFFICIAL_ROUTE, SKEW_SLIPPAGE_BPS)), route: "official", maxSlippageBps: SKEW_SLIPPAGE_BPS,
  warning: "ROUTING PROOF ONLY: guard loosened for the off-market testnet pool. Never put this in a mandate.",
}));
await step("venueDev", async () => ({ ...(await venue(devRoute, 100)), route: "developer-controlled", maxSlippageBps: 100 }));
console.log("deployment complete");
