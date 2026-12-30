/**
 * TESTNET only. Shared by the runs against the released contracts: own accounts and state under .secrets/upstream,
 * so nothing collides with scripts/live. Members are plain test keypairs, not smart accounts.
 * Nothing sends unless SYNC_UPSTREAM_SEND=yes.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeFacts, releaseHashes, ROOT, type TxFacts } from "../../../scripts/live/facts.ts";
import { createChainClient, readContract, readContractIdentity } from "../../../packages/chain-stellar/src/index.ts";
import { Address, Keypair, nativeToScVal, rpc, Transaction, TransactionBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { contentHash, evaluate, type ActiveMandate, type Lease, type MovePlan } from "../../../packages/kernel/src/index.ts";
import { createPool, migrate, putSnapshot, type Pool } from "../../../packages/ledger/src/index.ts";
import { testDatabaseUrl } from "../../../packages/ledger/test/url.ts";
import type { MandateParams } from "../../../packages/mandate/src/index.ts";
import { acceptsNewPositions, BLEND_ORACLE, BLEND_POOL, readSnapshot } from "../../../plugins/blend/src/index.ts";

export { ROOT };
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const SEND = process.env.SYNC_UPSTREAM_SEND === "yes";
export const UNIT = 10_000_000n;
export const POOL = BLEND_POOL.address;
export const direct = createChainClient({ rpcUrl: RPC_URL });
export const PASSPHRASE = direct.network.passphrase;
export const node = new rpc.Server(RPC_URL);

export const addr = (a: string) => Address.fromString(a).toScVal();
export const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
export const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
export const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
export const bytes32 = (hex: string) => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
export const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x), 2);
export const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------- own secrets and state

const stateDir = new URL(".secrets/upstream/", ROOT);
export const stateFile = (name: string) => new URL(name, stateDir);
export function writePrivate(name: string, text: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmp = stateFile(`${name}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, stateFile(name));
}
export const readState = <T>(name: string, empty: T): T => (existsSync(stateFile(name)) ? (JSON.parse(readFileSync(stateFile(name), "utf8")) as T) : empty);
export function key(name: string): Keypair {
  if (!existsSync(stateFile(`${name}.secret`))) writePrivate(`${name}.secret`, Keypair.random().secret());
  return Keypair.fromSecret(readFileSync(stateFile(`${name}.secret`), "utf8").trim());
}
export const secretOf = (name: string) => key(name).secret();

// ---------------------------------------------------------------- hash-first sends for setup

export async function lookup(hash: string, attempts = 60): Promise<rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse | null> {
  for (let i = 0; i < attempts; i++) {
    const found = await node.getTransaction(hash).catch(() => null);
    if (found && found.status !== "NOT_FOUND") return found;
    await sleep(1000);
  }
  return null;
}

/** One successful transaction per label: hash and bytes are stored before the send, and looked up first on a rerun. */
export async function once(label: string, build: () => Promise<Transaction>): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  if (!SEND) throw new Error(`${label}: sending is off (SYNC_UPSTREAM_SEND)`);
  const journal = readState<Record<string, { hash: string; maxTime: number; xdr: string }>>("journal.json", {});
  const done = (found: Awaited<ReturnType<typeof lookup>>) => {
    if (found?.status === "SUCCESS") return found;
    throw new Error(`${label} ${journal[label]!.hash}: ${found?.status ?? "UNKNOWN, rerun to reconcile"}`);
  };
  const held = journal[label];
  if (held) {
    const found = await lookup(held.hash, 5);
    if (found) return done(found);
    const probe = await node.getTransaction(held.hash);
    if (Number(probe.latestLedgerCloseTime) <= held.maxTime) {
      await node.sendTransaction(TransactionBuilder.fromXdr(held.xdr, PASSPHRASE) as Transaction);
      return done(await lookup(held.hash));
    }
    if (Number(probe.oldestLedgerCloseTime) > held.maxTime - 300) throw new Error(`${label} ${held.hash}: past RPC retention, check an explorer`);
  }
  const tx = await build();
  journal[label] = { hash: Buffer.from(tx.hash()).toString("hex"), maxTime: Number(tx.timeBounds!.maxTime), xdr: tx.toXdr() };
  writePrivate("journal.json", json(journal));
  const sent = await node.sendTransaction(tx);
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new Error(`${label}: not accepted (${sent.status})`);
  return done(await lookup(journal[label]!.hash));
}

/** A single operation whose source account is the only authorizer. */
export const operate = (label: string, source: Keypair, operation: () => xdr.Operation | Promise<xdr.Operation>) => once(label, async () => {
  const built = await operation();
  let tx = new TransactionBuilder(await node.getAccount(source.publicKey()), { fee: "2000000", networkPassphrase: PASSPHRASE })
    .addOperation(built).setTimeout(90).build();
  if (built.body.type === "invokeHostFunction") tx = await node.prepareTransaction(tx) as Transaction;
  tx.sign(source);
  return tx;
});

export const read = async <T>(contract: string, fn: string, args: xdr.ScVal[] = []) => (await readContract(direct, contract, fn, args)).value as T;

// ---------------------------------------------------------------- a deployed group

export interface Group {
  readonly name: string;
  readonly release: ReturnType<typeof releaseHashes>;
  readonly chainGroupId: string;
  readonly contracts: { readonly vault: string; readonly mandate: string; readonly authority: string };
  readonly asset: string;
  readonly founder: string;
  readonly agent: string;
  readonly source: string;
  readonly leaseId: string;
  /** As proposed, integers as decimal strings. */
  readonly params: Record<string, unknown>;
}
export const hasGroup = (name: string) => existsSync(stateFile(`group-${name}.json`));
export function group(name: string): Group {
  const g = readState<Group | null>(`group-${name}.json`, null);
  if (!g) throw new Error(`group ${name} is not deployed: run setup.ts ${name}`);
  return g;
}

const INTEGERS = ["maxAction", "maxPeriodSpend", "periodSecs", "agentBudget", "agentExpiresAt", "oracleMaxAge", "approvalDeadline", "expiresAt"] as const;
export function paramsOf(g: Group): MandateParams {
  return { ...g.params, ...Object.fromEntries(INTEGERS.map((k) => [k, BigInt(g.params[k] as string)])) } as unknown as MandateParams;
}

export const leaseOf = (g: Group) => read<Record<string, unknown>>(g.contracts.authority, "lease", [u64(BigInt(g.leaseId))]);
export const spentOf = async (g: Group) => (await leaseOf(g)).spent as bigint;

/** A SUPPLY plan judged by the kernel on what the contracts report now. */
export async function planOn(g: Group, amount: bigint, options: { deadlineSecs?: bigint } = {}) {
  const p = paramsOf(g);
  const [active, lease, valuation, position, identity, price, latest] = await Promise.all([
    read<Record<string, unknown>>(g.contracts.mandate, "active"), leaseOf(g),
    read<Record<string, bigint>>(g.contracts.vault, "valuation"), read<Record<string, bigint>>(g.contracts.vault, "position", [addr(POOL)]),
    readContractIdentity(direct, POOL),
    read<{ price: bigint; timestamp: bigint }>(BLEND_ORACLE.address, "lastprice", [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), addr(g.asset)])]),
    node.getLatestLedger(),
  ]);
  const hex = (v: unknown) => Buffer.from(v as Uint8Array).toString("hex");
  const time = BigInt(latest.closeTime);
  const mandate: ActiveMandate = { params: p, hash: hex(active.hash), epoch: Number(active.epoch), paused: active.paused as boolean, agentRevoked: active.agent_revoked as boolean };
  const leaf: Lease = {
    id: lease.id as bigint, parent: (lease.parent ?? null) as bigint | null, depth: Number(lease.depth), holder: lease.holder as string, mandateHash: hex(lease.mandate_hash),
    epoch: Number(lease.epoch), actions: Number(lease.actions), pools: lease.pools as string[], maxAction: lease.max_action as bigint, budget: lease.budget as bigint,
    reserved: lease.reserved as bigint, spent: lease.spent as bigint, expiresAt: lease.expires_at as bigint, revoked: lease.revoked as boolean,
  };
  const body = {
    networkId: direct.network.networkId, ledgerFrom: latest.sequence, ledgerTo: latest.sequence, expiresAt: time + 1800n,
    oracle: { code: (time - price.timestamp <= p.oracleMaxAge ? "OK" : "STALE_ORACLE") as "OK" | "STALE_ORACLE", maxAge: p.oracleMaxAge, maxDevBps: p.oracleMaxDevBps, oldestFeedTime: price.timestamp },
    pools: [{ pool: POOL, wasmHash: identity.wasmHash!, open: acceptsNewPositions((await readSnapshot(direct, g.contracts.vault)).value) }],
  };
  const snapshot = { hash: contentHash(body), ...body };
  const vault = {
    networkId: direct.network.networkId, vault: g.contracts.vault, idle: valuation.idle!, positions: [{ pool: POOL, value: position.supply! + position.collateral! }],
    debt: valuation.debt!, healthBps: Number.MAX_SAFE_INTEGER, pendingExitClaims: valuation.reserved_exits!, periodSpent: leaf.spent, usedNonces: [], outstanding: [],
  };
  const plan: MovePlan = {
    schemaVersion: 1, networkId: direct.network.networkId, vault: g.contracts.vault, mandateHash: mandate.hash, epoch: mandate.epoch, snapshotHash: snapshot.hash,
    deadline: time + (options.deadlineSecs ?? 900n), action: "SUPPLY", agent: g.agent, leaseId: leaf.id, pool: POOL, asset: g.asset,
    amount, minEffect: amount - 100n, nonce: randomBytes(32).toString("hex"),
  };
  const decision = evaluate(plan, mandate, vault, [leaf], snapshot, { time, ledger: latest.sequence });
  return { plan, decision, inputs: { mandate, vault, lease: [leaf], snapshot }, snapshot };
}

// ---------------------------------------------------------------- database rows the worker reads

export const GROUP_UUID = "00000000-0000-4000-8000-000000000002";
export const USER_UUID = "00000000-0000-4000-8000-000000000001";

export async function seedRows(pool: Pool, g: Group): Promise<void> {
  await pool.query("INSERT INTO users (id, display_name, network_id) VALUES ($1, 'upstream test member', $2) ON CONFLICT DO NOTHING", [USER_UUID, direct.network.networkId]);
  await pool.query("INSERT INTO groups (id, chain_group_id, name, created_by, vault, mandate, authority) VALUES ($1,$2,'upstream test',$3,$4,$5,$6) ON CONFLICT DO NOTHING",
    [GROUP_UUID, g.chainGroupId, USER_UUID, g.contracts.vault, g.contracts.mandate, g.contracts.authority]);
}

export async function storeSnapshot(pool: Pool, snapshot: { hash: string; ledgerFrom: number; ledgerTo: number }): Promise<void> {
  await putSnapshot(pool, { id: snapshot.hash, schemaVersion: 1, ledgerFrom: snapshot.ledgerFrom, ledgerTo: snapshot.ledgerTo, quality: "OK", body: JSON.parse(json(snapshot)) });
}

/** A database that stays, so a run that is cut short can be resumed. */
export async function keptDatabase(name: string): Promise<{ pool: Pool; url: string }> {
  const url = new URL(testDatabaseUrl());
  const admin = createPool(url.href);
  if (!(await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount) await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  url.pathname = `/${name}`;
  const pool = createPool(url.href);
  await migrate(pool);
  return { pool, url: url.href };
}

// ---------------------------------------------------------------- evidence

export async function facts(label: string, hash: string): Promise<TxFacts> {
  const found = await lookup(hash);
  if (!found) throw new Error(`${label} ${hash}: no receipt`);
  return decodeFacts(label, hash, found, PASSPHRASE);
}

/** `open` lists what the case asks for that this record does not show; any entry makes the result PARTIAL, not PASS. */
export function writeEvidence(phase: string, file: string, body: {
  case: string; contracts: Record<string, string>; transactions: TxFacts[]; members: string; faults: string; open?: readonly string[];
} & Record<string, unknown>): void {
  const root = fileURLToPath(ROOT);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const directory = new URL(`evidence/${phase}/raw/upstream/`, ROOT);
  mkdirSync(directory, { recursive: true });
  const own = {
    evidenceClass: "TESTNET_LIVE", network: PASSPHRASE, result: body.open?.length ? "PARTIAL" : "PASS", recordedAt: new Date().toISOString(), runId: randomUUID(),
    source: { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain", "--", "packages", "workers", "tests", "scripts", "contracts").split("\n").filter(Boolean) },
  };
  const clash = Object.keys(body).filter((k) => k in own);
  if (clash.length) throw new Error(`evidence body would overwrite ${clash.join(", ")}`);
  writeFileSync(new URL(`${file}.json`, directory), `${json({ ...own, ...body })}\n`);
}
