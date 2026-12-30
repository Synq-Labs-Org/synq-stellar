/** The member's side over a real database and a FIXTURE chain. Gates are opened only inside these tests. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import { expectedReceiverConfig, normalizeArrivalRequest, receiverArgs, receiverSalt } from "@sync-stellar/funding";
import { passRecorder, readWorkerPasses } from "@sync-stellar/ledger";
import { ARC, ARRIVAL_RECEIVER, arrivalGate, chainOf } from "@sync-stellar/plugin-cctp";
import type { ArrivalQuoteRequest } from "@sync-stellar/schemas";
import { contractIdFor } from "@sync-stellar/sponsor";
import { burnFor, contract, createArrivalWorld, hex32, UNIT, wallet, type ArrivalWorld } from "../../../../workers/arrivals/test/world.ts";
import { call, createActor, createUser, testServer } from "../../test/support.ts";
import { createArrivalsPort, type ArrivalInvoicePort, type ArrivalReceiverDeployer } from "./service.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PASSPHRASE = "Test SDF Network ; September 2015";
const DEPLOYER = wallet();
const OPEN = { assert: () => {} };

let t: ArrivalWorld;
beforeAll(async () => { t = await createArrivalWorld(); });
afterAll(async () => { await t.close(); });

const accounts = new Map<string, string>();
const invoices = new Map<string, { recipient: string; claimId: string }>();
const deployed: string[] = [];
/** What the chain ends up holding when the server deploys; a test may make it lie. */
let deploys: "honest" | "other-code" | "other-config" | "nothing" = "honest";

const invoicePort: ArrivalInvoicePort = {
  async terms(token) {
    const found = invoices.get(token);
    if (!found) throw new Refusal("RESOURCE_NOT_FOUND");
    return { ref: token, ...found, amountAtoms: UNIT, expiresAt: t.world.time + 7200 };
  },
  async open(ref) {
    if (t.statuses.get(ref)?.claimable === false) throw new Refusal("CLAIM_NOT_PAYABLE", { field: "invoice" });
  },
  refOf: async (token) => token,
  status: async (ref) => t.statuses.get(ref) ?? { claimable: true },
  outcome: async () => null,
};

const receivers: ArrivalReceiverDeployer = {
  deployer: DEPLOYER,
  async deploy({ salt, constructorArgs }) {
    const address = contractIdFor(PASSPHRASE, DEPLOYER, salt);
    deployed.push(address);
    if (deploys === "nothing") return;
    const [asset, recipient, claimId, min, max, recovery, expiresAt] = constructorArgs.map((v) => scValToNative(v) as unknown);
    t.world.deployReceiver(address, {
      asset: String(asset), recipient: deploys === "other-config" ? wallet() : String(recipient), claimId: Buffer.from(claimId as Uint8Array).toString("hex"),
      minAmount: min as bigint, maxAmount: max as bigint, recovery: String(recovery), expiresAt: Number(expiresAt),
    }, deploys === "other-code" ? "00".repeat(32) : ARRIVAL_RECEIVER.codeHash);
  },
};

const port = (options: { open?: boolean; gate?: ReturnType<typeof arrivalGate>; following?: () => Promise<boolean>; pinned?: (domain: number) => Promise<boolean> } = {}) => createArrivalsPort({
  store: t.newStore(), chain: t.world, passphrase: PASSPHRASE, receivers, invoices: invoicePort,
  ownAccount: async (userId) => accounts.get(userId) ?? null,
  ...(options.open === false ? {} : { gate: options.gate ?? OPEN }),
  ...(options.following ? { following: options.following } : {}),
  ...(options.pinned ? { pinned: options.pinned } : {}),
});

async function member() {
  const id = await createUser(t.db.pool, "Member");
  const account = contract();
  accounts.set(id, account);
  return { id, account };
}
function invoice(recipient = wallet()) {
  const ref = randomUUID();
  invoices.set(ref, { recipient, claimId: hex32() });
  return { ref, recipient };
}
const personal = (change: Partial<Record<string, unknown>> = {}) =>
  ({ kind: "PERSONAL", sourceDomain: ARC.domain, sourceToken: ARC.usdc, amountAtoms: UNIT.toString(), maxFeeAtoms: "0", ...change }) as ArrivalQuoteRequest;
const forInvoice = (ref: string) => ({ kind: "INVOICE", sourceDomain: ARC.domain, sourceToken: ARC.usdc, invoice: ref }) as ArrivalQuoteRequest;
const rows = async () => Number((await t.db.pool.query("SELECT count(*) FROM bridge_arrivals")).rows[0].count);
const issuedAt = async (id: string) => (await t.store.byId(id))!.burnIssuedAt;

describe("before any burn", () => {
  it("refuses while the pair is off: nothing is written, deployed or handed out", async () => {
    const m = await member();
    const [before, sent] = [await rows(), deployed.length];
    const quote = await port({ open: false }).quote(m.id, personal(), randomUUID());
    expect(quote).toMatchObject({ id: null, canBurn: false, reason: "CCTP_ROUTE_DISABLED", summary: null });
    expect([await rows(), deployed.length]).toEqual([before, sent]);
    // Quoted while open, then switched off again.
    const open = await port().quote(m.id, personal(), randomUUID());
    await expect(port({ open: false }).burn(m.id, open.id!)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", detail: { field: "CCTP_ROUTE_DISABLED" } });
    expect([await issuedAt(open.id!), deployed.length]).toEqual([null, sent]);
  });

  it.each([
    ["chain", personal({ sourceDomain: 4242 }), "CCTP_UNSUPPORTED_CHAIN"],
    ["token", personal({ sourceToken: `0x${"11".repeat(20)}` }), "CCTP_UNSUPPORTED_TOKEN"],
    ["amount", personal({ amountAtoms: "1" }), "CCTP_"],
    ["fee", personal({ maxFeeAtoms: UNIT.toString() }), "CCTP_FEE_OVER_CAP"],
  ])("refuses an unsupported %s before any burn", async (_name, input, reason) => {
    const m = await member();
    const before = await rows();
    const quote = await port().quote(m.id, input, randomUUID());
    expect(quote.canBurn).toBe(false);
    expect(quote.reason).toContain(reason);
    expect(await rows()).toBe(before);
  });

  it("builds nothing for a chain other than the one whose contracts are pinned, whatever the gate says", async () => {
    const m = await member();
    const quote = await port().quote(m.id, personal({ sourceDomain: 1 }), randomUUID());
    expect(quote).toMatchObject({ id: null, canBurn: false, reason: "CCTP_BLOCKED_PROVIDER" });
  });

  it("takes a pinned chain only with its own USDC and only where the setting names it", async () => {
    const m = await member();
    const arcOnly = arrivalGate("bridge.arc-testnet-stellar-testnet", PASSPHRASE);
    const base = personal({ sourceDomain: 6, sourceToken: chainOf(6).usdc });
    expect(await port().quote(m.id, personal({ sourceDomain: 6 }), randomUUID())).toMatchObject({ reason: "CCTP_UNSUPPORTED_TOKEN" });
    expect(await port({ gate: arcOnly }).quote(m.id, base, randomUUID())).toMatchObject({ canBurn: false, reason: "CCTP_ROUTE_DISABLED" });
    const open = await port().quote(m.id, base, randomUUID());
    expect(open).toMatchObject({ canBurn: true, summary: { sourceChainId: 84532 } });
    expect((await port().burn(m.id, open.id!)).chainId).toBe(84532);
  });

  it("closes only the route whose chain no longer shows the pinned code", async () => {
    const m = await member();
    const unsound = port({ pinned: async (domain) => domain !== 6 });
    expect((await unsound.mine(m.id)).sources.map((s) => s.sourceDomain)).not.toContain(6);
    expect((await unsound.mine(m.id)).sources.map((s) => s.sourceDomain)).toContain(26);
    expect(await unsound.quote(m.id, personal({ sourceDomain: 6, sourceToken: chainOf(6).usdc }), randomUUID()))
      .toMatchObject({ canBurn: false, reason: "CCTP_ROUTE_DISABLED" });
    expect(await unsound.quote(m.id, personal(), randomUUID())).toMatchObject({ canBurn: true });
  });

  it.each([
    ["not an address", "GNOTANADDRESS"],
    ["the token contract", "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"],
  ])("refuses a payee that is %s", async (_name, recipient) => {
    const m = await member();
    const before = await rows();
    const quote = await port().quote(m.id, forInvoice(invoice(recipient).ref), randomUUID());
    expect([quote.canBurn, quote.id, await rows()]).toEqual([false, null, before]);
  });

  it("refuses a payee without a trustline, and a member without a proven account", async () => {
    const m = await member();
    const { ref, recipient } = invoice();
    t.world.noTrustline.add(recipient);
    expect(await port().quote(m.id, forInvoice(ref), randomUUID())).toMatchObject({ canBurn: false, reason: "ACCOUNT_NOT_VERIFIED" });
    accounts.delete(m.id);
    expect(await port().quote(m.id, personal(), randomUUID())).toMatchObject({ canBurn: false, reason: "ACCOUNT_NOT_VERIFIED" });
  });
});

describe("giving out the burn", () => {
  it("pays a person into their own account through a receiver proven first, once", async () => {
    const m = await member();
    const key = randomUUID();
    const sent = deployed.length;
    const quote = await port().quote(m.id, personal(), key);
    expect(quote).toMatchObject({ canBurn: true, reason: null });
    expect(quote.summary).toMatchObject({ payee: m.account, recovery: m.account, recipientType: "RECEIVER_CONTRACT" });
    expect(deployed.length).toBe(sent);
    expect(await port().quote(m.id, personal(), key)).toEqual(quote);
    const burn = await port().burn(m.id, quote.id!);
    expect(burn.burn.to.toLowerCase()).toBe(ARC.tokenMessenger.toLowerCase());
    expect(deployed.at(-1)).toBe(quote.summary!.recipientAddress);
    await expect(port().burn(m.id, quote.id!)).rejects.toMatchObject({ code: "BURN_ALREADY_ISSUED" });
  });

  it("gives it out once when asked twice at once", async () => {
    const m = await member();
    const quote = await port().quote(m.id, personal(), randomUUID());
    const answers = await Promise.allSettled([port().burn(m.id, quote.id!), port().burn(m.id, quote.id!)]);
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  });

  it.each([
    ["other-code", "RECEIVER_CODE_MISMATCH"],
    ["other-config", "RECEIVER_CONFIG_MISMATCH"],
    ["nothing", "RECEIVER_NOT_READY"],
  ] as const)("gives nothing out when the chain holds %s", async (lie, field) => {
    const m = await member();
    const quote = await port().quote(m.id, forInvoice(invoice().ref), randomUUID());
    deploys = lie;
    try {
      await expect(port().burn(m.id, quote.id!)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", detail: { field } });
    } finally {
      deploys = "honest";
    }
    expect(await issuedAt(quote.id!)).toBeNull();
  });

  it("checks again as it gives it out: trustline, own account, invoice, deadline and a receiver already paid", async () => {
    const m = await member();
    const quoteFor = async () => {
      const i = invoice();
      return { ...i, quote: await port().quote(m.id, forInvoice(i.ref), randomUUID()) };
    };
    const a = await quoteFor();
    t.world.noTrustline.add(a.recipient);
    await expect(port().burn(m.id, a.quote.id!)).rejects.toMatchObject({ code: "ACCOUNT_NOT_VERIFIED" });

    const b = await quoteFor();
    accounts.set(m.id, contract());
    await expect(port().burn(m.id, b.quote.id!)).rejects.toMatchObject({ code: "ACCOUNT_NOT_VERIFIED" });
    accounts.set(m.id, m.account);

    const c = await quoteFor();
    t.statuses.set(c.ref, { claimable: false, reason: "INVOICE_VOID" });
    await expect(port().burn(m.id, c.quote.id!)).rejects.toMatchObject({ detail: { field: "CLAIM_NOT_PAYABLE" } });

    const d = await quoteFor();
    t.world.time += 7000;
    await expect(port().burn(m.id, d.quote.id!)).rejects.toMatchObject({ code: "OPERATION_EXPIRED" });
    t.world.time -= 7000;

    const e = await quoteFor();
    const address = e.quote.summary!.recipientAddress;
    await receivers.deploy({ userId: m.id, ...(await saltOf(e.quote.id!)) });
    t.world.receivers.get(address)!.finalized = true;
    await expect(port().burn(m.id, e.quote.id!)).rejects.toMatchObject({ detail: { field: "RECEIVER_ALREADY_FINALIZED" } });

    for (const q of [a, b, c, d, e]) expect(await issuedAt(q.quote.id!)).toBeNull();
  });
});

describe("one member and another", () => {
  it("shows and changes nothing of another member's arrival", async () => {
    const owner = await member(), other = await member();
    const quote = await port().quote(owner.id, personal(), randomUUID());
    expect(await port().status(other.id, quote.id!)).toBeNull();
    await expect(port().burn(other.id, quote.id!)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(port().source(other.id, quote.id!, `0x${hex32()}`)).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    expect((await port().status(owner.id, quote.id!))!.state).toBe("READY");
  });
});

describe("money into a group", () => {
  it("is in the member's own list once its calls are out, so the screen learns how it ended", async () => {
    const m = await member(), store = t.newStore();
    const made = await store.insert(normalizeArrivalRequest({
      kind: "GROUP", sourceDomain: ARC.domain, claimId: hex32(), amountAtoms: UNIT, maxFeeAtoms: 0n, recovery: m.account,
      destination: { type: "RECEIVER", address: contract(), recipient: contract(), expiresAt: t.world.time + 7200 },
    }), m.id, randomUUID(), null);
    expect(await store.issuedPersonal(m.id)).toEqual([]);
    await t.db.pool.query("UPDATE bridge_arrivals SET burn_issued_at = $2 WHERE id = $1", [made.intent.id, t.world.time]);
    expect((await store.issuedPersonal(m.id)).map((r) => r.intent.id)).toEqual([made.intent.id]);
    expect((await port().mine(m.id)).arrivals).toMatchObject([{ id: made.intent.id, kind: "GROUP" }]);
  });
});

describe("after the burn, with the pair off", () => {
  it("still takes the source transaction and says where the money is", async () => {
    const m = await member();
    const i = invoice();
    const quote = await port().quote(m.id, forInvoice(i.ref), randomUUID());
    await port().burn(m.id, quote.id!);
    const off = port({ open: false });
    const state = async () => (await off.status(m.id, quote.id!))!.state;
    expect(await state()).toBe("AWAITING_SOURCE");
    const burn = t.source.add(burnFor({ kind: "INVOICE", claimId: quote.claimId!, destination: { address: quote.summary!.recipientAddress } }));
    await off.source(m.id, quote.id!, burn.tx);
    await off.source(m.id, quote.id!, burn.tx);
    expect(await state()).toBe("BRIDGING");
    await t.follower().advance(quote.id!);
    await t.follower().advance(quote.id!);
    const done = (await off.status(m.id, quote.id!))!;
    expect(done).toMatchObject({ state: "CREDITED", creditedAtoms: UNIT.toString(), payee: i.recipient, recovery: m.account });
    expect(done.sources[0]!.destinationTxHash).toBe(t.world.nonces.get(burn.nonce));
  });

  it("says recovery is needed for a voided invoice, then that it was recovered", async () => {
    const m = await member();
    const i = invoice();
    const quote = await port().quote(m.id, forInvoice(i.ref), randomUUID());
    await port().burn(m.id, quote.id!);
    const burn = t.source.add(burnFor({ kind: "INVOICE", claimId: quote.claimId!, destination: { address: quote.summary!.recipientAddress } }));
    await port().source(m.id, quote.id!, burn.tx);
    t.statuses.set(i.ref, { claimable: false, reason: "INVOICE_VOID" });
    await t.follower().advance(quote.id!);
    expect((await port().status(m.id, quote.id!))!.state).toBe("RECOVERY_NEEDED");
    t.world.time += 8000;
    await t.follower().advance(quote.id!);
    await t.follower().advance(quote.id!);
    expect(await port().status(m.id, quote.id!)).toMatchObject({ state: "RECOVERED", recoveries: [{ atoms: UNIT.toString() }] });
    expect([t.world.balances.get(m.account), t.world.balances.get(i.recipient) ?? 0n]).toEqual([UNIT, 0n]);
    t.world.time -= 8000;
  });
});

/** The deployer's arguments for a stored arrival, as the service would make them. */
async function saltOf(id: string) {
  const intent = (await t.store.byId(id))!.intent;
  const config = expectedReceiverConfig(intent);
  return { salt: receiverSalt(config), constructorArgs: receiverArgs(config) };
}

describe("a member's own transfer, and what is offered", () => {
  it("offers a chain only while its pair is on, receivers can be made and their code lives", async () => {
    const m = await member();
    expect((await port({ gate: arrivalGate("bridge.arc-testnet-stellar-testnet", PASSPHRASE) }).mine(m.id)).sources).toEqual([
      { sourceDomain: ARC.domain, chainId: ARC.chainId, sourceName: "Arc testnet", sourceToken: ARC.usdc, minutes: 1 },
    ]);
    expect((await port({ open: false }).mine(m.id)).sources).toEqual([]);
    const left = t.world.receiverCodeLedgersLeft;
    t.world.receiverCodeLedgersLeft = async () => 0;
    try {
      expect((await port().mine(m.id)).sources).toEqual([]);
    } finally {
      t.world.receiverCodeLedgersLeft = left;
    }
  });

  it("lists one only once its calls are out, never another member's, and still with the pair off", async () => {
    const owner = await member(), other = await member();
    const quote = await port().quote(owner.id, personal(), randomUUID());
    expect((await port().mine(owner.id)).arrivals).toEqual([]);
    await port().burn(owner.id, quote.id!);
    const off = port({ open: false });
    expect((await off.mine(owner.id)).arrivals).toMatchObject([{ id: quote.id, kind: "PERSONAL", state: "AWAITING_SOURCE", recovery: owner.account }]);
    expect((await off.mine(other.id)).arrivals).toEqual([]);
    const i = invoice();
    const paying = await port().quote(owner.id, forInvoice(i.ref), randomUUID());
    await port().burn(owner.id, paying.id!);
    expect((await off.mine(owner.id)).arrivals.map((a) => a.id)).toEqual([quote.id]);
  });

  it("gives no burn for a quote whose time is over, and none twice", async () => {
    const m = await member();
    const late = await port().quote(m.id, personal(), randomUUID());
    t.world.time += 24 * 3600;
    try {
      await expect(port().burn(m.id, late.id!)).rejects.toMatchObject({ code: "OPERATION_EXPIRED" });
      expect(await issuedAt(late.id!)).toBeNull();
    } finally {
      t.world.time -= 24 * 3600;
    }
    await port().burn(m.id, late.id!);
    await expect(port().burn(m.id, late.id!)).rejects.toMatchObject({ code: "BURN_ALREADY_ISSUED" });
  });

  it("credits nothing for a wrong hash, takes the right one beside it, and never shows one given up as failed", async () => {
    const m = await member();
    const quote = await port().quote(m.id, personal(), randomUUID());
    await port().burn(m.id, quote.id!);
    const destination = { address: quote.summary!.recipientAddress };
    const state = async () => (await port().status(m.id, quote.id!))!;
    // Somebody's burn for another transfer: the right shape, the wrong claim.
    const wrong = t.source.add(burnFor({ kind: "PERSONAL", claimId: hex32(), destination }));
    await port().source(m.id, quote.id!, wrong.tx);
    await t.follower().advance(quote.id!);
    expect(await state()).toMatchObject({ state: "SOURCE_REJECTED", creditTxHash: null, sources: [{ state: "REJECTED" }] });
    const typo = `0x${hex32()}`;
    await port().source(m.id, quote.id!, typo);
    await t.store.rejected(quote.id!, typo.slice(2), "SOURCE_TX_NOT_FOUND");
    expect((await state()).sources.map((s) => s.txHash)).toEqual([wrong.tx]);
    const right = t.source.add(burnFor({ kind: "PERSONAL", claimId: quote.claimId!, destination }));
    await port().source(m.id, quote.id!, right.tx);
    for (let i = 0; i < 3; i++) await t.follower().advance(quote.id!);
    expect(await state()).toMatchObject({ state: "CREDITED", creditedAtoms: UNIT.toString() });
  });

  it("shows a transfer whose only hash was given up as waiting, for an invoice and a guest too", async () => {
    const m = await member();
    const quote = await port().quote(m.id, forInvoice(invoice().ref), randomUUID());
    await port().burn(m.id, quote.id!);
    const typo = `0x${hex32()}`;
    await port().source(m.id, quote.id!, typo);
    await t.store.rejected(quote.id!, typo.slice(2), "SOURCE_TX_NOT_FOUND");
    expect(await port().status(m.id, quote.id!)).toMatchObject({ state: "AWAITING_SOURCE", sources: [] });
  });
});

describe("while the worker that follows transfers is not running", () => {
  const following = async () => (await readWorkerPasses(t.db.pool)).otherChainPayments.running;

  it("offers nothing, quotes nothing and gives out no burn until it has been seen", async () => {
    const m = await member();
    const i = invoice();
    const quoted = await port().quote(m.id, personal(), randomUUID());
    const claim = { claimId: invoices.get(i.ref)!.claimId, expiresAt: t.world.time + 7200 };
    const down = port({ following });
    const [before, sent] = [await rows(), deployed.length];
    expect((await down.mine(m.id)).sources).toEqual([]);
    expect(await down.offer(claim)).toBeNull();
    expect(await down.quote(m.id, personal(), randomUUID())).toMatchObject({ id: null, canBurn: false, reason: "CCTP_ROUTE_DISABLED" });
    await expect(down.burn(m.id, quoted.id!)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", detail: { field: "CCTP_ROUTE_DISABLED" } });
    expect([await rows(), deployed.length, await issuedAt(quoted.id!)]).toEqual([before, sent, null]);

    passRecorder(t.db.pool, "otherChainPayments", 5000, () => {})();
    await vi.waitFor(async () => expect(await following()).toBe(true));
    expect((await down.mine(m.id)).sources.length).toBeGreaterThan(0);
    expect(await down.offer(claim)).not.toBeNull();
    await down.burn(m.id, quoted.id!);

    // Seen once and silent since: not running.
    await t.db.pool.query("UPDATE worker_passes SET finished_at = now() - interval '1 hour'");
    expect((await down.mine(m.id)).sources).toEqual([]);
    // What was given out is still listed, and its hash still taken.
    expect((await down.mine(m.id)).arrivals.map((a) => a.id)).toEqual([quoted.id]);
    await down.source(m.id, quoted.id!, `0x${hex32()}`);
  });
});

describe("opened by name, then closed again", () => {
  const FLAG = "bridge.arc-testnet-stellar-testnet";

  it("finishes a burn given out but not yet named, and recovers one that cannot pay", async () => {
    const m = await member();
    const opened = port({ gate: arrivalGate(FLAG, PASSPHRASE) });
    const own = await opened.quote(m.id, personal(), randomUUID());
    await opened.burn(m.id, own.id!);
    const i = invoice();
    const paying = await opened.quote(m.id, forInvoice(i.ref), randomUUID());
    await opened.burn(m.id, paying.id!);

    const closed = port({ gate: arrivalGate("", PASSPHRASE), following: async () => false });
    expect((await closed.mine(m.id)).sources).toEqual([]);
    expect(await closed.quote(m.id, personal(), randomUUID())).toMatchObject({ canBurn: false, reason: "CCTP_ROUTE_DISABLED" });
    const burn = (kind: "PERSONAL" | "INVOICE", quote: typeof own) =>
      t.source.add(burnFor({ kind, claimId: quote.claimId!, destination: { address: quote.summary!.recipientAddress } }));
    await closed.source(m.id, own.id!, burn("PERSONAL", own).tx);
    for (let n = 0; n < 2; n++) await t.follower().advance(own.id!);
    expect(await closed.status(m.id, own.id!)).toMatchObject({ state: "CREDITED", creditedAtoms: UNIT.toString() });

    t.statuses.set(i.ref, { claimable: false, reason: "INVOICE_VOID" });
    await closed.source(m.id, paying.id!, burn("INVOICE", paying).tx);
    await t.follower().advance(paying.id!);
    expect((await closed.status(m.id, paying.id!))!.state).toBe("RECOVERY_NEEDED");
    t.world.time += 8000;
    for (let n = 0; n < 2; n++) await t.follower().advance(paying.id!);
    expect(await closed.status(m.id, paying.id!)).toMatchObject({ state: "RECOVERED", recoveries: [{ atoms: UNIT.toString() }] });
    t.world.time -= 8000;
  });
});

describe("how often a hash may be named", () => {
  it("is limited per member, apart from their other requests", async () => {
    const app = await testServer(t.db.pool, { ports: { arrivals: port() }, rateLimits: { arrivalReports: { capacity: 2, refillPerSecond: 1 / 60 } } });
    try {
      const [one, two] = [await createActor(t.db.pool, "One"), await createActor(t.db.pool, "Two")];
      const name = (actor: typeof one) => call(app, actor, "POST", `/v1/bridge-arrivals/${hex32()}/source`, { txHash: `0x${hex32()}` });
      expect([(await name(one)).statusCode, (await name(one)).statusCode]).toEqual([404, 404]);
      expect((await name(one)).statusCode).toBe(429);
      expect((await name(two)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
