/**
 * A proof of one private payment, for one reader: the opening of one note. The reader computes the note from it and
 * finds it in the pool. It holds no key of anybody's: it cannot spend, open another message or name another note.
 *
 * What it shows from the ledger: a note of this amount and coin, for this owner, is at this place in this pool. All
 * else in it (who made it, the other side, the time, the reader) is the maker's word.
 */
import { base64urlnopad } from "@scure/base";
import { isField, U64_MAX, type Hex32 } from "./bytes.ts";
import type { PrivateProver } from "./prover.ts";
import type { LedgerPort, NoteSource } from "./sync.ts";

export const PROOF_FORMAT = "sync-payment-proof/1";
const PREFIX = "syncproof1.";

export interface PaymentProof {
  format: typeof PROOF_FORMAT;
  /** The network's passphrase. */
  network: string;
  pool: string;
  position: number;
  asset: number;
  /** Smallest units. */
  amount: string;
  /** The owner of the note in the pool: who was paid. */
  owner: Hex32;
  rho: Hex32;
  said: {
    /** The one reader it was made for. A label, not a lock: whoever holds the proof can check it. */
    reader: string;
    madeBy: "PAYER" | "PAYEE";
    /** The other side's name, the time and the transaction, as the maker says. */
    other: string | null;
    at: string | null;
    txHash: string | null;
  };
}

const short = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max
  && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);
const exactly = (value: object, keys: readonly string[]) => Object.keys(value).sort().join() === [...keys].sort().join();

/** Null for anything that is not exactly a proof: no more fields, no fewer. */
export function asProof(value: unknown): PaymentProof | null {
  const p = value as PaymentProof;
  if (!p || typeof p !== "object" || !p.said || typeof p.said !== "object") return null;
  if (!exactly(p, ["format", "network", "pool", "position", "asset", "amount", "owner", "rho", "said"])
    || !exactly(p.said, ["reader", "madeBy", "other", "at", "txHash"])) return null;
  if (p.format !== PROOF_FORMAT || !short(p.network, 100) || !/^C[A-Z2-7]{55}$/.test(p.pool)) return null;
  if (!Number.isSafeInteger(p.position) || p.position < 0 || !Number.isInteger(p.asset) || p.asset <= 0) return null;
  if (typeof p.amount !== "string" || !/^[1-9][0-9]{0,19}$/.test(p.amount) || BigInt(p.amount) > U64_MAX) return null;
  if (typeof p.owner !== "string" || typeof p.rho !== "string" || !isField(p.owner) || !isField(p.rho)) return null;
  const { reader, madeBy, other, at, txHash } = p.said;
  if (!short(reader, 80) || !reader || (madeBy !== "PAYER" && madeBy !== "PAYEE")) return null;
  if (other !== null && !short(other, 80)) return null;
  if (at !== null && (!short(at, 40) || Number.isNaN(Date.parse(at)))) return null;
  if (txHash !== null && !/^[0-9a-f]{64}$/.test(txHash)) return null;
  return p;
}

/** A code to paste; it is not a link and nothing is fetched by it. */
export const proofCode = (proof: PaymentProof): string => PREFIX + base64urlnopad.encode(new TextEncoder().encode(JSON.stringify(proof)));

/** Takes the code or the file's JSON text. */
export function readProof(text: string): PaymentProof | null {
  const trimmed = text.trim();
  if (trimmed.length > 4000) return null;
  try {
    const json = trimmed.startsWith(PREFIX) ? new TextDecoder().decode(base64urlnopad.decode(trimmed.slice(PREFIX.length))) : trimmed;
    return asProof(JSON.parse(json));
  } catch {
    return null;
  }
}

export interface ProofCheckPorts {
  prover: PrivateProver;
  /** The pool the checker trusts, from their own settings and never from the proof. */
  network: string;
  pool: string;
  /** That pool, read through the checker's own node. */
  ledger: Pick<LedgerPort, "head"> & NoteSource;
}

export type ProofResult =
  | { status: "ON_LEDGER"; proof: PaymentProof }
  /** Not such a note there. */
  | { status: "NOT_ON_LEDGER"; proof: PaymentProof }
  | { status: "OTHER_POOL"; proof: PaymentProof }
  | { status: "NOT_A_PROOF" };

/** Throws when the ledger cannot be read: that is not an answer about the proof. */
export async function checkProof(input: string, ports: ProofCheckPorts): Promise<ProofResult> {
  const proof = readProof(input);
  if (!proof) return { status: "NOT_A_PROOF" };
  if (proof.network !== ports.network || proof.pool !== ports.pool) return { status: "OTHER_POOL", proof };
  const leaf = await ports.prover.leaf(proof.asset, proof.amount, await ports.prover.oc(proof.owner, proof.rho));
  const { count } = await ports.ledger.head();
  if (proof.position >= count) return { status: "NOT_ON_LEDGER", proof };
  const [found] = await ports.ledger.notes(proof.position);
  if (found?.position !== proof.position) throw new Error("the pool did not give the note asked for");
  return { status: found.leaf === leaf ? "ON_LEDGER" : "NOT_ON_LEDGER", proof };
}
