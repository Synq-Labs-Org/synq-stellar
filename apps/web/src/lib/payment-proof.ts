/**
 * The public check of a payment proof. It runs in the reader's browser and needs no account: the note is recomputed
 * here and looked for in the pool this app uses, read from the network. The pool is never taken from the proof.
 */
import { checkProof, readProof, type PaymentProof, type ProofResult } from "@sync-stellar/private-wallet/proof";
import type { PrivateProver } from "@sync-stellar/private-wallet/prover";
import { TESTNET_PASSPHRASE } from "./network.ts";
import type { Chain } from "./private/chain.ts";

/** The proof travels after the #, so no server is sent it. */
export const proofLink = (code: string, origin = location.origin, pathname = location.pathname): string => `${origin}${pathname}#/proof/${code}`;

/** From a pasted link, code or file. Null: none of them. */
export function proofText(input: string): string | null {
  const text = input.trim();
  const after = /#\/?proof\/([^/?&\s]+)$/.exec(text);
  const found = after ? after[1]! : text;
  return readProof(found) ? found : null;
}

/** Reads the proof from the page's fragment and takes it out of the address bar and the history. */
let taken: string | null = null;
export function takeProof(loc: Pick<Location, "hash" | "pathname" | "search"> = location,
  hist: Pick<History, "replaceState"> = history): string | null {
  const found = /^#\/?proof\/(.+)$/.exec(loc.hash);
  // The address no longer holds it on a second reading of the same page.
  if (!found) return /^#\/?proof\/?$/.test(loc.hash) ? taken : null;
  taken = found[1]!;
  hist.replaceState(null, "", `${loc.pathname}${loc.search}#/proof`);
  return taken;
}

/** Throws where the network cannot be read: that says nothing about the proof. */
export async function checkPaymentProof(input: string, ports: { prover: PrivateProver; chain: Pick<Chain, "pool">; pool: string }): Promise<ProofResult> {
  return checkProof(proofText(input) ?? "", { prover: ports.prover, network: TESTNET_PASSPHRASE, pool: ports.pool, ledger: ports.chain.pool(ports.pool) });
}

export type { PaymentProof, ProofResult };

export interface Said { title: string; line: string }
/** What a reader learns, said before the maker makes it. `other` is the one paid, or "you". */
export function proofTells(amount: string, other: string, when: string | null, madeBy: "PAYER" | "PAYEE"): { learns: string[]; not: string[]; footnote: string } {
  const receiver = madeBy === "PAYER" ? other : "you";
  const does = madeBy === "PAYER" ? "takes" : "take";
  return {
    learns: [
      `${amount} of private money is there for one receiver`,
      `That you say it reached ${receiver}${when ? `, on ${when}` : ""}`,
      "Where it sits in the ledger, and which receiver number it is: two proofs to the same receiver can be matched",
      `If ${receiver} later ${does} this same money out without a proof`,
    ],
    not: ["Your balance or your other payments"],
    footnote: "It doesn't prove who paid, or that the receiver is who you say.",
  };
}
