/**
 * One list of what happened to the member's money, newest first: confirmed receipts, payments that have no receipt here
 * (not approved, or ended), and what was taken from a group or put into one. A payment whose receipt is missing or differs
 * is not in this list; it waits above. Names are this server's word. "Paid" is said only where a receipt matches what was
 * approved, and a group's line only where the ledger confirmed it. USDC from another chain has no receipt of its own: it
 * reads "in" only once the ledger has it.
 */
import { useRef, useState } from "react";
import type { PaymentDto, TransferReceiptDto, WalletGroupMove } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { isExample } from "../lib/example.ts";
import { dateTime } from "../lib/network.ts";
import { money, outcomeText, paid, payeeName } from "../lib/payments.ts";
import { amountText, exportReceipts, personOf } from "../lib/requests.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import type { Arrival } from "./from-chain/useFromChain.ts";
import { ChainRow, chainSeen } from "./from-chain/ChainRow.tsx";
import { Failure, Field, StatusTag } from "../ui/components.tsx";
import { Avatar, Icon } from "../ui/icons.tsx";
import { Hash } from "../ui/PayParts.tsx";

type Entry = { key: string; at: number } & (
  | { receipt: TransferReceiptDto; payment: null; move: null; chain: null }
  | { payment: PaymentDto; receipt: null; move: null; chain: null }
  | { move: WalletGroupMove; receipt: null; payment: null; chain: null }
  | { chain: Arrival; receipt: null; payment: null; move: null });
type Filter = "all" | "in" | "out";

const cameIn = (e: Entry): boolean => e.receipt?.direction === "RECEIVED" || e.move?.direction === "IN" || e.chain !== null;

/** The group moves, as many pages of them as were asked for, all read again together. */
function useGroupMoves() {
  const pages = useRef(1);
  const read = useResource("group-moves", async (signal) => {
    const moves: WalletGroupMove[] = [];
    let next: string | null = null;
    for (let page = 0; page < pages.current; page++) {
      const found: { moves: WalletGroupMove[]; next: string | null } = await api("walletGroupMoves", { query: { limit: "50", ...(next ? { before: next } : {}) }, signal });
      moves.push(...found.moves);
      next = found.next;
      if (!next) break;
    }
    return { moves, next, pages: pages.current };
  }, 15_000);
  return {
    ...read,
    /** Asked for and not here yet. */
    fetching: !!read.data && read.data.pages < pages.current,
    older: () => { pages.current = (read.data?.pages ?? 1) + 1; read.reload(); },
  };
}

/** `held`: the payments shown as waiting, whose receipts are not offered here as done. */
export function WalletActivity({ people, payments, held, arrivals = [] }: {
  people: PeopleLive; payments: PaymentDto[]; held: ReadonlySet<string>; arrivals?: Arrival[];
}) {
  const receipts = useResource("receipts", (signal) => api("listReceipts", { query: { limit: "100" }, signal }), 10000);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const groups = useGroupMoves();
  const list = receipts.data?.receipts ?? [];
  const receipted = new Set(list.map((r) => r.intentId));
  const entries: Entry[] = [
    ...list.filter((r) => !held.has(r.intentId ?? "")).map((r): Entry => ({ key: r.id, at: Date.parse(r.confirmedAt), receipt: r, payment: null, move: null, chain: null })),
    ...payments.filter((p) => !held.has(p.id) && !receipted.has(p.id)).map((p): Entry => ({ key: p.id, at: Date.parse(p.createdAt), payment: p, receipt: null, move: null, chain: null })),
    ...(groups.data?.moves ?? []).map((m): Entry => ({ key: `group:${m.id}`, at: Date.parse(m.at), move: m, receipt: null, payment: null, chain: null })),
    ...arrivals.filter(chainSeen).map((a): Entry => ({ key: `chain:${a.id}`, at: Date.parse(a.createdAt), chain: a, receipt: null, payment: null, move: null })),
  ].sort((a, b) => b.at - a.at);
  const shown = entries.filter((e) => filter === "all" || cameIn(e) === (filter === "in"));
  const failed = receipts.error;
  const receiptsOff = (failed as { code?: string } | null)?.code === "CAPABILITY_UNAVAILABLE";
  const groupsOff = (groups.error as { code?: string } | null)?.code === "CAPABILITY_UNAVAILABLE";

  // Nothing to say only once both lists answered that there is nothing, or cannot exist here.
  if (entries.length === 0 && (receiptsOff || (!failed && receipts.data)) && (groupsOff || (!groups.error && groups.data))) return null;
  return (
    <section className="activity" aria-labelledby="activity-title">
      <header className="activity-head">
        <h2 id="activity-title">Activity</h2>
        {entries.length > 0 && <div className="filters" role="group" aria-label="Show">
          {(["all", "in", "out"] as const).map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>{{ all: "All", in: "In", out: "Out" }[f]}</button>
          ))}
        </div>}
        {list.length > 0 && <button type="button" className="icon-button" aria-label="Save receipts as a spreadsheet file" aria-expanded={saving} onClick={() => setSaving(!saving)}><Icon name="save" size={18} /></button>}
      </header>
      {!receiptsOff && <Failure error={failed} what="Your receipts" />}
      {!receipts.data && receipts.loading && <p className="muted" role="status">Reading your receipts…</p>}
      {!groupsOff && <Failure error={groups.error} what="Your group money" />}
      {!groups.data && groups.loading && <p className="muted" role="status">Reading your group money…</p>}
      {saving && <ExportForm />}
      <ul className="activity-list">
        {shown.map((e) => <Row key={e.key} entry={e} people={people} open={open === e.key} onToggle={() => setOpen(open === e.key ? null : e.key)} />)}
      </ul>
      {entries.length > 0 && shown.length === 0 && <p className="muted">Nothing {filter === "in" ? "received" : "sent"} yet.</p>}
      {groups.data?.next && (
        <button type="button" className="link" disabled={groups.fetching} onClick={groups.older}>{groups.fetching ? "Reading older…" : "Older group money"}</button>
      )}
    </section>
  );
}

function ExportForm() {
  const action = useAction();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const download = () => void action.run(["export", from, to], async () => {
    const file = await exportReceipts({
      ...(from ? { from: new Date(`${from}T00:00:00`).toISOString() } : {}),
      ...(to ? { to: new Date(`${to}T23:59:59.999`).toISOString() } : {}),
    });
    const url = URL.createObjectURL(file);
    const link = Object.assign(document.createElement("a"), { href: url, download: "receipts-testnet.csv" });
    link.click();
    URL.revokeObjectURL(url);
  });
  return (
    <div className="send-form export">
      <Field label="From" hint="Optional">{(id) => <input id={id} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
      <Field label="To" hint="Optional">{(id) => <input id={id} type="date" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
      <button type="button" disabled={action.busy} onClick={download}>Save CSV</button>
      <Failure error={action.error} what="The file" />
    </div>
  );
}

function Row({ entry, people, open, onToggle }: { entry: Entry; people: PeopleLive; open: boolean; onToggle: () => void }) {
  if (entry.chain) return <ChainRow arrival={entry.chain} open={open} onToggle={onToggle} />;
  if (entry.move) return <GroupRow move={entry.move} open={open} onToggle={onToggle} />;
  const { receipt, payment } = entry;
  const received = receipt?.direction === "RECEIVED";
  const person = receipt ? personOf(people.data, receipt.personId) : null;
  const name = payment ? payeeName(payment) : person?.displayName ?? (received ? "Someone who is not a contact" : "To an address");
  const amount = payment ? money(paid(payment)) : amountText(receipt.assetId, receipt.amountAtoms);
  const status = payment ? outcomeText(payment) : null;
  const what = payment ? (payment.kind === "GROUP_DEPOSIT" ? "Deposit" : "Payment") : received ? "Paid you" : "You paid";
  return (
    <li className="activity-row" data-open={open || undefined}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        <Avatar name={name} size={36} />
        <span className="grow"><bdi>{name}</bdi><span className="muted">{status ? status.label : what}, {dateTime(new Date(entry.at).toISOString())}</span></span>
        <span className={received ? "activity-amount in" : "activity-amount"}>{received ? "+" : receipt ? "−" : ""}{amount}</span>
      </button>
      {open && (
        <dl className="activity-facts">
          <div><dt>Status</dt><dd>{status ? <StatusTag status={status.status} label={status.label} /> : received ? "Confirmed on the ledger." : "Paid. Receipt matches."}</dd></div>
          {receipt?.fee && <div><dt>Network fee</dt><dd>{amountText(receipt.fee.assetId, receipt.fee.atoms)}</dd></div>}
          <div><dt>When</dt><dd>{dateTime(new Date(entry.at).toISOString())}</dd></div>
          {receipt?.txHash && <div><dt>Transaction</dt><dd><Hash hash={receipt.txHash} />{!isExample() && <Copy value={receipt.txHash} label="Copy transaction" />}</dd></div>}
          {receipt && <div><dt>Receipt</dt><dd><a className="link" href={`#/wallet/receipts/${receipt.id}`}>Receipt</a></dd></div>}
          {payment && <div><dt>Payment</dt><dd><a className="link" href={`#/wallet/payments/${payment.id}`}>Open the payment</a></dd></div>}
        </dl>
      )}
    </li>
  );
}

/** Money of the reader's own that left a group for their account, or went into one. */
function GroupRow({ move, open, onToggle }: { move: WalletGroupMove; open: boolean; onToggle: () => void }) {
  const into = move.direction === "OUT";
  const what = into ? "Put into the group" : "Taken from the group";
  const amount = move.amounts ? move.amounts.map((a) => amountText(a.assetId, a.atoms)).join(" and ") : null;
  return (
    <li className="activity-row" data-open={open || undefined}>
      <button type="button" aria-expanded={open} onClick={onToggle}>
        <Avatar name={move.groupName} size={36} />
        <span className="grow"><bdi>{move.groupName}</bdi><span className="muted">{what}, {dateTime(move.at)}</span></span>
        <span className={into ? "activity-amount" : "activity-amount in"}>{amount ? `${into ? "−" : "+"}${amount}` : "Not known"}</span>
      </button>
      {open && (
        <dl className="activity-facts">
          <div><dt>Status</dt><dd>{amount ? "Confirmed on the ledger." : "Confirmed on the ledger. The amount could not be read."}</dd></div>
          <div><dt>When</dt><dd>{dateTime(move.at)}</dd></div>
          <div><dt>Transaction</dt><dd><Hash hash={move.txHash} />{!isExample() && <Copy value={move.txHash} label="Copy transaction" />}</dd></div>
        </dl>
      )}
    </li>
  );
}

function Copy({ value, label }: { value: string; label: string }) {
  const [said, setSaid] = useState("");
  return (
    <>
      <button type="button" className="icon-button" aria-label={label} onClick={() => void (navigator.clipboard?.writeText(value) ?? Promise.reject()).then(
        () => setSaid("Copied"), () => setSaid("Not copied"))}><Icon name="copy" /></button>
      <span role="status" className="muted">{said}</span>
    </>
  );
}
