/**
 * The reviewed lending pool's own figures: its rate now, how full it is, what it can let go of and its status. Public
 * figures of one contract, read only; the pool must run the code this build reviewed.
 */
import { Address } from "@stellar/stellar-sdk";
import { PINNED_POOL_CODE, poolFree } from "@sync-stellar/asset-groups";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { debtValue, rateQuotes, supplyValue, utilisation, bTokens, dTokens } from "@sync-stellar/plugin-blend";

export interface LendingPool {
  /** Simple annual supply rate now, scaled by 1e18, without token rewards. */
  readonly supplyAprWad: bigint;
  /** What the pool can let go of now, for everybody. */
  readonly freeAtoms: bigint;
  /** How much of what was put in is lent out, scaled by 1e7. */
  readonly utilisation7: bigint;
  /** 0 and 1 active, 2 and 3 on ice, 4 and 5 frozen, 6 being set up. */
  readonly status: number;
  /** The ledger's time of the figures, in seconds. */
  readonly readAt: bigint;
}
export type Lending = (pool: string, token: string) => Promise<LendingPool>;

const bad = () => new Refusal("READ_UNAVAILABLE", { field: "pool" });
const int = (value: unknown): bigint => {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw bad();
};
const fields = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  throw bad();
};

export function lendingReader(client: ChainClient): Lending {
  return async (pool, token) => {
    const address = (of: string) => [Address.fromString(of).toScVal()];
    const [code, reserve, config, cash] = await Promise.all([
      readContractIdentity(client, pool),
      readContract(client, pool, "get_reserve", address(token)),
      readContract(client, pool, "get_config"),
      readContract(client, token, "balance", address(pool)),
    ]);
    if (code.wasmHash !== PINNED_POOL_CODE) throw bad();
    const top = fields(reserve.value);
    const c = fields(top.config);
    const d = fields(top.data);
    const settings = fields(config.value);
    const figures = {
      bSupply: bTokens(int(d.b_supply)), dSupply: dTokens(int(d.d_supply)), bRate: int(d.b_rate), dRate: int(d.d_rate), cash: int(cash.value),
    };
    const curve = {
      targetUtil: int(c.util), rBase: int(c.r_base), rOne: int(c.r_one), rTwo: int(c.r_two), rThree: int(c.r_three), irMod: int(d.ir_mod),
    };
    const status = int(settings.status);
    if (figures.bRate === 0n || curve.targetUtil === 0n || status > 6n) throw bad();
    return {
      supplyAprWad: rateQuotes({ ...figures, ...curve }, int(settings.bstop_rate)).supply.rateWad,
      freeAtoms: poolFree({ ...figures, bTokens: 0n }),
      utilisation7: utilisation(debtValue(figures.dSupply, figures.dRate), supplyValue(figures.bSupply, figures.bRate)),
      status: Number(status),
      readAt: int(d.last_time),
    };
  };
}
