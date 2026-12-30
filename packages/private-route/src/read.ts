/** What the ledger says about a one-time address. Reads only. */
import { Asset, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { chainReads } from "@sync-stellar/asset-groups";
import { readContract, type ChainClient } from "@sync-stellar/chain-stellar";
import { LENDING_POOL, TEST_DOLLAR, XLM_CONTRACT } from "./calls.ts";
import { VAULT_ENTRY } from "./account.ts";
import { requestId } from "./keys.ts";
import type { Facts } from "./plan.ts";
import { refuse } from "./refuse.ts";

const RESERVE = 5_000_000n;
const REQUESTS_TRIED = 8;
const SCALE = 1_000_000_000_000n;
const int = (v: unknown): bigint => BigInt(v as { toString(): string } as unknown as string);

export interface AccountState {
  readonly exists: boolean;
  readonly xlm: bigint;
  /** Of `xlm`, what the account must keep. Zero while its reserves are sponsored. */
  readonly reserve: bigint;
  readonly dollar: bigint;
  readonly hasDollarLine: boolean;
  /** The group vault named at set-up. */
  readonly vault: string | null;
  readonly ledger: number;
}

export async function readAccount(client: ChainClient, address: string): Promise<AccountState> {
  const server = await client.rpc();
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  const keys = [
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: (TEST_DOLLAR as Asset).toTrustLineXDRObject() })),
    xdr.LedgerKey.data(new xdr.LedgerKeyData({ accountId, dataName: VAULT_ENTRY })),
  ];
  const found = await server.getLedgerEntries(...keys);
  const state = { exists: false, xlm: 0n, reserve: 0n, dollar: 0n, hasDollarLine: false, vault: null as string | null, ledger: found.latestLedger };
  for (const { val } of found.entries) {
    if (val.type === "account") {
      const a = val.account;
      // Version 2 of the account's extension counts the reserves others carry for it and it carries for others.
      const v1 = a.ext.type === "v1" ? a.ext.v1 : undefined;
      const v2 = v1?.ext.type === "v2" ? v1.ext.v2 : undefined;
      const entries = 2 + a.numSubEntries + (v2?.numSponsoring ?? 0) - (v2?.numSponsored ?? 0);
      state.exists = true;
      state.xlm = int(a.balance);
      state.reserve = BigInt(Math.max(entries, 0)) * RESERVE + int(v1?.liabilities.selling ?? 0);
    } else if (val.type === "trustline") {
      state.hasDollarLine = true;
      state.dollar = int(val.trustLine.balance);
    } else if (val.type === "data") {
      const bytes = Buffer.from(val.data.dataValue.toBytes());
      if (bytes.length === 32) state.vault = StrKey.encodeContract(bytes);
    }
  }
  return state;
}

export interface LendingPosition { readonly supplyTokens: bigint; readonly worth: bigint; readonly ledger: number }
/** The address's supply in the pinned pool, and what it is worth now, rounded down. */
export async function readLending(client: ChainClient, address: string, token = XLM_CONTRACT): Promise<LendingPosition> {
  const [reserve, positions] = await Promise.all([
    readContract(client, LENDING_POOL.pool, "get_reserve", [chainReads.addressVal(token)]),
    readContract(client, LENDING_POOL.pool, "get_positions", [chainReads.addressVal(address)]),
  ]);
  const r = reserve.value as { config?: { index?: number }; data?: { b_rate?: bigint } };
  const supply = (positions.value as { supply?: Record<string, bigint> }).supply;
  const index = r.config?.index, rate = r.data?.b_rate;
  if (typeof index !== "number" || typeof rate !== "bigint" || !supply) refuse("pool", "unreadable");
  const tokens = supply[String(index)] ?? 0n;
  return { supplyTokens: tokens, worth: tokens * rate / SCALE, ledger: Math.min(reserve.ledger, positions.ledger) };
}

export type Target = { kind: "group"; vault: string } | { kind: "lend"; token?: string };

export async function readFacts(client: ChainClient, address: string, target: Target, seenBefore: boolean): Promise<Facts> {
  const account = await readAccount(client, address);
  let inside: bigint, locked = 0n, ledger = account.ledger;
  if (target.kind === "lend") {
    const found = await readLending(client, address, target.token);
    inside = found.supplyTokens;
    ledger = Math.min(ledger, found.ledger);
  } else {
    const at = (seen: number) => { ledger = Math.min(ledger, seen); };
    [inside, locked] = await Promise.all([
      chainReads.readShares(client, target.vault, address, "shares", at), chainReads.readShares(client, target.vault, address, "locked", at),
    ]);
  }
  const free = account.xlm > account.reserve ? account.xlm - account.reserve : 0n;
  return {
    ledger, exists: account.exists, seenBefore: seenBefore || account.exists,
    spendable: { XLM: free, DOLLAR: account.dollar }, held: account.xlm - free, inside, locked,
  };
}

/**
 * Everything an address holds, from the address alone: its account, the group vault named at set-up, and the pinned
 * lending pool. A queued withdrawal is found by trying the ids the seed gives.
 */
export async function locate(client: ChainClient, address: string, seed: Uint8Array) {
  const { vault } = await readAccount(client, address);
  const lending = await readFacts(client, address, { kind: "lend" }, false);
  const group = vault ? await readFacts(client, address, { kind: "group", vault }, false) : null;
  const requests: string[] = [];
  if (vault && group && group.locked > 0n) {
    for (let n = 0; n < REQUESTS_TRIED; n++) {
      const id = requestId(seed, n);
      if ((await chainReads.readRequest(client, vault, address, id)).request) requests.push(id);
    }
  }
  return { vault, lending, group, requests };
}
