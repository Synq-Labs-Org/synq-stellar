import { newRecoveryCode, WalletSecrets } from "../../src/secrets.ts";
import { buildPayIn, ownReceivingKey, type Wallet } from "../../src/spend.ts";
import { emptyState, expect as expectNotes, markPending, type WalletState } from "../../src/state.ts";
import { sync, type NoteSource } from "../../src/sync.ts";
import type { BuiltSpend } from "../../src/spend.ts";
import { DoublePool, PASSPHRASE, POOL } from "./double.ts";

export const XLM = 1;
export const USDC = 2;

export class Person {
  readonly code: string;
  readonly wallet: Wallet;
  readonly pool: DoublePool;
  state: WalletState = emptyState(PASSPHRASE, POOL);

  constructor(pool: DoublePool, code = newRecoveryCode()) {
    this.pool = pool;
    this.code = code;
    this.wallet = { prover: pool.prover, secrets: WalletSecrets.fromCode(code), target: { passphrase: PASSPHRASE, pool: POOL, verifyingKey: new Uint8Array(0) } };
  }

  key() { return ownReceivingKey(this.wallet); }
  async sync(source: NoteSource = this.pool) {
    this.state = await sync(this.state, { ...this.wallet, ledger: this.pool, source });
    return this.state;
  }
  async payIn(asset: number, amount: bigint) {
    const built = await buildPayIn(this.wallet, { asset, amount });
    this.state = expectNotes(this.state, built.expected);
    await this.pool.payIn(asset, amount, built.oc, built.sealed);
  }
  mark(built: BuiltSpend) { this.state = markPending(this.state, built.pending, built.expected); }
  get deadline() { return this.pool.time + 600; }
  total(asset: number) { return this.state.notes.filter((n) => n.asset === asset && !n.spent).reduce((s, n) => s + n.amount, 0n); }
}
