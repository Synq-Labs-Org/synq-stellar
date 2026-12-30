/**
 * LOCAL_UNIT fixtures for the payment screens. The entries are built by the server's own description of a payment
 * (packages/payments fixtures, not the router's ABI) and encoded by the Stellar SDK; the challenge is computed by the
 * server's own digest (packages/identity), so the browser's decoding is checked against an independent encoder.
 * Nothing here is deployed, signed by a real wallet or passkey, or evidence of anything on a network.
 */
import type { PaymentDto, PaymentSigningPayload } from "@sync-stellar/schemas";
import { Address, xdr } from "../../../packages/payments/node_modules/@stellar/stellar-sdk/lib/esm/index.js";
import { authDigest } from "../../../packages/identity/src/approval.ts";
import { signedSummary, toScVal } from "../../../packages/payments/src/authorisation.ts";
import type { Node, PaymentIntent, Terms } from "../../../packages/payments/src/index.ts";
import {
  createAndPay, FACTORY, FEE_TO, fixtureRouter, FRIEND, fundedDeposit, intent, KEY_DATA, MEMBER, payment as terms, ROUTER, VAULT, WALLET,
} from "../../../packages/payments/test/fixtures.ts";
import { requireAsset } from "../../../packages/registry/src/index.ts";
import type { Asked } from "../src/lib/asked.ts";
import type { Context } from "../src/lib/paymentCheck.ts";
import type { Pins } from "../src/lib/pins.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";

export { FACTORY, FEE_TO, FRIEND, MEMBER, ROUTER, VAULT, WALLET };
export const PINS: Pins = { router: ROUTER, factory: FACTORY, feeRecipient: FEE_TO };
export const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
export const EXPIRES = NOW / 1000 + 120;
export const PERSON = "99999999-1111-4111-8111-999999999999";
export const GROUP_ID = "11111111-1111-4111-8111-111111111111";

const i128 = (value: string) => toScVal({ type: "i128", value });
/** The vault's quote in the shape of the contract's NavQuote. */
const NAV_QUOTE = xdr.ScVal.scvMap(Object.entries({ ledger: xdr.ScVal.scvU32(1000), liabilities: i128("0"), total_shares: i128("0") })
  .map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val }))).toXdr("base64");

export type Kind = "pay" | "create" | "wallet" | "deposit";
/** What a test may change before the entry is built: the trees are the server's word, the rest stays honest. */
export interface Change {
  /** The payment's ID, when something else than the fixture decides it (an invoice does). */
  intentId?: string;
  root?: (root: Node, signer: string) => Node;
  nonce?: bigint;
  expiry?: number;
  signer?: string;
}

const invocation = (node: Node): xdr.SorobanAuthorizedInvocation => new xdr.SorobanAuthorizedInvocation({
  function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(node.contract).toScAddress(), functionName: node.fn, args: node.args.map(toScVal),
  })),
  subInvocations: node.sub.map(invocation),
});

export function entryOf(address: string, root: Node, expiry: number, nonce = 7n): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: Address.fromString(address).toScAddress(), nonce, signatureExpirationLedger: expiry, signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: invocation(root),
  });
}

const count = (node: Node): number => 1 + node.sub.reduce((n, s) => n + count(s), 0);
export const CREDENTIAL = Buffer.from(KEY_DATA.slice(130), "hex").toString("base64url");

export function world(kind: Kind = "pay", change: Change = {}) {
  const funded = fundedDeposit() as Extract<Terms, { kind: "FUNDED_DEPOSIT" }>;
  const made: Record<Kind, Terms> = {
    pay: terms(), create: createAndPay(), wallet: terms({ payer: { kind: "CLASSIC_G", address: WALLET } } as Partial<Terms>), deposit: { ...funded, deposit: { ...funded.deposit, navQuote: NAV_QUOTE, deadline: EXPIRES + 600 } },
  };
  const t = made[kind];
  const i: PaymentIntent = intent(t, { expiresAt: EXPIRES, ...(change.intentId ? { intentId: change.intentId } : {}) });
  const description = fixtureRouter.describe(i);
  const passkeySignerAddress = "member" in t ? t.member.address : t.payer.address;
  const wallet = t.payer.kind === "CLASSIC_G";
  const usdc = requireAsset(i.fee.assetId).contract;
  const built = description.entries.map(({ signer, root }) => {
    const changed = change.root ? change.root(root, signer) : root;
    const address = change.signer ?? signer;
    return { signer, address, root: changed, entry: entryOf(address, changed, change.expiry ?? i.expiresLedger, change.nonce) };
  });
  const expiresAt = new Date(EXPIRES * 1000).toISOString();
  const signers: PaymentSigningPayload["signers"] = built.map(({ signer, entry, root }) => {
    if (wallet && signer === t.payer.address) {
      return { type: "WALLET", address: signer, contexts: count(root), unsignedEntry: entry.toXdr("base64"), signatureExpirationLedger: i.expiresLedger };
    }
    const ids = Array<number>(count(root)).fill(0);
    return {
      type: "PASSKEY", address: signer, contexts: count(root), credentialId: CREDENTIAL, unsignedEntry: entry.toXdr("base64"), contextRuleIds: ids,
      newAccount: kind === "create" ? { factory: FACTORY, keyData: KEY_DATA } : null, expiresAt,
      publicKey: { rpId: "localhost", challenge: authDigest(entry, ids, TESTNET_PASSPHRASE).toString("base64url"), allowCredentials: [{ type: "public-key", id: CREDENTIAL }] },
    };
  });
  const to = "member" in t ? VAULT : FRIEND;
  const paymentDto: PaymentDto = {
    id: i.intentId, kind: kind === "deposit" ? "GROUP_DEPOSIT" : "PAYMENT", activatesAccount: kind === "create", state: "QUOTED", reason: null,
    source: { type: wallet ? "WALLET" : "ACCOUNT", address: t.payer.address },
    payee: kind === "deposit" ? { type: "GROUP", address: VAULT, personId: null, groupId: GROUP_ID, name: "Lisbon trip fund" }
      : { type: "PERSON", address: to, personId: PERSON, groupId: null, name: "Ravi Example" },
    asset: "USDC", amountAtoms: "50000000", feeMode: "USDC", maxFeeAtoms: "10000000", fee: { asset: "USDC", atoms: i.fee.atoms },
    expiresAt, createdAt: new Date(NOW).toISOString(), txHash: null, closed: false, next: ["SIGN", "CANCEL"],
  };
  const asked: Asked = {
    kind: paymentDto.kind, asset: "USDC", atoms: "50000000", feeMode: "USDC", maxFeeAtoms: "10000000", wallet: wallet ? WALLET : null,
    ...(kind === "deposit" ? { groupId: GROUP_ID } : { personId: PERSON }),
  };
  const summary = signedSummary(description.call);
  const payload = {
    paymentId: i.intentId, intentHash: "ab".repeat(32), networkPassphrase: TESTNET_PASSPHRASE, expiresAt, expiresLedger: i.expiresLedger, ledger: i.expiresLedger - 24,
    shown: {
      signed: {
        ...summary, action: description.call.fn, expiresLedger: String(i.expiresLedger), feeTokenContract: usdc,
        ...(kind === "deposit" ? { vault: VAULT } : {}),
      } as PaymentSigningPayload["shown"]["signed"],
      notSigned: { quoteExpiresAt: String(EXPIRES) },
    },
    signers,
  } satisfies PaymentSigningPayload;
  const context: Context = { payment: paymentDto, asked, account: passkeySignerAddress === WALLET ? null : wallet ? MEMBER : passkeySignerAddress, vault: kind === "deposit" ? VAULT : null, now: NOW };
  return { payload, context, payment: paymentDto, asked, intent: i, description };
}
