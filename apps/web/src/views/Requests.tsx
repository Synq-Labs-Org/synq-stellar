/** One request, one receipt, and the lists of them on the Wallet page. */
import { useEffect, useRef } from "react";
import type { PaymentNoticeList, PaymentRequestDto, TransferReceiptDto } from "@sync-stellar/schemas";
import { api } from "../lib/api.ts";
import { useAction, useResource, type Resource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { amountText, requestStatus } from "../lib/requests.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Broken, Facts, Failure, PageHeading, Section, StatusTag } from "../ui/components.tsx";
import { ExampleNotice, Hash } from "../ui/PayParts.tsx";
import { PUBLIC_LEDGER, RequestCard, Who } from "../ui/RequestCards.tsx";
import { unavailable } from "./Wallet.tsx";

function Focused({ title, lead }: { title: string; lead: string }) {
  const heading = useRef<HTMLDivElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <div ref={heading} tabIndex={-1}><PageHeading title={title} lead={lead} /></div>;
}

export function RequestPage({ id, people }: { id: string; people: PeopleLive }) {
  const read = useResource(`request-${id}`, (signal) => api("paymentRequest", { params: { id }, signal }), 5000);
  return (
    <div className="wallet-page narrow">
      <Focused title="Request" lead="It is paid only when it reads Paid." />
      <a className="link" href="#/wallet">Back to Wallet</a>
      <ExampleNotice />
      {!read.data && read.loading && <p className="muted" role="status">Reading this request…</p>}
      <Failure error={read.error} what="This request" />
      {!!read.error && <button type="button" onClick={read.reload}>Try again</button>}
      {read.data && <RequestCard request={read.data} people={people} onChange={read.reload} link={false} />}
    </div>
  );
}

export function ReceiptPage({ id, people }: { id: string; people: PeopleLive }) {
  const read = useResource(`receipt-${id}`, (signal) => api("receipt", { params: { id }, signal }));
  return (
    <div className="wallet-page narrow">
      <Focused title="Receipt" lead="What the ledger shows." />
      <a className="link" href="#/wallet">Back to Wallet</a>
      <ExampleNotice />
      {!read.data && read.loading && <p className="muted" role="status">Reading this receipt…</p>}
      <Failure error={read.error} what="This receipt" />
      {!!read.error && <button type="button" onClick={read.reload}>Try again</button>}
      {read.data && <ReceiptFacts receipt={read.data} people={people} />}
    </div>
  );
}

function ReceiptFacts({ receipt, people }: { receipt: TransferReceiptDto; people: PeopleLive }) {
  const sent = receipt.direction === "SENT";
  return (
    <>
      <div className="pay-state"><StatusTag status="confirmed" label="Confirmed" /></div>
      <p className="arrives"><span className="muted">{sent ? "You sent" : "You received"}</span> <strong><Broken text={amountText(receipt.assetId, receipt.amountAtoms)} /></strong></p>
      <Facts items={[
        [sent ? "To" : "From", <><Who people={people} id={receipt.personId} />{sent && receipt.toAddress && <code className="address">{receipt.toAddress}</code>}</>],
        [sent ? "Your address it left" : "Your address it reached", <code className="address">{receipt.ownAddress}</code>],
        ...(receipt.fee ? [["Network fee", amountText(receipt.fee.assetId, receipt.fee.atoms)] as const] : []),
        ["Network", "Stellar testnet"],
        ["Ledger", String(receipt.ledger)],
        ["Confirmed", dateTime(receipt.confirmedAt)],
        ...(receipt.txHash ? [["Transaction", <><Hash hash={receipt.txHash} /><span className="muted">{PUBLIC_LEDGER}</span></>] as const] : []),
        ...(receipt.requestId ? [["Request", <a className="link" href={`#/wallet/requests/${receipt.requestId}`}>See the request</a>] as const] : []),
      ]} />
      <p className="muted">Names come from this server and are not signed.</p>
    </>
  );
}

const NOTICE: Record<PaymentNoticeList["notices"][number]["kind"], string> = {
  RECEIVED: "A request for money arrived, from", DECLINED: "Your request was declined by", CANCELLED: "A request was cancelled, with",
  EXPIRED: "A request ran out of time, with", PAID: "A request was paid, with", ATTENTION: "A payment for a request needs a look, with",
};

export function Notices({ people }: { people: PeopleLive }) {
  const notices = useResource("notices", (signal) => api("paymentNotices", { signal }), 10000);
  const action = useAction();
  const read = (id: string) => void action.run(["read", id], async (key) => {
    await api("readPaymentNotice", { params: { id }, body: {}, key });
    notices.reload();
  });
  const unread = notices.data?.notices.filter((n) => !n.read) ?? [];
  if (unread.length === 0) return null;
  return (
    <Section title="New" card>
      <ul className="pay-list">
        {unread.map((n) => (
          <li className="pay-row notice-row" key={n.id}>
            <a href={`#/wallet/requests/${n.requestId}`} onClick={() => read(n.id)}>
              <span className="grow"><span>{NOTICE[n.kind]} <Who people={people} id={n.personId} /></span><span className="muted">{dateTime(n.createdAt)}</span></span>
            </a>
            <button type="button" disabled={action.busy} aria-label={`Mark read: ${NOTICE[n.kind]} this person, ${dateTime(n.createdAt)}`} onClick={() => read(n.id)}>Mark read</button>
          </li>
        ))}
      </ul>
      <Failure error={action.error} what="Marking it read" />
    </Section>
  );
}

/** Requests the member sent, and every one that has ended: kept quiet, below what happened. */
export function OtherRequests({ people, requests }: { people: PeopleLive; requests: Resource<{ requests: PaymentRequestDto[] }> }) {
  const list = requests.data?.requests ?? [];
  const live = list.filter((r) => r.state === "open" || r.state === "paying" || r.state === "attention");
  const mine = live.filter((r) => r.direction === "OUTGOING");
  const over = list.filter((r) => !live.includes(r));
  if (unavailable(requests.error)) return <p className="muted">Requests are not available on this server yet.</p>;
  return (
    <>
      <Failure error={requests.error} what="Your requests" />
      {!requests.data && requests.loading && <p className="muted" role="status">Reading your requests…</p>}
      {mine.length + over.length > 0 && (
        <details className="other-requests">
          <summary>Requests you sent or closed ({mine.length + over.length})</summary>
          {mine.map((r) => <RequestCard key={r.id} request={r} people={people} onChange={requests.reload} />)}
          {over.length > 0 && <ul className="pay-list">{over.map((r) => (
            <li className="pay-row" key={r.id}>
              <a href={`#/wallet/requests/${r.id}`}>
                <span className="grow">
                  <span><strong>{r.direction === "OUTGOING" ? "To" : "From"}</strong> <Who people={people} id={r.personId} /></span>
                  <StatusTag status={requestStatus(r).status} label={requestStatus(r).label} />
                </span>
                <span className="pay-amount"><Broken text={amountText(r.assetId, r.amountAtoms)} /></span>
              </a>
            </li>
          ))}</ul>}
        </details>
      )}
    </>
  );
}
