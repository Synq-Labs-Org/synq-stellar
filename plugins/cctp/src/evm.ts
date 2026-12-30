/**
 * Encodes the Arc burn and, separately, decodes it again word by word before anything is signed. The decoder shares
 * no code with the encoder: if either is wrong the two disagree and the burn is refused.
 */
import { Refusal } from "@sync-stellar/domain";
import { encodeFunctionData, parseAbi, parseTransaction, recoverTransactionAddress, type TransactionSerialized } from "viem";
import { ARC, STANDARD_FINALITY, STELLAR } from "./config.ts";
import { contractBytes32, forwarderHook, type Hex } from "./hook.ts";

export const tokenMessengerAbi = parseAbi([
  "function depositForBurnWithHook(uint256 amount,uint32 destinationDomain,bytes32 mintRecipient,address burnToken,bytes32 destinationCaller,uint256 maxFee,uint32 minFinalityThreshold,bytes hookData)",
]);
export const erc20Abi = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);
const BURN_SELECTOR = "779b432d";
const APPROVE_SELECTOR = "095ea7b3";

/** What the deposit intent requires. Amounts are CCTP units (6 decimals). */
export interface BurnExpectation {
  readonly amount: bigint;
  /** The per-intent receiver contract. */
  readonly receiver: string;
  readonly intentId: string;
  readonly maxFee: bigint;
  readonly feeCap: bigint;
  /** When known, the only account allowed to sign the burn. */
  readonly sender?: string;
}

export interface EvmCall {
  readonly chainId: number;
  readonly to: Hex;
  readonly value: bigint;
  readonly data: Hex;
}

export interface BurnFields {
  amount: bigint; destinationDomain: number; mintRecipient: Hex; burnToken: Hex; destinationCaller: Hex;
  maxFee: bigint; minFinalityThreshold: number; hookData: Hex;
}

export function encodeBurnCalldata(f: BurnFields): Hex {
  return encodeFunctionData({
    abi: tokenMessengerAbi, functionName: "depositForBurnWithHook",
    args: [f.amount, f.destinationDomain, f.mintRecipient, f.burnToken, f.destinationCaller, f.maxFee, f.minFinalityThreshold, f.hookData],
  });
}

function checkAmounts(e: BurnExpectation): void {
  if (e.amount <= 0n) throw new Refusal("ZERO_AMOUNT");
  if (e.maxFee < 0n || e.maxFee > e.feeCap || e.maxFee >= e.amount) throw new Refusal("CCTP_FEE_OVER_CAP");
}

export function buildBurnCall(e: BurnExpectation): EvmCall {
  checkAmounts(e);
  const forwarder = contractBytes32(STELLAR.forwarder);
  return {
    chainId: ARC.chainId, to: ARC.tokenMessenger, value: 0n,
    data: encodeBurnCalldata({
      amount: e.amount, destinationDomain: STELLAR.domain, mintRecipient: forwarder, burnToken: ARC.usdc,
      destinationCaller: forwarder, maxFee: e.maxFee, minFinalityThreshold: STANDARD_FINALITY,
      hookData: forwarderHook(e.receiver, e.intentId),
    }),
  };
}

/** Approves exactly the burn amount, so a second burn would need a second approval. */
export function buildApproveCall(e: BurnExpectation): EvmCall {
  checkAmounts(e);
  return { chainId: ARC.chainId, to: ARC.usdc, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ARC.tokenMessenger, e.amount] }) };
}

/** Manual ABI reading of burn calldata. Refuses any non-canonical layout. */
export function decodeBurnCalldata(data: string): BurnFields {
  const hex = data.toLowerCase();
  const refuse = () => new Refusal("CCTP_PREFLIGHT", { fields: "calldata" });
  if (!/^0x[0-9a-f]*$/.test(hex) || hex.slice(2, 10) !== BURN_SELECTOR) throw refuse();
  const body = hex.slice(10);
  if (body.length < 9 * 64 || body.length % 64 !== 0) throw refuse();
  const word = (i: number) => body.slice(i * 64, (i + 1) * 64);
  const uint = (i: number) => BigInt(`0x${word(i)}`);
  const u32 = (i: number) => { if (uint(i) > 0xffffffffn) throw refuse(); return Number(uint(i)); };
  if (!word(3).startsWith("0".repeat(24)) || uint(7) !== 8n * 32n) throw refuse();
  const length = uint(8);
  if (length > 4096n) throw refuse();
  const tail = body.slice(9 * 64);
  const padded = Math.ceil(Number(length) / 32) * 64;
  if (tail.length !== padded || /[^0]/.test(tail.slice(Number(length) * 2))) throw refuse();
  return {
    amount: uint(0), destinationDomain: u32(1), mintRecipient: `0x${word(2)}`, burnToken: `0x${word(3).slice(24)}`,
    destinationCaller: `0x${word(4)}`, maxFee: uint(5), minFinalityThreshold: u32(6), hookData: `0x${tail.slice(0, Number(length) * 2)}`,
  };
}

/** Refuses any difference between the call about to be signed and the intent. */
export function preflightBurn(call: EvmCall, expected: BurnExpectation): BurnFields {
  checkAmounts(expected);
  const forwarder = contractBytes32(STELLAR.forwarder);
  const hook = forwarderHook(expected.receiver, expected.intentId);
  const got = decodeBurnCalldata(call.data);
  const wrong = Object.entries({
    chain: call.chainId === ARC.chainId,
    contract: call.to.toLowerCase() === ARC.tokenMessenger.toLowerCase(),
    value: call.value === 0n,
    token: got.burnToken === ARC.usdc.toLowerCase(),
    amount: got.amount === expected.amount,
    domain: got.destinationDomain === STELLAR.domain,
    recipient: got.mintRecipient === forwarder,
    caller: got.destinationCaller === forwarder,
    hook: got.hookData === hook,
    feeCap: got.maxFee === expected.maxFee && got.maxFee <= expected.feeCap,
    finality: got.minFinalityThreshold === STANDARD_FINALITY,
  }).filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Refusal("CCTP_PREFLIGHT", { fields: wrong.join(",") });
  return got;
}

export function preflightApprove(call: EvmCall, expected: BurnExpectation): void {
  const want = `0x${APPROVE_SELECTOR}${ARC.tokenMessenger.slice(2).toLowerCase().padStart(64, "0")}${expected.amount.toString(16).padStart(64, "0")}`;
  if (call.chainId !== ARC.chainId || call.to.toLowerCase() !== ARC.usdc.toLowerCase() || call.value !== 0n || call.data.toLowerCase() !== want) {
    throw new Refusal("CCTP_PREFLIGHT", { fields: "approve" });
  }
}

/** Runs the same check on the signed bytes, immediately before broadcast. */
export async function preflightSignedBurn(raw: Hex, expected: BurnExpectation): Promise<void> {
  const tx = parseTransaction(raw);
  preflightBurn({ chainId: tx.chainId ?? 0, to: (tx.to ?? "0x") as Hex, value: tx.value ?? 0n, data: tx.data ?? "0x" }, expected);
  if (expected.sender !== undefined) {
    const from = await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized });
    if (from.toLowerCase() !== expected.sender.toLowerCase()) throw new Refusal("CCTP_PREFLIGHT", { fields: "sender" });
  }
}
