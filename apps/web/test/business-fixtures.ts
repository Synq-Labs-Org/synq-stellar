/** TEST ONLY. Shapes, hashes and transactions for the invoice screens. Nothing here is imported by the app. */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type {
  BusinessDto, CheckoutDto, GuestPaymentDto, InvoiceDescriptor, InvoiceDto, InvoicePaymentDto,
} from "@sync-stellar/invoices/wire";
import { encodeDescriptor, paymentIdText, referenceText, termsText } from "@sync-stellar/invoices/wire";
import { TESTNET_NETWORK_ID } from "../src/lib/network.ts";
import { ASSET_IDS } from "../src/lib/requests.ts";
import {
  Account, Address, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, nativeToScVal, xdr,
} from "../../../packages/identity/test/sdk.ts";

export const BUSINESS = "11111111-1111-4111-8111-111111111111";
export const INVOICE = "22222222-2222-4222-8222-222222222222";
export const PAYMENT = "33333333-3333-4333-8333-333333333333";
export const MEMBER = "44444444-4444-4444-8444-444444444444";
export const OTHER_USER = "55555555-5555-4555-8555-555555555555";
export const ACCOUNT_C = StrKey.encodeContract(Buffer.alloc(32, 6));
export const GUEST_KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
export const GUEST = GUEST_KEY.publicKey();
export const STRANGER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
export const RECIPIENT_G = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
export const OTHER_G = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
export const RECIPIENT_C = StrKey.encodeContract(Buffer.alloc(32, 9));
export const OTHER_RECIPIENT_C = StrKey.encodeContract(Buffer.alloc(32, 10));
export const TX_HASH = "cd".repeat(32);
export const REFUND_HASH = "ef".repeat(32);
export const NOW_ISO = "2026-12-23T10:00:00.000Z";
export const NOW = Date.parse(NOW_ISO);
export const TITLE = "Logo design";
export const DETAILS = "Two rounds of changes.\nFinal files in PNG and SVG.";
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const XLM_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const USDC_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

export function descriptorOf(over: Partial<InvoiceDescriptor> = {}, title = TITLE, details: string | null = DETAILS): InvoiceDescriptor {
  const salt = "ab".repeat(32);
  return {
    version: 1, invoiceId: INVOICE, revision: 1, businessId: BUSINESS, businessName: "Ada Studio", number: 42,
    networkId: TESTNET_NETWORK_ID, recipient: { kind: "CLASSIC_G", address: RECIPIENT_G, bindingVersion: 1 },
    assetId: ASSET_IDS.XLM, amountAtoms: "125000000", issuedAt: "2026-12-23T09:00:00.000Z", expiresAt: "2026-12-30T09:00:00.000Z",
    salt, termsHash: sha(termsText(salt, title, details)), ...over,
  };
}

export function hashesOf(d: InvoiceDescriptor): { digest: string; reference: string } {
  const digest = sha(encodeDescriptor(d));
  return { digest, reference: sha(referenceText(digest)) };
}

const passkeyPair = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const ISSUER = passkeyPair();
/** Another passkey, for a signature that is not by the key shown. */
export const OTHER_PASSKEY = passkeyPair().privateKey;

/** A real passkey-shaped assertion over the descriptor's digest, signed with a throwaway key, as made on this test page. */
export function proofOf(d: InvoiceDescriptor, by: KeyObject = ISSUER.privateKey, on: { rpId?: string; origin?: string } = {}): CheckoutDto["issue"] {
  const jwk = ISSUER.publicKey.export({ format: "jwk" });
  const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: createHash("sha256").update(encodeDescriptor(d)).digest("base64url"),
    origin: on.origin ?? globalThis.location?.origin ?? "http://localhost", crossOrigin: false }));
  const auth = Buffer.concat([createHash("sha256").update(on.rpId ?? (globalThis.location?.hostname || "localhost")).digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
  const signature = sign("sha256", Buffer.concat([auth, createHash("sha256").update(client).digest()]), by);
  return {
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url"),
    authenticatorData: auth.toString("base64url"), clientDataJSON: client.toString("base64url"), signature: signature.toString("base64url"), tie: "SERVER_ASSERTED",
  };
}

/** The receipt a paid checkout carries: exactly the signed terms, unless a test says otherwise. */
export function receiptOf(d: InvoiceDescriptor, over: Partial<NonNullable<CheckoutDto["receipt"]>> = {}): NonNullable<CheckoutDto["receipt"]> {
  return { assetId: d.assetId, amountAtoms: d.amountAtoms, toAddress: d.recipient.address, txHash: TX_HASH, ledger: 77, paidAt: "2026-12-23T10:02:00.000Z", exception: null, ...over };
}

/** The ID a member's payment of this signed invoice must have, at this attempt. */
export const memberIntentId = (d: InvoiceDescriptor, attempt = 1): string => sha(paymentIdText(hashesOf(d).digest, attempt));

export function checkoutOf(d: InvoiceDescriptor = descriptorOf(), over: Partial<CheckoutDto> = {}, title = TITLE, details: string | null = DETAILS): CheckoutDto {
  const { digest, reference } = hashesOf(d);
  return {
    businessName: d.businessName, verified: false, number: d.number, title, details, networkId: d.networkId,
    assetId: d.assetId, amountAtoms: d.amountAtoms, recipient: d.recipient, expiresAt: d.expiresAt, status: "ISSUED",
    descriptor: d, descriptorHash: digest, reference, guestCheckout: true, issue: proofOf(d), receipt: null, heldUntil: null, arrivals: null, ...over,
  };
}

export function invoiceOf(d: InvoiceDescriptor = descriptorOf(), over: Partial<InvoiceDto> = {}, title = TITLE, details: string | null = DETAILS): InvoiceDto {
  const { digest, reference } = hashesOf(d);
  return {
    id: d.invoiceId, businessId: d.businessId, number: d.number, revision: d.revision, replaces: null, title, details, expiresInSeconds: 604_800,
    assetId: d.assetId, amountAtoms: d.amountAtoms, createdAt: "2026-12-23T08:55:00.000Z", issuedAt: d.issuedAt,
    expiresAt: d.expiresAt, status: "ISSUED", descriptor: d, descriptorHash: digest, reference, payments: [], openExceptions: 0,
    links: [], notice: null, bridgeLateUntil: null, ...over,
  };
}

export function draftInvoiceOf(d: InvoiceDescriptor = descriptorOf(), over: Partial<InvoiceDto> = {}): InvoiceDto {
  return invoiceOf(d, { issuedAt: null, expiresAt: null, status: "DRAFT", descriptor: null, descriptorHash: null, reference: null, ...over });
}

export function businessOf(over: Partial<BusinessDto> = {}): BusinessDto {
  return {
    id: BUSINESS, name: "Ada Studio", roles: ["OWNER", "BILLING", "WALLET"], createdAt: "2026-12-20T09:00:00.000Z",
    receiving: { kind: "CLASSIC_G", address: RECIPIENT_G, bindingVersion: 1 }, verified: false,
    members: [{ userId: MEMBER, roles: ["OWNER", "BILLING", "WALLET"] }], ...over,
  };
}

export function paymentRowOf(d: InvoiceDescriptor = descriptorOf(), over: Partial<InvoicePaymentDto> = {}): InvoicePaymentDto {
  return {
    id: PAYMENT, assetId: d.assetId, amountAtoms: d.amountAtoms, fromAddress: OTHER_G, toAddress: d.recipient.address,
    txHash: TX_HASH, ledger: 123456, paidAt: "2026-12-23T09:30:00.000Z", settles: true, exception: null,
    resolution: null, refundTo: OTHER_G, refundTxHash: null, note: null, ...over,
  };
}

export function amountString(atoms: string): string {
  const digits = atoms.padStart(8, "0");
  const whole = digits.slice(0, -7);
  const fraction = digits.slice(-7);
  return `${whole}.${fraction}`;
}
export const ATOMS_12_5 = "125000000";

export interface ClassicOpts {
  from?: Keypair;
  to?: string;
  assetId?: string;
  atoms?: string;
  reference: string;
  validUntil: string;
  memo?: Memo;
  destination?: string;
}

/** A signed classic payment from the guest to the merchant, as a wallet would return it. */
export function classicPayment(opts: ClassicOpts): { xdr: string; txHash: string } {
  const key = opts.from ?? GUEST_KEY;
  const asset = opts.assetId === ASSET_IDS.XLM ? Asset.native() : new Asset("USDC", USDC_ISSUER);
  const tx = new TransactionBuilder(new Account(key.publicKey(), "1"), {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: Math.floor(Date.parse(opts.validUntil) / 1000) },
  })
    .addOperation(Operation.payment({ destination: opts.destination ?? opts.to ?? RECIPIENT_G, asset, amount: amountString(opts.atoms ?? ATOMS_12_5) }))
    .addMemo(opts.memo ?? Memo.hash(opts.reference))
    .build();
  tx.sign(key);
  return { xdr: tx.toXDR(), txHash: Buffer.from(tx.hash()).toString("hex") };
}

export interface TransferOpts {
  assetContract?: string;
  from?: string;
  to?: string;
  atoms?: string;
  reference: string;
  validUntil: string;
  withData?: boolean;
  /** How the source account's authorization is listed; `simulate` lists it, as a real simulation does. */
  fee?: string;
  auth?: "source" | "none" | "other-call" | "nested";
}

/** A signed token transfer from the guest's account to the merchant's contract address. */
export function contractTransfer(opts: TransferOpts): { xdr: string; txHash: string } {
  const from = opts.from ?? GUEST;
  const to = opts.to ?? RECIPIENT_C;
  const contract = opts.assetContract ?? XLM_CONTRACT;
  const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(),
    functionName: "transfer",
    args: [
      xdr.ScVal.scvAddress(Address.fromString(from).toScAddress()),
      xdr.ScVal.scvAddress(Address.fromString(to).toScAddress()),
      nativeToScVal(BigInt(opts.atoms ?? ATOMS_12_5), { type: "i128" }),
    ],
  }));
  const args = (amount: string) => new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(),
    functionName: "transfer",
    args: [
      xdr.ScVal.scvAddress(Address.fromString(from).toScAddress()),
      xdr.ScVal.scvAddress(Address.fromString(to).toScAddress()),
      nativeToScVal(BigInt(amount), { type: "i128" }),
    ],
  });
  const invocation = (amount: string, sub: xdr.SorobanAuthorizedInvocation[] = []) => new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args(amount)), subInvocations: sub,
  });
  const atoms = opts.atoms ?? ATOMS_12_5;
  const how = opts.auth ?? "source";
  const auth = how === "none" ? [] : [new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: how === "other-call" ? invocation("999999999999") : invocation(atoms, how === "nested" ? [invocation(atoms)] : []),
  })];
  const builder = new TransactionBuilder(new Account(GUEST, "1"), {
    fee: opts.fee ?? "100000", networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: Math.floor(Date.parse(opts.validUntil) / 1000) },
  })
    .addOperation(Operation.invokeHostFunction({ func: fn, auth }));
  if (opts.withData) {
    // What a token transfer's footprint really holds: the contract's instance and the balances, keyed by a vector.
    const data = (key: xdr.ScVal) => xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent,
    }));
    const balance = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), xdr.ScVal.scvAddress(Address.fromString(to).toScAddress())]);
    builder.setSorobanData(new SorobanDataBuilder().setReadOnly([data(xdr.ScVal.scvLedgerKeyContractInstance())])
      .setReadWrite([data(balance)]).setResourceFee(12345n).build());
  }
  const tx = builder.build();
  tx.sign(GUEST_KEY);
  return { xdr: tx.toXDR(), txHash: Buffer.from(tx.hash()).toString("hex") };
}

export function guestPaymentOf(d: InvoiceDescriptor, over: Partial<GuestPaymentDto> = {}, validUntil = "2026-12-23T10:05:00.000Z"): GuestPaymentDto {
  const { reference } = hashesOf(d);
  const built = d.recipient.kind === "CONTRACT_C"
    ? contractTransfer({ reference, validUntil, to: d.recipient.address, assetContract: d.assetId === ASSET_IDS.XLM ? XLM_CONTRACT : USDC_CONTRACT, atoms: d.amountAtoms, withData: true })
    : classicPayment({ reference, validUntil, to: d.recipient.address, assetId: d.assetId, atoms: d.amountAtoms });
  return { xdr: built.xdr, txHash: built.txHash, validUntil, ...over };
}
