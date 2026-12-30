/**
 * Market making on our own DEVELOPER-CONTROLLED pool: trades it back to the oracle price, so the strict guard has
 * something fair to accept after the feed has moved. Never used on the official pool.
 */
import { Contract, xdr } from "@stellar/stellar-sdk";
import { readPool, readRate, type Route } from "../src/index.ts";
import { addressVal, client, i128, key, send, server, u64 } from "./testnet.ts";

const sqrt = (v: bigint): bigint => {
  let x = v, y = (x + 1n) / 2n;
  while (y < x) [x, y] = [y, (y + v / y) / 2n];
  return x;
};

export async function reprice(route: Route): Promise<{
  liquidity: "developer-controlled"; offByBps: bigint;
  trade: { txHash: string; contract: string; function: string; ledger: number; status: "SUCCESS" } | null;
}> {
  if (route.label !== "developer-controlled") throw new Error("refusing to move a pool that is not ours");
  const [pool, rate] = await Promise.all([readPool(client, route), readRate(client)]);
  // Pool price over oracle price, in bps: base per receipt.
  const ratio = (pool.reserveBase * rate.den * 10_000n) / (pool.reserveReceipt * rate.num);
  const offByBps = ratio - 10_000n;
  if (offByBps >= -5n && offByBps <= 5n) return { liquidity: "developer-controlled", offByBps, trade: null };
  const k = pool.reserveBase * pool.reserveReceipt;
  const sellReceipt = offByBps > 0n;
  // Reserve of the input token after the trade, at the oracle price.
  const target = sqrt(sellReceipt ? (k * rate.den) / rate.num : (k * rate.num) / rate.den);
  const amount = target - (sellReceipt ? pool.reserveReceipt : pool.reserveBase);
  const path = sellReceipt ? [route.receipt, route.base] : [route.base, route.receipt];
  const lp = key("lp");
  const deadline = BigInt((await server.getLatestLedger()).closeTime) + 300n;
  const fn = "swap_exact_tokens_for_tokens";
  // `send` returns only after the RPC reports SUCCESS for this hash.
  const sent = await send(lp, new Contract(route.router.address).call(fn,
    i128(amount), i128(0n), xdr.ScVal.scvVec(path.map(addressVal)), addressVal(lp.publicKey()), u64(deadline)));
  return {
    liquidity: "developer-controlled", offByBps,
    trade: { txHash: sent.hash, contract: route.router.address, function: fn, ledger: sent.ledger, status: "SUCCESS" },
  };
}
