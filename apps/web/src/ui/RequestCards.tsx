/**
 * A request for money and a receipt, as shown in a chat and on their own pages. Paid is said only from the request's
 * state or a receipt. Every name and note is someone else's text: isolated, never markup, and no signature covers it.
 */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { PaymentRequestDto, PayPaymentRequestBody, TransferReceiptDto } from "@sync-stellar/schemas";
import { remember } from "../lib/asked.ts";
import { api } from "../lib/api.ts";
import { useAction, useResource } from "../lib/hooks.ts";
import { dateTime } from "../lib/network.ts";
import { useOnline } from "../lib/online.ts";
import { money, shortAddress, type AssetCode } from "../lib/payments.ts";
import { lineProblem, plain } from "../lib/plain.ts";
import { amountText, assetOf, ASSET_IDS, personOf, requestStatus } from "../lib/requests.ts";
import type { PeopleLive } from "../lib/usePeople.ts";
import { Confirm } from "./Confirm.tsx";
import { Broken, Failure, Field, Notice, Pill, StatusTag } from "./components.tsx";
import { Avatar } from "./icons.tsx";
import { AmountField, amountOf, AssetChoice, FEE_LIMIT } from "./PayFields.tsx";
import { Face } from "./Person.tsx";
import "../styles/wallet.css";

export const PUBLIC_LEDGER = "Anyone who follows this transaction on the public ledger can see the sending address and the fee, even where this app does not show them.";

/** The name and username, so that two people with the same name can be told apart. */
export function Who({ people, id }: { people: PeopleLive; id: string | null }) {
  const person = personOf(people.data, id);
  if (!person) return <span>someone who is not one of your contacts</span>;
  return <><bdi className="who-name">{person.displayName}</bdi>{person.username && <> <bdi className="muted">@{person.username}</bdi></>}</>;
}

/** The other person's face. Somebody unknown gets a plain mark; the name beside it says who. */
function CardFace({ people, id }: { people: PeopleLive; id: string | null }) {
  const person = personOf(people.data, id);
  return <span className="card-face">{person ? <Face person={person} size={38} /> : <Avatar name="?" size={38} />}</span>;
}

export function RequestCard({ request, people, onChange, link = true }: { request: PaymentRequestDto; people: PeopleLive; onChange: () => void; link?: boolean }) {
  const action = useAction();
  const online = useOnline();
  const [paying, setPaying] = useState(false);
  const mine = request.direction === "OUTGOING";
  const { status, label, detail } = requestStatus(request);
  const asset = assetOf(request.assetId);
  const amount = amountText(request.assetId, request.amountAtoms);
  const intent = request.intentId;
  const act = (what: "abandon" | "decline" | "cancel") =>
    void action.run([what, request.id], async (key) => {
      // Spelled out so that the list of every call the app makes can read them.
      const route = what === "abandon" ? "abandonPaymentRequest" : what === "decline" ? "declinePaymentRequest" : "cancelPaymentRequest";
      await api(route, { params: { id: request.id }, body: {}, key });
      onChange();
    });
  const person = personOf(people.data, request.personId);
  const about = `${amount}${person?.username ? ` with @${person.username}` : ""}`;

  return (
    <article className="money-card hair" aria-label={`Request for ${plain(amount)}`}>
      <CardFace people={people} id={request.personId} />
      <div className="card-words">
        <p className="muted">{mine ? <>You asked <Who people={people} id={request.personId} /> for</> : <><Who people={people} id={request.personId} /> asks you for</>}</p>
        <p className={amount.length > 20 ? "request-amount long" : "request-amount"}><Broken text={amount} /></p>
      </div>
      <p className="card-state"><StatusTag status={status} label={label} /></p>
      {request.note && <p className="note"><span className="muted">Note, not signed:</span> <bdi dir="auto">{request.note}</bdi></p>}
      <p className="card-detail muted">{detail}</p>
      {(request.state === "open" || request.state === "paying") && <p className="muted">Open until {dateTime(request.expiresAt)}</p>}
      {request.payments.length > 0 && (
        <ul className="card-payments">
          {request.payments.map((p) => (
            <li key={p.receiptId}>
              <a className="link" href={`#/wallet/receipts/${p.receiptId}`}>Receipt for {amountText(p.assetId, p.amountAtoms)}</a>
              {!p.toRequester && <strong className="bad"> The money did not reach the address that was asked for.</strong>}
              {request.state === "attention" && p.assetId !== request.assetId && <strong className="bad"> Paid in another asset than asked.</strong>}
              {request.state === "attention" && p.amountAtoms !== request.amountAtoms && <strong className="bad"> Another amount than asked.</strong>}
            </li>
          ))}
        </ul>
      )}
      <Failure error={action.error} what="That" />
      <div className="actions">
        {!mine && request.state === "open" && asset && !paying && <Pill kind="pri" onClick={() => setPaying(true)}>Pay</Pill>}
        {!mine && request.state === "paying" && intent && <a className="button" href={`#/wallet/payments/${intent}`}>Open the payment</a>}
        {!mine && request.state === "paying" && intent && !request.ending && (
          <button type="button" disabled={action.busy || !online} onClick={() => act("abandon")}>Give up this attempt</button>
        )}
        {!mine && (request.state === "open" || (request.state === "paying" && !request.ending)) && (
          <Confirm label="Decline" name={`Decline the request for ${about}`} yes="Decline it" disabled={action.busy || !online}
            question="Decline this request? It can then no longer be paid." onYes={() => act("decline")} />
        )}
        {mine && (request.state === "open" || (request.state === "paying" && !request.ending)) && (
          <Confirm label="Cancel request" name={`Cancel request for ${about}`} yes="Cancel it" disabled={action.busy || !online}
            question="Cancel this request? They can then no longer pay it." onYes={() => act("cancel")} />
        )}
        {link && <a className="link" href={`#/wallet/requests/${request.id}`}>Open request</a>}
      </div>
      {paying && asset && request.state === "open" && <PayRequest request={request} asset={asset} onClose={() => setPaying(false)} />}
    </article>
  );
}

/** Starts the attempt and opens its review, where the address and the exact fee are read before anything is approved. */
async function startRequestPayment(request: PaymentRequestDto, asset: AssetCode, body: PayPaymentRequestBody, wallet: string | null, key: string): Promise<void> {
  const { intentId } = await api("payPaymentRequest", { params: { id: request.id }, body, key });
  remember(intentId, { kind: "PAYMENT", asset, atoms: request.amountAtoms, feeMode: body.feeMode, maxFeeAtoms: body.maxFeeAtoms, wallet, personId: request.personId, again: { requestId: request.id, body } });
  const payment = await api("payment", { params: { id: intentId } });
  if (payment.next.includes("QUOTE")) await api("quotePayment", { params: { id: intentId }, body: {} });
  location.hash = `#/wallet/payments/${intentId}`;
}

/**
 * A request waiting for the member, on one line. Pay goes to the review from their own account with the usual fee limit;
 * another wallet, coin or limit is chosen on the request's own page.
 */
export function RequestRow({ request, people, onChange }: { request: PaymentRequestDto; people: PeopleLive; onChange: () => void }) {
  const action = useAction();
  const online = useOnline();
  const asset = assetOf(request.assetId);
  const amount = amountText(request.assetId, request.amountAtoms);
  const person = personOf(people.data, request.personId);
  const who = person?.displayName ?? "someone who is not a contact";
  const about = `${amount}${person?.username ? ` with @${person.username}` : ""}`;
  const paying = request.state === "paying";
  const pay = () => {
    const most = amountOf(FEE_LIMIT[asset!]);
    if ("problem" in most) return;
    const body: PayPaymentRequestBody = { source: { type: "ACCOUNT" }, feeMode: asset!, maxFeeAtoms: most.atoms };
    void action.run([request.id, body], (key) => startRequestPayment(request, asset!, body, null, key));
  };
  return (
    <li className="ask-row">
      <CardFace people={people} id={request.personId} />
      <a className="grow" href={paying && request.intentId ? `#/wallet/payments/${request.intentId}` : `#/wallet/requests/${request.id}`}>
        <span>{paying ? "Paying " : ""}<bdi>{who}</bdi>{paying ? "" : " asks for"}</span>
        {paying ? <span className="muted">Confirming. Not paid until the receipt matches.</span>
          : request.note && <span className="muted"><bdi dir="auto">{request.note}</bdi> <span className="sr-only">(note, not signed)</span></span>}
      </a>
      <span className="ask-amount"><Broken text={amount} /></span>
      {!paying && (
        <span className="ask-acts">
          <Confirm label="Decline" name={`Decline the request for ${about}`} yes="Decline" disabled={action.busy || !online}
            question={`Decline ${who}'s request?`} onYes={() => void action.run(["decline", request.id], async (key) => {
              await api("declinePaymentRequest", { params: { id: request.id }, body: {}, key });
              onChange();
            })} />
          {asset && <Pill kind="pri" disabled={action.busy || !online} onClick={pay} aria-label={`Pay ${about}`}>{action.busy ? "Getting the fee…" : "Pay"}</Pill>}
        </span>
      )}
      <Failure error={action.error} what="That" />
    </li>
  );
}

/** Only what the payer chooses. The amount, the asset and who is paid are the request's. */
function PayRequest({ request, asset, onClose }: { request: PaymentRequestDto; asset: AssetCode; onClose: () => void }) {
  const wallets = useResource("myWallets", (signal) => api("myWallets", { signal }));
  const [from, setFrom] = useState("");
  const [feeMode, setFeeMode] = useState<AssetCode>(asset);
  const [limit, setLimit] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const online = useOnline();
  const linked = (wallets.data?.linked ?? []).filter((w) => w.status === "VERIFIED");
  const wallet = linked.find((w) => w.id === from) ?? null;
  // A wallet pays the fee in the token it sends.
  const feeIn = wallet ? asset : feeMode;

  async function review(event: FormEvent): Promise<void> {
    event.preventDefault();
    setProblem(null);
    const most = amountOf(limit ?? FEE_LIMIT[feeIn]);
    if ("problem" in most) return setProblem(most.problem);
    const body: PayPaymentRequestBody = { source: wallet ? { type: "WALLET", walletId: wallet.id } : { type: "ACCOUNT" }, feeMode: feeIn, maxFeeAtoms: most.atoms };
    await action.run([request.id, body], (key) => startRequestPayment(request, asset, body, wallet?.address ?? null, key));
  }

  return (
    <form className="send-form request-form" onSubmit={(e) => void review(e)} noValidate>
      {linked.length > 0 && (
        <Field label="Pay from">{(id) => (
          <select id={id} value={from} onChange={(e) => { setFrom(e.target.value); setLimit(null); }}>
            <option value="">Your account</option>
            {linked.map((w) => <option key={w.id} value={w.id}>Linked wallet {shortAddress(w.address)}</option>)}
          </select>
        )}</Field>
      )}
      {wallet && <code className="address">{wallet.address}</code>}
      {wallet ? <p className="muted">The network fee is paid in {asset} too.</p>
        : <AssetChoice legend="Pay the network fee in" name={`fee-${request.id}`} value={feeMode} onChange={(a) => { setFeeMode(a); setLimit(null); }} />}
      <AmountField label="Most you will pay in fees" hint={`In ${feeIn}. You see the full address and the exact fee before approving.`} value={limit ?? FEE_LIMIT[feeIn]}
        invalid={!!problem} onChange={(v) => { setLimit(v); setProblem(null); }} />
      {problem && <p className="bad" role="alert">{problem}</p>}
      <Failure error={action.error} what="The payment" />
      {!online && <Notice tone="warn">You are offline. Nothing can be sent until the connection is back.</Notice>}
      <div className="actions">
        <Pill type="submit" kind="pri" disabled={action.busy || !online}>{action.busy ? "Getting the fee…" : `Review paying ${money({ asset, atoms: request.amountAtoms })}`}</Pill>
        <button type="button" onClick={onClose}>Not now</button>
      </div>
    </form>
  );
}

/** What a card filled in the request form, with what is said under each field. */
export interface RequestFill {
  asset: AssetCode | null;
  amount: string | null;
  /** The person's words while the field holds what was filled, or why it was left empty. */
  assetNote: ReactNode;
  amountNote: ReactNode;
}

export function RequestForm({ personId, onSent, filled, onTouch }: {
  /** Null while nobody is chosen: nothing can be sent. */
  personId: string | null; onSent: (requestId: string) => void;
  /** Put into the fields once, when it arrives. */
  filled?: RequestFill | null;
  /** The person changed something. */
  onTouch?: () => void;
}) {
  const [asset, setAsset] = useState<AssetCode>("XLM");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [ttl, setTtl] = useState("604800");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const online = useOnline();
  useEffect(() => {
    if (filled?.asset) setAsset(filled.asset);
    if (filled && filled.amount !== null) setAmount(filled.amount);
  }, [filled]);
  const stands = !!filled && filled.amount !== null && amount === filled.amount && asset === filled.asset;

  async function send(event: FormEvent): Promise<void> {
    event.preventDefault();
    onTouch?.();
    setProblem(null);
    if (!personId) return setProblem("Choose who to ask.");
    const value = amountOf(amount);
    if ("problem" in value) return setProblem(value.problem);
    const hidden = lineProblem(note.trim());
    if (hidden) return setProblem(hidden);
    const body = { assetId: ASSET_IDS[asset], amountAtoms: value.atoms, note: note.trim() || null, expiresInSeconds: Number(ttl) };
    await action.run([personId, body], async (key) => {
      const made = await api("createPaymentRequest", { params: { userId: personId }, body, key });
      onSent(made.id);
    });
  }

  return (
    <form className="send-form request-form" aria-label="Request money" onSubmit={(e) => void send(e)} noValidate>
      <AssetChoice legend="Asset" name="request-asset" value={asset} onChange={(next) => {
        onTouch?.();
        // A filled amount was written in the filled coin and no other.
        if (stands && next !== asset) setAmount("");
        setAsset(next);
      }} />
      {filled && (filled.asset === null || asset === filled.asset) && filled.assetNote}
      <AmountField label="Amount" hint={`In ${asset}`} value={amount} invalid={!!problem} onChange={(v) => { onTouch?.(); setAmount(v); setProblem(null); }} />
      {filled && (filled.amount === null || stands) && filled.amountNote}
      {problem && <p className="bad" role="alert">{problem}</p>}
      <Field label="Note" hint="Optional, up to 140 characters. They read it; it is not part of any payment.">{(id) => (
        <input id={id} value={note} maxLength={140} dir="auto" onChange={(e) => { onTouch?.(); setNote(e.target.value); }} />
      )}</Field>
      <Field label="Open for">{(id) => (
        <select id={id} value={ttl} onChange={(e) => { onTouch?.(); setTtl(e.target.value); }}>
          <option value="86400">1 day</option>
          <option value="604800">7 days</option>
          <option value="2592000">30 days</option>
        </select>
      )}</Field>
      <p className="muted">Asking moves no money.</p>
      <Failure error={action.error} what="The request" />
      <Pill type="submit" kind="pri" disabled={action.busy || !online}>{action.busy ? "Sending…" : "Send request"}</Pill>
    </form>
  );
}

export function ReceiptCard({ receipt, people }: { receipt: TransferReceiptDto; people: PeopleLive }) {
  const sent = receipt.direction === "SENT";
  const amount = amountText(receipt.assetId, receipt.amountAtoms);
  return (
    <article className="money-card hair" aria-label={`${sent ? "Sent" : "Received"} ${plain(amount)}`}>
      <CardFace people={people} id={receipt.personId} />
      <div className="card-words">
        <p className="muted">{sent ? <>You paid <Who people={people} id={receipt.personId} /></> : <><Who people={people} id={receipt.personId} /> paid you</>}</p>
        <p className={amount.length > 20 ? "request-amount long" : "request-amount"}><Broken text={amount} /></p>
      </div>
      <p className="card-state"><StatusTag status="confirmed" label="Confirmed" /></p>
      <a className="link" href={`#/wallet/receipts/${receipt.id}`}>Receipt</a>
    </article>
  );
}
