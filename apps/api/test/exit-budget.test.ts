/**
 * P20-T14. The real HTTP server, vault routes, passkey checks, sponsor and a temporary local database. LOCAL_UNIT chain
 * fixture and EMULATOR passkeys: no testnet transaction is made and none is claimed.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { callPolicy, composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import { publicError, sponsorRefusal } from "../src/errors.ts";
import { feeAccountLevel, keepingReserve, reserveReporter } from "../src/sponsor-reserve.ts";
import { buildServer } from "../src/server.ts";
import { createPipeline, keypairEnvelopeSigner, type ChainClient, type EnvelopeSigner, type Invocation, type RpcPort } from "../../../packages/chain-stellar/src/index.ts";
import { address, presigned } from "../../../packages/chain-stellar/test/fixtures.ts";
import { Address, Keypair, nativeToScVal, SorobanDataBuilder, TransactionBuilder } from "../../../packages/identity/test/sdk.ts";
import { createExecutionStore, readUsage } from "../../../packages/ledger/src/index.ts";
import { temporaryDatabase } from "../../../packages/ledger/test/db.ts";
import { createSponsor } from "../../../packages/sponsor/src/index.ts";
import { prepareExit, submitExit } from "../../../scripts/try/exit-own-fee-payer.ts";
import { database, Fixture, readyDeposit, transferred } from "../../../tests/integration/funding/support.ts";
import { fixtureContract, LocalChain } from "../../../tests/integration/identity-api/local-chain.ts";
import { addPasskey, httpClient, ORIGIN, signInRequest, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createFunding, createFundingPort, createStellarPort } from "../../../packages/funding/src/index.ts";
import { GroupChain } from "../../../tests/integration/wiring/group-chain.ts";

const agent = keypairEnvelopeSigner(Keypair.random()).publicKey;
const NONE = { maxStroops: 0n, maxOperations: 0 };
/** The ordinary pool with nothing left in any scope. */
const SPENT: typeof DEFAULT_LIMITS = { ...DEFAULT_LIMITS, calls: { ...DEFAULT_LIMITS.calls, perSession: NONE, perAccount: NONE, global: NONE } };

let db: Awaited<ReturnType<typeof temporaryDatabase>>;
const chain = new GroupChain();
const apps: Awaited<ReturnType<typeof buildServer>>[] = [];

const lines: string[] = [];
const generous = { capacity: 1e6, refillPerSecond: 1e6 };

async function serve(limits: typeof DEFAULT_LIMITS, ip: { capacity: number; refillPerSecond: number } = generous, client = chain.client(), exitSponsor?: EnvelopeSigner) {
  const { ports, deployment } = composePorts({
    pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, limits, ...(exitSponsor ? { exitSponsor } : {}),
    poll: { attempts: 2, intervalMs: 1 }, groups: { agent }, log: (line) => lines.push(line),
  });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, ...(deployment ? { deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    // Every test signs up from the same address.
    rateLimits: { ip, knownIp: ip, anonymous: generous, session: generous, account: generous }, registrationsPerIpPerDay: 1_000_000,
  });
  apps.push(app);
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

interface Exiter { member: Member; account: string; groupId: string; vault: string }

/** A member with an account and a deployed one-member vault holding their shares. */
async function exiter(name: string): Promise<Exiter> {
  const http = await serve(DEFAULT_LIMITS);
  const member = await signUp(http, name);
  await http(member.cookie, "POST", "/v1/account/deployment", {});
  const account = (await http(member.cookie, "GET", "/v1/account")).body.smartAccount as string;
  const groupId = (await http(member.cookie, "POST", "/v1/groups", { name })).body.id as string;
  let status = "";
  for (let i = 0; i < 4 && status !== "READY"; i++) status = (await http(member.cookie, "POST", `/v1/groups/${groupId}/deployment`, {})).body.status;
  expect(status).toBe("READY");
  const vault = (await db.pool.query<{ vault: string }>("SELECT vault FROM groups WHERE id = $1", [groupId])).rows[0]!.vault;
  const state = chain.group(vault).vault;
  state.shares.set(account, 1_000_000n);
  state.idle = 1_000_000n;
  return { member, account, groupId, vault };
}

type Http = Awaited<ReturnType<typeof serve>>;

/** Prepares an operation and submits the member's passkey signature, as the app does. */
async function signed(http: Http, who: Exiter, path: string, body: unknown = {}) {
  const prepared = await http(who.member.cookie, "POST", path, body);
  expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
  const signature = who.member.device.get(prepared.body.credentialId, prepared.body.signingPayload);
  return http(who.member.cookie, "POST", `/v1/operations/${prepared.body.operationId}/signature`, signature);
}

const redeem = (http: Http, who: Exiter) => signed(http, who, `/v1/vaults/${who.groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 });

beforeAll(async () => { db = await temporaryDatabase(); }, 60_000);
afterAll(async () => {
  for (const app of apps) await app.close();
  await db.drop();
}, 60_000);

describe("a withdrawal when the ordinary sponsor quota is used up", () => {
  it("is still admitted and confirmed", async () => {
    const who = await exiter("ada");
    const spent = await serve(SPENT);
    const done = await redeem(spent, who);
    expect(done.body.transaction?.finality, JSON.stringify(done.body)).toBe("CONFIRMED");
  }, 60_000);

  it("can still be cancelled, or taken in kind", async () => {
    const who = await exiter("bea");
    const spent = await serve(SPENT);
    await db.pool.query("INSERT INTO redemption_requests (vault, request_id, group_id, member, shares, min_out, deadline, earmarked, state) VALUES ($1, 1, $2, $3, 5, 1, $4, 0, 'OPEN')",
      [who.vault, who.groupId, who.account, Math.floor(Date.now() / 1000) + 3600]);
    const cancelled = await signed(spent, who, `/v1/vaults/${who.groupId}/redemptions/1/cancellation`);
    expect(cancelled.body.transaction?.finality, JSON.stringify(cancelled.body)).toBe("CONFIRMED");
    const inKind = await signed(spent, who, `/v1/vaults/${who.groupId}/redeem-in-kind`, { shares: "5", minBaseAtoms: "1", receipts: [], forfeit: [] });
    expect(inKind.body.transaction?.finality, JSON.stringify(inKind.body)).toBe("CONFIRMED");
    expect((await readUsage(db.pool, "GLOBAL", "exit")).operations).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it("keeps the routes to it when other traffic from the same address has used up its count", async () => {
    const who = await exiter("cai");
    const http = await serve(DEFAULT_LIMITS, { capacity: 8, refillPerSecond: 0.001 });
    let status = 200;
    for (let i = 0; i < 20 && status === 200; i++) status = (await http(who.member.cookie, "GET", "/v1/me")).status;
    expect(status).toBe(429);
    expect((await redeem(http, who)).body.transaction?.finality).toBe("CONFIRMED");
  }, 60_000);

  it("leaves a line about the reserve, without saying who drew on it", async () => {
    const who = await exiter("dee");
    const http = await serve({ ...SPENT, exit: { ...DEFAULT_LIMITS.exit, global: { maxStroops: 10_000_000_000n, maxOperations: 8 } } });
    lines.length = 0;
    await redeem(http, who);
    await vi.waitFor(() => expect(lines.join("\n")).toMatch(/sponsor-reserve pool=exit operations=\d+\/8 stroops=\d+\/10000000000 level=(LOW|EXHAUSTED)/));
    await vi.waitFor(() => expect(lines.join("\n")).toMatch(/sponsor-reserve account=xlm stroops=\d+ floor=1000000000 level=OK/));
    for (const secret of [who.account, who.member.userId, who.groupId, who.vault]) expect(lines.join("\n")).not.toContain(secret);
  }, 60_000);
});

describe("the reserve lines", () => {
  /** A FIXTURE node that answers every balance read with `atoms`. */
  function holding(atoms: bigint): ChainClient {
    const inner = new LocalChain().client();
    return { ...inner, rpc: async () => ({
      ...(await inner.rpc()),
      simulateTransaction: async () => ({
        _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], minResourceFee: "0", transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval: nativeToScVal(atoms, { type: "i128" }) },
      }),
    } as unknown as RpcPort) };
  }

  it("say when the sponsor account nears the floor kept for exits and safety calls, and when ordinary sponsorship stops", async () => {
    const floor = DEFAULT_LIMITS.reserveFloorStroops;
    for (const [atoms, level] of [[floor - 1n, "ORDINARY_STOPPED"], [floor * 2n - 1n, "LOW"], [floor * 2n, "OK"]] as const) {
      const seen: string[] = [];
      await reserveReporter({ pool: db.pool, client: holding(atoms), sponsorAddress: sponsorSigner.publicKey, limits: DEFAULT_LIMITS, log: (l) => seen.push(l) })();
      expect(seen).toEqual([`sponsor-reserve account=xlm stroops=${atoms} floor=${floor} level=${level}`]);
    }
  });

  it("keeps the account's level for health, with no member's call to prompt it", async () => {
    const floor = DEFAULT_LIMITS.reserveFloorStroops;
    for (const [atoms, level] of [[floor - 1n, "STOPPED"], [floor * 2n - 1n, "LOW"], [floor * 2n, "OK"], [null, "UNKNOWN"]] as const) {
      const pool = {} as typeof db.pool;
      expect(await feeAccountLevel(pool)).toBe("NOT_CONFIGURED");
      const client = atoms === null ? { ...holding(0n), rpc: async (): Promise<RpcPort> => { throw new Error("FIXTURE"); } } : holding(atoms);
      reserveReporter({ pool, client, sponsorAddress: sponsorSigner.publicKey, limits: DEFAULT_LIMITS, log: () => {} });
      expect(await feeAccountLevel(pool)).toBe(level);
    }
  });
});

describe("the floor under the sponsor's balance", () => {
  const floor = DEFAULT_LIMITS.reserveFloorStroops;
  /** The vault fixture, with the sponsor's XLM set to `stroops`; null: it cannot be read. */
  function balanceOf(stroops: bigint | null): ChainClient {
    const inner = chain.client();
    return { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server, simulateTransaction: (async (tx: Parameters<typeof server.simulateTransaction>[0], resources: undefined, mode: "record") => {
        const fn = (tx.operations[0] as unknown as { func: { type: string; invokeContract: { functionName: { toString(): string } } } }).func;
        if (fn.type !== "hostFunctionTypeInvokeContract" || fn.invokeContract.functionName.toString() !== "balance") return server.simulateTransaction(tx, resources, mode);
        if (stroops === null) return { _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], error: "FIXTURE node error" };
        return { _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], minResourceFee: "0", transactionData: new SorobanDataBuilder(),
          result: { auth: [], retval: nativeToScVal(stroops, { type: "i128" }) } };
      }) as RpcPort["simulateTransaction"] };
    } };
  }

  for (const [name, stroops, code] of [["has no more than the floor", floor, "SPONSOR_BALANCE_LOW"], ["balance cannot be read", null, "SPONSOR_BALANCE_UNKNOWN"]] as const) {
    it(`stops deployments and ordinary calls, never an exit, when the sponsor ${name}`, async () => {
      const who = await exiter(`floor ${code}`);
      const low = await serve(DEFAULT_LIMITS, generous, balanceOf(stroops));
      const newcomer = await signUp(low, `new ${code}`);
      const sent = chain.sent.length;
      const refused = await low(newcomer.cookie, "POST", "/v1/account/deployment", {});
      expect(refused.status, JSON.stringify(refused.body)).toBe(503);
      expect(refused.body.error).toMatchObject({ code: "SPONSOR_LOW", field: code });
      const group = await low(who.member.cookie, "POST", "/v1/groups", { name: `more ${code}` });
      const contracts = await low(who.member.cookie, "POST", `/v1/groups/${group.body.id}/deployment`, {});
      expect(contracts.body.error, JSON.stringify(contracts.body)).toMatchObject({ code: "SPONSOR_LOW", field: code });
      expect(chain.sent.length).toBe(sent);
      const done = await redeem(low, who);
      expect(done.body.transaction?.finality, JSON.stringify(done.body)).toBe("CONFIRMED");
    }, 60_000);
  }

  it("is applied to the ordinary call's policy, not to exit or safety calls", async () => {
    await db.pool.query("DELETE FROM sponsor_usage");
    const vault = fixtureContract("floor-vault");
    const local = new LocalChain();
    const store = createExecutionStore(db.pool);
    const unread = keepingReserve(store, { source: sponsorSigner.publicKey, minimumStroops: floor, balance: async () => { throw new Error("FIXTURE"); } });
    const member = Keypair.random().publicKey();
    const call: Invocation = { contract: vault, fn: "approve", args: [address(member)], sub: [] };
    const run = createSponsor({ client: local.client(), store: unread, signer: sponsorSigner, poll: { attempts: 2, intervalMs: 1 }, policy: { allow: [{ contract: vault, fn: "approve" }], ...callPolicy("approve", DEFAULT_LIMITS) } })
      .sponsor({ sessionId: "s", accountId: randomUUID(), requestKey: randomUUID(), contract: vault, fn: "approve", args: call.args, auth: [presigned(member, call)] });
    await expect(run).rejects.toMatchObject({ code: "SPONSOR_BALANCE_UNKNOWN" });
    expect(local.sent).toEqual([]);
    expect(publicError(sponsorRefusal(await run.catch((e: unknown) => e)))).toEqual({ code: "SPONSOR_LOW", field: "SPONSOR_BALANCE_UNKNOWN" });
  }, 60_000);

  it("counts what is already reserved and not yet charged, also between two reservations at once", async () => {
    await db.pool.query("DELETE FROM sponsor_usage");
    const store = createExecutionStore(db.pool);
    const source = Keypair.random().publicKey();
    // Room for one of the two fees above the floor, not both.
    const held = keepingReserve(store, { source, minimumStroops: 1_000n, balance: async () => 1_900n });
    const open = async () => {
      let row = await store.open({ actionKey: `floor:${randomUUID()}`, kind: "SPONSORED", expected: { source } });
      for (const to of ["VALIDATED", "RESERVED"] as const) row = await store.transition(row.id, row.version, to);
      return row;
    };
    const rows = [await open(), await open()];
    const scopes = [{ kind: "GLOBAL" as const, id: "floor-test", maxStroops: 10_000n, maxOperations: 10 }];
    // The sponsor holds its sequence lane here; without it, the lock in the reservation still has to order them.
    const results = await store.withLane(source, () => Promise.allSettled(rows.map((r) => held.transition(r.id, r.version, "SIMULATED", { reservation: { feeStroops: 600n, scopes } }))));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "SPONSOR_BALANCE_LOW" });
    expect((await readUsage(db.pool, "GLOBAL", "floor-test")).feeStroops).toBe(600n);
  }, 60_000);
});

describe("a second fee account for exits", () => {
  it("pays for a withdrawal on its own sequence, and for no safety or ordinary call", async () => {
    const key = Keypair.random();
    const who = await exiter("fay");
    const local = chain.client();
    const sources: string[] = [];
    const client: ChainClient = { ...local, rpc: async () => {
      const server = await local.rpc();
      return { ...server, sendTransaction: (async (tx: Parameters<typeof server.sendTransaction>[0]) => {
        sources.push((TransactionBuilder.fromXdr(tx.toXdr(), local.network.passphrase) as unknown as { source: string }).source);
        return server.sendTransaction(tx);
      }) as RpcPort["sendTransaction"] };
    } };
    const http = await serve(DEFAULT_LIMITS, generous, client, keypairEnvelopeSigner(key));
    expect((await redeem(http, who)).body.transaction?.finality).toBe("CONFIRMED");
    const newcomer = await signUp(http, "fay new");
    await http(newcomer.cookie, "POST", "/v1/account/deployment", {});
    expect(sources).toEqual([key.publicKey(), sponsorSigner.publicKey]);
  }, 60_000);
});

/** The sponsor under the API's own policy for each function, against the real quota tables. */
describe("the sponsor's pools", () => {
  const vault = fixtureContract("pool-vault");
  const zero = { maxStroops: 0n, maxOperations: 0 };
  const chain = new LocalChain();
  const rows = () => db.pool.query("DELETE FROM sponsor_usage");
  const person = () => ({ member: Keypair.random().publicKey(), accountId: randomUUID() });

  async function send(limits: typeof DEFAULT_LIMITS, fn: string, who = person()) {
    const call: Invocation = { contract: vault, fn, args: [address(who.member)], sub: [] };
    const sponsor = createSponsor({
      client: chain.client(), store: createExecutionStore(db.pool), signer: sponsorSigner, poll: { attempts: 2, intervalMs: 1 },
      policy: { allow: [{ contract: vault, fn }], ...callPolicy(fn, limits) },
    });
    return sponsor.sponsor({
      sessionId: who.accountId, accountId: who.accountId, requestKey: randomUUID(), contract: vault, fn, args: call.args, auth: [presigned(who.member, call)],
    }).then((r) => r.state, (error: { code?: string }) => error.code ?? "UNCODED");
  }

  const EXITS = ["request_redeem", "unwind_for_exit", "cancel_redeem", "redeem_in_kind", "cancel_intent"];
  const SAFETY = ["pause", "revoke_agent", "remove_context_rule"];
  const only = (over: Partial<typeof DEFAULT_LIMITS>): typeof DEFAULT_LIMITS => ({ ...SPENT, ...over });
  const none = <T extends typeof DEFAULT_LIMITS.exit>(q: T): T => ({ ...q, perSession: zero, perAccount: zero, global: zero });

  it("admit every exit and every safety call when the ordinary quota is used up", async () => {
    await rows();
    for (const fn of [...EXITS, ...SAFETY]) expect([fn, await send(SPENT, fn)]).toEqual([fn, "CONFIRMED"]);
  }, 60_000);

  it("keep exits and safety calls from using up each other, and ordinary calls out of both", async () => {
    await rows();
    const noExits = { ...DEFAULT_LIMITS, exit: none(DEFAULT_LIMITS.exit), exitShared: none(DEFAULT_LIMITS.exitShared) };
    for (const fn of SAFETY) expect(await send(noExits, fn)).toBe("CONFIRMED");
    for (const fn of EXITS) expect(await send(noExits, fn)).toBe("SPONSOR_QUOTA_EXCEEDED");
    const noSafety = { ...DEFAULT_LIMITS, safety: none(DEFAULT_LIMITS.safety), safetyShared: none(DEFAULT_LIMITS.safetyShared) };
    for (const fn of EXITS) expect(await send(noSafety, fn)).toBe("CONFIRMED");
    for (const fn of ["approve", "deposit", "register_intent", "propose"]) expect(await send(SPENT, fn)).toBe("SPONSOR_QUOTA_EXCEEDED");
    await rows();
    await send(DEFAULT_LIMITS, "approve");
    for (const pool of ["safety", "safety-shared", "exit", "exit-shared"]) expect((await readUsage(db.pool, "GLOBAL", pool)).operations, pool).toBe(0);
  }, 60_000);

  const quota = (maxOperations: number) => ({ maxStroops: 1_000_000_000n, maxOperations });
  const pool = (each: number, all: number) => ({ maxFeeStroops: 5_000_000n, perSession: quota(each), perAccount: quota(each), global: quota(all) });

  it("stop one member, or one group, repeating a request from taking another member's exit", async () => {
    await rows();
    const limits = only({ exit: pool(2, 100), exitShared: pool(3, 4) });
    const [loud, second, quiet] = [person(), person(), person()];
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) seen.push(await send(limits, i % 2 ? "cancel_redeem" : "request_redeem", loud));
    // Two of their own and three shared, then refused.
    expect(seen.filter((s) => s === "CONFIRMED")).toHaveLength(5);
    expect(seen.at(-1)).toBe("SPONSOR_QUOTA_EXCEEDED");
    for (let i = 0; i < 6; i++) await send(limits, "request_redeem", second);
    expect((await readUsage(db.pool, "GLOBAL", "exit-shared")).operations).toBe(4);
    // With the shared part used up, another member still has their own.
    for (const fn of ["request_redeem", "cancel_redeem"]) expect(await send(limits, fn, quiet)).toBe("CONFIRMED");
    expect(await send(limits, "redeem_in_kind", quiet)).toBe("SPONSOR_QUOTA_EXCEEDED");
  }, 60_000);

  it("fall back to the shared part once the members' own shares are used up across the deployment", async () => {
    await rows();
    const limits = only({ exit: pool(2, 2), exitShared: pool(3, 4) });
    for (let i = 0; i < 2; i++) expect(await send(limits, "request_redeem")).toBe("CONFIRMED");
    expect(await send(limits, "request_redeem")).toBe("CONFIRMED");
    expect((await readUsage(db.pool, "GLOBAL", "exit-shared")).operations).toBe(1);
  }, 60_000);

  it("stop many accounts repeating safety calls from blocking another member's", async () => {
    await rows();
    const limits = only({ safety: pool(2, 100), safetyShared: pool(3, 4) });
    for (let n = 0; n < 4; n++) {
      const loud = person();
      for (let i = 0; i < 6; i++) await send(limits, "pause", loud);
    }
    expect((await readUsage(db.pool, "GLOBAL", "safety-shared")).operations).toBe(4);
    const quiet = person();
    for (const fn of ["pause", "revoke_agent"]) expect(await send(limits, fn, quiet)).toBe("CONFIRMED");
  }, 60_000);

  it("leave one account at least the safety calls it had before the pool was split", async () => {
    await rows();
    const who = person();
    for (let i = 0; i < 10; i++) expect([i, await send(DEFAULT_LIMITS, "pause", who)]).toEqual([i, "CONFIRMED"]);
    expect(await send(DEFAULT_LIMITS, "pause", who)).toBe("SPONSOR_QUOTA_EXCEEDED");
  }, 120_000);

  it("count a repayment as ordinary, and pay it from the member's exit share when that has no room", async () => {
    await rows();
    expect(await send(DEFAULT_LIMITS, "repay_debt")).toBe("CONFIRMED");
    expect((await readUsage(db.pool, "GLOBAL", "exit")).operations).toBe(0);
    const who = person();
    expect(await send(only({ exit: none(DEFAULT_LIMITS.exit) }), "repay_debt")).toBe("SPONSOR_QUOTA_EXCEEDED");
    await rows();
    expect(await send(only({ exit: DEFAULT_LIMITS.exit }), "repay_debt", who)).toBe("CONFIRMED");
    expect((await readUsage(db.pool, "ACCOUNT", `exit:${who.accountId}`)).operations).toBe(1);
  }, 60_000);

  /** The fixture node asks 5000 stroops of resource fee, so a real ceiling is exercised with a node that asks more. */
  async function costing(fn: string, limits: typeof DEFAULT_LIMITS, fee: bigint) {
    const inner = chain.client();
    const dear: ChainClient = { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server, simulateTransaction: (async (tx: Parameters<typeof server.simulateTransaction>[0], resources: undefined, mode: "enforce") => ({
        ...(await server.simulateTransaction(tx, resources, mode)), minResourceFee: fee.toString(), transactionData: new SorobanDataBuilder().setResourceFee(fee),
      })) as unknown as RpcPort["simulateTransaction"] };
    } };
    const who = person();
    const sent = chain.sent.length;
    const call: Invocation = { contract: vault, fn, args: [address(who.member)], sub: [] };
    const outcome = await createSponsor({ client: dear, store: createExecutionStore(db.pool), signer: sponsorSigner, poll: { attempts: 2, intervalMs: 1 }, policy: { allow: [{ contract: vault, fn }], ...callPolicy(fn, limits) } })
      .sponsor({ sessionId: who.accountId, accountId: who.accountId, requestKey: randomUUID(), contract: vault, fn, args: call.args, auth: [presigned(who.member, call)] })
      .then((r) => ({ state: r.state, refused: null }), (error: unknown) => ({ state: null, refused: publicError(sponsorRefusal(error)) }));
    return { ...outcome, sent: chain.sent.length - sent, used: (await readUsage(db.pool, "ACCOUNT", `exit:${who.accountId}`)).operations };
  }

  it("hold every exit to the ordinary ceiling unless it is raised, and refuse above it by name with nothing sent or charged", async () => {
    await rows();
    const heavy = ["unwind_for_exit", "redeem_in_kind"];
    const raised = { ...DEFAULT_LIMITS, heavyExitMaxFeeStroops: 10_000_000n };
    for (const fn of EXITS) expect([fn, callPolicy(fn, DEFAULT_LIMITS).maxFeeStroops]).toEqual([fn, 5_000_000n]);
    for (const fn of EXITS) expect([fn, callPolicy(fn, raised).maxFeeStroops]).toEqual([fn, heavy.includes(fn) ? 10_000_000n : 5_000_000n]);
    for (const fn of heavy) {
      expect(await costing(fn, DEFAULT_LIMITS, 6_000_000n)).toEqual({ state: null, refused: { code: "FEE_CEILING_EXCEEDED", field: "FEE_CAP_EXCEEDED" }, sent: 0, used: 0 });
      expect(await costing(fn, raised, 6_000_000n)).toMatchObject({ state: "CONFIRMED", sent: 1, used: 1 });
    }
  }, 60_000);

  it("let only proposing and activating bid past the ordinary ceiling, up to their own, with nothing sent above either", async () => {
    await rows();
    const refused = { state: null, refused: { code: "FEE_CEILING_EXCEEDED", field: "FEE_CAP_EXCEEDED" }, sent: 0 };
    expect(await costing("approve", DEFAULT_LIMITS, 6_000_000n)).toMatchObject(refused);
    for (const fn of ["propose", "activate"]) {
      expect([fn, await costing(fn, DEFAULT_LIMITS, 6_000_000n)]).toMatchObject([fn, { state: "CONFIRMED", sent: 1 }]);
      expect([fn, await costing(fn, DEFAULT_LIMITS, 11_000_000n)]).toMatchObject([fn, refused]);
    }
  }, 60_000);
});

describe("a withdrawal the sponsor does not pay for", () => {
  it("is signed with the member's passkey and sent by another account, using no sponsor quota", async () => {
    const who = await exiter("eve");
    const feePayer = Keypair.random();
    const used = await db.pool.query("SELECT sum(operations)::int AS n FROM sponsor_usage");
    const prepared = await prepareExit(chain.client(), { account: who.account, vault: who.vault, fn: "request_redeem", values: ["5", "1"], feePayer: feePayer.publicKey() });
    expect(prepared.credentialId).toBe(who.member.passkey);
    const assertion = who.member.device.get(who.member.passkey, prepared.challenge);
    const done = await submitExit(chain.client(), prepared, assertion, feePayer, ORIGIN, { intervalMs: 1 });
    expect(done.status).toBe("SUCCESS");
    expect(chain.included.has(done.hash)).toBe(true);
    expect(chain.group(who.vault).vault.locked.get(who.account)).toBe(5n);
    expect((await db.pool.query("SELECT sum(operations)::int AS n FROM sponsor_usage")).rows).toEqual(used.rows);
    expect(Address.fromString(who.account).toString()).toBe(prepared.account);
  }, 60_000);
});

/** FIXTURE chain ports, real Postgres: the funding worker's own key sends `recover`, so no sponsor quota is involved. */
describe("returning money from a deposit receiver", () => {
  let funds: Awaited<ReturnType<typeof database>>;
  beforeAll(async () => { funds = await database(); }, 60_000);
  afterAll(async () => { await funds.drop(); }, 60_000);

  async function expired() {
    const chain = new Fixture();
    const { funding, intent } = await readyDeposit(funds, chain, "REFERENCED");
    chain.now = intent.expiresAt + 1;
    const sends = () => chain.executed.filter((a) => a.fn === "recover").length;
    const arrive = async (by = funding) => {
      chain.balances.set(intent.receiver!, 5n);
      await by.recover(intent.id);
      return chain.balances.get(intent.receiver!);
    };
    return { chain, funding, intent, sends, arrive };
  }

  it("sends eight times for one deposit, then says so once and leaves the money at the receiver until the limit is raised", async () => {
    const { chain, funding, intent, sends, arrive } = await expired();
    const seen: string[] = [];
    const logged = createFunding(funds.pool, chain.ports(), { log: (line) => seen.push(line) });
    for (let i = 0; i < 8; i++) expect(await arrive(logged)).toBe(0n);
    expect((await funding.store.get(intent.id)).progress.recoveryStuckAt).toBeUndefined();
    expect(await arrive(logged)).toBe(5n);
    await logged.recover(intent.id);
    expect(sends()).toBe(8);
    const stuck = (await funding.store.get(intent.id)).progress;
    expect([stuck.recoverAttempt, stuck.recoverSpent, typeof stuck.recoveryStuckAt]).toEqual([8, 8, "number"]);
    expect(seen).toEqual(["funding-recovery attention=send-limit route=REFERENCED sends=8"]);
    const port = createFundingPort({ pool: funds.pool, funding, contracts: async () => { throw new Error("FIXTURE"); }, quote: async () => { throw new Error("FIXTURE"); } });
    expect(await port.status(intent.userId, intent.id)).toMatchObject({ recoveryNeedsAttention: true });
    // What an operator can do (FUNDING_LIMITS); anyone may also call `recover` on the receiver with their own fee account.
    expect(await arrive(createFunding(funds.pool, chain.ports(), { recoveries: 9 }))).toBe(0n);
    expect((await funding.store.get(intent.id)).progress.recoveryStuckAt).toBeUndefined();
  }, 60_000);

  /** Every send ends as `result`; the clock is the fixture's. */
  const failing = (chain: Fixture, result: { state: "REJECTED" | "FAILED"; denialCode?: string }) => {
    const ports = chain.ports();
    const keys: string[] = [];
    const funding = createFunding(funds.pool, { ...ports, stellar: { ...ports.stellar, execute: async (a) => { keys.push(a.actionKey); return { ...result, txHash: null }; } } }, { log: () => {} });
    return { funding, keys };
  };

  for (const result of [{ state: "REJECTED" }, { state: "FAILED", denialCode: "EXPIRED_NOT_INCLUDED" }, { state: "FAILED", denialCode: "NEVER_SENT" }] as const) {
    it(`does not count a send proven never included (${"denialCode" in result ? result.denialCode : result.state}), and waits longer between tries`, async () => {
      const { chain, funding, intent } = await expired();
      const broke = failing(chain, result);
      chain.balances.set(intent.receiver!, 5n);
      for (const wait of [0, 60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]) {
        // One second early does nothing.
        if (wait) { chain.now += wait - 1; await broke.funding.recover(intent.id); }
        const before = broke.keys.length;
        chain.now += wait ? 1 : 0;
        await broke.funding.recover(intent.id);
        expect([wait, broke.keys.length - before]).toEqual([wait, 1]);
      }
      expect(new Set(broke.keys).size).toBe(10);
      const after = (await funding.store.get(intent.id)).progress;
      expect([after.recoverSpent, after.recoveryStuckAt]).toEqual([0, undefined]);
      chain.now += 3600;
      await funding.recover(intent.id);
      expect(chain.balances.get(intent.receiver!)).toBe(0n);
    }, 60_000);
  }

  it("counts a send that was included and failed, so eight of those use up the limit", async () => {
    const { chain, funding, intent } = await expired();
    const broke = failing(chain, { state: "FAILED", denialCode: "TX_FAILED" });
    chain.balances.set(intent.receiver!, 5n);
    for (let i = 0; i < 12; i++) { await broke.funding.recover(intent.id); chain.now += 3600; }
    expect(broke.keys).toHaveLength(8);
    expect((await funding.store.get(intent.id)).progress.recoveryStuckAt).toBeTypeOf("number");
    await funding.recover(intent.id);
    expect(chain.balances.get(intent.receiver!)).toBe(5n);
  }, 60_000);
});

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** `serve` with every rate limit given, not only the address's. */
async function limited(rateLimits: NonNullable<Parameters<typeof buildServer>[0]["rateLimits"]>, client = chain.client()) {
  const { ports, deployment } = composePorts({ pool: db.pool, client, publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll: { attempts: 2, intervalMs: 1 }, groups: { agent } });
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports, ...(deployment ? { deployment } : {}),
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" }, rateLimits, registrationsPerIpPerDay: 1_000_000,
  });
  apps.push(app);
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}
const until429 = async (send: () => Promise<{ status: number }>) => {
  let status = 0;
  for (let i = 0; i < 200 && status !== 429; i++) status = (await send()).status;
  expect(status).toBe(429);
};

/** The vault fixture's client, noting which account pays for each transaction sent. */
function paying(sources: string[]): ChainClient {
  const inner = chain.client();
  return { ...inner, rpc: async () => {
    const server = await inner.rpc();
    return { ...server, sendTransaction: (async (tx: Parameters<typeof server.sendTransaction>[0]) => {
      sources.push((TransactionBuilder.fromXdr(tx.toXdr(), inner.network.passphrase) as unknown as { source: string }).source);
      return server.sendTransaction(tx);
    }) as RpcPort["sendTransaction"] };
  } };
}

describe("the counts on the way out", () => {
  const address = { capacity: 30, refillPerSecond: 0.001 };

  it("are not used up by requests without a session, and include the reads on the way", async () => {
    const who = await exiter("gil");
    const http = await serve(DEFAULT_LIMITS, address);
    await until429(() => http(null, "GET", `/v1/groups/${who.groupId}/redemptions`));
    await until429(() => http(null, "GET", "/v1/capabilities"));
    for (const path of ["/v1/auth/session", "/v1/groups", `/v1/groups/${who.groupId}`, "/v1/account", "/v1/account/passkeys"]) {
      expect([path, (await http(who.member.cookie, "GET", path)).status]).toEqual([path, 200]);
    }
    const done = await redeem(http, who);
    expect((await http(who.member.cookie, "GET", `/v1/executions/${done.body.executionId}`)).status).toBe(200);
  }, 60_000);

  it("leave out a signature that is not part of leaving, whatever route it comes by", async () => {
    const who = await exiter("hal");
    const http = await limited({ ip: { capacity: 1e6, refillPerSecond: 1e6 }, account: { capacity: 3, refillPerSecond: 0.001 }, session: { capacity: 3, refillPerSecond: 0.001 } });
    const prepare = async () => (await http(who.member.cookie, "POST", `/v1/vaults/${who.groupId}/redeem`, { shares: "5", minOutAtoms: "1", deadlineSeconds: 3600 })).body;
    const [exit, ordinary] = [await prepare(), await prepare()];
    // The row now says it is a deposit: only the kind the server stored may decide how its signature is counted.
    await db.pool.query("UPDATE operations SET kind = 'DEPOSIT' WHERE id = $1", [ordinary.operationId]);
    await until429(() => http(who.member.cookie, "POST", `/v1/groups/${who.groupId}/messages`, { text: "hello" }));
    const submit = (op: { operationId: string; credentialId: string; signingPayload: string }) =>
      http(who.member.cookie, "POST", `/v1/operations/${op.operationId}/signature`, who.member.device.get(op.credentialId, op.signingPayload));
    expect((await submit(ordinary)).status).toBe(429);
    expect((await submit(exit)).status).toBe(200);
  }, 60_000);

  it("bound what unknown session cookies from one address can make the database look up", async () => {
    const who = await exiter("ida");
    const http = await serve(DEFAULT_LIMITS, address);
    // Seen working before the flood.
    expect((await http(who.member.cookie, "GET", "/v1/auth/session")).status).toBe(200);
    const seen: number[] = [];
    for (let i = 0; i < 80; i++) seen.push((await http(`sync_session=${randomUUID()}${randomUUID()}`, "GET", "/v1/auth/session")).status);
    expect(seen.filter((s) => s === 401).length).toBeLessThanOrEqual(30);
    expect(seen.at(-1)).toBe(429);
    expect((await redeem(http, who)).body.transaction?.finality).toBe("CONFIRMED");
  }, 60_000);
});

describe("a sponsor balance that is slow or cannot be read", () => {
  /** The balance read is answered by `read`; everything else is the vault fixture. */
  function reading(read: () => Promise<bigint>): ChainClient {
    const inner = chain.client();
    return { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server, simulateTransaction: (async (tx: Parameters<typeof server.simulateTransaction>[0], resources: undefined, mode: "record") => {
        const fn = (tx.operations[0] as unknown as { func: { type: string; invokeContract: { functionName: { toString(): string } } } }).func;
        if (fn.type !== "hostFunctionTypeInvokeContract" || fn.invokeContract.functionName.toString() !== "balance") return server.simulateTransaction(tx, resources, mode);
        const atoms = await read();
        return { _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], minResourceFee: "0", transactionData: new SorobanDataBuilder(), result: { auth: [], retval: nativeToScVal(atoms, { type: "i128" }) } };
      }) as RpcPort["simulateTransaction"] };
    } };
  }

  it("refuses ordinary calls within seconds and holds no exit up behind them", async () => {
    const who = await exiter("jan");
    const http = await serve(DEFAULT_LIMITS);
    const newcomers = [] as Member[];
    for (let i = 0; i < 4; i++) newcomers.push(await signUp(http, `jan ${i}`));
    const hung = await serve(DEFAULT_LIMITS, generous, reading(() => new Promise<bigint>(() => {})));
    const late = sleep(15_000).then(() => "STILL WAITING" as const);
    const ordinary = newcomers.map((n) => Promise.race([hung(n.cookie, "POST", "/v1/account/deployment", {}), late]));
    await sleep(100);
    const started = Date.now();
    expect((await redeem(hung, who)).body.transaction?.finality).toBe("CONFIRMED");
    expect(Date.now() - started).toBeLessThan(2500);
    for (const reply of await Promise.all(ordinary)) expect(reply).toMatchObject({ status: 503, body: { error: { code: "SPONSOR_LOW" } } });
  }, 60_000);

  it("remembers a refusing answer for a few seconds, and never a good one", async () => {
    let reads = 0;
    let balance: bigint | null = null;
    const http = await serve(DEFAULT_LIMITS, generous, reading(async () => {
      reads++;
      if (balance === null) throw new Error("FIXTURE node error");
      return balance;
    }));
    const deploy = async () => (await http((await signUp(http, `kay ${randomUUID()}`)).cookie, "POST", "/v1/account/deployment", {}));
    const sent = chain.sent.length;
    expect((await deploy()).body.error).toMatchObject({ field: "SPONSOR_BALANCE_UNKNOWN" });
    const after = reads;
    balance = 100_000_000_000n;
    expect((await deploy()).body.error).toMatchObject({ field: "SPONSOR_BALANCE_UNKNOWN" });
    expect([reads, chain.sent.length]).toEqual([after, sent]);
    await sleep(5_500);
    expect((await deploy()).status).toBe(200);
    // A good answer is not kept: the next call reads again and is stopped by what it finds.
    balance = DEFAULT_LIMITS.reserveFloorStroops;
    expect((await deploy()).body.error).toMatchObject({ field: "SPONSOR_BALANCE_LOW" });
    expect(chain.sent.length).toBe(sent + 1);
  }, 60_000);
});

describe("a repayment", () => {
  it("obeys the floor and is paid by the main account while ordinary sponsorship has room, else by the exit account from the member's exit share", async () => {
    const key = Keypair.random();
    const who = await exiter("lee");
    const sources: string[] = [];
    const state = chain.group(who.vault).vault;
    const repay = async (limits: typeof DEFAULT_LIMITS) => {
      await db.pool.query("DELETE FROM sponsor_usage");
      sources.length = 0;
      state.debt = 1n;
      const http = await serve(limits, generous, paying(sources), keypairEnvelopeSigner(key));
      const done = await signed(http, who, `/v1/vaults/${who.groupId}/repayment`, { pool: fixtureContract("repay-pool"), amountAtoms: "1", fromWallet: false });
      expect(done.body.transaction?.finality, JSON.stringify(done.body)).toBe("CONFIRMED");
      return [sources[0], (await readUsage(db.pool, "GLOBAL", "global")).operations, (await readUsage(db.pool, "GLOBAL", "exit")).operations];
    };
    expect(await repay(DEFAULT_LIMITS)).toEqual([sponsorSigner.publicKey, 1, 0]);
    expect(await repay(SPENT)).toEqual([key.publicKey(), 0, 1]);
    chain.xlmStroops = DEFAULT_LIMITS.reserveFloorStroops;
    try {
      expect(await repay(DEFAULT_LIMITS)).toEqual([key.publicKey(), 0, 1]);
    } finally {
      chain.xlmStroops = 100_000_000_000n;
    }
  }, 60_000);
});

describe("a session just issued", () => {
  it("is not shut out by cookies that sign nobody in, sent from the same address", async () => {
    const who = await exiter("oda");
    const http = await serve(DEFAULT_LIMITS, { capacity: 30, refillPerSecond: 0.001 });
    const signedIn = await http(null, "POST", "/v1/auth/verify", await signInRequest(http, who.member.device, who.member.passkey));
    const fresh = { ...who, member: { ...who.member, cookie: signedIn.cookie! } };
    const newcomer = await signUp(http, "oda new");
    await until429(() => http(`sync_session=${randomUUID()}${randomUUID()}`, "GET", "/v1/auth/session"));
    for (const cookie of [fresh.member.cookie, newcomer.cookie]) {
      for (const path of ["/v1/auth/session", "/v1/groups"]) expect([path, (await http(cookie, "GET", path)).status]).toEqual([path, 200]);
    }
    expect((await redeem(http, fresh)).body.transaction?.finality).toBe("CONFIRMED");
    // A cookie this process has not seen work is still held behind the flood: the gap a restart leaves.
    expect((await http(who.member.cookie, "GET", "/v1/auth/session")).status).toBe(429);
  }, 60_000);
});

describe("replacing a lost passkey once the member's own safety share or the safety pool is used up", () => {
  const today = "(now() AT TIME ZONE 'UTC')::date";
  const used = (kind: string, id: string, operations: number) =>
    db.pool.query(`INSERT INTO sponsor_usage (scope_kind, scope_id, day, fee_stroops, operations) VALUES ($1, $2, ${today}, 0, $3)
      ON CONFLICT (scope_kind, scope_id, day) DO UPDATE SET operations = $3`, [kind, id, operations]);

  /** A member with a recovery passkey on chain who has lost the owner one, and the replacement's rule ready to sign. */
  async function lost(name: string) {
    await db.pool.query("DELETE FROM sponsor_usage");
    const who = await exiter(name);
    const http = await serve(DEFAULT_LIMITS);
    const recovery = await addPasskey(http, who.member, "RECOVERY");
    const add = await http(who.member.cookie, "POST", "/v1/account/recovery", { signerCredentialId: who.member.passkey, addCredentialId: recovery });
    await http(who.member.cookie, "POST", `/v1/account/operations/${add.body.operationId}/signature`, who.member.device.get(add.body.credentialId, add.body.signingPayload));
    await db.pool.query("DELETE FROM sponsor_usage");
    const replacement = await addPasskey(http, who.member, "OWNER", who.member.device, { device: who.member.device, passkey: recovery });
    const replace = async () => {
      const spent = await serve(SPENT);
      const rotation = await spent(who.member.cookie, "POST", "/v1/account/rotation", { signerCredentialId: recovery, oldCredentialId: who.member.passkey, replacementCredentialId: replacement });
      const op = rotation.body.operation;
      return spent(who.member.cookie, "POST", `/v1/account/operations/${op.operationId}/signature`, who.member.device.get(recovery, op.signingPayload));
    };
    /** This member's own safety call, under the API's policy for it. */
    const safetyCall = async (fn: string) => {
      const vault = fixtureContract("safety-vault");
      const signer = Keypair.random().publicKey();
      const call: Invocation = { contract: vault, fn, args: [address(signer)], sub: [] };
      return createSponsor({ client: new LocalChain().client(), store: createExecutionStore(db.pool), signer: sponsorSigner, poll: { attempts: 2, intervalMs: 1 }, policy: { allow: [{ contract: vault, fn }], ...callPolicy(fn, DEFAULT_LIMITS) } })
        .sponsor({ sessionId: randomUUID(), accountId: who.member.userId, requestKey: randomUUID(), contract: vault, fn, args: call.args, auth: [presigned(signer, call)] })
        .then((r) => r.state, (error: { code?: string }) => error.code ?? "UNCODED");
    };
    return { who, replace, safetyCall };
  }

  it("draws on the shared safety pool", async () => {
    for (const [name, kind, id, operations] of [["pia", "ACCOUNT", "own", 4], ["qui", "GLOBAL", "safety", DEFAULT_LIMITS.safety.global.maxOperations]] as const) {
      const t = await lost(name);
      await used(kind, id === "own" ? `safety:${t.who.member.userId}` : id, operations);
      const done = await t.replace();
      expect(done.body.transaction?.finality, `${name} ${JSON.stringify(done.body)}`).toBe("CONFIRMED");
      expect((await readUsage(db.pool, "GLOBAL", "safety-shared")).operations).toBe(1);
    }
  }, 90_000);

  it("leaves a member's pause and revocation their room in the shared pool", async () => {
    const t = await lost("rex");
    const own = `safety:${t.who.member.userId}`;
    const shared = `safety-shared:${t.who.member.userId}`;
    await used("ACCOUNT", own, 4);
    // All of the shared part a passkey may have; two of the six are kept back.
    await used("ACCOUNT", shared, 4);
    expect((await t.replace()).body.error).toMatchObject({ code: "QUOTA_EXCEEDED" });
    for (const fn of ["pause", "revoke_agent"]) expect([fn, await t.safetyCall(fn)]).toEqual([fn, "CONFIRMED"]);
  }, 90_000);

  it("leaves half the shared pool to safety calls across all members", async () => {
    const t = await lost("sol");
    await used("ACCOUNT", `safety:${t.who.member.userId}`, 4);
    await used("GLOBAL", "safety-shared", DEFAULT_LIMITS.safetyShared.global.maxOperations / 2);
    expect((await t.replace()).body.error).toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(await t.safetyCall("pause")).toBe("CONFIRMED");
  }, 90_000);
});

describe("the second sponsor key", () => {
  it("is refused when it is the first one", () => {
    expect(() => composePorts({ pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, exitSponsor: sponsorSigner })).toThrow("ENV_INVALID");
  });

  it("can be switched on and off while an exit is in flight", async () => {
    const key = keypairEnvelopeSigner(Keypair.random());
    const [first, second] = [await exiter("mae"), await exiter("ned")];
    const sources: string[] = [];
    const one = await serve(DEFAULT_LIMITS, generous, paying(sources));
    const two = await serve(DEFAULT_LIMITS, generous, paying(sources), key);
    const lost = async (http: Http, who: Exiter) => {
      chain.send = "DROP";
      try {
        expect((await redeem(http, who)).body.transaction?.finality).toBe("UNKNOWN");
      } finally {
        chain.send = "ACCEPT";
      }
    };
    // On: what the first key has in flight holds only its own sequence.
    await lost(one, first);
    sources.length = 0;
    expect((await redeem(two, second)).body.transaction?.finality).toBe("CONFIRMED");
    expect(sources).toEqual([key.publicKey]);
    // Off, with the second key's own send unanswered: exits go back to the first key, once its own send can no longer land.
    await lost(two, second);
    chain.offsetSeconds += 200;
    try {
      const off = await serve(DEFAULT_LIMITS, generous, paying(sources));
      sources.length = 0;
      expect((await redeem(off, first)).body.transaction?.finality).toBe("CONFIRMED");
      expect(sources).toEqual([sponsorSigner.publicKey]);
    } finally {
      chain.offsetSeconds -= 200;
    }
    // Neither unanswered send was repeated or claimed: both rows are still unresolved, for the lookup by hash.
    const open = await db.pool.query("SELECT expected->>'source' AS source FROM executions WHERE state = 'UNKNOWN' AND expected->>'source' IN ($1, $2)", [sponsorSigner.publicKey, key.publicKey]);
    expect(open.rows.map((r) => r.source).sort()).toEqual([key.publicKey, sponsorSigner.publicKey].sort());
  }, 90_000);
});

describe("receiver recovery that did not work the first time", () => {
  let funds: Awaited<ReturnType<typeof database>>;
  beforeAll(async () => { funds = await database(); }, 60_000);
  afterAll(async () => { await funds.drop(); }, 60_000);

  async function expired() {
    const chain = new Fixture();
    const { funding, intent } = await readyDeposit(funds, chain, "REFERENCED");
    chain.now = intent.expiresAt + 1;
    chain.balances.set(intent.receiver!, 5n);
    const ports = chain.ports();
    const keys: string[] = [];
    const answer = { state: "FAILED" as "FAILED" | "REJECTED" | null, denialCode: "EXPIRED_UNSENT" };
    const seen: string[] = [];
    /** A new process each time: nothing is carried but what the database holds. */
    const worker = () => createFunding(funds.pool, { ...ports, stellar: { ...ports.stellar, execute: async (a) => {
      keys.push(a.actionKey);
      return answer.state ? { state: answer.state, denialCode: answer.denialCode, txHash: null } : ports.stellar.execute(a);
    } } }, { log: (line) => seen.push(line) });
    const attention = async () => (await createFundingPort({ pool: funds.pool, funding: worker(), contracts: async () => { throw new Error("FIXTURE"); }, quote: async () => { throw new Error("FIXTURE"); } })
      .status(intent.userId, intent.id))?.recoveryNeedsAttention;
    return { chain, funding, intent, keys, answer, seen, worker, attention, left: () => chain.balances.get(intent.receiver!) };
  }

  it("is tried again, after its wait, by a worker that only has the database", async () => {
    const t = await expired();
    await t.worker().recover(t.intent.id);
    t.answer.state = null;
    t.chain.now += 30;
    await t.worker().retryRecoveries();
    expect([t.keys.length, t.left()]).toEqual([1, 5n]);
    t.chain.now += 31;
    await t.worker().retryRecoveries();
    expect([t.keys.length, t.left()]).toEqual([2, 0n]);
    t.chain.now += 7200;
    await t.worker().retryRecoveries();
    expect(t.keys.length).toBe(2);
  }, 60_000);

  it("is flagged after repeated refusals, slows to a try a day at a limit, and clears once the receiver is empty", async () => {
    const t = await expired();
    t.answer.state = "REJECTED";
    await t.worker().recover(t.intent.id);
    expect(await t.attention()).toBeUndefined();
    for (let i = 0; i < 100; i++) {
      t.chain.now += 3600;
      await t.worker().retryRecoveries();
    }
    // 48 tries, the last about two days in; after that one a day over the remaining hours.
    expect(new Set(t.keys).size).toBe(t.keys.length);
    expect(t.keys.length).toBeGreaterThanOrEqual(48);
    expect(t.keys.length).toBeLessThanOrEqual(51);
    expect(await t.attention()).toBe(true);
    expect(t.seen).toEqual(["funding-recovery attention=refused route=REFERENCED tries=5"]);
    // Somebody else calls `recover` on the receiver with their own fee account.
    t.chain.balances.set(t.intent.receiver!, 0n);
    expect(await t.attention()).toBeUndefined();
    t.chain.now += 3600;
    await t.worker().retryRecoveries();
    const after = (await t.funding.store.get(t.intent.id)).progress;
    expect([after.recoverDueAt, after.recoverFailures ?? 0]).toEqual([undefined, 0]);
  }, 60_000);

  it("clears the send-limit flag once someone else has emptied the receiver", async () => {
    const chain = new Fixture();
    const { intent } = await readyDeposit(funds, chain, "REFERENCED");
    chain.now = intent.expiresAt + 1;
    const one = createFunding(funds.pool, chain.ports(), { recoveries: 1, log: () => {} });
    for (let i = 0; i < 2; i++) {
      chain.balances.set(intent.receiver!, 5n);
      await one.recover(intent.id);
    }
    expect((await one.store.get(intent.id)).progress.recoveryStuckAt).toBeTypeOf("number");
    chain.balances.set(intent.receiver!, 0n);
    const port = createFundingPort({ pool: funds.pool, funding: one, contracts: async () => { throw new Error("FIXTURE"); }, quote: async () => { throw new Error("FIXTURE"); } });
    expect((await port.status(intent.userId, intent.id))?.recoveryNeedsAttention).toBeUndefined();
    chain.now += 3600;
    await one.retryRecoveries();
    expect((await one.store.get(intent.id)).progress.recoveryStuckAt).toBeUndefined();
  }, 60_000);
});

describe("receiver recovery whose sends keep being refused", () => {
  let funds: Awaited<ReturnType<typeof database>>;
  beforeAll(async () => { funds = await database(); }, 60_000);
  afterAll(async () => { await funds.drop(); }, 60_000);

  async function expired() {
    const chain = new Fixture();
    const { intent } = await readyDeposit(funds, chain, "REFERENCED");
    chain.now = intent.expiresAt + 1;
    chain.balances.set(intent.receiver!, 5n);
    return { chain, intent, ports: chain.ports() };
  }

  it("is tried once a day after the limit, stays flagged, and returns the money once the cause is gone", async () => {
    const { chain, intent, ports } = await expired();
    let broken = true;
    let tries = 0;
    const funding = createFunding(funds.pool, { ...ports, stellar: { ...ports.stellar, execute: async (a) => { tries++; return broken ? { state: "REJECTED" as const, txHash: null } : ports.stellar.execute(a); } } }, { log: () => {} });
    const hours = async (n: number) => {
      for (let i = 0; i < n; i++) {
        chain.now += 3600;
        await funding.retryRecoveries();
      }
    };
    await funding.recover(intent.id);
    await hours(100);
    const before = tries;
    await hours(72);
    expect(tries - before).toBe(3);
    expect(await funding.needsAttention(await funding.store.get(intent.id))).toBe(true);
    broken = false;
    await hours(24);
    expect(chain.balances.get(intent.receiver!)).toBe(0n);
    expect(await funding.needsAttention(await funding.store.get(intent.id))).toBe(false);
  }, 90_000);

  it("stops starting new sends once a pass has used its time, and takes up the rest on the next", async () => {
    const made = [] as Awaited<ReturnType<typeof expired>>[];
    for (let i = 0; i < 6; i++) made.push(await expired());
    let tries = 0;
    const slow = made.map((t) => createFunding(funds.pool, { ...t.ports, stellar: { ...t.ports.stellar, execute: async () => ({ state: "REJECTED" as const, txHash: null }) } }, { log: () => {} }));
    for (const [i, t] of made.entries()) await slow[i]!.recover(t.intent.id);
    const { chain, ports } = made[0]!;
    const balances = new Map(made.flatMap((t) => [...t.chain.balances]));
    const all = createFunding(funds.pool, { ...ports, now: () => chain.now + 7200, stellar: { ...ports.stellar,
      balance: async (_asset, holder) => balances.get(holder) ?? 0n,
      execute: async () => { tries++; await sleep(150); return { state: "REJECTED" as const, txHash: null }; },
    } }, { log: () => {}, recoveryPassMs: 100 });
    await all.retryRecoveries();
    expect(tries).toBe(1);
    await all.retryRecoveries();
    expect(tries).toBe(2);
  }, 90_000);

  it("leaves what a batch of transfers had no time for due, for the retries to take up", async () => {
    const chain = new Fixture();
    const waiting: string[] = [];
    const events = [];
    let asset = "";
    for (let i = 0; i < 3; i++) {
      const { intent } = await readyDeposit(funds, chain, "REFERENCED");
      waiting.push(intent.id);
      asset = intent.asset;
      events.push(transferred(intent.asset, `${i}c`.repeat(32), intent.member, intent.receiver!, 5n, intent.muxId));
      chain.balances.set(intent.receiver!, 5n);
    }
    chain.now += 86_400 * 30;
    let tries = 0;
    const ports = chain.ports();
    const funding = createFunding(funds.pool, { ...ports, stellar: { ...ports.stellar, execute: async () => { tries++; await sleep(150); return { state: "REJECTED" as const, txHash: null }; } } }, { log: () => {}, recoveryPassMs: 100 });
    await funding.observeTransfers(asset, events);
    expect(tries).toBe(1);
    chain.now += 1;
    await funding.retryRecoveries();
    await funding.retryRecoveries();
    expect(tries).toBe(3);
  }, 90_000);

  it("costs the sponsor nothing: the funding worker's key would pay, and a refused one is never sent", async () => {
    const { chain, intent, ports } = await expired();
    const local = new LocalChain();
    const inner = local.client();
    const refusing: ChainClient = { ...inner, rpc: async () => ({
      ...(await inner.rpc()),
      simulateTransaction: async () => ({ _parsed: true, id: "FIXTURE", latestLedger: 1000, events: [], error: "HostError: FIXTURE refusal" }),
    } as unknown as RpcPort) };
    const worker = keypairEnvelopeSigner(Keypair.random());
    const real = createStellarPort({ client: refusing, pipeline: createPipeline({ client: refusing, store: createExecutionStore(funds.pool), envelopeSigner: worker }), source: worker.publicKey, maxFeeStroops: 10_000_000n, db: funds.pool });
    const funding = createFunding(funds.pool, { ...ports, stellar: { ...ports.stellar, execute: real.execute } }, { log: () => {} });
    await funding.recover(intent.id);
    chain.now += 3600;
    await funding.retryRecoveries();
    const rows = await funds.pool.query<{ state: string }>("SELECT state FROM executions WHERE action_key LIKE $1", [`receiver-recover:${intent.id}:%`]);
    expect(rows.rows.map((r) => r.state)).toEqual(["REJECTED", "REJECTED"]);
    expect(local.sent).toEqual([]);
    expect((await funds.pool.query("SELECT 1 FROM sponsor_usage")).rowCount).toBe(0);
  }, 60_000);
});
