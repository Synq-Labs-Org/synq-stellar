/** Shared plugin types. A manifest is application metadata and never grants chain authority. */
export type EvidenceLevel = "LOCAL_UNIT" | "LOCAL_UPSTREAM" | "TESTNET_READ" | "TESTNET_LIVE";
export type Quality = "OK" | "MISSING" | "STALE" | "INVALID" | "DIVERGENT";

export interface ContractPin {
  readonly role: string;
  readonly address: string;
  /** null only for the built-in Stellar Asset Contract, which has no wasm. */
  readonly wasmHash: string | null;
}

export interface PluginManifest {
  readonly pluginId: string;
  readonly version: string;
  readonly networkId: string;
  readonly contracts: readonly ContractPin[];
  readonly actions: readonly string[];
  readonly evidence: EvidenceLevel | "NOT_RUN";
}

export interface Health {
  readonly pluginId: string;
  readonly status: "ENABLED" | "DISABLED" | "BLOCKED_PROVIDER" | "NOT_RUN";
  readonly reasons: readonly string[];
  readonly ledger: number | null;
}

export interface Observation<T> {
  readonly value: T;
  readonly ledger: number;
  readonly observedAt: string;
  readonly source: string;
  readonly networkId: string;
  readonly evidenceHash: string;
}

/** A price is an integer with explicit decimals. Failures are typed, never zero. */
export type PriceRead =
  | { readonly quality: "OK"; readonly price: Observation<{ pair: string; atoms: string; decimals: number; feedTime: number }> }
  | { readonly quality: "MISSING" | "STALE" | "INVALID"; readonly source: string; readonly reason: string };

export interface EventEnvelope {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly groupId: string;
  readonly seq: string;
  readonly actor: string;
  readonly kind: EventKind;
  readonly occurredAt: string;
  readonly correlationId: string | null;
  readonly visibility: "GROUP";
  readonly payload: unknown;
}
export type EventKind = "MESSAGE" | "MEMBER_JOINED" | "PREFERENCES_EXTRACTED" | "PREFERENCES_CONFIRMED" | "CONFLICT_DETECTED"
  | "MANDATE_PROPOSED" | "MANDATE_APPROVED" | "MANDATE_ACTIVE" | "MANDATE_PAUSED" | "AGENT_REVOKED" | "FUNDING_STATE" | "SHARES_CREDITED"
  | "OBSERVATION_REFRESHED" | "PLAN_PROPOSED" | "PLAN_DENIED" | "TX_STATE" | "REDEEM_STATE" | "RISK_ALERT" | "WATCH_ALERT";

/*
 * What each venue plugin reports about the thing the vault holds, and about each layer under it, so that one counterparty
 * reached by several routes is counted once. No floats: shares are bps.
 */

/** What a layer is. It is also the kind of counterparty the layer itself counts as. */
export type NodeKind = "POOL" | "WRAPPER" | "MARKET" | "ASSET";

export type DependencyKind = "PROTOCOL" | "ORACLE" | "ASSET_ISSUER" | "ADMIN" | "CODE";

export interface Dependency {
  readonly kind: DependencyKind;
  /** Stable identity: "blend", an oracle contract address, an issuer account, a wasm hash. */
  readonly id: string;
}

/** A part of this layer's value that sits in another layer. Parts must not overlap. */
export interface Underlying {
  readonly node: string;
  readonly shareBps: number;
}

export interface ExposureReport {
  /** Contract address: the pool or venue named in the mandate, or a layer under one. */
  readonly node: string;
  readonly kind: NodeKind;
  /** What all of this layer's value depends on directly, apart from what sits underneath. */
  readonly dependencies: readonly Dependency[];
  /**
   * [] when nothing sits underneath. Shares may total less than 10000; the rest is held by this layer itself.
   * null when the composition could not be read: unknown dependence blocks new positions.
   */
  readonly underlying: readonly Underlying[] | null;
}
