/**
 * The one adapter to contracts/asset-swap: its arguments, the transfers a member's signature allows below the call, its
 * receipts, its event and its settings. Nothing else in the application knows the contract's shape.
 *
 * `swap(member, recipient, request, in_idx, out_idx, exact_in, min_out, max_out, expiry, fee_idx, fee_amount)`. The
 * request ID is the intent's own ID; the fee recipient and the highest fee are fixed in the contract.
 */
import { createHash } from "node:crypto";
import { Address, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { readContract, readContractIdentity, type ChainClient } from "@sync-stellar/chain-stellar";
import { Refusal } from "@sync-stellar/domain";
import { AQUARIUS_POOL, CONCENTRATED_RELEASE_HASH, TOKEN0, TOKEN1 } from "@sync-stellar/plugin-aquarius/pins";
import { requireAsset, USDC, XLM } from "@sync-stellar/registry";
import { toScVal, type Arg, type Authorisation, type Node, type RouterPort, type Transfer } from "./authorisation.ts";
import type { ReceiptSource } from "./engine.ts";
import type { IntentTerms, PaymentIntent } from "./intent.ts";
import { transfersOf } from "./router.ts";

export const SWAP_FUNCTION = "swap";
export const SWAP_ROUTE = "ASSET_SWAP";
export type SwapTermsOf = Extract<IntentTerms, { kind: "SWAP" }>;

/** The contract as deployed and configured, and the check that a swap may still be approved or sent. */
export interface SwapPort extends Pick<RouterPort, "contract" | "feeRecipient" | "feeCeilings" | "describe">, ReceiptSource {
  /** Throws `SWAP_NOT_ELIGIBLE` when these terms may not be approved or sent now, `READ_UNAVAILABLE` when that cannot be told. */
  check(userId: string, terms: SwapTermsOf): Promise<void>;
}

export function swapTermsOf(intent: PaymentIntent): SwapTermsOf {
  const terms = intent.terms as IntentTerms;
  if (terms.kind !== "SWAP") throw new Refusal("INTENT_TERMS_INVALID", { field: "kind" });
  return terms;
}

/** The pool's token index: 0 or 1. Only the two pinned tokens have one. */
export function tokenIndex(assetId: string): 0 | 1 {
  const token = requireAsset(assetId).contract;
  if (token === TOKEN0) return 0;
  if (token === TOKEN1) return 1;
  throw new Refusal("ASSET_NOT_SUPPORTED");
}

export function swapArguments(intent: PaymentIntent): Arg[] {
  const terms = swapTermsOf(intent);
  const i128 = (value: string): Arg => ({ type: "i128", value });
  return [
    { type: "address", value: terms.payer.address }, { type: "address", value: terms.recipient.address },
    { type: "bytes32", value: intent.intentId },
    { type: "u32", value: tokenIndex(terms.inputAssetId) }, { type: "u32", value: tokenIndex(terms.outputAssetId) },
    i128(terms.amountAtoms), i128(terms.swap.minOutputAtoms), i128(terms.swap.maxOutputAtoms),
    { type: "u64", value: String(terms.swap.expiry) },
    { type: "u32", value: tokenIndex(intent.fee.assetId) }, i128(intent.fee.atoms),
  ];
}

/** Every transfer out of the member's account that the signature allows, and no other. */
export function swapSpends(intent: PaymentIntent): Transfer[] {
  const terms = swapTermsOf(intent);
  const from = terms.payer.address;
  const spends = [{ token: requireAsset(terms.inputAssetId).contract, from, to: intent.route.contract, atoms: terms.amountAtoms }];
  if (intent.fee.atoms !== "0") {
    spends.push({ token: requireAsset(intent.fee.assetId).contract, from, to: intent.fee.recipient, atoms: intent.fee.atoms });
  }
  return spends;
}

export function describeSwap(contract: string, intent: PaymentIntent): Authorisation {
  const call = { contract, fn: SWAP_FUNCTION, args: swapArguments(intent) };
  const sub: Node[] = swapSpends(intent).map((t) => ({
    contract: t.token, fn: "transfer",
    args: [{ type: "address", value: t.from }, { type: "address", value: t.to }, { type: "i128", value: t.atoms }], sub: [],
  }));
  return { call, entries: [{ signer: swapTermsOf(intent).payer.address, root: { ...call, sub } }] };
}

const NAMES = ["member", "recipient", "intentId", "inIndex", "outIndex", "amountAtoms", "minOutputAtoms", "maxOutputAtoms", "expiry", "feeIndex", "feeAtoms"];
export const swapSignedSummary = (call: Authorisation["call"]): Readonly<Record<string, string>> =>
  Object.fromEntries([["action", call.fn], ...call.args.map((arg, i) => [NAMES[i]!, arg.type === "struct" ? "" : String(arg.value)])]);

/** What the receipt holds for a call: the hash of the action's name and every argument, as the router's does. */
export const swapRequestHash = (args: readonly Arg[]): string =>
  createHash("sha256").update(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(SWAP_FUNCTION), ...args.map(toScVal)]).toXdr()).digest("hex");

/** Reads of the deployed contract: its receipt for exactly this call, and the transfers of its transaction. */
export function createSwapReceipts(client: ChainClient): ReceiptSource {
  return {
    async observe({ txHash, returnValue, receipt }) {
      const found = receipt ?? await (await client.rpc()).getTransaction(txHash);
      if (found.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Refusal("READ_FAILED", { fn: "getTransaction" });
      const closeTime = Number(found.createdAt);
      if (!Number.isSafeInteger(closeTime) || closeTime <= 0) throw new Refusal("READ_FAILED", { fn: "getTransaction" });
      const value: unknown = returnValue === null ? null : scValToNative(xdr.ScVal.fromXdr(returnValue, "base64"));
      return { transfers: transfersOf(found.events.contractEventsXdr.flat()), returnedAtoms: typeof value === "bigint" ? String(value) : null, closeTime };
    },

    async lookup(intent) {
      const member = nativeToScVal(Address.fromString(swapTermsOf(intent).payer.address));
      const id = xdr.ScVal.scvBytes(Buffer.from(intent.intentId, "hex"));
      const read = await readContract(client, intent.route.contract, "receipt", [member, id]);
      const value = read.value as { request: Uint8Array; ledger: number; amount_out: bigint } | null | undefined;
      if (!value) return { asOfLedger: read.ledger, receipt: null, txHash: null };
      const receipt = { request: Buffer.from(value.request).toString("hex"), ledger: value.ledger, sharesAtoms: String(value.amount_out) };
      return { asOfLedger: read.ledger, receipt, txHash: await writtenBy(intent.route.contract, member, id, value.ledger) };
    },
  };

  /** The transaction of the receipt's `swap` event, or null when the node no longer keeps that ledger's events. */
  async function writtenBy(contract: string, member: xdr.ScVal, id: xdr.ScVal, ledger: number): Promise<string | null> {
    const server = await client.rpc();
    const topics = [[xdr.ScVal.scvSymbol("swap").toXdr("base64"), member.toXdr("base64"), id.toXdr("base64")]];
    const found = await server.getEvents({ filters: [{ type: "contract", contractIds: [contract], topics }], startLedger: ledger, endLedger: ledger + 1, limit: 1 })
      .catch(() => null);
    return found?.events[0]?.txHash ?? null;
  }
}

export interface SwapDeployment {
  readonly contract: string;
  readonly wasmHash: string;
  readonly feeRecipient: string;
  /** The most the contract takes in each coin. */
  readonly feeCeilings: { readonly XLM: bigint; readonly USDC: bigint };
}

/** Throws unless the configured contract runs the named code and is pinned to this pool, these tokens and this fee account. */
export async function verifySwapDeployment(client: ChainClient, d: SwapDeployment): Promise<void> {
  const wrong = (field: string) => new Refusal("ENV_INVALID", { invalid: field });
  if ((await readContractIdentity(client, d.contract)).wasmHash !== d.wasmHash) throw wrong("SWAP_WASM_HASH");
  const config = (await readContract(client, d.contract, "config")).value as
    { pool: string; token0: string; token1: string; pool_code: Uint8Array; fee_to: string; fee_caps: Record<string, bigint> };
  if (config.pool !== AQUARIUS_POOL || config.token0 !== TOKEN0 || config.token1 !== TOKEN1) throw wrong("SWAP_CONTRACT");
  if (Buffer.from(config.pool_code).toString("hex") !== CONCENTRATED_RELEASE_HASH) throw wrong("SWAP_CONTRACT");
  if (config.fee_to !== d.feeRecipient) throw wrong("SWAP_FEE_RECIPIENT");
  if (config.fee_caps[requireAsset(XLM.id).contract] !== d.feeCeilings.XLM || config.fee_caps[requireAsset(USDC.id).contract] !== d.feeCeilings.USDC) throw wrong("SWAP_CONTRACT");
}

/** The pinned contract as the engine sees it, without the check of whether a swap may go now. */
export function createSwapTarget(d: SwapDeployment): Pick<SwapPort, "contract" | "feeRecipient" | "feeCeilings" | "describe"> {
  return { contract: d.contract, feeRecipient: d.feeRecipient, feeCeilings: d.feeCeilings, describe: (intent) => describeSwap(d.contract, intent) };
}
