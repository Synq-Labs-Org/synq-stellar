/**
 * LOCAL_UNIT. Every altered field stops before a passkey or wallet prompt. The wallet and passkey are never real: the
 * gate is a pure function, and what calls it is tested with simulated ones in payment-screens.test.tsx.
 */
import { readFileSync } from "node:fs";
import { paymentSigningPayloadSchema, TESTNET_PAYMENTS } from "@sync-stellar/schemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Node } from "../../../packages/payments/src/index.ts";
import { requireAsset } from "../../../packages/registry/src/index.ts";
import { NoAnswer } from "../src/lib/chain-read.ts";
import { checkPayment, Mismatch, type Context, type Payload } from "../src/lib/paymentCheck.ts";
import { setPaymentPins, TOKENS } from "../src/lib/pins.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import { nodeAt, nodeSilent } from "./ledger-fixture.ts";
import { FACTORY, FRIEND, MEMBER, NOW, PINS, ROUTER, VAULT, WALLET, world, type Change, type Kind } from "./payment-fixtures.ts";

const OTHER_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
beforeEach(() => { setPaymentPins(PINS); nodeAt(); });
afterEach(() => vi.restoreAllMocks());

const check = (made: ReturnType<typeof world>, payload: Payload = made.payload, context: Context = made.context) => checkPayment(payload, context, "localhost");
const refuses = async (kind: Kind, change: Change, payload?: (p: Payload) => unknown, context?: (c: Context) => Context) => {
  const made = world(kind, change);
  await expect(check(made, (payload ? payload(structuredClone(made.payload)) : made.payload) as Payload, context ? context(made.context) : made.context))
    .rejects.toBeInstanceOf(Mismatch);
};
/** Changes one argument of the root call of every entry. */
const arg = (at: number, value: Node["args"][number]): Change => ({ root: (root) => ({ ...root, args: root.args.map((a, i) => (i === at ? value : a)) }) });
const fee = (field: string, value: Node["args"][number]): Change => ({
  root: (root) => ({ ...root, args: root.args.map((a) => (a.type === "struct" && "expires_ledger" in a.fields ? { type: "struct", fields: { ...a.fields, [field]: value } } : a)) }),
});
const sub = (make: (subs: readonly Node[]) => Node[]): Change => ({ root: (root) => ({ ...root, sub: make(root.sub) }) });
const address = (value: string) => ({ type: "address" as const, value });
const i128 = (value: string) => ({ type: "i128" as const, value });
const hex = "ee".repeat(32);

it("is built with the released testnet contracts, and they refuse any other", async () => {
  vi.resetModules();
  const built = (await import("../src/lib/pins.ts")).paymentPins();
  const released = JSON.parse(readFileSync(new URL("../../../tests/fixtures/recorded/payment-router-deployment.json", import.meta.url), "utf8")) as { feeRecipient: string };
  expect(built).toEqual({ router: TESTNET_PAYMENTS.router, factory: TESTNET_PAYMENTS.accountFactory, feeRecipient: released.feeRecipient });
  setPaymentPins(built);
  const made = world();
  await expect(checkPayment(made.payload, made.context, "localhost")).rejects.toBeInstanceOf(Mismatch);
});

it("names the same token contracts as the asset registry", () => {
  for (const code of ["XLM", "USDC"] as const) expect(requireAsset(ASSET_IDS[code]).contract).toBe(TOKENS[code]);
});

describe("an honest request", () => {
  it.each(["pay", "create", "wallet", "deposit"] as const)("passes and reads what is signed out of the entry: %s", async (kind) => {
    const made = world(kind);
    paymentSigningPayloadSchema.parse(made.payload);
    const checked = await check(made);
    expect(checked.signed.map(([name]) => name)).toContain("Contract and function");
    expect(checked.passkey === null).toBe(kind === "wallet");
    expect(checked.wallet === null).toBe(kind === "pay" || kind === "create");
  });
});

it("accepts a signature usable for up to a day past the expiry, and on its last ledger", async () => {
  const made = world("pay");
  for (const ledger of [made.payload.expiresLedger - 17_304, made.payload.expiresLedger]) {
    await expect(check(made, { ...made.payload, ledger })).resolves.toBeDefined();
  }
});

it("accepts a passkey request that ends before the payment does, as the server sends it", async () => {
  const made = world();
  (made.payload.signers[0] as { expiresAt: string }).expiresAt = new Date(NOW + 60_000).toISOString();
  await expect(check(made)).resolves.toBeTruthy();
});

describe("one altered field stops before signing", () => {
  const cases: [string, Change][] = [
    ["router contract", { root: (r) => ({ ...r, contract: OTHER_CONTRACT }) }],
    ["function", { root: (r) => ({ ...r, fn: "deposit" }) }],
    ["a function name behind a byte-order mark", { root: (r) => ({ ...r, fn: "\ufeffpay" }) }],
    ["payer", arg(0, address(FRIEND))],
    ["token", arg(1, address(OTHER_CONTRACT))],
    ["recipient", arg(2, address(VAULT))],
    ["amount", arg(3, i128("50000001"))],
    ["fee amount", fee("amount", i128("25001"))],
    ["fee token", fee("token", address(OTHER_CONTRACT))],
    ["fee expiry", fee("expires_ledger", { type: "u32", value: 9999 })],
    ["payment reference", fee("id", { type: "bytes32", value: hex })],
    ["an unknown field in the fee", fee("extra", i128("1"))],
    ["an extra argument", { root: (r) => ({ ...r, args: [...r.args, i128("1")] }) }],
    ["an extra call", sub((s) => [...s, s[0]!])],
    ["a missing call", sub((s) => [s[0]!])],
    ["the recipient of the transfer", sub((s) => [{ ...s[0]!, args: [s[0]!.args[0]!, address(VAULT), s[0]!.args[2]!] }, s[1]!])],
    ["who receives the fee", sub((s) => [s[0]!, { ...s[1]!, args: [s[1]!.args[0]!, address(VAULT), s[1]!.args[2]!] }])],
    ["a call below a transfer", sub((s) => [{ ...s[0]!, sub: [s[1]!] }, s[1]!])],
    ["the signing account", { signer: OTHER_CONTRACT }],
    ["the expiry ledger in the entry", { expiry: 2000 }],
  ];
  it.each(cases)("%s", (_name, change) => refuses("pay", change));
  it.each(cases.filter(([name]) => name !== "the expiry ledger in the entry"))("%s, paying from a wallet", (_name, change) => refuses("wallet", change));

  it("the new account's factory", () => refuses("create", {}, (p) => { (p.signers[0] as { newAccount: { factory: string } }).newAccount.factory = OTHER_CONTRACT; return p; }));
  it("the new account's key", () => refuses("create", {}, (p) => { (p.signers[0] as { newAccount: { keyData: string } }).newAccount.keyData = `04${"11".repeat(96)}`; return p; }));
  it("the new account's passkey", () => refuses("create", {}, (p) => { (p.signers[0] as { credentialId: string }).credentialId = "AQID"; return p; }));
  it("an account created without saying so", () => refuses("create", {}, undefined, (c) => ({ ...c, payment: { ...c.payment, activatesAccount: false } })));
  it("a factory other than the one pinned", async () => { setPaymentPins({ ...PINS, factory: ROUTER }); await refuses("create", {}); });
  it("nothing pinned at all", async () => { setPaymentPins(null); await refuses("pay", {}); });
  it("a node ledger that shows the signature already expired", async () => { nodeAt(world("pay").payload.expiresLedger + 1); await refuses("pay", {}); });
  it("a node ledger that shows the signature lives too long", async () => { nodeAt(world("pay").payload.expiresLedger - 37); await refuses("pay", {}); });
  it("no answer from the node", async () => {
    nodeSilent();
    await expect(check(world("pay"))).rejects.toBeInstanceOf(NoAnswer);
  });

  const payloads: [string, (p: Payload) => unknown][] = [
    ["the network", (p) => ({ ...p, networkPassphrase: "Public Global Stellar Network ; September 2015" })],
    ["another payment's request", (p) => ({ ...p, paymentId: hex })],
    ["the expiry time", (p) => ({ ...p, expiresAt: new Date(NOW + 3_600_000).toISOString() })],
    ["the expiry ledger", (p) => ({ ...p, expiresLedger: p.expiresLedger + 1 })],
    ["no current ledger", (p) => { delete (p as { ledger?: number }).ledger; return p; }],
    ["a current ledger past the signature's", (p) => ({ ...p, ledger: p.expiresLedger + 1 })],
    // The expiry is two minutes away, so a day and two minutes of ledgers is the most: 17,304 of them.
    ["a signature usable for more than a day past the expiry", (p) => ({ ...p, ledger: p.expiresLedger - 17_305 })],
    ["the challenge", (p) => { (p.signers[0] as { publicKey: Record<string, unknown> }).publicKey.challenge = "AAAA"; return p; }],
    ["a passkey request that outlives the payment", (p) => { (p.signers[0] as { expiresAt: string }).expiresAt = new Date(NOW + 3_600_000).toISOString(); return p; }],
    ["a passkey request already over", (p) => { (p.signers[0] as { expiresAt: string }).expiresAt = new Date(NOW - 1000).toISOString(); return p; }],
    ["the relying party", (p) => { (p.signers[0] as { publicKey: Record<string, unknown> }).publicKey.rpId = "evil.example"; return p; }],
    ["another passkey allowed", (p) => { (p.signers[0] as { publicKey: Record<string, unknown> }).publicKey.allowCredentials = [{ id: "AQID" }]; return p; }],
    ["the rule IDs", (p) => { (p.signers[0] as { contextRuleIds: number[] }).contextRuleIds = [1, 1, 1]; return p; }],
    ["a missing entry", (p) => { delete (p.signers[0] as { unsignedEntry?: string }).unsignedEntry; return p; }],
    ["a missing rule list", (p) => { delete (p.signers[0] as { contextRuleIds?: number[] }).contextRuleIds; return p; }],
    ["an extra signer", (p) => ({ ...p, signers: [...p.signers, p.signers[0]!] })],
    ["the server's summary", (p) => ({ ...p, shown: { ...p.shown, signed: { ...p.shown.signed, amountAtoms: "1" } } })],
  ];
  it.each(payloads)("%s", (_name, change) => refuses("pay", {}, change));

  const screens: [string, (c: Context) => Context][] = [
    ["the kind of payment", (c) => ({ ...c, asked: { ...c.asked!, kind: "GROUP_DEPOSIT" } })],
    ["nobody chosen", (c) => { const rest = { ...c.asked! }; delete rest.personId; return { ...c, asked: rest }; }],
    ["the paying account on screen", (c) => ({ ...c, payment: { ...c.payment, source: { ...c.payment.source, address: FRIEND } } })],
    ["a request already past its time", (c) => ({ ...c, now: NOW + 600_000 })],
    ["an approval that would last too long", (c) => ({ ...c, now: NOW - 1_200_000 })],
    ["nothing typed in this tab", (c) => ({ ...c, asked: null })],
    ["the typed amount", (c) => ({ ...c, asked: { ...c.asked!, atoms: "5" } })],
    ["the chosen token", (c) => ({ ...c, asked: { ...c.asked!, asset: "XLM" } })],
    ["the chosen fee token", (c) => ({ ...c, asked: { ...c.asked!, feeMode: "XLM" } })],
    ["the fee limit", (c) => ({ ...c, asked: { ...c.asked!, maxFeeAtoms: "1" } })],
    ["the chosen person", (c) => ({ ...c, asked: { ...c.asked!, personId: "00000000-0000-4000-8000-000000000000" } })],
    ["a typed address", (c) => { const rest = { ...c.asked!, address: VAULT }; delete rest.personId; return { ...c, asked: rest }; }],
    ["the chosen source", (c) => ({ ...c, asked: { ...c.asked!, wallet: WALLET } })],
    ["my own account", (c) => ({ ...c, account: FRIEND })],
    ["the amount on screen", (c) => ({ ...c, payment: { ...c.payment, amountAtoms: "1" } })],
    ["the address on screen", (c) => ({ ...c, payment: { ...c.payment, payee: { ...c.payment.payee, address: VAULT } } })],
    ["the fee on screen", (c) => ({ ...c, payment: { ...c.payment, fee: { asset: "USDC", atoms: "1" } } })],
  ];
  it.each(screens)("%s", (_name, change) => refuses("pay", {}, undefined, change));
});

describe("one altered field of a wallet's signer", () => {
  it.each([["the wallet asked", { address: FRIEND }], ["the signature's last ledger", { signatureExpirationLedger: 9999999 }]] as const)("%s", (_name, over) =>
    refuses("wallet", {}, (p) => ({ ...p, signers: [{ ...p.signers[0]!, ...over }] })));
});

describe("a contribution paid by a wallet", () => {
  const terms = (name: string, value: Node["args"][number]): Change => ({
    root: (root, signer) => (signer === WALLET
      ? { ...root, args: root.args.map((a) => (a.type === "struct" && "vault" in a.fields ? { type: "struct", fields: { ...a.fields, [name]: value } } : a)) }
      : root),
  });
  it.each<[string, Change]>([
    ["the vault", terms("vault", address(FRIEND))],
    ["the shares the two signers are given", terms("min_shares", i128("1"))],
    ["the amount", terms("amount", i128("1"))],
    ["the member credited", arg(1, address(FRIEND))],
    ["the member's call to the vault", { root: (r, signer) => (signer === MEMBER ? { ...r, sub: [{ ...r.sub[0]!, contract: FRIEND }] } : r) }],
    ["the vault's own transfer", { root: (r, signer) => (signer === MEMBER ? { ...r, sub: [{ ...r.sub[0]!, sub: [{ ...r.sub[0]!.sub[0]!, args: [address(MEMBER), address(FRIEND), i128("50000000")] }] }] } : r) }],
  ])("%s", (_name, change) => refuses("deposit", change));
  it("another group than chosen", () => refuses("deposit", {}, undefined, (c) => ({ ...c, asked: { ...c.asked!, groupId: "00000000-0000-4000-8000-000000000000" } })));
  it("another group's vault", () => refuses("deposit", {}, undefined, (c) => ({ ...c, vault: FRIEND })));
  it("an account that is not mine", () => refuses("deposit", {}, undefined, (c) => ({ ...c, account: FRIEND })));
  it("a factory in the member's entry", () => refuses("deposit", {}, (p) => { (p.signers.find((s) => s.type === "PASSKEY") as { newAccount: unknown }).newAccount = { factory: FACTORY, keyData: `04${"11".repeat(96)}` }; return p; }));
});
