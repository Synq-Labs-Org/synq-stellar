/**
 * Private members through the real server, services and database. LOCAL_UNIT: the chain is a fixture that runs no
 * contract code, the passkeys are the software authenticator and the private relayer is a stand-in for the real sender.
 * So this shows what the server builds, accepts and refuses. The last test sends through the real sender; that a hash is
 * saved before it is sent is private.integration.test.ts's to show.
 */
import { createHash, randomUUID } from "node:crypto";
import { authorizeEntry, xdr as sdkXdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { keypairEnvelopeSigner } from "../../../packages/chain-stellar/src/index.ts";
import { PINNED_POOL_CODE } from "../../../packages/asset-groups/src/index.ts";
import { sep53Hash } from "../../../packages/identity/src/index.ts";
import { Address, Asset, Keypair, nativeToScVal, SorobanDataBuilder, xdr } from "../../../packages/identity/test/sdk.ts";
import { TESTNET_PASSPHRASE } from "../../../packages/domain/src/index.ts";
import { assetHoldersSchema, assetGroupSchema, privateCallSchema, privateMemberMessage, type ExitCheck } from "../../../packages/schemas/src/index.ts";
import { joinGroupAsContact } from "../../../scripts/lib/join-group.ts";
import { fixtureContract } from "../../../tests/integration/identity-api/local-chain.ts";
import { httpClient, ORIGIN, signUp, sponsorSigner, type Member } from "../../../tests/integration/identity-api/support.ts";
import { createDatabase } from "../../../tests/integration/tenancy/database.ts";
import { checkClosing } from "../src/closing/check.ts";
import { composePorts, DEFAULT_LIMITS } from "../src/compose.ts";
import type { MarketReader } from "../src/market.ts";
import type { MemberRelayer, Relayed } from "../src/private-member.ts";
import type { RelayerSettings } from "../src/private/config.ts";
import { buildServer } from "../src/server.ts";
import { AssetChain, PINS, reviewedAs } from "./asset-groups-chain.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const POOL = fixtureContract("private-member-pool");
const UNIT = 10_000_000n;
const poll = { attempts: 2, intervalMs: 1 };
const roomy = { maxFeeStroops: 20_000_000n, perSession: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, perAccount: { maxStroops: 10n ** 12n, maxOperations: 10_000 }, global: { maxStroops: 10n ** 13n, maxOperations: 100_000 } };
const LIMITS = {
  ...DEFAULT_LIMITS, reserveFloorStroops: 0n, calls: roomy, safety: roomy, safetyShared: roomy, exit: roomy, exitShared: roomy, deployment: roomy, group: roomy,
};
const oracle = {
  reflector: fixtureContract("reflector"), reflectorHash: "b1".repeat(32), chainlink: fixtureContract("chainlink"), chainlinkHash: "b2".repeat(32),
  feedXlm: "b3".repeat(32), feedUsdc: "b4".repeat(32),
};

/** The fixture ledger also holds the key accounts a test opens. */
class Chain extends AssetChain {
  readonly accounts = new Map<string, bigint>();
  /** It also answers what a rehearsed exit would pay, and reads every token balance as nothing. */
  override client() {
    const inner = super.client();
    return { ...inner, rpc: async () => {
      const server = await inner.rpc();
      return { ...server, simulateTransaction: (async (...args: Parameters<typeof server.simulateTransaction>) => {
        const op = args[0].operations[0] as unknown as { func: xdr.HostFunction };
        const fn = op.func.type === "hostFunctionTypeInvokeContract" ? op.func.invokeContract : null;
        if (fn?.functionName.toString() === "balance" && Address.fromScAddress(fn.contractAddress).toString() !== Asset.native().contractId(TESTNET_PASSPHRASE)) {
          return { _parsed: true, id: "FIXTURE", latestLedger: this.ledger, events: [], minResourceFee: "0",
            transactionData: new SorobanDataBuilder(), result: { auth: [], retval: nativeToScVal(0n, { type: "i128" }) } };
        }
        const found = await server.simulateTransaction(...args);
        if (fn?.functionName.toString() !== "redeem_in_kind" || args[2] !== "record") return found;
        const paid = xdr.ScVal.scvVec([nativeToScVal(0n, { type: "i128" }), fn.args[1]!]);
        return { ...found, result: { ...(found as { result: object }).result, retval: paid } } as typeof found;
      }) as typeof server.simulateTransaction };
    } };
  }
  protected override entry(key: xdr.LedgerKey): unknown {
    if (key.type !== "account") return super.entry(key);
    const found = [...this.accounts].find(([a]) => Keypair.fromPublicKey(a).xdrAccountId().toXdr("base64") === key.account.accountId.toXdr("base64"));
    return found ? { type: "account", account: { balance: found[1], seqNum: 1n, numSubEntries: 0, ext: { type: "v0" }, thresholds: { value: [1, 0, 0, 0] } } } : null;
  }
}
const chain = new Chain();
chain.priceSources.set(oracle.reflector, "reflector").set(oracle.chainlink, "chainlink");
chain.poolCodes.set(POOL, PINNED_POOL_CODE);
const agent = Keypair.random();

const relayKey = Keypair.random();
const sent = new Map<string, Relayed>();
let builds = 0;
/** Answers "no answer yet" for what it sends, as a relayer does while the ledger has not said. */
let slow = false;
const relayer: MemberRelayer = {
  address: relayKey.publicKey(),
  lookup: async (effect) => sent.get(effect) ?? null,
  async send({ effect, admit, build }) {
    const before = sent.get(effect);
    if (before) return before;
    admit();
    const server = await chain.client().rpc();
    const tx = await build({ sequence: 7n, minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 60 });
    builds++;
    tx.sign(relayKey);
    const txHash = Buffer.from(tx.hash()).toString("hex");
    await server.sendTransaction(tx);
    sent.set(effect, { state: slow ? "PENDING" : "CONFIRMED", txHash });
    return sent.get(effect)!;
  },
};

let db: Awaited<ReturnType<typeof createDatabase>>;
const servers: (() => Promise<unknown>)[] = [];
type Http = ReturnType<typeof httpClient>;
let on: Http, off: Http;
let exit: NonNullable<ReturnType<typeof composePorts>["exitCheck"]>;
/** Ana uses her account. Pia and Quin are private members. */
let ana: Member, pia: Member, quin: Member, outsider: Member;
const piaKey = Keypair.random(), quinKey = Keypair.random();
let group: string, mixed: string;

async function server(enabled: boolean, member: MemberRelayer | null = relayer, real: RelayerSettings | null = null) {
  const composed = composePorts({
    pool: db.pool, client: chain.client(), publicOrigin: ORIGIN, sponsor: sponsorSigner, allowEmulator: true, poll, limits: LIMITS,
    exitSponsor: keypairEnvelopeSigner(Keypair.random()), exitCheck: { enabled: true },
    privateMembers: { enabled, ...(member && { relayer: member }) },
    groups: { agent: agent.publicKey(), market: { pools: async () => [{ protocol: "blend", pool: POOL, wasmHash: PINNED_POOL_CODE, asset: "x" }] } as unknown as MarketReader },
    assetGroups: { enabled: true, pins: PINS, pricedDeployment: true, oracle, reviewedPools: reviewedAs(POOL) },
  });
  if (enabled) exit = composed.exitCheck!;
  if (real) await composed.startPrivate!(real);
  const generous = { capacity: 1e6, refillPerSecond: 1e6 };
  const app = await buildServer({
    publicOrigin: ORIGIN, pool: db.pool, logger: false, ports: composed.ports,
    health: { database: async () => "UP", temporal: async () => "UP", rpc: async () => "UP" },
    rateLimits: { ip: generous, anonymous: generous, session: generous, account: generous, sessionReads: generous, accountReads: generous },
  });
  servers.push(async () => { await composed.exitCheck?.stop(); app.server.closeAllConnections(); await app.close(); });
  return httpClient(await app.listen({ host: "127.0.0.1", port: 0 }));
}

const call = (by: Member, method: "GET" | "POST", path: string, body?: unknown, http = on) => http(by.cookie, method, path, body);
async function ok(by: Member, method: "GET" | "POST", path: string, body?: unknown, http = on) {
  const r = await call(by, method, path, body, http);
  expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}
const refused = async (reply: ReturnType<typeof call>, code: string, field?: string) => {
  const r = await reply;
  expect([r.status >= 400, r.body.error?.code], JSON.stringify(r.body)).toEqual([true, code]);
  if (field) expect(JSON.stringify(r.body)).toContain(field);
};
const base = (id = group) => `/v1/groups/${id}/asset-vault`;
/** A passkey member's signature of a prepared operation. */
async function signed(by: Member, path: string, body: unknown = {}) {
  const prepared = await ok(by, "POST", path, body);
  await ok(by, "POST", `/v1/operations/${prepared.operationId}/signature`, by.device.get(by.passkey, prepared.signingPayload));
  return prepared;
}

async function stepUp(by: Member, target: string) {
  const asked = await ok(by, "POST", "/v1/auth/step-up/challenge", { step: { action: "PRIVATE_MEMBER", target } });
  await ok(by, "POST", "/v1/auth/step-up/verify", { challengeId: asked.challengeId, credential: { type: "ASSERTION", ...by.device.get(by.passkey, asked.publicKey.challenge) } });
}
const proof = (by: Member, key: Keypair, address = key.publicKey(), id = group) => ({
  address,
  signature: Buffer.from(key.sign(sep53Hash(privateMemberMessage({ networkId: chain.client().network.networkId, groupId: id, userId: by.userId, address })))).toString("hex"),
});
const setAddress = (by: Member, body: unknown, id = group, http = on) => call(by, "POST", `${base(id)}/private/address`, body, http);

const prepare = async (by: Member, body: unknown, http = on) => privateCallSchema.parse(await ok(by, "POST", `${base()}/private/calls`, body, http));
/** What the client does with its one-time key. */
async function signEntry(entry: string, key: Keypair, latestLedger: number) {
  const parsed = sdkXdr.SorobanAuthorizationEntry.fromXdr(entry, "base64");
  return (await authorizeEntry(parsed, key as never, latestLedger + 60, chain.client().network.passphrase)).toXdr("base64");
}
const relay = (by: Member, operationId: string, entry: string, http = on) => call(by, "POST", `${base()}/private/relay`, { operationId, entry }, http);
async function run(by: Member, key: Keypair, body: unknown, http = on) {
  const prepared = await prepare(by, body, http);
  const entry = await signEntry(prepared.entry, key, prepared.latestLedger);
  const answer = await relay(by, prepared.operationId, entry, http);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(answer.body.state).toBe("CONFIRMED");
  return { prepared, entry, txHash: answer.body.txHash as string };
}
const deposit = (amount: bigint) => ({ action: "deposit", input: { kind: "ONE", asset: "XLM", amountAtoms: String(amount), minSharesAtoms: String(amount), allowPriced: false } });
const leaving = (shares: bigint) => ({ action: "exit", input: { sharesAtoms: String(shares), minUsdcAtoms: "0", minXlmAtoms: "0", forfeit: [] } });
/** The XLM group's vault. The other group made one too. */
let vaultAddress: string;
const vault = () => chain.vaults.get(vaultAddress)!;
const shares = (key: Keypair) => vault().shares.get(key.publicKey()) ?? 0n;

beforeAll(async () => {
  db = await createDatabase();
  on = await server(true);
  off = await server(false);
  [ana, pia, quin, outsider] = await Promise.all(["Ana", "Pia", "Quin", "Olly"].map((n) => signUp(on, n))) as [Member, Member, Member, Member];
  for (const m of [ana, pia, quin]) await ok(m, "POST", "/v1/account/deployment");
  const make = async (name: string) => {
    const id = (await ok(ana, "POST", "/v1/groups", { name })).id as string;
    for (const m of [pia, quin]) await joinGroupAsContact((by: Member, url: string, body?: unknown) => ok(by, "POST", url, body), ana, { actor: m, userId: m.userId }, id);
    return id;
  };
  group = await make("private");
  mixed = await make("both coins");
});
afterAll(async () => {
  for (const close of servers) await close();
  await db?.drop();
});

describe("switched off", () => {
  it("is not found for everybody who is not a private member already", async () => {
    await refused(setAddress(pia, proof(pia, piaKey), group, off), "ROUTE_NOT_FOUND");
    await refused(call(pia, "POST", `${base()}/private/calls`, leaving(1n), off), "ROUTE_NOT_FOUND");
    await refused(call(pia, "POST", `${base()}/private/relay`, { operationId: randomUUID(), entry: "AAAA" }, off), "ROUTE_NOT_FOUND");
  });
});

describe("setting the address", () => {
  it("needs the member's own passkey, for this very address", async () => {
    await refused(setAddress(pia, proof(pia, piaKey)), "CONFIRMATION_REQUIRED");
    await stepUp(pia, `${group}:${Keypair.random().publicKey()}`);
    await refused(setAddress(pia, proof(pia, piaKey)), "CONFIRMATION_REQUIRED");
  });

  it("needs proof that the caller holds its key, and a key account at that", async () => {
    const other = Keypair.random();
    await stepUp(pia, `${group}:${piaKey.publicKey()}`);
    await refused(setAddress(pia, { ...proof(pia, other), address: piaKey.publicKey() }), "SIGNATURE_INVALID");
    const account = (await ok(pia, "GET", "/v1/account")).smartAccount as string;
    await refused(setAddress(pia, { address: account, signature: "ab".repeat(64) }), "REQUEST_INVALID", "address");
  });

  it("is not the relayer's, nor a wallet somebody uses", async () => {
    await stepUp(pia, `${group}:${relayKey.publicKey()}`);
    await refused(setAddress(pia, proof(pia, relayKey)), "REQUEST_INVALID", "address");
    const wallet = Keypair.random();
    await db.pool.query(`INSERT INTO wallet_bindings (id, user_id, network_id, epoch, address, kind, proof_type, proof_hash, status, capabilities, checked_at)
        VALUES ($1,$2,$3,'1',$4,'CLASSIC_G','SEP53_MESSAGE',$5,'VERIFIED','{}',now())`,
      [randomUUID(), ana.userId, chain.client().network.networkId, wallet.publicKey(), createHash("sha256").update("wallet").digest("hex")]);
    await stepUp(pia, `${group}:${wallet.publicKey()}`);
    await refused(setAddress(pia, proof(pia, wallet)), "REQUEST_INVALID", "AddressTaken");
  });

  it("is only for a group that holds XLM and nothing else, and such a group stays so", async () => {
    await ok(ana, "POST", base(mixed), { mode: "MIXED" });
    await stepUp(pia, `${mixed}:${piaKey.publicKey()}`);
    await refused(setAddress(pia, proof(pia, piaKey, piaKey.publicKey(), mixed), mixed), "REQUEST_INVALID", "PrivateMemberXlmOnly");
  });

  it("is set, once, and is nobody else's", async () => {
    await stepUp(pia, `${group}:${piaKey.publicKey()}`);
    expect((await setAddress(pia, proof(pia, piaKey))).body).toEqual({ groupId: group, address: piaKey.publicKey(), newRulesNeeded: false });
    await stepUp(quin, `${group}:${piaKey.publicKey()}`);
    await refused(setAddress(quin, proof(quin, piaKey)), "REQUEST_INVALID", "AddressTaken");
    await stepUp(quin, `${group}:${quinKey.publicKey()}`);
    expect((await setAddress(quin, proof(quin, quinKey))).status).toBe(200);
    for (const mode of ["MIXED", "USDC_ONLY"]) expect((await call(ana, "POST", base(), { mode })).status).toBeGreaterThanOrEqual(400);
  });

  it("makes the group, with the private addresses as founders, for every member to read", async () => {
    let view = await ok(ana, "POST", base(), { mode: "XLM_ONLY" });
    for (let i = 0; i < 4 && view.status !== "READY"; i++) view = await ok(ana, "POST", base(), { mode: "XLM_ONLY" });
    expect(view.status).toBe("READY");
    vaultAddress = view.contracts.find((c: { role: string }) => c.role === "vault").address;
    expect(assetGroupSchema.parse(view).founders).toEqual(expect.arrayContaining([piaKey.publicKey(), quinKey.publicKey()]));
    const list = (await ok(ana, "GET", `/v1/groups/${group}`)).members as { userId: string; smartAccount: string }[];
    expect(list.find((m) => m.userId === pia.userId)!.smartAccount).toBe(piaKey.publicKey());
  });
});

describe("a private member's calls", () => {
  let hash: string;

  it("proposes and approves the rules, built by the server, paid by the relayer and never by Sync", async () => {
    const limit = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
    const terms = { memberIds: [ana.userId, pia.userId, quin.userId], limits: { XLM: limit }, pools: [], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30 };
    const { prepared } = await run(pia, piaKey, { action: "propose", input: terms });
    hash = prepared.consent.rulesHash!;
    expect([prepared.address, prepared.relayer]).toEqual([piaKey.publicKey(), relayKey.publicKey()]);
    for (const [by, key] of [[pia, piaKey], [quin, quinKey]] as const) await run(by, key, { action: "approve", hash });
    expect(chain.calls.slice(-3).map((c) => [c.fn, c.source, c.signers])).toEqual([
      ["propose", relayKey.publicKey(), [piaKey.publicKey()]], ["approve", relayKey.publicKey(), [piaKey.publicKey()]],
      ["approve", relayKey.publicKey(), [quinKey.publicKey()]],
    ]);
  });

  it("keeps the address while an open proposal names it", async () => {
    const next = Keypair.random();
    await stepUp(pia, `${group}:${next.publicKey()}`);
    await refused(setAddress(pia, proof(pia, next)), "REQUEST_INVALID", "InOpenProposal");
    await signed(ana, `${base()}/terms/${hash}/approval`);
    await ok(ana, "POST", `${base()}/terms/${hash}/activation`);
  });

  /** Only the chat membership: what the rules on the ledger name stays. */
  const chat = (who: Member[], status: "ACTIVE" | "LEFT") =>
    db.pool.query("UPDATE memberships SET status = $3 WHERE group_id = $1 AND user_id = ANY($2)", [group, who.map((w) => w.userId), status]);

  it("keeps an address the rules name while nobody else in the chat could propose new ones", async () => {
    const next = Keypair.random();
    await stepUp(pia, `${group}:${next.publicKey()}`);
    await chat([ana, quin], "LEFT");
    await refused(setAddress(pia, proof(pia, next)), "REQUEST_INVALID", "InActiveRules");
    await chat([ana, quin], "ACTIVE");
  });

  it("signs no passkey request", async () => {
    await refused(call(pia, "POST", `${base()}/pause`, {}), "REQUEST_INVALID", "PrivateMember");
    await refused(call(ana, "POST", `${base()}/private/calls`, { action: "pause" }), "REQUEST_INVALID", "NotPrivateMember");
    await refused(call(outsider, "POST", `${base()}/private/calls`, { action: "pause" }), "GROUP_NOT_FOUND");
  });

  it("takes the one-time key's signature of that very call and nothing else", async () => {
    const [one, two] = [await prepare(pia, deposit(10n * UNIT)), await prepare(pia, deposit(20n * UNIT))];
    const sends = chain.sent.length;
    await refused(relay(pia, one.operationId, one.entry), "SIGNATURE_INVALID");
    await refused(relay(pia, one.operationId, await signEntry(one.entry, quinKey, one.latestLedger)), "SIGNATURE_INVALID");
    await refused(relay(pia, one.operationId, await signEntry(two.entry, piaKey, two.latestLedger)), "SIGNATURE_INVALID");
    await refused(relay(quin, one.operationId, await signEntry(one.entry, piaKey, one.latestLedger)), "RESOURCE_NOT_FOUND");
    expect(chain.sent.length).toBe(sends);
    expect(shares(piaKey)).toBe(0n);
  });

  it("deposits once however often it is asked, and looks an unanswered one up before anything else", async () => {
    slow = true;
    const prepared = await prepare(pia, deposit(100n * UNIT));
    const entry = await signEntry(prepared.entry, piaKey, prepared.latestLedger);
    const [first, sends] = [await relay(pia, prepared.operationId, entry), builds];
    expect(first.body.state).toBe("PENDING");
    expect((await relay(pia, prepared.operationId, entry)).body).toEqual(first.body);
    await refused(call(pia, "POST", `${base()}/private/calls`, deposit(1n * UNIT)), "IDEMPOTENCY_OUTCOME_UNKNOWN");
    // The unanswered deposit holds them in the group.
    expect(JSON.stringify(await ok(pia, "GET", `/v1/groups/${group}/leave`))).toContain('"DEPOSIT"');
    for (const [effect, found] of sent) sent.set(effect, { ...found, state: "CONFIRMED" });
    slow = false;
    expect((await relay(pia, prepared.operationId, entry)).body).toEqual({ ...first.body, state: "CONFIRMED" });
    expect([builds, shares(piaKey)]).toEqual([sends, 100n * UNIT]);
    await run(quin, quinKey, deposit(50n * UNIT));
  });

  it("is listed by its own address, with whose it is", async () => {
    const found = assetHoldersSchema.parse(await ok(ana, "GET", `${base()}/holders`));
    expect(found.holders).toEqual(expect.arrayContaining([expect.objectContaining({ address: piaKey.publicKey(), userId: pia.userId, sharesAtoms: String(100n * UNIT) })]));
  });

  it("counts their shares when they change the address, leave the group or close the account", async () => {
    const next = Keypair.random();
    await stepUp(pia, `${group}:${next.publicKey()}`);
    // A call prepared and not yet out of time could still be sent under the old address.
    await refused(setAddress(pia, proof(pia, next)), "PAYMENT_PENDING", "OpenOperation");
    await db.pool.query("UPDATE private_operations SET expires_at = now() - interval '1 minute' WHERE state = 'PREPARED'");
    await refused(setAddress(pia, proof(pia, next)), "REQUEST_INVALID", "HoldsShares");
    const leave = await ok(pia, "GET", `/v1/groups/${group}/leave`);
    expect(JSON.stringify(leave)).toContain("SHARES");
    await call(pia, "POST", `/v1/groups/${group}/leave`, {});
    expect((await db.pool.query("SELECT status FROM memberships WHERE group_id = $1 AND user_id = $2", [group, pia.userId])).rows).toEqual([{ status: "ACTIVE" }]);
    const found = async () => {
      const db_ = await db.pool.connect();
      try {
        return (await checkClosing(db_, chain.client(), pia.userId)).open;
      } finally {
        db_.release();
      }
    };
    expect(await found()).toEqual(expect.arrayContaining([expect.objectContaining({ what: "GROUP_MONEY", id: group })]));
    chain.accounts.set(piaKey.publicKey(), 3n * UNIT);
    expect(await found()).toEqual(expect.arrayContaining([expect.objectContaining({ what: "MONEY", asset: "XLM" })]));
  });

  it("has their way out rehearsed with the private relayer as the payer", async () => {
    const state = async (who: Member) => {
      await db.pool.query("DELETE FROM exit_check_runs");
      await ok(who, "POST", `/v1/groups/${group}/exit-check`, {});
      await exit.idle();
      return ((await ok(who, "GET", `/v1/groups/${group}/exit-check`)) as ExitCheck).result!.mine!;
    };
    chain.accounts.set(piaKey.publicKey(), 0n);
    // The fixture moves its ledger on with every recorded call, which the rehearsal rightly reads as a change under it.
    const at = chain.ledger;
    Object.defineProperty(chain, "ledger", { configurable: true, get: () => at, set: () => {} });
    const first = await state(pia);
    expect(first, JSON.stringify(first)).toMatchObject({ state: "CAN_LEAVE", sharesAtoms: String(100n * UNIT) });
    // Closed, the address could not sign its way out.
    chain.accounts.delete(piaKey.publicKey());
    expect(await state(pia)).toMatchObject({ state: "NOT_CHECKED" });
    Object.defineProperty(chain, "ledger", { configurable: true, writable: true, value: at + 1 });
  });

  it("still leaves with the switch off: queued, cancelled and in kind, and puts nothing more in", async () => {
    await refused(call(pia, "POST", `${base()}/private/calls`, deposit(UNIT), off), "ROUTE_NOT_FOUND");
    const waiting = await prepare(pia, deposit(UNIT));
    await refused(relay(pia, waiting.operationId, await signEntry(waiting.entry, piaKey, waiting.latestLedger), off), "ROUTE_NOT_FOUND");

    const queued = { action: "withdraw", input: { sharesAtoms: String(40n * UNIT), minUsdcAtoms: "0", minXlmAtoms: "0", deadlineSeconds: 3600 } };
    await run(pia, piaKey, queued, off);
    const id = [...vault().requests.values()][0]!.id;
    await run(pia, piaKey, { action: "cancel", requestId: id }, off);
    expect(vault().requests.size).toBe(0);
    await run(pia, piaKey, leaving(100n * UNIT), off);
    expect([shares(piaKey), chain.calls.at(-1)!.fn, chain.calls.at(-1)!.source]).toEqual([0n, "redeem_in_kind", relayKey.publicKey()]);
  });

  it("is refused plainly while there is no relayer, never sent by Sync", async () => {
    const none = await server(true, null);
    await refused(call(quin, "POST", `${base()}/private/calls`, leaving(UNIT), none), "CAPABILITY_UNAVAILABLE", "private_relayer");
    expect(new Set(chain.calls.filter((c) => c.signers.includes(quinKey.publicKey())).map((c) => c.source))).toEqual(new Set([relayKey.publicKey()]));
  });

  it("lets a member the rules name move on, and the others agree rules that name the new address", async () => {
    await db.pool.query("UPDATE private_operations SET expires_at = now() - interval '1 minute' WHERE state = 'PREPARED'");
    const next = Keypair.random();
    await stepUp(pia, `${group}:${next.publicKey()}`);
    expect((await setAddress(pia, proof(pia, next))).body).toEqual({ groupId: group, address: next.publicKey(), newRulesNeeded: true });
    // The same request again says the same.
    expect((await setAddress(pia, proof(pia, next))).body.newRulesNeeded).toBe(true);
    // Neither the old key nor the usual account acts for them through Sync.
    await refused(call(pia, "POST", `${base()}/pause`, {}), "REQUEST_INVALID", "PrivateMember");
    // What is built for them from now on is for the new address; the old key's signature of it is refused.
    const built = await prepare(pia, { action: "pause" });
    expect(built.address).toBe(next.publicKey());
    await refused(relay(pia, built.operationId, await signEntry(built.entry, piaKey, built.latestLedger)), "SIGNATURE_INVALID");
    const limit = { maxActionAtoms: "1000000000", maxPeriodSpendAtoms: "1000000000", agentBudgetAtoms: "1000000000", minLiquidBps: 1000, expenseMaxOpAtoms: "0", expenseMaxPeriodAtoms: "0" };
    const terms = { memberIds: [ana.userId, pia.userId, quin.userId], limits: { XLM: limit }, pools: [], periodSeconds: 86_400, approvalDays: 8, expiresDays: 30 };
    const prepared = await signed(ana, `${base()}/terms`, terms);
    const view = await ok(ana, "GET", `${base()}/terms`);
    const members = view.proposal.members.map((m: { address: string }) => m.address);
    expect(members).toContain(next.publicKey());
    expect(members).not.toContain(piaKey.publicKey());
    expect(prepared.operationId).toBeTruthy();
  });

  it("leaves through the real relayer with the switch off, once, and its record names nobody", async () => {
    const key = Keypair.random();
    chain.accounts.set(key.publicKey(), 100n * UNIT);
    const real = await server(false, null, { pool: fixtureContract("private-pool"), relayer: keypairEnvelopeSigner(key), service: null });
    const prepared = await prepare(quin, leaving(50n * UNIT), real);
    const entry = await signEntry(prepared.entry, quinKey, prepared.latestLedger);
    const answer = await relay(quin, prepared.operationId, entry, real);
    expect(answer.body, JSON.stringify(answer.body)).toMatchObject({ state: "CONFIRMED" });
    expect((await relay(quin, prepared.operationId, entry, real)).body).toEqual(answer.body);
    expect([shares(quinKey), chain.calls.filter((c) => c.source === key.publicKey()).length]).toEqual([0n, 1]);
    const { rows } = await db.pool.query("SELECT * FROM private_sends");
    expect(rows).toEqual([expect.objectContaining({ kind: "MEMBER_EXIT", state: "CONFIRMED", tx_hash: answer.body.txHash, signed_xdr: null, min_time: null })]);
    expect(JSON.stringify(rows)).not.toContain(quin.userId);
  });
});

