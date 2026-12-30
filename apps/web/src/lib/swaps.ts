/**
 * The only gate before a passkey is asked to sign a swap. The authorization entry is decoded here and compared with
 * what is on screen, with what the member typed, with the contract and pool fixed in this build and with the member's
 * own account. The server's word is not enough for any of it. Any difference, extra call or missing part refuses.
 */
import { TESTNET_SWAP, type CreateSwapRequest, type SwapDto, type SwapSigningPayload } from "@sync-stellar/schemas";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { checkSignatureLife, Mismatch, passkeyOf, type Checked, type PasskeySigner } from "./paymentCheck.ts";
import { TOKENS } from "./pins.ts";
import { decodeEntry, type Call, type Value } from "./signing.ts";

export const SWAP_POOL = TESTNET_SWAP.pool;
/** The swap contract and who takes the fee, fixed in this build and never taken from the server. */
export interface SwapPins { contract: string; feeRecipient: string }
let pins: SwapPins | null = { contract: TESTNET_SWAP.contract, feeRecipient: TESTNET_SWAP.feeRecipient };
export const swapPins = (): SwapPins | null => pins;
export function setSwapPins(next: SwapPins | null): void {
  pins = next;
}

/** The pool's own order of the two tokens. */
const INDEX = { USDC: 0, XLM: 1 } as const;
/** How far either source may sit from the price signed for, as the server holds it. */
const PRICE_LIMIT_BPS = 200n;
/** The contract allows five minutes; a little more for a browser clock that runs behind. */
const MAX_LIFE_MS = 6 * 60_000;

/** What the member typed, kept for this tab. A swap this tab did not start is not signed here. */
export type SwapAsked = CreateSwapRequest;
const KEY = "sync.swaps.asked";
const load = (): Record<string, SwapAsked> => {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Record<string, SwapAsked>; } catch { return {}; }
};
export const swapAsked = (id: string): SwapAsked | null => load()[id] ?? null;
export function rememberSwap(id: string, asked: SwapAsked): void {
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...load(), [id]: asked })); } catch { /* it will refuse to sign */ }
}

const no = (problem: string): never => { throw new Mismatch([problem]); };

/** The request as typed, against the swap the screen shows. */
export function swapProblems(swap: SwapDto, asked: SwapAsked | null): string[] {
  if (!asked) return ["This swap was not started in this tab, so what you asked for cannot be checked. Cancel it and start again."];
  const found: string[] = [];
  if (swap.sell !== asked.sell || swap.buy === swap.sell) found.push("The coins differ from the ones you chose.");
  if (swap.amountAtoms !== asked.amountAtoms) found.push("The amount differs from what you entered.");
  if (swap.slippageBps !== asked.slippageBps) found.push("The price movement allowed differs from the one you chose.");
  if (!swap.fee || swap.fee.asset !== asked.feeAsset) found.push("The fee is in another coin than you chose.");
  if (swap.fee && BigInt(swap.fee.atoms) > BigInt(asked.maxFeeAtoms)) found.push("The fee is above the limit you set.");
  return found;
}

/** The amounts and prices on screen must hang together: a minimum far below the quote or either source is refused. */
function boundsProblem(swap: SwapDto): string | null {
  const [amount, quoted, min, max] = [swap.amountAtoms, swap.quotedOutputAtoms, swap.minOutputAtoms, swap.maxOutputAtoms].map(BigInt) as [bigint, bigint, bigint, bigint];
  if (!(min > 0n && min <= quoted && quoted <= max)) return "The least, expected and most amounts do not hang together.";
  if (min * 10_000n < quoted * BigInt(10_000 - swap.slippageBps)) return "The least you would receive allows more price movement than you chose.";
  for (const source of [swap.price.reflector, swap.price.chainlink]) {
    if (min * BigInt(source.den) * 10_000n < amount * BigInt(source.num) * (10_000n - PRICE_LIMIT_BPS)) {
      return "The least you would receive is too far below a price source.";
    }
  }
  return null;
}

export interface SwapContext { swap: SwapDto; asked: SwapAsked | null; account: string | null; now: number }

const address = (v: string): Value => ({ t: "address", v });
const i128 = (v: string): Value => ({ t: "i128", v });
const u32 = (v: number): Value => ({ t: "u32", v: String(v) });
const transfer = (token: string, from: string, to: string, atoms: string): Call =>
  ({ contract: token, fn: "transfer", args: [address(from), address(to), i128(atoms)], sub: [] });

export async function checkSwap(payload: SwapSigningPayload, context: SwapContext, host = globalThis.location?.hostname): Promise<Checked> {
  const { swap, asked, account, now } = context;
  const problems = swapProblems(swap, asked);
  if (problems.length) throw new Mismatch(problems);
  const pinned = swapPins() ?? no("This app does not yet know which swap contract is genuine, so it signs nothing. Swaps stay off until it is reviewed.");
  const fee = swap.fee ?? no("There is no exact fee yet.");
  if (payload.swapId !== swap.id) no("The request is for another swap.");
  if (payload.networkPassphrase !== TESTNET_PASSPHRASE) no("The request is not for Stellar testnet.");
  if (swap.contract !== pinned.contract) no("The contract is not this app's swap contract.");
  if (swap.pool !== SWAP_POOL) no("The pool is not the pinned one.");
  if (swap.feeRecipient !== pinned.feeRecipient) no("The fee goes to somebody this app does not know.");
  if (!account || swap.account !== account) no("This is not your account.");
  const bounds = boundsProblem(swap);
  if (bounds) no(bounds);
  const until = Date.parse(swap.expiresAt);
  const expires = Date.parse(payload.expiresAt);
  if (!(expires > now) || !(until > now)) no("This quote has expired.");
  if (expires > until) no("The approval would stay usable after the quote ran out.");
  if (until - now > MAX_LIFE_MS) no("The approval would stay usable for too long.");

  const signer: PasskeySigner = payload.signers[0]?.type === "PASSKEY" && payload.signers.length === 1
    ? payload.signers[0] : no("A swap is signed by your passkey and nothing else.");
  if (signer.address !== account) no("Another account is asked to swap.");
  if (signer.newAccount !== null) no("The request would create an account that is not shown.");
  const entry = decodeEntry(signer.unsignedEntry ?? no("The server did not send the entry to check, so nothing is signed."));
  if (entry.address !== account) no("The entry to sign is for another account.");
  if (entry.expiryLedger !== payload.expiresLedger) no("The signature would stay valid until another ledger than shown.");

  const feePaid = BigInt(fee.atoms) > 0n;
  const sub = [
    transfer(TOKENS[swap.sell], account!, pinned.contract, swap.amountAtoms),
    ...(feePaid ? [transfer(TOKENS[fee.asset], account!, pinned.feeRecipient, fee.atoms)] : []),
  ];
  if (entry.contexts !== 1 + sub.length || signer.contexts !== entry.contexts) no("The number of calls differs.");
  if (entry.root.contract !== pinned.contract) no("The contract called is not this app's swap contract.");
  if (entry.root.fn !== "swap") no("The contract function is not \"swap\".");
  const args: Value[] = [
    address(account!), address(account!), { t: "bytes", v: swap.id }, u32(INDEX[swap.sell]), u32(INDEX[swap.buy]), i128(swap.amountAtoms),
    i128(swap.minOutputAtoms), i128(swap.maxOutputAtoms), { t: "u64", v: String(until / 1000) }, u32(INDEX[fee.asset]), i128(fee.atoms),
  ];
  if (JSON.stringify(entry.root.args) !== JSON.stringify(args)) no("The arguments of the call differ from the swap shown.");
  if (JSON.stringify(entry.root.sub) !== JSON.stringify(sub)) no("The transfers being authorised are not exactly the amount and fee shown.");

  const passkey = await passkeyOf(signer, entry, payload, host, now);
  await checkSignatureLife(payload.expiresLedger, payload.expiresAt, now);
  return {
    passkey,
    wallet: null,
    signed: [
      ["You give and receive with the account", account!],
      ["Given (atoms) and token contract", `${swap.amountAtoms} of ${TOKENS[swap.sell]}`],
      ["Least and most received (atoms)", `${swap.minOutputAtoms} to ${swap.maxOutputAtoms} of ${TOKENS[swap.buy]}`],
      ["Fee (atoms), token contract and who receives it", `${fee.atoms} of ${TOKENS[fee.asset]} to ${pinned.feeRecipient}`],
      ["Swap reference", swap.id],
      ["Refused by the contract after", swap.expiresAt],
      ["Contract and function", `${pinned.contract} swap`],
    ],
  };
}

/** Why swaps cannot be had right now, in plain words. */
const REASONS: Record<string, string> = {
  ROUTE_DISABLED: "Swaps are switched off.",
  SWAP_CONTRACT_NOT_DEPLOYED: "Swaps are not set up yet.",
  PRICE_STALE: "A price source is out of date.",
  PRICE_DIVERGENCE: "The two price sources disagree.",
  CODE_MISMATCH: "The pool's operator changed its code, so swaps are stopped. Nothing is wrong with your account.",
  POOL_KILLED: "The pool has stopped swapping.",
  THIN_POOL: "The pool cannot take a swap of this size.",
  QUOTE_TOO_LOW: "The pool's price is too far from the price sources.",
  QUOTE_TOO_HIGH: "The pool's price is too far from the price sources.",
  QUOTE_MOVED: "The pool's price moved. Start again for a new quote.",
  PRICE_MOVED: "The market price moved. Start again for a new quote.",
  READ_FAILED: "The pool or a price source did not answer.",
};
export const swapReason = (code: string): string => REASONS[code] ?? "The pool or the swap contract cannot be used right now.";
