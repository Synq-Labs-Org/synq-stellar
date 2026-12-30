/**
 * TESTNET. The real execution processor and the real chain client against the released contracts, with two public RPC
 * providers behind the local proxy. Both are real; every disagreement between them is INJECTED by the proxy.
 * SYNC_UPSTREAM_SEND=yes, after setup.ts outage.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChainClient } from "../../../packages/chain-stellar/src/index.ts";
import { rpc } from "../../../packages/identity/test/sdk.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { nonceKey } from "../../../workers/execution/src/chain.ts";
import { createProcessor, type ProcessorConfig } from "../../../workers/execution/src/processor.ts";
import { facts, group, hasGroup, key, PASSPHRASE, RPC_URL, seedRows, SEND, sleep, spentOf, UNIT, writeEvidence, type Group } from "./lib.ts";
import { rpcProxy, SECOND_RPC_URL, type Call } from "./proxy.ts";
import { queueSupply } from "./queue.ts";

const AMOUNT = UNIT;
const SETTLED = ["RECONCILED", "FAILED", "REJECTED"];
const FIRST = RPC_URL;
const SECOND = SECOND_RPC_URL;
const COMMAND = "SYNC_UPSTREAM_SEND=yes pnpm exec vitest run tests/integration/outage-upstream/divergence.upstream --maxWorkers=1";

describe.skipIf(!SEND || !hasGroup("outage"))("two RPC providers that disagree, in front of the real contracts", () => {
  let g: Group;
  let db: Awaited<ReturnType<typeof temporaryDatabase>>;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  let spentAtStart: bigint;
  const landed: string[] = [];
  const observed: Record<string, unknown> = {};

  // A new chain client each time, so its network check is made again. No server override: the product's own SDK client.
  const processor = (over: Partial<ProcessorConfig> = {}) => createProcessor({
    pool: db.pool, client: createChainClient({ rpcUrl: proxy.url }), deployment: g.contracts, agent: key("agent-outage"), source: key("source-outage"),
    maxFeeStroops: 10_000_000n, ...over,
  });
  const row = async (id: string) => (await db.pool.query("SELECT state, denial_code, tx_hash FROM executions WHERE id = $1", [id])).rows[0] as { state: string; denial_code: string | null; tx_hash: string | null };
  const drain = async (p: ReturnType<typeof processor>, ids: string[]) => {
    for (let i = 0; i < 40; i++) {
      await p.tick();
      const rows = await Promise.all(ids.map(row));
      if (rows.every((r) => SETTLED.includes(r.state))) return rows;
      await sleep(2000);
    }
    throw new Error(`not drained: ${JSON.stringify(await Promise.all(ids.map(row)))}`);
  };
  const sentTimes = (hash: string) => proxy.sends().filter((h) => h === hash).length;
  const sentBy = (hash: string) => proxy.calls.filter((c) => c.method === "sendTransaction")[proxy.sends().indexOf(hash)]!.provider;
  const lookupsOf = (hash: string, from: number) => proxy.calls.slice(from).filter((c) => c.method === "getTransaction" && c.params.hash === hash);
  const all = (url: string) => () => url;
  const statusAt = async (url: string, hash: string) => {
    const found = await new rpc.Server(url).getTransaction(hash);
    return { provider: url, status: found.status, ledger: "ledger" in found ? found.ledger : null };
  };

  beforeAll(async () => {
    g = group("outage");
    db = await temporaryDatabase();
    await seedRows(db.pool, g);
    proxy = await rpcProxy();
    spentAtStart = await spentOf(g);
  }, 60_000);
  afterAll(async () => { await proxy.close(); await db.drop(); });

  it("reads the same testnet ledgers from both, unaltered", async () => {
    const at = (await new rpc.Server(FIRST).getLatestLedger()).sequence - 3;
    const read = await Promise.all([FIRST, SECOND].map(async (url) => {
      const server = new rpc.Server(url);
      const [network, latest, page] = await Promise.all([server.getNetwork(), server.getLatestLedger(), server.getLedgers({ startLedger: at, pagination: { limit: 1 } })]);
      return { provider: url, passphrase: network.passphrase, latest: latest.sequence, ledger: page.ledgers[0]!.sequence, hash: page.ledgers[0]!.hash };
    }));
    for (const r of read) expect([r.passphrase, r.ledger]).toEqual([PASSPHRASE, at]);
    expect(read[0]!.hash).toBe(read[1]!.hash);
    observed.sameLedgers = read;
  }, 60_000);

  it("settles through the second provider alone, and with calls alternating between both", async () => {
    const results: unknown[] = [];
    let turn = 0;
    for (const [name, route] of [["secondOnly", all(SECOND)], ["alternating", () => (turn++ % 2 ? SECOND : FIRST)]] as const) {
      proxy.state.route = route;
      const item = await queueSupply(db.pool, g, AMOUNT);
      const [done] = await drain(processor(), [item.executionId]);
      expect(done!.state).toBe("RECONCILED");
      expect(sentTimes(done!.tx_hash!)).toBe(1);
      landed.push(done!.tx_hash!);
      results.push({ name, sentThrough: sentBy(done!.tx_hash!), settled: done });
    }
    expect((results[0] as { sentThrough: string }).sentThrough).toBe(SECOND);
    observed.noInjection = results;
  }, 600_000);

  it("keeps a send uncertain while the provider now answering is behind, then settles it there", async () => {
    proxy.state.route = all(FIRST);
    const item = await queueSupply(db.pool, g, AMOUNT);
    const behind = await queueSupply(db.pool, g, AMOUNT);
    const nonce = nonceKey(g.contracts.authority, g.agent, (item.plan as { nonce: string }).nonce).toXdr("base64");
    // Answers the second provider really gave before the send, replayed afterwards.
    const stale = {
      getLatestLedger: await proxy.answer("getLatestLedger", undefined, SECOND),
      getTransaction: await proxy.answer("getTransaction", { hash: randomBytes(32).toString("hex") }, SECOND),
      getLedgerEntries: await proxy.answer("getLedgerEntries", { keys: [nonce] }, SECOND),
    };
    const lagging = (c: Call) => {
      if (c.method === "getLatestLedger") return stale.getLatestLedger;
      if (c.method === "getTransaction") return { ...stale.getTransaction, txHash: c.params.hash };
      if (c.method === "getLedgerEntries" && (c.params.keys as string[]).includes(nonce)) return stale.getLedgerEntries;
      return undefined;
    };
    const p = processor({ maxTtlSeconds: 30 });
    proxy.state.fault = (c) => {
      if (c.method !== "sendTransaction") return undefined;
      // The send itself goes through the first provider; everything asked after it goes to the second.
      proxy.state.route = (x) => (x.method === "sendTransaction" ? FIRST : SECOND);
      proxy.state.replace = lagging;
      return "hang-after";
    };
    await p.process(item.executionId);
    delete proxy.state.fault;
    await sleep(40_000);
    await p.tick();
    await p.tick();
    const during = [await row(item.executionId), await row(behind.executionId)];
    expect(during[0]!.state).toBe("UNKNOWN");
    expect(during[1]).toMatchObject({ state: "PROPOSED", tx_hash: null });
    expect(proxy.sends().filter((h) => !landed.includes(h))).toEqual([during[0]!.tx_hash]);
    const mark = proxy.calls.length;
    delete proxy.state.replace;
    const [settled] = await drain(p, [item.executionId]);
    expect(settled!.state).toBe("RECONCILED");
    expect([sentTimes(settled!.tx_hash!), sentBy(settled!.tx_hash!)]).toEqual([1, FIRST]);
    const found = lookupsOf(settled!.tx_hash!, mark);
    expect(found.map((c) => [c.provider, c.injected])).toContainEqual([SECOND, false]);
    landed.push(settled!.tx_hash!);
    // The queued action's own deadline still stands; it drains or is refused by it, never sent twice.
    const [after] = await drain(processor(), [behind.executionId]);
    expect(after!.state).toBe("RECONCILED");
    expect(sentTimes(after!.tx_hash!)).toBe(1);
    landed.push(after!.tx_hash!);
    observed.lookupProviderBehind = { sentThrough: FIRST, whileBehind: during, afterCatchUp: [settled, after] };
  }, 600_000);

  it("does not call a send failed because the second provider denies it past the time bound", async () => {
    proxy.state.route = all(FIRST);
    const item = await queueSupply(db.pool, g, AMOUNT);
    const unused = randomBytes(32).toString("hex");
    const p = processor({ maxTtlSeconds: 30 });
    proxy.state.fault = (c) => {
      if (c.method !== "sendTransaction") return undefined;
      // The send itself goes through the first provider; everything asked after it goes to the second.
      proxy.state.route = (x) => (x.method === "sendTransaction" ? FIRST : SECOND);
      // The second provider's own current answer for an unknown hash: not found, at its latest ledger.
      proxy.state.replace = async (x) => (x.method === "getTransaction"
        ? { ...await proxy.answer("getTransaction", { hash: unused }, SECOND), txHash: x.params.hash } : undefined);
      return "hang-after";
    };
    await p.process(item.executionId);
    delete proxy.state.fault;
    await sleep(40_000);
    await p.tick();
    const denied = await row(item.executionId);
    expect([denied.state, denied.denial_code]).toEqual(["CONFIRMED", "CONFIRMED_BY_NONCE"]);
    const providers = [await statusAt(FIRST, denied.tx_hash!), await statusAt(SECOND, denied.tx_hash!)];
    proxy.heal();
    proxy.state.route = all(FIRST);
    await p.tick();
    await p.process(item.executionId);
    const later = await row(item.executionId);
    expect([later.state, later.denial_code]).toEqual(["RECONCILED", null]);
    expect(sentTimes(later.tx_hash!)).toBe(1);
    expect(sentBy(later.tx_hash!)).toBe(FIRST);
    landed.push(later.tx_hash!);
    observed.deniedBySecond = { sentThrough: FIRST, whileDenied: denied, realAnswersMeanwhile: providers, after: later };
  }, 600_000);

  it("leaves a queued action queued while the provider is behind the ledger it was planned at", async () => {
    proxy.state.route = all(SECOND);
    const old = await proxy.answer("getLatestLedger", undefined, SECOND);
    await sleep(15_000);
    proxy.state.route = all(FIRST);
    const item = await queueSupply(db.pool, g, AMOUNT);
    proxy.state.route = all(SECOND);
    proxy.state.replace = (c) => (c.method === "getLatestLedger" ? old : undefined);
    const sends = proxy.sends().length;
    const p = processor();
    await p.tick();
    await p.tick();
    const during = await row(item.executionId);
    expect([during.state, during.denial_code, during.tx_hash]).toEqual(["PROPOSED", null, null]);
    expect(proxy.sends().length).toBe(sends);
    delete proxy.state.replace;
    const [done] = await drain(p, [item.executionId]);
    expect(done!.state).toBe("RECONCILED");
    expect([sentTimes(done!.tx_hash!), sentBy(done!.tx_hash!)]).toEqual([1, SECOND]);
    landed.push(done!.tx_hash!);
    observed.behindThePlan = { replayedLedger: old.sequence, during, after: done };
  }, 600_000);

  it("leaves a queued action queued while the provider reports another network", async () => {
    proxy.state.route = all(SECOND);
    const item = await queueSupply(db.pool, g, AMOUNT);
    const real = await proxy.answer("getNetwork", undefined, SECOND);
    proxy.state.replace = (c) => (c.method === "getNetwork" ? { ...real, passphrase: "Public Global Stellar Network ; September 2015" } : undefined);
    const sends = proxy.sends().length;
    const mark = proxy.calls.length;
    const p = processor();
    await p.tick();
    const during = await row(item.executionId);
    expect([during.state, during.denial_code, during.tx_hash]).toEqual(["PROPOSED", null, null]);
    expect(proxy.calls.slice(mark).map((c) => c.method)).toEqual(["getNetwork"]);
    expect(proxy.sends().length).toBe(sends);
    delete proxy.state.replace;
    const [done] = await drain(p, [item.executionId]);
    expect(done!.state).toBe("RECONCILED");
    expect(sentTimes(done!.tx_hash!)).toBe(1);
    landed.push(done!.tx_hash!);
    observed.otherNetwork = { during, after: done };
  }, 600_000);

  it("moved exactly what the landed transactions say, and records them", async () => {
    expect(Object.keys(observed).sort()).toEqual(["behindThePlan", "deniedBySecond", "lookupProviderBehind", "noInjection", "otherNetwork", "sameLedgers"]);
    expect(new Set(landed).size).toBe(landed.length);
    expect(await spentOf(g) - spentAtStart).toBe(AMOUNT * BigInt(landed.length));
    const agreement = [];
    for (const hash of landed) {
      const answers = [await statusAt(FIRST, hash), await statusAt(SECOND, hash)];
      expect(answers.map((a) => a.status)).toEqual(["SUCCESS", "SUCCESS"]);
      expect(answers[0]!.ledger).toBe(answers[1]!.ledger);
      agreement.push({ hash, answers });
    }
    writeEvidence("P15", "divergence", {
      case: "P15-T05", command: COMMAND, contracts: g.contracts, wasmHashes: g.release, agent: g.agent, sourceAccount: g.source,
      members: "plain testnet keypairs, not smart accounts",
      providers: [{ url: FIRST, operator: "Stellar Development Foundation" }, { url: SECOND, operator: "Gateway.fm" }],
      faults: "INJECTED by a local proxy: replayed older answers of the second provider, its own not-found answer substituted for a landed hash, a changed network passphrase, a send whose answer is withheld. Local Postgres. The providers were never seen to disagree by themselves.",
      covers: "disagreement between two providers: the action stays uncertain or queued, nothing is sent twice, and it drains once the answers agree",
      limits: [
        "the product reads one RPC URL at a time and does not compare providers; switching and disagreement are made by the proxy",
        "two operators, but both run the same stellar-rpc software behind the same CDN vendor; independent ingestion was not established",
        "the network check is cached per chain client, so a provider changing network under a running worker is not exercised",
        "the processor is driven in the test process; a killed worker process is in worker-kill.json",
      ],
      open: [
        "P15-T05: attestation outage is not part of this record (see attestation-outage.json)",
        "P15-T05: a killed worker process is not part of this record (see worker-kill.json)",
      ],
      expected: "no action is recorded failed or rejected on one provider's disagreement; one send per action", observed: { ...observed, agreement },
      amountPerSupplyAtoms: AMOUNT, transactions: await Promise.all(landed.map((hash, i) => facts(`supply-${i + 1}`, hash))),
    });
  }, 600_000);
});
