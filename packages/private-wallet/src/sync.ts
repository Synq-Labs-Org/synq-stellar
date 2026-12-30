/** Finds the wallet's notes. Nothing a note source says is believed until it fits what the ledger names. */
import { Refusal } from "@sync-stellar/domain";
import { fromHex, isField, toHex, type Hex32 } from "./bytes.ts";
import type { PrivateProver } from "./prover.ts";
import { openNote } from "./sealed.ts";
import type { WalletSecrets } from "./secrets.ts";
import { emptyState, type OwnNote, type WalletState } from "./state.ts";

export interface LedgerNote { position: number; leaf: Hex32; sealed: Uint8Array }
/** Any source, trusted or not. It may answer in pages: it is asked again from where it stopped. */
export interface NoteSource { notes(from: number): Promise<readonly LedgerNote[]> }
/** Read from the ledger itself, through a node the wallet trusts. */
export interface LedgerPort {
  /** `count` and `root` belong to one moment; `time` is that of a ledger closed no later than they were read. */
  head(): Promise<{ count: number; root: Hex32; time: number }>;
  isSpent(nullifier: Hex32): Promise<boolean>;
}

export interface SyncPorts { prover: PrivateProver; secrets: WalletSecrets; ledger: LedgerPort; source: NoteSource }

async function fetchLeaves(source: NoteSource, known: readonly Hex32[], count: number): Promise<LedgerNote[]> {
  const found = new Map<number, LedgerNote>();
  let next = known.length;
  while (next < count) {
    for (const note of await source.notes(next)) {
      if (!Number.isInteger(note.position) || note.position < 0 || note.position >= count) continue;
      if (!isField(note.leaf)) throw new Refusal("NOTES_WRONG");
      const had = note.position < known.length ? known[note.position] : found.get(note.position)?.leaf;
      if (had !== undefined && had !== note.leaf) throw new Refusal("NOTES_CONFLICT", { position: String(note.position) });
      if (note.position >= known.length) found.set(note.position, note);
    }
    const before = next;
    while (found.has(next)) next++;
    if (next === before) throw new Refusal("NOTES_INCOMPLETE", { position: String(next), count: String(count) });
  }
  return Array.from({ length: count - known.length }, (_, i) => found.get(known.length + i)!);
}

/** Returns the new state. On any refusal the state given is still the right one to keep. */
export async function sync(state: WalletState, ports: SyncPorts): Promise<WalletState> {
  const { prover, secrets, ledger } = ports;
  const head = await ledger.head();
  if (head.count < state.leaves.length) throw new Refusal("LEDGER_BEHIND", { count: String(head.count) });

  const fresh = await fetchLeaves(ports.source, state.leaves, head.count);
  const leaves = [...state.leaves, ...fresh.map((n) => n.leaf)];
  if (fresh.length > 0 || head.root !== state.root) {
    if (await prover.root(leaves) !== head.root) throw new Refusal("NOTES_WRONG");
  }

  const { nk, owner } = await prover.derive(secrets.forProver());
  const viewSecret = secrets.viewSecret();
  const viewPublic = secrets.viewPublic();
  const expected = new Map<Hex32, WalletState["expected"][number]>();
  for (const e of state.expected) expected.set(await prover.leaf(e.asset, e.amount.toString(), await prover.oc(owner, e.rho)), e);

  const notes: OwnNote[] = state.notes.map((n) => ({ ...n }));
  for (const { position, leaf, sealed } of fresh) {
    const mine = expected.get(leaf);
    let note: { asset: number; amount: bigint; rho: Hex32; kind: OwnNote["kind"]; sender: Hex32; paymentId: string; memo: Uint8Array } | undefined = mine && { ...mine, sender: owner, memo: new Uint8Array(0) };
    const opened = openNote(sealed, viewSecret, viewPublic);
    if (opened && await prover.leaf(opened.asset, opened.amount.toString(), await prover.oc(owner, opened.rho)) === leaf) {
      note = { ...opened, paymentId: toHex(opened.paymentId) };
    }
    if (!note || note.amount === 0n) continue;
    notes.push({
      position, asset: note.asset, amount: note.amount, rho: note.rho, kind: note.kind, sender: note.sender,
      paymentId: note.paymentId, memo: toHex(note.memo), spent: false,
      nullifier: await prover.nullifier(nk, note.rho, position),
    });
  }

  for (const note of notes) if (!note.spent && await ledger.isSpent(note.nullifier)) note.spent = true;

  const pending: WalletState["pending"] = [];
  const dropped = new Set<string>();
  for (const p of state.pending) {
    let spent = false;
    for (const nf of p.nullifiers) spent ||= await ledger.isSpent(nf);
    if (spent) continue;
    // Past its deadline by ledger time, the call can never land.
    if (head.time > p.deadline) dropped.add(p.paymentId);
    else pending.push(p);
  }
  return {
    ...state, leaves, root: head.root, notes, pending,
    expected: state.expected.filter((e) => !dropped.has(e.paymentId)),
  };
}

/** Reads everything again, for instance from the ledger itself after a server's answers are in doubt. */
export async function rescan(state: WalletState, ports: SyncPorts): Promise<WalletState> {
  return sync({ ...emptyState(state.network, state.pool), pending: state.pending, expected: state.expected }, ports);
}

/** A note source over the JSON a server sends: leaf and sealed message in hex. */
export const noteFromHex = (note: { position: number; leaf: string; sealed: string }): LedgerNote =>
  ({ position: note.position, leaf: note.leaf, sealed: fromHex(note.sealed, note.sealed.length / 2) });
