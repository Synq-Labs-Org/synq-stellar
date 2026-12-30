/**
 * LOCAL_UNIT fixtures for the swap screen. The entry is built by the server's own description of a swap
 * (packages/payments) and encoded by the Stellar SDK; the challenge is the server's own digest, so the browser's
 * decoding is checked against an independent encoder. Nothing here is deployed or signed by a real passkey.
 */
import type { SwapDto, SwapSigningPayload } from "@sync-stellar/schemas";
import { authDigest } from "../../../packages/identity/src/approval.ts";
import type { Node, PaymentIntent } from "../../../packages/payments/src/index.ts";
import { describeSwap } from "../../../packages/payments/src/swap-contract.ts";
import { intent, MEMBER, payment as terms } from "../../../packages/payments/test/fixtures.ts";
import { USDC, XLM } from "../../../packages/registry/src/index.ts";
import { TESTNET_PASSPHRASE } from "../src/lib/network.ts";
import { SWAP_POOL, type SwapAsked, type SwapPins } from "../src/lib/swaps.ts";
import { TOKENS } from "../src/lib/pins.ts";
import { CREDENTIAL, entryOf, EXPIRES, FEE_TO, NOW } from "./payment-fixtures.ts";

export { FEE_TO, MEMBER, NOW };
export const CONTRACT = "CDZKPBKHZ2H7S7MI45TYNNQRPGPHEJSXHIVA3NE65ZFO5TKRITIUIVSD";
export const SWAP_PINS: SwapPins = { contract: CONTRACT, feeRecipient: FEE_TO };

export interface Change {
  root?: (root: Node) => Node;
  expiry?: number;
  address?: string;
}

export function swapWorld(change: Change = {}, fee: { asset: "XLM" | "USDC"; atoms: string } = { asset: "XLM", atoms: "7900000" }) {
  const base = intent(terms(), { expiresAt: EXPIRES });
  const made = {
    ...base,
    route: { ...base.route, contract: CONTRACT },
    fee: { ...base.fee, assetId: (terms() as { inputAssetId: string }).inputAssetId, atoms: fee.atoms, recipient: FEE_TO },
    terms: {
      ...base.terms, kind: "SWAP", payer: { kind: "CONTRACT_C", address: MEMBER }, recipient: { kind: "CONTRACT_C", address: MEMBER, bindingVersion: 0 },
      inputAssetId: assetId("XLM"), outputAssetId: assetId("USDC"), amountAtoms: "100000000",
      swap: { minOutputAtoms: "11300000", maxOutputAtoms: "11600000", expiry: EXPIRES },
    },
  } as unknown as PaymentIntent;
  made.fee.assetId = assetId(fee.asset);
  const root = describeSwap(CONTRACT, made).entries[0]!.root;
  const changed = change.root ? change.root(root) : root;
  const entry = entryOf(change.address ?? MEMBER, changed, change.expiry ?? made.expiresLedger);
  const ids = Array<number>(1 + changed.sub.length).fill(0);
  const expiresAt = new Date(EXPIRES * 1000).toISOString();
  const payload: SwapSigningPayload = {
    swapId: made.intentId, intentHash: "ab".repeat(32), networkPassphrase: TESTNET_PASSPHRASE, expiresAt, expiresLedger: made.expiresLedger,
    signers: [{
      type: "PASSKEY", address: MEMBER, contexts: ids.length, credentialId: CREDENTIAL, unsignedEntry: entry.toXdr("base64"), contextRuleIds: ids,
      newAccount: null, expiresAt,
      publicKey: { rpId: "localhost", challenge: authDigest(entry, ids, TESTNET_PASSPHRASE).toString("base64url"), allowCredentials: [{ type: "public-key", id: CREDENTIAL }] },
    }],
  };
  const swap: SwapDto = {
    id: made.intentId, state: "QUOTED", reason: null, account: MEMBER, contract: CONTRACT, pool: SWAP_POOL, sell: "XLM", buy: "USDC",
    amountAtoms: "100000000", quotedOutputAtoms: "11350000", minOutputAtoms: "11300000", maxOutputAtoms: "11600000", slippageBps: 50,
    fee, feeRecipient: FEE_TO,
    totalLeaving: fee.asset === "XLM" ? [{ asset: "XLM", atoms: String(100000000n + BigInt(fee.atoms)) }] : [{ asset: "XLM", atoms: "100000000" }, fee],
    price: { quoted: { num: "11350000", den: "100000000" }, reflector: { num: "114", den: "1000" }, chainlink: { num: "1141", den: "10000" } },
    expiresAt, createdAt: new Date(NOW).toISOString(), receivedAtoms: null, txHash: null, closed: false, next: ["SIGN", "CANCEL"],
  };
  const asked: SwapAsked = { sell: "XLM", amountAtoms: "100000000", slippageBps: 50, feeAsset: fee.asset, maxFeeAtoms: "20000000" };
  return { swap, asked, payload, tokens: TOKENS };
}

const assetId = (coin: "XLM" | "USDC"): string => (coin === "XLM" ? XLM.id : USDC.id);
