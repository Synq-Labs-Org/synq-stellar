/**
 * A proof of one payment, and the person's own history as a file. Both are made here, on the device, and go nowhere by
 * themselves. An opening names one note: it gives no key and opens nothing else.
 */
import { PROOF_FORMAT, type PaymentProof } from "@sync-stellar/private-wallet/proof";
import { KIND } from "@sync-stellar/private-wallet/sealed";
import { ownReceivingKey } from "@sync-stellar/private-wallet/spend";
import { TESTNET_PASSPHRASE } from "../network.ts";
import type { Core } from "./core.ts";
import { fail } from "./errors.ts";
import { ASSETS } from "./pins.ts";
import type { HistoryEntry } from "./types.ts";

interface Opening { position: number; owner: string; rho: string; txHash: string | null }

/** The opening of a history line that is a payment made or received, or null where this device has none. */
export async function openingOf(core: Core, entryId: string): Promise<(Opening & { asset: number; amount: string; madeBy: "PAYER" | "PAYEE"; at: number | null }) | null> {
  const received = /^note:(\d+)$/.exec(entryId);
  if (received) {
    const note = core.state.notes.find((n) => n.position === Number(received[1]) && n.kind === KIND.payment);
    if (!note) return null;
    const { owner } = await ownReceivingKey(core.wallet());
    return { position: note.position, owner, rho: note.rho, txHash: null, asset: note.asset, amount: note.amount.toString(), madeBy: "PAYEE", at: null };
  }
  const sent = core.sent.find((s) => s.id === entryId && s.type === "SENT");
  if (!sent?.paid) return null;
  const position = core.state.leaves.indexOf(sent.paid.leaf);
  if (position < 0) return null;
  return {
    position, owner: sent.paid.owner, rho: sent.paid.rho, txHash: sent.paid.txHash, asset: sent.asset, amount: sent.amount, madeBy: "PAYER", at: sent.at,
  };
}

/** `reader` is who it is for and `other` the other side's name, both as the maker says them. */
export async function makeProof(core: Core, input: { entryId: string; reader: string; other?: string | null }): Promise<PaymentProof> {
  const found = await openingOf(core, input.entryId) ?? fail("NO_OPENING");
  return {
    format: PROOF_FORMAT, network: TESTNET_PASSPHRASE, pool: core.config.pool, position: found.position, asset: found.asset, amount: found.amount,
    owner: found.owner, rho: found.rho,
    said: {
      reader: input.reader.trim().slice(0, 80), madeBy: found.madeBy, other: input.other?.slice(0, 80) ?? null,
      at: found.at === null ? null : new Date(found.at).toISOString(), txHash: found.txHash,
    },
  };
}

export const EXPORT_LIMITS = "This list is what this device knows. It cannot show that no line is missing.";

const COLUMNS = ["kind", "coin", "amount", "time", "other", "ledger_position", "owner", "opening", "transaction"] as const;
type Row = Record<(typeof COLUMNS)[number], string>;

/** A cell a spreadsheet would run as a formula is shown as words. */
const cell = (value: string): string => {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const decimal = (atoms: bigint): string => `${atoms / 10_000_000n}.${String(atoms % 10_000_000n).padStart(7, "0")}`;

export interface Between { from?: number | undefined; to?: number | undefined }
/** The lines of a span, in seconds. A line with no date is in every span, since it cannot be left out truthfully. */
export const between = (history: readonly HistoryEntry[], span: Between): HistoryEntry[] =>
  history.filter((e) => e.at === null || (e.at >= (span.from ?? 0) && e.at <= (span.to ?? Number.MAX_SAFE_INTEGER)));

export async function exportHistory(
  core: Core, history: readonly HistoryEntry[], nameOf: (personId: string) => string | undefined, now: number, span: Between = {},
): Promise<{ json: string; csv: string }> {
  const rows: Row[] = [];
  for (const entry of between(history, span)) {
    const opening = await openingOf(core, entry.id);
    rows.push({
      kind: entry.type,
      coin: ASSETS.find((a) => a.id === entry.asset)?.symbol ?? String(entry.asset),
      amount: decimal(entry.amount),
      time: entry.at === null ? "" : new Date(entry.at * 1000).toISOString(),
      other: entry.personId ? nameOf(entry.personId) ?? "" : entry.to ?? "",
      ledger_position: opening ? String(opening.position) : "",
      owner: opening?.owner ?? "", opening: opening?.rho ?? "", transaction: opening?.txHash ?? "",
    });
  }
  return {
    json: JSON.stringify({ format: "sync-private-history/1", limits: EXPORT_LIMITS, network: TESTNET_PASSPHRASE, pool: core.config.pool, made: new Date(now).toISOString(), lines: rows }, null, 2),
    csv: [`# ${EXPORT_LIMITS}`, COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n",
  };
}
