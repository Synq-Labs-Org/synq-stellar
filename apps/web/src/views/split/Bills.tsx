/** A chat's bills: read from the server, each shown where it was made among the messages, with the button that makes one. */
import { useContext, useRef, useState, type ReactNode } from "react";
import type { BillDto, BillsCan, NewBillBody } from "@sync-stellar/schemas";
import { api, ApiFailure } from "../../lib/api.ts";
import { useResource } from "../../lib/hooks.ts";
import { keepPayLink, keptPayLink, makePayLink } from "../../lib/pay-link.ts";
import { assetOf } from "../../lib/requests.ts";
import { billCard, usable, type BillCard } from "../../lib/splits.ts";
import type { PrivateErrorCode } from "../../lib/private/errors.ts";
import { AskBill } from "../private/AskCard.tsx";
import { AskSheet } from "../private/AskSheet.tsx";
import { PrivateContext } from "../private/context.ts";
import { BillCardView, type BillActions } from "./BillCard.tsx";
import { useKeptFocus } from "./focus.ts";
import { PaySheet, type PayTarget } from "./PaySheet.tsx";
import { SplitSheet, type BillContext } from "./SplitSheet.tsx";
import "./split.css";

export interface Named { userId: string; name: string }

export type BillPlace = { groupId: string } | { chatId: string; personId: string };
export interface ChatBills {
  /**
   * The chat's rows with each bill after the message it followed: one flat list, so that a card keeps what is open on it
   * when messages arrive around it. `seqOf` says a row's message number, or null for a row that has none.
   */
  weave: <T>(rows: readonly T[], seqOf: (row: T) => string | null, draw: (row: T) => ReactNode) => ReactNode[];
  count: number;
  /** The buttons that make a bill, and their sheets. They stand after the messages. */
  starts: ReactNode;
}

const NOTHING: BillsCan = { split: false, link: false, ask: false, pay: false };

export function useBills({ place, me, people, revision = "" }: {
  /** The group, or the direct chat with one person. Null while there is no chat to split in. */
  place: BillPlace | null;
  me: string;
  /** Who else is in the chat. */
  people: readonly Named[];
  revision?: string;
}): ChatBills {
  const [making, setMaking] = useState(false);
  const [asking, setAsking] = useState(false);
  const wallet = useContext(PrivateContext);
  const group = place && "groupId" in place ? place.groupId : null;
  const at = group ?? (place as { chatId: string } | null)?.chatId ?? null;
  const bills = useResource(`bills-${at}`, async (signal) => at === null ? { bills: [] as BillDto[], can: NOTHING }
    : api(group ? "groupBills" : "chatBills", { params: { id: at }, signal }), at === null ? undefined : 8000, revision);
  // What was last read stays while a read fails: a card taken away would take its open sheet, and what that sheet says
  // about a payment, with it.
  const kept = useRef<{ at: string | null; data: NonNullable<typeof bills.data> } | null>(null);
  if (bills.data) kept.current = { at, data: bills.data };
  const data = bills.data ?? (kept.current?.at === at ? kept.current.data : null);
  // Where this server has no bills, the chat is as it was.
  const off = !place || (bills.error instanceof ApiFailure && bills.error.code === "CAPABILITY_UNAVAILABLE");
  // Oldest first, so that two bills made at one place stay in the order they were made.
  const listed = off ? [] : [...data?.bills ?? []].reverse();
  // Nothing is offered until the server has said what it will start.
  const can: BillsCan = data?.can ?? NOTHING;
  const nameOf = (id: string) => people.find((p) => p.userId === id)?.name ?? "Someone";
  const card = (bill: BillDto) => (
    <li key={`bill-${bill.id}`} className="money-item split-bills">
      {bill.private
        ? <AskBill bill={bill} me={me} nameOf={nameOf} canPay={can.ask} onChange={bills.reload} />
        : <PublicBill bill={bill} can={can} me={me} nameOf={nameOf} onChange={bills.reload} />}
    </li>
  );
  const weave: ChatBills["weave"] = (rows, seqOf, draw) => {
    const out: ReactNode[] = [];
    let next = 0;
    for (const row of rows) {
      const seq = seqOf(row);
      while (seq !== null && next < listed.length && BigInt(listed[next]!.afterSeq) < BigInt(seq)) out.push(card(listed[next++]!));
      out.push(draw(row));
    }
    return out.concat(listed.slice(next).map(card));
  };
  if (off) return { weave, count: 0, starts: null };

  const context: BillContext = "groupId" in place ? { kind: "group", groupId: place.groupId } : { kind: "direct", personId: place.personId };
  const direct = "chatId" in place ? place : null;
  /** Null: sent. Otherwise why not. */
  const askPrivately = async (atoms: bigint, title: string, key: string): Promise<PrivateErrorCode | null> => {
    const client = wallet?.client;
    if (!client || wallet.snapshot.status !== "ON") return "NOT_TURNED_ON";
    const made = await client.askPrivately({ context, title, parts: [{ personId: direct!.personId, asset: 1, amount: atoms }] }, key);
    return made ? null : client.snapshot().error?.code ?? "UNKNOWN";
  };
  const send = async (body: NewBillBody, key: string) => { await api("createBill", { body, key }); bills.reload(); };
  return {
    weave,
    count: listed.length,
    // Nothing to press, say or fill in: no empty line in the chat.
    starts: (bills.error || (can.split && people.length > 0) || (can.ask && direct && wallet && !wallet.absent) || making || asking) && (
      <li className="money-item split-bills">
        {!!bills.error && <p className="split-status" data-tone="warn" role="status">The bills could not be read just now.</p>}
        <div className="split-starts">
          {can.split && people.length > 0 && <button type="button" className="split-new" onClick={() => setMaking(true)}>Split a bill</button>}
          {can.ask && direct && wallet && !wallet.absent && <button type="button" className="split-new" onClick={() => setAsking(true)}>Ask privately</button>}
        </div>
        {asking && direct && <AskSheet personId={direct.personId} name={nameOf(direct.personId)} ask={askPrivately} onClose={() => setAsking(false)} onSent={bills.reload} />}
        {making && <SplitSheet context={context} people={people} onSend={send} onClose={() => setMaking(false)} />}
      </li>
    ),
  };
}

/** What a refusal means for somebody pressing a button on a bill. */
const REFUSED: Record<string, string> = {
  REQUEST_PAYING: "A payment of it is on its way, so it can't be changed now.",
  REQUEST_NOT_OPEN: "It is no longer open.",
  REMIND_LIMIT: "A reminder can be sent once a day, three times in all.",
  LINK_LIMIT: "No more links can be made for this part.",
  RECIPIENT_NOT_ACTIVATED: "Your account has to be set up before somebody can pay you by link.",
  CHECKOUT_DISABLED: "Pay links are off on this server.",
};

function PublicBill({ bill, can, me, nameOf, onChange }: { bill: BillDto; can: BillsCan; me: string; nameOf: (id: string) => string; onChange: () => void }) {
  const card: BillCard = usable(billCard(bill, me, nameOf, Date.now()), can);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [link, setLink] = useState<{ partId: string; url: string; copied: boolean } | null>(null);
  const [paying, setPaying] = useState<PayTarget | null>(null);
  const focus = useKeptFocus(busy || paying !== null);
  const act = async (work: () => Promise<unknown>) => {
    if (busy) return;
    focus.arm();
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (failure) {
      setProblem(failure instanceof ApiFailure ? REFUSED[failure.code] ?? "That didn't happen. Try again." : "That didn't happen. Try again.");
    } finally {
      setBusy(false);
      onChange();
    }
  };
  const part = (id: string) => bill.parts.find((p) => p.id === id)!;
  const actions: BillActions = {
    remind: (id) => void act(() => api("remindBillPart", { params: { id }, body: {} })),
    paidOutside: (id) => void act(() => api("billPartPaidOutside", { params: { id }, body: {} })),
    takeBack: (id) => void act(() => api("cancelBillPart", { params: { id }, body: {} })),
    decline: (id) => void act(() => api("declineBillPart", { params: { id }, body: {} })),
    copyLink: (id) => void act(async () => {
      const found = part(id);
      let url = keptPayLink(id, found.linkExpiresAt);
      if (!url) {
        const account = (await api("account")).smartAccount;
        if (!account) throw new ApiFailure("RECIPIENT_NOT_ACTIVATED", 409);
        const made = await makePayLink({ id, amountAtoms: found.amountAtoms!, assetId: bill.assetId! }, account);
        keepPayLink(id, made);
        url = made.url;
      }
      const copied = await navigator.clipboard.writeText(url).then(() => true, () => false);
      setLink({ partId: id, url, copied });
    }),
    pay: () => {
      focus.arm();
      const mine = card.mine!;
      if (mine.requestId) setPaying({ requestId: mine.requestId, assetId: card.assetId, amount: mine.amount, personId: bill.creatorId, name: nameOf(bill.creatorId), title: card.title });
    },
  };
  return (
    <>
      <div ref={focus.box} tabIndex={-1}><BillCardView card={card} coin={assetOf(card.assetId) ?? ""} actions={actions} busy={busy} link={link} problem={problem} /></div>
      {paying && <PaySheet target={paying} onClose={() => { setPaying(null); onChange(); }} />}
    </>
  );
}
