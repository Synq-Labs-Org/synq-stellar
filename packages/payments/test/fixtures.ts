/**
 * LOCAL_UNIT fixtures. The router port here follows the expected shape of the contract and is not its ABI: nothing in
 * this file is deployed, and no address, hash or price in it is evidence of anything.
 */
import { createECDH, createHash } from "node:crypto";
import { Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { predictedAccountAddress } from "../src/index.ts";
import type { Arg, FeeConfig, Node, PaymentIntent, RouterPort, RoutingFacts, Terms } from "../src/index.ts";

export const hex = (name: string) => createHash("sha256").update(name).digest("hex");
export const contractAt = (name: string) => StrKey.encodeContract(createHash("sha256").update(name).digest());
export const accountAt = (name: string) => Keypair.fromRawEd25519Seed(createHash("sha256").update(name).digest()).publicKey();

export const NETWORK_ID = XLM.networkId;
export const ROUTER = contractAt("router");
export const FEE_TO = accountAt("fee recipient");
export const MEMBER = contractAt("member");
export const FRIEND = contractAt("friend");
export const WALLET = accountAt("wallet");
export const VAULT = contractAt("vault");
export const FACTORY = contractAt("account factory");
/** A real point of the curve: the public key of the private key `sha256("key")`. */
const fixtureKey = createECDH("prime256v1");
fixtureKey.setPrivateKey(Buffer.from(hex("key"), "hex"));
export const KEY_DATA = `${fixtureKey.getPublicKey("hex")}${hex("credential")}`;
export const NAV_QUOTE = nativeToScVal("fixture-nav-quote").toXdr("base64");

export const payment = (over: Partial<Terms> = {}): Terms => ({
  kind: "PAYMENT", networkId: NETWORK_ID, destinationNetworkId: NETWORK_ID,
  payer: { kind: "CONTRACT_C", address: MEMBER }, recipient: { kind: "CONTRACT_C", address: FRIEND, bindingVersion: 1 },
  inputAssetId: USDC.id, outputAssetId: USDC.id, amountAtoms: "50000000", feeMode: "USDC", maxFeeAtoms: "10000000", reference: null, ...over,
} as Terms);

export const createAndPay = (over: Record<string, unknown> = {}): Terms => ({
  ...(payment() as object), kind: "CREATE_AND_PAY", factory: FACTORY, keyData: KEY_DATA,
  payer: { kind: "CONTRACT_C", address: predictedAccountAddress(FACTORY, KEY_DATA) }, ...over,
}) as unknown as Terms;

const depositFields = { groupId: "11111111-1111-4111-8111-111111111111", minSharesAtoms: "40000000", depositKey: hex("key"), mandateHash: hex("mandate"), deadline: 2_000_000_600, navQuote: NAV_QUOTE };

export const vaultDeposit = (over: Record<string, unknown> = {}): Terms => ({
  ...(payment() as object), kind: "VAULT_DEPOSIT", reference: undefined, recipient: { kind: "CONTRACT_C", address: VAULT, bindingVersion: 1 },
  member: { kind: "CONTRACT_C", address: MEMBER }, deposit: depositFields, ...over,
}) as unknown as Terms;

export const fundedDeposit = (over: Record<string, unknown> = {}): Terms =>
  ({ ...(vaultDeposit() as object), kind: "FUNDED_DEPOSIT", payer: { kind: "CLASSIC_G", address: WALLET }, ...over }) as unknown as Terms;

/** `reference` is absent on a deposit, not undefined. */
export const clean = (terms: Terms): Terms => JSON.parse(JSON.stringify(terms)) as Terms;

export const facts = (over: Partial<RoutingFacts> = {}): RoutingFacts => ({
  networkId: NETWORK_ID, payer: "SYNC_ACCOUNT", recipient: { bindingVersion: 1, canReceive: true },
  memberIsActorAccount: true, vault: { assetId: USDC.id, groupId: depositFields.groupId, mandateHash: depositFields.mandateHash }, router: ROUTER, accountFactory: FACTORY, ...over,
});

export const intent = (terms: Terms = payment(), over: Partial<PaymentIntent> = {}): PaymentIntent => ({
  version: 1, intentId: hex("intent"), actorUserId: "22222222-2222-4222-8222-222222222222", idempotencyKey: "fixture-key-0001",
  network: { id: NETWORK_ID, epoch: "1" }, terms: clean(terms),
  route: { id: { PAYMENT: "ROUTER_PAY", CREATE_AND_PAY: "ROUTER_CREATE_AND_PAY", VAULT_DEPOSIT: "ROUTER_DEPOSIT", FUNDED_DEPOSIT: "ROUTER_FUNDED_DEPOSIT" }[terms.kind] as PaymentIntent["route"]["id"], contract: ROUTER },
  fee: { mode: "USDC", assetId: USDC.id, atoms: "25000", recipient: FEE_TO, quoteHash: hex("quote") },
  expiresAt: 2_000_000_120, expiresLedger: 1024, ...over,
});

const address = (value: string): Arg => ({ type: "address", value });
const i128 = (value: string): Arg => ({ type: "i128", value });
const bytes32 = (value: string): Arg => ({ type: "bytes32", value });

export const fixtureRouter: RouterPort = {
  contract: ROUTER,
  feeRecipient: FEE_TO,
  accountFactory: FACTORY,
  feeCeilings: { XLM: 50_000_000n, USDC: 10_000_000n },
  describe(i) {
    const t = i.terms;
    const token = requireAsset(t.inputAssetId).contract;
    const feeToken = requireAsset(i.fee.assetId).contract;
    const fee: Arg = { type: "struct", fields: { token: address(feeToken), amount: i128(i.fee.atoms), expires_ledger: { type: "u32", value: i.expiresLedger }, id: bytes32(i.intentId) } };
    const transfer = (of: string, from: string, to: string, atoms: string): Node => ({ contract: of, fn: "transfer", args: [address(from), address(to), i128(atoms)], sub: [] });
    const paid = transfer(feeToken, t.payer.address, i.fee.recipient, i.fee.atoms);
    if (t.kind === "PAYMENT") {
      const call = { contract: ROUTER, fn: "pay", args: [address(t.payer.address), address(token), address(t.recipient.address), i128(t.amountAtoms), fee] };
      return { call, entries: [{ signer: t.payer.address, root: { ...call, sub: [transfer(token, t.payer.address, t.recipient.address, t.amountAtoms), paid] } }] };
    }
    if (t.kind === "CREATE_AND_PAY") {
      const call = { contract: ROUTER, fn: "create_and_pay", args: [{ type: "bytes", value: t.keyData } as Arg, address(token), address(t.recipient.address), i128(t.amountAtoms), fee] };
      return { call, entries: [{ signer: t.payer.address, root: { ...call, sub: [transfer(token, t.payer.address, t.recipient.address, t.amountAtoms), paid] } }] };
    }
    const d = t.deposit;
    const nav: Arg = { type: "xdr", value: d.navQuote };
    const u64: Arg = { type: "u64", value: String(d.deadline) };
    const struct: Arg = { type: "struct", fields: { vault: address(t.recipient.address), asset: address(token), amount: i128(t.amountAtoms), min_shares: i128(d.minSharesAtoms), key: bytes32(d.depositKey), mandate_hash: bytes32(d.mandateHash), deadline: u64, quote: nav } };
    const vaultCall: Node = {
      contract: t.recipient.address, fn: "deposit",
      args: [address(t.member.address), i128(t.amountAtoms), i128(d.minSharesAtoms), bytes32(d.depositKey), bytes32(d.mandateHash), u64, nav],
      sub: [transfer(token, t.member.address, t.recipient.address, t.amountAtoms)],
    };
    if (t.kind === "VAULT_DEPOSIT") {
      const call = { contract: ROUTER, fn: "deposit", args: [address(t.member.address), struct, fee] };
      return { call, entries: [{ signer: t.member.address, root: { ...call, sub: [vaultCall, paid] } }] };
    }
    const call = { contract: ROUTER, fn: "fund_and_deposit", args: [address(t.payer.address), address(t.member.address), struct, fee] };
    return { call, entries: [
      { signer: t.payer.address, root: { ...call, sub: [transfer(token, t.payer.address, t.member.address, t.amountAtoms), paid] } },
      { signer: t.member.address, root: { ...call, sub: [vaultCall] } },
    ] };
  },
};

export const feeConfig = (over: Partial<FeeConfig> = {}): FeeConfig => ({
  version: "fixture-1",
  routes: Object.fromEntries(["ROUTER_PAY", "ROUTER_CREATE_AND_PAY", "ROUTER_DEPOSIT", "ROUTER_FUNDED_DEPOSIT"].map((r) => [r, { bidStroops: 100_000n, measurement: "fixture, not measured" }])),
  marginBps: 2000n, xlm: { floorAtoms: 1000n, capAtoms: 5_000_000n }, usdc: { floorAtoms: 1000n, capAtoms: 5_000_000n },
  maxPriceAgeSeconds: 60, maxClockSkewSeconds: 5, maxDivergenceBps: 200n, quoteTtlSeconds: 120, ledgerSeconds: 5, ...over,
});

export const prices = (now: number, a = 2_500_000n, b = 2_500_000n) =>
  [{ usdcAtomsPerXlm: a, observedAt: now, source: "fixture-a" }, { usdcAtomsPerXlm: b, observedAt: now, source: "fixture-b" }];

export const signatureValue = () => xdr.ScVal.scvString("fixture-signature");
