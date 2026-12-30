/**
 * Writes a venue makes only once ledger time has moved (docs/architecture/VENUES.md, "Writes that wait for time").
 *
 * A simulation made in the ledger that last touched a pool sees no time pass, so it lists the pool's emission records
 * read-only; included a ledger later the pool writes them and the transaction fails with a storage limit error. Of the
 * pool's data keys (pool/src/storage.rs) only `EmisData` and `UserEmis` are written on that condition
 * (emissions/distributor.rs): `ResData` and `Positions` are written by every `submit` whenever it runs, so a simulation
 * already lists them read-write, and the rest are written only by administration and auctions, which nothing here calls.
 *
 * Only the footprint and resources change. What is called and what anybody signed do not: an authorisation entry does
 * not cover the footprint. Only contracts running the pinned code are touched.
 *
 * The Spectra wrapper over a Blend pool does the same with `CachedBRate`, the pool's rate as of this ledger's time: a
 * second read at that time finds it, the first read at a later time writes it (blend-fungible-vault-wrapper).
 */
import { Address, SorobanDataBuilder, xdr, type rpc } from "@stellar/stellar-sdk";
import type { RpcPort } from "./client.ts";

/** The Blend pool code, as deployed on testnet (contracts/tests/wasm/fetch-wasm.sh). */
export const BLEND_POOL_WASM = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";

/** The Spectra wrapper's code (plugins/spectra/src/pins.ts). */
export const SPECTRA_WRAPPER_WASM = "724f997d9fe10e4560c315891b21f80ffa626a1fe4570bfb70bab8bcdc34f333";

/** Room for one more write and the accrual arithmetic a simulation in the same ledger skipped. */
const INSTRUCTIONS_PER_KEY = 1_000_000;
/** What the stored ledger entry holds beside its data. */
const ENTRY_OVERHEAD_BYTES = 128;

export interface PoolWrites {
  /** Base64 LedgerKeys to move from read-only to read-write. */
  readonly keys: ReadonlySet<string>;
  readonly instructions: number;
  readonly writeBytes: number;
  /** Stroops the network charges for the three above. */
  readonly fee: bigint;
}

type Value = xdr.ScVal;
const symbol = (v: Value | undefined) => (v?.type === "scvSymbol" ? v.sym.toString() : undefined);
const field = (v: Value | undefined, name: string): Value | undefined =>
  (v?.type === "scvMap" ? v.map?.find((e) => symbol(e.key) === name)?.val : undefined);
const number = (v: Value | undefined): bigint | undefined =>
  (v?.type === "scvU32" ? BigInt(v.u32) : v?.type === "scvU64" ? BigInt(v.u64 as unknown as bigint) : undefined);

interface Candidate {
  contract: string;
  /** The code the contract must run for this key to mean what is assumed of it. */
  wasm: string;
  /** The reserve token of an emission record; absent for a key written whatever the pool's state. */
  token?: bigint;
}

/** A Blend pool's emission record, or the Spectra wrapper's cached rate. */
function candidate(key: xdr.LedgerKey): Candidate | null {
  if (key.type !== "contractData" || key.contractData.key.type !== "scvVec") return null;
  const parts = key.contractData.key.vec ?? [];
  const name = symbol(parts[0]);
  const contract = () => Address.fromScAddress(key.contractData.contract).toString();
  const durability = key.contractData.durability.name;
  if (name === "CachedBRate" && parts.length === 1 && durability === "temporary") return { contract: contract(), wasm: SPECTRA_WRAPPER_WASM };
  if ((name !== "EmisData" && name !== "UserEmis") || parts.length !== 2 || durability !== "persistent") return null;
  const token = number(name === "EmisData" ? parts[1] : field(parts[1], "reserve_id"));
  return token === undefined ? null : { contract: contract(), wasm: BLEND_POOL_WASM, token };
}

const contractKey = (contract: string, key: Value) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
  contract: Address.fromString(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent }));
const emisDataKey = (pool: string, token: bigint) =>
  contractKey(pool, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("EmisData"), xdr.ScVal.scvU32(Number(token))]));
const setting = (name: "configSettingContractComputeV0" | "configSettingContractLedgerCostV0" | "configSettingContractLedgerCostExtV0") =>
  xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[name] }));
const base64 = (key: xdr.LedgerKey) => key.toXdr("base64");

function wasmOf(value: Value | undefined): string | null {
  return value?.type === "scvContractInstance" && value.instance.executable.type === "contractExecutableWasm"
    ? Buffer.from((value.instance.executable.wasmHash as unknown as { toXdr(): Uint8Array }).toXdr()).toString("hex") : null;
}

/**
 * The keys of this footprint a pinned contract will write once time has moved, with what declaring them costs, or null
 * if there are none, they would pass the network's limits, or the answer cannot be read: the footprint then stands as
 * simulated. One read, and only for a footprint that lists such a key read-only.
 */
export async function poolWrites(
  server: Pick<RpcPort, "getLedgerEntries">,
  footprint: { readOnly: readonly xdr.LedgerKey[]; readWrite: readonly xdr.LedgerKey[]; instructions: number; writeBytes: number },
): Promise<PoolWrites | null> {
  try {
    const candidates = footprint.readOnly.flatMap((key) => {
      const found = candidate(key);
      return found ? [{ ...found, key }] : [];
    });
    if (!candidates.length) return null;
    const wanted = new Map<string, xdr.LedgerKey>();
    const add = (key: xdr.LedgerKey) => wanted.set(base64(key), key);
    for (const c of candidates) {
      add(c.key);
      if (c.token !== undefined) add(emisDataKey(c.contract, c.token));
      add(contractKey(c.contract, xdr.ScVal.scvLedgerKeyContractInstance()));
    }
    const settings = [setting("configSettingContractComputeV0"), setting("configSettingContractLedgerCostV0"), setting("configSettingContractLedgerCostExtV0")];
    settings.forEach(add);
    const found = new Map((await server.getLedgerEntries(...wanted.values())).entries.map((e) => [base64(e.key), e.val]));
    const value = (key: xdr.LedgerKey) => (found.get(base64(key)) as unknown as { contractData?: { val: Value } } | undefined)?.contractData?.val;

    // A token whose emissions have ended is never written again, for the pool or for its users.
    const live = (pool: string, token: bigint) => {
      const data = value(emisDataKey(pool, token));
      const eps = number(field(data, "eps")), end = number(field(data, "expiration")), last = number(field(data, "last_time"));
      return eps !== undefined && end !== undefined && last !== undefined && eps > 0n && last < end;
    };
    const move = candidates.filter((c) => found.has(base64(c.key))
      && wasmOf(value(contractKey(c.contract, xdr.ScVal.scvLedgerKeyContractInstance()))) === c.wasm
      && (c.token === undefined || live(c.contract, c.token)));
    if (!move.length) return null;

    const config = (key: xdr.LedgerKey, group: string, name: string) => {
      const entry = found.get(base64(key)) as unknown as { configSetting: Record<string, Record<string, unknown>> };
      const answer = Number(entry.configSetting[group]![name]);
      if (!Number.isSafeInteger(answer) || answer < 0) throw new Error("network setting unreadable");
      return answer;
    };
    const [compute, cost, ext] = settings as [xdr.LedgerKey, xdr.LedgerKey, xdr.LedgerKey];
    const writeBytes = move.reduce((sum, c) => sum + found.get(base64(c.key))!.toXdr().length + ENTRY_OVERHEAD_BYTES, 0);
    const instructions = move.length * INSTRUCTIONS_PER_KEY;
    if (footprint.readWrite.length + move.length > config(cost, "contractLedgerCost", "txMaxWriteLedgerEntries")
      || footprint.writeBytes + writeBytes > config(cost, "contractLedgerCost", "txMaxWriteBytes")
      || footprint.instructions + instructions > config(compute, "contractCompute", "txMaxInstructions")) return null;
    const per = (amount: number, rate: number, increment: number) => (BigInt(amount) * BigInt(rate) + BigInt(increment - 1)) / BigInt(increment);
    const fee = BigInt(move.length) * BigInt(config(cost, "contractLedgerCost", "feeWriteLedgerEntry"))
      + per(writeBytes, config(ext, "contractLedgerCostExt", "feeWrite1Kb"), 1024)
      + per(instructions, config(compute, "contractCompute", "feeRatePerInstructionsIncrement"), 10_000);
    return { keys: new Set(move.map((c) => base64(c.key))), instructions, writeBytes, fee };
  } catch {
    return null;
  }
}

/** The same simulation, declaring what the pool will write. Unchanged if there is nothing to add. */
export async function widenSimulation<S extends rpc.Api.SimulateTransactionSuccessResponse>(
  server: Pick<RpcPort, "getLedgerEntries">, simulation: S,
): Promise<S> {
  let data: xdr.SorobanTransactionData;
  try {
    data = simulation.transactionData.build();
  } catch {
    return simulation;
  }
  const { footprint, instructions, diskReadBytes, writeBytes } = data.resources;
  const more = await poolWrites(server, { readOnly: footprint.readOnly, readWrite: footprint.readWrite, instructions, writeBytes });
  if (!more) return simulation;
  const moved = footprint.readOnly.filter((k) => more.keys.has(base64(k)));
  const transactionData = new SorobanDataBuilder(data)
    .setFootprint(footprint.readOnly.filter((k) => !more.keys.has(base64(k))), [...footprint.readWrite, ...moved])
    .setResources(instructions + more.instructions, diskReadBytes, writeBytes + more.writeBytes)
    .setResourceFee(BigInt(data.resourceFee) + more.fee);
  return { ...simulation, transactionData, minResourceFee: (BigInt(simulation.minResourceFee) + more.fee).toString() };
}
