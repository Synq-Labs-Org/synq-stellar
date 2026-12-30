/** FIXTURE tests: every contract, key and lifetime is invented; nothing reaches a network. */
import { createHash } from "node:crypto";
import { Account, Keypair, type rpc, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  accountEntries, addr, assetVaultEntries, balance, bytes32, createMemoryUpkeepStore, createUpkeepRunner, DAY_LEDGERS, DEFAULT_TESTNET_SHARED_CODE,
  DEFAULT_UPKEEP_CONFIG, EXIT, instance, MANAGE, persistent, runUpkeep, sym, u32, u64, upkeepChore, upkeepHealth, usdcVaultEntries, variant,
  type InventoryRows, type Target, type UpkeepConfig, type UpkeepDeps, type UpkeepTransport,
} from "../src/index.ts";
import { REVIEWED_COINS } from "../../schemas/src/coins.ts";
import { TESTNET_ASSET_GROUPS } from "../../schemas/src/testnet.ts";
import { account, contractId, FixtureLedger, i128, ids, map, seededVault, vec } from "./fixture-ledger.ts";
import { config, NOW, SOURCE_KEY } from "./upkeep-world.ts";

const DAY = DAY_LEDGERS;
/** Testnet's shortest persistent lifetime: seven days. */
const NEW = 120_960;
const usdc = ids.asset;
const xlm = contractId("xlm-sac");
const wallet = ids.bob;
const signer = vec(sym("External"), addr(contractId("verifier")), bytes32("11".repeat(32)));
const signerHash = createHash("sha256").update(signer.toXdr()).digest("hex");

const put = (l: FixtureLedger, contract: string, key: xdr.ScVal, value: xdr.ScVal, liveUntil = l.latest + NEW) =>
  l.put(persistent(contract, key, "x", "record"), value, liveUntil);

/** A passkey account with one rule, one signer and money in both assets. */
function seedAccount(l: FixtureLedger, address: string, liveUntil = l.latest + NEW): void {
  l.putContract(address, "account-wasm", { NextId: u32(2), NextSignerId: u32(1), NextPolicyId: u32(0), Count: u32(1) }, liveUntil);
  put(l, address, variant("ContextRuleData", u32(1)), map({ signer_ids: vec(u32(0)), policy_ids: vec() }), liveUntil);
  put(l, address, variant("SignerData", u32(0)), map({ count: u32(1), signer }), liveUntil);
  put(l, address, variant("SignerLookup", bytes32(signerHash)), u32(0), liveUntil);
  for (const token of [usdc, xlm]) l.put(balance(token, address, "x"), map({ amount: i128(5n) }), liveUntil);
}

/** The group of `seededVault`, its passkey member's account and the second token, all a week from lapsing. */
function world(): FixtureLedger {
  const l = seededVault();
  l.putContract(xlm, null);
  l.putContract(contractId("verifier"), "verifier-wasm");
  put(l, ids.authority, variant("Root", u32(1)), u64(1n));
  put(l, ids.authority, variant("Period"), map({ used: i128(0n) }));
  put(l, ids.authority, variant("Nonce", addr(ids.alice), bytes32("ab".repeat(32))), u32(1));
  put(l, ids.pool, variant("Positions", addr(ids.vault)), map({}));
  put(l, ids.pool, sym("ResList"), vec(addr(usdc)));
  put(l, ids.pool, variant("ResConfig", addr(usdc)), map({}));
  put(l, ids.pool, variant("ResData", addr(usdc)), map({}));
  seedAccount(l, wallet);
  for (const s of l.entries.values()) s.liveUntil = l.latest + NEW;
  return l;
}

/** Everything a redemption from the group touches, for the passkey member. */
function exitKeys(): Target[] {
  const v = (key: xdr.ScVal) => persistent(ids.vault, key, "x", "record");
  return [
    instance(ids.vault, "x"), instance(ids.mandate, "x"), instance(usdc, "x"), instance(ids.pool, "x"),
    instance(wallet, "x"), instance(contractId("verifier"), "x"),
    v(variant("Shares", addr(wallet))), v(variant("Idle")), v(variant("TotalShares")), v(variant("TotalLocked")),
    v(variant("Earmarked")), v(variant("NextRequest")), v(variant("Pools")), v(variant("Request", u64(2n))),
    persistent(ids.mandate, variant("Active"), "x", "record"),
    balance(usdc, ids.vault, "x"), balance(usdc, wallet, "x"),
    persistent(ids.pool, variant("Positions", addr(ids.vault)), "x", "record"),
    persistent(ids.pool, sym("ResList"), "x", "record"),
    persistent(ids.pool, variant("ResData", addr(usdc)), "x", "record"),
    persistent(wallet, variant("ContextRuleData", u32(1)), "x", "record"),
    persistent(wallet, variant("SignerData", u32(0)), "x", "record"),
    persistent(wallet, variant("SignerLookup", bytes32(signerHash)), "x", "record"),
  ];
}

const rows: InventoryRows = {
  groups: [{ groupId: "g1", vault: ids.vault, mandate: ids.mandate, authority: ids.authority, members: [wallet] }],
  totalGroups: 1, receivers: [], totalReceivers: 0, accounts: [wallet], totalAccounts: 1,
};

/** A node over the ledger that applies what it is sent, so that days of upkeep can be run. */
function node(l: FixtureLedger, over: Partial<UpkeepConfig> = {}, balanceStroops = 10n ** 15n) {
  const store = createMemoryUpkeepStore();
  let sequence = 100;
  const server = {
    ...l.port,
    getAccount: async (id: string) => new Account(id, String(sequence)),
    getLedgerEntries: async (...keys: Parameters<FixtureLedger["port"]["getLedgerEntries"]>) => {
      const answer = await l.port.getLedgerEntries(...keys.filter((k) => k.type !== "account"));
      const own = keys.filter((k) => k.type === "account").map((key) => ({ key, val: { type: "account", account: { balance: balanceStroops } } }));
      return { latestLedger: l.latest, entries: [...own, ...answer.entries] } as unknown as typeof answer;
    },
    getTransaction: async () => ({ status: "SUCCESS" }) as unknown as rpc.Api.GetTransactionResponse,
  } as unknown as NonNullable<UpkeepDeps["server"]>;
  const transport: UpkeepTransport = {
    send: async () => {
      sequence += 1;
      const [send] = await store.pendingSends();
      for (const id of send!.keyIds) {
        const stored = l.entries.get(id)!;
        stored.liveUntil = l.latest + (send!.kind === "restore" ? NEW : 120 * DAY);
      }
      return { status: "PENDING" } as unknown as rpc.Api.SendTransactionResponse;
    },
  };
  let clock = NOW;
  const settings = config({
    send: true, includeMoney: true, includeReceivers: false, usdcSac: usdc, nativeSac: xlm, eurcSac: REVIEWED_COINS.EURC.contract,
    contracts: [{ name: "passkey verifier", address: contractId("verifier"), priority: 1 }], extraContracts: [],
    sharedCode: [], dailyCeilingStroops: 10n ** 12n, monthlyCeilingStroops: 10n ** 14n, minReserveStroops: 0n, ...over,
  });
  const deps: UpkeepDeps = {
    store, server, inventoryRows: rows, transport, signer: SOURCE_KEY, wait: async () => {}, now: () => clock,
    limits: { footprintEntries: 400, writeEntries: 200, writeBytes: 1_000_000, diskReadEntries: 200, diskReadBytes: 1_000_000, maxExtendTo: 3_110_399 },
  };
  const pass = (days: number) => { l.latest += days * DAY; clock = new Date(clock.getTime() + days * 86_400_000); };
  return { store, server, transport, deps, settings, pass, now: () => clock };
}

const lapsed = (l: FixtureLedger, targets: readonly Target[]) => targets.filter((t) => (l.entries.get(t.id)?.liveUntil ?? 0) < l.latest);

describe("entries that hold money", () => {
  it("of a USDC vault: everything an exit touches ranks first, marks of used things are left out", async () => {
    const l = world();
    const found = await usdcVaultEntries(l.port, ids.vault, { members: [wallet] });
    expect(found.problems).toEqual([]);
    const rank = new Map(found.entries.map((e) => [e.id, e.priority]));
    const members = await accountEntries(l.port, wallet, [usdc, xlm]);
    for (const e of members.entries) rank.set(e.id, e.priority);
    rank.set(instance(contractId("verifier"), "x").id, EXIT);
    for (const t of exitKeys()) expect(rank.get(t.id), t.id).toBe(EXIT);
    expect(rank.get(persistent(ids.authority, variant("Root", u32(1)), "x", "guard").id)).toBe(MANAGE);
    expect(rank.get(persistent(ids.authority, variant("Lease", u64(1n)), "x", "guard").id)).toBe(MANAGE);
    expect(rank.has(persistent(ids.authority, variant("Nonce", addr(ids.alice), bytes32("ab".repeat(32))), "x", "guard").id)).toBe(false);
  });

  it("of a passkey account: rule, signer, its lookup and both balances", async () => {
    const l = new FixtureLedger();
    seedAccount(l, wallet);
    const found = await accountEntries(l.port, wallet, [usdc, xlm]);
    expect(found.problems).toEqual([]);
    expect(found.entries).toHaveLength(7); // instance, code, rule, signer, lookup, two balances
    expect(found.entries.every((e) => e.priority === EXIT)).toBe(true);
  });

  it("of a two-asset vault: holders, waiting withdrawals, both balances, positions and the root lease", async () => {
    const l = new FixtureLedger();
    const [vault, mandate, authority, pool] = ["av", "am", "aa", "ap"].map(contractId) as [string, string, string, string];
    const member = account("carol");
    const request = "cd".repeat(32);
    l.putContract(vault, "avault", { Config: map({ authority: addr(authority), mandate: addr(mandate), usdc: addr(usdc), xlm: addr(xlm) }) });
    l.putContract(mandate, "amandate");
    l.putContract(authority, "aauthority");
    for (const c of [usdc, xlm]) l.putContract(c, null);
    l.putContract(pool, "pool");
    put(l, vault, variant("Holders"), vec(addr(member)));
    put(l, vault, variant("Pools"), vec(map({ asset: u32(1), pool: addr(pool) })));
    put(l, vault, variant("Book"), map({}));
    put(l, vault, variant("Shares", addr(member)), i128(7n));
    put(l, vault, variant("Request", addr(member), bytes32(request)), map({ shares: i128(1n) }));
    put(l, vault, variant("UsedOp", addr(member), bytes32(request)), u32(1));
    put(l, mandate, variant("Active"), map({ active: map({ epoch: u32(3), hash: bytes32("ee".repeat(32)), params: map({ members: vec(addr(member)) }) }), seq: u32(2) }));
    put(l, mandate, variant("Approval", u32(2), addr(member)), u32(1));
    put(l, authority, variant("Root", u32(3), u32(1)), u64(9n));
    put(l, authority, variant("Lease", u64(9n)), map({}));
    for (const token of [usdc, xlm]) l.put(balance(token, vault, "x"), map({ amount: i128(5n) }));
    put(l, pool, variant("Positions", addr(vault)), map({}));
    put(l, pool, variant("ResData", addr(xlm)), map({}));

    const found = await assetVaultEntries(l.port, vault, { requests: [{ member, id: request }] });
    expect(found.problems).toEqual([]);
    const labels = (priority: number) => found.entries.filter((e) => e.priority === priority).map((e) => e.label);
    expect(labels(EXIT)).toEqual(expect.arrayContaining([
      "vault Book", "vault Holders", "vault Pools", `shares of ${member}`, `withdrawal request ${request.slice(0, 8)}`,
      "vault USDC balance", "vault XLM balance", `vault positions in ${pool}`, `reserve data of ${pool}`, "mandate Active", "vault code",
    ]));
    expect(labels(MANAGE)).toEqual(expect.arrayContaining(["authority root 1", "root lease 9", `approval of ${member}`]));
    expect(found.entries.some((e) => e.label.includes("UsedOp"))).toBe(false);
  });
});

describe("what a way out touches in euro groups and in groups with two lending pools", () => {
  /** The least of a coin group vault that names its coins and pools. */
  function coinVault(first: string, pools: readonly { pool: string; asset: number }[]) {
    const l = new FixtureLedger();
    const [vault, mandate, authority] = ["ev", "em", "ea"].map(contractId) as [string, string, string];
    l.putContract(vault, "avault", { Config: map({ authority: addr(authority), mandate: addr(mandate), usdc: addr(first), xlm: addr(xlm) }) });
    l.putContract(mandate, "amandate");
    l.putContract(authority, "aauthority");
    for (const c of [first, xlm]) l.putContract(c, null);
    put(l, vault, variant("Pools"), vec(...pools.map((p) => map({ asset: u32(p.asset), pool: addr(p.pool) }))));
    for (const p of pools) {
      l.putContract(p.pool, "pool");
      put(l, p.pool, variant("Positions", addr(vault)), map({}));
      put(l, p.pool, variant("ResData", addr(p.asset ? xlm : first)), map({}));
    }
    l.put(balance(first, vault, "x"), map({ amount: i128(5n) }));
    return { l, vault };
  }

  it("names a euro vault's coin EURC, never USDC", async () => {
    const eurc = REVIEWED_COINS.EURC.contract;
    expect(DEFAULT_UPKEEP_CONFIG.eurcSac).toBe(eurc);
    const { l, vault } = coinVault(eurc, []);
    const found = await assetVaultEntries(l.port, vault);
    const exits = found.entries.filter((e) => e.priority === EXIT).map((e) => e.label);
    expect(exits).toEqual(expect.arrayContaining(["EURC instance", "vault EURC balance"]));
    expect(exits.some((label) => label.includes("USDC"))).toBe(false);
  });

  it("covers the positions and reserve data of both lending pools", async () => {
    const pools = [{ pool: contractId("first pool"), asset: 0 }, { pool: contractId("second pool"), asset: 0 }];
    const { l, vault } = coinVault(usdc, pools);
    const found = await assetVaultEntries(l.port, vault);
    const exits = found.entries.filter((e) => e.priority === EXIT).map((e) => e.label);
    for (const { pool } of pools) {
      expect(exits).toEqual(expect.arrayContaining([`vault positions in ${pool}`, `reserve data of ${pool}`]));
      expect(found.entries.some((e) => e.role === "instance" && e.contract === pool && e.priority === EXIT), pool).toBe(true);
    }
  });
});

describe("coin groups from the database", () => {
  it("have their contracts, code, shares and waiting withdrawals extended", async () => {
    const l = world();
    const [vault, mandate, authority] = ["cv", "cm", "ca"].map(contractId) as [string, string, string];
    const [holder, left] = [account("holder"), account("left")];
    const request = "cd".repeat(32);
    l.putContract(vault, "cvault", { Config: map({ authority: addr(authority), mandate: addr(mandate), usdc: addr(usdc), xlm: addr(xlm) }) });
    l.putContract(mandate, "cmandate");
    l.putContract(authority, "cauthority");
    put(l, vault, variant("Holders"), vec(addr(holder)));
    for (const m of [holder, left]) put(l, vault, variant("Shares", addr(m)), i128(7n));
    put(l, vault, variant("Request", addr(left), bytes32(request)), map({ shares: i128(1n) }));
    const targets = [
      ...[vault, mandate, authority].map((c) => instance(c, "x")),
      ...[holder, left].map((m) => persistent(vault, variant("Shares", addr(m)), "x", "accounting")),
      persistent(vault, variant("Request", addr(left), bytes32(request)), "x", "accounting"),
    ];
    // A euro group member's EURC sits in their account, beside the other two coins.
    const eurc = REVIEWED_COINS.EURC.contract;
    l.putContract(eurc, null);
    const euros = balance(eurc, wallet, "x");
    l.put(euros, map({ amount: i128(5n) }));
    targets.push(euros);
    for (const t of targets) l.entries.get(t.id)!.liveUntil = l.latest + 3 * DAY;
    const n = node(l);
    const coin = { groupId: "coin", vault, mandate, authority, members: [holder, left], requests: [{ member: left, id: request }] };
    const result = await runUpkeep(n.settings, { ...n.deps, inventoryRows: { ...rows, assetGroups: [coin], totalGroups: rows.totalGroups + 1 } });
    expect(result.alarms, String(result.detail)).toEqual([]);
    expect(result.deferred.groups).toBe(0);
    for (const t of targets) expect(l.entries.get(t.id)!.liveUntil! - l.latest).toBeGreaterThan(100 * DAY);
    expect(result.entries.filter((e) => e.role === "code").map((e) => e.label)).toEqual(expect.arrayContaining(["group coin vault code"]));
  });

  it("are created from code that is kept alive", () => {
    const kept = DEFAULT_TESTNET_SHARED_CODE.map((c) => c.wasmHash);
    expect(kept).toEqual(expect.arrayContaining(Object.values(TESTNET_ASSET_GROUPS)));
  });
});

describe("exits while upkeep runs", () => {
  it("never meet a lapsed entry over 200 days, a new member on the way included", async () => {
    const l = world();
    const n = node(l);
    const late = contractId("late-passkey");
    let accounts = [wallet];
    for (let day = 0; day < 200; day++) {
      if (day === 50) {
        seedAccount(l, late);
        accounts = [wallet, late];
      }
      const result = await runUpkeep(n.settings, { ...n.deps, inventoryRows: { ...rows, accounts, totalAccounts: accounts.length } });
      expect(result.alarms, `day ${day}: ${result.detail}`).toEqual([]);
      expect(lapsed(l, exitKeys()), `day ${day}`).toEqual([]);
      if (day >= 50) expect(lapsed(l, [instance(late, "x"), persistent(late, variant("SignerData", u32(0)), "x", "record")])).toEqual([]);
      n.pass(1);
      // A sponsored call starts paying rent of its own below 30 days: never reached.
      expect(exitKeys().every((t) => l.entries.get(t.id)!.liveUntil! - l.latest >= (day === 0 ? 0 : 30 * DAY))).toBe(true);
    }
  });

  it("after upkeep was off too long: says so, restores what exits need first and defers the rest", async () => {
    const l = world();
    l.latest += 400 * DAY;
    // A bid by size, so that a small ceiling leaves part of the work.
    const n = node(l, { dailyCeilingStroops: 8_000n });
    Object.assign(n.server, {
      simulateTransaction: async (tx: { toXdr(): string }) => {
        const inner = await l.port.simulateTransaction(tx as never) as rpc.Api.SimulateTransactionSuccessResponse;
        return { ...inner, transactionData: inner.transactionData.setResourceFee(tx.toXdr().length * 4) };
      },
    });
    const first = await runUpkeep(n.settings, n.deps);
    expect(first.alarms).toEqual(expect.arrayContaining(["ENTRIES_LAPSED", "CEILING_DAILY"]));
    expect(first.built.every((b) => b.kind === "restore")).toBe(true);
    const managed = new Set(first.entries.filter((e) => e.priority !== EXIT).map((e) => e.label));
    expect(first.built.flatMap((b) => b.labels).filter((label) => managed.has(label))).toEqual([]);
    expect(first.deferredEntries.length).toBeGreaterThan(0);
    // Honest: until it is restored an exit can still meet a lapsed entry, and pays to restore it.
    expect(lapsed(l, exitKeys()).length).toBeGreaterThan(0);
    for (let day = 0; day < 30 && lapsed(l, exitKeys()).length; day++) {
      n.pass(1);
      await runUpkeep(n.settings, n.deps);
    }
    expect(lapsed(l, exitKeys())).toEqual([]);
  });
});

describe("the owner can see that upkeep stopped", () => {
  const on = { enabled: true, send: true, minIntervalHours: 24 };
  const fine = { lastGoodRunAt: NOW, lastRun: { startedAt: NOW, status: "OK", alarm: null }, soonestExit: { label: "x", remaining: 100 * DAY, observedAt: NOW }, pendingSends: 0 };
  const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);

  it("from the stored runs, without the worker", () => {
    expect(upkeepHealth(fine, on, NOW).ok).toBe(true);
    expect(upkeepHealth(fine, on, later(3)).problems.join()).toContain("72 hours");
    expect(upkeepHealth(fine, on, later(80)).problems.join()).toContain("20 days left");
    expect(upkeepHealth({ ...fine, lastGoodRunAt: null }, on, NOW).ok).toBe(false);
    expect(upkeepHealth(fine, { ...on, send: false }, NOW).problems.join()).toContain("dry run");
  });

  it("in the worker's log, and the chore does nothing while off", async () => {
    const l = world();
    const n = node(l);
    const lines: string[] = [];
    const base = { store: n.store, server: n.server, log: (line: string) => lines.push(line), now: n.now, inventoryRows: async () => rows };
    const off = upkeepChore({ query: async () => ({ rows: [] }) }, { ...base, env: {} });
    off();
    await new Promise((done) => setTimeout(done, 10));
    expect(lines).toEqual([]);
    expect((await n.store.lastRun())).toBeNull();

    const broke = node(l, {}, 0n);
    const chore = upkeepChore({ query: async () => ({ rows: [] }) }, {
      ...base, store: broke.store, server: broke.server,
      env: { STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SEND: "true", STORAGE_UPKEEP_SOURCE: SOURCE_KEY.publicKey() },
    });
    chore();
    await new Promise((done) => setTimeout(done, 100));
    expect(lines.some((line) => line.startsWith("STORAGE UPKEEP ALARM: ") && line.includes("ACCOUNT_EMPTY"))).toBe(true);
    expect(lines.some((line) => line.includes("never finished a run"))).toBe(true);
  });

  it("refuses to pay from the sponsor or relayer account named in the environment", async () => {
    const sponsor = Keypair.random().publicKey();
    const runner = createUpkeepRunner(null, {
      env: { STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SOURCE: sponsor, SPONSOR_PUBLIC_KEY: sponsor, RELAYER_PUBLIC_KEY: account("relayer") },
    });
    expect((await runner.step()).alarms).toEqual(["FORBIDDEN_SOURCE"]);
  });
});
