/** Queued withdrawals, coin by coin: paid, still waiting, or not known. Nothing is called paid until the ledger says so. */
import { useState } from "react";
import type { AssetBalances, AssetWithdrawalDto } from "@sync-stellar/schemas";
import { dateTime } from "../../lib/network.ts";
import { coinAmount, shareCount, type Coin, coinsOf, type Mode } from "../../lib/asset-groups.ts";
import { assetApi } from "../../lib/asset-groups-api.ts";
import type { Where } from "../../lib/asset-groups-operation.ts";
import type { Status } from "../../lib/status.ts";
import { usePayerStopped } from "../../lib/withdrawals.ts";
import { TxLink } from "../../ui/components.tsx";
import { Icon } from "../../ui/icons.tsx";
import { AmountRows } from "../group/parts.tsx";
import "../group/money-tab/sheets.css";
import { ApprovalSheet } from "./ApprovalSheet.tsx";
import { bothCoins } from "./parts.tsx";

const WHY: Record<NonNullable<AssetWithdrawalDto["reason"]>, string> = {
  READY_TO_PAY: "The money is there. It is paid shortly; you need to do nothing.",
  MEMBER_UNWIND_NEEDED: "The money is lent out. Only you can allow it to be brought back for you.",
  WAITING_FOR_LIQUIDITY: "There is not enough free cash yet. It is checked again until the deadline.",
  BELOW_MINIMUM: "Your share is worth less than the lowest amounts you accept. It is paid if that recovers, or you can cancel.",
  NOTHING_TO_PAY: "There is nothing to pay for these shares at the moment.",
  EXPIRED: "The deadline passed. Nothing more is paid. Cancel it to free your shares.",
  TRANSACTION_UNRESOLVED: "A transaction was sent and its result is not known yet. Do not ask again for the same money.",
  UNREADABLE: "This cannot be read just now.",
};

/** What can still be said of why it waits when nothing is checking or paying. */
const WAITS: Partial<Record<NonNullable<AssetWithdrawalDto["reason"]>, string>> = {
  MEMBER_UNWIND_NEEDED: WHY.MEMBER_UNWIND_NEEDED,
  WAITING_FOR_LIQUIDITY: "There is not enough free cash yet.",
  BELOW_MINIMUM: "Your share is worth less than the lowest amounts you accept. You can cancel.",
  NOTHING_TO_PAY: WHY.NOTHING_TO_PAY,
  UNREADABLE: WHY.UNREADABLE,
};
const UNPAID = "Nothing is paid while the service that pays is not running. Your money is not lost.";

/** `stopped`: the service that pays is not running, so nothing here may say that money is on its way. */
export function withdrawalState(w: AssetWithdrawalDto, now: number, stopped = false): { status: Status; label: string; detail: string } {
  const state = whileRunning(w, now);
  const open = w.state === "OPEN" || w.state === "PREPARED" || state.label === "Unknown";
  if (!stopped || !open || state.label === "Expired") return state;
  if (state.label === "Unknown") {
    return { ...state, detail: "A transaction was sent and its result is not known yet. It cannot be checked while the service that pays is not running. Your money is not lost. Do not ask again for the same money." };
  }
  if (state.label === "Partly paid") return { ...state, detail: `${state.detail} ${UNPAID}` };
  if (w.state === "PREPARED") return { ...state, detail: `The request is not queued yet. ${UNPAID}` };
  if (w.reason === "READY_TO_PAY") return { ...state, detail: "Ready, but the service that pays is not running. Your money is not lost." };
  return { ...state, detail: `${(w.reason && WAITS[w.reason]) ?? "It is on the ledger."} ${UNPAID}` };
}

function whileRunning(w: AssetWithdrawalDto, now: number): { status: Status; label: string; detail: string } {
  const paid = w.amounts.filter((a) => a.status === "PAID").length;
  const waiting = w.amounts.filter((a) => a.status === "WAITING").length;
  if (w.amounts.some((a) => a.status === "UNKNOWN") || w.reason === "TRANSACTION_UNRESOLVED") return { status: "unknown", label: "Unknown", detail: WHY.TRANSACTION_UNRESOLVED };
  if (w.state === "PAID" && !waiting) return { status: "confirmed", label: "Paid", detail: "Sent to the member's account." };
  if (w.state === "CANCELLED") return { status: "pending", label: "Cancelled", detail: "Nothing more is paid. The shares stay in the group." };
  if (w.state === "DROPPED") return { status: "failed", label: "Not queued", detail: "The request never reached the ledger. Nothing was paid." };
  if (w.state === "CLOSED") return { status: "unknown", label: "Closed", detail: "It is no longer on the ledger and how it ended was not seen. Check the balances." };
  if (paid > 0 && waiting > 0) return { status: "submitted", label: "Partly paid", detail: "One coin was sent. The other is still waiting." };
  if (w.state === "PREPARED") return { status: "pending", label: "Not queued yet", detail: "It waits for the signature to take effect on the ledger." };
  if (w.reason === "EXPIRED" || Date.parse(w.deadline) <= now) return { status: "failed", label: "Expired", detail: WHY.EXPIRED };
  return { status: "pending", label: "Queued", detail: w.reason ? WHY[w.reason] : "It is on the ledger and waits to be paid." };
}

const AMOUNT = { PAID: "paid", WAITING: "waiting", UNKNOWN: "not known whether paid", NONE: "nothing" } as const;

/** One coin's line in the details. A coin of a request that pays no more is not waiting, whatever its row still reads. */
function amountRow(a: AssetWithdrawalDto["amounts"][number], state: AssetWithdrawalDto["state"], willPay: boolean): string {
  if (a.status === "WAITING" && !willPay) return state === "CLOSED" ? "not known whether paid" : "not paid";
  const word = AMOUNT[a.status];
  if (a.atoms === null) return `${word}, ${a.status === "WAITING" ? "amount fixed when paid" : "amount not known"}`;
  return `${word}${a.status === "WAITING" ? ", now about" : ""} ${coinAmount(a.atoms, a.asset)}`;
}

/** Nothing more happens with these: they are folded away. A closed one is not: how it ended is for the member to check. */
const OVER = new Set(["Paid", "Cancelled", "Not queued"]);

type Act = { do: "CANCEL"; id: string; of: AssetWithdrawalDto } | { do: "UNWIND"; id: string; pool: string; coin: Coin };

/**
 * The coins of one request in a line, without the ones it has none of. Only what was paid is written as a bare figure: a
 * waiting amount is "about", and one that will not be paid is not written at all.
 */
const amountsOf = (w: AssetWithdrawalDto, willPay: boolean): string => {
  const coins = w.amounts.filter((a) => a.status !== "NONE" && (willPay || a.status !== "WAITING"));
  const shares = `${shareCount(w.sharesAtoms)} shares`;
  const unset = (a: (typeof coins)[number]): boolean => a.status === "WAITING" && a.atoms === null;
  if (coins.every(unset)) return coins.length ? `${shares}, amounts fixed when paid` : shares;
  const paid = w.state === "PAID";
  return coins.map((a) => (a.atoms === null ? `${a.asset}, ${unset(a) ? "fixed when paid" : "amount not known"}`
    : a.status === "WAITING" ? `about ${coinAmount(a.atoms, a.asset)}`
    : a.status === "UNKNOWN" ? `${coinAmount(a.atoms, a.asset)}, not known whether paid`
    : `${coinAmount(a.atoms, a.asset)}${paid ? "" : " paid"}`)).join(" and ");
};

/** The least that will be paid of the coins still waiting, where that is more than nothing. */
const leastOf = (w: AssetWithdrawalDto): string => w.amounts.filter((a) => a.status === "WAITING")
  .flatMap((a) => { const least = a.asset === "USDC" ? w.minUsdcAtoms : w.minXlmAtoms; return least === "0" ? [] : [coinAmount(least, a.asset)]; }).join(" and ");

/** What cancelling ends, from the list as it stood when Cancel was pressed. The request itself is named in the signed bytes. */
const cancelFacts = (w: AssetWithdrawalDto): [string, string][] => {
  const paid = w.amounts.filter((a) => a.status === "PAID");
  const waiting = w.amounts.filter((a) => a.status === "WAITING");
  const shares = `${w.requestId.slice(0, 8)}: ${shareCount(w.sharesAtoms)} shares`;
  const set = waiting.filter((a) => a.atoms !== null).map((a) => `about ${coinAmount(a.atoms!, a.asset)}`).join(" and ");
  return [
    ["Which request", !paid.length && set ? `${shares}, waiting for ${set}` : shares],
    ...(paid.length ? [["Already paid to you", paid.map((a) => (a.atoms === null ? `${a.asset}, amount not known` : coinAmount(a.atoms, a.asset))).join(" and ")] as [string, string]] : []),
    ["What happens", paid.length ? `The request ends. Nothing more is paid. The ${waiting.map((a) => a.asset).join(" and ")} still waiting goes back to your shares.`
      : "The request ends. Nothing is paid and your shares stay in the group."],
  ];
};

/** A word or two for the card; the sentence behind it is `state.detail`. */
const wordsFor = (w: AssetWithdrawalDto, label: string): string =>
  (label !== "Queued" ? label : w.reason === "WAITING_FOR_LIQUIDITY" || w.reason === "MEMBER_UNWIND_NEEDED" ? "Waiting for cash" : "Waiting to be paid");

export function AssetWithdrawals({ where, list, balances, now, onChanged }: {
  where: Where; list: readonly AssetWithdrawalDto[]; balances: AssetBalances | null; now: number; onChanged: () => void;
}) {
  const [act, setAct] = useState<Act | null>(null);
  const { groupId } = where;
  const stopped = usePayerStopped("groupWithdrawals");
  const mine = list.filter((w) => w.mine).map((w) => ({ w, state: withdrawalState(w, now, stopped) }));
  const others = list.filter((w) => !w.mine && w.state === "OPEN").length;

  const card = ({ w, state }: (typeof mine)[number]) => {
    const open = w.state === "OPEN" && state.label !== "Unknown";
    const positions = w.reason === "MEMBER_UNWIND_NEEDED" && open && state.label !== "Expired"
      ? (balances?.positions ?? []).filter((p) => w.amounts.some((a) => a.asset === p.asset && a.status === "WAITING")) : [];
    // Cancelled, never queued, past its time or ended unseen: nothing more of it is paid.
    const willPay = (w.state === "OPEN" || w.state === "PREPARED") && state.label !== "Expired";
    const least = willPay ? leastOf(w) : "";
    // A plain wait needs no sentence. Anything else is said in full, on the card.
    const plain = state.label === "Queued" && !stopped && (w.reason === null || w.reason === "WAITING_FOR_LIQUIDITY");
    return (
      <article className="money-wait" key={w.requestId} aria-label={`Withdrawal ${w.requestId.slice(0, 8)}`} data-status={state.status}>
        <div className="money-wait-row">
          <span className="money-wait-mark" aria-hidden="true"><Icon name="up" size={18} /></span>
          <span className="money-wait-words"><span>{amountsOf(w, willPay)}</span><small>{wordsFor(w, state.label)}</small>{least && <small>At least {least}</small>}</span>
          {open && <button type="button" className="money-link" onClick={() => setAct({ do: "CANCEL", id: w.requestId, of: w })}>Cancel</button>}
        </div>
        {!plain && <p className="money-wait-why">{state.detail}</p>}
        {positions.map((p) => (
          <button type="button" key={`${p.pool}${p.asset}`} className="money-bring" onClick={() => setAct({ do: "UNWIND", id: w.requestId, pool: p.pool, coin: p.asset })}>
            Bring back {p.asset} from {p.pool.slice(0, 6)}…
          </button>
        ))}
        <details>
          <summary>Details</summary>
          <AmountRows rows={[
            ["Shares", shareCount(w.sharesAtoms)],
            ...w.amounts.filter((a) => a.status !== "NONE").map((a) => [a.asset, amountRow(a, w.state, willPay)] as const),
            ["Never less than", bothCoins([BigInt(w.minUsdcAtoms), BigInt(w.minXlmAtoms)], coinsOf(where.group.mode as Mode))],
            ["Deadline", dateTime(w.deadline)],
          ]} />
          {w.txHash && <TxLink hash={w.txHash} />}
        </details>
      </article>
    );
  };

  const current = mine.filter((m) => !OVER.has(m.state.label));
  const earlier = mine.filter((m) => OVER.has(m.state.label));
  return (
    <>
      {current.map(card)}
      {earlier.length > 0 && <details className="money-earlier"><summary>Earlier withdrawals</summary>{earlier.map(card)}</details>}
      {others > 0 && <p className="money-note">{others === 1 ? "1 other withdrawal is" : `${others} other withdrawals are`} waiting in this group.</p>}
      {act && (
        <ApprovalSheet where={where} onClose={() => { setAct(null); onChanged(); }}
          title={act.do === "CANCEL" ? "Cancel a withdrawal" : "Bring money back for your withdrawal"}
          intent={act.do === "CANCEL" ? { kind: "CANCEL", requestId: act.id } : { kind: "UNWIND", requestId: act.id, pool: act.pool, coin: act.coin }}
          facts={act.do === "CANCEL" ? cancelFacts(act.of)
            : [["What happens", `What your withdrawal lacks in ${act.coin}, plus a 0.1% margin, is taken out of the lending pool and kept for you. Nothing is sent to you yet.`], ["Lending pool", <code key="pool">{act.pool}</code>]]}
          privately={act.do === "CANCEL" ? { action: "cancel", requestId: act.id } : { action: "unwind", requestId: act.id, input: { pool: act.pool, asset: act.coin } }}
          prepare={(key) => (act.do === "CANCEL"
            ? assetApi("assetCancel", { params: { id: groupId, requestId: act.id }, body: {}, key })
            : assetApi("assetUnwind", { params: { id: groupId, requestId: act.id }, body: { pool: act.pool, asset: act.coin }, key }))} />
      )}
    </>
  );
}
