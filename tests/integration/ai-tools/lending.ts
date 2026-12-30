/**
 * The reviewed lending pool's answers, over the asset-group fixture: its reserve, its status, the coin it holds and its
 * backstop. LOCAL_UNIT: no contract code runs. A test changes the figures to make the pool say what it needs.
 */
import { asOneAction, createChainClient, type ChainClient, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { Address, nativeToScVal, scValToNative, SorobanDataBuilder, Transaction, xdr } from "../../../packages/identity/test/sdk.ts";
import { BLEND_BACKSTOP, BLEND_FACTORY, BLEND_ORACLE, BLEND_POOL, BLEND_RESERVES } from "../../../plugins/blend/src/pins.ts";

export const UNIT = 10_000_000n;
export interface PoolFigures {
  /** Null: the pool stops answering. */
  status: number | null;
  bRate: bigint; dRate: bigint; bSupply: bigint; dSupply: bigint; cash: bigint; util: number; rBase: number; rOne: number;
}
/** Half lent out at a 10 percent borrow rate, so lenders get 4 percent a year after the backstop's fifth. */
export const figures = (): PoolFigures => ({
  status: 1, bRate: 10n ** 12n, dRate: 10n ** 12n, bSupply: 10_000n * UNIT, dSupply: 5_000n * UNIT, cash: 5_000n * UNIT, util: 5_000_000, rBase: 0, rOne: 1_000_000,
});

const u32 = (n: number) => xdr.ScVal.scvU32(n);
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! })));

export function withPool(client: ChainClient, ledger: () => number, pool: PoolFigures, reads: { count: number; delayMs: number }): ChainClient {
  const reply = (retval: xdr.ScVal) => ({
    _parsed: true, id: "FIXTURE", latestLedger: ledger(), events: [], minResourceFee: "5000",
    transactionData: new SorobanDataBuilder().setResourceFee(5000n), result: { auth: [], retval },
  });
  const answer = (contract: string, fn: string, args: readonly xdr.ScVal[]): xdr.ScVal | "FAIL" | null => {
    if (contract === BLEND_FACTORY.address && fn === "is_pool") return xdr.ScVal.scvBool(true);
    if (contract === BLEND_BACKSTOP.address && fn === "pool_data") {
      return map({ tokens: i128(1_000_000n * UNIT), blnd: i128(1_000_000n * UNIT), usdc: i128(100_000n * UNIT), q4w_pct: i128(0n) });
    }
    if (fn === "balance" && args[0] && String(scValToNative(args[0])) === BLEND_POOL.address) return pool.status === null ? "FAIL" : i128(pool.cash);
    // What the review of a listed pool asks besides: the price of each of its coins, from the price source it names.
    if (contract === BLEND_ORACLE.address && fn === "lastprice") return map({ price: i128(UNIT), timestamp: u64(BigInt(Math.floor(Date.now() / 1000))) });
    if (contract !== BLEND_POOL.address) return null;
    if (pool.status === null) return "FAIL";
    if (fn === "get_config") return map({ status: u32(pool.status), bstop_rate: u32(2_000_000), max_positions: u32(4), min_collateral: i128(0n), oracle: Address.fromString(BLEND_ORACLE.address).toScVal() });
    if (fn === "get_admin") return Address.fromString(BLEND_POOL.admin).toScVal();
    if (fn === "get_reserve_list") return xdr.ScVal.scvVec(BLEND_RESERVES.map((r) => Address.fromString(r.address).toScVal()));
    if (fn === "get_positions") return map({ supply: xdr.ScVal.scvMap([]), collateral: xdr.ScVal.scvMap([]), liabilities: xdr.ScVal.scvMap([]) });
    if (fn !== "get_reserve") return null;
    return map({
      asset: args[0]!,
      config: map({
        index: u32(1), decimals: u32(7), enabled: xdr.ScVal.scvBool(true), c_factor: u32(9_000_000), l_factor: u32(9_000_000), util: u32(pool.util),
        max_util: u32(9_500_000), r_base: u32(pool.rBase), r_one: u32(pool.rOne), r_two: u32(5_000_000), r_three: u32(10_000_000),
        reactivity: u32(20), supply_cap: i128(10n ** 18n),
      }),
      data: map({
        b_rate: i128(pool.bRate), d_rate: i128(pool.dRate), b_supply: i128(pool.bSupply), d_supply: i128(pool.dSupply), ir_mod: i128(10_000_000n),
        last_time: u64(BigInt(Math.floor(Date.now() / 1000))), backstop_credit: i128(0n),
      }),
    });
  };
  const wrapped = async () => {
    const inner = (await client.rpc()) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    // The client under this one limits reads in flight as the one above does; with its own count the two never wait on
    // each other, as they would when one call held a place in both.
    const under = (name: string) => (...args: unknown[]) => asOneAction(() => inner[name]!(...args));
    return new Proxy(inner, {
      get: (_target, name: string) => {
        if (name === "then") return undefined;
        if (name !== "simulateTransaction") return under(name);
        return async (tx: Transaction, ...rest: unknown[]) => {
          reads.count++;
          if (reads.delayMs > 0) await new Promise((done) => setTimeout(done, reads.delayMs));
          const call = (tx.operations[0] as unknown as { func: xdr.HostFunction }).func;
          if (call.type === "hostFunctionTypeInvokeContract") {
            const { contractAddress, functionName, args } = call.invokeContract;
            const found = answer(Address.fromScAddress(contractAddress).toString(), functionName.toString(), args);
            if (found === "FAIL") return { _parsed: true, id: "FIXTURE", latestLedger: ledger(), events: [], error: "HostError: Error(Contract, #1)" };
            if (found) return reply(found);
          }
          return under("simulateTransaction")(tx, ...rest);
        };
      },
    }) as unknown as RpcPort;
  };
  // One client over the same ledger, with the pool's own answers laid over it.
  let port: Promise<RpcPort> | null = null;
  return createChainClient({ rpcUrl: "https://fixture.invalid", server: new Proxy({}, {
    get: (_t, name: string) => (name === "then" ? undefined : async (...args: unknown[]) =>
      (await (port ??= wrapped()) as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args)),
  }) as unknown as RpcPort });
}
