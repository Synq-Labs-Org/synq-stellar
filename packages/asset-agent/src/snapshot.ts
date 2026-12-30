/**
 * Everything the check needs about one group, read from the chain alone. It is read twice and used only if both reads
 * agree, from a node that is not behind the ledger the reading started at. Anything unreadable refuses; nothing missing
 * is ever taken as zero or as nobody.
 */
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { chainReads, poolPayable, poolValue, readReserve, type AssetGroup } from "@sync-stellar/asset-groups";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { contentHash, type AssetMandate, type AssetVaultSnapshot, type AssetWindow } from "@sync-stellar/kernel";
import { ledgerEntries } from "@sync-stellar/ledger";

/** Reading a group takes a few seconds; longer than this and it is not one moment. */
const MAX_LEDGER_SPREAD = 20;

export interface PoolFacts { readonly pool: string; readonly asset: 0 | 1; readonly value: bigint }

export interface GroupView {
  readonly mandate: AssetMandate;
  readonly snapshot: AssetVaultSnapshot;
  /** Cash and positions of each asset, rounded down. */
  readonly held: readonly [bigint, bigint];
  /** The agent's lease of each asset in this epoch, if opened. */
  readonly leases: readonly [bigint | null, bigint | null];
  /** Changes whenever anything a decision rests on changes. Not the ledger number. */
  readonly stateHash: string;
  readonly ledgerFrom: number;
  readonly ledgerTo: number;
  /** Ledger close time the view is judged at. */
  readonly now: bigint;
}

const unreadable = (field: string): never => { throw new Refusal("READ_UNAVAILABLE", { field }); };
const symbol = (name: string) => xdr.ScVal.scvSymbol(name);

/** A persistent entry of a contract, by its `#[contracttype]` enum key. Null when there is none. */
async function entry(client: ChainClient, contract: string, key: xdr.ScVal[], minLedger = 0): Promise<xdr.ScVal | null> {
  const response = await ledgerEntries(client, xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(), key: xdr.ScVal.scvVec(key), durability: xdr.ContractDataDurability.persistent,
  })));
  if (response.latestLedger < minLedger) throw new Refusal("RPC_LAGGING", {});
  const found = response.entries[0]?.val;
  if (!found) return null;
  return found.type === "contractData" ? found.contractData.val : unreadable("entry");
}

async function window(client: ChainClient, contract: string, name: string, asset: number): Promise<AssetWindow> {
  const found = await entry(client, contract, [symbol(name), xdr.ScVal.scvU32(asset)]);
  if (!found) return { start: 0n, used: 0n };
  const value = scValToNative(found) as { start?: unknown; used?: unknown };
  return typeof value.start === "bigint" && typeof value.used === "bigint" ? { start: value.start, used: value.used } : unreadable("window");
}

/** `minLedger`: a node behind the ledger that included a transaction would report its nonce as unused. */
export const nonceUsed = async (client: ChainClient, authority: string, agent: string, nonce: string, minLedger = 0): Promise<boolean> =>
  (await entry(client, authority, [symbol("Nonce"), Address.fromString(agent).toScVal(), xdr.ScVal.scvBytes(Buffer.from(nonce, "hex"))], minLedger)) !== null;

const read = async (client: ChainClient, contract: string, fn: string, args: xdr.ScVal[] = []) =>
  (await readContract(client, contract, fn, args)).value as unknown;

async function position(client: ChainClient, vault: string, pool: string, token: string) {
  const { figures } = await readReserve(client, vault, pool, token);
  if (!figures) return unreadable("pool");
  return { bTokens: figures.bTokens, rate: figures.bRate, value: poolValue(figures), liquidity: poolPayable(figures) };
}

/** One pass. */
async function readOnce(client: ChainClient, group: AssetGroup) {
  const { vault, mandate, authority } = group.addresses;
  const active = await chainReads.readActive(client, mandate);
  if (!active) throw new Refusal("MANDATE_NOT_OPEN");
  const { params, epoch, paused, agentRevoked } = active;
  const tokens = [group.usdc, group.xlm] as const;
  if (params.groupId !== group.chainGroupId || params.networkId !== client.network.networkId
    || params.vault !== vault || params.authority !== authority || params.usdc !== group.usdc || params.xlm !== group.xlm || params.mode !== group.mode) {
    throw new Refusal("TERMS_MISMATCH", { field: "terms" });
  }
  const book = await chainReads.readBook(client, vault);
  const open = await read(client, vault, "pools") as { pool: string; asset: number }[] | null | undefined;
  const holders = await read(client, vault, "holders");
  if (!Array.isArray(holders) || !Array.isArray(open)) return unreadable("holders");
  const approvedHolders = await chainReads.readApprovedHolders(client, mandate, active.hash, holders as string[]);
  if (!approvedHolders) return unreadable("holders");

  const wanted = new Map<string, { pool: string; asset: 0 | 1 }>();
  for (const p of [...params.pools, ...open]) wanted.set(`${p.pool}/${p.asset}`, { pool: p.pool, asset: p.asset as 0 | 1 });
  const positions = [];
  const held: [bigint, bigint] = [book.free[0], book.free[1]];
  for (const { pool, asset } of wanted.values()) {
    const wasmHash = (await readContractIdentity(client, pool)).wasmHash ?? unreadable("pool");
    const found = await position(client, vault, pool, tokens[asset]);
    held[asset] += found.value;
    positions.push({ pool, asset, wasmHash, bTokens: found.bTokens, rate: found.rate, liquidity: found.liquidity });
  }

  const leases: [bigint | null, bigint | null] = [null, null];
  const spent: [bigint, bigint] = [0n, 0n];
  for (const asset of [0, 1] as const) {
    const id = await read(client, authority, "root", [xdr.ScVal.scvU32(epoch), xdr.ScVal.scvU32(asset)]);
    if (id === null || id === undefined) continue;
    const lease = await read(client, authority, "lease", [nativeToScVal(id, { type: "u64" })]) as { spent?: unknown; revoked?: unknown; holder?: unknown } | null;
    if (typeof id !== "bigint" || typeof lease?.spent !== "bigint") return unreadable("lease");
    spent[asset] = lease.spent;
    if (!lease.revoked && lease.holder === params.agent) leases[asset] = id;
  }

  const snapshot: AssetVaultSnapshot = {
    networkId: client.network.networkId, vault, mode: group.mode, free: book.free, earmarked: book.earmarked, positions,
    totalShares: book.totalShares, lockedShares: book.locked, agentSpent: spent,
    agentWindow: [await window(client, authority, "Period", 0), await window(client, authority, "Period", 1)],
    expenseWindow: [await window(client, vault, "ExpenseWindow", 0), await window(client, vault, "ExpenseWindow", 1)],
    holders: holders as string[], approvedHolders, usedNonces: [],
  };
  return { mandate: { params, hash: active.hash, epoch, paused, agentRevoked } satisfies AssetMandate, snapshot, held, leases };
}

/**
 * The view of a group whose three contracts run their recorded code and name each other. `minLedger` is a ledger the
 * answering node must have reached.
 */
export async function readGroupView(client: ChainClient, group: AssetGroup, minLedger = 0): Promise<GroupView> {
  await chainReads.verifyLinks(client, group);
  const latest = async () => (await (await client.rpc()).getLatestLedger());
  const from = await latest();
  if (from.sequence < minLedger) throw new Refusal("READ_BEHIND", {});
  const first = await readOnce(client, group);
  const second = await readOnce(client, group);
  const stateHash = stateOf(first);
  const to = await latest();
  if (stateHash !== stateOf(second) || to.sequence < from.sequence || to.sequence - from.sequence > MAX_LEDGER_SPREAD) {
    throw new Refusal("READ_UNAVAILABLE", { field: "snapshot" });
  }
  // A pool's rate and cash move with time alone; of the two readings the lower one is used.
  const positions = second.snapshot.positions.map((p, i) => {
    const was = first.snapshot.positions[i]!;
    return { ...p, rate: p.rate < was.rate ? p.rate : was.rate, liquidity: p.liquidity < was.liquidity ? p.liquidity : was.liquidity };
  });
  return { ...second, snapshot: { ...second.snapshot, positions }, stateHash, ledgerFrom: from.sequence, ledgerTo: to.sequence, now: BigInt(to.closeTime) };
}

/** What two readings must agree on: everything but what changes with time alone. */
function stateOf({ mandate, snapshot, leases }: Awaited<ReturnType<typeof readOnce>>): string {
  return contentHash({
    mandate, leases, snapshot: { ...snapshot, positions: snapshot.positions.map((p) => ({ pool: p.pool, asset: p.asset, wasmHash: p.wasmHash, bTokens: p.bTokens })) },
  });
}
