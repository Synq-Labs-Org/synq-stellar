/** What the private wallet shows and what it keeps. Nothing here holds a secret. */
import type { RouteBody, RouteName, RouteResponse, PrivateConfig } from "@sync-stellar/schemas";
import type { PrivateProver } from "@sync-stellar/private-wallet/prover";
import type { CallOptions } from "../api.ts";
import type { PrivateError } from "./errors.ts";
import type { Chain } from "./chain.ts";
import type { Store } from "./store.ts";
import type { AssetId } from "./pins.ts";

export type Api = <N extends RouteName>(name: N, options?: CallOptions<N>) => Promise<RouteResponse<N>>;
export type { RouteBody };

export interface Assertion { credentialId: string; clientDataJSON: string; authenticatorData: string; signature: string }
/** What only the person can do. */
export interface Signer {
  passkey(digest: Uint8Array<ArrayBuffer>, rpId: string, credentialId?: string): Promise<Assertion>;
  /** The passkey confirmation of one change to the account, good for five minutes. */
  confirm(step: { action: "PRIVATE_MEMBER"; target: string }): Promise<void>;
  /** An outside wallet's SEP-53 signature of the message made for the address it connects. */
  wallet(message: (address: string) => string): Promise<{ address: string; signature: string }>;
}

export interface ClientDeps {
  userId: string;
  api: Api;
  chain: Chain;
  prover: PrivateProver;
  verifyingKey(): Promise<Uint8Array>;
  store: Store;
  signer: Signer;
  /** The host the passkey belongs to and the origin of this page. */
  host: string;
  origin: string;
  now?: () => number;
  /** How long to wait for the server's copy of the notes to catch up with the ledger. */
  noteLagMs?: number;
}

export type ActionKind = "putIn" | "pay" | "takeOut" | "swap" | "exitNote" | "groupIn" | "groupOut" | "lendIn" | "lendOut" | "groupCall";

export const STEPS = [
  "PREPARING", "MERGING", "PROVING", "SENDING", "UNANSWERED", "CONFIRMING",
  "NEEDS_PASSKEY", "NEEDS_CONFIRM", "NEEDS_MEMBER_PASSKEY", "NEEDS_RULES_APPROVAL",
  "OPENING_ADDRESS", "WAITING_FOR_RULES", "WAITING_FOR_APPROVALS", "WAITING_FOR_ACTIVATION", "FUNDING", "DEPOSITING",
  "LEAVING", "RETURNING", "EXPORTED", "DONE", "FAILED",
  "NEEDS_LEAVE_DECISION", "WAITING_IN_QUEUE", "LENDING", "WITHDRAWING",
] as const;
export type Step = (typeof STEPS)[number];

/** What the person must do now. Null: nothing, it carries on by itself or is over. */
export type Need = "SIGN_WITH_PASSKEY" | "CONFIRM_QUOTE" | "CONFIRM_IT_IS_YOU" | "APPROVE_RULES" | "ASK_GROUP" | "SEND_CALL_YOURSELF" | "CHOOSE_HOW_TO_LEAVE" | null;
export const needOf = (step: Step): Need =>
  step === "NEEDS_PASSKEY" ? "SIGN_WITH_PASSKEY" : step === "NEEDS_CONFIRM" ? "CONFIRM_QUOTE"
    : step === "NEEDS_MEMBER_PASSKEY" ? "CONFIRM_IT_IS_YOU" : step === "NEEDS_RULES_APPROVAL" ? "APPROVE_RULES"
      : step === "WAITING_FOR_RULES" ? "ASK_GROUP" : step === "EXPORTED" ? "SEND_CALL_YOURSELF"
        : step === "NEEDS_LEAVE_DECISION" ? "CHOOSE_HOW_TO_LEAVE" : null;
export const isOver = (step: Step) => step === "DONE" || step === "FAILED";

/** One spend or exit that may be on its way. Saved before it is sent; asking again uses the same body. */
export interface Flight {
  via: "relay" | "swap";
  body: unknown;
  key: string;
  paymentId: string;
  /** The first new leaf of the spend: in the ledger means it happened. Null for the open exit. */
  leaf: string | null;
  nullifier: string;
  /** Ledger seconds after which it can never land. */
  deadline: number;
  merge: boolean;
  /** How often it has been handed to the server. */
  tries: number;
  /** The transaction, once the server has named it. */
  txHash?: string | undefined;
}

/**
 * groupOut, when the money cannot simply be taken out. Atoms of XLM as decimal strings. Nothing is done until the person
 * chooses, and nothing is ever given up that is not named here.
 */
export interface LeaveOptions {
  /** A withdrawal already queued. Its shares stay locked until it is paid, or cancelled. */
  queued: { requestId: string; shares: string; reason: string | null; deadline: string } | null;
  /** Pools the queued request lacks cash from and can be taken out of now (the person pays nothing for it). */
  unwind: string[];
  /**
   * Leaving now without pools that cannot pay: what would arrive and what is given up for good, at book value. Null where
   * it cannot be told, and then any amount above nothing would be accepted. The whole field is null when nothing is stuck.
   */
  giveUp: { pools: string[]; receive: string | null; lose: string | null } | null;
  /** Queue the free shares, to be paid when the cash is there. */
  canQueue: boolean;
}
export type LeaveChoice =
  | { how: "CANCEL_QUEUED" } | { how: "KEEP_QUEUED" } | { how: "UNWIND"; pool: string }
  | { how: "QUEUE"; days: number } | { how: "NOW_GIVING_UP" };

export interface ActionRecord {
  slot: string;
  kind: ActionKind;
  id: string;
  step: Step;
  error: PrivateError | null;
  asset: AssetId;
  amount: string;
  startedAt: number;
  flight?: Flight | undefined;
  /** pay */
  personId?: string;
  memo?: string;
  notice?: boolean;
  /** pay: the private request this pays. */
  partId?: string | undefined;
  /** pay: what opens the note made for the payee, kept for a proof of this one payment. */
  paid?: SentOpening | undefined;
  /** takeOut, exitNote */
  to?: string;
  /** putIn: the note to come, and the signed request */
  leaf?: string;
  signed?: unknown;
  expiresAt?: number;
  /** swap */
  getAsset?: AssetId;
  getAmount?: string;
  quoteId?: string;
  trader?: { owner: string; viewPublic: string; rho: string };
  rho?: string;
  paymentId?: string;
  quoteDeadline?: number;
  /** exitNote */
  position?: number;
  call?: { contract: string; fn: string; args: string[] } | undefined;
  nullifier?: string;
  /** groups */
  groupId?: string;
  address?: string;
  number?: number;
  /** The rules in force name this person by another address: they must be replaced after the switch. */
  replacesRules?: boolean;
  /** The private balance has paid the address: it is never paid a second time by the same action. */
  funded?: boolean;
  rulesHash?: string | undefined;
  send?: {
    what: "address" | "approve" | "deposit" | "exit" | "call" | "close" | "member"; body: unknown; maxTime?: number; hash?: string;
    /** call: the signature's last ledger, how often it was handed over, and for a pay-back the note to come. */
    until?: number; tries?: number; amount?: string; leaf?: string;
  } | undefined;
  /** groupOut */
  leave?: LeaveOptions | undefined;
  choice?: LeaveChoice | undefined;
  /** The person chose to wait for the queue. */
  waits?: boolean;
  /** lendIn: the pool's units held before. */
  before?: string;
}

/** The note made for the payee: enough to find and prove that one note, and nothing else. */
export interface SentOpening { owner: string; rho: string; leaf: string; txHash: string | null }

export interface SentEntry { type: "SENT" | "TOOK_OUT" | "SWAPPED" | "GROUP_IN" | "GROUP_OUT" | "LENT" | "LENT_BACK"; asset: AssetId; amount: string; at: number; id: string; personId?: string | undefined; to?: string | undefined; groupId?: string | undefined; paid?: SentOpening | undefined }

export interface Balance { asset: AssetId; symbol: "XLM" | "TEST_DOLLAR"; available: bigint | null; pending: bigint | null }

export interface HistoryEntry {
  id: string;
  type: "PUT_IN" | "RECEIVED" | "SWAP_IN" | SentEntry["type"];
  asset: AssetId;
  amount: bigint;
  /** Seconds. Null for a note found by scanning: the ledger's time of it is not kept. */
  at: number | null;
  personId?: string | undefined;
  /** RECEIVED: `personId` is who the note says paid. The payer writes that into the note, so a screen says it as theirs. */
  claimed?: true | undefined;
  to?: string | undefined;
  groupId?: string | undefined;
  memo?: string | undefined;
}

export interface ActionView {
  id: string;
  kind: ActionKind;
  step: Step;
  need: Need;
  error: PrivateError | null;
  asset: AssetId;
  amount: bigint;
  getAsset?: AssetId | undefined;
  getAmount?: bigint | undefined;
  /** Seconds of ledger time after which a quote is no use. */
  quoteDeadline?: number | undefined;
  personId?: string | undefined;
  to?: string | undefined;
  groupId?: string | undefined;
  /** groupIn: the address the group knows the person by, and the rules waiting for them. */
  address?: string | undefined;
  rulesHash?: string | undefined;
  /**
   * groupIn: true when the group's rules in force name the person by the address they use now. Say before
   * CONFIRM_IT_IS_YOU, and while waiting: until new rules are active they cannot pause, stop the agent, propose or
   * deposit in this group, and another member named in the rules has to propose the new ones.
   */
  replacesRules?: boolean | undefined;
  /** groupOut: what the person may choose, in NEEDS_LEAVE_DECISION and WAITING_IN_QUEUE. */
  leave?: LeaveOptions | undefined;
  /** exitNote: the finished call, to send without Sync. */
  call?: ActionRecord["call"];
}

/** What is lent from the wallet's lending address, read from the Blend test pool. `rate` is not readable, so always null. */
export interface Lending {
  address: string; worth: bigint | null; rate: null;
  /** XLM at the address that is not lent: left by a lending or a way back that did not finish. `lendBack` brings it home. */
  idle: bigint | null;
}

export interface Snapshot {
  /** "absent": this server has no private payments. */
  status: "LOADING" | "ABSENT" | "OFF" | "ON" | "ERROR";
  error: PrivateError | null;
  syncing: boolean;
  /** Milliseconds, or null before the first successful reading: then no balance is known. */
  syncedAt: number | null;
  receivingKey: "PUBLISHED" | "NOT_PUBLISHED" | "DIFFERENT" | null;
  balances: Balance[];
  history: HistoryEntry[];
  /** By slot: "putIn", "pay", "takeOut", "swap", "exitNote", "groupIn:<group>", "groupOut:<group>", "lendIn", "lendOut". */
  actions: Readonly<Record<string, ActionView>>;
  /** Null before it has been asked for. */
  lending: Lending | null;
  /** Unspent notes, for the way out without a proof. */
  notes: { position: number; asset: AssetId; amount: bigint }[];
  /** 0 to 1 while the proving key is being fetched. */
  keyProgress: number | null;
  config: Pick<PrivateConfig, "assets" | "swap" | "payInOn" | "oneTimeAddressesOn" | "facts"> | null;
}

export const EMPTY_SNAPSHOT: Snapshot = {
  status: "LOADING", error: null, syncing: false, syncedAt: null, receivingKey: null, balances: [], history: [], actions: {}, lending: null, notes: [], keyProgress: null, config: null,
};
