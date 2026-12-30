/** The allowlisted quote a session is bound to, and the channel commitment bytes. */
import { createHash } from "node:crypto";
import { Address, Networks, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export const NETWORK = "stellar:testnet";
export const PASSPHRASE = Networks.TESTNET;
/** channel.wasm built from stellar-experimental/one-way-channel 25dea1b3 (`stellar contract build --locked --optimize`). Unaudited. */
export const CHANNEL_WASM_HASH = "aa38b94f6856ea32046e2cfaf60cffdb3a7cd907b3d5347d48d47eeb10505a26";

export class MppRefusal extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, string>>;
  constructor(code: string, details: Record<string, string> = {}) {
    super(`${code} ${JSON.stringify(details)}`);
    this.name = "MppRefusal";
    this.code = code;
    this.details = details;
  }
}

/** One allowlisted metered service. The contract knows none of this; it is enforced off chain by both ends. */
export interface ServiceQuote {
  readonly serviceId: string;
  /** Scheme, host and port only. Also the challenge realm (host). */
  readonly origin: string;
  readonly path: string;
  readonly network: typeof NETWORK;
  /** SEP-41 contract id. */
  readonly asset: string;
  /** G address the channel pays. */
  readonly recipient: string;
  readonly unitPriceAtoms: bigint;
  readonly maxSessionCapAtoms: bigint;
  readonly channelWasmHash: string;
  readonly minRefundWaitingLedgers: number;
  readonly expiresAt: Date;
  readonly developerRun: boolean;
}

export const resourceOf = (q: ServiceQuote): string => `${q.origin}${q.path}`;

export function sessionQuoteHash(q: ServiceQuote, capAtoms: bigint): string {
  return createHash("sha256").update(JSON.stringify([
    q.serviceId, resourceOf(q), q.network, q.asset, q.recipient, q.unitPriceAtoms.toString(), capAtoms.toString(),
    q.channelWasmHash, q.minRefundWaitingLedgers,
  ])).digest("hex");
}

export function assertQuote(q: ServiceQuote, capAtoms: bigint, now: Date): void {
  if (new URL(q.origin).origin !== q.origin || !q.path.startsWith("/")) throw new MppRefusal("QUOTE_URL_INVALID");
  if (q.network !== NETWORK) throw new MppRefusal("QUOTE_NETWORK");
  if (!StrKey.isValidContract(q.asset) || !StrKey.isValidEd25519PublicKey(q.recipient)) throw new MppRefusal("QUOTE_ADDRESS");
  if (!(q.expiresAt.getTime() > now.getTime())) throw new MppRefusal("QUOTE_EXPIRED");
  if (q.unitPriceAtoms <= 0n || capAtoms < q.unitPriceAtoms) throw new MppRefusal("CAP_BELOW_PRICE");
  if (capAtoms > q.maxSessionCapAtoms) throw new MppRefusal("CAP_OVER_ALLOWED", { cap: capAtoms.toString() });
}

/** Decimal string with 7 places, the form the SDK `amount` option takes. */
export function atomsToDecimal(atoms: bigint): string {
  return `${atoms / 10_000_000n}.${(atoms % 10_000_000n).toString().padStart(7, "0")}`;
}

/**
 * The exact bytes the contract's `prepare_commitment` returns, built locally so that no RPC answer decides what
 * is signed or verified. Parity with the deployed contract is asserted in the integration test.
 */
export function commitmentBytes(channel: string, amount: bigint): Buffer {
  const entry = (k: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val });
  return Buffer.from(xdr.ScVal.scvMap([
    entry("amount", nativeToScVal(amount, { type: "i128" })),
    entry("channel", new Address(channel).toScVal()),
    entry("domain", xdr.ScVal.scvSymbol("chancmmt")),
    entry("network", xdr.ScVal.scvBytes(hash(Buffer.from(PASSPHRASE)))),
  ]).toXDR());
}
