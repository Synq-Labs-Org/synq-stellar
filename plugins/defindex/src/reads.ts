/** Read-only access to the pinned vault. Simulations and ledger entry reads only; nothing is signed or sent. */
import { Address, Contract, nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import type { Health, PluginManifest } from "@sync-stellar/plugin-sdk";
import type { Composition, PoolFacts } from "./exposure.ts";
import { CIRCLE_USDC, CIRCLE_USDC_ISSUER, MANAGER, MANIFEST, PLUGIN_ID, POOL, STRATEGY, VAULT } from "./pins.ts";

export interface VaultState {
  readonly manager: string;
  readonly emergencyManager: string;
  readonly rebalanceManager: string;
  readonly feeReceiver: string;
  /** Vault fee on gains, and the protocol's cut of that fee. */
  readonly vaultFeeBps: bigint;
  readonly protocolFeeBps: bigint;
  readonly strategyPaused: boolean;
  readonly idle: bigint;
  /** Net of already locked fees. */
  readonly invested: bigint;
  readonly totalSupply: bigint;
  /** Net assets after locking fees on every gain up to now, as a withdrawal would. */
  readonly netAssets: bigint;
  readonly strategyPool: string;
  readonly keeper: string;
  readonly ledger: number;
}

const fail = (fn: string): never => {
  throw new Refusal("READ_FAILED", { contract: VAULT.address, fn, error: "unexpected shape" });
};
const record = (v: unknown, fn: string): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : fail(fn);
const int = (v: unknown, fn: string): bigint =>
  typeof v === "bigint" ? v : typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : fail(fn);
const text = (v: unknown, fn: string): string => (typeof v === "string" ? v : fail(fn));

/** The strategy has no getter for its pool, so it is read from the instance storage. */
export async function readStrategyPool(client: ChainClient, strategy: string): Promise<string> {
  const server = await client.rpc();
  const data = (await server.getLedgerEntries(new Contract(strategy).getFootprint())).entries[0]?.val;
  if (data?.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return fail("instance");
  const entry = data.contractData.val.instance.storage?.find((e) => {
    const key = scValToNative(e.key) as unknown;
    return Array.isArray(key) && key[0] === "Config";
  });
  if (!entry) return fail("Config");
  return text(record(scValToNative(entry.val), "Config")["pool"], "Config");
}

export async function readVaultState(client: ChainClient): Promise<VaultState> {
  const ledgers: number[] = [];
  const call = async (contract: string, fn: string, args: xdr.ScVal[] = []) => {
    const out = await readContract(client, contract, fn, args);
    ledgers.push(out.ledger);
    return out.value;
  };
  const df = (fn: string, args: xdr.ScVal[] = []) => call(VAULT.address, fn, args);
  const [manager, emergency, rebalance, receiver, fees, managed, supply, keeper, pool] = await Promise.all([
    df("get_manager"), df("get_emergency_manager"), df("get_rebalance_manager"), df("get_fee_receiver"), df("get_fees"),
    df("fetch_total_managed_funds"), df("total_supply"), call(STRATEGY.address, "get_keeper"),
    readStrategyPool(client, STRATEGY.address),
  ]);
  const assets = Array.isArray(managed) && managed.length === 1 ? managed : fail("fetch_total_managed_funds");
  const asset = record(assets[0], "fetch_total_managed_funds");
  const allocations = asset["strategy_allocations"];
  if (asset["asset"] !== CIRCLE_USDC || !Array.isArray(allocations) || allocations.length !== 1) fail("fetch_total_managed_funds");
  const allocation = record((allocations as unknown[])[0], "fetch_total_managed_funds");
  if (allocation["strategy_address"] !== STRATEGY.address) fail("fetch_total_managed_funds");
  const totalSupply = int(supply, "total_supply");
  const net = await df("get_asset_amounts_per_shares", [nativeToScVal(totalSupply, { type: "i128" })]);
  const pair = Array.isArray(fees) ? fees : fail("get_fees");
  return {
    manager: text(manager, "get_manager"),
    emergencyManager: text(emergency, "get_emergency_manager"),
    rebalanceManager: text(rebalance, "get_rebalance_manager"),
    feeReceiver: text(receiver, "get_fee_receiver"),
    vaultFeeBps: int(pair[0], "get_fees"),
    protocolFeeBps: int(pair[1], "get_fees"),
    strategyPaused: allocation["paused"] === true,
    idle: int(asset["idle_amount"], "fetch_total_managed_funds"),
    invested: int(asset["invested_amount"], "fetch_total_managed_funds"),
    totalSupply,
    netAssets: int(Array.isArray(net) ? net[0] : undefined, "get_asset_amounts_per_shares"),
    strategyPool: pool,
    keeper: text(keeper, "get_keeper"),
    ledger: Math.min(...ledgers),
  };
}

/** Identity and role pins. A role that moved off the developer key disables the adapter. */
export async function probeDeFindex(client: ChainClient, manifest: PluginManifest = MANIFEST): Promise<Health> {
  const reasons: string[] = [];
  let ledger: number | null = null;
  const check = async (name: string, test: () => Promise<boolean>) => {
    try {
      if (!(await test())) reasons.push(`${name}: MISMATCH`);
    } catch (error) {
      reasons.push(`${name}: ${error instanceof Refusal ? error.code : "PROBE_FAILED"}`);
    }
  };
  await Promise.all([
    ...manifest.contracts.map((pin) => check(pin.role, async () => {
      const seen = await readContractIdentity(client, pin.address);
      ledger = ledger === null ? seen.ledger : Math.min(ledger, seen.ledger);
      return seen.wasmHash === pin.wasmHash;
    })),
    check("vault", async () => {
      const s = await readVaultState(client);
      return s.strategyPool === POOL.address
        && [s.manager, s.emergencyManager, s.rebalanceManager, s.feeReceiver, s.keeper].every((a) => a === MANAGER);
    }),
  ]);
  return { pluginId: PLUGIN_ID, status: reasons.length === 0 ? "ENABLED" : "DISABLED", reasons: reasons.sort(), ledger };
}

export interface VenueQuote {
  readonly value: bigint;
  /** Shares that can be exited now. */
  readonly maxExit: bigint;
  readonly ledger: number;
}

export async function readVenueQuote(client: ChainClient, venue: string, shares: bigint): Promise<VenueQuote> {
  const args = [nativeToScVal(shares, { type: "i128" })];
  const [value, maxExit] = await Promise.all([
    readContract(client, venue, "value", args), readContract(client, venue, "max_exit", args),
  ]);
  return { value: int(value.value, "value"), maxExit: int(maxExit.value, "max_exit"), ledger: Math.min(value.ledger, maxExit.ledger) };
}

/**
 * The live composition behind `venue`, for `exposureReports`. What cannot be read is returned as unknown (null), never
 * guessed.
 */
export async function readComposition(
  client: ChainClient, venue: string,
): Promise<{ composition: Composition; pools: PoolFacts[] }> {
  const identity = (address: string) => readContractIdentity(client, Address.fromString(address).toString());
  const [venueId, vaultId, strategyId] = await Promise.all([identity(venue), identity(VAULT.address), identity(STRATEGY.address)]);
  const state = await readVaultState(client).catch(() => null);
  const pools: PoolFacts[] = [];
  if (state !== null) {
    const [poolId, config, admin] = await Promise.all([
      identity(state.strategyPool),
      readContract(client, state.strategyPool, "get_config"),
      readContract(client, state.strategyPool, "get_admin"),
    ]);
    pools.push({
      address: state.strategyPool, wasmHash: poolId.wasmHash ?? fail("pool"),
      oracle: text(record(config.value, "get_config")["oracle"], "get_config"), admin: text(admin.value, "get_admin"),
    });
  }
  return {
    pools,
    composition: {
      venue: { address: venue, wasmHash: venueId.wasmHash ?? fail("venue") },
      assetIssuer: CIRCLE_USDC_ISSUER,
      externalVault: {
        address: VAULT.address,
        wasmHash: vaultId.wasmHash ?? fail("vault"),
        admins: state === null ? [MANAGER] : [state.manager, state.emergencyManager, state.rebalanceManager, state.feeReceiver],
        holdings: state === null ? null : {
          idle: state.idle,
          strategies: [{
            address: STRATEGY.address, wasmHash: strategyId.wasmHash ?? fail("strategy"),
            invested: state.invested, pool: state.strategyPool, keeper: state.keeper,
          }],
        },
      },
    },
  };
}
