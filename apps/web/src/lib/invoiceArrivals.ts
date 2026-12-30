/**
 * Paying an invoice from another chain. The payer's own wallet on that chain sends the two calls; this app signs
 * nothing there. Before the calls are shown they are read here, word by word, and compared with the signed invoice and
 * the address the money goes back to. The reader shares no code with the server's builder, and is tested against it.
 *
 * The receiving contract's address is recomputed here from the invoice's own terms and the released contract's code
 * hash. What cannot be checked here: the deployer is named by the server, and nothing here reads what is deployed at
 * that address. That the money reaches the business is the server's word.
 *
 * The same readers check a member's own transfer to their own account (`checkPersonalQuote`, `checkPersonalBurn`).
 */
import type { ArrivalBurn, ArrivalQuote } from "@sync-stellar/schemas";
import { ARC_CHAIN, chainByDomain, type SourceChain } from "./chains.ts";
import { assetCodeOf } from "./invoices.ts";
import { TESTNET_PASSPHRASE } from "./network.ts";
import { addressBytes } from "./signing.ts";

/** The chain an invoice is paid from, and a member's where they picked no other: Arc testnet. */
export const SOURCE = ARC_CHAIN;
/** Circle's forwarder on Stellar testnet, as the 32 bytes a burn carries. */
const FORWARDER = "3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e";
const STELLAR_DOMAIN = 27n;
/** The released receiving contract, and testnet USDC's contract on Stellar. */
export const RECEIVER_CODE_HASH = "09d0fb43f8586f69ad43379b8063cfd1d1ac0ca97e5bd2ae70fdb470f553c30f";
export const STELLAR_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const STANDARD_FINALITY = 2000n;

/** What the signed invoice and the payer fix, against which the server's calls are read. */
export interface ArrivalTerms {
  assetId: string;
  amountAtoms: string;
  /** The invoice's reference: the claim the burn names. */
  reference: string;
  /** The business's signed receiving address. */
  payee: string;
  /** Where the money goes back to: the member's own account, or the address the guest named. */
  recovery: string;
  /** Unix seconds; a payment may not be offered for longer than the invoice lasts. */
  invoiceExpiresAt: number;
  /** How long after a quote its money can still reach the invoice, as the checkout said. */
  maxHours: number;
}

const word = (value: bigint | string): string => (typeof value === "bigint" ? value.toString(16) : value.replace(/^0x/, "")).toLowerCase().padStart(64, "0");
const hexOf = (text: string): string => [...text].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** The amount in the source chain's six decimals, or null when it cannot be said exactly. */
const sourceUnits = (atoms: string): bigint | null => (BigInt(atoms) > 0n && BigInt(atoms) % 10n === 0n ? BigInt(atoms) / 10n : null);

const bytesOf = (hex: string): Uint8Array => new Uint8Array((hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));
const join = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => new Uint8Array(parts.flatMap((part) => [...part]));
const int32 = (value: number): Uint8Array => bytesOf(value.toString(16).padStart(8, "0"));
const int64 = (value: bigint): Uint8Array => bytesOf(value.toString(16).padStart(16, "0"));
const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** XDR of an address: an account (G) or a contract (C). */
const scAddress = (address: string): Uint8Array => join(address.startsWith("G") ? join(int32(0), int32(0)) : int32(1), addressBytes(address));

/** The salt and contract ID bytes the server's deployer gives a receiver with exactly these terms. */
export async function receiverAddress(r: NonNullable<NonNullable<ArrivalQuote["summary"]>["receiver"]>): Promise<{ salt: string; id: string }> {
  const address = (a: string) => join(int32(18), scAddress(a));
  const i128 = (value: string) => join(int32(10), int64(BigInt(value) >> 64n), int64(BigInt(value) & 0xffffffffffffffffn));
  // The constructor's terms as one vector, in its order.
  const salt = await sha256(join(int32(16), int32(1), int32(7), address(r.asset), address(r.recipient), int32(13), int32(32), bytesOf(r.claimId),
    i128(r.minAtoms), i128(r.maxAtoms), address(r.recovery), int32(5), int64(BigInt(r.expiresAt))));
  const networkId = await sha256(join(new TextEncoder().encode(r.networkPassphrase)));
  // HashIdPreimage 8: a contract ID from the deployer's address and the salt.
  const id = await sha256(join(int32(8), networkId, int32(0), scAddress(r.deployer), salt));
  return { salt: hex(salt), id: hex(id) };
}

export async function checkArrivalQuote(quote: ArrivalQuote, terms: ArrivalTerms, now: number): Promise<string[]> {
  const problems: string[] = [];
  const s = quote.summary;
  if (!quote.id || !quote.canBurn || !s) return ["The server gave no payment to check."];
  if (assetCodeOf(terms.assetId) !== "USDC") problems.push("Only a USDC invoice can be paid from another chain.");
  if (s.sourceChainId !== SOURCE.chainId) problems.push("It is for another source chain than Arc testnet.");
  if (quote.claimId !== terms.reference) problems.push("It is for another invoice.");
  if (s.burnAmountAtoms !== terms.amountAtoms || s.minReceivedAtoms !== terms.amountAtoms) problems.push("The amount is not the invoice's.");
  if (sourceUnits(terms.amountAtoms) === null || s.burnAmountCctp !== String(sourceUnits(terms.amountAtoms))) problems.push("The amount to send on the other chain is not the invoice's.");
  if (s.maxFeeAtoms !== "0") problems.push("A fee would be taken out of the invoice's amount.");
  if (s.payee !== terms.payee) problems.push("It does not pay the invoice's signed receiving address.");
  if (s.recovery !== terms.recovery) problems.push("Money that cannot pay would go back to another address than yours.");
  if (s.recipientType !== "RECEIVER_CONTRACT" || !/^C[A-Z2-7]{55}$/.test(s.recipientAddress)) problems.push("The money would not wait in a receiving contract.");
  if (quote.expiresAt === null || quote.expiresAt * 1000 <= now || quote.expiresAt > terms.invoiceExpiresAt
    || quote.expiresAt * 1000 > now + terms.maxHours * 3_600_000 + 300_000) problems.push("The time it is open for is not within the invoice's.");
  problems.push(...await receiverProblems(quote, { payee: terms.payee, claimId: terms.reference, atoms: terms.amountAtoms, recovery: terms.recovery }, "this invoice's"));
  return problems;
}

/** The receiving contract's terms against what they must be, and its address worked out here from them. */
async function receiverProblems(quote: ArrivalQuote, want: { payee: string; claimId: string; atoms: string; recovery: string }, whose: string): Promise<string[]> {
  const s = quote.summary!;
  const r = s.receiver;
  if (!r) return ["The receiving contract's terms were not given."];
  const problems: string[] = [];
  if (r.codeHash !== RECEIVER_CODE_HASH) problems.push("The receiving contract is not the released one.");
  if (r.networkPassphrase !== TESTNET_PASSPHRASE) problems.push("The receiving contract is on another network.");
  if (r.asset !== STELLAR_USDC || r.recipient !== want.payee || r.claimId !== want.claimId || r.minAtoms !== want.atoms
    || r.maxAtoms !== want.atoms || r.recovery !== want.recovery || r.expiresAt !== quote.expiresAt) {
    problems.push(`The receiving contract's terms are not ${whose}.`);
  } else {
    const made = await receiverAddress(r);
    if (made.salt !== r.salt || made.id !== hex(addressBytes(s.recipientAddress))) problems.push("The receiving address is not the one these terms give.");
  }
  return problems;
}

/** The two calls against the quote that passed `checkArrivalQuote`. */
export async function checkArrivalBurn(burn: ArrivalBurn, quote: ArrivalQuote, terms: ArrivalTerms, now: number): Promise<string[]> {
  const problems = await checkArrivalQuote(quote, terms, now);
  const units = sourceUnits(terms.amountAtoms);
  if (problems.length || units === null) return problems;
  return callProblems(SOURCE, burn, quote, units, terms.reference, "this invoice");
}

type Quoted = Pick<ArrivalQuote, "id" | "expiresAt"> & { summary: { recipientAddress: string } | null };

/** The two calls, word by word. `units` is the amount in the source chain's six decimals. */
function callProblems(chain: SourceChain, burn: ArrivalBurn, quote: Quoted, units: bigint, claimId: string, what: string): string[] {
  const problems: string[] = [];
  if (burn.id !== quote.id) problems.push("The calls are for another payment.");
  if (burn.chainId !== chain.chainId) problems.push("The calls are for another chain.");
  if (burn.expiresAt !== quote.expiresAt) problems.push("The calls are open for another time than was shown.");
  const approve = `0x095ea7b3${word(chain.tokenMessenger)}${word(units)}`;
  if (burn.approve.to.toLowerCase() !== chain.usdc || burn.approve.data !== approve) problems.push("The approval allows something else than exactly this amount to Circle's token messenger.");
  // depositForBurnWithHook: eight head words, then the hook's length and bytes. The hook names the receiving contract
  // and the claim.
  const receiver = quote.summary!.recipientAddress;
  const hook = `${"0".repeat(56)}${receiver.length.toString(16).padStart(8, "0")}${hexOf(receiver)}${claimId}`;
  const data = `0x779b432d${[
    units, STELLAR_DOMAIN, FORWARDER, chain.usdc, FORWARDER, 0n, STANDARD_FINALITY, 0x100n,
  ].map(word).join("")}${word(BigInt(hook.length / 2))}${hook.padEnd(Math.ceil(hook.length / 64) * 64, "0")}`;
  if (burn.burn.to.toLowerCase() !== chain.tokenMessenger || burn.burn.data !== data) {
    problems.push(`The burn is not exactly this amount, to the shown receiving contract, for ${what}.`);
  }
  return problems;
}

// ---- A member's own transfer to their own account ----

/** How long a person's receiver stays payable, and the least left of it when anything is signed. */
export const PERSONAL_SECONDS = 24 * 3600;
export const PERSONAL_MARGIN_SECONDS = 20 * 60;

export interface PersonalTerms {
  /** USDC in Stellar atoms (seven decimals), as the member typed it. */
  amountAtoms: string;
  /** The member's own passkey account: the only payee, and the only way back. */
  account: string;
  /** The chain the member picked, by Circle's number. Arc where none was picked. */
  sourceDomain?: number;
}

export async function checkPersonalQuote(quote: ArrivalQuote, terms: PersonalTerms, now: number): Promise<string[]> {
  const problems: string[] = [];
  const s = quote.summary;
  if (!quote.id || !quote.canBurn || !s || !quote.claimId) return ["The server gave no transfer to check."];
  const chain = chainByDomain(terms.sourceDomain ?? SOURCE.domain);
  if (!chain || s.sourceChainId !== chain.chainId || quote.pair?.id !== chain.pair) {
    problems.push(`It is for another chain than ${chain?.name ?? "the one you picked"}.`);
  }
  const units = sourceUnits(terms.amountAtoms);
  if (units === null || s.burnAmountAtoms !== terms.amountAtoms || s.minReceivedAtoms !== terms.amountAtoms || s.burnAmountCctp !== String(units)) {
    problems.push("The amount is not the one you entered.");
  }
  if (s.maxFeeAtoms !== "0") problems.push("A fee would be taken out of your amount.");
  if (s.payee !== terms.account) problems.push("It does not pay your own account.");
  if (s.recovery !== terms.account) problems.push("Money that cannot arrive would go back to another address than yours.");
  if (s.recipientType !== "RECEIVER_CONTRACT" || !/^C[A-Z2-7]{55}$/.test(s.recipientAddress)) problems.push("The money would not wait in a receiving contract.");
  if (quote.expiresAt === null || quote.expiresAt * 1000 <= now + PERSONAL_MARGIN_SECONDS * 1000
    || quote.expiresAt * 1000 > now + (PERSONAL_SECONDS + 300) * 1000) problems.push("The time it is open for is not the one a transfer gets.");
  problems.push(...await receiverProblems(quote, { payee: terms.account, claimId: quote.claimId, atoms: terms.amountAtoms, recovery: terms.account }, "this transfer's"));
  return problems;
}

export async function checkPersonalBurn(burn: ArrivalBurn, quote: ArrivalQuote, terms: PersonalTerms, now: number): Promise<string[]> {
  const problems = await checkPersonalQuote(quote, terms, now);
  const units = sourceUnits(terms.amountAtoms);
  if (problems.length || units === null) return problems;
  return callProblems(chainByDomain(terms.sourceDomain ?? SOURCE.domain)!, burn, quote, units, quote.claimId!, "this transfer");
}

// ---- A member's money from another chain into a group ----

/** What the member signed with their passkey before this: the burn may carry nothing else. */
export interface GroupBurnTerms {
  id: string;
  sourceDomain: number;
  amountAtoms: string;
  /** The deposit receiver and the intent the signature names. */
  receiver: string;
  claimId: string;
  /** Unix seconds, as signed. */
  expiresAt: number;
}

export function checkGroupBurn(burn: ArrivalBurn, t: GroupBurnTerms, now: number): string[] {
  const chain = chainByDomain(t.sourceDomain);
  const units = sourceUnits(t.amountAtoms);
  if (!chain || units === null) return ["This chain or amount cannot be checked here."];
  if (t.expiresAt * 1000 <= now + PERSONAL_MARGIN_SECONDS * 1000) return ["The time it is open for is nearly over."];
  return callProblems(chain, burn, { id: t.id, expiresAt: t.expiresAt, summary: { recipientAddress: t.receiver } }, units, t.claimId, "this group");
}

// ---- What this tab has started, so that a reload can still follow it ----

export interface TrackedArrival {
  id: string;
  /** A guest's own key for it; null for a member, whose session says who they are. */
  attemptKey: string | null;
}

const PREFIX = "sync.invoice.arrival.";

export function trackArrival(descriptorHash: string, arrival: TrackedArrival): void {
  try { sessionStorage.setItem(`${PREFIX}${descriptorHash}`, JSON.stringify(arrival)); } catch { /* followed until the page is left */ }
}

export function trackedArrival(descriptorHash: string): TrackedArrival | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(`${PREFIX}${descriptorHash}`) ?? "null") as TrackedArrival | null;
    return kept && /^[0-9a-f]{64}$/.test(kept.id) && (kept.attemptKey === null || /^[A-Za-z0-9_-]{43}$/.test(kept.attemptKey)) ? kept : null;
  } catch {
    return null;
  }
}

export function forgetArrival(descriptorHash: string): void {
  try { sessionStorage.removeItem(`${PREFIX}${descriptorHash}`); } catch { /* nothing was kept */ }
}

/** A guest's key for one arrival, separate from the one of a payment with a Stellar wallet. */
export function newAttemptKey(): string {
  let binary = "";
  for (const b of crypto.getRandomValues(new Uint8Array(32))) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
