/** What the routes call, and what the private service needs from others: the prover, the test trader and one-time addresses. */
import type { xdr } from "@stellar/stellar-sdk";
import { Refusal } from "@sync-stellar/domain";
import type {
  PrivateAddressCallPrepare, PrivateAddressCallPrepared, PrivateAddressCallSubmit, PrivateAddressCloseRequest, PrivateAddressCloseSubmit, PrivateAddressPrepared, PrivateAddressRequest, PrivateAddressSubmit, PrivateConfig, PrivateNotes, PrivatePayIn, PrivatePayInRequest, PrivatePayInResult,
  PrivateReceivingKey, PrivateRelayRequest, PrivateSend, PrivateSpend, PrivateSwapQuote, PrivateSwapQuoteRequest, PrivateSwapRequest, PutPrivateReceivingKey,
  SubmitPrivatePayIn,
} from "@sync-stellar/schemas";

/** Who asks: from the session, never from a request body. */
export interface Caller { readonly userId: string; readonly sessionHash: string }

export interface PrivatePort {
  config(): Promise<PrivateConfig>;
  notes(from: number): Promise<PrivateNotes>;
  myKey(userId: string): Promise<{ key: PrivateReceivingKey | null }>;
  putKey(caller: Caller, input: PutPrivateReceivingKey): Promise<PrivateReceivingKey>;
  contactKey(userId: string, contactId: string): Promise<PrivateReceivingKey>;
  payIn(caller: Caller, input: PrivatePayInRequest): Promise<PrivatePayIn>;
  submitPayIn(caller: Caller, input: SubmitPrivatePayIn): Promise<PrivatePayInResult>;
  relay(caller: Caller, input: PrivateRelayRequest): Promise<PrivateSend>;
  quote(caller: Caller, input: PrivateSwapQuoteRequest): Promise<PrivateSwapQuote>;
  swap(caller: Caller, input: PrivateSwapRequest): Promise<PrivateSend>;
  prepareAddress(caller: Caller, input: PrivateAddressRequest): Promise<PrivateAddressPrepared>;
  address(caller: Caller, input: PrivateAddressSubmit): Promise<PrivateSend>;
  prepareAddressCall(caller: Caller, input: PrivateAddressCallPrepare): Promise<PrivateAddressCallPrepared>;
  addressCall(caller: Caller, input: PrivateAddressCallSubmit): Promise<PrivateSend>;
  prepareAddressClose(caller: Caller, input: PrivateAddressCloseRequest): Promise<PrivateAddressPrepared>;
  closeAddress(caller: Caller, input: PrivateAddressCloseSubmit): Promise<PrivateSend>;
  notice(userId: string, contactId: string, key: string): Promise<void>;
}

const off = async (): Promise<never> => { throw new Refusal("ROUTE_NOT_FOUND"); };
/** Switched off, which is the default: every route is not found. */
export const offPrivate: PrivatePort = {
  config: off, notes: off, myKey: off, putKey: off, contactKey: off, payIn: off, submitPayIn: off, relay: off, quote: off, swap: off,
  prepareAddress: off, address: off, prepareAddressCall: off, addressCall: off, prepareAddressClose: off, closeAddress: off, notice: off,
};

/** The wallet's hashes and checks, from the prover package. 32-byte values are 64 hex characters. */
export interface Hashes {
  nullifier(nk: string, rho: string, position: number): Promise<string>;
}

export interface TraderNote { readonly position: number; readonly amount: bigint }
export interface NoteToMake { readonly asset: number; readonly amount: bigint; readonly rho: string }

/** Sync's test trader: a private wallet of its own. It never moves anything except inside `swap`. */
export interface SwapTrader {
  readonly owner: string;
  readonly viewPublic: string;
  oc(owner: string, rho: string): Promise<string>;
  leaf(asset: number, amount: bigint, oc: string): Promise<string>;
  /** Whether the trader, from its recovery code alone, finds this note in the sealed message. */
  readable(sealed: string, note: NoteToMake): boolean;
  /** Whether the asker's proof holds, before any proof is made for the trader's half. */
  verify(spend: PrivateSpend): Promise<boolean>;
  /** The notes of this asset free to spend, after reading the ledger. */
  free(asset: number): Promise<readonly TraderNote[]>;
  /**
   * The trader's half: pays `pay.amount` into the note `pay.oc` with the asker's own sealed message, keeps the change,
   * and demands the leaf `requireLeaf`. `dropped` gives the notes back if the call was never sent.
   */
  half(input: {
    readonly asset: number; readonly notes: readonly number[]; readonly pay: { readonly amount: bigint; readonly oc: string; readonly sealed: string };
    readonly receive: NoteToMake; readonly requireLeaf: string; readonly deadline: number;
  }): Promise<{ spend: PrivateSpend; dropped(): void }>;
}

/**
 * How a one-time address is made. The server signs only: begin sponsoring the new key, create it holding nothing, its
 * trustline for the test dollar if asked, and end sponsoring. Anything else these return is refused.
 */
export interface OneTimeAddresses {
  operations(input: { readonly publicKey: string; readonly relayer: string; readonly dollar: boolean }): readonly xdr.Operation[];
}
