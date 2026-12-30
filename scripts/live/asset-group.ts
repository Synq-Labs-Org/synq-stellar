/**
 * TESTNET only. The asset vault group on testnet: upload the three contracts, deploy and link a USDC, an XLM and a
 * mixed group, deposit, let the agent lend within the rules, have the rules refuse it, revoke it, exit, and pay out a
 * former holder as far as the seven-day waits allow.
 *
 * Dry run (the default) reads testnet and simulates; it sends nothing and writes nothing:
 *   node scripts/live/asset-group.ts
 * Sending needs both the switch and a ceiling on fees, after the dry run's total has been agreed:
 *   SYNC_SEND_TESTNET=1 SYNC_KEY_SOURCE=<main>/.secrets/live node scripts/live/asset-group.ts --send --max-xlm <n>
 * With --revoked-call it runs only a small XLM group of its own (keys in .secrets/gaps/asset-group): the agent lends,
 * signs a second loan while it may, a member revokes it, and only then is the signed loan sent. It has to fail on the
 * ledger with nothing moved.
 *
 * Rerun the same command on day 7 and day 14 for the steps that wait. A transaction's hash is saved before it is
 * sent (journal.ts); a rerun looks it up and never sends a second one.
 *
 * Members are plain testnet key pairs, not passkey accounts: what is shown is the contracts, not the sign-in.
 * Refused calls are simulated only, so they cost nothing and leave no transaction on the ledger.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Account, Address, Asset, Keypair, nativeToScVal, Operation, rpc, TransactionBuilder, xdr,
} from "../../packages/identity/test/sdk.ts";
import { createChainClient, type ChainClient } from "../../packages/chain-stellar/src/client.ts";
import { readContract } from "../../packages/chain-stellar/src/reads.ts";
import { compareAddresses } from "../../packages/mandate/src/address.ts";
import { assetParamsToScVal, createAssetMandateParams } from "../../packages/mandate/src/asset-params.ts";
import { spendingRun } from "./ceiling.ts";
import { createJournal, type JournalState } from "./journal.ts";

const ROOT = new URL("../../", import.meta.url);
const RPC = "https://soroban-testnet.stellar.org";
const UNIT = 10_000_000n;
const DAY = 86_400;

/** Testnet addresses, as the plugins pin them (plugins/blend, plugins/oracle-reflector, plugins/oracle-chainlink). */
export const TESTNET_PINS = {
  usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  pool: "CAPBMXIQTICKWFPWFDJWMAKBXBPJZUKLNONQH3MLPLLBKQ643CYN5PRW",
} as const;

export type Group = "usdc" | "xlm" | "mixed";
const GROUPS: readonly Group[] = ["usdc", "xlm", "mixed"];
const MODE = { usdc: "USDC_ONLY", xlm: "XLM_ONLY", mixed: "MIXED" } as const;
export type Role = "deployer" | "agent" | "alice" | "bob" | "carol" | "funder";
const MEMBERS = ["alice", "bob", "carol"] as const;

// ---------------------------------------------------------------- the plan

export interface Step {
  label: string;
  /** Days after the run began before this step can succeed. */
  day: 0 | 7 | 14;
  source: Role;
  /** The kind of call, for the fee estimate of a step that cannot be simulated yet. */
  cost: keyof typeof MEASURED | "upload" | "classic";
  /** The contract a call goes to; absent for classic operations, uploads and deployments. */
  target?: string;
  /** A contract error code the call must be refused with. A refused call is simulated, never sent. */
  refused?: number;
  operation: () => Promise<xdr.Operation> | xdr.Operation;
}

export interface Keys { (role: Role): Keypair }

export interface World {
  client: ChainClient;
  keys: Keys;
  wasm: Record<"vault" | "mandate" | "authority", Buffer>;
  /** Code hashes of the pool and the price sources, read from the ledger. */
  codeHash: (contract: string) => Promise<string>;
  /** When the run began, in ledger seconds: every time in the terms is counted from it. */
  start: number;
  /** Feed ids and proxy addresses of the two price sources. */
  oracle: { reflector: string; chainlink: string; feedXlm: string; feedUsdc: string };
  /** A small XLM group for the revoked call alone: what one member puts in and what the agent lends each time. */
  small?: { deposit: bigint; supply: bigint };
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: number | bigint) => nativeToScVal(BigInt(v), { type: "u64" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const bytes = (b: Buffer) => xdr.ScVal.scvBytes(b);
const vec = (v: xdr.ScVal[]) => xdr.ScVal.scvVec(v);
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));

export function contractId(passphrase: string, deployer: string, salt: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({
    networkId: sha256(passphrase),
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(deployer).toScAddress(), salt })),
  }));
  return Address.contract(sha256(Buffer.from(preimage.toXdr()))).toString();
}

export function plan(w: World): { steps: Step[]; contracts: Record<Group, Record<"vault" | "mandate" | "authority", string>> } {
  const { passphrase, networkId } = w.client.network;
  const usdcAsset = new Asset("USDC", TESTNET_PINS.usdcIssuer);
  const usdc = usdcAsset.contractId(passphrase), xlm = Asset.native().contractId(passphrase);
  const hashes = { vault: sha256(w.wasm.vault), mandate: sha256(w.wasm.mandate), authority: sha256(w.wasm.authority) };
  const release = sha256(Buffer.concat([hashes.vault, hashes.mandate, hashes.authority]));
  const salt = (g: Group, role: string) => sha256(`asset-group:${release.toString("hex")}:${g}:${role}`);
  const who = (r: Role) => w.keys(r).publicKey();
  const contracts = Object.fromEntries(GROUPS.map((g) => [g, {
    vault: contractId(passphrase, who("deployer"), salt(g, "vault")),
    mandate: contractId(passphrase, who("deployer"), salt(g, "mandate")),
    authority: contractId(passphrase, who("deployer"), salt(g, "authority")),
  }])) as ReturnType<typeof plan>["contracts"];
  const steps: Step[] = [];
  const add = (s: Step) => steps.push(s);
  const call = (label: string, source: Role, contract: string, fn: string, args: () => Promise<xdr.ScVal[]> | xdr.ScVal[],
    cost: Step["cost"], extra: Partial<Step> = {}) => add({
    label, day: 0, source, cost, target: contract,
    operation: async () => Operation.invokeContractFunction({ contract, function: fn, args: await args() }), ...extra,
  });

  // Test USDC for the members, from the project's funded account.
  for (const m of MEMBERS) {
    add({ label: `trust:${m}`, day: 0, source: m, cost: "classic", operation: () => Operation.changeTrust({ asset: usdcAsset }) });
    add({ label: `usdc:${m}`, day: 0, source: "funder", cost: "classic",
      operation: () => Operation.payment({ destination: who(m), asset: usdcAsset, amount: "2" }) });
  }
  for (const name of ["vault", "mandate", "authority"] as const) {
    add({ label: `upload:${name}`, day: 0, source: "deployer", cost: "upload", operation: () => Operation.uploadContractWasm({ wasm: w.wasm[name] }) });
  }

  const founders = MEMBERS.map(who).sort(compareAddresses);
  const allowed = (g: Group, asset: 0 | 1) => g === "mixed" || (g === "usdc") === (asset === 0);
  const groupId = (g: Group) => salt(g, "group");

  const deploy = (g: Group, role: "vault" | "mandate" | "authority", args: () => Promise<xdr.ScVal[]>) => add({
    label: `${g}:deploy:${role}`, day: 0, source: "deployer", cost: "deploy",
    operation: async () => Operation.createCustomContract({
      address: Address.fromString(who("deployer")), wasmHash: hashes[role], salt: salt(g, role), constructorArgs: await args(),
    }),
  });

  /** The terms of one version. `members` is who the version names. */
  const terms = async (g: Group, version: number, members: readonly Role[], deadlineDays: number) => {
    const pool = TESTNET_PINS.pool;
    const code = await w.codeHash(pool);
    const limit = (asset: 0 | 1) => allowed(g, asset)
      ? { maxAction: 100n * UNIT, maxPeriodSpend: 100n * UNIT, agentBudget: 100n * UNIT, minLiquidBps: 1_000, expenseMaxOp: 0n, expenseMaxPeriod: 0n }
      : { maxAction: 0n, maxPeriodSpend: 0n, agentBudget: 0n, minLiquidBps: 0, expenseMaxOp: 0n, expenseMaxPeriod: 0n };
    const cap = { bps: 0, amount: 0n };
    return createAssetMandateParams({
      version, groupId: groupId(g).toString("hex"), networkId, vault: contracts[g].vault, authority: contracts[g].authority,
      mode: MODE[g], usdc, xlm, members: members.map(who).sort(compareAddresses),
      assets: [limit(0), limit(1)],
      pools: ([0, 1] as const).filter((a) => allowed(g, a)).map((asset) => ({ pool, wasmHash: code, asset, maxExposureBps: 6_000 })),
      // A mixed group has price terms; priced deposits stay off.
      price: g === "mixed" ? [{
        reflectorMaxAge: 600n, xlmMaxAge: 14_400n, usdcMaxAge: 90_000n, maxDivergenceBps: 200, haircutBps: 200,
        minRate: 1n, maxRate: 1_000_000_000_000n, op: cap, member: cap, period: cap, lifeBps: 0, xlmMinBps: 0, xlmMaxBps: 10_000,
      }] : [],
      expensePayee: [], periodSecs: 86_400n, agent: who("agent"), agentExpiresAt: BigInt(w.start + 30 * DAY),
      approvalDeadline: BigInt(w.start + deadlineDays * DAY), expiresAt: BigInt(w.start + 60 * DAY),
      termsHash: sha256(`asset-group terms ${g} ${version}`).toString("hex"),
    } as Parameters<typeof createAssetMandateParams>[0]);
  };
  const hashOf = async (g: Group, version: number, members: readonly Role[], deadline: number) =>
    bytes(sha256(Buffer.from(assetParamsToScVal(await terms(g, version, members, deadline)).toXdr())));

  const propose = (g: Group, version: number, members: readonly Role[], approvers: readonly Role[], deadline: number) => {
    call(`${g}:terms${version}:propose`, "alice", contracts[g].mandate, "propose",
      async () => [addr(who("alice")), assetParamsToScVal(await terms(g, version, members, deadline))], "propose");
    for (const m of approvers) {
      call(`${g}:terms${version}:approve:${m}`, m, contracts[g].mandate, "approve",
        async () => [addr(who(m)), await hashOf(g, version, members, deadline)], "approve");
    }
  };

  for (const g of GROUPS) {
    const c = contracts[g];
    deploy(g, "vault", async () => [struct({
      mode: u32({ usdc: 0, xlm: 1, mixed: 2 }[g]), mandate: addr(c.mandate), authority: addr(c.authority), usdc: addr(usdc), xlm: addr(xlm),
      min_first: vec([i128(1_000_000n), i128(1_000_000n)]), allow_priced_deposit: xdr.ScVal.scvBool(false),
      oracle: vec(g === "mixed" ? [struct({
        reflector: addr(w.oracle.reflector), reflector_hash: bytes(Buffer.from(await w.codeHash(w.oracle.reflector), "hex")),
        chainlink: addr(w.oracle.chainlink), chainlink_hash: bytes(Buffer.from(await w.codeHash(w.oracle.chainlink), "hex")),
        feed_xlm: bytes(Buffer.from(w.oracle.feedXlm, "hex")), feed_usdc: bytes(Buffer.from(w.oracle.feedUsdc, "hex")),
      })] : []),
    })]);
    deploy(g, "authority", async () => [addr(c.mandate), addr(c.vault)]);
    deploy(g, "mandate", async () => [
      bytes(groupId(g)), addr(c.vault), bytes(hashes.vault), addr(c.authority), bytes(hashes.authority),
      u32({ usdc: 0, xlm: 1, mixed: 2 }[g]), addr(usdc), addr(xlm), vec(founders.map(addr)),
    ]);
    propose(g, 1, MEMBERS, MEMBERS, 5);
    call(`${g}:terms1:activate`, "deployer", c.mandate, "activate", async () => [await hashOf(g, 1, MEMBERS, 5)], "activate");
  }

  // ---- deposits
  const op = (label: string) => bytes(sha256(`asset-group:${release.toString("hex")}:op:${label}`));
  const deadline = () => u64(w.start + 20 * DAY);
  const deposit = (label: string, g: Group, m: Role, asset: 0 | 1, amount: bigint, extra: Partial<Step> = {}) =>
    call(label, m, contracts[g].vault, "deposit", async () => [
      addr(who(m)), addr(who(m)), u32(asset), i128(amount), i128(0n), await hashOf(g, 1, MEMBERS, 5), deadline(), op(label),
      xdr.ScVal.scvBool(false),
    ], "deposit", extra);
  for (const m of MEMBERS) deposit(`usdc:deposit:${m}`, "usdc", m, 0, UNIT);
  for (const m of ["alice", "bob"] as const) deposit(`xlm:deposit:${m}`, "xlm", m, 1, w.small?.deposit ?? 20n * UNIT);
  for (const m of ["alice", "bob"] as const) {
    call(`mixed:ratio:${m}`, m, contracts.mixed.vault, "deposit_ratio", async () => [
      addr(who(m)), addr(who(m)), i128(UNIT / 2n), i128(5n * UNIT), i128(0n), await hashOf("mixed", 1, MEMBERS, 5), deadline(), op(`mixed:ratio:${m}`),
    ], "deposit_ratio");
  }
  // PricedNotAllowed or PricedDisabled: the group holds both, so one asset alone would need a price.
  deposit("mixed:refused:priced", "mixed", "carol", 0, UNIT / 10n, { refused: 818 });

  // ---- the agent
  const ticket = async (label: string, g: Group, action: number, asset: 0 | 1, amount: bigint, minEffect: bigint, epoch = 1) => [struct({
    agent: addr(who("agent")), lease: u64(g === "mixed" && asset === 1 ? 2 : 1), action: u32(action), pool: addr(TESTNET_PINS.pool),
    asset: addr(asset === 0 ? usdc : xlm), amount: i128(amount), min_effect: i128(minEffect), nonce: op(label), deadline: deadline(),
    mandate_hash: await hashOf(g, 1, MEMBERS, 5), epoch: u32(epoch), snapshot_hash: op(`snapshot:${label}`), plan_hash: op(`plan:${label}`),
  })];
  const execute = (label: string, g: Group, action: number, asset: 0 | 1, amount: bigint, minEffect: bigint, extra: Partial<Step> = {}) =>
    call(label, "agent", contracts[g].vault, "execute", () => ticket(label, g, action, asset, amount, minEffect),
      action === 2 ? "withdraw" : "supply", extra);
  for (const [g, asset] of [["usdc", 0], ["xlm", 1], ["mixed", 0], ["mixed", 1]] as const) {
    call(`${g}:root:${asset}`, "agent", contracts[g].authority, "open_root", () => [addr(who("agent")), u32(asset)], "small");
    execute(`${g}:supply:${asset}`, g, 1, asset, g === "usdc" ? UNIT : g === "xlm" ? w.small?.supply ?? 10n * UNIT : asset === 0 ? UNIT / 4n : 2n * UNIT, 0n);
  }
  // Exposure: the position may be at most 60% of the asset's holdings. A withdrawal must sign what it takes.
  execute("usdc:refused:exposure", "usdc", 1, 0, UNIT * 13n / 10n, 0n, { refused: 842 });
  execute("usdc:refused:withdraw-signs-nothing", "usdc", 2, 0, UNIT / 2n, 0n, { refused: 840 });
  execute("usdc:withdraw", "usdc", 2, 0, UNIT / 2n, UNIT / 2n);
  call("usdc:revoke-agent", "bob", contracts.usdc.mandate, "revoke_agent", () => [addr(who("bob"))], "small");
  execute("usdc:refused:revoked", "usdc", 1, 0, UNIT / 10n, 0n, { refused: 1004 });

  // ---- exits, with nobody else's help: the member is the only signer and pays the fee
  const exit = (g: Group, m: Role, shares: bigint, extra: Partial<Step> = {}) => {
    const label = `${g}:exit:${m}`;
    call(label, m, contracts[g].vault, "redeem_in_kind",
      () => [addr(who(m)), i128(shares), i128(0n), i128(0n), vec([]), op(label)], "exit", extra);
  };
  // First deposits mint one share per atom; a ratio group starts at one share per USDC atom.
  exit("usdc", "alice", UNIT);
  exit("xlm", "alice", 20n * UNIT);
  exit("xlm", "bob", 20n * UNIT);
  exit("mixed", "alice", UNIT / 2n);
  exit("mixed", "bob", UNIT / 2n);

  // ---- a former holder. Version 2 leaves carol out and she signs it; version 3 she does not sign. The waits are
  // counted from the proposal and the activation, so a rerun at the very edge of day 7 or 14 may still be too early:
  // that step then fails in simulation, nothing is sent, and a later rerun continues.
  const pay = (label: string, day: Step["day"], extra: Partial<Step> = {}) =>
    call(label, "alice", contracts.usdc.vault, "pay_out_former", () => [addr(who("alice")), addr(who("carol"))], "payout", { day, ...extra });
  const two = ["alice", "bob"] as const;
  propose("usdc", 2, two, MEMBERS, 5);
  call("usdc:terms2:activate", "deployer", contracts.usdc.mandate, "activate", async () => [await hashOf("usdc", 2, two, 5)], "activate");
  pay("usdc:refused:signed", 0, { refused: 859 });
  propose("usdc", 3, two, two, 12);
  const third = async () => [await hashOf("usdc", 3, two, 12)];
  call("usdc:refused:holder-wait", "deployer", contracts.usdc.mandate, "activate", third, "activate", { refused: 914 });
  call("usdc:terms3:activate", "deployer", contracts.usdc.mandate, "activate", third, "activate", { day: 7 });
  pay("usdc:refused:too-soon", 7, { refused: 860 });
  pay("usdc:pay-out", 14);
  exit("usdc", "bob", UNIT);
  steps[steps.length - 1]!.day = 14;
  if (w.small) {
    call("xlm:revoke-agent", "bob", contracts.xlm.mandate, "revoke_agent", () => [addr(who("bob"))], "small");
    execute("xlm:supply-after-revoke", "xlm", 1, 1, w.small.supply, 0n);
  }
  return { steps, contracts };
}

// ---------------------------------------------------------------- fees

/**
 * Resources of each kind of call: the dearest measured for a mixed group of 16 holders and four positions against
 * the upstream Blend pool (contracts/ABI_NOTES.md), so a ceiling for these three-member groups. `deploy` and `small`
 * are not measured and are set high.
 * [instructions, entries written, entries read from disk, bytes read from disk, bytes written, event bytes]
 */
export const MEASURED = {
  propose: [2_100_000, 5, 2, 500, 4_100, 400], approve: [1_100_000, 2, 2, 500, 300, 300], activate: [4_300_000, 2, 2, 500, 3_700, 300],
  deposit: [5_900_000, 7, 3, 600, 3_800, 900], deposit_ratio: [3_600_000, 9, 3, 600, 2_500, 900],
  supply: [11_300_000, 10, 3, 600, 3_000, 1_500], withdraw: [7_200_000, 7, 3, 600, 1_800, 1_500],
  exit: [21_500_000, 21, 3, 600, 5_800, 2_700], payout: [23_300_000, 20, 3, 600, 5_600, 2_600],
  small: [3_000_000, 4, 2, 500, 1_500, 600], deploy: [6_000_000, 3, 2, 500, 2_000, 0],
} as const;

export interface Rates {
  instructionsPer10k: number; readEntry: number; writeEntry: number; read1kb: number; write1kb: number;
  history1kb: number; bandwidth1kb: number; events1kb: number; rentPer1kb: number; rentDenominator: number;
}

/** An estimate in stroops, high on purpose: every byte written is taken as new and rented for 120 days. */
export function computedFee(kind: keyof typeof MEASURED, r: Rates, txBytes = 4_096): bigint {
  const [instructions, writes, reads, readBytes, writeBytes, eventBytes] = MEASURED[kind];
  const per1kb = (bytesOf: number, rate: number) => Math.ceil((bytesOf * rate) / 1024);
  const rent = Math.ceil((writeBytes * r.rentPer1kb * 2_073_600) / (1024 * r.rentDenominator));
  const fee = Math.ceil((instructions * r.instructionsPer10k) / 10_000) + reads * r.readEntry + writes * r.writeEntry
    + per1kb(readBytes, r.read1kb) + per1kb(writeBytes, r.write1kb) + per1kb(txBytes + 300, r.history1kb)
    + per1kb(txBytes, r.bandwidth1kb) + per1kb(eventBytes, r.events1kb) + rent;
  return BigInt(Math.ceil(fee * 1.25)) + 100n;
}

export async function readRates(server: Pick<rpc.Server, "getLedgerEntries">): Promise<Rates> {
  const read = async (name: string, field: string): Promise<Record<string, unknown>> => {
    const key = xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId[name as "configSettingContractComputeV0"] }));
    const entry = (await server.getLedgerEntries(key)).entries[0];
    const found = (entry?.val as unknown as { configSetting?: Record<string, Record<string, unknown>> })?.configSetting?.[field];
    if (!found) throw new Error(`no network setting ${name}`);
    return found;
  };
  const num = (of: Record<string, unknown>, field: string) => {
    const n = Number(of[field]);
    if (!Number.isFinite(n)) throw new Error(`network setting has no ${field}`);
    return n;
  };
  const cost = await read("configSettingContractLedgerCostV0", "contractLedgerCost");
  const archival = await read("configSettingStateArchival", "stateArchivalSettings");
  const window = (await read("configSettingLiveSorobanStateSizeWindow", "liveSorobanStateSizeWindow")) as unknown as bigint[];
  const size = window.reduce((a, b) => a + Number(b), 0) / window.length;
  const target = num(cost, "sorobanStateTargetSizeBytes");
  const low = num(cost, "rentFee1KbSorobanStateSizeLow"), high = num(cost, "rentFee1KbSorobanStateSizeHigh");
  const grown = size <= target ? low + ((high - low) * size) / target
    : high + ((high - low) * (size - target) * num(cost, "sorobanStateRentFeeGrowthFactor")) / target;
  return {
    instructionsPer10k: num(await read("configSettingContractComputeV0", "contractCompute"), "feeRatePerInstructionsIncrement"),
    readEntry: num(cost, "feeDiskReadLedgerEntry"), writeEntry: num(cost, "feeWriteLedgerEntry"), read1kb: num(cost, "feeDiskRead1Kb"),
    write1kb: num(await read("configSettingContractLedgerCostExtV0", "contractLedgerCostExt"), "feeWrite1Kb"),
    history1kb: num(await read("configSettingContractHistoricalDataV0", "contractHistoricalData"), "feeHistorical1Kb"),
    bandwidth1kb: num(await read("configSettingContractBandwidthV0", "contractBandwidth"), "feeTxSize1Kb"),
    events1kb: num(await read("configSettingContractEventsV0", "contractEvents"), "feeContractEvents1Kb"),
    rentPer1kb: Math.max(1_000, Math.ceil(grown)), rentDenominator: num(archival, "persistentRentRateDenominator"),
  };
}

// ---------------------------------------------------------------- running

export interface RunState extends JournalState { values: Record<string, unknown> }

export interface Ports {
  world: World;
  state: RunState;
  /** Durable when it returns; never called in a dry run. */
  save: () => void;
  /** Absent for a dry run. */
  send?: { maxStroops: bigint };
  /** Sends only these steps; every step when left out. */
  only?: (label: string) => boolean;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<unknown>;
  now: () => Promise<number>;
}

export interface Line { label: string; day: number; how: "simulated" | "computed" | "refused" | "not yet" | "done"; stroops: bigint }

/** What a simulation answers: the fee the assembled transaction would pay, or why it fails. */
async function simulate(w: World, server: rpc.Server, step: Step, sequence: string) {
  const source = new Account(w.keys(step.source).publicKey(), sequence);
  const tx = new TransactionBuilder(source, { fee: "100", networkPassphrase: w.client.network.passphrase })
    .addOperation(await step.operation()).setTimeout(90).build();
  const sim = await server.simulateTransaction(tx);
  return rpc.Api.isSimulationError(sim) ? { error: sim.error } : { error: null, fee: 100n + BigInt(sim.minResourceFee) };
}

const exists = async (server: rpc.Server, contract: string) =>
  (await server.getLedgerEntries(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: Address.fromString(contract).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  })))).entries.length > 0;

/** Every step's expected fee. Sends nothing. */
export async function dryRun(p: Ports): Promise<Line[]> {
  // The chain client refuses an endpoint that is not testnet.
  const server = (await p.world.client.rpc()) as rpc.Server;
  const rates = await readRates(server);
  const lines: Line[] = [];
  for (const step of plan(p.world).steps) {
    const line = (how: Line["how"], stroops: bigint) => lines.push({ label: step.label, day: step.day, how, stroops });
    // Every step is built, sent or not: the code hashes are read and every version of the terms is validated.
    await step.operation();
    if (p.state.txs[step.label]) line("done", BigInt(p.state.txs[step.label]!.feeCharged));
    else if (step.refused) line("refused", 0n);
    else if (step.cost === "classic") line("computed", 100n);
    else {
      // An upload can always be simulated; a call only once its contract is there.
      if (step.cost === "upload" || (step.target && await exists(server, step.target))) {
        const sim = await simulate(p.world, server, step, "0");
        if (sim.error === null) { line("simulated", sim.fee!); continue; }
        if (step.cost === "upload") throw new Error(`${step.label}: ${sim.error}`);
      }
      line("computed", computedFee(step.cost, rates));
    }
  }
  return lines;
}

/** Sends each step once, in order, up to the first step whose day has not come. */
export async function send(p: Ports): Promise<Line[]> {
  if (!p.send) throw new Error("not a sending run");
  const server = (await p.world.client.rpc()) as rpc.Server;
  const transactions = createJournal({ client: p.world.client, state: p.state, save: p.save, ...(p.sleep ? { sleep: p.sleep } : {}) });
  const lines: Line[] = [];
  let committed = 0n;
  for (const step of plan(p.world).steps) {
    if (p.only && !p.only(step.label)) continue;
    const line = (how: Line["how"], stroops: bigint) => lines.push({ label: step.label, day: step.day, how, stroops });
    if ((await p.now()) < p.world.start + step.day * DAY) { line("not yet", 0n); continue; }
    if (step.refused) {
      if (p.state.values[step.label]) { line("refused", 0n); continue; }
      const account = await server.getAccount(p.world.keys(step.source).publicKey());
      const sim = await simulate(p.world, server, step, account.sequenceNumber());
      if (!sim.error?.includes(`Error(Contract, #${step.refused})`)) {
        throw new Error(`${step.label}: expected refusal ${step.refused}, got ${sim.error?.slice(0, 400) ?? "success"}`);
      }
      p.state.values[step.label] = { refused: step.refused };
      p.save();
      line("refused", 0n);
      continue;
    }
    const facts = await transactions.journal(step.label, async () => {
      const key = p.world.keys(step.source);
      const operation = await step.operation();
      let tx = new TransactionBuilder(await server.getAccount(key.publicKey()), { fee: "10000", networkPassphrase: p.world.client.network.passphrase })
        .addOperation(operation).setTimeout(90).build();
      if (step.cost !== "classic") tx = (await server.prepareTransaction(tx)) as typeof tx;
      // Checked before signing: nothing above the agreed total leaves this process.
      if (committed + BigInt(tx.fee) > p.send!.maxStroops) {
        throw new Error(`${step.label}: not sent; its fee ${tx.fee} would pass the ceiling of ${p.send!.maxStroops} stroops`);
      }
      tx.sign(key);
      return tx;
    });
    if (facts.status !== "SUCCESS") throw new Error(`${step.label} ${facts.hash}: ${facts.status} ${facts.contractErrors}`);
    committed += BigInt(facts.feeCharged);
    line("done", BigInt(facts.feeCharged));
  }
  return lines;
}

/** Both switches, or nothing is sent. */
export function sendingCeiling(argv: readonly string[], env: Record<string, string | undefined>): { maxStroops: bigint } | undefined {
  if (!argv.includes("--send")) return undefined;
  if (env.SYNC_SEND_TESTNET !== "1") throw new Error("--send also needs SYNC_SEND_TESTNET=1");
  const at = argv.indexOf("--max-xlm");
  const xlm = at < 0 ? NaN : Number(argv[at + 1]);
  if (!(xlm > 0)) throw new Error("--send also needs --max-xlm <ceiling on all fees>");
  return { maxStroops: BigInt(Math.floor(xlm * 1e7)) };
}

export const total = (lines: readonly Line[]) => lines.reduce((a, l) => a + l.stroops, 0n);
const xlmOf = (stroops: bigint) => (Number(stroops) / 1e7).toFixed(4);

// ---------------------------------------------------------------- the revoked agent

/**
 * A loan the agent signed while it was allowed is sent after a member revoked it. The honest loan of the same size
 * before it is the control: the same key, group and call succeeded then.
 */
export async function revokedCall(p: Ports): Promise<void> {
  const server = (await p.world.client.rpc()) as rpc.Server;
  const { steps, contracts } = plan(p.world);
  const vault = contracts.xlm.vault;
  await send({ ...p, only: (label) => /^xlm:(deploy|terms1|deposit:alice|root|supply:)/.test(label) && label !== "xlm:supply-after-revoke" });
  const xlm = Asset.native().contractId(p.world.client.network.passphrase);
  const held = async () => JSON.stringify([
    (await readContract(p.world.client, xlm, "balance", [addr(vault)])).value,
    (await readContract(p.world.client, vault, "book", [])).value,
  ], (_k, v: unknown) => (typeof v === "bigint" ? String(v) : v));
  const step = (label: string) => steps.find((s) => s.label === label)!;
  const agent = p.world.keys("agent");
  let late = new TransactionBuilder(await server.getAccount(agent.publicKey()), { fee: "10000", networkPassphrase: p.world.client.network.passphrase })
    .addOperation(await step("xlm:supply-after-revoke").operation()).setTimeout(300).build();
  // Simulated and signed before the revocation: this is what the agent's authority said then.
  late = (await server.prepareTransaction(late)) as typeof late;
  late.sign(agent);
  console.log("  signed while the agent was allowed; nothing sent yet");
  await send({ ...p, only: (label) => label === "xlm:revoke-agent" });
  const before = await held();
  const facts = await createJournal({ client: p.world.client, state: p.state, save: p.save }).journal("xlm:supply-after-revoke", async () => late);
  if (facts.status === "SUCCESS") throw new Error(`SECURITY: the revoked agent's call was accepted: ${facts.hash}`);
  if (!facts.contractErrors.join().includes("1004")) throw new Error(`failed for another reason: ${facts.contractErrors} ${facts.hash}`);
  const after = await held();
  if (after !== before) throw new Error(`the vault changed: ${before} then ${after}`);
  console.log(`  refused on the ledger with AgentRevoked (1004), fee ${facts.feeCharged}; the vault holds and books ${after}, as before`);
}

// ---------------------------------------------------------------- command line

async function main() {
  const sending = sendingCeiling(process.argv, process.env);
  const { CHAINLINK_TESTNET } = await import("../../plugins/oracle-chainlink/src/index.ts");
  const { REFLECTOR_TESTNET } = await import("../../plugins/oracle-reflector/src/index.ts");
  const client = createChainClient({ rpcUrl: RPC });
  const server = (await client.rpc()) as rpc.Server;
  const small = process.argv.includes("--revoked-call");
  const run = small && sending ? spendingRun("asset-group revoked call", 6) : undefined;
  const secrets = new URL(small ? ".secrets/gaps/asset-group/" : ".secrets/asset-group/", ROOT);
  const write = (name: string, text: string) => {
    mkdirSync(secrets, { recursive: true, mode: 0o700 });
    const tmp = new URL(`${name}.tmp`, secrets);
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, new URL(name, secrets));
  };
  const file = new URL("state.json", secrets);
  const state: RunState = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { pending: {}, txs: {}, values: {} };
  const save = () => write("state.json", JSON.stringify(state, null, 2));
  const source = process.env.SYNC_KEY_SOURCE;
  const held = new Map<Role, Keypair>();
  // A dry run uses keys that exist and otherwise throw-away ones, so it leaves nothing behind.
  const keys: Keys = (role) => {
    let key = held.get(role);
    if (key) return key;
    const at = role === "funder" && source ? new URL(`file://${source.replace(/\/?$/, "/")}funder.secret`) : new URL(`${role}.secret`, secrets);
    if (existsSync(at)) key = Keypair.fromSecret(readFileSync(at, "utf8").trim());
    else {
      if (sending && role === "funder") throw new Error("SYNC_KEY_SOURCE must name the folder holding the funder's key");
      key = Keypair.random();
      if (sending) write(`${role}.secret`, key.secret());
    }
    held.set(role, key);
    return key;
  };
  const wasmDir = process.env.SYNC_WASM_DIR?.replace(/\/?$/, "/") ?? fileURLToPath(new URL("contracts/target/wasm32v1-none/release/", ROOT));
  const wasm = {
    vault: readFileSync(`${wasmDir}sync_asset_vault.wasm`), mandate: readFileSync(`${wasmDir}sync_asset_mandate.wasm`),
    authority: readFileSync(`${wasmDir}sync_asset_authority.wasm`),
  };
  const now = async () => Number((await server.getLatestLedger()).closeTime);
  const codes = new Map<string, string>();
  const codeHash = async (contract: string) => {
    let hash = codes.get(contract);
    if (hash) return hash;
    const entry = (await server.getLedgerEntries(xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    })))).entries[0];
    const data = entry?.val as unknown as { contractData?: { val: { instance?: { executable: { wasmHash?: unknown } } } } };
    const found = data?.contractData?.val.instance?.executable.wasmHash;
    if (!found) throw new Error(`no code at ${contract}`);
    // The SDK's hash type: its XDR is the 32 bytes themselves.
    hash = Buffer.from((found as unknown as { toXdr: () => Uint8Array }).toXdr()).toString("hex");
    codes.set(contract, hash);
    return hash;
  };
  if (sending && state.values.start === undefined) {
    state.values.start = await now();
    save();
  }
  const world: World = {
    client, keys, wasm, codeHash, start: Number(state.values.start ?? (await now())),
    ...(small ? { small: { deposit: UNIT, supply: UNIT / 5n } } : {}),
    oracle: {
      reflector: REFLECTOR_TESTNET.externalMarkets.contractId, chainlink: CHAINLINK_TESTNET.xlmUsd.proxyId,
      feedXlm: CHAINLINK_TESTNET.xlmUsd.feedId, feedUsdc: CHAINLINK_TESTNET.usdcUsd.feedId,
    },
  };
  const ports: Ports = { world, state, save, now, ...(sending ? { send: sending } : {}) };
  if (sending) {
    for (const role of ["deployer", "agent", ...MEMBERS] as const) {
      const account = keys(role).publicKey();
      if (await server.getAccount(account).catch(() => null)) continue;
      const response = await fetch(`https://friendbot.stellar.org/?addr=${account}`);
      if (!response.ok) throw new Error(`friendbot ${response.status}`);
    }
  }
  if (small) {
    if (!sending) { console.log("dry run: --revoked-call sends nothing without SYNC_SEND_TESTNET=1, --send and --max-xlm"); return; }
    try { await revokedCall(ports); } finally {
      // Fees, and what was put into the group.
      const fees = Object.values(state.txs).reduce((sum, t) => sum + Number(t.feeCharged), 0);
      run!.spent((fees + Number(UNIT)) / 1e7);
    }
    return;
  }
  const lines = sending ? await send(ports) : await dryRun(ports);
  for (const l of lines) console.log(`day ${String(l.day).padStart(2)}  ${l.label.padEnd(38)} ${l.how.padEnd(9)} ${xlmOf(l.stroops).padStart(10)} XLM`);
  console.log(`\n${lines.length} steps, ${sending ? "fees paid" : "expected fees"} ${xlmOf(total(lines))} XLM`);
  if (sending) {
    // The links, read back from the ledger.
    const { contracts } = plan(world);
    for (const g of GROUPS) {
      const c = contracts[g];
      for (const [name, at] of Object.entries(c)) {
        const expected = sha256(wasm[name as keyof typeof wasm]).toString("hex");
        if ((await codeHash(at)) !== expected) throw new Error(`${g} ${name} runs other code`);
      }
      const config = (await readContract(client, c.vault, "config", [])).value as { mandate: string; authority: string };
      const links = (await readContract(client, c.authority, "config", [])).value as string[];
      if (config.mandate !== c.mandate || config.authority !== c.authority || links[0] !== c.mandate || links[1] !== c.vault) {
        throw new Error(`${g}: the links differ from the plan`);
      }
      console.log(`${g}: vault ${c.vault} mandate ${c.mandate} authority ${c.authority}: code and links as planned`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
