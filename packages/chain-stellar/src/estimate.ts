/**
 * A transaction for one contract call whose footprint and resources come from an {@link Estimator} instead of the RPC,
 * for a call the public RPC refuses to simulate (docs/architecture/VENUES.md, "Transaction budget"). The estimator is
 * trusted for resource figures only. What is called and who signed it are fixed by the caller and checked here, as are
 * the network, the deployed code and the network's limits as they are now. Nothing is raised or clamped to fit, and
 * nothing is sent or envelope-signed here.
 */
import { createHash, randomBytes } from "node:crypto";
import { Account, Address, Operation, SorobanDataBuilder, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { z } from "zod";
import type { RpcPort } from "./client.ts";
import { safeDiagnostic } from "./diagnostic.ts";
import { poolWrites } from "./footprint.ts";
import { credentialsOf, type Invocation, type WireAuth, type WireInvocation } from "./invocation.ts";

export type Call = Invocation;
/** Who must have signed, and the invocation tree their signature has to cover. */
export interface Signer { readonly address: string; readonly call: Call }

export interface Limits {
  instructions: number; memoryBytes: number; footprintEntries: number; diskReadEntries: number; diskReadBytes: number;
  writeEntries: number; writeBytes: number; eventBytes: number; txSizeBytes: number;
}

export interface Estimate {
  ledger: number; error: string | null;
  instructions: number; memoryBytes: number; diskReadBytes: number; writeBytes: number; eventBytes: number;
  /** LedgerKey XDR, base64. */
  readOnly: string[]; readWrite: string[];
  /** Archived entries the call would restore. Not handled here. */
  restored: number;
}
/** Holds no key. `auth` carries signatures that authorise this one call, so an estimator must be one the operator runs. */
export interface EstimateRequest { rpc: string; networkId: string; source: string; hostFunction: string; auth: string[] }
export type Estimator = (request: EstimateRequest) => Promise<Estimate>;

function refusal(code: string, why: string): Refusal {
  const error = new Refusal(code, { why });
  error.message = why;
  return error;
}
function refuse(ok: unknown, code: string, why: string): asserts ok {
  if (!ok) throw refusal(code, why);
}

/** The whole error, or its first line: a budget error reported from inside a contract call has another first line. */
export const isBudgetRefusal = (error: string) => /^HostError: Error\(Budget, ExceededLimit\)(\n|$)/.test(error);

const count = z.int().nonnegative();
const keyList = z.array(z.string().max(4096)).max(4096);
const failed = z.object({ ledger: count, error: z.string().max(4096) });
const measured = z.object({
  ledger: count, error: z.null().optional(), instructions: count, memoryBytes: count, diskReadBytes: count, writeBytes: count,
  eventBytes: count, readOnly: keyList, readWrite: keyList, restored: count,
});

/** An estimator's answer is outside data whatever its declared type. */
export function parseEstimate(raw: unknown): Estimate {
  const bad = failed.safeParse(raw);
  if (bad.success) {
    return { ledger: bad.data.ledger, error: bad.data.error, instructions: 0, memoryBytes: 0, diskReadBytes: 0, writeBytes: 0, eventBytes: 0, readOnly: [], readWrite: [], restored: 0 };
  }
  const good = measured.safeParse(raw);
  refuse(good.success, "ESTIMATE_BAD_OUTPUT", "the estimator's answer is not an estimate");
  return { ...good.data, error: null };
}

const invokeArgs = (c: Call) => new xdr.InvokeContractArgs({ contractAddress: Address.fromString(c.contract).toScAddress(), functionName: c.fn, args: [...c.args] });
export const hostFunction = (c: Call) => xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs(c));
export const invocation = (c: Call): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invokeArgs(c)),
  subInvocations: (c.sub ?? []).map(invocation),
});
export const fromWire = (node: WireInvocation): Invocation => ({
  contract: node.contract, fn: node.fn, args: node.args.map((a) => xdr.ScVal.fromXdr(a, "base64")), sub: node.sub.map(fromWire),
});

/**
 * The entries a recording simulation would have returned, built from the expected tree for a call the RPC cannot
 * record. Unsigned, each address entry with a fresh random nonce. The source's own entry needs no signature.
 */
export function unsignedAuth(expected: readonly WireAuth[], source: string): xdr.SorobanAuthorizationEntry[] {
  return expected.map(({ address, invocation: tree }) => new xdr.SorobanAuthorizationEntry({
    credentials: address === source
      ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
      : xdr.SorobanCredentials.sorobanCredentialsAddressV2(new xdr.SorobanAddressCredentials({
        address: Address.fromString(address).toScAddress(), nonce: randomBytes(8).readBigInt64BE(), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
      })),
    rootInvocation: invocation(fromWire(tree)),
  }));
}

/**
 * Exactly one entry for each expected signer, each covering exactly that signer's call, none left over. A
 * source-account entry is accepted only for `source`, whose envelope signature is what authorises it.
 */
export function checkAuth(auth: readonly xdr.SorobanAuthorizationEntry[], signers: readonly Signer[], latestLedger: number, source?: string): void {
  const code = "SIGNED_CALL_MISMATCH";
  refuse(auth.length === signers.length, code, `${auth.length} auth entries for ${signers.length} expected signers`);
  const left = [...signers];
  for (const entry of auth) {
    const own = source !== undefined && entry.credentials.type === "sorobanCredentialsSourceAccount";
    const body = own ? null : credentialsOf(entry);
    refuse(own || body, code, `credentials ${entry.credentials.type} are not an address signature`);
    const address = body ? Address.fromScAddress(body.address).toString() : source!;
    const tree = entry.rootInvocation.toXdr("base64");
    const same = left.findIndex((s) => s.address === address && invocation(s.call).toXdr("base64") === tree);
    refuse(same >= 0 || left.some((s) => s.address === address), code, `unexpected signer ${address}`);
    refuse(same >= 0, code, `${address} signed a different call`);
    left.splice(same, 1);
    if (!body) continue;
    refuse(body.signature.type !== "scvVoid", code, `${address} has not signed`);
    refuse(body.signatureExpirationLedger > latestLedger + 2, code, `${address}: signature expires at ${body.signatureExpirationLedger}, ledger is ${latestLedger}`);
  }
}

/** The network's per-transaction limits, read now. */
export async function readLimits(server: Pick<RpcPort, "getLedgerEntries">): Promise<Limits> {
  const read = async (name: string) => {
    const key = xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[name as "configSettingContractComputeV0"] }));
    const entry = (await server.getLedgerEntries(key)).entries[0];
    refuse(entry, "NETWORK_SETTING_MISSING", `no network setting ${name}`);
    return (entry.val as unknown as { configSetting: Record<string, Record<string, unknown>> }).configSetting;
  };
  const value = async (name: string, field: string, of: string) => {
    const found = ((await read(name))[field] as Record<string, unknown> | undefined)?.[of];
    refuse(found !== undefined && Number.isFinite(Number(found)), "NETWORK_SETTING_MISSING", `network setting ${name} has no ${of}`);
    return Number(found);
  };
  const compute = "configSettingContractComputeV0", cost = "configSettingContractLedgerCostV0";
  return {
    instructions: await value(compute, "contractCompute", "txMaxInstructions"),
    memoryBytes: await value(compute, "contractCompute", "txMemoryLimit"),
    diskReadEntries: await value(cost, "contractLedgerCost", "txMaxDiskReadEntries"),
    diskReadBytes: await value(cost, "contractLedgerCost", "txMaxDiskReadBytes"),
    writeEntries: await value(cost, "contractLedgerCost", "txMaxWriteLedgerEntries"),
    writeBytes: await value(cost, "contractLedgerCost", "txMaxWriteBytes"),
    footprintEntries: await value("configSettingContractLedgerCostExtV0", "contractLedgerCostExt", "txMaxFootprintEntries"),
    eventBytes: await value("configSettingContractEventsV0", "contractEvents", "txMaxContractEventsSizeBytes"),
    txSizeBytes: await value("configSettingContractBandwidthV0", "contractBandwidth", "txMaxSizeBytes"),
  };
}

export interface Declared { instructions: number; diskReadBytes: number; writeBytes: number }
export interface Usage { instructions: number; memoryBytes: number; footprintEntries: number; diskReadEntries: number; diskReadBytes: number; writeEntries: number; writeBytes: number; eventBytes: number }

/** Room over the estimate: the ledger moves between estimate and inclusion. Fixed, and refused if it does not fit. */
const pad = (measuredValue: number, percent: number, plus: number) => Math.ceil((measuredValue * (100 + percent)) / 100) + plus;

function ledgerKey(text: string): xdr.LedgerKey {
  try {
    return xdr.LedgerKey.fromXdr(text, "base64");
  } catch {
    throw refusal("ESTIMATE_BAD_OUTPUT", "a footprint key is not a ledger key");
  }
}

export function declare(estimate: Estimate, limits: Limits): { declared: Declared; usage: Usage } {
  refuse(estimate.error === null, "ESTIMATE_CALL_FAILS", `the call itself fails: ${safeDiagnostic(estimate.error ?? "")}`);
  refuse(estimate.restored === 0, "RESTORE_REQUIRED", "the call needs archived entries restored first");
  const figures = [estimate.instructions, estimate.memoryBytes, estimate.diskReadBytes, estimate.writeBytes, estimate.eventBytes];
  refuse(figures.every((x) => Number.isSafeInteger(x) && x >= 0) && estimate.instructions > 0, "ESTIMATE_BAD_OUTPUT", "the estimate is incomplete");
  const keys = [...estimate.readOnly, ...estimate.readWrite];
  refuse(new Set(keys).size === keys.length, "ESTIMATE_BAD_FOOTPRINT", "a footprint key is listed twice");
  // Live contract entries are held in memory by validators; only classic entries are read from disk.
  const classic = keys.filter((k) => !["contractData", "contractCode"].includes(ledgerKey(k).type)).length;
  const usage: Usage = {
    instructions: estimate.instructions, memoryBytes: estimate.memoryBytes, footprintEntries: keys.length, diskReadEntries: classic,
    diskReadBytes: estimate.diskReadBytes, writeEntries: estimate.readWrite.length, writeBytes: estimate.writeBytes, eventBytes: estimate.eventBytes,
  };
  const declared: Declared = {
    instructions: pad(estimate.instructions, 20, 1_000_000), diskReadBytes: pad(estimate.diskReadBytes, 10, 1_024), writeBytes: pad(estimate.writeBytes, 10, 1_024),
  };
  const asked: Usage = { ...usage, ...declared };
  for (const name of Object.keys(asked) as (keyof Usage)[]) {
    refuse(asked[name] <= limits[name], "ESTIMATE_OVER_LIMIT", `${name} ${asked[name]} (estimated ${usage[name]}) is over the network limit ${limits[name]}`);
  }
  return { declared, usage };
}

/**
 * What can be told about a footprint without simulating: the keys any correct one must hold, and no nonce but the
 * signed ones. Other missing keys fail the transaction on the ledger; other extra keys cost resources, within the
 * limits and the fee ceiling. Neither changes what is called or authorised.
 */
function checkFootprint(estimate: Estimate, call: Call, auth: readonly xdr.SorobanAuthorizationEntry[]): void {
  const code = "ESTIMATE_BAD_FOOTPRINT";
  const nonceOf = (address: xdr.ScAddress, nonce: bigint) => `${Address.fromScAddress(address).toString()}:${nonce}`;
  let instance = false;
  const nonces: string[] = [];
  for (const [text, writable] of [...estimate.readOnly.map((k) => [k, false] as const), ...estimate.readWrite.map((k) => [k, true] as const)]) {
    const key = ledgerKey(text);
    refuse(["account", "trustline", "contractData", "contractCode"].includes(key.type), code, `a footprint cannot hold a ${key.type} key`);
    if (key.type !== "contractData") continue;
    const { contract, key: name } = key.contractData;
    if (name.type === "scvLedgerKeyContractInstance" && Address.fromScAddress(contract).toString() === call.contract) instance = true;
    if (name.type === "scvLedgerKeyNonce") {
      refuse(writable, code, "a nonce key is read-only");
      nonces.push(nonceOf(contract, name.nonceKey.nonce));
    }
  }
  refuse(instance, code, "the called contract is not in the footprint");
  const signed = auth.flatMap((entry) => {
    const c = credentialsOf(entry);
    return c ? [nonceOf(c.address, c.nonce)] : [];
  });
  refuse(nonces.sort().join() === signed.sort().join(), code, "the footprint's nonces are not the signed ones");
}

export interface Build {
  passphrase: string; source: string; sequence: string; call: Call; auth: xdr.SorobanAuthorizationEntry[]; signers: readonly Signer[];
  estimate: Estimate; limits: Limits; latestLedger: number;
  /** Stroops. The unused refundable part of `resourceFee` is returned by the network. `maxFee` is the caller's ceiling. */
  resourceFee: bigint; inclusionFee: bigint; maxFee: bigint; timeoutSeconds?: number;
  /** Instead of `timeoutSeconds`. */
  timebounds?: { minTime: number; maxTime: number };
  /** Accept a source-account entry where the expected signer is the source. */
  sourceAuth?: boolean;
}
export interface Built { tx: Transaction; declared: Declared; usage: Usage }

export function buildTransaction(b: Build): Built {
  checkAuth(b.auth, b.signers, b.latestLedger, b.sourceAuth ? b.source : undefined);
  const { declared, usage } = declare(b.estimate, b.limits);
  const total = b.resourceFee + b.inclusionFee;
  if (!(b.resourceFee > 0n && b.inclusionFee > 0n && total <= b.maxFee)) {
    const error = new Refusal("FEE_CAP_EXCEEDED", { feeStroops: total.toString() });
    error.message = `fee ${total} is over the ceiling ${b.maxFee}`;
    throw error;
  }
  const data = new SorobanDataBuilder()
    .setFootprint(b.estimate.readOnly.map(ledgerKey), b.estimate.readWrite.map(ledgerKey))
    .setResources(declared.instructions, declared.diskReadBytes, declared.writeBytes)
    .setResourceFee(b.resourceFee).build();
  const builder = new TransactionBuilder(new Account(b.source, b.sequence), {
    fee: b.inclusionFee.toString(), networkPassphrase: b.passphrase, sorobanData: data, ...(b.timebounds ? { timebounds: b.timebounds } : {}),
  }).addOperation(Operation.invokeHostFunction({ func: hostFunction(b.call), auth: b.auth }));
  if (!b.timebounds) builder.setTimeout(b.timeoutSeconds ?? 90);
  const tx = builder.build();
  // What will be envelope-signed is what was checked.
  const op = tx.operations[0] as { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] };
  refuse(tx.operations.length === 1 && op.func.toXdr("base64") === hostFunction(b.call).toXdr("base64"), "ENVELOPE_MISMATCH", "the built transaction calls something else");
  refuse(op.auth.map((a) => a.toXdr("base64")).join() === b.auth.map((a) => a.toXdr("base64")).join(), "ENVELOPE_MISMATCH", "the built transaction carries other signatures");
  refuse(BigInt(tx.fee) === total, "ENVELOPE_MISMATCH", `the built fee ${tx.fee} is not the checked one`);
  const size = tx.toEnvelope().toXdr().length + 100;
  refuse(size <= b.limits.txSizeBytes, "ESTIMATE_OVER_LIMIT", `transaction size ${size} is over the network limit ${b.limits.txSizeBytes}`);
  return { tx, declared, usage };
}

/** The deployed contract must run exactly the code the caller means to call. */
export async function assertDeployedCode(server: Pick<RpcPort, "getLedgerEntries">, contract: string, wasmHash: string): Promise<void> {
  const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent }));
  const entry = (await server.getLedgerEntries(key)).entries[0];
  const value = (entry?.val as unknown as { contractData?: { val: xdr.ScVal } } | undefined)?.contractData?.val;
  const found = value?.type === "scvContractInstance" && value.instance.executable.type === "contractExecutableWasm"
    ? Buffer.from((value.instance.executable.wasmHash as unknown as { toXdr(): Uint8Array }).toXdr()).toString("hex") : null;
  refuse(found === wasmHash, "WASM_HASH_MISMATCH", `${contract} runs ${found}, expected ${wasmHash}`);
}

export interface Prepare extends Omit<Build, "sequence" | "estimate" | "limits" | "latestLedger"> {
  server: RpcPort; rpcUrl: string; estimator: Estimator;
  /** The wasm the caller means to call. */
  wasmHash: string;
  /** Read from the source account when not given. */
  sequence?: string;
}
export function estimateRequest(rpcUrl: string, passphrase: string, source: string, call: Call, auth: readonly xdr.SorobanAuthorizationEntry[]): EstimateRequest {
  return {
    rpc: rpcUrl, networkId: createHash("sha256").update(passphrase).digest("hex"), source: Address.fromString(source).toScAddress().toXdr("base64"),
    hostFunction: hostFunction(call).toXdr("base64"), auth: auth.map((a) => a.toXdr("base64")),
  };
}

/** As {@link poolWrites}, for an estimate. The fixed resource fee of a local estimate already has room for the keys. */
async function withPoolWrites(server: RpcPort, estimate: Estimate, limits: Limits): Promise<Estimate> {
  if (estimate.error !== null) return estimate;
  let readOnly: xdr.LedgerKey[], readWrite: xdr.LedgerKey[];
  try {
    [readOnly, readWrite] = [estimate.readOnly.map(ledgerKey), estimate.readWrite.map(ledgerKey)];
  } catch {
    return estimate; // refused by `declare`'s caller, with its own reason
  }
  const more = await poolWrites(server, { readOnly, readWrite, instructions: estimate.instructions, writeBytes: estimate.writeBytes });
  if (!more) return estimate;
  const wider = {
    ...estimate, instructions: estimate.instructions + more.instructions, writeBytes: estimate.writeBytes + more.writeBytes,
    readOnly: estimate.readOnly.filter((k) => !more.keys.has(k)), readWrite: [...estimate.readWrite, ...estimate.readOnly.filter((k) => more.keys.has(k))],
  };
  try {
    declare(wider, limits);
  } catch {
    return estimate; // the room `declare` adds does not fit on top: as measured
  }
  return wider;
}

export async function prepare(p: Prepare): Promise<Built & { limits: Limits; estimate: Estimate }> {
  const network = await p.server.getNetwork();
  refuse(network.passphrase === p.passphrase, "NETWORK_MISMATCH", `the RPC serves "${network.passphrase}", not "${p.passphrase}"`);
  await assertDeployedCode(p.server, p.call.contract, p.wasmHash);
  // Refused before anything is estimated: the estimator is given only a call its signers really signed.
  checkAuth(p.auth, p.signers, (await p.server.getLatestLedger()).sequence, p.sourceAuth ? p.source : undefined);
  let answer: unknown;
  try {
    answer = await p.estimator(estimateRequest(p.rpcUrl, p.passphrase, p.source, p.call, p.auth));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw refusal("ESTIMATOR_FAILED", "the estimator did not answer");
  }
  const measured = parseEstimate(answer);
  const limits = await readLimits(p.server);
  const estimate = await withPoolWrites(p.server, measured, limits);
  const sequence = p.sequence ?? (await p.server.getAccount(p.source)).sequenceNumber();
  const built = buildTransaction({ ...p, sequence, estimate, limits, latestLedger: (await p.server.getLatestLedger()).sequence });
  // Last: a call that fails or does not fit is named as that, not as a short footprint.
  checkFootprint(estimate, p.call, p.auth);
  return { ...built, limits, estimate };
}
