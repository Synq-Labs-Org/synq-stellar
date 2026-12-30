/**
 * Sending your own USDC to an address on another chain. The passkey signs twice: first it lets Circle's token messenger
 * take exactly the amount, then it burns it. Before either, the call is rebuilt here from what is on screen and from
 * addresses fixed in this build, and the bytes to be signed must be that call.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import type { Departure, DepartureSigning, SubmitSignatureRequest } from "@sync-stellar/schemas";
import { parseDecimal, USDC_DECIMALS } from "./amount.ts";
import { chainByDomain } from "./chains.ts";
import { currentLedger } from "./chain-read.ts";
import { TESTNET_NETWORK_ID } from "./network.ts";
import { TOKENS } from "./pins.ts";
import { signPrepared } from "./signing.ts";

/** Circle's token messenger on Stellar testnet. */
export const STELLAR_TOKEN_MESSENGER = "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP";
/** "cctp-forward", padded: asks Circle to mint on the other side. */
const FORWARD_HOOK = "636374702d666f72776172640000000000000000000000000000000000000000";
const STELLAR_DOMAIN_FINALITY = "2000";
/** Never signed away as a fee, whatever a server says: 2 USDC. */
export const MAX_FEE_ATOMS = 2n * 10n ** 7n;
/** An allowance may stand about four hours; a little over is allowed for the ledgers passing. */
const MAX_APPROVAL_LEDGERS = 3000;

export interface Sending {
  /** The member's own account. */
  account: string;
  domain: number;
  recipient: string;
  /** What leaves the account: the typed amount cut to six decimals. */
  amountAtoms: string;
  /** The fee shown, which is the most that may be taken. */
  feeAtoms: string;
}

export class Differs extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join(" "));
    this.problems = problems;
  }
}

/** The typed amount as it will leave the account, or null. A seventh decimal stays behind. */
export function sendableAtoms(text: string): string | null {
  const typed = parseDecimal(text, USDC_DECIMALS);
  const atoms = typed === null ? 0n : typed - (typed % 10n);
  return atoms > 0n ? String(atoms) : null;
}

/** The address with its capitals as EIP-55 sets them: a mistyped letter then shows. */
export function checksummed(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hash = keccak_256(new TextEncoder().encode(lower));
  return `0x${[...lower].map((c, i) => (((i % 2 ? hash[i >> 1]! : hash[i >> 1]! >> 4) & 15) >= 8 ? c.toUpperCase() : c)).join("")}`;
}

export type AddressProblem = "SHAPE" | "EMPTY" | "CONTRACT" | "CHECKSUM" | null;
/** What can be said of an address before the server is asked. The server also checks its checksum. */
export function addressProblem(text: string, domain: number): AddressProblem {
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) return "SHAPE";
  if (BigInt(text) <= 0xffffn) return "EMPTY";
  const chain = chainByDomain(domain);
  if (chain && [chain.usdc, chain.tokenMessenger, chain.messageTransmitter].includes(text.toLowerCase())) return "CONTRACT";
  return checksummed(text) === text ? null : "CHECKSUM";
}

/** The server's terms against what was typed. */
export function termProblems(d: Departure, want: Omit<Sending, "account" | "feeAtoms">): string[] {
  const found: string[] = [];
  if (d.domain !== want.domain || d.chainId !== chainByDomain(want.domain)?.chainId) found.push("It is for another chain.");
  if (d.recipient !== want.recipient) found.push("It is for another address.");
  if (d.amountAtoms !== want.amountAtoms) found.push("The amount is not the one you entered.");
  if (BigInt(d.feeAtoms) > MAX_FEE_ATOMS || BigInt(d.feeAtoms) >= BigInt(d.amountAtoms)) found.push("The fee is higher than this app allows.");
  if (BigInt(d.arrivesAtoms) !== BigInt(d.amountAtoms) - BigInt(d.feeAtoms)) found.push("The figures do not add up.");
  return found;
}

const word = (evm: string): string => evm.slice(2).toLowerCase().padStart(64, "0");

/** Every difference between the call to be signed and the one this screen stands for. `ledger` is only for the approval. */
export function signingProblems(s: DepartureSigning, step: "APPROVE" | "BURN", t: Sending, ledger: number | null): string[] {
  const found: string[] = [];
  const call = s.invocation;
  if (s.step !== step) found.push("The server prepared another step.");
  if (s.networkId !== TESTNET_NETWORK_ID) found.push("The request is not for Stellar testnet.");
  if (call.subInvocations.length) found.push("It would also move money, which this does not.");
  const want: [string, string][] = step === "APPROVE"
    ? [["address", t.account], ["address", STELLAR_TOKEN_MESSENGER], ["i128", t.amountAtoms]]
    : [["address", t.account], ["i128", t.amountAtoms], ["u32", String(t.domain)], ["bytes32", word(t.recipient)], ["address", TOKENS.USDC],
      ["bytes32", "0".repeat(64)], ["i128", t.feeAtoms], ["u32", STELLAR_DOMAIN_FINALITY], ["bytes32", FORWARD_HOOK]];
  if (call.contract !== (step === "APPROVE" ? TOKENS.USDC : STELLAR_TOKEN_MESSENGER)) found.push("The contract called is not the expected one.");
  if (call.function !== (step === "APPROVE" ? "approve" : "deposit_for_burn_with_hook")) found.push("The action to be signed is another.");
  if (call.args.length !== want.length + (step === "APPROVE" ? 1 : 0)) found.push("The number of values to be signed differs.");
  else {
    if (want.some(([type, value], i) => call.args[i]!.type !== type || call.args[i]!.value !== value)) {
      found.push("The amount, fee, address or chain to be signed differs from what is shown.");
    }
    if (step === "APPROVE") {
      const until = call.args[3]!;
      if (until.type !== "u32" || ledger === null || Number(until.value) > ledger + MAX_APPROVAL_LEDGERS) found.push("The allowance would stand for too long.");
    }
  }
  return found;
}

/** Checks, then asks the passkey. Nothing reaches the authenticator when anything differs. */
export async function signDeparture(s: DepartureSigning, step: "APPROVE" | "BURN", t: Sending): Promise<SubmitSignatureRequest> {
  // An approval's end is a ledger number: how far off it is comes from the network, not from the server.
  const ledger = step === "APPROVE" ? await currentLedger() : null;
  const found = signingProblems(s, step, t, ledger);
  if (found.length) throw new Differs(found);
  return signPrepared(s);
}
