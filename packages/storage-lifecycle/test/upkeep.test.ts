/** FIXTURE tests: everything here is invented local ledger state; nothing reaches a network. */
import { Keypair, Networks, SorobanDataBuilder, TransactionBuilder, type rpc, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  createMemoryUpkeepStore, createUpkeepRunner, instance, runUpkeep, type UpkeepDeps,
} from "../src/index.ts";
import { LATEST } from "./fixture-ledger.ts";
import { config, DAY, ids, NOW, rows, setup, sharedCode, SOURCE, SOURCE_KEY, SPONSOR, wasmHex } from "./upkeep-world.ts";

/** The fixture bids the same for any transaction; this one bids by its size, as a real node roughly does. */
function chargeBySize(server: NonNullable<UpkeepDeps["server"]>): void {
  const inner = server.simulateTransaction.bind(server);
  Object.assign(server, {
    simulateTransaction: async (tx: Transaction) => ({ ...(await inner(tx)), transactionData: new SorobanDataBuilder().setResourceFee(tx.toXdr().length * 10) }),
  });
}

describe("storage upkeep", () => {
  it("is off by default and does no work at all", async () => {
    const s = setup();
    const before = s.ledger.calls;
    const result = await runUpkeep(config({ enabled: false }), s.deps);
    expect(result.status).toBe("OFF");
    expect(s.ledger.calls).toBe(before);
    expect(s.sent).toHaveLength(0);
  });

  it("dry runs by default: simulates, signs and sends nothing", async () => {
    const s = setup(10);
    const result = await runUpkeep(config(), s.deps);
    expect(result.status).toBe("DRY_RUN");
    expect(result.built.length).toBeGreaterThan(0);
    expect(result.built.every((b) => b.unsignedXdr !== null)).toBe(true);
    expect(result.built.every((b) => TransactionBuilder.fromXdr(b.unsignedXdr!, Networks.TESTNET).signatures.length === 0)).toBe(true);
    expect(s.sent).toHaveLength(0);
    expect(result.alarms).toEqual([]);
  });

  it("refuses any non-testnet configuration before touching the node", async () => {
    const s = setup();
    const result = await runUpkeep(config({ networkPassphrase: Networks.PUBLIC }), s.deps);
    expect(result.status).toBe("ALARM");
    expect(result.alarms).toContain("NETWORK_MISMATCH");
    expect(s.sent).toHaveLength(0);
  });

  it("refuses the sponsor or an exit pool as its paying account", async () => {
    const s = setup();
    const result = await runUpkeep(config({ source: SPONSOR }), s.deps);
    expect(result.alarms).toContain("FORBIDDEN_SOURCE");
    expect(s.sent).toHaveLength(0);
  });

  it("extends shared code once however many groups use it", async () => {
    const s = setup(10);
    const result = await runUpkeep(config(), s.deps);
    const labels = result.entries.map((e) => e.label);
    expect(labels.filter((l) => l === "group vault code")).toHaveLength(1);
    expect(labels.filter((l) => l === "group mandate code")).toHaveLength(1);
    expect(labels.filter((l) => l === "group authority code")).toHaveLength(1);
    expect(labels.filter((l) => l === "passkey account code")).toHaveLength(1);
    expect(labels.filter((l) => l === "deposit receiver code")).toHaveLength(1);
    // Two groups' instances are present; shared code is not repeated per group.
    expect(labels.filter((l) => l.startsWith("group g1") || l.startsWith("group g2"))).toHaveLength(6);
  });

  it("orders who loses access first ahead of router and factory", async () => {
    const s = setup(10);
    const result = await runUpkeep(config(), s.deps);
    const labels = result.planned.flatMap((p) => p.labels);
    expect(labels.indexOf(`member account ${ids.member} instance`)).toBeLessThan(labels.indexOf("router instance"));
    expect(labels.indexOf("group g1 vault instance")).toBeLessThan(labels.indexOf("router instance"));
    expect(labels.indexOf("router instance")).toBeLessThan(labels.indexOf("later contract instance"));
  });

  it("includes a receiver with money and skips an empty one", async () => {
    const s = setup(100);
    const result = await runUpkeep(config(), s.deps);
    const labels = result.entries.map((e) => e.label);
    expect(labels).toContain(`receiver ${ids.funded} instance`);
    expect(labels).toContain(`receiver ${ids.funded} balance`);
    expect(labels).not.toContain(`receiver ${ids.empty} instance`);
    expect(labels).not.toContain(`receiver ${ids.empty} balance`);
  });

  it("restores archived entries before extending", async () => {
    const s = setup(10);
    s.ledger.setLifetime(instance(ids.vault1, "x"), 0);
    const result = await runUpkeep(config(), s.deps);
    expect(result.planned[0]?.kind).toBe("restore");
    expect(result.planned.some((p) => p.kind === "extend")).toBe(true);
    expect(result.planned.findIndex((p) => p.kind === "restore")).toBeLessThan(result.planned.findIndex((p) => p.kind === "extend"));
  });

  it("does the most urgent part under a daily ceiling and defers the rest", async () => {
    const s = setup(10);
    chargeBySize(s.server);
    const probe = await runUpkeep(config(), s.deps);
    const planned = probe.plannedStroops;
    expect(planned).toBeGreaterThan(0n);
    const result = await runUpkeep(config({ send: true, dailyCeilingStroops: planned / 2n, monthlyCeilingStroops: 100n * planned }), {
      ...s.deps, signer: SOURCE_KEY,
    });
    expect(result.alarms).toContain("CEILING_DAILY");
    expect(result.spentStroops).toBeGreaterThan(0n);
    expect(result.spentStroops).toBeLessThanOrEqual(planned / 2n);
    expect(result.deferredEntries.length).toBeGreaterThan(0);
    // What is left out is the least urgent: the shared router and factory, never a vault or a member.
    expect(result.built.flatMap((b) => b.labels)).toContain("group g1 vault instance");
    expect(result.deferredEntries.some((l) => l.includes("vault instance") || l.startsWith("member account"))).toBe(false);
  });

  it("extends by less an entry that costs more than the ceiling at once, instead of stalling on it", async () => {
    const s = setup(10);
    // A bid by the lifetime added: a full extension of anything is over the ceiling.
    const inner = s.server.simulateTransaction.bind(s.server);
    Object.assign(s.server, {
      simulateTransaction: async (tx: Transaction) => {
        const to = (tx.operations[0] as { extendTo: number }).extendTo;
        return { ...(await inner(tx)), transactionData: new SorobanDataBuilder().setResourceFee(Math.floor((to - 10 * DAY) / 100)) };
      },
    });
    const result = await runUpkeep(config({ send: true, dailyCeilingStroops: 10_000n }), { ...s.deps, signer: SOURCE_KEY });
    expect(result.alarms).toContain("CEILING_DAILY");
    expect(result.sent).toHaveLength(1);
    expect(result.spentStroops).toBeLessThanOrEqual(10_000n);
    const operation = TransactionBuilder.fromXdr(result.built[0]!.unsignedXdr!, Networks.TESTNET) as Transaction;
    const to = (operation.operations[0] as { extendTo: number }).extendTo;
    expect(to).toBeGreaterThanOrEqual(11 * DAY);
    expect(to).toBeLessThan(120 * DAY);
  });

  it("counts earlier days of the month but not the previous month against ceilings", async () => {
    const s = setup(10);
    const probe = await runUpkeep(config(), s.deps);
    const planned = probe.plannedStroops;
    const seed = (createdAt: Date) => s.store.startSend({
      txHash: wasmHex("seed"), source: SOURCE, kind: "extend", labels: [], keyIds: [], xdr: "", stroops: planned, maxTime: 1,
    }, createdAt);
    await seed(new Date("2026-12-20T00:00:00Z"));
    const monthly = await runUpkeep(config({
      send: true, dailyCeilingStroops: planned, monthlyCeilingStroops: 2n * planned - 1n,
    }), { ...s.deps, now: () => NOW, signer: SOURCE_KEY });
    expect(monthly.alarms).toContain("CEILING_MONTHLY");
    expect(monthly.spentStroops).toBeLessThan(planned);
    expect(await s.store.spendSince(new Date("2026-12-01T00:00:00Z"))).toBeLessThanOrEqual(2n * planned - 1n);

    const store2 = createMemoryUpkeepStore();
    await store2.startSend({
      txHash: wasmHex("old-month"), source: SOURCE, kind: "extend", labels: [], keyIds: [], xdr: "", stroops: planned, maxTime: 1,
    }, new Date("2026-11-30T23:00:00Z"));
    const next = await runUpkeep(config({
      enabled: true, send: false, dailyCeilingStroops: planned, monthlyCeilingStroops: 2n * planned - 1n,
    }), { ...s.deps, store: store2, now: () => NOW });
    expect(next.alarms).not.toContain("CEILING_MONTHLY");
  });

  it("stops when the paying account is empty or below the needed fee and reserve", async () => {
    const empty = setup(10, { balance: 0n });
    const r1 = await runUpkeep(config({ enabled: true, send: true }), { ...empty.deps, signer: SOURCE_KEY });
    expect(r1.alarms).toContain("ACCOUNT_EMPTY");
    expect(empty.sent).toHaveLength(0);

    const low = setup(10, { balance: 1n });
    const r2 = await runUpkeep(config({ send: true }), { ...low.deps, signer: SOURCE_KEY });
    expect(r2.alarms).toContain("ACCOUNT_EMPTY");
    expect(low.sent).toHaveLength(0);
  });

  it("stops on an unreadable node and on an unknown lifetime, with clear alarms", async () => {
    const s = setup(10);
    const down = {
      ...s.server,
      getLedgerEntries: async () => { throw new Error("connection refused"); },
    } as unknown as NonNullable<UpkeepDeps["server"]>;
    const r = await runUpkeep(config(), { ...s.deps, server: down });
    expect(r.alarms).toContain("NODE_UNREADABLE");
    expect(s.sent).toHaveLength(0);

    const s2 = setup(10);
    s2.ledger.setLifetime(instance(ids.router, "x"), undefined);
    const r2 = await runUpkeep(config(), s2.deps);
    expect(r2.alarms).toContain("UNKNOWN_LIFETIME");
    expect(s2.sent).toHaveLength(0);
  });

  it("sends one transaction at a time and reconciles an uncertain send by hash before anything else", async () => {
    // Force two batches so the sequential rule is exercised.
    const tight = setup(10, { limits: { footprintEntries: 4, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 4, diskReadBytes: 1_000_000, maxExtendTo: 3_110_399 } });
    const r = await runUpkeep(config({ send: true }), { ...tight.deps, signer: SOURCE_KEY });
    expect(r.built.length).toBeGreaterThan(1);
    expect(tight.sent.length).toBe(r.built.length);
    expect(r.sent.length).toBe(r.built.length);

    let answer: "NOT_FOUND" | "SUCCESS" = "NOT_FOUND";
    const pending = setup(10, {
      limits: tight.deps.limits,
      getTransaction: async () => ({ status: answer, latestLedgerCloseTime: 0, oldestLedgerCloseTime: 0 }) as unknown as rpc.Api.GetTransactionResponse,
    });
    const first = await runUpkeep(config({ send: true }), { ...pending.deps, signer: SOURCE_KEY });
    expect(first.alarms).toContain("PENDING_UNKNOWN");
    expect(pending.sent).toHaveLength(1);
    const afterFirst = await pending.store.pendingSends();
    expect(afterFirst).toHaveLength(1);

    const second = await runUpkeep(config({ send: true }), { ...pending.deps, signer: SOURCE_KEY });
    expect(second.alarms).toContain("PENDING_UNKNOWN");
    expect(pending.sent).toHaveLength(1); // still nothing new sent

    // Simulate that the chain accepted the pending transaction and the entries are now long-lived.
    answer = "SUCCESS";
    for (const t of pending.ledger.entries.keys()) void t;
    for (const key of [...pending.ledger.entries.keys()]) {
      const stored = pending.ledger.entries.get(key)!;
      if (stored.liveUntil !== undefined && stored.liveUntil > 0) stored.liveUntil = LATEST + 200 * DAY;
    }
    const third = await runUpkeep(config({ send: true }), { ...pending.deps, signer: SOURCE_KEY });
    expect(third.sent).toHaveLength(0);
    expect(await pending.store.pendingSends()).toHaveLength(0);
    expect(pending.sent).toHaveLength(1);
  });

  it("does not send the next batch after a failed transaction", async () => {
    const s = setup(10, {
      limits: { footprintEntries: 4, writeEntries: 200, writeBytes: 132_096, diskReadEntries: 4, diskReadBytes: 1_000_000, maxExtendTo: 3_110_399 },
      getTransaction: async () => ({ status: "FAILED", latestLedgerCloseTime: 1000, oldestLedgerCloseTime: 0 }) as unknown as rpc.Api.GetTransactionResponse,
    });
    const r = await runUpkeep(config({ send: true }), { ...s.deps, signer: SOURCE_KEY });
    expect(r.alarms).toContain("TRANSACTION_FAILED");
    expect(s.sent).toHaveLength(1);
  });

  it("is safe with two workers: one holds the lock and the other skips", async () => {
    const s = setup(10);
    const options = {
      env: { STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SEND: "true", STORAGE_UPKEEP_SOURCE: SOURCE, STORAGE_UPKEEP_CONFIRM_ATTEMPTS: "1" },
      overrides: { contracts: config().contracts, extraContracts: config().extraContracts, sharedCode, nativeSac: ids.token, forbiddenSources: [], includeMoney: false },
      store: s.store, server: s.server, inventoryRows: async () => rows(), transport: s.deps.transport!,
      wait: async () => {}, now: () => NOW, signer: SOURCE_KEY, limits: s.deps.limits!,
    };
    const a = createUpkeepRunner(null, options);
    const b = createUpkeepRunner(null, options);
    const [ra, rb] = await Promise.all([a.step(), b.step()]);
    expect([ra.status, rb.status].sort()).toEqual(["OK", "SKIPPED"]);
    expect(s.sent).toHaveLength(1);
  });

  it("bounds outsider-created groups by inventory caps and ceilings", async () => {
    const s = setup(10, { rows: rows({ totalGroups: 100_000, totalReceivers: 0, totalAccounts: 0 }) });
    const r = await runUpkeep(config({ maxGroups: 2, send: true, dailyCeilingStroops: 1n, monthlyCeilingStroops: 1n }), {
      ...s.deps, signer: SOURCE_KEY,
    });
    expect(r.alarms).toContain("INVENTORY_LIMITED");
    expect(r.deferred.groups).toBe(99_998);
    expect(r.entries.filter((e) => e.label.includes("group g")).length).toBeLessThanOrEqual(6);
    // Over the ceiling it spends nothing at all.
    expect(s.sent).toHaveLength(0);
  });

  it("skips only a missing required contract, with an alarm, and refuses a mismatched signer", async () => {
    const s = setup(10);
    s.ledger.entries.delete(instance(ids.router, "x").id);
    const missing = await runUpkeep(config({ send: true }), { ...s.deps, signer: SOURCE_KEY });
    expect(missing.alarms).toContain("MISSING_ENTRY");
    expect(missing.sent.length).toBeGreaterThan(0);
    expect(missing.built.flatMap((b) => b.labels)).not.toContain("router instance");
    expect(missing.built.flatMap((b) => b.labels)).toContain("group g1 vault instance");

    const s2 = setup(10);
    const wrong = await runUpkeep(config({ send: true }), { ...s2.deps, signer: Keypair.random() });
    expect(wrong.alarms).toContain("SIGNER_MISMATCH");
    expect(s2.sent).toHaveLength(0);
  });

  it("does not print a secret seed in logs", async () => {
    const s = setup(10);
    const result = await runUpkeep(config({ send: true, forbiddenSources: [] }), { ...s.deps, signer: SOURCE_KEY });
    expect(result.status).toBe("OK");
    expect(s.lines.join("\n")).not.toContain(SOURCE_KEY.secret());
  });

  it("schedules once per interval and skips an immediate repeated step", async () => {
    const s = setup(10);
    let clock = new Date(NOW);
    const runner = createUpkeepRunner(null, {
      env: { STORAGE_UPKEEP_ENABLED: "true", STORAGE_UPKEEP_SOURCE: SOURCE },
      overrides: { contracts: config().contracts, extraContracts: config().extraContracts, sharedCode, nativeSac: ids.token, forbiddenSources: [], includeMoney: false },
      store: s.store, server: s.server, inventoryRows: async () => rows(), now: () => clock, limits: s.deps.limits!, wait: async () => {},
    });
    expect((await runner.step()).status).toBe("DRY_RUN");
    expect((await runner.step()).status).toBe("SKIPPED");
    clock = new Date(clock.getTime() + 25 * 3_600_000);
    expect((await runner.step()).status).toBe("DRY_RUN");
  });

  it("reconciles an expired pending hash and releases its reservation", async () => {
    const seedHash = wasmHex("expired");
    const s = setup(10, {
      getTransaction: async (txHash) => (txHash === seedHash
        ? { status: "NOT_FOUND", latestLedgerCloseTime: 5_000, oldestLedgerCloseTime: 100 } as unknown as rpc.Api.GetTransactionResponse
        : { status: "SUCCESS", latestLedgerCloseTime: 5_000, oldestLedgerCloseTime: 100 } as unknown as rpc.Api.GetTransactionResponse),
    });
    const probe = await runUpkeep(config(), s.deps);
    const planned = probe.plannedStroops;
    await s.store.startSend({
      txHash: seedHash, source: SOURCE, kind: "extend", labels: [], keyIds: [], xdr: "", stroops: planned, maxTime: 1_000,
    }, NOW);
    const first = await runUpkeep(config({ send: true, dailyCeilingStroops: planned }), { ...s.deps, signer: SOURCE_KEY });
    expect(first.alarms).toContain("TRANSACTION_EXPIRED");
    expect(await s.store.spendSince(new Date("2026-12-24T00:00:00Z"))).toBe(0n);
    expect(await s.store.pendingSends()).toHaveLength(0);
    const next = await runUpkeep(config({ send: true, dailyCeilingStroops: planned }), { ...s.deps, signer: SOURCE_KEY });
    expect(next.alarms).not.toContain("CEILING_DAILY");
    expect(next.sent).toHaveLength(s.sent.length > 0 ? 1 : 0);
    expect(s.sent.length).toBeGreaterThan(0);
  });
});
