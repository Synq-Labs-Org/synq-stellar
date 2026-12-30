/** Everything the service needs from the outside, so activities can be driven by real adapters or labelled fixtures. */
import type { ChainEvent, ExecutionState } from "@sync-stellar/chain-stellar";
import type { DepositIntent } from "./intent.ts";
import type { AttestationSource, Hex, RouteStatus, SourceReceipt, StellarCall } from "@sync-stellar/plugin-cctp";

export interface ReceiverConfig { wasmHash: string; vault: string; asset: string; intentId: string; member: string; recovery: string }
export interface VaultIntent { id: string; member: string; receiver: string; maxAmount: bigint; minShares: bigint; mandateHash: string; expiresAt: bigint }

export interface Action extends StellarCall {
  /** Unique per effect; chain-stellar's pipeline never sends twice for one key. */
  readonly actionKey: string;
  readonly kind: "CCTP_MINT" | "RECEIVER_FINALIZE" | "RECEIVER_RECOVER";
  readonly groupId: string;
}

export interface StellarPort {
  isNonceUsed(nonce: string): Promise<boolean>;
  receiverConfig(receiver: string): Promise<ReceiverConfig | null>;
  vaultIntent(vault: string, id: string): Promise<VaultIntent | null>;
  intentLive(vault: string, id: string): Promise<boolean>;
  balance(asset: string, holder: string): Promise<bigint>;
  /**
   * Whether contract state shows this intent's deposit went into the vault. It holds no amount or transaction, so it
   * proves no credit; it only rules out that the intent ran out unused. With `conclusiveAfter` (Unix seconds), "no" is
   * refused as RPC_LAGGING while the node has not closed a ledger after that time.
   */
  deposited(intent: DepositIntent, conclusiveAfter?: number): Promise<boolean>;
  /** Confirmed events of these contracts, as RPC getEvents reports them. */
  /** With `ledger`, only that ledger need be covered, which bounds what the call reads. */
  events(contracts: string[], ledger?: number): Promise<ChainEvent[]>;
  /** Sends through the chain-stellar pipeline (no authorization entries: these calls are permissionless). */
  execute(action: Action): Promise<{ state: ExecutionState; txHash: string | null; denialCode?: string | null }>;
  /** Hash of the confirmed send recorded under `actionKey`, or null. Sends nothing. */
  confirmedTx?(actionKey: string): Promise<string | null>;
}

export interface SourcePort {
  /** `domain` names the source chain; Arc where it is not said. */
  receipt(txHash: string, domain?: number): Promise<SourceReceipt | null>;
  /** Must tolerate the same bytes being sent twice. */
  broadcast(raw: Hex): Promise<void>;
}

export interface FundingPorts {
  readonly stellar: StellarPort;
  readonly source: SourcePort;
  readonly attestations: AttestationSource;
  /** Result of plugin-cctp `checkRoute`. A disabled route issues no burn and relays no mint. */
  readonly route: () => Promise<RouteStatus>;
  /** Wasm hash of the deposit receiver that may hold a deposit. */
  readonly receiverWasmHash: string;
  /** Unix seconds. */
  readonly now: () => number;
}
