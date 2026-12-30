/** What every action shares: the wallet, its saved memory, the ledger reading and a lock, so that one thing moves at a time. */
import { noteFromHex, sync } from "@sync-stellar/private-wallet/sync";
import { emptyState, parseState, serializeState, type WalletState } from "@sync-stellar/private-wallet/state";
import { WalletSecrets } from "@sync-stellar/private-wallet/secrets";
import type { Wallet } from "@sync-stellar/private-wallet/spend";
import type { PrivateConfig } from "@sync-stellar/schemas";
import { TESTNET_PASSPHRASE } from "../network.ts";
import { fail } from "./errors.ts";
import { openVault, type Vault } from "./vault.ts";
import type { ActionRecord, ClientDeps, SentEntry } from "./types.ts";

export interface Kept {
  v: 1;
  wallet: string;
  actions: Record<string, ActionRecord>;
  /** The key each contact was first paid with. */
  contacts: Record<string, { account: string; owner: string; viewPublic: string }>;
  /** The number of the one-time address used for each group. */
  addresses: Record<string, number>;
  sent: SentEntry[];
  /** This device's own hold on each private request it set out to pay. */
  claims?: Record<string, string>;
}

export class Core {
  readonly deps: ClientDeps;
  config!: PrivateConfig;
  vault!: Vault;
  verifyingKey!: Uint8Array;
  #secrets: WalletSecrets | null = null;
  state!: WalletState;
  actions: Kept["actions"] = {};
  contacts: Kept["contacts"] = {};
  addresses: Kept["addresses"] = {};
  sent: SentEntry[] = [];
  claims: Record<string, string> = {};
  syncedAt: number | null = null;
  syncing = false;
  changed: () => void = () => {};
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: ClientDeps) { this.deps = deps; }

  now(): number { return (this.deps.now ?? Date.now)(); }
  get on(): boolean { return this.#secrets !== null; }
  get secrets(): WalletSecrets { return this.#secrets ?? fail("NOT_TURNED_ON"); }
  wallet(): Wallet {
    return { prover: this.deps.prover, secrets: this.secrets, target: { passphrase: TESTNET_PASSPHRASE, pool: this.config.pool, verifyingKey: this.verifyingKey } };
  }

  lock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work, work);
    this.#queue = run.catch(() => {});
    return run;
  }

  async open(): Promise<void> {
    this.vault = openVault(this.deps.store, { userId: this.deps.userId, network: TESTNET_PASSPHRASE, pool: this.config.pool });
    this.clear();
    const code = await this.vault.code().catch(() => fail("STORAGE_FAILED"));
    if (!code) return;
    this.#secrets = WalletSecrets.fromCode(code);
    // Memory that cannot be read is rebuilt from the ledger: the code is what matters.
    const text = await this.vault.state().catch(() => null);
    if (!text) return;
    const kept = JSON.parse(text) as Kept;
    this.state = parseState(kept.wallet);
    this.actions = kept.actions;
    this.contacts = kept.contacts;
    this.addresses = kept.addresses;
    this.sent = kept.sent;
    this.claims = kept.claims ?? {};
  }

  clear(): void {
    this.#secrets = null;
    this.state = emptyState(TESTNET_PASSPHRASE, this.config.pool);
    this.actions = {};
    this.contacts = {};
    this.addresses = {};
    this.sent = [];
    this.claims = {};
    this.syncedAt = null;
  }

  async adopt(code: string): Promise<void> {
    this.clear();
    await this.vault.saveCode(code).catch(() => fail("STORAGE_FAILED"));
    this.#secrets = WalletSecrets.fromCode(code);
    await this.save();
  }

  async save(): Promise<void> {
    this.changed();
    if (!this.#secrets) return;
    const kept: Kept = { v: 1, wallet: serializeState(this.state), actions: this.actions, contacts: this.contacts, addresses: this.addresses, sent: this.sent, claims: this.claims };
    await this.vault.saveState(JSON.stringify(kept)).catch(() => fail("STORAGE_FAILED"));
  }

  ledger() { return this.deps.chain.pool(this.config.pool); }

  /** Call inside the lock. */
  async sync(): Promise<void> {
    const { prover, api } = this.deps;
    this.syncing = true;
    this.changed();
    const look = () => sync(this.state, {
      prover, secrets: this.secrets, ledger: this.ledger(),
      source: { notes: async (from) => (await api("privateNotes", { query: { from: String(from) } })).notes.map(noteFromHex) },
    });
    try {
      this.state = await look().catch(async (error: unknown) => {
        // The server's copy may be two seconds behind a note the ledger already counts.
        if ((error as { code?: string }).code !== "NOTES_INCOMPLETE") throw error;
        await new Promise((done) => setTimeout(done, this.deps.noteLagMs ?? 2_500));
        return look();
      });
      this.syncedAt = this.now();
      await this.save();
    } finally {
      this.syncing = false;
      this.changed();
    }
  }

  /** The member's own smart account, or null for a member who signs in with a wallet. */
  async account(): Promise<string | null> {
    return (await this.deps.api("account")).smartAccount;
  }

  async record(record: ActionRecord, patch: Partial<ActionRecord> = {}): Promise<void> {
    Object.assign(record, patch);
    await this.save();
  }

  log(entry: SentEntry): void {
    if (!this.sent.some((s) => s.id === entry.id)) this.sent.push(entry);
  }
}
