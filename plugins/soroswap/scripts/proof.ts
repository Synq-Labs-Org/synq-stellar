/**
 * Standalone testnet proof of the venue with a TEST vault-owner account (not the group vault): buys and sells through
 * the chapter 28 pipeline with the exact authorization tree, reconciles every balance, and records the refusal of a
 * buy on the off-market official pool. Run once after setup.ts: node plugins/soroswap/scripts/proof.ts
 */
import { readFileSync } from "node:fs";
import { Account, Contract, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { createPipeline, keypairAuthSigner, keypairEnvelopeSigner, readContract } from "../../../packages/chain-stellar/src/index.ts";
import { createExecutionStore } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { OFFICIAL_ROUTE, buildOrder, quote, readPool, readRate, venueRequest, type Route, type Side } from "../src/index.ts";
import { reprice } from "./reprice.ts";
import { balance, client, type Deployment, EVIDENCE, i128, key, PASSPHRASE, record, server } from "./testnet.ts";

const UNIT = 10_000_000n;
const deployment = JSON.parse(readFileSync(`${EVIDENCE}deployment.json`, "utf8")) as Deployment;
const owner = key("owner"), fee = key("fee");
const devRoute = deployment.devRoute;
const db = await temporaryDatabase();
const store = createExecutionStore(db.pool);
const results: Record<string, unknown>[] = [];
const poolTrades: unknown[] = [];
const save = () => record("t01_trades.json", {
  testVaultOwner: owner.publicKey(), note: "standalone proof with a test vault-owner account, not the group vault",
  developerControlledPoolReprices: poolTrades, results,
});

async function balances(route: Route, venue: string) {
  const [ownerBase, ownerReceipt, venueBase, venueReceipt, pairBase, pairReceipt] = await Promise.all([
    balance(route.base, owner.publicKey()), balance(route.receipt, owner.publicKey()), balance(route.base, venue),
    balance(route.receipt, venue), balance(route.base, route.pair.address), balance(route.receipt, route.pair.address),
  ]);
  return { ownerBase, ownerReceipt, venueBase, venueReceipt, pairBase, pairReceipt };
}

async function trade(name: string, route: Route, venue: string, side: Side, amount: bigint, extra: Record<string, unknown> = {}) {
  const before = await balances(route, venue);
  const value = (await readContract(client, venue, "value", [i128(10n * UNIT)])).value;
  const request = venueRequest(owner.publicKey(), venue, route, side, amount);
  const done = await createPipeline({
    client, store, envelopeSigner: keypairEnvelopeSigner(fee), authSigners: [keypairAuthSigner(owner)],
    verifyEffect: async (row) => {
      const returned = scValToNative(xdr.ScVal.fromXdr(row.effect!.returnValue as string, "base64")) as bigint;
      const after = await balances(route, venue);
      const [spent, got] = side === "ENTER"
        ? [before.ownerBase - after.ownerBase, after.ownerReceipt - before.ownerReceipt]
        : [before.ownerReceipt - after.ownerReceipt, after.ownerBase - before.ownerBase];
      const pairIn = side === "ENTER" ? after.pairBase - before.pairBase : after.pairReceipt - before.pairReceipt;
      const pairOut = side === "ENTER" ? before.pairReceipt - after.pairReceipt : before.pairBase - after.pairBase;
      const ok = spent === amount && got === returned && pairIn === amount && pairOut === returned
        && after.venueBase === before.venueBase && after.venueReceipt === before.venueReceipt;
      return { ok, effect: { spent: String(spent), received: String(got), pairIn: String(pairIn), pairOut: String(pairOut), before: str(before), after: str(after) } };
    },
  }).run({ actionKey: `soroswap-proof:${name}:${Date.now()}`, kind: "SOROSWAP_PROOF", source: fee.publicKey(), ...request, maxFeeStroops: 20_000_000n });
  const found = done.txHash ? await server.getTransaction(done.txHash) : null;
  const events = found?.status === rpc.Api.GetTransactionStatus.SUCCESS
    ? found.events.contractEventsXdr.flat().filter((e) => e.contractId !== null).map((e) => {
      const body = e.body.v0;
      return { topics: body.topics.map((t) => String(scValToNative(t))), data: scValToNative(body.data) as unknown };
    }).filter((e) => e.topics[0] === "swap")
    : [];
  results.push({ step: name, venue, side, amountIn: amount, state: done.state, txHash: done.txHash, ledger: done.effect?.ledger,
    contract: venue, function: request.call.fn, liquidity: route.label === "developer-controlled" ? "developer-controlled" : "official pool, not ours",
    // RECONCILED is reached only after the RPC reported SUCCESS and the balances matched.
    status: done.state === "RECONCILED" ? "SUCCESS" : done.state,
    observed: done.effect?.observed, oracleValueOf10Xlm: value, swapEvents: events, ...extra });
  save();
  console.log(name, done.state, done.txHash, done.denialCode ?? "");
  if (done.state !== "RECONCILED") throw new Error(`${name} ended ${done.state}`);
  return BigInt((done.effect!.observed as { received: string }).received);
}
const str = (o: Record<string, bigint>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

/** Quote through the plugin and bound it; the returned amount is what the venue is called with. */
async function ordered(route: Route, venue: string, side: Side, amount: bigint) {
  const [pool, rate] = await Promise.all([readPool(client, route), readRate(client)]);
  const q = quote(route, pool, rate, side, amount);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const order = buildOrder(venue, route, q, { maxSlippageBps: 50, maxImpactBps: 100, maxAmount: 100n * UNIT, deadline: now + 120n, now });
  return { q, order };
}

const strict = deployment.venueOfficial.id;
const skew = deployment.venueOfficialSkew.id;
const dev = deployment.venueDev.id;

// 1. The official pool is far from the oracle: the guarded venue must refuse to buy.
{
  const [pool, rate] = await Promise.all([readPool(client, OFFICIAL_ROUTE), readRate(client)]);
  const q = quote(OFFICIAL_ROUTE, pool, rate, "ENTER", 2n * UNIT);
  const request = venueRequest(owner.publicKey(), strict, OFFICIAL_ROUTE, "ENTER", 2n * UNIT);
  const tx = new TransactionBuilder(new Account(owner.publicKey(), "0"), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(strict).call("enter", ...request.call.args)).setTimeout(30).build();
  const simulated = await server.simulateTransaction(tx);
  const refused = rpc.Api.isSimulationError(simulated);
  record("t01_official_buy_refused.json", {
    venue: strict, refused, evidence: "TESTNET_READ (simulation; nothing submitted)", quote: q,
    error: refused ? simulated.error.slice(0, 3000) : null,
  });
  console.log("official strict buy refused:", refused);
  if (!refused) throw new Error("guard did not refuse");
}

// 2. Routing through the official router and pair, with the loosened instance.
const bought = await trade("official-skew-buy", OFFICIAL_ROUTE, skew, "ENTER", 2n * UNIT,
  { guard: "LOOSENED (7600 bps); routing proof only" });

// 3. Selling on the official pair passes the strict 100 bps guard.
{
  const { q, order } = await ordered(OFFICIAL_ROUTE, strict, "EXIT", bought);
  await trade("official-strict-sell", OFFICIAL_ROUTE, strict, "EXIT", bought, { quote: q, order });
}

// 4. Strict guard both ways on our own DEVELOPER-CONTROLLED pool of the same upstream code.
{
  // The feed moves; our own pool follows only when we trade it.
  poolTrades.push(await reprice(devRoute));
  const buy = await ordered(devRoute, dev, "ENTER", UNIT);
  const got = await trade("devpool-strict-buy", devRoute, dev, "ENTER", UNIT,
    { liquidity: "developer-controlled", quote: buy.q, order: buy.order });
  const sell = await ordered(devRoute, dev, "EXIT", got);
  await trade("devpool-strict-sell", devRoute, dev, "EXIT", got,
    { liquidity: "developer-controlled", quote: sell.q, order: sell.order });
}
record("t01_final_balances.json", {
  official: str(await balances(OFFICIAL_ROUTE, strict)), officialSkew: str(await balances(OFFICIAL_ROUTE, skew)),
  developerControlled: str(await balances(devRoute, dev)),
});
await db.drop();
console.log("proof complete");
