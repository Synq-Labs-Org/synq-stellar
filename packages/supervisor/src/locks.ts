/**
 * Snapshot locks. A decision reads the vault's generation before it reads any fact; claiming the plan later succeeds
 * only if nothing settled in between and no other plan holds the vault. See postgres/ for the real implementation.
 */
export interface VaultRef { readonly networkId: string; readonly vault: string }

export interface ClaimRequest extends VaultRef {
  readonly taskId: string;
  readonly snapshotHash: string;
  /** First ledger any observation in the snapshot was read at. */
  readonly ledgerFrom: number;
  readonly generation: bigint;
  readonly ttlMs: number;
}

export interface VaultLocks {
  generation(ref: VaultRef): Promise<bigint>;
  /** Refuses with VAULT_BUSY or STALE_SNAPSHOT. */
  claim(request: ClaimRequest): Promise<void>;
  /** The executor took the plan: the claim no longer expires and ends only by settle. */
  begin(taskId: string): Promise<void>;
  /** The outcome is final on chain (or nothing was ever sent). Frees the vault and outdates earlier snapshots. */
  settle(taskId: string, ledger: number): Promise<void>;
  /** Drops a plan that was never taken. */
  abandon(taskId: string): Promise<void>;
}
