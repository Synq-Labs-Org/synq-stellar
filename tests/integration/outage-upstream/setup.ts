/**
 * Deploys one group of the released contracts for one run: node tests/integration/outage-upstream/setup.ts <name>.
 * Without SYNC_UPSTREAM_SEND=yes it only prints what it would do. Rerunnable.
 */
import { releaseHashes } from "../../../scripts/live/facts.ts";
import { readContractIdentity } from "../../../packages/chain-stellar/src/index.ts";
import { contractIdFor } from "../../../packages/identity/src/index.ts";
import { Address, Asset, Operation, scValToNative, xdr } from "../../../packages/identity/test/sdk.ts";
import { encodeParams, paramsToScVal, termsHash, type MandateParams } from "../../../packages/mandate/src/index.ts";
import { BLEND_POOL } from "../../../plugins/blend/src/index.ts";
import { createMember, memberInvoke, storedMember } from "./member.ts";
import {
  addr, bytes32, direct, hasGroup, i128, json, keptDatabase, key, node, operate, PASSPHRASE, POOL, read, readState, SEND, sha256, u32, u64, UNIT, writePrivate, type Group,
} from "./lib.ts";

const XLM = Asset.native().contractId(PASSPHRASE);
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5").contractId(PASSPHRASE);

/** Whole units of the group's asset. */
export const GROUPS = {
  outage: { asset: XLM, deposit: 300n, maxAction: 100n, cap: 150n },
  crash: { asset: XLM, deposit: 300n, maxAction: 100n, cap: 200n },
  competition: { asset: XLM, deposit: 300n, maxAction: 100n, cap: 150n },
  cctp: { asset: USDC, deposit: 0n, maxAction: 1n, cap: 1n },
} as const;

const name = process.argv[2] as keyof typeof GROUPS;
const spec = GROUPS[name];
if (!spec) throw new Error(`usage: setup.ts ${Object.keys(GROUPS).join("|")}`);

const founder = key("founder");
const agent = key(`agent-${name}`);
const source = key(`source-${name}`);
const release = releaseHashes();
console.log(`group ${name}: founder ${founder.publicKey()} agent ${agent.publicKey()} source ${source.publicKey()}`);
console.log(`asset ${spec.asset} deposit ${spec.deposit} max action ${spec.maxAction} period and agent budget ${spec.cap}`);
if (!SEND) {
  console.log(`would send: friendbot for missing accounts, 3 contract deploys, propose, approve, activate, open_root${spec.deposit ? ", deposit" : ""}`);
  process.exit(0);
}
const run = process.env.SYNC_UPSTREAM_RUN ?? "1";
if (hasGroup(name) && readState<{ run?: string } | null>(`group-${name}.json`, null)?.run === run) {
  console.log(`already deployed (run ${run}); set SYNC_UPSTREAM_RUN to another value for a fresh group`);
  process.exit(0);
}

for (const account of [founder, agent, source]) {
  if (await node.getAccount(account.publicKey()).catch(() => null)) continue;
  const response = await fetch(`https://friendbot.stellar.org/?addr=${account.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot ${response.status}`);
}

// A deposit intent's member must be a contract account, so the cctp group's only member is one.
const smart = name === "cctp";
let member = founder.publicKey();
if (smart) {
  const db = await keptDatabase("sync_upstream_cctp");
  member = (await createMember(db.pool, founder)).account;
  await db.pool.end();
  console.log(`member smart account ${member} (EMULATOR passkey) deployed by ${storedMember()!.deployTx}`);
}

const label = (step: string) => `${name}:${release.vault.slice(0, 8)}:${run}:${step}`;
const saltOf = (role: string) => sha256(`sync-upstream:${label(role)}`);
const idOf = (role: string) => contractIdFor(PASSPHRASE, founder.publicKey(), saltOf(role));
const chainGroupId = sha256(`sync-upstream:${label("group")}`).toString("hex");
const contracts = { vault: idOf("vault"), mandate: idOf("mandate"), authority: idOf("authority") };
const args = {
  mandate: [bytes32(chainGroupId), addr(contracts.vault), addr(contracts.authority), addr(spec.asset), xdr.ScVal.scvVec([addr(member)])],
  authority: [addr(contracts.mandate), addr(contracts.vault)],
  vault: [addr(contracts.mandate), addr(contracts.authority), addr(spec.asset), u32(100), i128(UNIT)],
};
for (const role of ["mandate", "authority", "vault"] as const) {
  if (!(await readContractIdentity(direct, contracts[role]).catch(() => null))) {
    await operate(label(`deploy-${role}`), founder, () => Operation.createCustomContract({
      address: Address.fromString(founder.publicKey()), wasmHash: Buffer.from(release[role], "hex"), salt: saltOf(role), constructorArgs: args[role],
    }));
  }
  const identity = await readContractIdentity(direct, contracts[role]);
  if (identity.wasmHash !== release[role]) throw new Error(`${role}: on-chain wasm ${identity.wasmHash}`);
}

const invoke = (step: string, signer: typeof founder, contract: string, fn: string, values: xdr.ScVal[]) =>
  operate(label(step), signer, () => Operation.invokeContractFunction({ contract, function: fn, args: values }));

// Fixed on the first pass, so a rerun proposes the same bytes.
const now = BigInt((await node.getLatestLedger()).closeTime);
const fresh: MandateParams = {
  version: 1, groupId: chainGroupId, networkId: direct.network.networkId, vault: contracts.vault, authority: contracts.authority, asset: spec.asset,
  members: [member], pools: [{ pool: POOL, wasmHash: BLEND_POOL.wasmHash, maxExposureBps: 8_000 }], debt: null, minLiquidBps: 1_000,
  maxAction: spec.maxAction * UNIT, maxPeriodSpend: spec.cap * UNIT, periodSecs: 604_800n, agentBudget: spec.cap * UNIT, agent: agent.publicKey(),
  agentExpiresAt: now + 14n * 86_400n, oracleMaxAge: 7_200n, oracleMaxDevBps: 500, approvalDeadline: now + 86_400n, expiresAt: now + 30n * 86_400n,
  termsHash: termsHash({ schema: 1, objective: `upstream ${name} testnet run`, horizonDays: 14, maxExitDays: 7, assets: [spec.asset], protocols: ["blend"], sourceMessageIds: [] }),
};
const paramsFile = `params-${label("v1").replaceAll(":", "-")}.json`;
let params = readState<Record<string, unknown> | null>(paramsFile, null);
if (!params) {
  params = JSON.parse(json(fresh)) as Record<string, unknown>;
  writePrivate(paramsFile, json(fresh));
}
const integers = ["maxAction", "maxPeriodSpend", "periodSecs", "agentBudget", "agentExpiresAt", "oracleMaxAge", "approvalDeadline", "expiresAt"];
const proposed = { ...params, ...Object.fromEntries(integers.map((k) => [k, BigInt(params![k] as string)])) } as unknown as MandateParams;
const hash = encodeParams(proposed).hash;

const byMember = (step: string, fn: string, values: xdr.ScVal[]) =>
  smart ? memberInvoke(label(step), founder, contracts.mandate, fn, values) : invoke(step, founder, contracts.mandate, fn, values);
await byMember("propose", "propose", [addr(member), paramsToScVal(proposed)]);
await byMember("approve", "approve", [addr(member), bytes32(hash)]);
await invoke("activate", founder, contracts.mandate, "activate", [bytes32(hash)]);
const opened = await invoke("open-root", agent, contracts.authority, "open_root", [addr(agent.publicKey())]);
const leaseId = String(scValToNative(opened.returnValue!));
if (spec.deposit) {
  const view = await read<Record<string, bigint>>(contracts.vault, "valuation");
  // A contract struct is a map with its keys in byte order.
  const quote = xdr.ScVal.scvMap(([["ledger", u32(Number(view.ledger))], ["liabilities", i128(view.debt!)], ["total_shares", i128(view.total_shares!)]] as const)
    .map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v })));
  await invoke("deposit", founder, contracts.vault, "deposit", [addr(founder.publicKey()), i128(spec.deposit * UNIT), i128(10_000n),
    bytes32(sha256(label("deposit")).toString("hex")), bytes32(hash), u64(BigInt((await node.getLatestLedger()).closeTime) + 3600n), quote]);
}

const written: Group & { run: string } = {
  run, name, release, chainGroupId, contracts, asset: spec.asset, founder: member, agent: agent.publicKey(), source: source.publicKey(),
  leaseId, params,
};
writePrivate(`group-${name}.json`, json(written));
console.log(`deployed ${json(contracts)} lease ${leaseId}`);
